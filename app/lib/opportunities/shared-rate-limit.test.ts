import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const exec = vi.fn();
const pexpire = vi.fn();
const redisCtor = vi.fn();

vi.mock("ioredis", () => ({
    default: class FakeRedis {
        constructor(...args: unknown[]) {
            redisCtor(...args);
        }
        on() {
            return this;
        }
        multi() {
            const chain = { incr: () => chain, pttl: () => chain, exec };
            return chain;
        }
        pexpire(...args: unknown[]) {
            return pexpire(...args);
        }
    },
}));

import { consumeRateLimit } from "./shared-rate-limit";

const config = { windowMs: 60_000, maxRequests: 2 };

describe("consumeRateLimit", () => {
    beforeEach(() => {
        exec.mockReset();
        pexpire.mockReset().mockResolvedValue(1);
        redisCtor.mockReset();
        global._rateLimitRedis = undefined;
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        global._rateLimitRedis = undefined;
    });

    it("uses the in-memory limiter when REDIS_URL is unset", async () => {
        vi.stubEnv("REDIS_URL", "");
        const id = `mem-${Math.random()}`;
        expect((await consumeRateLimit(id, config)).success).toBe(true);
        expect((await consumeRateLimit(id, config)).success).toBe(true);
        expect((await consumeRateLimit(id, config)).success).toBe(false);
        expect(redisCtor).not.toHaveBeenCalled();
    });

    it("counts in Redis when REDIS_URL is set and sets the window on first hit", async () => {
        vi.stubEnv("REDIS_URL", "redis://localhost:6379");
        exec.mockResolvedValueOnce([[null, 1], [null, -1]]);
        const first = await consumeRateLimit("a", config);
        expect(first.success).toBe(true);
        expect(pexpire).toHaveBeenCalledWith("rl:a:60000", 60_000);

        exec.mockResolvedValueOnce([[null, 3], [null, 30_000]]);
        const third = await consumeRateLimit("a", config);
        expect(third.success).toBe(false);
        expect(pexpire).toHaveBeenCalledTimes(1);
        expect(redisCtor).toHaveBeenCalledTimes(1);
    });

    it("creates a fail-fast client with a command timeout", async () => {
        vi.stubEnv("REDIS_URL", "redis://localhost:6379");
        exec.mockResolvedValueOnce([[null, 1], [null, -1]]);
        await consumeRateLimit("opts", config);
        expect(redisCtor).toHaveBeenCalledWith(
            "redis://localhost:6379",
            expect.objectContaining({
                commandTimeout: 500,
                enableOfflineQueue: false,
            }),
        );
    });

    it("falls back to the in-memory limiter when Redis errors", async () => {
        vi.stubEnv("REDIS_URL", "redis://localhost:6379");
        exec.mockRejectedValue(new Error("connection refused"));
        const id = `fallback-${Math.random()}`;
        expect((await consumeRateLimit(id, config)).success).toBe(true);
        expect((await consumeRateLimit(id, config)).success).toBe(true);
        expect((await consumeRateLimit(id, config)).success).toBe(false);
    });
});
