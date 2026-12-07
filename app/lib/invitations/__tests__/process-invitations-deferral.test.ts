import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { mockSqlFn, mockClaim, mockBatchUpdate, mockReset, mockResetStuck } = vi.hoisted(() => ({
    mockSqlFn: vi.fn(),
    mockClaim: vi.fn(),
    mockBatchUpdate: vi.fn(),
    mockReset: vi.fn(),
    mockResetStuck: vi.fn(),
}));

vi.mock("@vercel/postgres", () => ({ sql: mockSqlFn }));

vi.mock("@/app/lib/data", () => ({
    claimInvitationBatch: mockClaim,
    batchUpdateInvitationStatus: mockBatchUpdate,
    resetInvitationsToPending: mockReset,
    resetStuckQueuedInvitations: mockResetStuck,
}));

import { processInvitations } from "../process-invitations";

const context = {
    eventTitle: "Social",
    eventDate: "1 Jan",
    eventTime: "18:00",
    eventLocation: "London",
    eventUrl: "https://example.com/e",
    organiserName: "Society",
    customMessage: null as string | null,
    templateId: "friendly",
};

const invitations = ["a", "b"].map((id) => ({
    id: `inv-${id}`,
    recipient_email: `${id}@test.com`,
    recipient_name: id,
}));

describe("processInvitations when the sender cannot send", () => {
    const realFetch = global.fetch;

    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        mockResetStuck.mockResolvedValue(0);
        mockClaim.mockResolvedValueOnce(invitations).mockResolvedValue([]);
        mockSqlFn.mockImplementation((strings: string[]) => {
            const text = strings.join("?");
            if (text.includes("COUNT(*)")) return Promise.resolve({ rows: [{ count: 2 }] });
            return Promise.resolve({ rows: [] });
        });
    });

    afterEach(() => {
        global.fetch = realFetch;
        delete process.env.BREVO_API_KEY;
        vi.restoreAllMocks();
    });

    it("puts the invitations back to pending, not dropped, when there is no key", async () => {
        delete process.env.BREVO_API_KEY;
        global.fetch = vi.fn() as unknown as typeof fetch;

        const result = await processInvitations("event-1", context);

        expect(result.deferred).toBe(true);
        expect(result.completed).toBe(false);
        expect(result.sent).toBe(0);
        expect(result.failed).toBe(0);
        expect(mockReset).toHaveBeenCalledWith(["inv-a", "inv-b"]);
        expect(mockBatchUpdate).toHaveBeenCalledWith([], [], []);
        expect(global.fetch).not.toHaveBeenCalled();
    });
});
