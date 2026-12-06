/**
 * Public-page fetching for society ingestion (P5).
 *
 * Time-limited and size-capped. Every request goes through `safeFetch` from the
 * opportunities engine, which validates the URL, resolves the hostname, rejects
 * non-public addresses and repeats those checks on every redirect hop. Used for
 * best-effort LIVE fetching of public SU directory pages. Live fetch is allowed
 * to fail (the admin always has the manual paste fallback), so callers should
 * catch and degrade.
 *
 * SAFETY: this only ever READS public pages (inbound). It never sends anything,
 * and we never fetch logged-in/private pages.
 */

import { safeFetch } from "@/app/lib/opportunities/safe-fetch";

const FETCH_TIMEOUT_MS = 10_000;
const MAX_BYTES = 3_000_000; // 3 MB cap on fetched pages
const USER_AGENT =
    "Mozilla/5.0 (compatible; LSN-SocietyBot/1.0; +https://londonstudentnetwork.com)";

async function readCapped(response: Response): Promise<string> {
    const reader = response.body?.getReader();
    if (!reader) return "";
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (total < MAX_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.byteLength;
    }
    await reader.cancel().catch(() => undefined);
    const merged = new Uint8Array(Math.min(total, MAX_BYTES));
    let offset = 0;
    for (const chunk of chunks) {
        const room = merged.byteLength - offset;
        if (room <= 0) break;
        merged.set(room < chunk.byteLength ? chunk.subarray(0, room) : chunk, offset);
        offset += Math.min(chunk.byteLength, room);
    }
    return new TextDecoder("utf-8").decode(merged);
}

export async function fetchPublicPage(
    rawUrl: string,
): Promise<{ html: string; finalUrl: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
        const { response, finalUrl } = await safeFetch(rawUrl, {
            signal: controller.signal,
            headers: { "User-Agent": USER_AGENT, Accept: "text/html,*/*" },
        });
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            throw new Error(`Fetch failed with status ${response.status}.`);
        }
        const html = await readCapped(response);
        return { html, finalUrl };
    } catch (error) {
        if (error instanceof Error && error.name === "AbortError") {
            throw new Error("The page took too long to respond.");
        }
        throw error instanceof Error ? error : new Error("Fetch failed.");
    } finally {
        clearTimeout(timer);
    }
}
