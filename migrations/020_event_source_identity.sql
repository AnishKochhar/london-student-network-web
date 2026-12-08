-- Stable source identity for scraped events, and a store for the scraper's AI
-- decisions. Additive only: three nullable columns on events, one new table.
-- Hand-made events keep NULL source columns and are never touched by the scraper.
-- source_hash is the hash of the content the source page showed. source_written_hash
-- is the hash of the title, times, venue and description the scraper last wrote to
-- the row, so a later edit on the site can be told apart from a change at the source.
SET LOCAL lock_timeout = '5s';

ALTER TABLE events ADD COLUMN IF NOT EXISTS source_provider TEXT;
ALTER TABLE events ADD COLUMN IF NOT EXISTS source_url TEXT;
ALTER TABLE events ADD COLUMN IF NOT EXISTS source_hash TEXT;
ALTER TABLE events ADD COLUMN IF NOT EXISTS source_written_hash TEXT;

-- Backfill from the sign-up link, which every scraper sets to the source page.
-- A row qualifies only when the organiser is the scraper's organiser, the
-- organiser name belongs to one provider and the link is on that provider's
-- host. The canonical form (no fragment, no trailing slash) must match what the
-- scraper computes. If several rows share one key, the first live row wins and
-- the others keep NULL (the scraper still matches them by title and start).
WITH candidates AS (
  SELECT
    e.id,
    m.provider,
    regexp_replace(regexp_replace(e.sign_up_link, '#.*$', ''), '/+$', '') AS url,
    e.is_deleted,
    e.created_at
  FROM events e
  JOIN (VALUES
    ('Imperial College Union', 'imperial', 'www.imperialcollegeunion.org'),
    ('KCLSU Events', 'kcl', 'www.kclsu.org'),
    ('LSE Students'' Union', 'lse', 'lsesu.native.fm'),
    ('Greenwich Students'' Union', 'greenwich', 'www.greenwichsu.co.uk'),
    ('Westminster Students'' Union', 'westminster', 'uwsu.native.fm')
  ) AS m(organiser, provider, host) ON m.organiser = e.organiser
  WHERE e.organiser_uid = '45ef371c-0cbc-4f2a-b9f1-f6078aa6638c'
    AND e.source_provider IS NULL
    AND e.sign_up_link ~ ('^https://' || replace(m.host, '.', '\.') || '/.+')
),
chosen AS (
  SELECT DISTINCT ON (c.provider, c.url) c.id, c.provider, c.url
  FROM candidates c
  WHERE NOT EXISTS (
    SELECT 1 FROM events x WHERE x.source_provider = c.provider AND x.source_url = c.url
  )
  ORDER BY c.provider, c.url, COALESCE(c.is_deleted, false), c.created_at NULLS LAST, c.id
)
UPDATE events e
SET source_provider = chosen.provider, source_url = chosen.url
FROM chosen
WHERE e.id = chosen.id;

CREATE UNIQUE INDEX IF NOT EXISTS events_source_identity_uniq
  ON events (source_provider, source_url)
  WHERE source_provider IS NOT NULL AND source_url IS NOT NULL;

-- One row per scraped source page: the latest AI decision and the hash of the
-- source content it was made on. The scraper skips a page whose decision is
-- 'exclude' and whose content_hash still matches, and judges it again when the
-- source content changes.
CREATE TABLE IF NOT EXISTS scraper_ai_decisions (
  provider TEXT NOT NULL,
  source_url TEXT NOT NULL,
  title TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('include', 'exclude')),
  reason TEXT,
  model TEXT NOT NULL,
  decided_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (provider, source_url)
);
