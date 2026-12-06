import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const insertContactForm = vi.fn();

vi.mock("@/app/lib/data", () => ({ insertContactForm }));
vi.mock("@/app/lib/config/private/sendgrid", () => ({ default: vi.fn() }));
vi.mock("@/app/components/templates/contact-form-email", () => ({ default: () => "" }));
vi.mock("@/app/components/templates/contact-form-email-fallback", () => ({ default: () => "" }));

function post(url: string, body: unknown, ip: string): NextRequest {
    return new NextRequest(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": ip },
        body: JSON.stringify(body),
    });
}

describe("turnstile enforcement in form routes", () => {
    const fetchMock = vi.fn<typeof fetch>();
    let ipCounter = 0;
    const nextIP = () => `10.0.0.${++ipCounter}`;

    beforeEach(() => {
        fetchMock.mockReset();
        insertContactForm.mockReset();
        insertContactForm.mockResolvedValue({ success: true });
        vi.stubGlobal("fetch", fetchMock);
        vi.stubEnv("TURNSTILE_SECRET_KEY", "test-secret");
        vi.stubEnv("AUTH_SECRET", "test-auth-secret");
        vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.spyOn(console, "log").mockImplementation(() => {});
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    it("newsletter returns 400 with a code and stores nothing when the token is missing", async () => {
        const { POST } = await import("@/app/api/newsletter/route");

        const response = await POST(post("http://localhost/api/newsletter", { email: "a@b.co" }, nextIP()));

        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ code: "missing_token" });
        expect(insertContactForm).not.toHaveBeenCalled();
    });

    it("newsletter returns 400 when Cloudflare rejects the token", async () => {
        fetchMock.mockResolvedValue(
            new Response(JSON.stringify({ success: false, "error-codes": ["invalid-input-response"] }), { status: 200 }),
        );
        const { POST } = await import("@/app/api/newsletter/route");

        const response = await POST(
            post("http://localhost/api/newsletter", { email: "a@b.co", turnstileToken: "bad" }, nextIP()),
        );

        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ code: "invalid_token" });
        expect(insertContactForm).not.toHaveBeenCalled();
    });

    it("newsletter still subscribes when Cloudflare is down", async () => {
        fetchMock.mockRejectedValue(new TypeError("fetch failed"));
        const { POST } = await import("@/app/api/newsletter/route");

        const response = await POST(
            post("http://localhost/api/newsletter", { email: "a@b.co", turnstileToken: "tok" }, nextIP()),
        );

        expect(response.status).toBe(200);
        expect(insertContactForm).toHaveBeenCalledTimes(1);
    });

    it("contact returns 400 with a code and stores nothing when the token is missing", async () => {
        const { POST } = await import("@/app/api/contact/route");

        const response = await POST(
            post(
                "http://localhost/api/contact",
                { name: "A", email: "a@b.co", message: "hi" },
                nextIP(),
            ),
        );

        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ code: "missing_token" });
        expect(insertContactForm).not.toHaveBeenCalled();
    });

    it("contact accepts a valid token", async () => {
        fetchMock.mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));
        const { POST } = await import("@/app/api/contact/route");

        const response = await POST(
            post(
                "http://localhost/api/contact",
                { name: "A", email: "a@b.co", message: "hi", turnstileToken: "good" },
                nextIP(),
            ),
        );

        expect(response.status).toBe(200);
        expect(insertContactForm).toHaveBeenCalledTimes(1);
    });

    it("contact falls back to the form token check when Cloudflare is down, and rejects without one", async () => {
        fetchMock.mockResolvedValue(new Response("oops", { status: 503 }));
        const { POST } = await import("@/app/api/contact/route");

        const response = await POST(
            post(
                "http://localhost/api/contact",
                { name: "A", email: "a@b.co", message: "hi", turnstileToken: "tok" },
                nextIP(),
            ),
        );

        expect(response.status).toBe(400);
        expect(insertContactForm).not.toHaveBeenCalled();
    });
});
