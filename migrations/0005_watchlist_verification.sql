-- Migration 0005: Double opt-in verification and delivery watermark for entity watchlists.
-- Apply with `npx wrangler d1 migrations apply buildingseattle --local` (then --remote).
-- Never apply a numbered migration with `d1 execute --file`.

ALTER TABLE watchlists ADD COLUMN confirmation_token_hash TEXT;
ALTER TABLE watchlists ADD COLUMN unsubscribe_token TEXT;
ALTER TABLE watchlists ADD COLUMN confirmation_sent_at DATETIME;
ALTER TABLE watchlists ADD COLUMN confirmed_at DATETIME;
ALTER TABLE watchlists ADD COLUMN unsubscribed_at DATETIME;
ALTER TABLE watchlists ADD COLUMN last_notified_permit_id INTEGER DEFAULT 0;

CREATE UNIQUE INDEX IF NOT EXISTS idx_watchlists_email_entity
  ON watchlists(email, entity_type, entity_value);
CREATE UNIQUE INDEX IF NOT EXISTS idx_watchlists_unsubscribe_token
  ON watchlists(unsubscribe_token)
  WHERE unsubscribe_token IS NOT NULL;
