import { createHash } from "crypto";
import { readdir, readFile } from "fs/promises";
import path from "path";
import { Client } from "pg";

export const TRACKING_TABLE = "schema_migrations";
const PREFLIGHT_DIR = "preflight";
const LOCK_KEY = 7_251_900_017;

export interface MigrationFile {
    name: string;
    checksum: string;
    sql: string;
    preflight?: string;
}

export interface AppliedMigration {
    filename: string;
    checksum: string;
}

export interface Plan {
    applied: string[];
    pending: MigrationFile[];
}

export class MigrationError extends Error {}

export function checksumOf(content: string | Buffer): string {
    return createHash("sha256").update(content).digest("hex");
}

export async function loadMigrationFiles(dir: string): Promise<MigrationFile[]> {
    const names = (await readdir(dir)).filter((n) => n.endsWith(".sql")).sort();
    const files: MigrationFile[] = [];
    for (const name of names) {
        const raw = await readFile(path.join(dir, name));
        files.push({
            name,
            checksum: checksumOf(raw),
            sql: raw.toString("utf8"),
            preflight: await readPreflight(dir, name),
        });
    }
    return files;
}

async function readPreflight(dir: string, name: string): Promise<string | undefined> {
    try {
        return await readFile(path.join(dir, PREFLIGHT_DIR, name), "utf8");
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw err;
    }
}

/**
 * Runs migrations/preflight/<same-name>.sql in a READ ONLY transaction that is
 * always rolled back. Result rows are printed as given, so a preflight should
 * select only table names and booleans. Any row whose `ok` column is not true
 * stops the run before the migration is applied.
 */
export async function runPreflight(
    client: Client,
    file: MigrationFile,
    log: (line: string) => void = () => {}
): Promise<void> {
    if (!file.preflight) return;
    const control = findTransactionControl(file.preflight);
    if (control) {
        throw new MigrationError(
            `preflight for ${file.name} contains a top-level ${control} statement. ` +
                `Preflights run inside the runner's READ ONLY transaction and must not control it.`
        );
    }
    let failed = false;
    await client.query("BEGIN READ ONLY");
    try {
        const raw = await client.query(file.preflight);
        const results = Array.isArray(raw) ? raw : [raw];
        for (const result of results) {
            for (const row of result.rows) {
                log(`check  ${file.name} ${JSON.stringify(row)}`);
                if ("ok" in row && row.ok !== true) failed = true;
            }
        }
    } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new MigrationError(`preflight for ${file.name} errored, nothing was applied: ${detail}`);
    } finally {
        await client.query("ROLLBACK").catch(() => undefined);
    }
    if (failed) {
        throw new MigrationError(`preflight for ${file.name} reported a row where ok is not true, nothing was applied`);
    }
}

const CONTROL_WORDS = new Set(["BEGIN", "COMMIT", "ROLLBACK", "END", "ABORT", "START"]);

const IDENTIFIER_CHAR = /[A-Za-z0-9_$\u0080-\uffff]/;

function maskLiteralsAndComments(sql: string): string {
    let out = "";
    let i = 0;
    while (i < sql.length) {
        const rest = sql.slice(i);
        let m: RegExpMatchArray | null;
        if ((m = rest.match(/^--[^\n]*/))) {
            out += " ";
            i += m[0].length;
        } else if (rest.startsWith("/*")) {
            let depth = 0;
            let j = i;
            while (j < sql.length) {
                if (sql.startsWith("/*", j)) {
                    depth++;
                    j += 2;
                } else if (sql.startsWith("*/", j)) {
                    depth--;
                    j += 2;
                    if (depth === 0) break;
                } else j++;
            }
            out += " ";
            i = j;
        } else if (rest[0] === "'" || rest[0] === '"') {
            const quote = rest[0];
            const escapes = quote === "'" && /[eE]/.test(sql[i - 1] ?? "") && !IDENTIFIER_CHAR.test(sql[i - 2] ?? "");
            let j = i + 1;
            while (j < sql.length) {
                if (escapes && sql[j] === "\\") j += 2;
                else if (sql[j] === quote) {
                    if (sql[j + 1] === quote) j += 2;
                    else break;
                } else j++;
            }
            out += " ";
            i = j + 1;
        } else if (!IDENTIFIER_CHAR.test(sql[i - 1] ?? "") && (m = rest.match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/))) {
            const end = sql.indexOf(m[0], i + m[0].length);
            out += " ";
            i = end === -1 ? sql.length : end + m[0].length;
        } else {
            out += sql[i];
            i++;
        }
    }
    return out;
}

/** The first transaction-control keyword that starts a top-level statement, if any. */
export function findTransactionControl(sql: string): string | undefined {
    for (const statement of maskLiteralsAndComments(sql).split(";")) {
        const word = statement.trim().split(/\s+/)[0]?.toUpperCase();
        if (word && CONTROL_WORDS.has(word)) return word;
    }
    return undefined;
}

