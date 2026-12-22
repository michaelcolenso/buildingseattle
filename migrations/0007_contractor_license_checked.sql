-- Migration 0007: when each contractor's WA L&I facts were last checked.
-- Apply with `npx wrangler d1 migrations apply buildingseattle --local` (then --remote).
-- Never apply a numbered migration with `d1 execute --file`.
--
-- license_status, insurance and bond are shown only while this stamp is recent
-- (contractor_license.js). It starts NULL, so every status saved before the
-- daily refresh existed stays hidden until it has been re-checked.

ALTER TABLE contractors ADD COLUMN license_checked_at DATETIME;
