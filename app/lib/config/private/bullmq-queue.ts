import { Queue } from 'bullmq'
import { getSharedRedis } from './redis-client'

let queue: Queue | undefined;

// Created on first use, so importing this module (for example while `next build`
// collects page data) neither needs REDIS_URL nor opens a connection.
export const reminderQueue = new Proxy({} as Queue, {
    get(_target, prop) {
        queue ??= new Queue("event-email-reminders", {
            connection: getSharedRedis(),
        });
        const value = Reflect.get(queue, prop, queue);
        return typeof value === 'function' ? value.bind(queue) : value;
    },
});
