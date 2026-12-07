import { DefaultEmailPayloadType } from "../types/emails";
import { getDefaultSender } from "./config";

export const BREVO_SEND_URL = "https://api.brevo.com/v3/smtp/email";
export const BREVO_BLOCKED_CONTACTS_URL = "https://api.brevo.com/v3/smtp/blockedContacts";

export class BrevoSendError extends Error {
    readonly status: number | null;

    constructor(message: string, status: number | null) {
        super(message);
        this.name = "BrevoSendError";
        this.status = status;
    }

    // Failures that say nothing about the message itself: the network, a bad or
    // missing key, rate limits, an outage. Retrying later can succeed, so bulk
    // mail is held back instead of being marked dropped.
    get retryable(): boolean {
        return (
            this.status === null ||
            this.status === 401 ||
            this.status === 403 ||
            this.status === 408 ||
            this.status === 429 ||
            this.status >= 500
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
