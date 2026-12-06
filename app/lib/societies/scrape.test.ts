/**
 * Phase 5 tests: public-page fetching is routed through the shared SSRF guard
 * (safeFetch). No network: DNS and fetch are mocked.
 */

import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const lookupMock = vi.fn();
vi.mock("node:dns/promises", () => ({
    lookup: (...args: unknown[]) => lookupMock(...args),
}));

import { fetchPublicPage } from "./scrape";

function resolvesTo(...addresses: string[]) {
    lookupMock.mockResolvedValue(
        addresses.map((address) => ({
            address,
            family: address.includes(":") ? 6 : 4,
        })),
    );
}

function redirect(location: string, status = 302): Response {
    return new Response(null, { status, headers: { location } });
}

describe("fetchPublicPage", () => {
    const fetchMock = vi.fn();

    beforeEach(() => {
        lookupMock.mockReset();
        fetchMock.mockReset();
        vi.stubGlobal("fetch", fetchMock);
        resolvesTo("93.184.216.34");
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("fetches a public page with the society user agent and manual redirects", async () => {
        fetchMock.mockResolvedValueOnce(new Response("<html>hi</html>", { status: 200 }));
        const { html, finalUrl } = await fetchPublicPage("https://www.kclsu.org/activities");
        expect(html).toBe("<html>hi</html>");
        expect(finalUrl).toBe("https://www.kclsu.org/activities");
        const init = fetchMock.mock.calls[0][1];
        expect(init.redirect).toBe("manual");
        expect(init.headers["User-Agent"]).toContain("LSN-SocietyBot");
    });

    it.each([
        "file:///etc/passwd",
        "ftp://example.com/",
        "http://localhost/",
        "http://127.0.0.1/",
        "http://10.0.0.5/",
        "http://192.168.1.1/",
        "http://172.16.0.1/",
        "http://169.254.169.254/",
        "http://0.0.0.0/",
        "http://api.internal/",
        "http://[::1]/",
        "http://[::ffff:127.0.0.1]/",
        "http://[fd00::1]/",
        "http://[fe80::1]/",
        "http://2130706433/",
        "http://0x7f000001/",
        "http://017700000001/",
        "http://127.0.0.1./",
    ])("rejects %s without calling fetch", async (url) => {
        await expect(fetchPublicPage(url)).rejects.toThrow();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("rejects a hostname that resolves to a private address", async () => {
        resolvesTo("10.1.2.3");
        await expect(fetchPublicPage("https://evil.example/")).rejects.toThrow(
            "That host is not allowed.",
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("re-checks every redirect hop", async () => {
        fetchMock.mockResolvedValueOnce(redirect("http://169.254.169.254/latest/meta-data"));
        await expect(fetchPublicPage("https://www.kclsu.org/a")).rejects.toThrow();
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("follows a redirect between public hosts and reports the final url", async () => {
        fetchMock
            .mockResolvedValueOnce(redirect("https://studentsunionucl.org/clubs"))
            .mockResolvedValueOnce(new Response("ok", { status: 200 }));
        const { finalUrl } = await fetchPublicPage("https://www.ucl.ac.uk/a");
        expect(finalUrl).toBe("https://studentsunionucl.org/clubs");
    });

    it("fails on a non-2xx response", async () => {
        fetchMock.mockResolvedValueOnce(new Response("nope", { status: 503 }));
        await expect(fetchPublicPage("https://www.kclsu.org/a")).rejects.toThrow("status 503");
    });

    it("caps the body at 3 MB", async () => {
        fetchMock.mockResolvedValueOnce(new Response("a".repeat(3_500_000), { status: 200 }));
        const { html } = await fetchPublicPage("https://www.kclsu.org/a");
        expect(html.length).toBe(3_000_000);
    });
});
