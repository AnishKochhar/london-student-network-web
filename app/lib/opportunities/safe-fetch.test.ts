import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const lookupMock = vi.fn();
vi.mock("node:dns/promises", () => ({
    lookup: (...args: unknown[]) => lookupMock(...args),
}));

import {
    MAX_REDIRECT_HOPS,
    assertSafeUrl,
    isBlockedIp,
    safeFetch,
} from "./safe-fetch";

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

describe("isBlockedIp", () => {
    it.each([
        "0.0.0.0",
        "10.1.2.3",
        "100.64.0.1",
        "127.0.0.1",
        "198.18.0.1",
        "198.19.255.255",
        "169.254.169.254",
        "172.16.0.1",
        "172.31.255.255",
        "192.168.1.1",
        "224.0.0.1",
        "255.255.255.255",
        "::",
        "::1",
        "[::1]",
        "fd00::1",
        "fd00:ec2::254",
        "fe80::1",
        "ff02::1",
        "::ffff:127.0.0.1",
        "::ffff:7f00:1",
        "::ffff:169.254.169.254",
        "64:ff9b::7f00:1",
        "2002:7f00:1::1",
    ])("blocks %s", (ip) => {
        expect(isBlockedIp(ip)).toBe(true);
    });

    it.each(["8.8.8.8", "1.1.1.1", "172.32.0.1", "100.63.0.1", "198.17.255.255", "198.20.0.0", "2606:4700:4700::1111", "::ffff:8.8.8.8"])(
        "allows %s",
        (ip) => {
            expect(isBlockedIp(ip)).toBe(false);
        },
    );
});

describe("assertSafeUrl", () => {
    it.each([
        "http://localhost/x",
        "http://foo.localhost/x",
        "http://metadata.google.internal/",
        "http://127.0.0.1/",
        "http://2130706433/",
        "http://0x7f.0.0.1/",
        "http://169.254.169.254/latest/meta-data",
        "http://[::1]/",
        "http://[fd00::1]/",
        "http://[fe80::1]/",
        "http://[::ffff:127.0.0.1]/",
        "http://user:pass@example.com/",
        "ftp://example.com/",
        "not a url",
    ])("rejects %s", (url) => {
        expect(() => assertSafeUrl(url)).toThrow();
    });

    it("accepts a normal public URL", () => {
        expect(assertSafeUrl("https://example.com/jobs").hostname).toBe("example.com");
    });
});

describe("safeFetch", () => {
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

    it("allows a normal public URL and uses manual redirects", async () => {
        fetchMock.mockResolvedValueOnce(new Response("ok", { status: 200 }));
        const { response, finalUrl } = await safeFetch("https://example.com/a");
        expect(response.status).toBe(200);
        expect(finalUrl).toBe("https://example.com/a");
        expect(fetchMock.mock.calls[0][1].redirect).toBe("manual");
    });

    it("follows a redirect to another public host", async () => {
        fetchMock
            .mockResolvedValueOnce(redirect("https://example.org/b"))
            .mockResolvedValueOnce(new Response("ok", { status: 200 }));
        const { finalUrl } = await safeFetch("https://example.com/a");
        expect(finalUrl).toBe("https://example.org/b");
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("switches to GET and drops the body on a 303 redirect", async () => {
        fetchMock
            .mockResolvedValueOnce(redirect("https://example.com/done", 303))
            .mockResolvedValueOnce(new Response("ok", { status: 200 }));
        await safeFetch("https://example.com/a", { method: "POST", body: "{}" });
        expect(fetchMock.mock.calls[0][1].method).toBe("POST");
        expect(fetchMock.mock.calls[0][1].body).toBe("{}");
        expect(fetchMock.mock.calls[1][1].method).toBe("GET");
        expect(fetchMock.mock.calls[1][1].body).toBeUndefined();
    });

    it("keeps the method and body on a 307 redirect", async () => {
        fetchMock
            .mockResolvedValueOnce(redirect("https://example.com/again", 307))
            .mockResolvedValueOnce(new Response("ok", { status: 200 }));
        await safeFetch("https://example.com/a", { method: "POST", body: "{}" });
        expect(fetchMock.mock.calls[1][1].method).toBe("POST");
        expect(fetchMock.mock.calls[1][1].body).toBe("{}");
    });

    it("blocks a redirect to 127.0.0.1", async () => {
        fetchMock.mockResolvedValueOnce(redirect("http://127.0.0.1/admin"));
        await expect(safeFetch("https://example.com/a")).rejects.toThrow(/not allowed/);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("blocks a redirect to the metadata IP", async () => {
        fetchMock.mockResolvedValueOnce(
            redirect("http://169.254.169.254/latest/meta-data/", 301),
        );
        await expect(safeFetch("https://example.com/a")).rejects.toThrow(/not allowed/);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("blocks a relative-looking redirect to a bracketed IPv6 loopback", async () => {
        fetchMock.mockResolvedValueOnce(redirect("http://[::1]:8080/"));
        await expect(safeFetch("https://example.com/a")).rejects.toThrow(/not allowed/);
    });

    it("blocks a public hostname that resolves to a private IP", async () => {
        resolvesTo("10.0.0.5");
        await expect(safeFetch("https://evil.example.com/")).rejects.toThrow(/not allowed/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("blocks when any resolved address is private", async () => {
        resolvesTo("93.184.216.34", "::ffff:127.0.0.1");
        await expect(safeFetch("https://mixed.example.com/")).rejects.toThrow(/not allowed/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("blocks a redirect hop whose hostname resolves to a private IP", async () => {
        lookupMock
            .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
            .mockResolvedValueOnce([{ address: "192.168.0.10", family: 4 }]);
        fetchMock.mockResolvedValueOnce(redirect("https://rebind.example.net/"));
        await expect(safeFetch("https://example.com/a")).rejects.toThrow(/not allowed/);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("blocks a bracketed IPv6 literal URL without a request", async () => {
        await expect(safeFetch("http://[::ffff:127.0.0.1]/")).rejects.toThrow(/not allowed/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("fails closed when DNS resolution fails", async () => {
        lookupMock.mockRejectedValue(new Error("ENOTFOUND"));
        await expect(safeFetch("https://nope.example.com/")).rejects.toThrow(/resolve/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("stops after the hop cap", async () => {
        fetchMock.mockImplementation(async () => redirect("https://example.com/next"));
        await expect(safeFetch("https://example.com/a")).rejects.toThrow(/Too many redirects/);
        expect(fetchMock).toHaveBeenCalledTimes(MAX_REDIRECT_HOPS + 1);
    });

    it("allows exactly the maximum number of hops", async () => {
        for (let i = 0; i < MAX_REDIRECT_HOPS; i++) {
            fetchMock.mockResolvedValueOnce(redirect(`https://example.com/${i}`));
        }
        fetchMock.mockResolvedValueOnce(new Response("ok", { status: 200 }));
        const { response } = await safeFetch("https://example.com/start");
        expect(response.status).toBe(200);
    });
});
