import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const redisCtor = vi.fn();

vi.mock("ioredis", () => ({
    default: class FakeRedis {
        constructor(...args: unknown[]) {
            redisCtor(...args);
        }
        on() {
            return this;
        }
    },
}));

import {
    getSharedRedis,
    REDIS_COMMAND_TIMEOUT_MS,
    REDIS_CONNECT_TIMEOUT_MS,
} from "./redis-client";

describe("getSharedRedis", () => {
    beforeEach(() => {
        redisCtor.mockReset();
        global._redis = undefined;
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        global._redis = undefined;
    });

    it("throws a clear error when REDIS_URL is unset", () => {
        vi.stubEnv("REDIS_URL", "");
        expect(() => getSharedRedis()).toThrow("REDIS_URL");
        expect(redisCtor).not.toHaveBeenCalled();
    });

    it("sets command and connect timeouts and keeps the BullMQ retry setting", () => {
        vi.stubEnv("REDIS_URL", "redis://localhost:6379");
        getSharedRedis();
        expect(redisCtor).toHaveBeenCalledWith("redis://localhost:6379", {
            maxRetriesPerRequest: null,
            commandTimeout: REDIS_COMMAND_TIMEOUT_MS,
            connectTimeout: REDIS_CONNECT_TIMEOUT_MS,
        });
    });

    it("opens one connection per instance however often it is called", () => {
        vi.stubEnv("REDIS_URL", "redis://localhost:6379");
        const a = getSharedRedis();
        const b = getSharedRedis();
        expect(a).toBe(b);
        expect(redisCtor).toHaveBeenCalledTimes(1);
    });
});
