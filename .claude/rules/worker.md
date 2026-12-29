---
paths:
  - "worker.js"
  - "edge_cache.js"
  - "page_views.js"
  - "brand_ui.js"
  - "site_content.js"
  - "public/brand/**"
  - "tests/worker.test.js"
  - "tests/edge_cache.test.js"
---

# worker.js and the HTML edge cache

The backend lives in `worker.js` (about 12,000 lines). Pure/shared logic is split into sibling modules: `entity_graph.js` (see Entity Graph), `adu.js` (ADU/DADU classification), `entity_hubs.js` (hub-page SEO config), `value_counting.js` (how permit values are summed: a valuation SDCI repeats across a project's demolition permits counts once; use `countedValueSql()` in any `SUM` of value), `brand_ui.js` (server-rendered design-system pieces: status pills, icons; styles in `public/brand/bundle.css`), `basis_reset.js` + `basis_reset_routes.js` (Basis Reset Radar, see `docs/basis-reset-radar.md`), `mcp.js` (MCP server at `/mcp`, tests in `tests/mcp.test.js`), and `security.js` (rate limits, Origin checks, Turnstile, API-key tiers, strict param parsing; tests in `tests/security.test.js`). `worker.js` contains:

- Path-based route dispatch at the top of `fetch()`
- **All HTML pages are inlined as template literals** — there is no separate templating engine or frontend build step
- SQL queries are built inline with parameterized bindings via the D1 `prepare().bind()` API
- CORS headers are added to public responses; `/admin*`, the alert sign-up and `/leads` send none (same-origin only)
- `withHtmlEdgeCache` (helpers in `edge_cache.js`) caches public 200 HTML in `caches.default`. The key keeps only the query params a route reads (`HTML_CACHE_QUERY_PARAMS`; add a param there when a page starts reading one), plus the deploy version (`CF_VERSION_METADATA`), `HTML_CACHE_VERSION`, the development-sites flag and a data day that rolls over at 14:00 UTC. Pages with `max-age>=3600` live a day at the edge, shorter ones an hour. Non-200 (so never a 5xx), `no-store`/`private` pages and pages rendered from URLs with extra params are never stored. Noindex pages are stored only on the entity routes (`/address/`, `/project/`, `/contractor/`, `/neighborhood/`; `noindexIsCacheable`), whose noindex is publishing policy and which answer 503 + `no-store` when a deciding read fails; elsewhere (insights, `/permits`, hubs) a swallowed read error can render a noindex "no data" page, so those stay uncached. `/admin*` and `/api/admin*` are always `private, no-store` with no CORS.
- `page_views.js` owns first-party page-view logging: bots are skipped, humans sampled at `PAGE_VIEW_SAMPLE_RATE`, and its own cron (`30 9 * * *`, `PAGE_VIEW_RETENTION_CRON`; `scheduled()` dispatches on `event.cron`) prunes rows older than 90 days in bounded batches, never in the same invocation as the ingest.

## Key routes

| Route | Purpose |
|---|---|
| `GET /` | Landing page |
| `GET /api/permits` | Query permits (supports `?neighborhood=`, `?type=`, `?permit=`) |
| `GET /api/contractors` | List contractors with active project counts |
| `GET /api/stats` | Aggregate counts for dashboard |
| `GET /contractor/:slug` | Contractor detail page (curated `contractors` table, falls back to `people_orgs`) |
| `GET /address/:slug` | Address / property entity page |
| `GET /project/:slug` | Inferred project entity page |
| `GET /neighborhood/:slug` | Neighborhood entity page |
| `GET /new-businesses` | Newly licensed businesses (`new_businesses.js`; `?neighborhood=`, `?category=`, `?page=`) |
| `GET /data` | Sources, coverage and free access (nothing is sold) |
| `GET /sitemap.xml` | Sitemap index for all public page types |
| `GET /sitemaps/:section[-:page].xml` | Category child sitemap; dynamic sections split at 45,000 URLs |
| `POST /leads` / `/leads/batch` | Lead capture |
| `POST /ingest/permit` / `/ingest/permit/batch` | Data ingestion (requires `X-Ingest-Token`) |
| `POST /ingest/contractor` / `/ingest/contractor/batch` | Data ingestion (requires `X-Ingest-Token`) |
| `POST /ingest/permit/enrichment/batch` | Enrichment ingest from `scripts/enrich_unenriched.py` (requires `X-Ingest-Token`) |
| `POST /alerts/subscribe` | Per-permit status-change alert opt-in (double opt-in) |
| `GET /alerts/confirm` | Confirm alert subscription |
| `GET`/`POST /alerts/unsubscribe` | One-click unsubscribe (`List-Unsubscribe` compliant) |
| `GET /api/{status-changes,basis-reset,plan-review,pipeline,housing,adu-dadu,map,contractor-scorecards,network}` | JSON behind the `/insights/*` pages |
| `GET`/`POST /mcp` | MCP server (tools defined in `mcp.js`) |
| `POST /ingest/basis-reset` | Basis Reset event ingest (requires `X-Ingest-Token`) |
| `POST /admin/build-graph` | Rebuild the derived entity graph (admin auth) |
| `GET /admin/entity-report` | Entity-graph validation report JSON (admin auth) |

See `alerts-and-api.md` and `ingest.md` in this folder for the alert, API-tier and ingest rules behind these routes.
