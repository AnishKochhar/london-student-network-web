import { describe, expect, it } from "vitest";
import { hasDb } from "./db";
import { DB_ENV_VARS } from "@/vitest.db-env";

describe("unit tests are hermetic", () => {
    it("has no database URL in the environment", () => {
        for (const name of DB_ENV_VARS) {
            expect(process.env[name], name).toBeUndefined();
        }
    });

    it("runs the societies data layer in in-memory mode", () => {
        expect(hasDb()).toBe(false);
    });
});
