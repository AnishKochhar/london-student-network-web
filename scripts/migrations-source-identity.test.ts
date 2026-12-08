import { readFileSync } from "fs";
import path from "path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bodyOf, findTransactionControl, loadMigrationFiles, runPreflight, stripOuterTransaction } from "./db-migrate";

const NAME = "020_event_source_identity.sql";
const MIGRATIONS_DIR = path.resolve(__dirname, "../migrations");
const TEST_URL = process.env.TEST_DATABASE_URL;
const SCRAPER_UID = "45ef371c-0cbc-4f2a-b9f1-f6078aa6638c";

const sqlOnly = (text: string) => text.replace(/--[^\n]*/g, "");
const migrationSql = readFileSync(path.join(MIGRATIONS_DIR, NAME), "utf8");
const preflightSql = readFileSync(path.join(MIGRATIONS_DIR, "preflight", NAME), "utf8");

describe("migration 020 file", () => {
    it("has no transaction control and a lock timeout for the events table", () => {
        expect(findTransactionControl(stripOuterTransaction(migrationSql))).toBeUndefined();
        expect(sqlOnly(migrationSql)).toMatch(/SET LOCAL lock_timeout = '5s';/);
    });

    it("is additive only", () => {
        expect(sqlOnly(migrationSql)).not.toMatch(/\b(DROP|RENAME|TRUNCATE|DELETE)\b/i);
    });

    it("has a read-only preflight", () => {
        expect(findTransactionControl(preflightSql)).toBeUndefined();
        expect(sqlOnly(preflightSql)).not.toMatch(/\b(CREATE|INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b/i);
        expect(sqlOnly(preflightSql)).toMatch(/\bAS ok\b/);
    });
});

describe.skipIf(!TEST_URL)("migration 020 against Postgres", () => {
    let client: Client;
    let eventNumber = 0;

    beforeAll(async () => {
        const host = new URL(TEST_URL as string).hostname;
        if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) {
            throw new Error("TEST_DATABASE_URL must point at a local database: the test drops the public schema");
        }
        client = new Client({ connectionString: TEST_URL });
        await client.connect();
        await client.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
        const files = await loadMigrationFiles(MIGRATIONS_DIR);
        for (const file of files.filter((f) => f.name < NAME)) {
            await client.query(bodyOf(file));
        }
        await client.query("INSERT INTO users (id, email, password) VALUES ($1, 'scraper@example.test', 'x')", [SCRAPER_UID]);
    });

    afterAll(async () => {
        await client?.end();
    });

    async function insertEvent(opts: {
        organiser: string;
        link: string | null;
        uid?: string;
        deleted?: boolean;
        createdAt?: string;
    }): Promise<string> {
        eventNumber++;
        const result = await client.query(
            `INSERT INTO events (title, organiser, organiser_uid, image_url, event_type, sign_up_link, start_datetime, end_datetime, is_deleted, created_at)
             VALUES ($1, $2, $3, 'https://example.test/i.jpg', 1, $4, '2027-02-01T18:00:00Z', '2027-02-01T20:00:00Z', $5, COALESCE($6::timestamptz, NOW()))
             RETURNING id`,
            [`Event ${eventNumber}`, opts.organiser, opts.uid ?? SCRAPER_UID, opts.link, opts.deleted ?? false, opts.createdAt ?? null]
        );
        return result.rows[0].id;
    }

    async function sourceOf(id: string) {
        const result = await client.query("SELECT source_provider, source_url, source_hash FROM events WHERE id = $1", [id]);
        return result.rows[0];
    }

    it("passes its preflight", async () => {
        const files = await loadMigrationFiles(MIGRATIONS_DIR);
        const file = files.find((f) => f.name === NAME);
        expect(file?.preflight).toBeTruthy();
        await expect(runPreflight(client, file!)).resolves.toBeUndefined();
    });

    it("backfills scraped rows, leaves everything else NULL, and is idempotent", async () => {
        const kcl = await insertEvent({ organiser: "KCLSU Events", link: "https://www.kclsu.org/ents/event/abc/#tickets" });
        const lse = await insertEvent({ organiser: "LSE Students' Union", link: "https://lsesu.native.fm/event/ball/123/" });
        const imperial = await insertEvent({ organiser: "Imperial College Union", link: "https://www.imperialcollegeunion.org/whats-on/event/1" });
        const wrongHost = await insertEvent({ organiser: "KCLSU Events", link: "https://tickets.example.test/kcl-ball" });
        const noLink = await insertEvent({ organiser: "Greenwich Students' Union", link: null });
        const otherUid = "00000000-0000-0000-0000-000000000001";
        await client.query("INSERT INTO users (id, email, password) VALUES ($1, 'human@example.test', 'x')", [otherUid]);
        const humanMade = await insertEvent({ organiser: "KCLSU Events", link: "https://www.kclsu.org/ents/event/human/", uid: otherUid });
        const otherOrganiser = await insertEvent({ organiser: "Some Society", link: "https://www.kclsu.org/ents/event/soc/" });

        await client.query(migrationSql);

        expect(await sourceOf(kcl)).toEqual({ source_provider: "kcl", source_url: "https://www.kclsu.org/ents/event/abc", source_hash: null });
        expect(await sourceOf(lse)).toMatchObject({ source_provider: "lse", source_url: "https://lsesu.native.fm/event/ball/123" });
        expect(await sourceOf(imperial)).toMatchObject({ source_provider: "imperial", source_url: "https://www.imperialcollegeunion.org/whats-on/event/1" });
        expect(await sourceOf(wrongHost)).toMatchObject({ source_provider: null, source_url: null });
        expect(await sourceOf(noLink)).toMatchObject({ source_provider: null, source_url: null });
        expect(await sourceOf(otherOrganiser)).toMatchObject({ source_provider: null, source_url: null });
        expect(await sourceOf(humanMade)).toMatchObject({ source_provider: null, source_url: null });

        const before = await client.query("SELECT id, source_provider, source_url FROM events ORDER BY id");
        await client.query(migrationSql);
        const after = await client.query("SELECT id, source_provider, source_url FROM events ORDER BY id");
        expect(after.rows).toEqual(before.rows);
    });

    it("rejects a second row with the same source identity but allows NULLs", async () => {
        const first = await insertEvent({ organiser: "Imperial College Union", link: null });
        await client.query("UPDATE events SET source_provider = 'imperial', source_url = 'https://x.test/a' WHERE id = $1", [first]);
        const second = await insertEvent({ organiser: "Imperial College Union", link: null });
        await expect(
            client.query("UPDATE events SET source_provider = 'imperial', source_url = 'https://x.test/a' WHERE id = $1", [second])
        ).rejects.toThrow(/events_source_identity_uniq/);
        const third = await insertEvent({ organiser: "Imperial College Union", link: null });
        await expect(client.query("SELECT 1 FROM events WHERE id = $1", [third])).resolves.toBeTruthy();
    });

    it("keeps one row per source when existing rows collide, preferring the live one", async () => {
        await client.query("DROP INDEX events_source_identity_uniq");
        await client.query("UPDATE events SET source_provider = NULL, source_url = NULL");
        const link = "https://www.greenwichsu.co.uk/whatson/dup";
        const deleted = await insertEvent({ organiser: "Greenwich Students' Union", link, deleted: true, createdAt: "2026-01-01" });
        const liveLate = await insertEvent({ organiser: "Greenwich Students' Union", link, createdAt: "2026-03-01" });
        const liveEarly = await insertEvent({ organiser: "Greenwich Students' Union", link, createdAt: "2026-02-01" });

        await client.query(migrationSql);

        expect((await sourceOf(liveEarly)).source_url).toBe(link);
        expect((await sourceOf(liveLate)).source_url).toBeNull();
        expect((await sourceOf(deleted)).source_url).toBeNull();
    });

    it("adds a nullable written-hash column that the backfill leaves empty", async () => {
        const result = await client.query(
            "SELECT is_nullable FROM information_schema.columns WHERE table_name = 'events' AND column_name = 'source_written_hash'"
        );
        expect(result.rows).toEqual([{ is_nullable: "YES" }]);
        const filled = await client.query("SELECT count(*)::int AS n FROM events WHERE source_written_hash IS NOT NULL");
        expect(filled.rows[0].n).toBe(0);
    });

    it("creates the AI decision table with one row per source and a decision check", async () => {
        const insert = (decision: string) =>
            client.query(
                `INSERT INTO scraper_ai_decisions (provider, source_url, title, content_hash, decision, reason, model)
                 VALUES ('kcl', 'https://www.kclsu.org/e/1', 'T', 'h', $1, 'r', 'm')`,
                [decision]
            );
        await expect(insert("maybe")).rejects.toThrow(/check/i);
        await insert("exclude");
        await expect(insert("include")).rejects.toThrow(/duplicate key/i);
    });
});
