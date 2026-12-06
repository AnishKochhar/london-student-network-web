import { mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import os from "os";
import path from "path";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
    apply,
    baseline,
    findTransactionControl,
    loadMigrationFiles,
    main,
    plan,
    stripOuterTransaction,
} from "./db-migrate";

const TEST_URL = process.env.TEST_DATABASE_URL;

describe("stripOuterTransaction", () => {
    it("removes a leading BEGIN and trailing COMMIT only", () => {
        const sql = "-- header\nBEGIN;\nCREATE TABLE a (id int);\nCOMMIT;\n";
        const out = stripOuterTransaction(sql);
        expect(out).not.toMatch(/BEGIN/);
        expect(out).not.toMatch(/COMMIT/);
        expect(out).toContain("CREATE TABLE a");
    });

    it("leaves files without an outer transaction alone", () => {
        const sql = "CREATE TABLE a (id int);\nDO $$\nBEGIN\n  NULL;\nEND $$;\n";
        expect(stripOuterTransaction(sql)).toBe(sql);
    });
});

describe("findTransactionControl", () => {
    it("finds top-level transaction statements in any case", () => {
        expect(findTransactionControl("CREATE TABLE a (id int);\nrollback;")).toBe("ROLLBACK");
        expect(findTransactionControl("SELECT 1; COMMIT AND CHAIN;")).toBe("COMMIT");
        expect(findTransactionControl("SELECT 1;\nEND;")).toBe("END");
        expect(findTransactionControl("START TRANSACTION; SELECT 1;")).toBe("START");
        expect(findTransactionControl("ABORT;")).toBe("ABORT");
    });

    it("ignores the same words inside comments, strings, identifiers and function bodies", () => {
        const sql = [
            "-- COMMIT;",
            "/* ROLLBACK; /* nested */ COMMIT; */",
            "COMMENT ON TABLE a IS 'BEGIN; COMMIT;';",
            'CREATE TABLE "end" (commit_at timestamptz, begin_at timestamptz);',
            "CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $fn$",
            "BEGIN",
            "  PERFORM 1;",
            "END; $fn$;",
            "DO $$ BEGIN NULL; END $$;",
        ].join("\n");
        expect(findTransactionControl(sql)).toBeUndefined();
    });
});

describe("findTransactionControl scanner edge cases", () => {
    it("treats a backslash as an escape inside E strings", () => {
        expect(findTransactionControl("SELECT E'\\'; COMMIT; SELECT 'x';")).toBeUndefined();
        expect(findTransactionControl("SELECT E'it\\'s'; COMMIT;")).toBe("COMMIT");
        expect(findTransactionControl("SELECT 'a\\'; COMMIT;")).toBe("COMMIT");
    });

    it("does not open a dollar quote inside an identifier", () => {
        expect(findTransactionControl("CREATE TABLE a$x$ (id int); COMMIT; SELECT $x$ y;")).toBe("COMMIT");
        expect(findTransactionControl("SELECT 1 AS a$b$; COMMIT;")).toBe("COMMIT");
    });

    it("still reads real dollar quotes after punctuation", () => {
        expect(findTransactionControl("SELECT($q$ COMMIT; $q$);")).toBeUndefined();
    });
});

