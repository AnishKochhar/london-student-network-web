import { describe, it, expect } from "vitest";
import { hasEventStarted } from "./event-timing";

const now = new Date("2026-12-07T12:00:00.000Z");

describe("hasEventStarted", () => {
    it("drops reminders for events that already started", () => {
        expect(hasEventStarted("2026-03-10T18:00:00.000Z", now)).toBe(true);
        expect(hasEventStarted(new Date("2026-12-07T11:59:59.000Z"), now)).toBe(true);
    });

    it("keeps reminders for events still to come", () => {
        expect(hasEventStarted("2026-12-07T12:00:01.000Z", now)).toBe(false);
        expect(hasEventStarted(new Date("2027-01-01T00:00:00.000Z"), now)).toBe(false);
    });

    it("does not drop when the start is missing or unreadable", () => {
        expect(hasEventStarted(undefined, now)).toBe(false);
        expect(hasEventStarted(null, now)).toBe(false);
        expect(hasEventStarted("not a date", now)).toBe(false);
    });
});
