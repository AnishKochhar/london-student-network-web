import type Redis from "ioredis";
import { getSharedRedis } from "@/app/lib/config/private/redis-client";

// Resolved on first use, so importing this module (for example while `next build`
// collects page data) neither needs REDIS_URL nor opens a connection.
const redis = new Proxy({} as Redis, {
    get(_target, prop) {
        const client = getSharedRedis();
        const value = Reflect.get(client, prop, client);
        return typeof value === "function" ? value.bind(client) : value;
    },
});

export { redis };
export const BASE_URL = process.env.VERCEL_URL
    ? `https://${process.env.VERCEL_URL}`
    : process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000";
