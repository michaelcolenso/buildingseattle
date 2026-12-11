#!/usr/bin/env python3
"""Daily enrichment: top up un-enriched permits and refresh stale ones.

Reads two queues from D1 via the Cloudflare API (see
scripts/enrichment_queue.py): permits never enriched (NULL parcel_number,
with misses retried weekly rather than daily), and a bounded rotation of
enriched permits whose status changed since their last enrichment or that
are still open and were enriched more than --stale-days ago. Enriches them
in chunks using official Seattle GIS / Open Data / WA L&I APIs by default
(--source api; --source portal uses the legacy sdci_detail_probe scraper)
and POSTs results to the Worker's /ingest/permit/enrichment/batch endpoint,
which writes back to D1 and stamps last_enriched_at.

Intended to run from .github/workflows/enrich-daily.yml an hour after
the Worker's scheduled SDCI ingest, so new permits are enriched the
same day they land.

Required environment:
  CLOUDFLARE_ACCOUNT_ID  Cloudflare account ID
  CLOUDFLARE_API_TOKEN   Token with D1 read scope for the buildingseattle DB
  INGEST_API_TOKEN       Token expected by the Worker /ingest endpoints (not needed with --dry-run)

Optional environment:
  WORKER_URL             Worker base URL (default https://buildingseattle.com)
  BUILDINGSEATTLE_D1_ID  D1 database ID override
  SOCRATA_APP_TOKEN      Optional Socrata app token for higher Seattle/WA API limits
"""

import argparse
import asyncio
import os
import sys
from pathlib import Path

import httpx

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

from direct_import import ingest_headers, post_batch_with_retries  # noqa: E402
from sdci_detail_probe import enrich_with_license_data, run_probe  # noqa: E402
from sdci_enrich import flatten_enrichment  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parent))
from enrichment_queue import (  # noqa: E402
    DEFAULT_MISS_RETRY_DAYS,
    DEFAULT_STALE_DAYS,
    DEFAULT_STALE_LIMIT,
    index_queue_rows,
    merge_targets,
    new_permits_sql,
    stale_permits_sql,
)
from official_enrichment import enrich_permits_official  # noqa: E402

DEFAULT_DB_ID = "e065e988-045f-42b5-b47a-4027c2e5c417"
# The apex, not workers.dev: zone protections apply and workers.dev can be
# switched off without breaking this job. Override with WORKER_URL.
DEFAULT_WORKER_URL = "https://buildingseattle.com"
USER_AGENT = "buildingseattle-enrich/1.0 (+https://buildingseattle.com)"
ENRICH_ENDPOINT = "/ingest/permit/enrichment/batch"


async def d1_query(account_id, db_id, token, sql):
    url = f"https://api.cloudflare.com/client/v4/accounts/{account_id}/d1/database/{db_id}/query"
    async with httpx.AsyncClient(timeout=120.0) as client:
        response = await client.post(
            url,
            headers={"Authorization": f"Bearer {token}"},
            json={"sql": sql},
        )
        response.raise_for_status()
        return response.json()["result"][0]["results"]


async def post_chunk(client, worker_url, items, batch_size, retries):
    headers = ingest_headers()
    if not headers:
        raise RuntimeError("INGEST_API_TOKEN is not set")
    processed = 0
    for idx in range(0, len(items), batch_size):
        batch = items[idx : idx + batch_size]
        response = await post_batch_with_retries(
            client, worker_url, ENRICH_ENDPOINT, batch, headers, retries
        )
        if response.status_code != 200:
            raise RuntimeError(
                f"Post failed - HTTP {response.status_code}: {response.text[:200]}"
            )
        processed += response.json().get("processed", len(batch))
    return processed


