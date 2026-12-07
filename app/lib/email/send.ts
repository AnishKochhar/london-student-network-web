import { DefaultEmailPayloadType } from "../types/emails";
import { sendViaBrevo } from "./brevo";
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

export interface SendEmailOptions {
    // transactional (default): contact replies, confirmations, reminders,
    // password resets. Always sent.
    // bulk: campaigns and invitations. Deferred once the daily budget is used.
    priority?: EmailPriority;
}

export interface SendEmailResult {
    success: true;
    messageId?: string;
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
        throw new Error("Email is not configured: BREVO_API_KEY is not set.");
    }

    const limits = getDailyLimits();

    let reserved: boolean;
    try {
        reserved = await reserveSlot(priority, limits);
    } catch (error) {
        if (priority === "bulk") {
            throw new Error(
                `Could not check the daily email budget, bulk send held back: ${
                    error instanceof Error ? error.message : "unknown error"
                }`,
            );
        }
        console.error("[EMAIL] Could not record the send count, sending anyway:", error);
        reserved = false;
    }

    if (!reserved && priority === "bulk") {
        const retryAfter = nextUtcMidnight();
        console.warn(
            `[EMAIL] Deferred bulk send: campaign budget of ${limits.campaignBudget}/day (limit ${limits.dailyLimit}/day) is used up. It resumes after ${retryAfter.toISOString()}.`,
        );
        throw new EmailDeferredError("Daily bulk email budget used up", retryAfter);
    }

    try {
        const { messageId } = await sendViaBrevo(payload, apiKey);
        return { success: true, messageId };
    } catch (error) {
        if (reserved) {
            await releaseSlot(priority).catch(() => undefined);
        }
        throw error;
    }
}
