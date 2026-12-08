import { afterEach, describe, expect, it, vi } from "vitest";
import { isBuildWithoutDatabase } from "./build-phase";

describe("isBuildWithoutDatabase", () => {
    afterEach(() => vi.unstubAllEnvs());

    it("is true during the production build when no database is configured", () => {
        vi.stubEnv("NEXT_PHASE", "phase-production-build");
        vi.stubEnv("POSTGRES_URL", "");
        expect(isBuildWithoutDatabase()).toBe(true);
    });

    it("is false during the build when a database is configured", () => {
        vi.stubEnv("NEXT_PHASE", "phase-production-build");
        vi.stubEnv("POSTGRES_URL", "postgres://example");
        expect(isBuildWithoutDatabase()).toBe(false);
    });

    it("is false at runtime even without a database", () => {
        vi.stubEnv("NEXT_PHASE", "phase-production-server");
        vi.stubEnv("POSTGRES_URL", "");
        expect(isBuildWithoutDatabase()).toBe(false);
    });
});
