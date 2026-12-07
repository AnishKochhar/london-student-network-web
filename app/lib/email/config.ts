export const DEFAULT_SENDER_EMAIL = "hello@londonstudentnetwork.com";
export const DEFAULT_SENDER_NAME = "London Student Network";

export const DEFAULT_DAILY_LIMIT = 300;
export const DEFAULT_CAMPAIGN_BUDGET = 200;

export interface DailyLimits {
    dailyLimit: number;
    campaignBudget: number;
}

function parseCount(raw: string | undefined, fallback: number): number {
    if (raw === undefined || raw.trim() === "") return fallback;
    const value = Number.parseInt(raw, 10);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function getDailyLimits(env: NodeJS.ProcessEnv = process.env): DailyLimits {
    const dailyLimit = parseCount(env.EMAIL_DAILY_LIMIT, DEFAULT_DAILY_LIMIT);
    const campaignBudget = Math.min(
        parseCount(env.EMAIL_CAMPAIGN_DAILY_BUDGET, DEFAULT_CAMPAIGN_BUDGET),
        dailyLimit,
    );
    return { dailyLimit, campaignBudget };
}

export function getDefaultSender(env: NodeJS.ProcessEnv = process.env): {
    email: string;
    name: string;
} {
    return {
        email: env.EMAIL_FROM_ADDRESS?.trim() || DEFAULT_SENDER_EMAIL,
        name: env.EMAIL_FROM_NAME?.trim() || DEFAULT_SENDER_NAME,
    };
}
