import { describe, it, expect } from "vitest";
import { createFailureStreak } from "../failure-streak";

describe("createFailureStreak", () => {
    it("trips on the third identical failure in a row and returns the failed ids", () => {
        const streak = createFailureStreak();
        expect(streak.recordFailure("boom", "1")).toBeNull();
        expect(streak.recordFailure("boom", "2")).toBeNull();
        expect(streak.recordFailure("boom", "3")).toEqual(["1", "2", "3"]);
        expect(streak.recordFailure("boom", "4")).toEqual(["1", "2", "3", "4"]);
    });

    it("ignores the recipient address when comparing errors", () => {
        const streak = createFailureStreak();
        streak.recordFailure("Brevo rejected a@x.com: nope", "1");
        streak.recordFailure("Brevo rejected b@y.org: nope", "2");
        expect(streak.recordFailure("Brevo rejected c@z.net: nope", "3")).toEqual(["1", "2", "3"]);
    });

    it("starts again on a different error or a success", () => {
        const streak = createFailureStreak();
        streak.recordFailure("a", "1");
        streak.recordFailure("a", "2");
        expect(streak.recordFailure("b", "3")).toBeNull();
        streak.recordFailure("b", "4");
        streak.recordSuccess();
        expect(streak.recordFailure("b", "5")).toBeNull();
        expect(streak.recordFailure("b", "6")).toBeNull();
        expect(streak.recordFailure("b", "7")).toEqual(["5", "6", "7"]);
    });

    it("honours a custom limit", () => {
        const streak = createFailureStreak(2);
        streak.recordFailure("x", "1");
        expect(streak.recordFailure("x", "2")).toEqual(["1", "2"]);
    });
});
