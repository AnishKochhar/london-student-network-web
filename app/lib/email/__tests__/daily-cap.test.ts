import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockSqlFn } = vi.hoisted(() => ({ mockSqlFn: vi.fn() }));

vi.mock("@vercel/postgres", () => ({ sql: mockSqlFn }));

import {
    evaluateBulkAllowance,
    nextUtcMidnight,
    releaseSlot,
    reserveSlot,
    utcDay,
} from "../daily-cap";
import { getDailyLimits } from "../config";

const limits = { dailyLimit: 300, campaignBudget: 200 };

describe("getDailyLimits", () => {
    it("defaults to 300 per day and a 200 campaign budget", () => {
        expect(getDailyLimits({} as NodeJS.ProcessEnv)).toEqual(limits);
    });

    it("reads the overrides from the environment", () => {
        expect(
            getDailyLimits({
                EMAIL_DAILY_LIMIT: "100",
                EMAIL_CAMPAIGN_DAILY_BUDGET: "40",
            } as unknown as NodeJS.ProcessEnv),
        ).toEqual({ dailyLimit: 100, campaignBudget: 40 });
    });

    it("never lets the campaign budget exceed the daily limit", () => {
        expect(
            getDailyLimits({
                EMAIL_DAILY_LIMIT: "50",
                EMAIL_CAMPAIGN_DAILY_BUDGET: "200",
            } as unknown as NodeJS.ProcessEnv),
        ).toEqual({ dailyLimit: 50, campaignBudget: 50 });
    });

    it("falls back to the defaults for junk values", () => {
        expect(
            getDailyLimits({
                EMAIL_DAILY_LIMIT: "lots",
                EMAIL_CAMPAIGN_DAILY_BUDGET: "-5",
            } as unknown as NodeJS.ProcessEnv),
        ).toEqual(limits);
    });
});

describe("utc day helpers", () => {
    it("uses the UTC date, not the local one", () => {
        expect(utcDay(new Date("2026-12-07T23:59:59.000Z"))).toBe("2026-12-07");
        expect(utcDay(new Date("2026-12-08T00:00:00.000Z"))).toBe("2026-12-08");
    });

    it("finds the next UTC midnight", () => {
        expect(nextUtcMidnight(new Date("2026-12-07T14:22:00.000Z")).toISOString()).toBe(
            "2026-12-08T00:00:00.000Z",
        );
        expect(nextUtcMidnight(new Date("2026-12-31T23:00:00.000Z")).toISOString()).toBe(
            "2027-01-01T00:00:00.000Z",
        );
    });
});

describe("evaluateBulkAllowance", () => {
    it("allows bulk mail up to the campaign budget", () => {
        expect(evaluateBulkAllowance({ transactional: 0, bulk: 0 }, limits)).toEqual({
            allowed: true,
            remaining: 200,
        });
        expect(evaluateBulkAllowance({ transactional: 10, bulk: 199 }, limits)).toEqual({
            allowed: true,
            remaining: 1,
        });
    });

    it("stops bulk mail once the campaign budget is used", () => {
        expect(evaluateBulkAllowance({ transactional: 0, bulk: 200 }, limits)).toEqual({
            allowed: false,
            remaining: 0,
            reason: "campaign_budget",
        });
    });

    it("stops bulk mail when transactional mail has used the shared daily limit", () => {
        expect(evaluateBulkAllowance({ transactional: 150, bulk: 150 }, limits)).toEqual({
            allowed: false,
            remaining: 0,
            reason: "daily_limit",
        });
        expect(evaluateBulkAllowance({ transactional: 250, bulk: 10 }, limits).remaining).toBe(40);
    });
});

describe("reserveSlot", () => {
    beforeEach(() => {
        mockSqlFn.mockReset();
    });

    it("always gives transactional mail a slot, even over the daily limit", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mockSqlFn.mockResolvedValue({ rows: [{ transactional_count: 301, bulk_count: 0 }] });

        await expect(reserveSlot("transactional", limits)).resolves.toBe(true);
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
    });

    it("gives bulk mail a slot when the guarded upsert returns a row", async () => {
        mockSqlFn.mockResolvedValue({ rows: [{ bulk_count: 5 }] });
        await expect(reserveSlot("bulk", limits)).resolves.toBe(true);
    });

    it("refuses bulk mail when the guarded upsert returns no row", async () => {
        mockSqlFn.mockResolvedValue({ rows: [] });
        await expect(reserveSlot("bulk", limits)).resolves.toBe(false);
    });

    it("refuses bulk mail without touching the database when the budget is zero", async () => {
        await expect(reserveSlot("bulk", { dailyLimit: 300, campaignBudget: 0 })).resolves.toBe(
            false,
        );
        expect(mockSqlFn).not.toHaveBeenCalled();
    });

    it("counts against the UTC day of the send", async () => {
        mockSqlFn.mockResolvedValue({ rows: [{ bulk_count: 1 }] });
        await reserveSlot("bulk", limits, new Date("2026-12-07T23:30:00.000Z"));
        expect(mockSqlFn.mock.calls[0]).toContain("2026-12-07");

        await reserveSlot("bulk", limits, new Date("2026-12-08T00:30:00.000Z"));
        expect(mockSqlFn.mock.calls[1]).toContain("2026-12-08");
    });

    it("releases a slot", async () => {
        mockSqlFn.mockResolvedValue({ rows: [] });
        await releaseSlot("bulk", new Date("2026-12-07T10:00:00.000Z"));
        expect(mockSqlFn).toHaveBeenCalledTimes(1);
        expect((mockSqlFn.mock.calls[0][0] as string[]).join("?")).toContain("bulk_count");
    });
});
