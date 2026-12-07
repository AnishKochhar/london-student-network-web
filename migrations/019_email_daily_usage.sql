-- Per-UTC-day send counter, used to stay under the Brevo free plan limit
-- (300 emails/day). Transactional mail always sends; bulk mail (campaigns,
-- invitations) stops at a configurable budget and resumes the next UTC day.
-- Additive only: nothing the live site reads is touched.
CREATE TABLE IF NOT EXISTS email_daily_usage (
  day DATE PRIMARY KEY,
  transactional_count INT NOT NULL DEFAULT 0 CHECK (transactional_count >= 0),
  bulk_count INT NOT NULL DEFAULT 0 CHECK (bulk_count >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
