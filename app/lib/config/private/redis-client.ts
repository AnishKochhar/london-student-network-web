import Redis from "ioredis";

export const REDIS_COMMAND_TIMEOUT_MS = 5000;
export const REDIS_CONNECT_TIMEOUT_MS = 10000;

declare global {
    // eslint-disable-next-line no-var
    var _redis: Redis | undefined;
}

export function getSharedRedis(): Redis {
    if (!global._redis) {
        const url = process.env.REDIS_URL;
        if (!url) {
            throw new Error("REDIS_URL environment variable is not set");
        }
        global._redis = new Redis(url, {
            maxRetriesPerRequest: null, // required by BullMQ
            commandTimeout: REDIS_COMMAND_TIMEOUT_MS,
            connectTimeout: REDIS_CONNECT_TIMEOUT_MS,
        });
        global._redis.on("error", (error) => {
            console.error("Error connecting to Redis:", error);
        });
    }
    return global._redis;
}
