-- Migration 0006: Watchlist digests that cannot skip permits.
-- Apply with `npx wrangler d1 migrations apply buildingseattle --local` (then --remote).
-- Never apply a numbered migration with `d1 execute --file`.
--
-- baseline_permit_id: the newest permit id when the watchlist was confirmed.
--   Permits at or below it predate the subscription and are never sent.
-- last_checked_at: when the digest job last looked at this watchlist, so each
--   run starts with the watchlists that waited longest (no fixed first 500).
-- watchlist_deliveries: one row per permit already emailed for a watchlist, so
--   a permit that gains a contractor or address link after a newer permit was
--   sent is still delivered, and a digest capped at 25 permits leaves the rest
--   for the next run instead of skipping them.

ALTER TABLE watchlists ADD COLUMN baseline_permit_id INTEGER;
ALTER TABLE watchlists ADD COLUMN last_checked_at DATETIME;

-- Existing watchlists: everything up to the old watermark was either sent or
-- skipped before this fix, so treat it as already handled.
UPDATE watchlists
SET baseline_permit_id = COALESCE(last_notified_permit_id, 0)
WHERE baseline_permit_id IS NULL AND confirmed_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS watchlist_deliveries (
    watchlist_id INTEGER NOT NULL,
    permit_id INTEGER NOT NULL,
    sent_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (watchlist_id, permit_id)
);

CREATE INDEX IF NOT EXISTS idx_watchlists_last_checked
  ON watchlists(status, last_checked_at, id);
