-- Migration 0008: newly licensed Seattle businesses and their weekly email.
-- Apply with `npx wrangler d1 migrations apply buildingseattle --local` (then --remote).
-- Never apply a numbered migration with `d1 execute --file`.
--
-- business_licenses: accounts from the city's active business license table
--   (data.seattle.gov wnbq-64tb), kept by new_businesses.js. Sole
--   proprietorships and general partnerships are never stored.
-- first_seen_on: the day the import first saw the account. NULL for accounts
--   already listed when tracking began, which are never called new.
-- closed_on: the day the account left the city's active list.
-- watchlists.last_notified_business_id: newest business already emailed to a
--   `new_businesses` watchlist.

CREATE TABLE IF NOT EXISTS business_licenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_number TEXT NOT NULL UNIQUE,
    location_number INTEGER NOT NULL,
    legal_name TEXT NOT NULL,
    trade_name TEXT,
    ownership_type TEXT,
    naics_code TEXT,
    naics_description TEXT,
    category TEXT NOT NULL,
    start_date TEXT,
    street_address TEXT,
    zip TEXT,
    phone TEXT,
    neighborhood TEXT,
    first_seen_on TEXT,
    closed_on TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_business_licenses_location
  ON business_licenses(location_number DESC);

ALTER TABLE watchlists ADD COLUMN last_notified_business_id INTEGER;
