import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Runs processCampaign against the real sender and the real budget code, with
// only the database and the network faked, to prove that a sender that cannot
// send (no key, budget table not migrated, provider outage) leaves the rows
// pending and the campaign open instead of dropping them.

const { mockSqlFn, mockFetchTemplate } = vi.hoisted(() => ({
    mockSqlFn: vi.fn(),
    mockFetchTemplate: vi.fn(),
}));

vi.mock("@vercel/postgres", () => ({ sql: mockSqlFn }));

vi.mock("@/app/lib/campaigns/queries", () => ({
    fetchTemplateById: (...args: unknown[]) => mockFetchTemplate(...args),
}));

vi.mock("@/app/lib/campaigns/email-templates", () => ({
    wrapWithLSNBranding: (html: string) => `<branded>${html}</branded>`,
    replaceVariables: (text: string) => text,
    htmlToPlainText: (html: string) => html.replace(/<[^>]*>/g, ""),
}));

import { processCampaign } from "../process-campaign";

const CAMPAIGN_ID = "campaign-123";

const campaignRow = {
    id: CAMPAIGN_ID,
    name: "Test",
    template_id: "template-1",
    from_email: "josh@londonstudentnetwork.com",
    from_name: "London Student Network",
    reply_to: "hello@londonstudentnetwork.com",
    subject_override: null as string | null,
    status: "sending",
};

function makeSends(count: number) {
    return Array.from({ length: count }, (_, i) => ({
        id: `send-${i + 1}`,
        campaign_id: CAMPAIGN_ID,
        contact_id: `contact-${i + 1}`,
        to_email: `person${i + 1}@test.com`,
        to_name: `person${i + 1}`,
        to_organization: "Org",
        subject: "Hello",
        status: "pending",
    }));
}

function brevoError(status: number, body: Record<string, string>) {
    return new Response(JSON.stringify(body), { status });
}

let statements: string[] = [];

function fakeDatabase(options: { budgetTableExists: boolean; sends?: ReturnType<typeof makeSends> }) {
    const sends = options.sends ?? makeSends(3);
    let claimed = false;
    mockSqlFn.mockImplementation((strings: string[]) => {
        const text = strings.join("?").replace(/\s+/g, " ").trim();
        statements.push(text);

        if (text.includes("email_daily_usage")) {
            if (!options.budgetTableExists) {
                return Promise.reject(new Error('relation "email_daily_usage" does not exist'));
            }
            return Promise.resolve({ rows: [{ bulk_count: 1, transactional_count: 0 }] });
        }
        if (text.includes("FROM email_campaigns WHERE id")) {
            return Promise.resolve({ rows: [campaignRow] });
        }
        if (text.includes("SET status = 'queued'")) {
            const rows = claimed ? [] : sends;
            claimed = true;
            return Promise.resolve({ rows });
        }
        if (text.includes("COUNT(*)")) {
            const pending = statements.filter((st) => st.includes("SET status = 'pending'")).length;
            return Promise.resolve({ rows: [{ count: pending }] });
        }
        return Promise.resolve({ rows: [] });
    });
}

function expectRowsHeldBack(result: Awaited<ReturnType<typeof processCampaign>>) {
    expect(result.sent).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.deferred).toBe(true);
    expect(result.completed).toBe(false);
    expect(result.remaining).toBe(3);

    expect(statements.filter((s) => s.includes("SET status = 'pending'"))).toHaveLength(3);
    expect(statements.some((s) => s.includes("'dropped'"))).toBe(false);
    expect(statements.some((s) => s.includes("SET status = 'sent', completed_at"))).toBe(false);
}

