import { describe, it, expect } from "vitest";
import { createFailureStreak } from "../failure-streak";

describe("createFailureStreak", () => {
    it("trips on the third identical failure in a row", () => {
        const streak = createFailureStreak();
        expect(streak.recordFailure("boom")).toBe(false);
        expect(streak.recordFailure("boom")).toBe(false);
        expect(streak.recordFailure("boom")).toBe(true);
        expect(streak.recordFailure("boom")).toBe(true);
    });

    it("ignores the recipient address when comparing errors", () => {
        const streak = createFailureStreak();
        streak.recordFailure("Brevo rejected a@x.com: nope");
        streak.recordFailure("Brevo rejected b@y.org: nope");
        expect(streak.recordFailure("Brevo rejected c@z.net: nope")).toBe(true);
    });

    it("resets on a different error or a success", () => {
        const streak = createFailureStreak();
        streak.recordFailure("a");
        streak.recordFailure("a");
        expect(streak.recordFailure("b")).toBe(false);
        streak.recordFailure("b");
        streak.recordSuccess();
        expect(streak.recordFailure("b")).toBe(false);
    });

    it("honours a custom limit", () => {
        const streak = createFailureStreak(2);
        streak.recordFailure("x");
        expect(streak.recordFailure("x")).toBe(true);
    });
});
