import { sql } from "@vercel/postgres";
import { DailyLimits } from "./config";

export type EmailPriority = "transactional" | "bulk";

export interface DailyUsage {
    transactional: number;
    bulk: number;
}

export class EmailDeferredError extends Error {
    readonly retryAfter: Date;

    constructor(message: string, retryAfter: Date) {
        super(message);
        this.name = "EmailDeferredError";
        this.retryAfter = retryAfter;
    }
}

export function utcDay(now: Date = new Date()): string {
    return now.toISOString().slice(0, 10);
}

export function nextUtcMidnight(now: Date = new Date()): Date {
    return new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
    );
}

export interface BulkAllowance {
    allowed: boolean;
    remaining: number;
    reason?: "campaign_budget" | "daily_limit";
}

// Bulk mail may use the campaign budget, but bulk and transactional mail
// together never go past the daily limit as far as bulk mail is concerned.
export function evaluateBulkAllowance(
    usage: DailyUsage,
    limits: DailyLimits,
): BulkAllowance {
    const budgetLeft = limits.campaignBudget - usage.bulk;
    const limitLeft = limits.dailyLimit - usage.transactional - usage.bulk;
    const remaining = Math.max(0, Math.min(budgetLeft, limitLeft));
    if (remaining > 0) return { allowed: true, remaining };
    return {
        allowed: false,
        remaining: 0,
        reason: budgetLeft <= 0 ? "campaign_budget" : "daily_limit",
    };
}

export async function getUsage(now: Date = new Date()): Promise<DailyUsage> {
    const { rows } = await sql`
        SELECT transactional_count, bulk_count
        FROM email_daily_usage
        WHERE day = ${utcDay(now)}::date
    `;
    return {
        transactional: Number(rows[0]?.transactional_count ?? 0),
        bulk: Number(rows[0]?.bulk_count ?? 0),
    };
}

// Takes one slot for today before sending. Transactional mail always gets a
// slot (it has priority, and the count is only advisory for it). Bulk mail gets
// one only while the campaign budget and the daily limit both have room; the
// check and the increment are one statement, so concurrent workers cannot
// overshoot the budget.
export async function reserveSlot(
    priority: EmailPriority,
    limits: DailyLimits,
    now: Date = new Date(),
): Promise<boolean> {
    const day = utcDay(now);

    if (priority === "transactional") {
        const { rows } = await sql`
            INSERT INTO email_daily_usage (day, transactional_count)
            VALUES (${day}::date, 1)
            ON CONFLICT (day) DO UPDATE
            SET transactional_count = email_daily_usage.transactional_count + 1,
                updated_at = NOW()
            RETURNING transactional_count, bulk_count
        `;
        const total =
            Number(rows[0]?.transactional_count ?? 0) + Number(rows[0]?.bulk_count ?? 0);
        if (total > limits.dailyLimit) {
            console.warn(
                `[EMAIL] Daily limit of ${limits.dailyLimit} reached (${total} counted today). Sending transactional mail anyway; the provider may reject it.`,
            );
        }
        return true;
    }

    if (limits.campaignBudget <= 0 || limits.dailyLimit <= 0) return false;

    const { rows } = await sql`
        INSERT INTO email_daily_usage (day, bulk_count)
        VALUES (${day}::date, 1)
        ON CONFLICT (day) DO UPDATE
        SET bulk_count = email_daily_usage.bulk_count + 1,
            updated_at = NOW()
        WHERE email_daily_usage.bulk_count < ${limits.campaignBudget}
          AND email_daily_usage.transactional_count + email_daily_usage.bulk_count < ${limits.dailyLimit}
        RETURNING bulk_count
    `;
    return rows.length > 0;
}

// Gives a slot back when the provider rejected the send.
export async function releaseSlot(
    priority: EmailPriority,
    now: Date = new Date(),
): Promise<void> {
    const day = utcDay(now);
    if (priority === "transactional") {
        await sql`
            UPDATE email_daily_usage
            SET transactional_count = GREATEST(transactional_count - 1, 0), updated_at = NOW()
            WHERE day = ${day}::date
        `;
        return;
    }
    await sql`
        UPDATE email_daily_usage
        SET bulk_count = GREATEST(bulk_count - 1, 0), updated_at = NOW()
        WHERE day = ${day}::date
    `;
}
