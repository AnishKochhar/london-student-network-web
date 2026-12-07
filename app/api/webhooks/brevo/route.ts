import { NextRequest, NextResponse } from "next/server";
import { BrevoWebhookEvent, isWebhookAuthorized } from "@/app/lib/email/brevo-events";
import { processBrevoEvent } from "@/app/lib/email/brevo-webhook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST /api/webhooks/brevo - Brevo transactional webhook.
// Authenticated with BREVO_WEBHOOK_SECRET, sent as "Authorization: Bearer <secret>"
// or as ?secret=<secret> on the webhook URL.
export async function POST(request: NextRequest) {
    const authorized = isWebhookAuthorized(
        process.env.BREVO_WEBHOOK_SECRET,
        request.headers.get("authorization"),
        request.nextUrl.searchParams.get("secret"),
    );
    if (!authorized) {
        console.error("[BREVO-WEBHOOK] Rejected request with a missing or wrong secret");
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    let events: BrevoWebhookEvent[];
    try {
        const body = await request.json();
        events = (Array.isArray(body) ? body : [body]).filter(
            (item): item is BrevoWebhookEvent =>
                !!item && typeof item.event === "string" && typeof item.email === "string",
        );
    } catch {
        return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
    }

    const counts = { recorded: 0, ignored_event: 0, no_matching_send: 0 };
    try {
        for (const event of events) {
            counts[await processBrevoEvent(event)]++;
        }
    } catch (error) {
        console.error("[BREVO-WEBHOOK] Error processing event:", error);
        return NextResponse.json({ error: "Webhook processing failed" }, { status: 500 });
    }

    return NextResponse.json({ success: true, ...counts });
}
