-- 016a_backfill_missing_schema.sql
-- Adds the schema that migrations 002 to 016 describe (or that code already
-- relies on) but that a schema-only snapshot of production taken 2026-12-06
-- shows is missing there. Additive and idempotent: ADD COLUMN IF NOT EXISTS and
-- CREATE INDEX IF NOT EXISTS only, so it is a no-op on any database that
-- already has these objects (a fresh database built from migrations/ already
-- has them from 008 and the base schema).
--
-- The name sorts after 016_event_invitations.sql on purpose. The one-time
-- baseline (baseline_to = 016_event_invitations.sql) records every file whose
-- name sorts at or before that value as applied without running it, so this
-- file must sort after it or the baseline would skip it.

SET LOCAL lock_timeout = '5s';

-- From 008_add_link_only_events.sql (not applied on production)
ALTER TABLE events
ADD COLUMN IF NOT EXISTS link_only BOOLEAN DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_events_link_only
ON events(link_only)
WHERE link_only = false;

COMMENT ON COLUMN events.link_only IS 'When true, event is hidden from public listings but accessible via direct URL. Used for invite-only/private events.';

-- Exists on production but is created by no migration. Checkout code writes it
-- (app/api/events/checkout/*), so a database built from migrations/ needs it.
ALTER TABLE event_payments
ADD COLUMN IF NOT EXISTS donation_amount INTEGER DEFAULT 0;
