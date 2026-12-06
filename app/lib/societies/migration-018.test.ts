import { readFileSync } from "fs";
import path from "path";
import { describe, expect, it } from "vitest";

const read = (...p: string[]) => readFileSync(path.join(process.cwd(), ...p), "utf8");
const migration = read("migrations", "018_add_society_intelligence.sql");
const preflight = read("scripts", "preflight-018-society-tables.sql");

const sqlOnly = (text: string) => text.replace(/--[^\n]*/g, "");

describe("migration 018", () => {
    it("runs in a single transaction", () => {
        const statements = sqlOnly(migration)
            .split(";")
            .map((s) => s.trim())
            .filter(Boolean);
        expect(statements[0]).toBe("BEGIN");
        expect(statements[statements.length - 1]).toBe("COMMIT");
        expect(statements.filter((s) => /^(BEGIN|COMMIT|ROLLBACK)\b/i.test(s))).toHaveLength(2);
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

    it("keeps the preflight read-only", () => {
        const sql = sqlOnly(preflight);
        expect(sql).toMatch(/BEGIN READ ONLY/);
        expect(sql).not.toMatch(/\b(CREATE|INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b/i);
    });
});