def build_parser():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument(
        "--source",
        choices=("api", "portal"),
        default="api",
        help="Enrichment source: 'api' uses official Seattle GIS / Open Data / WA L&I APIs (default); 'portal' scrapes services.seattle.gov.",
    )
    p.add_argument(
        "--dry-run",
        action="store_true",
        help="Run enrichment without POSTing results to the Worker (skips INGEST_API_TOKEN requirement).",
    )
    p.add_argument(
        "--limit",
        type=int,
        default=300,
        help="Max new (never-enriched) permits to enrich this run. Default 300.",
    )
    p.add_argument(
        "--stale-limit",
        type=int,
        default=DEFAULT_STALE_LIMIT,
        help=f"Max already-enriched permits to re-enrich this run (0 disables). Default {DEFAULT_STALE_LIMIT}.",
    )
    p.add_argument(
        "--stale-days",
        type=int,
        default=DEFAULT_STALE_DAYS,
        help=f"Re-enrich open permits last enriched more than N days ago. Default {DEFAULT_STALE_DAYS}.",
    )
    p.add_argument(
        "--miss-retry-days",
        type=int,
        default=DEFAULT_MISS_RETRY_DAYS,
        help=f"Retry permits whose last lookup found no parcel after N days. Default {DEFAULT_MISS_RETRY_DAYS}.",
    )
    p.add_argument(
        "--chunk-size",
        type=int,
        default=200,
        help="Permits per enrichment chunk. Default 200.",
    )
    p.add_argument(
        "--concurrency",
        type=int,
        default=3,
        help="Concurrent GIS/SDCI/L&I requests per chunk. Default 3.",
    )
    p.add_argument(
        "--post-batch",
        type=int,
        default=50,
        help="Records per /ingest POST batch. Default 50.",
    )
    p.add_argument(
        "--retries",
        type=int,
        default=4,
        help="Retries per /ingest POST. Default 4.",
    )
    p.add_argument(
        "--sleep",
        type=float,
        default=5.0,
        help="Seconds to sleep between chunks. Default 5.",
    )
    p.add_argument(
        "--worker-url",
        default=os.environ.get("WORKER_URL", DEFAULT_WORKER_URL),
        help="Worker base URL.",
    )
    p.add_argument(
        "--db-id",
        default=os.environ.get("BUILDINGSEATTLE_D1_ID", DEFAULT_DB_ID),
        help="D1 database ID.",
    )
    return p


def require_env(name):
    value = (os.environ.get(name) or "").strip()
    if not value:
        sys.stderr.write(
            f"error: required environment variable {name} is missing or empty.\n"
            f"  In GitHub Actions, add it under Settings -> Secrets and variables -> Actions.\n"
        )
        sys.exit(2)
    return value


async def enrich_chunk(chunk, concurrency, source, d1_rows, client):
    """Run one chunk through the selected enrichment backend and return (flat_items, errors)."""
    if source == "portal":
        results = await run_probe(chunk, concurrency)
        results = await enrich_with_license_data(results, concurrency)
        ok = [r for r in results if "error" not in r]
        errors = [r["error"] for r in results if "error" in r]
        return [flatten_enrichment(r) for r in ok], errors

    results = await enrich_permits_official(
        chunk,
        concurrency=concurrency,
        d1_rows_by_permit=d1_rows,
        client=client,
    )
    ok = [r for r in results if "error" not in r]
    errors = [r["error"] for r in results if "error" in r]
    return ok, errors


