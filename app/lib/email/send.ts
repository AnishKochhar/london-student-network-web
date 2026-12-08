import { DefaultEmailPayloadType } from "../types/emails";
import { BrevoSendError, sendViaBrevo } from "./brevo";
import { getDailyLimits } from "./config";
import {
    EmailDeferredError,
    EmailPriority,
    nextUtcMidnight,
    releaseSlot,
    reserveSlot,
} from "./daily-cap";

export { EmailDeferredError } from "./daily-cap";
export type { EmailPriority } from "./daily-cap";

// How long bulk mail waits when the cause is not the daily budget (missing key,
// budget table not migrated yet, provider outage). The campaign cron runs every
// 30 minutes, so this is only advice for the log.
const TRANSIENT_RETRY_MS = 15 * 60 * 1000;

export interface SendEmailOptions {
    // transactional (default): contact replies, confirmations, reminders,
    // password resets. Always sent.
    // bulk: campaigns and invitations. Anything that stops a bulk send from
    // going out for a reason other than the message itself (budget used up,
    // no key, budget check failed, provider outage) throws EmailDeferredError,
    // so callers keep the row pending instead of dropping it.
    priority?: EmailPriority;
}

export interface SendEmailResult {
    success: true;
    messageId?: string;
}

function deferBulk(reason: string, retryAfter: Date): EmailDeferredError {
    console.warn(
        `[EMAIL] Deferred bulk send: ${reason}. It is retried after ${retryAfter.toISOString()}.`,
    );
    return new EmailDeferredError(reason, retryAfter);
}

export async function sendEmail(
    payload: DefaultEmailPayloadType,
    options: SendEmailOptions = {},
): Promise<SendEmailResult> {
    const priority = options.priority ?? "transactional";

    if (!payload.text && !payload.html) {
        throw new Error("At least one of 'text' or 'html' must be provided.");
    }

    const apiKey = process.env.BREVO_API_KEY;
    if (!apiKey) {
        if (priority === "bulk") {
            throw deferBulk(
                "BREVO_API_KEY is not set",
                new Date(Date.now() + TRANSIENT_RETRY_MS),
            );
        }
        throw new Error("Email is not configured: BREVO_API_KEY is not set.");
    }

    const limits = getDailyLimits();
    const reservedAt = new Date();

    let reserved: boolean;
    try {
        reserved = await reserveSlot(priority, limits, reservedAt);
    } catch (error) {
        if (priority === "bulk") {
            throw deferBulk(
                `could not check the daily email budget (${
                    error instanceof Error ? error.message : "unknown error"
                })`,
                new Date(Date.now() + TRANSIENT_RETRY_MS),
            );
        }
        console.error("[EMAIL] Could not record the send count, sending anyway:", error);
        reserved = false;
    }

    if (!reserved && priority === "bulk") {
        throw deferBulk(
            `daily bulk budget of ${limits.campaignBudget} (limit ${limits.dailyLimit} a day, shared with transactional mail) is used up`,
            nextUtcMidnight(),
        );
    }

    try {
        const { messageId } = await sendViaBrevo(payload, apiKey);
        return { success: true, messageId };
    } catch (error) {
        if (reserved) {
            await releaseSlot(priority, reservedAt).catch(() => undefined);
        }
        if (priority === "bulk" && error instanceof BrevoSendError && error.retryable) {
            throw deferBulk(error.message, new Date(Date.now() + TRANSIENT_RETRY_MS));
        }
        throw error;
    }
}
