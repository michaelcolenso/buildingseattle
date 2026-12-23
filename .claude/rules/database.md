---
paths:
  - "schema.sql"
  - "migrations/**"
  - "scripts/sql/**"
  - "tests/schema_migrations.test.js"
  - "wrangler.toml"
---

# D1 schema and migrations

## Schema

Core source tables: `permits`, `contractors`, `leads`. Permits reference contractors via `contractor_id`. Neighborhood and permit type are inferred/normalized at ingest time. `schema.sql` is the **complete** current schema (no seed rows); `tests/schema_migrations.test.js` fails if it differs from `migrations/0000_baseline.sql` plus every later numbered migration. Production enforces the schema's foreign keys (D1 default), e.g. a permit cannot be deleted while `project_permits` / `permit_participants` rows point at it.

## Migrations

Schema changes use `wrangler d1 migrations` (`migrations_dir = "migrations"` on the `DB` binding in `wrangler.toml`; wrangler tracks applied files in the `d1_migrations` table).

- `migrations/0000_baseline.sql` is production's schema as read from `sqlite_master` on 2026-11-27 (idempotent `IF NOT EXISTS`). Production already has it; it is only *marked* applied there (bootstrap below).
- New change: `npx wrangler d1 migrations create buildingseattle <snake_name>` (creates the next `migrations/NNNN_<snake_name>.sql`), write additive/idempotent SQL, mirror it in `schema.sql` in the same commit, run `npm test`, then `npx wrangler d1 migrations apply buildingseattle --local` before `--remote`.
- Never edit a migration that production has applied; add a new one. Never run `schema.sql` or a migration file against production with `d1 execute --file`.
- `migrations/legacy/` holds the old hand-applied `migration_*.sql` files for history only (wrangler reads `migrations/*.sql`, not subdirectories). Its README says which ones production has; `migration_alert_watches.sql` was never applied and nothing uses it.

The one-time bootstrap of wrangler's `d1_migrations` table on production is
step 6 of `docs/deploy-runbook.md`; the same order holds for every migration:
take a Time Travel bookmark, `npx wrangler d1 migrations apply buildingseattle --remote`,
verify with `SELECT name, applied_at FROM d1_migrations ORDER BY id`, then merge.
The `new-migration` skill walks through a new change.
