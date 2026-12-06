import { readFileSync } from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { findTransactionControl, stripOuterTransaction } from "@/scripts/db-migrate";

const read = (...p: string[]) => readFileSync(path.join(process.cwd(), ...p), "utf8");
const migration = read("migrations", "018_add_society_intelligence.sql");
const preflight = read("migrations", "preflight", "018_add_society_intelligence.sql");

const sqlOnly = (text: string) => text.replace(/--[^\n]*/g, "");

describe("migration 018", () => {
    it("passes the runner's transaction scanner as one BEGIN and one COMMIT wrapper", () => {
        expect(findTransactionControl(migration)).toBe("BEGIN");
        const body = stripOuterTransaction(migration);
        expect(body).not.toBe(migration);
        expect(findTransactionControl(body)).toBeUndefined();
    });

    it("sets a lock timeout because it adds foreign keys to users", () => {
        expect(sqlOnly(migration)).toMatch(/SET LOCAL lock_timeout = '5s';/);
    });

    it("has a preflight that checks exactly the tables it creates", () => {
        const created = [
            ...sqlOnly(migration).matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g),
        ]
            .map((m) => m[1])
            .sort();
        const checked = [...sqlOnly(preflight).matchAll(/^\s+'(\w+)',?$/gm)]
            .map((m) => m[1])
            .sort();
        expect(created).toHaveLength(10);
        expect(checked).toEqual(created);
    });

    it("makes a society slug unique per university, not across the table", () => {
        const sql = sqlOnly(migration);
        const societies = sql.match(/CREATE TABLE IF NOT EXISTS societies \(([\s\S]*?)\n\);/)?.[1] ?? "";
        expect(societies).toMatch(/UNIQUE \(university_id, slug\)/);
        expect(societies).not.toMatch(/\bslug\s+TEXT NOT NULL UNIQUE/);
    });

    it("keeps the preflight read-only, transaction-free and ok-only-when-absent", () => {
        const sql = sqlOnly(preflight);
        expect(findTransactionControl(preflight)).toBeUndefined();
        expect(sql).not.toMatch(/\b(CREATE|INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b/i);
        expect(sql).toMatch(/to_regclass\('public\.' \|\| name\) IS NULL AS ok/);
    });
});
