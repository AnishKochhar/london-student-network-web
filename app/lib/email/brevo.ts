import { DefaultEmailPayloadType } from "../types/emails";
import { getDefaultSender } from "./config";

export const BREVO_SEND_URL = "https://api.brevo.com/v3/smtp/email";
export const BREVO_BLOCKED_CONTACTS_URL = "https://api.brevo.com/v3/smtp/blockedContacts";

// Brevo reports account problems (no credits left, account still under
// validation, sender or domain not validated, daily limit reached) as 400, 402
// or 403 with a code or message that says so. None of these is about the
// recipient, so they must not be treated as a bad message.
const ACCOUNT_LEVEL_CODES = new Set([
    "not_enough_credits",
    "account_under_validation",
    "permission_denied",
    "unauthorized",
    "dmarc policy requires domain authentication",
]);
const ACCOUNT_LEVEL_DETAIL =
    /\bsender\b|credit|\baccount\b|quota|daily limit|sending limit|not (yet )?(activated|validated|authori[sz]ed)/i;

export class BrevoSendError extends Error {
    readonly status: number | null;
    readonly code: string | null;
    readonly detail: string | null;

    constructor(
        message: string,
        status: number | null,
        options: { code?: string | null; detail?: string | null } = {},
    ) {
        super(message);
        this.name = "BrevoSendError";
        this.status = status;
        this.code = options.code ?? null;
        this.detail = options.detail ?? null;
    }

    get accountLevel(): boolean {
        if (this.status === 402) return true;
        if (this.code && ACCOUNT_LEVEL_CODES.has(this.code.toLowerCase())) return true;
        return ACCOUNT_LEVEL_DETAIL.test(this.detail ?? "");
    }

    // Failures that say nothing about the message itself: the network, a bad or
    // missing key, rate limits, an outage, an account problem. Retrying later can
    // succeed, so bulk mail is held back instead of being marked dropped.
    get retryable(): boolean {
        return (
            this.status === null ||
            this.status === 401 ||
            this.status === 403 ||
            this.status === 408 ||
            this.status === 429 ||
            this.status >= 500 ||
            this.accountLevel
        );
    }
}

interface BrevoAddress {
    email: string;
    name?: string;
}

export interface BrevoSendBody {
    sender: BrevoAddress;
    to: BrevoAddress[];
    replyTo?: BrevoAddress;
    subject: string;
    htmlContent: string;
    textContent?: string;
    headers?: Record<string, string>;
}

// "Name <a@b.com>" or "a@b.com"
export function parseAddress(raw: string): BrevoAddress {
    const trimmed = raw.trim();
    const match = trimmed.match(/^(.*?)\s*<([^<>]+)>$/);
    if (match) {
        const name = match[1].trim().replace(/^"(.*)"$/, "$1");
        return name ? { email: match[2].trim(), name } : { email: match[2].trim() };
    }
    return { email: trimmed };
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
}

export function buildBrevoBody(
    payload: DefaultEmailPayloadType,
    env: NodeJS.ProcessEnv = process.env,
): BrevoSendBody {
    if (!payload.text && !payload.html) {
        throw new Error("At least one of 'text' or 'html' must be provided.");
    }

    const defaults = getDefaultSender(env);
    const sender = payload.from
        ? parseAddress(payload.from)
        : { email: defaults.email, name: defaults.name };

    const htmlContent =
        payload.html ?? `<p>${escapeHtml(payload.text ?? "").replace(/\n/g, "<br>")}</p>`;

    return {
        sender,
        to: [parseAddress(payload.to)],
        ...(payload.replyTo && { replyTo: parseAddress(payload.replyTo) }),
        subject: payload.subject,
        htmlContent,
        ...(payload.text && { textContent: payload.text }),
        ...(payload.headers &&
            Object.keys(payload.headers).length > 0 && { headers: payload.headers }),
    };
}

export async function sendViaBrevo(
    payload: DefaultEmailPayloadType,
    apiKey: string,
    fetchImpl: typeof fetch = fetch,
): Promise<{ messageId?: string }> {
    const body = buildBrevoBody(payload);

    let response: Response;
    try {
        response = await fetchImpl(BREVO_SEND_URL, {
            method: "POST",
            headers: {
                "api-key": apiKey,
                "content-type": "application/json",
                accept: "application/json",
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(15000),
        });
    } catch (error) {
        throw new BrevoSendError(
            `Could not reach Brevo: ${error instanceof Error ? error.message : "unknown error"}`,
            null,
        );
    }

    const result = (await response.json().catch(() => ({}))) as {
        messageId?: string;
        message?: string;
        code?: string;
    };

    if (!response.ok) {
        const detail = result.message || result.code || "no detail";
        throw new BrevoSendError(
            `Brevo rejected the email (HTTP ${response.status}): ${detail}`,
            response.status,
            { code: result.code ?? null, detail: result.message ?? null },
        );
    }

    return { messageId: result.messageId };
}

// Brevo's one-click unsubscribe (the mail client's own unsubscribe button) puts
// the address on the transactional block list, which would stop password resets
// and confirmations too. Campaign opt-outs are tracked in email_contacts, so the
// block is lifted. 404 means the address was not blocked.
export async function unblockTransactionalContact(
    email: string,
    apiKey: string,
    fetchImpl: typeof fetch = fetch,
): Promise<"unblocked" | "not_blocked"> {
    const response = await fetchImpl(
        `${BREVO_BLOCKED_CONTACTS_URL}/${encodeURIComponent(email)}`,
        {
            method: "DELETE",
            headers: { "api-key": apiKey, accept: "application/json" },
            signal: AbortSignal.timeout(15000),
        },
    );
    if (response.status === 404) return "not_blocked";
    if (!response.ok) {
        throw new BrevoSendError(
            `Brevo could not unblock the contact (HTTP ${response.status})`,
            response.status,
        );
    }
    return "unblocked";
}
