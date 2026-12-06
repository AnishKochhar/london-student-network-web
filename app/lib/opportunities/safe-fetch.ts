/**
 * SSRF-safe fetching for the jobs engine.
 *
 * Every server-side fetch of a URL that an admin pasted, a source row stores or
 * a third-party page linked to goes through `safeFetch`. It validates the URL,
 * resolves the hostname and rejects non-public addresses, follows redirects by
 * hand and repeats those checks on every hop.
 *
 * Residual risk: the hostname is resolved once for the check and again by fetch,
 * so a DNS-rebinding attacker with a very short TTL can still race the check.
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export const MAX_REDIRECT_HOPS = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function ipv4ToInt(ip: string): number | null {
    const parts = ip.split(".");
    if (parts.length !== 4) return null;
    let n = 0;
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) return null;
        const v = Number(part);
        if (v > 255) return null;
        n = n * 256 + v;
    }
    return n;
}

const BLOCKED_V4: [string, number][] = [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.88.99.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
];

function isBlockedIPv4(ip: string): boolean {
    const n = ipv4ToInt(ip);
    if (n === null) return true;
    return BLOCKED_V4.some(([base, bits]) => {
        const baseInt = ipv4ToInt(base) as number;
        const size = 2 ** (32 - bits);
        return Math.floor(n / size) === Math.floor(baseInt / size);
    });
}

function parseIPv6(ip: string): number[] | null {
    let addr = ip.split("%")[0].toLowerCase();
    const lastColon = addr.lastIndexOf(":");
    const tail = addr.slice(lastColon + 1);
    if (tail.includes(".")) {
        const v4 = ipv4ToInt(tail);
        if (v4 === null) return null;
        const hi = Math.floor(v4 / 65536).toString(16);
        const lo = (v4 % 65536).toString(16);
        addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
    }
    const halves = addr.split("::");
    if (halves.length > 2) return null;
    const toGroups = (s: string) => (s === "" ? [] : s.split(":"));
    const head = toGroups(halves[0]);
    const rest = halves.length === 2 ? toGroups(halves[1]) : [];
    const missing = 8 - head.length - rest.length;
    if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
    const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...rest];
    const out = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
    return out.length === 8 && out.every((g) => !Number.isNaN(g)) ? out : null;
}

function embeddedV4(hi: number, lo: number): string {
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

function isBlockedIPv6(ip: string): boolean {
    const g = parseIPv6(ip);
    if (!g) return true;
    // ::, ::1 and the deprecated IPv4-compatible ::/96
    if (g.slice(0, 6).every((x) => x === 0)) return true;
    // IPv4-mapped ::ffff:0:0/96
    if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
        return isBlockedIPv4(embeddedV4(g[6], g[7]));
    }
    // NAT64 64:ff9b::/96
    if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
        return isBlockedIPv4(embeddedV4(g[6], g[7]));
    }
    // 6to4 2002::/16
    if (g[0] === 0x2002) return isBlockedIPv4(embeddedV4(g[1], g[2]));
    // Teredo 2001::/32 and documentation 2001:db8::/32
    if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0x0db8)) return true;
    // 100::/64 discard-only
    if (g[0] === 0x100 && g.slice(1, 4).every((x) => x === 0)) return true;
    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
    if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
}

/** True when `ip` (bare IPv4 or IPv6, brackets allowed) is not a public address. */
export function isBlockedIp(ip: string): boolean {
    const bare = ip.replace(/^\[|\]$/g, "");
    const kind = isIP(bare);
    if (kind === 4) return isBlockedIPv4(bare);
    if (kind === 6) return isBlockedIPv6(bare);
    return true;
}

function isBlockedHostname(host: string): boolean {
    return (
        host === "localhost" ||
        host.endsWith(".localhost") ||
        host.endsWith(".internal") ||
        host.endsWith(".local") ||
        host.endsWith(".localdomain") ||
        host.endsWith(".home.arpa")
    );
}

/**
 * Synchronous check: http(s) only, no credentials, and no literal private or
 * reserved IP or internal-looking hostname. Does not resolve DNS.
 */
export function assertSafeUrl(rawUrl: string): URL {
    let url: URL;
    try {
        url = new URL(rawUrl);
    } catch {
        throw new Error("Invalid URL.");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error("Only http(s) URLs are allowed.");
    }
    if (url.username || url.password) {
        throw new Error("URLs with credentials are not allowed.");
    }
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (!host) throw new Error("Invalid URL.");
    const bare = host.replace(/^\[|\]$/g, "");
    if (isIP(bare)) {
        if (isBlockedIp(bare)) throw new Error("That host is not allowed.");
    } else if (isBlockedHostname(host)) {
        throw new Error("That host is not allowed.");
    }
    return url;
}

/** assertSafeUrl plus DNS: every address the hostname resolves to must be public. */
export async function assertPublicUrl(rawUrl: string): Promise<URL> {
    const url = assertSafeUrl(rawUrl);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host)) return url;
    let addresses: { address: string }[];
    try {
        addresses = await lookup(host, { all: true, verbatim: true });
    } catch {
        throw new Error("Could not resolve that host.");
    }
    if (addresses.length === 0 || addresses.some((a) => isBlockedIp(a.address))) {
        throw new Error("That host is not allowed.");
    }
    return url;
}

/**
 * fetch with SSRF protection. Redirects are followed manually (at most
 * `maxHops`), and each hop is validated before it is requested.
 */
export async function safeFetch(
    rawUrl: string,
    init: RequestInit = {},
    opts: { maxHops?: number } = {},
): Promise<{ response: Response; finalUrl: string }> {
    const maxHops = opts.maxHops ?? MAX_REDIRECT_HOPS;
    let current = rawUrl;
    let method = init.method ?? "GET";
    let body = init.body;

    for (let hop = 0; ; hop++) {
        const url = await assertPublicUrl(current);
        const response = await fetch(url.toString(), {
            ...init,
            method,
            body,
            redirect: "manual",
        });

        const location = response.headers.get("location");
        if (!REDIRECT_STATUSES.has(response.status) || !location) {
            return { response, finalUrl: url.toString() };
        }
        await response.body?.cancel().catch(() => undefined);
        if (hop >= maxHops) throw new Error("Too many redirects.");

        try {
            current = new URL(location, url).toString();
        } catch {
            throw new Error("Invalid redirect URL.");
        }
        if (
            response.status === 303 ||
            ((response.status === 301 || response.status === 302) && method === "POST")
        ) {
            method = "GET";
            body = undefined;
        }
    }
}
