# Email

The site sends mail through Brevo's free plan (300 emails a day, no time limit). All sending goes through `sendEmail` in `app/lib/email/send.ts`. SendGrid is gone.

## How it behaves

- **Transactional mail** (contact form, feedback, password resets, verification, registration confirmations, reminders, organiser emails) always sends. If Brevo fails, the caller gets the error, as before.
- **Bulk mail** (campaigns and event invitations) is never dropped for a problem that is not about the message. It is held back, its rows stay `pending`, and a `[EMAIL] Deferred bulk send` warning says why. The reasons are: the daily bulk budget is used up (200 by default, resumes after 00:00 UTC), `BREVO_API_KEY` is not set, the daily counter table does not exist yet or the database errored, or Brevo is unreachable, rate limiting, or rejecting the key (HTTP 401, 403, 408, 429, 5xx), or Brevo reports an account problem (HTTP 402, or a 400 or 403 whose code or message is about credits, the account being under validation, the sender, a daily limit or permissions). Mail that times out is also retried, so in rare cases Brevo accepts a message that is then sent again. Campaigns are retried by the `/api/workers/process-campaigns` cron every 30 minutes. Event invitations have no cron: held-back invitations are sent the next time the organiser sends invitations for that event. A row only becomes `dropped` when Brevo rejects that one message (for example an invalid address). As a backstop, when 3 sends in a row fail with the same error, the run stops, those rows and the rest of the batch go back to `pending`, and a warning is logged, because the same error on every row points at the account or Brevo, not at the recipients. If a campaign starts with 3 recipients that all fail with the same message, it stalls on every run until they are removed or fixed, and the warning shows the error.
- Sends are counted per UTC day in the `email_daily_usage` table (migration 019, shipped in its own pull request). Brevo's own day boundary may differ slightly, so keep a margin.
- Reminder, external forwarding and organiser summary jobs for an event that has already started are dropped, not sent late.
- Brevo events (delivered, opened, clicked, bounced, spam, unsubscribed) come back to `/api/webhooks/brevo` and are written to `email_events` and `email_sends`. Only campaign mail has an `email_sends` row, and events are matched by Brevo message id only, so events for reminders, password resets and other transactional mail are ignored. A repeated event (Brevo retries) does not count twice, except when two copies are processed at the very same moment.
- The Brevo message id (without angle brackets) is stored in `email_sends.sendgrid_message_id`. The column keeps its old name.

### Unsubscribe links and the block list

Brevo adds its own `List-Unsubscribe` header to everything sent through its API, so the header campaigns set may be ignored, and a mail client's one-click unsubscribe works on any message. Brevo would then put the address on its transactional block list, which would also stop password resets. To prevent that, when the webhook receives an `unsubscribed` event it removes the address from Brevo's transactional block list (`DELETE /v3/smtp/blockedContacts/{email}`, needs `BREVO_API_KEY`). Campaigns still stop for that person, because the event also marks them unsubscribed in `email_contacts`. The trade-off: someone who unsubscribes from an event reminder is not blocked from further reminders by Brevo. Removing the block removes the whole entry for that address, whatever the reason was, and if Brevo only adds the block after it sends the webhook the removal finds nothing and the block stays. Check the raw headers of the first real campaign mail to see which `List-Unsubscribe` Brevo actually sent, and check the block list after the first real unsubscribe.

## Environment variables

| Name | Purpose |
| --- | --- |
| `BREVO_API_KEY` | Brevo API key. Without it transactional sends fail with a clear error and bulk sends are held back. |
| `BREVO_WEBHOOK_SECRET` | Shared secret the webhook checks as a Bearer token. Without it the webhook refuses everything. |
| `EMAIL_FROM_ADDRESS` | Default sender, `hello@londonstudentnetwork.com`. Most callers set their own sender. |
| `EMAIL_DAILY_LIMIT` | Optional, default 300. |
| `EMAIL_CAMPAIGN_DAILY_BUDGET` | Optional, default 200. How much of the daily limit bulk mail may use. |

## One-time setup (Anish)

Do steps 1 to 3 before the code is merged. The site starts using Brevo the moment the merged code is deployed.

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

DNS can take up to an hour. Then press Authenticate in Brevo and wait until the domain shows as authenticated.

### 3. Set the key in Vercel

Vercel, the project, Settings, Environment Variables. Add for Production (and Preview if you want previews to send):

- `BREVO_API_KEY` = the key from Brevo
- `BREVO_WEBHOOK_SECRET` = a long random string (`openssl rand -hex 32`)
- `EMAIL_FROM_ADDRESS` = `hello@londonstudentnetwork.com`

Remove `SENDGRID_API_KEY` and `EMAIL_FALLBACK_SERVICE_SECURITY_TOKEN` after the merge, they are no longer used.

### 4. Database

Merge the migration pull request (`migrations/019_email_daily_usage.sql`) first and check the `DB migrate` GitHub Action went green, see `MIGRATIONS.md`. The code works without the table (bulk sends are held back until it exists, transactional mail is unaffected), but the daily cap only counts once it is there.

### 5. Merge the code, then add the webhook

After the code is deployed, create the webhook with a Bearer token so the secret is never in a URL. Run this once, with your own key and secret (do not paste them anywhere shared):

```bash
curl -X POST https://api.brevo.com/v3/webhooks \
  -H "api-key: $BREVO_API_KEY" -H "content-type: application/json" \
  -d '{
    "url": "https://www.londonstudentnetwork.com/api/webhooks/brevo",
    "description": "LSN site events",
    "type": "transactional",
    "events": ["request", "delivered", "opened", "uniqueOpened", "click", "hardBounce", "softBounce", "blocked", "invalid", "spam", "unsubscribed"],
    "auth": { "type": "bearer", "token": "'"$BREVO_WEBHOOK_SECRET"'" }
  }'
```

The webhook screen in the Brevo dashboard may not offer a token option, which is why the API is used.

## Checking it works

Send one contact form message from the site and check hello@londonstudentnetwork.com receives it. Brevo, Transactional, Logs shows each message and its events.
