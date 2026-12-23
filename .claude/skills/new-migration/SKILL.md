---
name: new-migration
description: Add a D1 schema change the way this repo requires (numbered wrangler migration, schema.sql mirror, local apply, PR note that production applies it before merge). Use whenever a change needs a new table, column or index.
---

# New D1 migration

A push to `main` deploys production at once, and new code fails against an
unmigrated database. So every schema change ships as a numbered migration
that Michael applies to production **before** the PR merges.

1. Create the file (local only, touches no database):
   `npx wrangler d1 migrations create buildingseattle <snake_name>`
2. Write additive, idempotent SQL in the new `migrations/NNNN_<snake_name>.sql`
   (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN`
   only for a column that does not exist yet). Never edit a migration that
   production has applied; check `npx wrangler d1 migrations list buildingseattle --remote`.
3. Mirror the same change in `schema.sql` in the same commit.
4. Run `node --test tests/schema_migrations.test.js`; it fails if `schema.sql`
   differs from the baseline plus every migration.
5. Apply locally: `npx wrangler d1 migrations apply buildingseattle --local`,
   then run `npm test`.
6. Do **not** apply `--remote` yourself (the guard hook asks Michael). In the
   PR description add a "Before merging" section that lists, in order:
   the Time Travel bookmark (`npx wrangler d1 time-travel info buildingseattle`),
   `npx wrangler d1 migrations apply buildingseattle --remote`, and the
   verification query from `docs/deploy-runbook.md`.
7. If the migration adds a column that code reads, say in the PR which routes
   return 500 until it is applied.
