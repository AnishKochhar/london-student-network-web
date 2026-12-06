import { beforeEach, describe, expect, it, vi } from "vitest";

const currentUser = vi.fn();
const getSocietyById = vi.fn();
const recordInteraction = vi.fn();

vi.mock("@/app/lib/societies/api-helpers", () => ({
    currentUser: () => currentUser(),
}));
vi.mock("@/app/lib/societies/queries", () => ({
    getSocietyById: (id: string) => getSocietyById(id),
}));
vi.mock("@/app/lib/societies/mutations", () => ({
    recordInteraction: (...args: unknown[]) => recordInteraction(...args),
}));

import { POST } from "./route";
import { MAX_BODY_BYTES } from "@/app/lib/opportunities/interaction-limits";
import { rateLimitConfigs } from "@/app/lib/rate-limit";

const SOCIETY = "11111111-2222-4333-8444-555555555555";

let ipCounter = 0;
function freshIp() {
    ipCounter += 1;
    return `203.0.113.${ipCounter}`;
}

function call(body: unknown, opts: { ip?: string; raw?: string } = {}) {
    return POST(
        new Request("http://localhost/api/society-interactions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-forwarded-for": opts.ip ?? freshIp(),
            },
            body: opts.raw ?? JSON.stringify(body),
        }),
    );
}

describe("POST /api/society-interactions", () => {
    beforeEach(() => {
        currentUser.mockReset().mockResolvedValue(null);
        getSocietyById
            .mockReset()
            .mockResolvedValue({ id: SOCIETY, status: "published", isPublic: true });
        recordInteraction.mockReset().mockResolvedValue(undefined);
    });

    it("records a valid event", async () => {
        const res = await call({
            societyId: SOCIETY,
            type: "website_click",
            metadata: { source: "profile", rank: 2 },
        });
        expect(res.status).toBe(200);
        expect(recordInteraction).toHaveBeenCalledWith(SOCIETY, "website_click", {
            userId: null,
            metadata: { source: "profile", rank: 2 },
        });
    });

    it.each(["save", "unsave", "delete_everything", 7])("rejects type %s", async (type) => {
        const res = await call({ societyId: SOCIETY, type });
        expect(res.status).toBe(400);
        expect(recordInteraction).not.toHaveBeenCalled();
    });

    it.each(["abc", "1; drop table societies", 5, null])("rejects societyId %s", async (societyId) => {
        const res = await call({ societyId, type: "profile_view" });
        expect(res.status).toBe(400);
        expect(getSocietyById).not.toHaveBeenCalled();
        expect(recordInteraction).not.toHaveBeenCalled();
    });

    it("rejects an oversized body", async () => {
        const res = await call({
            societyId: SOCIETY,
            type: "profile_view",
            metadata: { blob: "x".repeat(MAX_BODY_BYTES + 1) },
        });
        expect(res.status).toBe(413);
        expect(recordInteraction).not.toHaveBeenCalled();
    });

    it("rejects on Content-Length before reading the body", async () => {
        const text = vi.fn();
        const req = {
            headers: new Headers({
                "x-forwarded-for": freshIp(),
                "content-length": String(MAX_BODY_BYTES + 1),
            }),
            text,
        } as unknown as Request;
        const res = await POST(req);
        expect(res.status).toBe(413);
        expect(text).not.toHaveBeenCalled();
    });

    it.each([
        ["nested object", { a: { b: 1 } }],
        ["array", [1, 2]],
        ["too many keys", Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, 1]))],
        ["bad key", { "bad key!": 1 }],
        ["long string", { note: "x".repeat(201) }],
    ])("rejects invalid metadata: %s", async (_name, metadata) => {
        const res = await call({ societyId: SOCIETY, type: "profile_view", metadata });
        expect(res.status).toBe(400);
        expect(recordInteraction).not.toHaveBeenCalled();
    });

    it("rejects a non-JSON body", async () => {
        expect((await call(null, { raw: "not json" })).status).toBe(400);
    });

    it("returns 404 for a missing society", async () => {
        getSocietyById.mockResolvedValue(null);
        const res = await call({ societyId: SOCIETY, type: "profile_view" });
        expect(res.status).toBe(404);
        expect(recordInteraction).not.toHaveBeenCalled();
    });

    it.each([
        ["draft", { status: "draft", isPublic: true }],
        ["published but not public", { status: "published", isPublic: false }],
    ])("returns 404 for a %s society", async (_n, partial) => {
        getSocietyById.mockResolvedValue({ id: SOCIETY, ...partial });
        const res = await call({ societyId: SOCIETY, type: "profile_view" });
        expect(res.status).toBe(404);
        expect(recordInteraction).not.toHaveBeenCalled();
    });

    it("returns 429 once the per-IP limit is hit", async () => {
        const ip = freshIp();
        const max = rateLimitConfigs.general.maxRequests;
        for (let i = 0; i < max; i++) {
            expect((await call({ societyId: SOCIETY, type: "profile_view" }, { ip })).status).toBe(200);
        }
        const res = await call({ societyId: SOCIETY, type: "profile_view" }, { ip });
        expect(res.status).toBe(429);
        expect(res.headers.get("Retry-After")).toBeTruthy();
        expect(recordInteraction).toHaveBeenCalledTimes(max);
    });

    it("rate limits per signed-in user across IPs", async () => {
        currentUser.mockResolvedValue({ id: "user-1" });
        const max = rateLimitConfigs.general.maxRequests;
        for (let i = 0; i < max; i++) {
            expect((await call({ societyId: SOCIETY, type: "profile_view" })).status).toBe(200);
        }
        expect((await call({ societyId: SOCIETY, type: "profile_view" })).status).toBe(429);
    });
});