describe("processCampaign when the sender cannot send", () => {
    const realFetch = global.fetch;

    beforeEach(() => {
        vi.clearAllMocks();
        statements = [];
        mockFetchTemplate.mockResolvedValue({
            id: "template-1",
            subject: "Hello",
            bodyHtml: "<p>Hi</p>",
            previewText: null,
            signature: null,
        });
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        vi.spyOn(console, "error").mockImplementation(() => undefined);
    });

    afterEach(() => {
        global.fetch = realFetch;
        delete process.env.BREVO_API_KEY;
        vi.restoreAllMocks();
    });

    it("keeps rows pending and the campaign open when the budget table is missing", async () => {
        process.env.BREVO_API_KEY = "test-key";
        global.fetch = vi.fn() as unknown as typeof fetch;
        fakeDatabase({ budgetTableExists: false });

        const result = await processCampaign(CAMPAIGN_ID);

        expectRowsHeldBack(result);
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it("keeps rows pending and the campaign open when BREVO_API_KEY is not set", async () => {
        delete process.env.BREVO_API_KEY;
        global.fetch = vi.fn() as unknown as typeof fetch;
        fakeDatabase({ budgetTableExists: true });

        const result = await processCampaign(CAMPAIGN_ID);

        expectRowsHeldBack(result);
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it("keeps rows pending when Brevo is down or the key is rejected", async () => {
        process.env.BREVO_API_KEY = "test-key";
        global.fetch = vi
            .fn()
            .mockResolvedValue(
                new Response(JSON.stringify({ message: "Key not found" }), { status: 401 }),
            ) as unknown as typeof fetch;
        fakeDatabase({ budgetTableExists: true });

        const result = await processCampaign(CAMPAIGN_ID);

        expectRowsHeldBack(result);
    });

    it.each([
        ["402 not_enough_credits", 402, { code: "not_enough_credits", message: "Your account does not have enough credits" }],
        ["402 account_under_validation", 402, { code: "account_under_validation", message: "Your account is under validation" }],
        ["400 invalid sender", 400, { code: "invalid_parameter", message: "Sender is invalid/inactive" }],
        ["400 credits used up", 400, { code: "not_enough_credits", message: "Maximum credits exceeded" }],
        ["403 permission_denied", 403, { code: "permission_denied", message: "Unauthorized IP address" }],
        ["bare 402 with an unknown code and message", 402, { code: "something_new", message: "Payment problem" }],
    ])("keeps rows pending when Brevo reports an account problem: %s", async (_name, status, body) => {
        process.env.BREVO_API_KEY = "test-key";
        const fetchMock = vi.fn().mockResolvedValue(brevoError(status, body));
        global.fetch = fetchMock as unknown as typeof fetch;
        fakeDatabase({ budgetTableExists: true });

        const result = await processCampaign(CAMPAIGN_ID);

        expectRowsHeldBack(result);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("drops a row Brevo rejects for the message itself", async () => {
        process.env.BREVO_API_KEY = "test-key";
        global.fetch = vi
            .fn()
            .mockResolvedValueOnce(brevoError(400, { code: "invalid_parameter", message: "invalid recipient" }))
            .mockResolvedValueOnce(brevoError(400, { code: "invalid_parameter", message: "email address is not valid" }))
            .mockResolvedValueOnce(brevoError(400, { code: "invalid_parameter", message: "invalid recipient" })) as unknown as typeof fetch;
        fakeDatabase({ budgetTableExists: true });

        const result = await processCampaign(CAMPAIGN_ID);

        expect(result.failed).toBe(3);
        expect(result.deferred).toBe(false);
        expect(statements.filter((s) => s.includes("'dropped'"))).toHaveLength(3);
        expect(statements.filter((s) => s.includes("SET status = 'pending'"))).toHaveLength(0);
    }, 15000);

    it("returns the tripping rows and the rest of the batch to pending after 3 identical failures in a row", async () => {
        process.env.BREVO_API_KEY = "test-key";
        const fetchMock = vi
            .fn()
            .mockImplementation(async () => brevoError(400, { code: "invalid_parameter", message: "Something nobody has seen before" }));
        global.fetch = fetchMock as unknown as typeof fetch;
        fakeDatabase({ budgetTableExists: true, sends: makeSends(5) });

        const result = await processCampaign(CAMPAIGN_ID);

        expect(fetchMock).toHaveBeenCalledTimes(3);
        expect(result.sent).toBe(0);
        expect(result.failed).toBe(0);
        expect(result.totalProcessed).toBe(0);
        expect(result.deferred).toBe(true);
        expect(result.completed).toBe(false);
        expect(result.remaining).toBe(5);
        const revived = statements.filter((s) => s.includes("SET status = 'pending', error_message = NULL"));
        expect(revived).toHaveLength(3);
        expect(revived.every((s) => s.includes("status = 'dropped'"))).toBe(true);
        expect(statements.filter((s) => s.includes("SET status = 'pending' WHERE"))).toHaveLength(2);
    });

    it("does not trip the backstop when a success breaks the run of failures", async () => {
        process.env.BREVO_API_KEY = "test-key";
        const bad = () => brevoError(400, { code: "invalid_parameter", message: "invalid recipient" });
        const ok = () => new Response(JSON.stringify({ messageId: "<m@x>" }), { status: 201 });
        global.fetch = vi
            .fn()
            .mockResolvedValueOnce(bad())
            .mockResolvedValueOnce(bad())
            .mockResolvedValueOnce(ok())
            .mockResolvedValueOnce(bad())
            .mockResolvedValueOnce(bad()) as unknown as typeof fetch;
        fakeDatabase({ budgetTableExists: true, sends: makeSends(5) });

        const result = await processCampaign(CAMPAIGN_ID);

        expect(result.sent).toBe(1);
        expect(result.failed).toBe(4);
        expect(result.deferred).toBe(false);
    }, 15000);
});
