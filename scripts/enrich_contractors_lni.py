#!/usr/bin/env python3
"""Backfill contractor contact, specialty, tenure, and bond data from WA L&I.

Queries D1 for contractors with a license_number, looks up active/historical
rows in WA L&I General (m8qx-ubtq) and Bond (bzff-4fmt) Socrata datasets,
and POSTs merged records to /ingest/contractor/batch.

Required environment (unless --dry-run is tested with mocked inputs):
  CLOUDFLARE_ACCOUNT_ID  Cloudflare account ID
  CLOUDFLARE_API_TOKEN   Token with D1 read scope for the buildingseattle DB
  INGEST_API_TOKEN       Token expected by the Worker /ingest endpoints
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
from sdci_enrich import (  # noqa: E402
    compute_years_active,
    format_lni_address,
    format_lni_specialties,
    format_us_phone,
)

DEFAULT_DB_ID = "e065e988-045f-42b5-b47a-4027c2e5c417"
DEFAULT_WORKER_URL = "https://buildingseattle.com"
CONTRACTOR_BATCH_ENDPOINT = "/ingest/contractor/batch"
LNI_GENERAL_URL = "https://data.wa.gov/resource/m8qx-ubtq.json"
LNI_BOND_URL = "https://data.wa.gov/resource/bzff-4fmt.json"
LOOKUP_CHUNK_SIZE = 50


def format_bond_amount(raw):
    """Format a WA L&I bond amount string (e.g. '30000.0000') as '$30,000'."""
    if raw is None or raw == "":
        return None
    try:
        amount = int(round(float(raw)))
    except (TypeError, ValueError):
        return None
    if amount <= 0:
        return None
    return f"${amount:,}"


def _pick_best_bond_row(rows):
    """Prefer active or uncanceled bond rows with the highest dollar amount."""
    def score(row):
        exp = str(row.get("bondexpirationdate") or "").lower()
        uncanceled = 1 if "until canceled" in exp else 0
        status_active = 1 if str(row.get("licensestatus") or "").upper() == "A" else 0
        try:
            amt = float(row.get("bondamt") or 0)
        except (TypeError, ValueError):
            amt = 0.0
        return (uncanceled, status_active, amt)

    return max(rows, key=score)


def build_contractor_payload(contractor, general_row=None, bond_row=None):
    """Map a D1 contractor row plus WA L&I General/Bond rows into /ingest/contractor/batch format."""
    general = general_row or {}
    bond = bond_row or {}
    specialty, specialties = format_lni_specialties(general)
    return {
        "name": contractor["name"],
        "slug": contractor["slug"],
        "license_number": contractor["license_number"],
        "license_status": general.get("contractorlicensestatus") or None,
        "ubi": general.get("ubi") or bond.get("ubi") or None,
        "phone": format_us_phone(general.get("phonenumber")),
        "address": format_lni_address(general),
        "specialty": specialty,
        "specialties": specialties,
        "years_active": compute_years_active(general.get("licenseeffectivedate")),
        "bonding_capacity": format_bond_amount(bond.get("bondamt")),
    }


async def d1_query(client, account_id, db_id, token, sql):
    url = f"https://api.cloudflare.com/client/v4/accounts/{account_id}/d1/database/{db_id}/query"
    response = await client.post(
        url,
        headers={"Authorization": f"Bearer {token}"},
        json={"sql": sql},
    )
    response.raise_for_status()
    return response.json()["result"][0]["results"]


async def fetch_lni_by_licenses(client, url, licenses):
    """Fetch WA L&I Socrata records for up to LOOKUP_CHUNK_SIZE license numbers."""
    if not licenses:
        return {}
    quoted = ",".join("'" + lic.replace("'", "''") + "'" for lic in licenses)
    params = {
        "$where": f"contractorlicensenumber in ({quoted})",
        "$limit": str(max(200, len(licenses) * 4)),
    }
    response = await client.get(url, params=params, timeout=45.0)
    response.raise_for_status()
    grouped = {}
    for row in response.json() or []:
        lic = str(row.get("contractorlicensenumber") or "").strip().upper()
        if lic:
            grouped.setdefault(lic, []).append(row)
    return grouped


async def fetch_all_lni_maps(client, licenses):
    """Fetch General and Bond lookup maps keyed by uppercase license number."""
    general_map = {}
    bond_map = {}
    unique = sorted({str(lic).strip().upper() for lic in licenses if str(lic or "").strip()})
    for idx in range(0, len(unique), LOOKUP_CHUNK_SIZE):
        chunk = unique[idx : idx + LOOKUP_CHUNK_SIZE]
        general_grouped, bond_grouped = await asyncio.gather(
            fetch_lni_by_licenses(client, LNI_GENERAL_URL, chunk),
            fetch_lni_by_licenses(client, LNI_BOND_URL, chunk),
        )
        for lic, rows in general_grouped.items():
            general_map[lic] = rows[0]
        for lic, rows in bond_grouped.items():
            bond_map[lic] = _pick_best_bond_row(rows)
    return general_map, bond_map


def require_env(name):
    value = (os.environ.get(name) or "").strip()
    if not value:
        sys.stderr.write(f"error: required environment variable {name} is missing or empty.\n")
        sys.exit(2)
    return value


def build_parser():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--limit", type=int, default=0, help="Max contractors to query (0 = all licensed).")
    p.add_argument("--batch-size", type=int, default=50, help="Contractors per /ingest POST batch.")
    p.add_argument("--retries", type=int, default=4, help="Retries per /ingest POST.")
    p.add_argument("--dry-run", action="store_true", help="Resolve WA L&I records without posting to Worker.")
    p.add_argument("--only-missing-phone", action="store_true", help="Only query contractors with NULL/empty phone.")
    p.add_argument("--worker-url", default=os.environ.get("WORKER_URL", DEFAULT_WORKER_URL))
    p.add_argument("--db-id", default=os.environ.get("BUILDINGSEATTLE_D1_ID", DEFAULT_DB_ID))
    return p


async def main():
    args = build_parser().parse_args()
    account_id = require_env("CLOUDFLARE_ACCOUNT_ID")
    token = require_env("CLOUDFLARE_API_TOKEN")
    if not args.dry_run:
        require_env("INGEST_API_TOKEN")

    where_extra = "AND (phone IS NULL OR phone = '') " if args.only_missing_phone else ""
    limit_sql = f"LIMIT {int(args.limit)}" if args.limit and args.limit > 0 else ""
    sql = (
        "SELECT id, name, slug, license_number FROM contractors "
        f"WHERE license_number IS NOT NULL AND license_number != '' {where_extra}"
        f"ORDER BY id ASC {limit_sql}"
    )

    async with httpx.AsyncClient(timeout=60.0, headers={"User-Agent": "buildingseattle-lni-backfill/1.0"}) as client:
        contractors = await d1_query(client, account_id, args.db_id, token, sql)
        print(f"loaded {len(contractors)} licensed contractors from D1", flush=True)
        if not contractors:
            return

        general_map, bond_map = await fetch_all_lni_maps(
            client, [c["license_number"] for c in contractors]
        )

        payloads = []
        matched = 0
        with_phone = 0
        with_address = 0
        with_bond = 0
        for contractor in contractors:
            lic = str(contractor["license_number"]).strip().upper()
            general_row = general_map.get(lic)
            bond_row = bond_map.get(lic)
            if not general_row and not bond_row:
                continue
            matched += 1
            item = build_contractor_payload(contractor, general_row, bond_row)
            if item["phone"]:
                with_phone += 1
            if item["address"]:
                with_address += 1
            if item["bonding_capacity"]:
                with_bond += 1
            payloads.append(item)

        print(
            f"matched {matched}/{len(contractors)} in WA L&I "
            f"(phone={with_phone}, address={with_address}, bond={with_bond})",
            flush=True,
        )
        if args.dry_run or not payloads:
            return

        headers = ingest_headers()
        processed = 0
        for idx in range(0, len(payloads), args.batch_size):
            batch = payloads[idx : idx + args.batch_size]
            response = await post_batch_with_retries(
                client, args.worker_url, CONTRACTOR_BATCH_ENDPOINT, batch, headers, args.retries
            )
            if response.status_code != 200:
                raise RuntimeError(
                    f"Batch {idx // args.batch_size + 1} failed - HTTP {response.status_code}: {response.text[:200]}"
                )
            processed += response.json().get("processed", len(batch))
        print(f"DONE: updated {processed}/{len(payloads)} contractors", flush=True)


if __name__ == "__main__":
    asyncio.run(main())
