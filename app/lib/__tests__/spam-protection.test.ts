import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyTurnstile } from "@/app/lib/spam-protection";

const VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
    });
}

describe("verifyTurnstile", () => {
    const fetchMock = vi.fn<typeof fetch>();
    let warnSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        fetchMock.mockReset();
        vi.stubGlobal("fetch", fetchMock);
        vi.stubEnv("TURNSTILE_SECRET_KEY", "test-secret");
        warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.spyOn(console, "log").mockImplementation(() => {});
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    describe("with a secret configured", () => {
        it("rejects a missing token without falling back or calling Cloudflare", async () => {
            for (const token of [null, undefined, ""]) {
                const result = await verifyTurnstile(token, "1.2.3.4");
                expect(result).toMatchObject({
                    success: false,
                    fallbackAllowed: false,
                    code: "missing_token",
                });
            }
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it("rejects an invalid token without falling back", async () => {
            fetchMock.mockResolvedValue(
                jsonResponse({ success: false, "error-codes": ["invalid-input-response"] }),
            );

            const result = await verifyTurnstile("bad-token", "1.2.3.4");

            expect(result).toMatchObject({
                success: false,
                fallbackAllowed: false,
                code: "invalid_token",
                reason: "invalid-input-response",
            });
        });

        it("rejects a replayed or expired token without falling back", async () => {
            fetchMock.mockResolvedValue(
                jsonResponse({ success: false, "error-codes": ["timeout-or-duplicate"] }),
            );

            const result = await verifyTurnstile("old-token", "1.2.3.4");

            expect(result).toMatchObject({ success: false, fallbackAllowed: false, code: "invalid_token" });
        });

        it("accepts a valid token and sends the secret, token and IP to Cloudflare", async () => {
            fetchMock.mockResolvedValue(jsonResponse({ success: true }));

            const result = await verifyTurnstile("good-token", "1.2.3.4");

            expect(result).toEqual({ success: true, fallbackAllowed: false });
            expect(fetchMock).toHaveBeenCalledTimes(1);
            const [url, init] = fetchMock.mock.calls[0];
            expect(url).toBe(VERIFY_URL);
            const body = init?.body as URLSearchParams;
            expect(body.get("secret")).toBe("test-secret");
            expect(body.get("response")).toBe("good-token");
            expect(body.get("remoteip")).toBe("1.2.3.4");
            expect(warnSpy).not.toHaveBeenCalled();
        });

        it("falls back with a warning when the request times out", async () => {
            vi.useFakeTimers();
            fetchMock.mockImplementation(
                (_url, init) =>
                    new Promise((_resolve, reject) => {
                        init?.signal?.addEventListener("abort", () =>
                            reject(new DOMException("This operation was aborted", "AbortError")),
                        );
                    }),
            );

            const pending = verifyTurnstile("good-token", "1.2.3.4");
            await vi.advanceTimersByTimeAsync(5000);
            const result = await pending;

            expect(result).toMatchObject({ success: false, fallbackAllowed: true });
            expect(warnSpy).toHaveBeenCalledTimes(1);
            expect(JSON.parse(warnSpy.mock.calls[0][0] as string)).toMatchObject({
                source: "turnstile",
                event: "fallback",
            });
        });

        it("falls back with a warning on a network error", async () => {
            fetchMock.mockRejectedValue(new TypeError("fetch failed"));

            const result = await verifyTurnstile("good-token", "1.2.3.4");

            expect(result).toMatchObject({ success: false, fallbackAllowed: true, reason: "fetch failed" });
            expect(warnSpy).toHaveBeenCalledTimes(1);
        });

        it("falls back with a warning when Cloudflare returns a 5xx", async () => {
            fetchMock.mockResolvedValue(new Response("bad gateway", { status: 502 }));

            const result = await verifyTurnstile("good-token", "1.2.3.4");

            expect(result).toMatchObject({ success: false, fallbackAllowed: true, reason: "HTTP 502" });
            expect(warnSpy).toHaveBeenCalledTimes(1);
            expect(JSON.parse(warnSpy.mock.calls[0][0] as string)).toMatchObject({ event: "fallback" });
        });

        it("falls back when Cloudflare reports an internal error", async () => {
            fetchMock.mockResolvedValue(jsonResponse({ success: false, "error-codes": ["internal-error"] }));

            const result = await verifyTurnstile("good-token", "1.2.3.4");

            expect(result).toMatchObject({ success: false, fallbackAllowed: true });
        });

        it("rejects when Cloudflare returns a 4xx", async () => {
            fetchMock.mockResolvedValue(new Response("bad request", { status: 400 }));

            const result = await verifyTurnstile("good-token", "1.2.3.4");

            expect(result).toMatchObject({ success: false, fallbackAllowed: false, code: "invalid_token" });
        });
    });

    describe("with no secret configured", () => {
        beforeEach(() => {
            vi.stubEnv("TURNSTILE_SECRET_KEY", "");
        });

        it("allows fallback for a missing token without calling Cloudflare", async () => {
            const result = await verifyTurnstile(null, "1.2.3.4");

            expect(result).toMatchObject({ success: false, fallbackAllowed: true });
            expect(result.code).toBeUndefined();
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it("allows fallback even when a token is sent", async () => {
            const result = await verifyTurnstile("some-token", "1.2.3.4");

            expect(result).toMatchObject({ success: false, fallbackAllowed: true });
            expect(fetchMock).not.toHaveBeenCalled();
        });
    });
});