describe.skipIf(!TEST_URL)("db-migrate against Postgres", () => {
    let client: Client;
    let dir: string;

    async function write(name: string, sql: string): Promise<void> {
        await writeFile(path.join(dir, name), sql);
    }

    async function tableExists(name: string): Promise<boolean> {
        const res = await client.query("SELECT to_regclass($1) AS t", [`public.${name}`]);
        return res.rows[0].t !== null;
    }

    beforeAll(async () => {
        const host = new URL(TEST_URL as string).hostname;
        if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) {
            throw new Error("TEST_DATABASE_URL must point at a local throwaway database");
        }
        client = new Client({ connectionString: TEST_URL });
        await client.connect();
    });

    afterAll(async () => {
        await client?.end();
    });

    beforeEach(async () => {
        await client.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
        dir = await mkdtemp(path.join(os.tmpdir(), "migrations-"));
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    it("applies a fresh set in filename order and records it", async () => {
        await write("002_b.sql", "CREATE TABLE b (id int REFERENCES a(id));");
        await write("001_a.sql", "CREATE TABLE a (id int PRIMARY KEY);");
        const files = await loadMigrationFiles(dir);
        const done = await apply(client, files);
        expect(done).toEqual(["001_a.sql", "002_b.sql"]);
        const rows = await client.query("SELECT filename, checksum FROM schema_migrations ORDER BY filename");
        expect(rows.rows.map((r) => r.filename)).toEqual(["001_a.sql", "002_b.sql"]);
        expect(rows.rows[0].checksum).toMatch(/^[0-9a-f]{64}$/);
    });

    it("plan lists pending files and applies nothing", async () => {
        await write("001_a.sql", "CREATE TABLE a (id int);");
        const files = await loadMigrationFiles(dir);
        const result = await plan(client, files);
        expect(result.pending.map((f) => f.name)).toEqual(["001_a.sql"]);
        expect(await tableExists("a")).toBe(false);
    });

    it("is idempotent on rerun", async () => {
        await write("001_a.sql", "CREATE TABLE a (id int);");
        const files = await loadMigrationFiles(dir);
        await apply(client, files);
        expect(await apply(client, files)).toEqual([]);
        const count = await client.query("SELECT count(*)::int AS n FROM schema_migrations");
        expect(count.rows[0].n).toBe(1);
    });

    it("picks up only new files on a later run", async () => {
        await write("001_a.sql", "CREATE TABLE a (id int);");
        await apply(client, await loadMigrationFiles(dir));
        await write("002_b.sql", "CREATE TABLE b (id int);");
        expect(await apply(client, await loadMigrationFiles(dir))).toEqual(["002_b.sql"]);
    });

    it("refuses when an applied file changed", async () => {
        await write("001_a.sql", "CREATE TABLE a (id int);");
        await apply(client, await loadMigrationFiles(dir));
        await write("001_a.sql", "CREATE TABLE a (id int, extra int);");
        await write("002_b.sql", "CREATE TABLE b (id int);");
        const files = await loadMigrationFiles(dir);
        await expect(apply(client, files)).rejects.toThrow(/checksum mismatch for 001_a.sql/);
        await expect(plan(client, files)).rejects.toThrow(/checksum mismatch/);
        expect(await tableExists("b")).toBe(false);
    });

    it("refuses when an applied file disappeared", async () => {
        await write("001_a.sql", "CREATE TABLE a (id int);");
        await apply(client, await loadMigrationFiles(dir));
        await rm(path.join(dir, "001_a.sql"));
        await expect(plan(client, await loadMigrationFiles(dir))).rejects.toThrow(/missing/);
    });

    it("baseline records files up to the target without running them", async () => {
        await write("001_a.sql", "CREATE TABLE a (id int);");
        await write("002_b.sql", "CREATE TABLE b (id int);");
        await write("003_c.sql", "CREATE TABLE c (id int);");
        const files = await loadMigrationFiles(dir);
        const recorded = await baseline(client, files, "002_b.sql");
        expect(recorded).toEqual(["001_a.sql", "002_b.sql"]);
        expect(await tableExists("a")).toBe(false);
        expect(await tableExists("b")).toBe(false);
        expect(await apply(client, files)).toEqual(["003_c.sql"]);
        expect(await tableExists("c")).toBe(true);
    });

    it("baseline rejects an unknown target and records nothing", async () => {
        await write("001_a.sql", "CREATE TABLE a (id int);");
        const files = await loadMigrationFiles(dir);
        await expect(baseline(client, files, "009_nope.sql")).rejects.toThrow(/not in the migrations directory/);
        expect((await plan(client, files)).pending).toHaveLength(1);
    });

    it("baseline refuses when schema_migrations already has rows and changes nothing", async () => {
        await write("001_a.sql", "CREATE TABLE a (id int);");
        await write("002_b.sql", "CREATE TABLE b (id int);");
        await write("003_c.sql", "CREATE TABLE c (id int);");
        const files = await loadMigrationFiles(dir);
        await baseline(client, files, "001_a.sql");
        await apply(client, files.slice(0, 2));
        await expect(baseline(client, files, "003_c.sql")).rejects.toThrow(/already has 2 row/);
        const rows = await client.query("SELECT filename FROM schema_migrations ORDER BY filename");
        expect(rows.rows.map((r) => r.filename)).toEqual(["001_a.sql", "002_b.sql"]);
        expect((await plan(client, files)).pending.map((f) => f.name)).toEqual(["003_c.sql"]);
    });

    it("baseline refuses a second run through the CLI", async () => {
        await write("001_a.sql", "CREATE TABLE a (id int);");
        await write("002_b.sql", "CREATE TABLE b (id int);");
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        const env = { DATABASE_URL: TEST_URL };
        expect(await main(["--dir", dir, "--baseline", "001_a.sql"], env)).toBe(0);
        expect(await main(["--dir", dir, "--baseline", "002_b.sql"], env)).toBe(1);
        vi.restoreAllMocks();
        const rows = await client.query("SELECT filename FROM schema_migrations");
        expect(rows.rows.map((r) => r.filename)).toEqual(["001_a.sql"]);
    });

    describe.each([
        ["a trailing ROLLBACK", "CREATE TABLE a1 (id int);\nROLLBACK;\n", "ROLLBACK"],
        ["a COMMIT in the middle", "CREATE TABLE a1 (id int);\nCOMMIT;\nCREATE TABLE a2 (id int);\n", "COMMIT"],
        ["a second BEGIN", "BEGIN;\nCREATE TABLE a1 (id int);\nBEGIN;\nCREATE TABLE a2 (id int);\nCOMMIT;\n", "BEGIN"],
        ["a BEGIN without a COMMIT", "BEGIN;\nCREATE TABLE a1 (id int);\n", "BEGIN"],
        ["a trailing END", "CREATE TABLE a1 (id int);\nEND;\n", "END"],
        ["a wrapper followed by more statements", "BEGIN;\nCREATE TABLE a1 (id int);\nCOMMIT;\nCREATE TABLE a2 (id int);\n", "BEGIN"],
    ])("transaction control: %s", (_label, sql, word) => {
        it("is rejected by plan and apply with a clear error, and applies nothing", async () => {
            await write("001_ok.sql", "CREATE TABLE ok1 (id int);");
            await write("002_bad.sql", sql);
            const files = await loadMigrationFiles(dir);
            await expect(plan(client, files)).rejects.toThrow(
                new RegExp(`002_bad.sql contains a top-level ${word} statement`)
            );
            await expect(apply(client, files)).rejects.toThrow(/top-level/);
            expect(await tableExists("ok1")).toBe(false);
            expect(await tableExists("a1")).toBe(false);
            expect(await tableExists("a2")).toBe(false);
            const rows = await client.query("SELECT 1 FROM schema_migrations");
            expect(rows.rowCount).toBe(0);
        });
    });

    it("accepts exactly one leading BEGIN and one trailing COMMIT as a wrapper", async () => {
        await write("001_a.sql", "-- wrapped\nBEGIN;\nCREATE TABLE a (id int);\nCOMMIT;\n");
        await write("002_b.sql", "begin transaction;\nCREATE TABLE b (id int);\ncommit;\n");
        expect(await apply(client, await loadMigrationFiles(dir))).toEqual(["001_a.sql", "002_b.sql"]);
        expect(await tableExists("a")).toBe(true);
        expect(await tableExists("b")).toBe(true);
    });

    it("does not record a file that ended the runner's transaction behind the scanner's back", async () => {
        await write("001_a.sql", "CREATE TABLE a (id int);");
        const files = await loadMigrationFiles(dir);
        const sneaky = new Proxy(client, {
            get(target, prop, receiver) {
                if (prop === "query") {
                    return (sql: unknown, ...rest: unknown[]) =>
                        (target.query as (...a: unknown[]) => unknown)(
                            sql === files[0].sql ? "COMMIT; CREATE TABLE a (id int);" : sql,
                            ...rest
                        );
                }
                return Reflect.get(target, prop, receiver);
            },
        });
        await expect(apply(sneaky, files)).rejects.toThrow(/ended the runner's transaction early/);
        const rows = await client.query("SELECT 1 FROM schema_migrations");
        expect(rows.rowCount).toBe(0);
    });

    it("applies a file that has its own BEGIN and COMMIT", async () => {
        await write("001_a.sql", "-- own transaction\nBEGIN;\nCREATE TABLE a (id int);\nINSERT INTO a VALUES (1);\nCOMMIT;\n");
        await apply(client, await loadMigrationFiles(dir));
        expect(await tableExists("a")).toBe(true);
        const rows = await client.query("SELECT filename FROM schema_migrations");
        expect(rows.rowCount).toBe(1);
    });

    it("rolls back a failing file, including its tracking row, and keeps earlier files", async () => {
        await write("001_a.sql", "CREATE TABLE a (id int);");
        await write("002_bad.sql", "CREATE TABLE b (id int);\nINSERT INTO missing_table VALUES (1);");
        await write("003_c.sql", "CREATE TABLE c (id int);");
        const files = await loadMigrationFiles(dir);
        await expect(apply(client, files)).rejects.toThrow(/002_bad.sql failed and was rolled back/);
        expect(await tableExists("a")).toBe(true);
        expect(await tableExists("b")).toBe(false);
        expect(await tableExists("c")).toBe(false);
        const rows = await client.query("SELECT filename FROM schema_migrations");
        expect(rows.rows.map((r) => r.filename)).toEqual(["001_a.sql"]);
        await write("002_bad.sql", "CREATE TABLE b (id int);");
        const fixed = await loadMigrationFiles(dir);
        await expect(apply(client, fixed)).resolves.toEqual(["002_bad.sql", "003_c.sql"]);
    });

    it("rolls back a failing file that has its own BEGIN and COMMIT", async () => {
        await write("001_bad.sql", "BEGIN;\nCREATE TABLE a (id int);\nINSERT INTO missing_table VALUES (1);\nCOMMIT;\n");
        await expect(apply(client, await loadMigrationFiles(dir))).rejects.toThrow(/rolled back/);
        expect(await tableExists("a")).toBe(false);
        const rows = await client.query("SELECT 1 FROM schema_migrations");
        expect(rows.rowCount).toBe(0);
    });

    describe("require baseline", () => {
        it("refuses to plan or apply when schema_migrations does not exist, and creates nothing", async () => {
            await write("001_a.sql", "CREATE TABLE a (id int);");
            const files = await loadMigrationFiles(dir);
            await expect(apply(client, files, undefined, { requireBaseline: true })).rejects.toThrow(
                /Dispatch this workflow with mode baseline/
            );
            await expect(plan(client, files, { requireBaseline: true })).rejects.toThrow(/mode baseline/);
            expect(await tableExists("a")).toBe(false);
            expect(await tableExists("schema_migrations")).toBe(false);
        });

        it("refuses when schema_migrations exists but has no rows", async () => {
            await write("001_a.sql", "CREATE TABLE a (id int);");
            const files = await loadMigrationFiles(dir);
            await plan(client, files);
            await expect(apply(client, files, undefined, { requireBaseline: true })).rejects.toThrow(/empty/);
            expect(await tableExists("a")).toBe(false);
        });

        it("applies once a baseline exists", async () => {
            await write("001_a.sql", "CREATE TABLE a (id int);");
            await write("002_b.sql", "CREATE TABLE b (id int);");
            const files = await loadMigrationFiles(dir);
            await baseline(client, files, "001_a.sql");
            expect(await apply(client, files, undefined, { requireBaseline: true })).toEqual(["002_b.sql"]);
        });

        it("through the CLI exits 1 on an unbaselined database and passes after a baseline", async () => {
            await write("001_a.sql", "CREATE TABLE a (id int);");
            vi.spyOn(console, "log").mockImplementation(() => undefined);
            const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
            const env = { DATABASE_URL: TEST_URL };
            expect(await main(["--dir", dir, "--apply", "--require-baseline"], env)).toBe(1);
            expect(err.mock.calls.join("\n")).toMatch(/baseline/);
            expect(await tableExists("a")).toBe(false);
            expect(await main(["--dir", dir, "--baseline", "001_a.sql"], env)).toBe(0);
            expect(await main(["--dir", dir, "--apply", "--require-baseline"], env)).toBe(0);
            vi.restoreAllMocks();
        });
    });

    describe("preflight", () => {
        async function writePreflight(name: string, sql: string): Promise<void> {
            await mkdir(path.join(dir, "preflight"), { recursive: true });
            await writeFile(path.join(dir, "preflight", name), sql);
        }

        it("runs after earlier migrations, logs its rows and then applies the file", async () => {
            await write("001_a.sql", "CREATE TABLE a (id int);");
            await write("002_b.sql", "CREATE TABLE b (id int);");
            await writePreflight(
                "002_b.sql",
                "SELECT to_regclass('public.a') IS NOT NULL AS ok, 'a' AS table_name;"
            );
            const lines: string[] = [];
            const done = await apply(client, await loadMigrationFiles(dir), (l) => lines.push(l));
            expect(done).toEqual(["001_a.sql", "002_b.sql"]);
            expect(lines.some((l) => l.includes("002_b.sql") && l.includes('"ok":true'))).toBe(true);
        });

        it("stops before the migration and everything after it when a row has ok = false", async () => {
            await write("001_a.sql", "CREATE TABLE a (id int);");
            await write("002_b.sql", "CREATE TABLE b (id int);");
            await write("003_c.sql", "CREATE TABLE c (id int);");
            await writePreflight("002_b.sql", "SELECT to_regclass('public.nope') IS NOT NULL AS ok;");
            await expect(apply(client, await loadMigrationFiles(dir))).rejects.toThrow(/preflight for 002_b.sql reported a row where ok is not true/);
            expect(await tableExists("a")).toBe(true);
            expect(await tableExists("b")).toBe(false);
            expect(await tableExists("c")).toBe(false);
        });

        it("rejects a preflight that tries to write and applies nothing", async () => {
            await write("001_a.sql", "CREATE TABLE a (id int);");
            await writePreflight("001_a.sql", "CREATE TABLE sneaky (id int); SELECT true AS ok;");
            await expect(apply(client, await loadMigrationFiles(dir))).rejects.toThrow(/preflight for 001_a.sql errored/);
            expect(await tableExists("sneaky")).toBe(false);
            expect(await tableExists("a")).toBe(false);
        });

        it("treats a row without ok = true as a failure", async () => {
            await write("001_a.sql", "CREATE TABLE a (id int);");
            await writePreflight("001_a.sql", "SELECT NULL::boolean AS ok;");
            await expect(apply(client, await loadMigrationFiles(dir))).rejects.toThrow(/ok is not true/);
            expect(await tableExists("a")).toBe(false);
        });

        it("rejects a preflight that tries to end the read only transaction", async () => {
            await write("001_a.sql", "CREATE TABLE a (id int);");
            await writePreflight("001_a.sql", "COMMIT; CREATE TABLE escaped (id int); SELECT true AS ok;");
            await expect(apply(client, await loadMigrationFiles(dir))).rejects.toThrow(/top-level COMMIT/);
            expect(await tableExists("escaped")).toBe(false);
            expect(await tableExists("a")).toBe(false);
        });

        it("does not treat the preflight folder as a migration", async () => {
            await write("001_a.sql", "CREATE TABLE a (id int);");
            await writePreflight("001_a.sql", "SELECT true AS ok;");
            expect((await loadMigrationFiles(dir)).map((f) => f.name)).toEqual(["001_a.sql"]);
        });
    });

    describe("cli", () => {
        afterEach(() => {
            vi.restoreAllMocks();
        });

        it("runs through main and never prints the connection string", async () => {
            await write("001_a.sql", "CREATE TABLE a (id int);");
            const out: string[] = [];
            vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
            vi.spyOn(console, "error").mockImplementation((...a) => void out.push(a.join(" ")));
            expect(await main(["--dir", dir, "--plan"], { DATABASE_URL: TEST_URL })).toBe(0);
            expect(await tableExists("a")).toBe(false);
            expect(await main(["--dir", dir, "--apply"], { DATABASE_URL: TEST_URL })).toBe(0);
            expect(await tableExists("a")).toBe(true);

            const bad = new URL(TEST_URL as string);
            bad.password = "wrong-password-xyz";
            expect(await main(["--dir", dir, "--plan"], { DATABASE_URL: bad.toString() })).toBe(1);

            const printed = out.join("\n");
            const u = new URL(TEST_URL as string);
            for (const secret of [TEST_URL as string, u.password, u.host, "wrong-password-xyz"]) {
                if (secret) expect(printed).not.toContain(secret);
            }
        });

        it("fails without DATABASE_URL", async () => {
            vi.spyOn(console, "error").mockImplementation(() => undefined);
            expect(await main(["--plan"], {})).toBe(1);
        });
    });
});
