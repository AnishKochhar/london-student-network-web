import { describe, it, expect, vi } from "vitest";
import { buildBrevoBody, parseAddress, sendViaBrevo, BREVO_SEND_URL } from "../brevo";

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
