/**
 * Rate limiting that is shared across serverless instances when REDIS_URL is
 * set (fixed window, INCR + PEXPIRE), and falls back to the in-memory limiter
 * when Redis is not configured or unreachable. Uses its own short-timeout
 * client so a Redis outage cannot stall a hot, best-effort route.
 */

import Redis from "ioredis";
import { rateLimit } from "@/app/lib/rate-limit";

const REDIS_TIMEOUT_MS = 500;

type Config = { windowMs: number; maxRequests: number };
type Result = { success: boolean; resetTime: number };

declare global {
    // eslint-disable-next-line no-var
    var _rateLimitRedis: Redis | null | undefined;
}

function getClient(): Redis | null {
    if (global._rateLimitRedis !== undefined) return global._rateLimitRedis;
    const url = process.env.REDIS_URL;
    if (!url) {
        global._rateLimitRedis = null;
        return null;
    }
    const client = new Redis(url, {
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
        connectTimeout: 2000,
    });
    client.on("error", () => undefined);
    global._rateLimitRedis = client;
    return client;
}

function withTimeout<T>(promise: Promise<T>): Promise<T> {
    return Promise.race([
        promise,
        new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("redis timeout")), REDIS_TIMEOUT_MS),
        ),
    ]);
}

export async function consumeRateLimit(
    identifier: string,
    config: Config,
): Promise<Result> {
    const client = getClient();
    if (client) {
        try {
            const key = `rl:${identifier}:${config.windowMs}`;
            const replies = await withTimeout(
                client.multi().incr(key).pttl(key).exec(),
            );
            const count = Number(replies?.[0]?.[1]);
            let ttl = Number(replies?.[1]?.[1]);
            if (!Number.isFinite(count)) throw new Error("bad redis reply");
            if (count === 1 || !(ttl > 0)) {
                await withTimeout(client.pexpire(key, config.windowMs));
                ttl = config.windowMs;
            }
            return {
                success: count <= config.maxRequests,
                resetTime: Date.now() + ttl,
            };
        } catch {
            // fall through to the in-memory limiter
        }
    }
    const result = rateLimit(identifier, config);
    return { success: result.success, resetTime: result.resetTime };
}
