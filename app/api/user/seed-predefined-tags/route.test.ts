import { beforeEach, describe, expect, it, vi } from "vitest";

const authMock = vi.fn();
const seedPredefinedTags = vi.fn();

vi.mock("@/auth", () => ({ auth: () => authMock() }));
vi.mock("@/app/lib/data", () => ({
    seedPredefinedTags: (...args: unknown[]) => seedPredefinedTags(...args),
}));

import { POST } from "./route";

const TAGS = [{ label: "Music", value: "music" }];

function call() {
    return POST(
        new Request("http://localhost/api/user/seed-predefined-tags", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(TAGS),
        }),
    );
}

describe("POST /api/user/seed-predefined-tags", () => {
    beforeEach(() => {
        authMock.mockReset();
        seedPredefinedTags.mockReset().mockResolvedValue({ success: true });
    });

    it("rejects a request with no session", async () => {
        authMock.mockResolvedValue(null);
        const res = await call();
        expect(res.status).toBe(401);
        expect(seedPredefinedTags).not.toHaveBeenCalled();
    });

    it("rejects a signed in user who is not an admin", async () => {
        authMock.mockResolvedValue({ user: { id: "u1", role: "user" } });
        const res = await call();
        expect(res.status).toBe(401);
        expect(seedPredefinedTags).not.toHaveBeenCalled();
    });

    it("seeds the tags for an admin", async () => {
        authMock.mockResolvedValue({ user: { id: "a1", role: "admin" } });
        const res = await call();
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ success: true });
        expect(seedPredefinedTags).toHaveBeenCalledWith(TAGS);
    });
});