async def main():
    args = build_parser().parse_args()

    account_id = require_env("CLOUDFLARE_ACCOUNT_ID")
    token = require_env("CLOUDFLARE_API_TOKEN")
    if not args.dry_run:
        require_env("INGEST_API_TOKEN")

    new_rows = await d1_query(
        account_id, args.db_id, token, new_permits_sql(args.limit, args.miss_retry_days)
    )
    stale_rows = []
    if args.stale_limit > 0:
        stale_rows = await d1_query(
            account_id, args.db_id, token, stale_permits_sql(args.stale_limit, args.stale_days)
        )
    permits = merge_targets(new_rows, stale_rows)
    d1_rows = index_queue_rows(new_rows, stale_rows)
    total = len(permits)
    status_changed = sum(1 for r in stale_rows if r.get("status_changed"))
    print(
        f"to enrich: {total} via source={args.source} "
        f"(new={len(new_rows)} limit={args.limit}; "
        f"stale={len(stale_rows)} limit={args.stale_limit}, "
        f"{status_changed} with a status change since last enrichment)",
        flush=True,
    )

    if not total:
        print("DONE: nothing to enrich", flush=True)
        return

    total_posted = 0
    total_parcels = 0
    total_review_levels = 0
    total_licenses = 0
    total_errors = 0
    total_probed = 0
    post_failures = 0
    error_samples = []

    async with httpx.AsyncClient(timeout=120.0, headers={"User-Agent": USER_AGENT}) as client:
        for i in range(0, total, args.chunk_size):
            chunk = permits[i : i + args.chunk_size]
            chunk_num = i // args.chunk_size + 1
            chunk_total = (total + args.chunk_size - 1) // args.chunk_size

            flat, chunk_errors = await enrich_chunk(
                chunk, args.concurrency, args.source, d1_rows, client
            )
            errors = len(chunk_errors)
            total_probed += len(flat)
            for message in chunk_errors:
                if len(error_samples) < 3 and message not in error_samples:
                    error_samples.append(message)
            parcels = sum(1 for f in flat if f.get("parcel_number"))
            review_levels = sum(1 for f in flat if f.get("review_level"))
            licenses = sum(1 for f in flat if f.get("contractor_license"))

            if args.dry_run or not flat:
                posted = 0
            else:
                try:
                    posted = await post_chunk(
                        client, args.worker_url, flat, args.post_batch, args.retries
                    )
                except Exception as exc:
                    print(
                        f"chunk {chunk_num}/{chunk_total} post FAILED: {exc}",
                        flush=True,
                    )
                    total_errors += len(chunk)
                    post_failures += 1
                    continue

            total_posted += posted
            total_parcels += parcels
            total_review_levels += review_levels
            total_licenses += licenses
            total_errors += errors
            print(
                f"chunk {chunk_num}/{chunk_total}: enriched {len(flat)}/{len(chunk)}, "
                f"posted {posted}, parcels {parcels}, review_levels {review_levels}, licenses {licenses}, "
                f"running totals: posted={total_posted} parcels={total_parcels} "
                f"review_levels={total_review_levels} licenses={total_licenses} errors={total_errors}",
                flush=True,
            )

            if i + args.chunk_size < total and args.sleep > 0:
                await asyncio.sleep(args.sleep)

    print(
        f"DONE: posted {total_posted}/{total}, enriched {total_probed}/{total}, "
        f"parcels {total_parcels}, review_levels {total_review_levels}, "
        f"licenses {total_licenses}, errors {total_errors}",
        flush=True,
    )

    # A failed ingest POST means enrichment results were not persisted. Do not
    # let GitHub Actions report a green run in that state: callers and monitors
    # must be able to trust the workflow conclusion.
    if error_samples:
        print("probe errors (up to 3 distinct):", flush=True)
        for message in error_samples:
            print(f"  - {message[:300]}", flush=True)

    # Every lookup failing means the selected enrichment source failed across the
    # whole run (e.g., SDCI portal bot check or upstream API outage). That run
    # enriches nothing, so it must not report green either.
    if total and total_probed == 0:
        if args.source == "api":
            raise RuntimeError(
                f"every official-API enrichment failed ({total_errors}/{total}); nothing was enriched"
            )
        raise RuntimeError(
            f"every SDCI detail probe failed ({total_errors}/{total}); nothing was enriched"
        )

    if post_failures:
        raise RuntimeError(
            f"enrichment ingest failed for {post_failures} chunk(s); "
            f"posted {total_posted}/{total} records"
        )


if __name__ == "__main__":
    asyncio.run(main())