const BEGIN_LINE = /^\s*(BEGIN|START\s+TRANSACTION)(\s+(TRANSACTION|WORK))?\s*;\s*$/i;
const COMMIT_LINE = /^\s*COMMIT(\s+(TRANSACTION|WORK))?\s*;\s*$/i;
const IGNORABLE_LINE = /^\s*(--.*)?$/;

/**
 * The runner wraps every file in its own transaction. A file that opens with
 * its own BEGIN and closes with COMMIT would end that transaction early and
 * leave the tracking insert outside it, so exactly one leading BEGIN and one
 * trailing COMMIT are accepted as a wrapper and removed. Any other top-level
 * transaction control is rejected by assertNoTransactionControl.
 */
export function stripOuterTransaction(sql: string): string {
    const lines = sql.split("\n");
    const first = lines.findIndex((l) => !IGNORABLE_LINE.test(l));
    let last = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
        if (!IGNORABLE_LINE.test(lines[i])) {
            last = i;
            break;
        }
    }
    if (first === -1 || first === last) return sql;
    if (BEGIN_LINE.test(lines[first]) && COMMIT_LINE.test(lines[last])) {
        lines[first] = "";
        lines[last] = "";
    }
    return lines.join("\n");
}

export function bodyOf(file: MigrationFile): string {
    return stripOuterTransaction(file.sql);
}

function assertNoTransactionControl(file: MigrationFile): void {
    const word = findTransactionControl(bodyOf(file));
    if (word) {
        throw new MigrationError(
            `${file.name} contains a top-level ${word} statement. The runner runs each file in its own ` +
                `transaction, so remove it (a single leading BEGIN and a single trailing COMMIT are accepted ` +
                `as a wrapper and stripped).`
        );
    }
}

async function ensureTrackingTable(client: Client): Promise<void> {
    await client.query(
        `CREATE TABLE IF NOT EXISTS ${TRACKING_TABLE} (
            filename   TEXT PRIMARY KEY,
            checksum   TEXT NOT NULL,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`
    );
}

async function readApplied(client: Client): Promise<AppliedMigration[]> {
    const res = await client.query<AppliedMigration>(
        `SELECT filename, checksum FROM ${TRACKING_TABLE} ORDER BY filename`
    );
    return res.rows;
}

export function buildPlan(files: MigrationFile[], applied: AppliedMigration[]): Plan {
    const onDisk = new Map(files.map((f) => [f.name, f]));
    const appliedNames = new Set<string>();
    for (const row of applied) {
        const file = onDisk.get(row.filename);
        if (!file) {
            throw new MigrationError(
                `${row.filename} is recorded as applied but is missing from the migrations directory`
            );
        }
        if (file.checksum !== row.checksum) {
            throw new MigrationError(
                `checksum mismatch for ${row.filename}: the file changed after it was applied. ` +
                    `Add a new migration instead of editing an applied one.`
            );
        }
        appliedNames.add(row.filename);
    }
    const pending = files.filter((f) => !appliedNames.has(f.name));
    pending.forEach(assertNoTransactionControl);
    return { applied: [...appliedNames].sort(), pending };
}

export interface PlanOptions {
    requireBaseline?: boolean;
}

async function assertBaselined(client: Client): Promise<void> {
    const found = await client.query("SELECT to_regclass($1) AS t", [`public.${TRACKING_TABLE}`]);
    const rows = found.rows[0].t
        ? (await client.query(`SELECT 1 FROM ${TRACKING_TABLE} LIMIT 1`)).rowCount
        : 0;
    if (!rows) {
        throw new MigrationError(
            `${TRACKING_TABLE} does not exist or is empty, so nothing is recorded as applied and every migration ` +
                `from 002 would run again. Dispatch this workflow with mode baseline and baseline_to ` +
                `<last hand-applied file> first. Nothing was changed.`
        );
    }
}

export async function plan(
    client: Client,
    files: MigrationFile[],
    options: PlanOptions = {}
): Promise<Plan> {
    if (options.requireBaseline) await assertBaselined(client);
    else await ensureTrackingTable(client);
    return buildPlan(files, await readApplied(client));
}

async function currentXid(client: Client): Promise<string> {
    const res = await client.query("SELECT txid_current()::text AS xid");
    return res.rows[0].xid;
}

export async function apply(
    client: Client,
    files: MigrationFile[],
    log: (line: string) => void = () => {},
    options: PlanOptions = {}
): Promise<string[]> {
    const { pending } = await plan(client, files, options);
    const done: string[] = [];
    for (const file of pending) {
        await runPreflight(client, file, log);
        await client.query("BEGIN");
        try {
            await client.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY]);
            const already = await client.query(
                `SELECT checksum FROM ${TRACKING_TABLE} WHERE filename = $1`,
                [file.name]
            );
            if (already.rowCount) {
                await client.query("ROLLBACK");
                log(`skip   ${file.name} (applied by another run)`);
                continue;
            }
            const before = await currentXid(client);
            await client.query(bodyOf(file));
            if ((await currentXid(client)) !== before) {
                throw new MigrationError(
                    `${file.name} ended the runner's transaction early, so it was not recorded`
                );
            }
            await client.query(
                `INSERT INTO ${TRACKING_TABLE} (filename, checksum) VALUES ($1, $2)`,
                [file.name, file.checksum]
            );
            await client.query("COMMIT");
        } catch (err) {
            await client.query("ROLLBACK").catch(() => undefined);
            const detail = err instanceof Error ? err.message : String(err);
            throw new MigrationError(`${file.name} failed and was rolled back: ${detail}`);
        }
        done.push(file.name);
        log(`apply  ${file.name}`);
    }
    return done;
}

