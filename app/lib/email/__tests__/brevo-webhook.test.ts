import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockSqlFn } = vi.hoisted(() => ({ mockSqlFn: vi.fn() }));

vi.mock("@vercel/postgres", () => ({ sql: mockSqlFn }));

import { processBrevoEvent } from "../brevo-webhook";

const SEND = { id: "send-1", campaign_id: "camp-1", contact_id: "contact-1" };

function statements() {
    return mockSqlFn.mock.calls.map((call) => ({
        text: (call[0] as string[]).join("?").replace(/\s+/g, " ").trim(),
        values: call.slice(1),
    }));
}

function mockSendLookup(rows: unknown[]) {
    mockSqlFn.mockImplementation((strings: string[]) => {
        const text = strings.join("?");
        if (text.includes("FROM email_sends") && text.includes("sendgrid_message_id")) {
            return Promise.resolve({ rows });
        }
        return Promise.resolve({ rows: [] });
    });
}

describe("processBrevoEvent", () => {
    beforeEach(() => {
        mockSqlFn.mockReset();
    });

    it("ignores event types we do not store", async () => {
        await expect(
            processBrevoEvent({ event: "deferred", email: "a@b.com", "message-id": "<x@y>" }),
        ).resolves.toBe("ignored_event");
        expect(mockSqlFn).not.toHaveBeenCalled();
    });

    it("does nothing for mail that has no email_sends row (for example transactional mail)", async () => {
        mockSqlFn.mockResolvedValue({ rows: [] });
        await expect(
            processBrevoEvent({ event: "delivered", email: "a@b.com", "message-id": "<x@y>" }),
        ).resolves.toBe("no_matching_send");
        expect(statements().some((s) => s.text.includes("INSERT INTO email_events"))).toBe(false);
    });

    it("matches by message id without angle brackets", async () => {
        mockSendLookup([SEND]);
        await processBrevoEvent({ event: "delivered", email: "a@b.com", "message-id": "<abc@smtp-relay.mailin.fr>", ts_event: 1700000000 });
        const lookup = statements()[0];
        expect(lookup.values).toContain("abc@smtp-relay.mailin.fr");
    });

    it("records a delivered event and marks the send delivered", async () => {
        mockSendLookup([SEND]);
        await expect(
            processBrevoEvent({ event: "delivered", email: "a@b.com", "message-id": "<x@y>", ts_event: 1700000000 }),
        ).resolves.toBe("recorded");

        const all = statements();
        const insert = all.find((s) => s.text.includes("INSERT INTO email_events"));
        expect(insert?.values).toContain("delivered");
        expect(insert?.values).toContain("2023-11-14T22:13:20.000Z");
        expect(all.some((s) => s.text.includes("SET status = 'delivered'"))).toBe(true);
        expect(all.some((s) => s.text.includes("UPDATE email_campaigns"))).toBe(true);
    });

    it("stores both opened variants as opened", async () => {
        for (const brevoEvent of ["opened", "unique_opened"]) {
            mockSqlFn.mockReset();
            mockSendLookup([SEND]);
            await processBrevoEvent({ event: brevoEvent, email: "a@b.com", "message-id": "<x@y>" });
            const insert = statements().find((s) => s.text.includes("INSERT INTO email_events"));
            expect(insert?.values).toContain("opened");
            expect(statements().some((s) => s.text.includes("open_count = open_count + 1"))).toBe(true);
        }
    });

    it("records a click with its link", async () => {
        mockSendLookup([SEND]);
        await processBrevoEvent({ event: "click", email: "a@b.com", "message-id": "<x@y>", link: "https://lsn.test/e" });
        const insert = statements().find((s) => s.text.includes("INSERT INTO email_events"));
        expect(insert?.values).toContain("clicked");
        expect(insert?.values).toContain("https://lsn.test/e");
    });

    it("records hard and soft bounces as bounced with the bounce type", async () => {
        mockSendLookup([SEND]);
        await processBrevoEvent({ event: "hard_bounce", email: "a@b.com", "message-id": "<x@y>", reason: "mailbox does not exist" });
        let all = statements();
        expect(all.find((s) => s.text.includes("INSERT INTO email_events"))?.values).toContain("bounced");
        const bounce = all.find((s) => s.text.includes("SET status = 'bounced'"));
        expect(bounce?.values).toContain("hard");
        expect(bounce?.values).toContain("mailbox does not exist");
        expect(all.some((s) => s.text.includes("UPDATE email_contacts"))).toBe(true);

        mockSqlFn.mockReset();
        mockSendLookup([SEND]);
        await processBrevoEvent({ event: "soft_bounce", email: "a@b.com", "message-id": "<x@y>" });
        all = statements();
        expect(all.find((s) => s.text.includes("SET status = 'bounced'"))?.values).toContain("soft");
    });

    it("marks the contact as complained on spam", async () => {
        mockSendLookup([SEND]);
        await processBrevoEvent({ event: "spam", email: "a@b.com", "message-id": "<x@y>" });
        const all = statements();
        expect(all.find((s) => s.text.includes("INSERT INTO email_events"))?.values).toContain("spam");
        expect(all.some((s) => s.text.includes("SET status = 'complained'"))).toBe(true);
    });

    it("marks the contact as unsubscribed", async () => {
        mockSendLookup([SEND]);
        await processBrevoEvent({ event: "unsubscribed", email: "a@b.com", "message-id": "<x@y>" });
        const all = statements();
        expect(all.find((s) => s.text.includes("INSERT INTO email_events"))?.values).toContain("unsubscribed");
        expect(all.some((s) => s.text.includes("SET status = 'unsubscribed', unsubscribed_at"))).toBe(true);
    });

    it("records an error event as dropped", async () => {
        mockSendLookup([SEND]);
        await processBrevoEvent({ event: "error", email: "a@b.com", "message-id": "<x@y>", reason: "rejected" });
        const all = statements();
        expect(all.find((s) => s.text.includes("INSERT INTO email_events"))?.values).toContain("dropped");
        expect(all.some((s) => s.text.includes("SET status = 'dropped'"))).toBe(true);
    });
});
