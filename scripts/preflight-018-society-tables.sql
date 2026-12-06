-- Read-only preflight for migration 018 (society intelligence network).
-- Run this against the target database BEFORE applying 018:
--   psql "$POSTGRES_URL" -f scripts/preflight-018-society-tables.sql
--
-- Every row must say exists = false. If any row says true, STOP: 018 uses
-- CREATE TABLE IF NOT EXISTS, so an existing table with the same name would be
-- skipped silently and the indexes that follow could fail or land on the wrong
-- columns. Work out where that table came from before going further.
--
-- Only reads the catalog: nothing is created, changed or deleted.

BEGIN READ ONLY;

SELECT name AS table_name,
       to_regclass('public.' || name) IS NOT NULL AS exists
FROM unnest(ARRAY[
    'universities',
    'societies',
    'society_sources',
    'society_import_candidates',
    'society_contacts',
    'society_event_candidates',
    'society_review_items',
    'society_claim_invites',
    'society_interactions',
    'saved_societies'
]) AS name
ORDER BY name;

ROLLBACK;