export async function baseline(
    client: Client,
    files: MigrationFile[],
    upTo: string,
    log: (line: string) => void = () => {}
): Promise<string[]> {
    if (!files.some((f) => f.name === upTo)) {
        throw new MigrationError(`baseline target ${upTo} is not in the migrations directory`);
    }
    await ensureTrackingTable(client);
    await client.query("BEGIN");
    try {
        await client.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY]);
        const existing = await client.query(`SELECT count(*)::int AS n FROM ${TRACKING_TABLE}`);
        if (existing.rows[0].n > 0) {
            throw new MigrationError(
                `${TRACKING_TABLE} already has ${existing.rows[0].n} row(s). Baseline is a one-time step on a ` +
                    `database with nothing recorded; running it again could skip real migrations. Nothing was changed.`
            );
        }
        const toRecord = files.filter((f) => f.name <= upTo);
        for (const file of toRecord) {
            await client.query(
                `INSERT INTO ${TRACKING_TABLE} (filename, checksum) VALUES ($1, $2)`,
                [file.name, file.checksum]
            );
            log(`record ${file.name}`);
        }
        await client.query("COMMIT");
        return toRecord.map((f) => f.name);
    } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
    }
}

function scrub(message: string, url: string): string {
    const secrets = new Set<string>([url]);
    try {
        const u = new URL(url);
        for (const part of [u.password, decodeURIComponent(u.password)]) {
            if (part) secrets.add(part);
        }
        for (const part of [u.username, u.host, u.hostname, u.pathname.replace(/^\//, "")]) {
            if (part.length >= 4) secrets.add(part);
        }
    } catch {
        // an unparseable URL is still removed whole
    }
    let out = message;
    for (const s of [...secrets].sort((a, b) => b.length - a.length)) {
        out = out.split(s).join("[redacted]");
    }
    return out;
}

interface CliArgs {
    mode: "plan" | "apply" | "baseline";
    baselineTo?: string;
    requireBaseline: boolean;
    dir: string;
}

export function parseArgs(argv: string[]): CliArgs {
    let mode: CliArgs["mode"] | undefined;
    let baselineTo: string | undefined;
    let requireBaseline = false;
    let dir = path.resolve(__dirname, "../migrations");
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--plan") mode = "plan";
        else if (arg === "--apply") mode = "apply";
        else if (arg === "--baseline") {
            mode = "baseline";
            baselineTo = argv[++i];
            if (!baselineTo || baselineTo.startsWith("--")) {
                throw new MigrationError("--baseline needs a filename, for example 016_event_invitations.sql");
            }
        } else if (arg === "--require-baseline") requireBaseline = true;
        else if (arg === "--dir") {
            const value = argv[++i];
            if (!value) throw new MigrationError("--dir needs a path");
            dir = path.resolve(value);
        } else throw new MigrationError(`unknown argument ${arg}`);
    }
    if (!mode) throw new MigrationError("usage: db-migrate (--plan | --apply) [--require-baseline] | --baseline <up-to-filename>");
    if (mode === "baseline" && requireBaseline) {
        throw new MigrationError("--require-baseline cannot be combined with --baseline");
    }
    return { mode, baselineTo, requireBaseline, dir };
}

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
    const url = env.DATABASE_URL;
    try {
        const args = parseArgs(argv);
        if (!url) throw new MigrationError("DATABASE_URL is not set");
        const files = await loadMigrationFiles(args.dir);
        const client = new Client({ connectionString: url });
        await client.connect();
        try {
            const log = (line: string) => console.log(line);
            if (args.mode === "plan") {
                const p = await plan(client, files, { requireBaseline: args.requireBaseline });
                console.log(`applied: ${p.applied.length}`);
                console.log(`pending: ${p.pending.length}`);
                for (const f of p.pending) console.log(`  ${f.name}`);
            } else if (args.mode === "apply") {
                const done = await apply(client, files, log, { requireBaseline: args.requireBaseline });
                console.log(done.length ? `applied ${done.length} migration(s)` : "nothing to apply");
            } else {
                const done = await baseline(client, files, args.baselineTo as string, log);
                console.log(`baselined ${done.length} migration(s), none were executed`);
            }
        } finally {
            await client.end().catch(() => undefined);
        }
        return 0;
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`db-migrate: ${url ? scrub(message, url) : message}`);
        return 1;
    }
}

if (require.main === module) {
    main(process.argv.slice(2)).then((code) => process.exit(code));
}
