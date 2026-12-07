# Email

The site sends mail through Brevo's free plan (300 emails a day, no time limit). All sending goes through `sendEmail` in `app/lib/email/send.ts`. SendGrid is gone.

## How it behaves

- **Transactional mail** (contact form, feedback, password resets, verification, registration confirmations, reminders, organiser emails) always sends.
- **Bulk mail** (campaigns and event invitations) is held to a daily budget, 200 by default. When the budget is used up, the rest stays queued ("pending") and the next UTC day picks it up again. Campaigns resume from the `/api/workers/process-campaigns` cron. The log line to look for is `[EMAIL] Deferred bulk send`.
- Sends are counted per UTC day in the `email_daily_usage` table. Brevo's own day boundary may differ slightly, so keep a margin.
- Reminder, external forwarding and organiser summary jobs for an event that has already started are dropped, not sent late.
- Brevo events (delivered, opened, clicked, bounced, spam, unsubscribed) come back to `/api/webhooks/brevo` and are written to `email_events` and `email_sends`. Only campaign mail has an `email_sends` row, so events for other mail are ignored. The Brevo message id is stored in `email_sends.sendgrid_message_id` (the column keeps its old name).

## Environment variables

| Name | Purpose |
| --- | --- |
| `BREVO_API_KEY` | Brevo API key. Without it every send fails with a clear error. |
| `BREVO_WEBHOOK_SECRET` | Shared secret the webhook checks. Without it the webhook refuses everything. |
| `EMAIL_FROM_ADDRESS` | Default sender, `hello@londonstudentnetwork.com`. Most callers set their own sender. |
| `EMAIL_DAILY_LIMIT` | Optional, default 300. |
| `EMAIL_CAMPAIGN_DAILY_BUDGET` | Optional, default 200. How much of the daily limit bulk mail may use. |

## One-time setup (Anish)

### 1. Brevo account

1. Create a free account at brevo.com.
2. Senders, Domains & Dedicated IPs, Senders: add `hello@londonstudentnetwork.com` and confirm it.
3. Senders, Domains & Dedicated IPs, Domains: add `londonstudentnetwork.com` and choose to authenticate it. Brevo then shows the records to add. Copy them exactly from that screen.
4. SMTP & API, API keys: create a key. Keep it for step 3 below.

### 2. DNS records at GoDaddy

GoDaddy, My Products, londonstudentnetwork.com, DNS, Add New Record.

| Type | Name | Value |
| --- | --- | --- |
| TXT | `@` | the `brevo-code:...` value Brevo shows |
| CNAME or TXT (as Brevo shows) | the DKIM name Brevo shows (for example `brevo1._domainkey`, and `brevo2._domainkey` if it lists two) | the DKIM value Brevo shows |
| TXT | `_dmarc` | `v=DMARC1; p=none; rua=mailto:hello@londonstudentnetwork.com` (only if there is no `_dmarc` record yet) |

SPF: do not add a second SPF record. A domain may have only one TXT record that starts with `v=spf1`. Edit the existing one and add `include:spf.brevo.com`, keeping the Outlook include and the ending. For example:

```
v=spf1 include:spf.protection.outlook.com include:spf.brevo.com -all
```

If your current record has other includes or a different ending (`~all`), keep them and only add `include:spf.brevo.com` before the ending.

DNS can take up to an hour. Then press Authenticate in Brevo.

### 3. Set the key in Vercel

Vercel, the project, Settings, Environment Variables. Add for Production (and Preview if you want previews to send):

- `BREVO_API_KEY` = the key from Brevo
- `BREVO_WEBHOOK_SECRET` = a long random string (`openssl rand -hex 32`)
- `EMAIL_FROM_ADDRESS` = `hello@londonstudentnetwork.com`

Then redeploy so the new values apply. Remove `SENDGRID_API_KEY` and `EMAIL_FALLBACK_SERVICE_SECURITY_TOKEN`, they are no longer used.

### 4. Webhook in Brevo

Transactional, Settings, Webhooks, Add a new webhook:

- URL: `https://www.londonstudentnetwork.com/api/webhooks/brevo?secret=<BREVO_WEBHOOK_SECRET>`
- Events: Delivered, Opened, Clicked, Hard bounce, Soft bounce, Blocked, Spam, Unsubscribed, Invalid email, Error.

If your Brevo screen offers an authentication option, you can use a Bearer token (the same secret) instead of the `?secret=` part.

### 5. Database

The new table comes from `migrations/019_email_daily_usage.sql`. It is applied by the `DB migrate` GitHub Action after the pull request is merged to `main`, see `MIGRATIONS.md`. Until it runs, bulk sends are held back and transactional mail still sends.

## Checking it works

Send one contact form message from the site and check hello@londonstudentnetwork.com receives it. Brevo, Transactional, Logs shows each message and its events.
