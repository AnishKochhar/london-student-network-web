import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockSqlFn } = vi.hoisted(() => ({ mockSqlFn: vi.fn() }));

vi.mock("@vercel/postgres", () => ({ sql: mockSqlFn }));

const { mockUnblock } = vi.hoisted(() => ({ mockUnblock: vi.fn() }));

vi.mock("../brevo", () => ({ unblockTransactionalContact: mockUnblock }));

import { processBrevoEvent } from "../brevo-webhook";

const SEND = { id: "send-1", campaign_id: "camp-1", contact_id: "contact-1" };

function statements() {
    return mockSqlFn.mock.calls.map((call) => ({
        text: (call[0] as string[]).join("?").replace(/\s+/g, " ").trim(),
        values: call.slice(1),
    }));
}

function mockSendLookup(rows: unknown[], options: { duplicate?: boolean } = {}) {
    mockSqlFn.mockImplementation((strings: string[]) => {
        const text = strings.join("?");
        if (text.includes("FROM email_sends")) {
            return Promise.resolve({ rows });
        }
        if (text.includes("INSERT INTO email_events")) {
            return Promise.resolve({ rows: options.duplicate ? [] : [{ id: "event-1" }] });
        }
        return Promise.resolve({ rows: [] });
    });
}

describe("processBrevoEvent", () => {
    beforeEach(() => {
        mockSqlFn.mockReset();
        mockUnblock.mockReset();
        mockUnblock.mockResolvedValue("unblocked");
        process.env.BREVO_API_KEY = "test-key";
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

    it("matches by message id alone and never falls back to the address when an id is present", async () => {
        mockSendLookup([]);
        await expect(
            processBrevoEvent({ event: "hard_bounce", email: "a@b.com", "message-id": "<reminder@smtp-relay.mailin.fr>" }),
        ).resolves.toBe("no_matching_send");
        const lookups = statements().filter((s) => s.text.includes("FROM email_sends"));
        expect(lookups).toHaveLength(1);
        expect(lookups[0].text).toContain("sendgrid_message_id IN");
        expect(lookups[0].text).not.toContain("to_email");
        expect(statements().some((s) => s.text.includes("UPDATE email_contacts"))).toBe(false);
    });

    it("falls back to the recipient only when the event has no message id", async () => {
        mockSendLookup([SEND]);
        await expect(processBrevoEvent({ event: "delivered", email: "a@b.com" })).resolves.toBe("recorded");
        expect(statements()[0].text).toContain("to_email");
    });

    it("does not move any counter for a duplicate event", async () => {
        mockSendLookup([SEND], { duplicate: true });
        await expect(
            processBrevoEvent({ event: "unique_opened", email: "a@b.com", "message-id": "<x@y>" }),
        ).resolves.toBe("duplicate");
        const all = statements();
        expect(all.some((s) => s.text.includes("open_count = open_count + 1"))).toBe(false);
        expect(all.some((s) => s.text.includes("UPDATE email_campaigns"))).toBe(false);
    });

    it("lifts Brevo's transactional block on an unsubscribe, even without a campaign send", async () => {
        mockSendLookup([]);
        await expect(
            processBrevoEvent({ event: "unsubscribed", email: "a@b.com", "message-id": "<reminder@y>" }),
        ).resolves.toBe("no_matching_send");
        expect(mockUnblock).toHaveBeenCalledWith("a@b.com", "test-key");
    });

    it("keeps processing the unsubscribe when lifting the block fails", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        mockUnblock.mockRejectedValue(new Error("brevo down"));
        mockSendLookup([SEND]);
        await expect(
            processBrevoEvent({ event: "unsubscribed", email: "a@b.com", "message-id": "<x@y>" }),
        ).resolves.toBe("recorded");
        expect(statements().some((s) => s.text.includes("SET status = 'unsubscribed', unsubscribed_at"))).toBe(true);
        error.mockRestore();
    });

    it("does not touch the block list for other events", async () => {
        mockSendLookup([SEND]);
        await processBrevoEvent({ event: "delivered", email: "a@b.com", "message-id": "<x@y>" });
        expect(mockUnblock).not.toHaveBeenCalled();
    });
});
