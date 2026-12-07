import crypto from "crypto";

// Values stored in email_sends.status and email_events.event_type.
export type EmailEventType =
    | "sent"
    | "delivered"
    | "opened"
    | "clicked"
    | "bounced"
    | "dropped"
    | "spam"
    | "unsubscribed";

export interface BrevoWebhookEvent {
    event: string;
    email: string;
    "message-id"?: string;
    ts?: number;
    ts_event?: number;
    ts_epoch?: number;
    date?: string;
    reason?: string;
    link?: string;
    user_agent?: string;
    sending_ip?: string;
}

const BREVO_EVENT_MAP: Record<string, EmailEventType> = {
    request: "sent",
    delivered: "delivered",
    opened: "opened",
    unique_opened: "opened",
    proxy_open: "opened",
    loadedByProxy: "opened",
    click: "clicked",
    hard_bounce: "bounced",
    soft_bounce: "bounced",
    blocked: "bounced",
    invalid_email: "bounced",
    spam: "spam",
    complaint: "spam",
    unsubscribed: "unsubscribed",
    error: "dropped",
};

// Returns null for events we do not store (for example "deferred", which is a
// temporary delay, not an outcome).
export function mapBrevoEvent(brevoEvent: string): EmailEventType | null {
    return BREVO_EVENT_MAP[brevoEvent] ?? null;
}

export function bounceTypeFor(brevoEvent: string): string | null {
    switch (brevoEvent) {
        case "hard_bounce":
            return "hard";
        case "soft_bounce":
            return "soft";
        case "blocked":
            return "blocked";
        case "invalid_email":
            return "invalid";
        default:
            return null;
    }
}

// Brevo sends ids as "<202601011200.1234@smtp-relay.mailin.fr>"; the send API
// returns the same id, so both are compared without angle brackets.
export function normalizeMessageId(raw: string | undefined | null): string | null {
    if (!raw) return null;
    const cleaned = raw.trim().replace(/^<|>$/g, "");
    return cleaned || null;
}

export function getEventTime(event: BrevoWebhookEvent): Date {
    const seconds = event.ts_event ?? event.ts;
    if (typeof seconds === "number" && Number.isFinite(seconds)) {
        return new Date(seconds * 1000);
    }
    if (typeof event.ts_epoch === "number" && Number.isFinite(event.ts_epoch)) {
        return new Date(event.ts_epoch);
    }
    return new Date();
}

function safeEqual(a: string, b: string): boolean {
    const hashA = crypto.createHash("sha256").update(a).digest();
    const hashB = crypto.createHash("sha256").update(b).digest();
    return crypto.timingSafeEqual(hashA, hashB);
}

// The shared secret is accepted as "Authorization: Bearer <secret>" or as a
// ?secret= query parameter on the webhook URL. With no secret configured every
// request is refused.
export function isWebhookAuthorized(
    secret: string | undefined,
    authorizationHeader: string | null,
    querySecret: string | null,
): boolean {
    if (!secret) return false;
    const bearer = authorizationHeader?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
    if (bearer && safeEqual(bearer, secret)) return true;
    if (querySecret && safeEqual(querySecret, secret)) return true;
    return false;
}
