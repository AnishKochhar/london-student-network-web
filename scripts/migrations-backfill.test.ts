import path from "path";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { baseline, buildPlan, loadMigrationFiles } from "./db-migrate";

const BASELINE_TO = "016_event_invitations.sql";
const MIGRATIONS_DIR = path.resolve(__dirname, "../migrations");

async function runBaseline() {
    const files = await loadMigrationFiles(MIGRATIONS_DIR);
    const recorded: { filename: string; checksum: string }[] = [];
    const client = {
        query: async (sql: string, params?: string[]) => {
            if (/count\(\*\)/i.test(sql)) return { rows: [{ n: 0 }] };
            if (/^INSERT INTO schema_migrations/i.test(sql) && params) {
                recorded.push({ filename: params[0], checksum: params[1] });
            }
            return { rows: [], rowCount: 0 };
        },
    } as unknown as Client;
    await baseline(client, files, BASELINE_TO);
    return { files, recorded, plan: buildPlan(files, recorded) };
}

describe("backfill migration", () => {
    it("sorts after the baseline boundary so the baseline does not skip it", async () => {
        const { recorded, plan } = await runBaseline();
        const names = recorded.map((r) => r.filename);
        expect(names).toContain(BASELINE_TO);
        expect(names).not.toContain("016a_backfill_missing_schema.sql");
        expect(plan.pending[0].name).toBe("016a_backfill_missing_schema.sql");
    });

    it("keeps every recorded file at or before the boundary", async () => {
        const { recorded } = await runBaseline();
        expect(recorded.every((r) => r.filename <= BASELINE_TO)).toBe(true);
    });

    it("passes the transaction scanner and is additive only", async () => {
        const { files } = await runBaseline();
        expect(() => buildPlan(files, [])).not.toThrow();
        const sql = files.find((f) => f.name === "016a_backfill_missing_schema.sql")?.sql ?? "";
        expect(sql).not.toMatch(/\b(DROP|RENAME|TRUNCATE|DELETE)\b/i);
    });
});
