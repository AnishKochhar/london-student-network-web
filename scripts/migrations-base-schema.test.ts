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

describe("base schema migration", () => {
    it("sorts before every other migration and passes the transaction scanner", async () => {
        const { files } = await runBaseline();
        expect(files[0].name).toBe("000_base_schema.sql");
        expect(() => buildPlan(files, [])).not.toThrow();
    });

    it("is recorded by the production baseline, not left pending", async () => {
        const { recorded, plan } = await runBaseline();
        expect(recorded.map((r) => r.filename)).toContain("000_base_schema.sql");
        expect(plan.pending.map((f) => f.name)).not.toContain("000_base_schema.sql");
    });
});
