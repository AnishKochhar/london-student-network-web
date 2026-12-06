import { beforeEach, describe, expect, it, vi } from "vitest";

const currentUser = vi.fn();
const getOpportunityById = vi.fn();
const trackInteraction = vi.fn();

vi.mock("@/app/lib/opportunities/api-helpers", () => ({
    currentUser: () => currentUser(),
}));
vi.mock("@/app/lib/opportunities/queries", () => ({
    getOpportunityById: (id: string) => getOpportunityById(id),
}));
vi.mock("@/app/lib/opportunities/mutations", () => ({
    trackInteraction: (p: unknown) => trackInteraction(p),
}));

import { POST } from "./[id]/interactions/route";
import { MAX_BODY_BYTES } from "@/app/lib/opportunities/interaction-limits";
import { rateLimitConfigs } from "@/app/lib/rate-limit";

let ipCounter = 0;
function freshIp() {
    ipCounter += 1;
    return `203.0.113.${ipCounter}`;
}

function call(body: unknown, opts: { ip?: string; id?: string; raw?: string } = {}) {
    const req = new Request("http://localhost/api/opportunities/opp-1/interactions", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "x-forwarded-for": opts.ip ?? freshIp(),
        },
        body: opts.raw ?? JSON.stringify(body),
    });
    return POST(req, { params: Promise.resolve({ id: opts.id ?? "opp-1" }) });
}

describe("POST /api/opportunities/[id]/interactions", () => {
    beforeEach(() => {
        currentUser.mockReset().mockResolvedValue(null);
        getOpportunityById.mockReset().mockResolvedValue({ id: "opp-1", status: "published" });
        trackInteraction.mockReset().mockResolvedValue(undefined);
    });

    it("records a valid event", async () => {
        const res = await call({ eventType: "view", metadata: { source: "list", rank: 3 } });
        expect(res.status).toBe(200);
        expect(trackInteraction).toHaveBeenCalledWith({
            userId: null,
            opportunityId: "opp-1",
            eventType: "view",
            metadata: { source: "list", rank: 3 },
        });
    });

    it("rejects an unknown event type", async () => {
        const res = await call({ eventType: "delete_everything" });
        expect(res.status).toBe(400);
        expect(trackInteraction).not.toHaveBeenCalled();
    });

    it("rejects save and unsave, which have their own endpoint", async () => {
        expect((await call({ eventType: "save" })).status).toBe(400);
    });

    it("rejects an oversized body", async () => {
        const res = await call({
            eventType: "view",
            metadata: { blob: "x".repeat(MAX_BODY_BYTES + 1) },
        });
        expect(res.status).toBe(413);
        expect(trackInteraction).not.toHaveBeenCalled();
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
        const res = await POST(req, { params: Promise.resolve({ id: "opp-1" }) });
        expect(res.status).toBe(413);
        expect(text).not.toHaveBeenCalled();
        expect(trackInteraction).not.toHaveBeenCalled();
    });

    it.each([
        ["nested object", { a: { b: 1 } }],
        ["array", [1, 2]],
        ["too many keys", Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, 1]))],
        ["bad key", { "bad key!": 1 }],
        ["long string", { note: "x".repeat(201) }],
    ])("rejects invalid metadata: %s", async (_name, metadata) => {
        const res = await call({ eventType: "view", metadata });
        expect(res.status).toBe(400);
        expect(trackInteraction).not.toHaveBeenCalled();
    });

    it("rejects a non-JSON body", async () => {
        const res = await call(null, { raw: "not json" });
        expect(res.status).toBe(400);
    });

    it("returns 404 for a missing opportunity", async () => {
        getOpportunityById.mockResolvedValue(null);
        const res = await call({ eventType: "view" });
        expect(res.status).toBe(404);
        expect(trackInteraction).not.toHaveBeenCalled();
    });

    it("returns 404 for an unpublished opportunity", async () => {
        getOpportunityById.mockResolvedValue({ id: "opp-1", status: "draft" });
        const res = await call({ eventType: "view" });
        expect(res.status).toBe(404);
        expect(trackInteraction).not.toHaveBeenCalled();
    });

    it("returns 429 once the per-IP limit is hit", async () => {
        const ip = freshIp();
        const max = rateLimitConfigs.general.maxRequests;
        for (let i = 0; i < max; i++) {
            expect((await call({ eventType: "view" }, { ip })).status).toBe(200);
        }
        const res = await call({ eventType: "view" }, { ip });
        expect(res.status).toBe(429);
        expect(res.headers.get("Retry-After")).toBeTruthy();
        expect(trackInteraction).toHaveBeenCalledTimes(max);
    });

    it("rate limits per signed-in user across IPs", async () => {
        currentUser.mockResolvedValue({ id: "user-1" });
        const max = rateLimitConfigs.general.maxRequests;
        for (let i = 0; i < max; i++) {
            expect((await call({ eventType: "view" })).status).toBe(200);
        }
        expect((await call({ eventType: "view" })).status).toBe(429);
    });
});
