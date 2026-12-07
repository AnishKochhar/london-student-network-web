import { describe, it, expect, vi } from "vitest";
import {
    buildBrevoBody,
    parseAddress,
    sendViaBrevo,
    unblockTransactionalContact,
    BrevoSendError,
    BREVO_SEND_URL,
} from "../brevo";

const env = {} as NodeJS.ProcessEnv;

describe("parseAddress", () => {
    it("parses plain and named addresses", () => {
        expect(parseAddress("a@b.com")).toEqual({ email: "a@b.com" });
        expect(parseAddress("London Student Network <hello@londonstudentnetwork.com>")).toEqual({
            name: "London Student Network",
            email: "hello@londonstudentnetwork.com",
        });
        expect(parseAddress('"Josh L" <josh@x.com>')).toEqual({ name: "Josh L", email: "josh@x.com" });
    });
});

describe("buildBrevoBody", () => {
    it("maps the shared payload to the Brevo format", () => {
        const body = buildBrevoBody(
            {
                to: "student@example.com",
                from: "LSN <hello@londonstudentnetwork.com>",
                replyTo: "organiser@example.com",
                subject: "Hi",
                html: "<p>Hello</p>",
                text: "Hello",
                headers: { "List-Unsubscribe": "<https://x/u>" },
            },
            env,
        );
        expect(body).toEqual({
            sender: { name: "LSN", email: "hello@londonstudentnetwork.com" },
            to: [{ email: "student@example.com" }],
            replyTo: { email: "organiser@example.com" },
            subject: "Hi",
            htmlContent: "<p>Hello</p>",
            textContent: "Hello",
            headers: { "List-Unsubscribe": "<https://x/u>" },
        });
    });

    it("uses the default sender and builds html from text-only mail", () => {
        const body = buildBrevoBody({ to: "a@b.com", subject: "S", text: "a < b\nline 2" }, env);
        expect(body.sender).toEqual({
            email: "hello@londonstudentnetwork.com",
            name: "London Student Network",
        });
        expect(body.htmlContent).toBe("<p>a &lt; b<br>line 2</p>");
    });

    it("reads the default sender from EMAIL_FROM_ADDRESS", () => {
        const body = buildBrevoBody(
            { to: "a@b.com", subject: "S", text: "x" },
            { EMAIL_FROM_ADDRESS: "team@londonstudentnetwork.com" } as unknown as NodeJS.ProcessEnv,
        );
        expect(body.sender.email).toBe("team@londonstudentnetwork.com");
    });
});

describe("sendViaBrevo", () => {
    const payload = { to: "a@b.com", subject: "S", text: "x" };

    it("posts to the Brevo API with the api-key header and returns the message id", async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            new Response(JSON.stringify({ messageId: "<id@smtp-relay.mailin.fr>" }), { status: 201 }),
        );
        const result = await sendViaBrevo(payload, "secret-key", fetchMock as unknown as typeof fetch);

        expect(result.messageId).toBe("<id@smtp-relay.mailin.fr>");
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe(BREVO_SEND_URL);
        expect(init.method).toBe("POST");
        expect(init.headers["api-key"]).toBe("secret-key");
    });

    it("throws with the status and Brevo message, never the key", async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            new Response(JSON.stringify({ code: "invalid_parameter", message: "sender not valid" }), {
                status: 400,
            }),
        );
        let message = "";
        try {
            await sendViaBrevo(payload, "secret-key", fetchMock as unknown as typeof fetch);
        } catch (error) {
            message = (error as Error).message;
        }
        expect(message).toContain("HTTP 400");
        expect(message).toContain("sender not valid");
        expect(message).not.toContain("secret-key");
    });
});

describe("BrevoSendError.retryable", () => {
    it.each([
        [null, true],
        [401, true],
        [403, true],
        [429, true],
        [500, true],
        [503, true],
        [400, false],
        [404, false],
        [422, false],
    ])("status %s retryable=%s", (status, retryable) => {
        expect(new BrevoSendError("x", status).retryable).toBe(retryable);
    });
});

describe("BrevoSendError account-level failures", () => {
    it.each([
        [402, { code: "not_enough_credits", detail: "Your account does not have enough credits" }, true],
        [402, { code: "account_under_validation", detail: "under validation" }, true],
        [400, { code: "invalid_parameter", detail: "Sender is invalid/inactive" }, true],
        [400, { code: "not_enough_credits", detail: "Maximum credits exceeded" }, true],
        [400, { code: "permission_denied", detail: "Unauthorized IP address" }, true],
        [400, { code: "invalid_parameter", detail: "Daily limit reached for your account" }, true],
        [400, { code: "invalid_parameter", detail: "invalid recipient" }, false],
        [400, { code: "invalid_parameter", detail: "email address is not valid" }, false],
        [400, { code: "missing_parameter", detail: "htmlContent is required" }, false],
    ])("status %s %j retryable=%s", (status, options, retryable) => {
        expect(new BrevoSendError("x", status, options).retryable).toBe(retryable);
    });
});

describe("sendViaBrevo failures", () => {
    const payload = { to: "a@b.com", subject: "S", text: "x" };

    it("reports a network failure as a retryable BrevoSendError", async () => {
        const fetchMock = vi.fn().mockRejectedValue(new Error("socket hang up"));
        const error = await sendViaBrevo(payload, "k", fetchMock as unknown as typeof fetch).catch(
            (e) => e,
        );
        expect(error).toBeInstanceOf(BrevoSendError);
        expect(error.retryable).toBe(true);
    });
});

describe("unblockTransactionalContact", () => {
    it("deletes the address from the transactional block list, url encoded", async () => {
        const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
        await expect(
            unblockTransactionalContact("a+b@example.com", "k", fetchMock as unknown as typeof fetch),
        ).resolves.toBe("unblocked");
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe("https://api.brevo.com/v3/smtp/blockedContacts/a%2Bb%40example.com");
        expect(init.method).toBe("DELETE");
        expect(init.headers["api-key"]).toBe("k");
    });

    it("treats 404 as not blocked and other failures as errors", async () => {
        const notFound = vi.fn().mockResolvedValue(new Response("{}", { status: 404 }));
        await expect(
            unblockTransactionalContact("a@b.com", "k", notFound as unknown as typeof fetch),
        ).resolves.toBe("not_blocked");

        const broken = vi.fn().mockResolvedValue(new Response("{}", { status: 500 }));
        await expect(
            unblockTransactionalContact("a@b.com", "k", broken as unknown as typeof fetch),
        ).rejects.toBeInstanceOf(BrevoSendError);
    });
});
