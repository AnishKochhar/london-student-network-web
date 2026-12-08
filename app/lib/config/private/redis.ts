'use server'

import type Redis from 'ioredis';
import { getSharedRedis } from './redis-client';

// One shared client per serverless instance, with a command timeout so a slow
// Redis rejects the call instead of hanging the function.
export default async function getRedisClient(): Promise<Redis> {
    return getSharedRedis();
}
