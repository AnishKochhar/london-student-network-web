/**
 * Apply migration 018 (Society Intelligence Network schema) in ONE transaction.
 *
 * It does not read .env. The target database comes only from POSTGRES_URL in
 * the shell you run it from, and nothing runs without --apply. Run the
 * read-only preflight first:
 *   psql "$POSTGRES_URL" -f scripts/preflight-018-society-tables.sql
 *
 * Run:
 *   POSTGRES_URL=... pnpm tsx scripts/apply-society-migration.ts --apply
 *
 * The migration file itself is wrapped in BEGIN/COMMIT and is sent as a single
 * multi-statement query on one connection. On any error the transaction is
 * rolled back and no table is left behind. Every DDL statement uses IF NOT
 * EXISTS and the university seed uses ON CONFLICT DO NOTHING.
 */
import { createPool } from "@vercel/postgres";
import * as fs from "fs";
import * as path from "path";

const MIGRATION = path.join(
    process.cwd(),
    "migrations",
    "018_add_society_intelligence.sql",
);

async function main() {
    const url = process.env.POSTGRES_URL;
    if (!url) {
        console.error("POSTGRES_URL is not set in this shell. This script does not read .env.");
        process.exit(1);
    }

    const target = new URL(url);
    console.log(`Target: ${target.hostname}${target.pathname}`);
    if (!process.argv.includes("--apply")) {
        console.log("Dry run: nothing applied. Re-run with --apply after the preflight is clean.");
        process.exit(0);
    }

    const content = fs.readFileSync(MIGRATION, "utf8");
    const pool = createPool({ connectionString: url });
    const client = await pool.connect();
    try {
        await client.query(content);
        console.log("Migration 018 committed.");
    } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
    } finally {
        client.release();
    }

    const { rows } = await pool.query(`
        SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public'
          AND (table_name LIKE 'societ%' OR table_name IN ('universities', 'saved_societies'))
        ORDER BY table_name
    `);
    console.log("Tables present:", rows.map((r) => r.table_name).join(", "));
    await pool.end();
}

main().catch((e) => {
    console.error("Migration failed, nothing was applied:", e);
    process.exit(1);
});
