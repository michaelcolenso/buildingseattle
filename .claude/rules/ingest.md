---
paths:
  - "sdci_feed.js"
  - "permit_upsert.js"
  - "sdci_mappings.js"
  - "sdci_mappings.py"
  - "data/sdci_mappings.json"
  - "sdci_scraper.py"
  - "direct_import.py"
  - "sdci_enrich.py"
  - "sdci_detail_probe.py"
  - "contractor_license.js"
  - "new_businesses.js"
  - "development_sites.js"
  - "scripts/enrich*.py"
  - "scripts/official_enrichment.py"
  - "scripts/enrichment_queue.py"
  - "scripts/check_freshness.py"
  - ".github/workflows/enrich-daily.yml"
  - ".github/workflows/data-freshness.yml"
  - "tests/sdci_*"
  - "tests/scheduled_ingest.test.js"
  - "tests/permit_upsert.test.js"
  - "tests/test_*enrich*.py"
---

# Ingest, enrichment and SDCI mappings

## Core data flow

```
Seattle Open Data Portal (data.seattle.gov)
  → sdci_scraper.py        (fetch, normalize, write seattle_permits.jsonl)
  → direct_import.py       (POST batch to /ingest/permit)
  → worker.js              (ingest endpoints write to D1)
  → D1 database            (permits + contractors tables with joins)
  → web/API responses      (GET endpoints serve HTML or JSON)
```

## Manual pipeline commands

```bash
# Install dependencies (uses uv)
uv sync --extra dev

# Scrape latest permits from Seattle Open Data Portal
python sdci_scraper.py

# Import scraped permits into running worker (requires INGEST_API_TOKEN)
python direct_import.py

# Run Python tests (one file / one test)
uv run --extra dev pytest tests/
uv run --extra dev pytest tests/test_direct_import.py -k name
```

## Scheduled ingest

- A daily cron (`0 13 * * *`, `scheduled()` in `worker.js`; any trigger other than the page-view retention cron `30 9 * * *` the license cron `20 15 * * *` and the business license cron `10 19 * * *`) ingests base permits, rebuilds the entity graph, and sends pending alerts. `.github/workflows/enrich-daily.yml` enriches permits an hour later (`scripts/enrich_unenriched.py` + `scripts/official_enrichment.py`): new permits plus a bounded rotation of stale ones (status changed since the last enrichment, or still open and enriched >30 days ago; queue SQL in `scripts/enrichment_queue.py`). It queries keyless Seattle GIS (`Development_Sites`, `PARCEL_GEO`), Seattle Open Data (`k44w-2dcq`, `tqk8-y2z5`), and WA L&I Socrata APIs by default (`--source portal` remains available as a fallback) and posts to `https://buildingseattle.com` (override with `WORKER_URL`), never workers.dev.
- The base-feed ingest is incremental (`sdci_feed.js`): each run first reads the newest page by `applieddate DESC` and by `issueddate DESC` (so a new permit never waits for the sweep), then pulls records whose Socrata `:updated_at` moved since the last successful `scheduled` run (its start minus 2 h, keyset `:updated_at, permitnum`), then spends leftover page budget on a weekly full sweep (`run_type = 'full_sweep'`, keyset `permitnum`, applied dates since the earliest permit in D1). Both cap pages per run and resume from `ingest_logs.cursor`. Retries, a schema guard and a mapping guard fail a run loudly. Set the optional secret `SOCRATA_APP_TOKEN` (a data.seattle.gov app token) to send `X-App-Token` and get Socrata's higher throttle. If the incremental pull's first page looks like a full dataset replace (most rows share one `:updated_at` far past the watermark; `detectFullReplace`), the run logs `status = 'degraded'` with the reason in `error_message`, keeps no cursor, and spends the rest of its budget newest-first; older permits then refresh only in the weekly sweep. `degraded` counts as a completed run for planning and the "last ingest" labels; `/api/stats` reports it as `last_feed_status`, and `scripts/check_freshness.py` warns on it (SDCI does republish the whole feed; set `FRESHNESS_ALLOW_DEGRADED=0` to fail instead). The upsert (`permit_upsert.js`) only writes, and only bumps `updated_at`, when a tracked column changed, and never lets an older `source_updated_at` overwrite a newer row.
- There is no wipe endpoint: `POST /ingest/refresh` and `direct_import.py --replace-all` were removed (they let the shared ingest token delete production). Upserts are idempotent, so a re-sync is the next full sweep. To recover from bad data, restore D1 with Time Travel (`npx wrangler d1 time-travel info buildingseattle`, then `npx wrangler d1 time-travel restore buildingseattle --timestamp=<ISO time before the damage>`), then rebuild the graph.

## Neighborhood and type detection

SDCI status and neighborhood mappings live in one file, `data/sdci_mappings.json`, read by `sdci_mappings.js` (worker) and `sdci_mappings.py` (scraper); `tests/fixtures/sdci_mapping_cases.json` holds both test suites to the same answers. Statuses map by exact `statuscurrent` value (unknown values become `pending` and are logged in the run's `ingest_logs.error_message`); the raw value is kept in `permits.status_raw`, and `scripts/sql/status_backfill.sql` recomputes statuses after a map edit. Neighborhood boxes are approximate rectangles tried smallest first (accurate assignment would need the City's neighborhood polygons). Permit type classification is still duplicated in `sdci_scraper.py` and `worker.js`; keep those in sync by hand.

## Contractor license facts

License status, insurance and bond are statements about a named business, so they are shown only while `contractors.license_checked_at` is under 3 days old (`contractor_license.js`). The Worker cron `20 15 * * *` (`LICENSE_REFRESH_CRON`) re-checks every license against data.wa.gov and logs `run_type = 'contractor_license'`; only it sets the stamp. `/api/stats` reports the last good run as `last_license_check_at`, which `scripts/check_freshness.py` watches. If the check stops, the facts disappear and the page links L&I's lookup. Never render `license_status` or insurance columns directly: use `currentCredentials()` / `withCurrentCredentials()`.

## New business licenses

The Worker cron `10 19 * * *` (`BUSINESS_IMPORT_CRON`, `new_businesses.js`) reads the city's active business license table (`wnbq-64tb`) into `business_licenses` and logs `run_type = 'business_licenses'`; `/api/stats` reports it as `last_business_import_at`, which `scripts/check_freshness.py` watches. "New" means an account number not seen before, near or above the highest location number (last 7 digits), never the license start date, which is often backdated. The first import is a baseline (`first_seen_on` NULL). Sole proprietorships and general partnerships are never stored; phone and street address go in the Monday email but not on `/new-businesses`. Do not switch to the city's ArcGIS copy of this register: in December 2026 it was about two months behind. The same run sends the Monday email to `watchlists` rows with `entity_type = 'new_businesses'`; the daily permit digest skips them.
