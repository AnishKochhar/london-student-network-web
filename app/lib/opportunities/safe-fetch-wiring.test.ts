import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const safeFetchMock = vi.fn();
vi.mock("./safe-fetch", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./safe-fetch")>();
    return { ...actual, safeFetch: (...args: unknown[]) => safeFetchMock(...args) };
});

import { fetchPage } from "./scrape";
import { fetchGreenhouse, fetchWorkdayFromUrl } from "./sources/providers";

describe("jobs fetchers go through safeFetch", () => {
    const plainFetch = vi.fn();

    beforeEach(() => {
        safeFetchMock.mockReset();
        plainFetch.mockReset().mockRejectedValue(new Error("plain fetch must not be used"));
        vi.stubGlobal("fetch", plainFetch);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("fetchPage uses safeFetch and reports its final URL", async () => {
        safeFetchMock.mockResolvedValue({
            response: new Response("<html><body>hi</body></html>", { status: 200 }),
            finalUrl: "https://example.com/final",
        });
        const page = await fetchPage("https://example.com/start");
        expect(safeFetchMock).toHaveBeenCalledTimes(1);
        expect(safeFetchMock.mock.calls[0][0]).toBe("https://example.com/start");
        expect(page.finalUrl).toBe("https://example.com/final");
        expect(plainFetch).not.toHaveBeenCalled();
    });

    it("fetchPage surfaces a safeFetch rejection", async () => {
        safeFetchMock.mockRejectedValue(new Error("That host is not allowed."));
        await expect(fetchPage("http://127.0.0.1/")).rejects.toThrow(/not allowed/);
        expect(plainFetch).not.toHaveBeenCalled();
    });

    it("ATS JSON fetches (getJson) use safeFetch", async () => {
        safeFetchMock.mockResolvedValue({
            response: new Response(JSON.stringify({ jobs: [] }), { status: 200 }),
            finalUrl: "https://boards-api.greenhouse.io/x",
        });
        await fetchGreenhouse("acme");
        expect(safeFetchMock).toHaveBeenCalledTimes(1);
        expect(String(safeFetchMock.mock.calls[0][0])).toContain("boards-api.greenhouse.io");
        expect(plainFetch).not.toHaveBeenCalled();
    });

    it("Workday fetches use safeFetch", async () => {
        safeFetchMock.mockImplementation(async () => ({
            response: new Response(JSON.stringify({ jobPostings: [] }), { status: 200 }),
            finalUrl: "https://acme.wd3.myworkdayjobs.com/x",
        }));
        vi.useFakeTimers();
        const run = fetchWorkdayFromUrl("https://acme.wd3.myworkdayjobs.com/en-US/Careers");
        await vi.runAllTimersAsync();
        await run;
        vi.useRealTimers();
        expect(safeFetchMock).toHaveBeenCalled();
        expect(plainFetch).not.toHaveBeenCalled();
    });
});
