import { sql } from "@vercel/postgres";
import { unblockTransactionalContact } from "./brevo";
import {
    BrevoWebhookEvent,
    bounceTypeFor,
    getEventTime,
    mapBrevoEvent,
    normalizeMessageId,
} from "./brevo-events";

export type ProcessResult = "recorded" | "duplicate" | "ignored_event" | "no_matching_send";

interface SendMatch {
    id: string;
    campaign_id: string | null;
    contact_id: string | null;
}

// Only campaign mail has an email_sends row. When Brevo sends a message id the
// match is by that id alone, so events for reminders, password resets and other
// transactional mail never attach to someone's latest campaign send. The
// recipient fallback is only for events that arrive without a message id.
async function findSend(event: BrevoWebhookEvent): Promise<SendMatch | null> {
    const messageId = normalizeMessageId(event["message-id"]);

    if (messageId) {
        const byId = await sql`
            SELECT id, campaign_id, contact_id
            FROM email_sends
            WHERE sendgrid_message_id IN (${messageId}, ${`<${messageId}>`})
            LIMIT 1
        `;
        return (byId.rows[0] as SendMatch | undefined) ?? null;
    }

    const byEmail = await sql`
        SELECT id, campaign_id, contact_id
        FROM email_sends
        WHERE to_email = ${event.email}
          AND sent_at > NOW() - INTERVAL '7 days'
        ORDER BY sent_at DESC
        LIMIT 1
    `;
    return (byEmail.rows[0] as SendMatch | undefined) ?? null;
}

async function liftTransactionalBlock(email: string) {
    const apiKey = process.env.BREVO_API_KEY;
    if (!apiKey) return;
    try {
        const result = await unblockTransactionalContact(email, apiKey);
        if (result === "unblocked") {
            console.log("[BREVO-WEBHOOK] Lifted the transactional block after an unsubscribe");
        }
    } catch (error) {
        console.error(
            "[BREVO-WEBHOOK] Could not lift the transactional block:",
            error instanceof Error ? error.message : error,
        );
    }
}

export async function processBrevoEvent(event: BrevoWebhookEvent): Promise<ProcessResult> {
    const eventType = mapBrevoEvent(event.event);
    if (!eventType) return "ignored_event";

    if (eventType === "unsubscribed") {
        await liftTransactionalBlock(event.email);
    }

    const send = await findSend(event);
    if (!send) return "no_matching_send";

    const eventTime = getEventTime(event).toISOString();

    const inserted = await sql`
        INSERT INTO email_events (send_id, event_type, timestamp, ip_address, user_agent, url, reason, raw_payload)
        SELECT ${send.id}::uuid, ${eventType}, ${eventTime}::timestamptz,
               ${event.sending_ip ?? null}, ${event.user_agent ?? null},
               ${event.link ?? null}, ${event.reason ?? null}, ${JSON.stringify(event)}::jsonb
        WHERE NOT EXISTS (
            SELECT 1 FROM email_events
            WHERE send_id = ${send.id}::uuid
              AND event_type = ${eventType}
              AND timestamp = ${eventTime}::timestamptz
        )
        RETURNING id
    `;

    // Brevo retries, and "opened" and "unique_opened" can describe the same open.
    // The counters below only move for an event that was not seen before.
    if (inserted.rows.length === 0) return "duplicate";

    switch (eventType) {
        case "sent":
            break;

        case "delivered":
            await sql`
                UPDATE email_sends
                SET status = 'delivered', delivered_at = ${eventTime}::timestamptz
                WHERE id = ${send.id}::uuid AND status IN ('pending', 'queued', 'sent')
            `;
            break;

        case "opened":
            await sql`
                UPDATE email_sends
                SET
                    status = CASE WHEN status NOT IN ('clicked', 'bounced', 'dropped', 'spam', 'unsubscribed') THEN 'opened' ELSE status END,
                    first_opened_at = COALESCE(first_opened_at, ${eventTime}::timestamptz),
                    last_opened_at = ${eventTime}::timestamptz,
                    open_count = open_count + 1
                WHERE id = ${send.id}::uuid
            `;
            break;

        case "clicked":
            await sql`
                UPDATE email_sends
                SET
                    status = CASE WHEN status NOT IN ('bounced', 'dropped', 'spam', 'unsubscribed') THEN 'clicked' ELSE status END,
                    first_clicked_at = COALESCE(first_clicked_at, ${eventTime}::timestamptz),
                    click_count = click_count + 1
                WHERE id = ${send.id}::uuid
            `;
            break;

        case "bounced": {
            const bounceType = bounceTypeFor(event.event) ?? "unknown";
            await sql`
                UPDATE email_sends
                SET status = 'bounced', bounce_type = ${bounceType}, error_message = ${event.reason ?? null}
                WHERE id = ${send.id}::uuid
            `;
            if (send.contact_id) {
                await sql`
                    UPDATE email_contacts
                    SET
                        bounce_count = bounce_count + 1,
                        status = CASE WHEN ${bounceType} = 'hard' OR bounce_count >= 2 THEN 'bounced' ELSE status END,
                        updated_at = NOW()
                    WHERE id = ${send.contact_id}::uuid
                `;
            }
            break;
        }

        case "dropped":
            await sql`
                UPDATE email_sends
                SET status = 'dropped', error_message = ${event.reason ?? null}
                WHERE id = ${send.id}::uuid
            `;
            break;

        case "spam":
            await sql`
                UPDATE email_sends SET status = 'spam' WHERE id = ${send.id}::uuid
            `;
            if (send.contact_id) {
                await sql`
                    UPDATE email_contacts
                    SET status = 'complained', updated_at = NOW()
                    WHERE id = ${send.contact_id}::uuid
                `;
            }
            break;

        case "unsubscribed":
            await sql`
                UPDATE email_sends SET status = 'unsubscribed' WHERE id = ${send.id}::uuid
            `;
            if (send.contact_id) {
                await sql`
                    UPDATE email_contacts
                    SET status = 'unsubscribed', unsubscribed_at = NOW(), updated_at = NOW()
                    WHERE id = ${send.contact_id}::uuid
                `;
            }
            break;
    }

    if (send.campaign_id && eventType !== "sent") {
        await updateCampaignStats(send.campaign_id);
    }

    return "recorded";
}

async function updateCampaignStats(campaignId: string) {
    await sql`
        UPDATE email_campaigns
        SET
            delivered_count = (SELECT COUNT(*) FROM email_sends WHERE campaign_id = ${campaignId}::uuid AND status IN ('delivered', 'opened', 'clicked')),
            opened_count = (SELECT COUNT(*) FROM email_sends WHERE campaign_id = ${campaignId}::uuid AND status IN ('opened', 'clicked')),
            clicked_count = (SELECT COUNT(*) FROM email_sends WHERE campaign_id = ${campaignId}::uuid AND status = 'clicked'),
            bounced_count = (SELECT COUNT(*) FROM email_sends WHERE campaign_id = ${campaignId}::uuid AND status = 'bounced'),
            complained_count = (SELECT COUNT(*) FROM email_sends WHERE campaign_id = ${campaignId}::uuid AND status = 'spam'),
            unsubscribed_count = (SELECT COUNT(*) FROM email_sends WHERE campaign_id = ${campaignId}::uuid AND status = 'unsubscribed'),
            updated_at = NOW()
        WHERE id = ${campaignId}::uuid
    `;
}
