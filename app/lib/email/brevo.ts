import { DefaultEmailPayloadType } from "../types/emails";
import { getDefaultSender } from "./config";

export const BREVO_SEND_URL = "https://api.brevo.com/v3/smtp/email";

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

    const response = await fetchImpl(BREVO_SEND_URL, {
        method: "POST",
        headers: {
            "api-key": apiKey,
            "content-type": "application/json",
            accept: "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
    });

    const result = (await response.json().catch(() => ({}))) as {
        messageId?: string;
        message?: string;
        code?: string;
    };

    if (!response.ok) {
        const detail = result.message || result.code || "no detail";
        throw new Error(`Brevo rejected the email (HTTP ${response.status}): ${detail}`);
    }

    return { messageId: result.messageId };
}
