---
paths:
  - "entity_graph.js"
  - "entity_hubs.js"
  - "rebuild_lock.js"
  - "scripts/entity_report.mjs"
  - "tests/entity_*"
  - "tests/indexing_policy.test.js"
  - "tests/empty_address.test.js"
  - "tests/project_dedupe.test.js"
  - "tests/permit_sitemap_tiers.test.js"
---

# Entity graph and publishing policy

Permits are raw evidence. The primary user-facing entities are **addresses**,
**projects** (inferred clusters of permits at an address), **people_orgs**
(contractors/owners/applicants/architects), and **neighborhoods**. These derived
tables are linked from `permits` via `permits.address_id` / `permits.project_id`.

- Pure, testable derivation logic lives in `entity_graph.js` (`buildEntityGraph`,
  address/name normalization, slug generation, project clustering). Tests:
  `tests/entity_graph.test.js`.
- `worker.js` loads permits, runs `buildEntityGraph`, and persists the result in
  `rebuildEntityGraph(env)` — invoked after the scheduled ingest and via
  `POST /admin/build-graph`.
- The entity-graph tables are part of `schema.sql` / the migrations baseline (originally `migrations/legacy/migration_entity_graph.sql`).
- The rebuild is incremental and non-destructive: it diffs the desired graph against stored rows, relinks only
  changed permits, and deletes entities last, so a failure never unlinks live pages. Outcomes are logged in
  `ingest_logs` as `run_type = 'entity_graph'` (`running` while it works, then `success` / `partial` / `error`);
  `/address/:slug` answers 503 (not 410) for an address with no permits while any permit is unlinked or the
  latest rebuild is `running`, `error` or a `partial` that ended less than 6 hours ago
  (`PARTIAL_REBUILD_UNSETTLED_HOURS`). After that window a `partial` counts as settled and only permits written since
  it ended count as unlinked, so a rebuild that ends `partial` every day cannot hold entity URLs at 503 forever. Every entity route (address, project, neighborhood, contractor, hubs) answers
  503 + `Retry-After` + `no-store` when a read that decides its status or robots fails, and 404s an unknown slug only
  while the graph is settled (`entityGraphSettled`).
- Which entity URLs are published (indexable, sitemapped, listed in hubs) is decided once, in `entity_hubs.js`
  (`projectPagePolicy`/`MULTI_PERMIT_PROJECT_SQL`, `addressIsIndexable`, placeholder neighborhoods/addresses, org
  roles). Pages, sitemaps and hubs all read it; `tests/indexing_policy.test.js` asserts every sitemapped URL answers
  200, index, self-canonical.
- After a bulk import, rebuild: `curl -X POST -H "X-Admin-Token: $ADMIN_API_TOKEN" https://buildingseattle.com/admin/build-graph`
- Only one rebuild runs at a time (`rebuild_lock.js`): a rebuild starts only if no `entity_graph` row is `running` and younger than 30 minutes; otherwise `/admin/build-graph` answers 409 and the cron skips. A run that died leaves its `running` row, which blocks for at most 30 minutes; `POST /admin/build-graph?force=1` overrides it.
- Validation report: `node scripts/entity_report.mjs` (or `GET /admin/entity-report`).
