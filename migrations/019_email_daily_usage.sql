-- Per-UTC-day send counter, used to stay under the Brevo free plan limit
-- (300 emails/day). Transactional mail always sends; bulk mail (campaigns,
-- invitations) stops at a configurable budget and resumes the next UTC day.
CREATE TABLE IF NOT EXISTS email_daily_usage (
  day DATE PRIMARY KEY,
  transactional_count INT NOT NULL DEFAULT 0 CHECK (transactional_count >= 0),
  bulk_count INT NOT NULL DEFAULT 0 CHECK (bulk_count >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Webhook fallback lookup by recipient when a message id is missing.
CREATE INDEX IF NOT EXISTS idx_email_sends_to_email_sent_at ON email_sends(to_email, sent_at DESC);
