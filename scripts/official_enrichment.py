"""Enrich Seattle building permits via official, keyless Seattle & WA public APIs.

Replaces scraping services.seattle.gov (which blocks automated requests with a
bot gate) using four verified public data sources:
  1. Seattle Open Data base permits (k44w-2dcq): status, expiration, detail URL,
     permitclass, coordinates, and base contractor company name.
  2. Seattle Open Data Plan Review (tqk8-y2z5): review_level (reviewcomplexity).
  3. Seattle ArcGIS Development_Sites & PARCEL_GEO: spatial point-in-polygon
     lookup from permit coordinates for parcel_number (Development_Sites PRCLID
     primary, PARCEL_GEO PIN fallback), primary_property_use fallback, and
     housing_units_existing (PARCEL_GEO NR_UNITS > 0).
  4. WA L&I Socrata datasets (m8qx-ubtq, ciwg-agsx, bzff-4fmt): unambiguous
     normalized business-name resolution when k44w-2dcq provides
     contractorcompanyname.
"""

import asyncio
import math
import os
import re
import sys
from pathlib import Path

import httpx

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from sdci_detail_probe import detail_url  # noqa: E402
from sdci_enrich import (  # noqa: E402
    compute_years_active,
    format_lni_address,
    format_lni_specialties,
    format_us_phone,
)

SDCI_PERMIT_URL = "https://data.seattle.gov/resource/k44w-2dcq.json"
SDCI_PLAN_REVIEW_URL = "https://data.seattle.gov/resource/tqk8-y2z5.json"
DEV_SITES_QUERY_URL = (
    "https://services.arcgis.com/ZOyb2t4B0UYuYNYH/ArcGIS/rest/services/"
    "Development_Sites/FeatureServer/0/query"
)
PARCEL_GEO_QUERY_URL = (
    "https://services.arcgis.com/ZOyb2t4B0UYuYNYH/ArcGIS/rest/services/"
    "PARCEL_GEO/FeatureServer/0/query"
)
LNI_GENERAL_URL = "https://data.wa.gov/resource/m8qx-ubtq.json"
LNI_INSURANCE_URL = "https://data.wa.gov/resource/ciwg-agsx.json"
LNI_BOND_URL = "https://data.wa.gov/resource/bzff-4fmt.json"

SOCRATA_BATCH_SIZE = 50
RETRY_STATUS_CODES = {408, 425, 429, 500, 502, 503, 504}
USER_AGENT = "buildingseattle-enrich/1.0 (+https://buildingseattle.com)"

_DEV_SITE_STATUS_RANK = {"ACTIVE": 3, "UPDATE": 2, "PRESUMED": 1}
_REVIEW_COMPLEXITY_RANK = {"FULL C": 3, "FULL +": 2, "FULL": 1}


def soql_quote(value):
    """Return a single-quoted SoQL string literal with internal quotes escaped."""
    return "'" + str(value).replace("'", "''") + "'"


def clean_text(value):
    """Strip text and coerce empty / sentinel strings to None."""
    if value is None:
        return None
    text = str(value).strip()
    if not text or text.lower() in {"n/a", "none", "null"}:
        return None
    return text


def date_prefix(value):
    """Extract a leading YYYY-MM-DD date string when present, else None."""
    text = clean_text(value)
    if not text:
        return None
    match = re.match(r"^(\d{4}-\d{2}-\d{2})", text)
    return match.group(1) if match else None


def normalize_parcel_id(value):
    """Validate and uppercase a Development_Sites PRCLID or King County PIN."""
    if not isinstance(value, str):
        return None
    text = value.strip().upper()
    return text if re.fullmatch(r"[A-Z0-9]{1,20}", text) else None


def normalize_address(value):
    """Collapse whitespace and uppercase an address string for tiebreak checks."""
    return re.sub(r"\s+", " ", str(value or "")).strip().upper()


def normalize_company_name(value):
    """Normalize a contractor business name for exact WA L&I lookups."""
    stripped = re.sub(r"[,.]", "", str(value or ""))
    return re.sub(r"\s+", " ", stripped).strip().upper()


def parse_coord(value, *, is_lat):
    """Parse a finite, non-zero coordinate within WGS84 bounds, else None."""
    if value is None or isinstance(value, bool) or value == "":
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(num) or num == 0.0:
        return None
    limit = 90.0 if is_lat else 180.0
    if abs(num) > limit:
        return None
    return num


def positive_int_or_none(value):
    """Return a strictly positive integer from numeric inputs, else None."""
    if value is None or isinstance(value, bool) or value == "":
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(num):
        return None
    whole = int(num)
    return whole if whole > 0 else None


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


def pick_best_bond_row(rows):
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


def pick_best_dev_site(features, address_hint=None):
    """Pick the best Development_Sites PRCLID from intersecting ArcGIS features."""
    hint = normalize_address(address_hint)
    candidates = []
    for feature in features or []:
        if not isinstance(feature, dict):
            continue
        attrs = feature.get("attributes")
        if not isinstance(attrs, dict):
            continue
        prclid = normalize_parcel_id(attrs.get("PRCLID"))
        if not prclid:
            continue
        is_dv = 1 if prclid.startswith("DV") else 0
        addr_match = 1 if hint and normalize_address(attrs.get("ADDRESS")) == hint else 0
        status_rank = _DEV_SITE_STATUS_RANK.get(str(attrs.get("PRCLSTAT") or "").upper(), 0)
        candidates.append((is_dv, addr_match, status_rank, prclid))
    if not candidates:
        return None
    best = min(candidates, key=lambda item: (-item[0], -item[1], -item[2], item[3]))
    return best[3]


def pick_best_parcel(features, address_hint=None):
    """Pick the best PARCEL_GEO attributes dictionary from intersecting features."""
    hint = normalize_address(address_hint)
    candidates = []
    for feature in features or []:
        if not isinstance(feature, dict):
            continue
        attrs = feature.get("attributes")
        if not isinstance(attrs, dict):
            continue
        addr_match = 1 if hint and normalize_address(attrs.get("ADDRESS")) == hint else 0
        has_pin = 1 if normalize_parcel_id(attrs.get("PIN")) else 0
        has_pres_use = 1 if clean_text(attrs.get("PRES_USE")) else 0
        nr_units = positive_int_or_none(attrs.get("NR_UNITS")) or 0
        pin_key = normalize_parcel_id(attrs.get("PIN")) or ""
        candidates.append((addr_match, has_pin, has_pres_use, nr_units, pin_key, attrs))
    if not candidates:
        return {}
    best = min(candidates, key=lambda item: (-item[0], -item[1], -item[2], -item[3], item[4]))
    return best[5]


def pick_review_level(rows):
    """Pick review_level from tqk8-y2z5 rows, preferring reviewcomplexity."""
    complexities = []
    descs = []
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        comp = clean_text(row.get("reviewcomplexity"))
        if comp:
            complexities.append(comp)
        desc = clean_text(row.get("reviewcomplexitydesc"))
        if desc:
            descs.append(desc)
    if complexities:
        unique = sorted(set(complexities))
        return min(
            unique,
            key=lambda val: (-_REVIEW_COMPLEXITY_RANK.get(val.upper(), 0), val),
        )
    if descs:
        return sorted(set(descs))[0]
    return None


def pick_unambiguous_lni_match(rows):
    """Return a single unambiguous WA L&I General row, or None when ambiguous."""
    by_license = {}
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        lic = str(row.get("contractorlicensenumber") or "").strip().upper()
        if not lic:
            continue
        existing = by_license.get(lic)
        is_active = str(row.get("contractorlicensestatus") or "").strip().upper() == "ACTIVE"
        if existing is None or (
            is_active and str(existing.get("contractorlicensestatus") or "").strip().upper() != "ACTIVE"
        ):
            by_license[lic] = row
    if not by_license:
        return None
    if len(by_license) == 1:
        return next(iter(by_license.values()))
    active = [
        row
        for row in by_license.values()
        if str(row.get("contractorlicensestatus") or "").strip().upper() == "ACTIVE"
    ]
    return active[0] if len(active) == 1 else None


def pick_best_insurance_row(rows):
    """Pick the most current active WA L&I insurance record."""
    if not rows:
        return None

    def score(row):
        active = 1 if str(row.get("licensestatusdesc") or "").strip().upper() == "ACTIVE" else 0
        exp = date_prefix(row.get("expirationdate")) or ""
        try:
            amt = float(row.get("insuranceamt") or 0)
        except (TypeError, ValueError):
            amt = 0.0
        return (active, exp, amt)

    return max(rows, key=score)


def _socrata_headers(app_token):
    token = clean_text(app_token)
    return {"X-App-Token": token} if token else None


async def request_json(
    client,
    url,
    *,
    params=None,
    headers=None,
    retries=4,
    timeout=45.0,
    sleep=asyncio.sleep,
):
    """GET JSON with retry/backoff on transient failures and ArcGIS error checks."""
    for attempt in range(retries + 1):
        try:
            kwargs = {"params": params, "timeout": timeout}
            if headers:
                kwargs["headers"] = headers
            response = await client.get(url, **kwargs)
            response.raise_for_status()
            data = response.json()
        except (httpx.TimeoutException, httpx.NetworkError, httpx.HTTPStatusError) as exc:
            retryable = not isinstance(exc, httpx.HTTPStatusError) or (
                exc.response.status_code in RETRY_STATUS_CODES
            )
            if not retryable or attempt == retries:
                raise
            delay = min(2**attempt, 12)
            if isinstance(exc, httpx.HTTPStatusError):
                try:
                    delay = max(
                        delay,
                        min(float(exc.response.headers.get("Retry-After", 0)), 60),
                    )
                except ValueError:
                    pass
            await sleep(delay)
            continue

        if isinstance(data, dict) and data.get("error"):
            raise RuntimeError(f"API error from {url}: {data['error']}")
        return data


async def fetch_base_permits(client, permit_numbers, *, app_token=None, retries=4):
    """Fetch base permit metadata from Seattle Open Data k44w-2dcq in batches."""
    rows_by_permit = {}
    errors_by_permit = {}
    unique = list(dict.fromkeys(p for p in permit_numbers if p))
    headers = _socrata_headers(app_token)
    select_cols = ",".join(
        [
            "permitnum",
            "permitclass",
            "statuscurrent",
            "expiresdate",
            "link",
            "latitude",
            "longitude",
            "originaladdress1",
            "contractorcompanyname",
        ]
    )
    for idx in range(0, len(unique), SOCRATA_BATCH_SIZE):
        batch = unique[idx : idx + SOCRATA_BATCH_SIZE]
        quoted = ",".join(soql_quote(p) for p in batch)
        params = {
            "$select": select_cols,
            "$where": f"permitnum in ({quoted})",
            "$limit": str(max(100, len(batch) * 2)),
        }
        try:
            rows = await request_json(
                client,
                SDCI_PERMIT_URL,
                params=params,
                headers=headers,
                retries=retries,
            )
            if not isinstance(rows, list):
                raise RuntimeError("k44w-2dcq returned a non-list JSON payload")
            for row in rows:
                pnum = row.get("permitnum")
                if pnum:
                    rows_by_permit[pnum] = row
        except Exception as exc:
            msg = f"k44w-2dcq lookup failed: {exc}"
            for pnum in batch:
                errors_by_permit[pnum] = msg
    return rows_by_permit, errors_by_permit


async def fetch_plan_review_levels(client, permit_numbers, *, app_token=None, retries=4):
    """Fetch review_level values from Seattle Open Data tqk8-y2z5 in batches."""
    levels_by_permit = {}
    errors_by_permit = {}
    unique = list(dict.fromkeys(p for p in permit_numbers if p))
    headers = _socrata_headers(app_token)
    for idx in range(0, len(unique), SOCRATA_BATCH_SIZE):
        batch = unique[idx : idx + SOCRATA_BATCH_SIZE]
        quoted = ",".join(soql_quote(p) for p in batch)
        params = {
            "$select": "permitnum,reviewcomplexity,reviewcomplexitydesc",
            "$where": f"permitnum in ({quoted})",
            "$group": "permitnum,reviewcomplexity,reviewcomplexitydesc",
            "$limit": str(max(200, len(batch) * 4)),
        }
        try:
            rows = await request_json(
                client,
                SDCI_PLAN_REVIEW_URL,
                params=params,
                headers=headers,
                retries=retries,
            )
            if not isinstance(rows, list):
                raise RuntimeError("tqk8-y2z5 returned a non-list JSON payload")
            grouped = {}
            for row in rows:
                pnum = row.get("permitnum")
                if pnum:
                    grouped.setdefault(pnum, []).append(row)
            for pnum, p_rows in grouped.items():
                level = pick_review_level(p_rows)
                if level:
                    levels_by_permit[pnum] = level
        except Exception as exc:
            msg = f"tqk8-y2z5 lookup failed: {exc}"
            for pnum in batch:
                errors_by_permit[pnum] = msg
    return levels_by_permit, errors_by_permit


async def fetch_spatial_features_for_point(client, lat, lng, *, retries=4):
    """Query Development_Sites and PARCEL_GEO concurrently for a WGS84 point."""
    base_params = {
        "f": "json",
        "geometry": f"{lng},{lat}",
        "geometryType": "esriGeometryPoint",
        "inSR": "4326",
        "spatialRel": "esriSpatialRelIntersects",
        "returnGeometry": "false",
    }
    dev_params = {**base_params, "outFields": "PRCLID,PRCLSTAT,ADDRESS"}
    parcel_params = {
        **base_params,
        "outFields": "PIN,PRES_USE,NR_UNITS,USE_CATEGORY,ADDRESS",
    }
    dev_data, parcel_data = await asyncio.gather(
        request_json(client, DEV_SITES_QUERY_URL, params=dev_params, retries=retries),
        request_json(client, PARCEL_GEO_QUERY_URL, params=parcel_params, retries=retries),
    )
    dev_features = dev_data.get("features") if isinstance(dev_data, dict) else None
    parcel_features = parcel_data.get("features") if isinstance(parcel_data, dict) else None
    if not isinstance(dev_features, list):
        raise RuntimeError("Development_Sites response omitted features list")
    if not isinstance(parcel_features, list):
        raise RuntimeError("PARCEL_GEO response omitted features list")
    return dev_features, parcel_features


async def _fetch_lni_by_licenses(client, url, select_cols, licenses, *, headers=None, retries=4):
    grouped = {}
    for idx in range(0, len(licenses), SOCRATA_BATCH_SIZE):
        chunk = licenses[idx : idx + SOCRATA_BATCH_SIZE]
        quoted = ",".join(soql_quote(lic) for lic in chunk)
        params = {
            "$select": select_cols,
            "$where": f"contractorlicensenumber in ({quoted})",
            "$limit": str(max(200, len(chunk) * 4)),
        }
        try:
            rows = await request_json(
                client,
                url,
                params=params,
                headers=headers,
                retries=retries,
            )
        except Exception as exc:
            print(f"warning: WA L&I secondary lookup failed ({url}): {exc}", file=sys.stderr, flush=True)
            continue
        for row in rows or []:
            lic = str(row.get("contractorlicensenumber") or "").strip().upper()
            if lic:
                grouped.setdefault(lic, []).append(row)
    return grouped


async def resolve_contractors_by_name(client, company_names, *, app_token=None, retries=4):
    """Resolve contractorcompanyname strings via exact normalized WA L&I lookups."""
    candidates = []
    seen_candidates = set()
    for name in company_names:
        raw_upper = str(name or "").strip().upper()
        norm = normalize_company_name(name)
        for variant in (raw_upper, norm):
            if variant and variant not in seen_candidates:
                seen_candidates.add(variant)
                candidates.append(variant)
    if not candidates:
        return {}

    headers = _socrata_headers(app_token)
    general_cols = ",".join(
        [
            "businessname",
            "contractorlicensenumber",
            "contractorlicensestatus",
            "ubi",
            "phonenumber",
            "address1",
            "address2",
            "city",
            "state",
            "zip",
            "specialtycode1desc",
            "specialtycode2desc",
            "licenseeffectivedate",
        ]
    )
    rows_by_norm = {}
    for idx in range(0, len(candidates), SOCRATA_BATCH_SIZE):
        chunk = candidates[idx : idx + SOCRATA_BATCH_SIZE]
        quoted = ",".join(soql_quote(c) for c in chunk)
        params = {
            "$select": general_cols,
            "$where": f"upper(businessname) in ({quoted})",
            "$limit": str(max(200, len(chunk) * 4)),
        }
        try:
            rows = await request_json(
                client,
                LNI_GENERAL_URL,
                params=params,
                headers=headers,
                retries=retries,
            )
        except Exception as exc:
            print(f"warning: WA L&I general lookup failed: {exc}", file=sys.stderr, flush=True)
            continue
        for row in rows or []:
            norm_key = normalize_company_name(row.get("businessname"))
            if norm_key:
                rows_by_norm.setdefault(norm_key, []).append(row)

    matched_by_norm = {}
    licenses = []
    seen_licenses = set()
    for norm_key, rows in rows_by_norm.items():
        match = pick_unambiguous_lni_match(rows)
        if not match:
            continue
        matched_by_norm[norm_key] = match
        lic = str(match.get("contractorlicensenumber") or "").strip().upper()
        if lic and lic not in seen_licenses:
            seen_licenses.add(lic)
            licenses.append(lic)

    if not licenses:
        return {}

    ins_cols = "businessname,contractorlicensenumber,licensestatusdesc,ubi,insuranceamt,expirationdate"
    bond_cols = "contractorlicensenumber,bondamt,bondexpirationdate,licensestatus,ubi"
    insurance_grouped, bond_grouped = await asyncio.gather(
        _fetch_lni_by_licenses(client, LNI_INSURANCE_URL, ins_cols, licenses, headers=headers, retries=retries),
        _fetch_lni_by_licenses(client, LNI_BOND_URL, bond_cols, licenses, headers=headers, retries=retries),
    )

    resolved = {}
    for norm_key, general in matched_by_norm.items():
        lic = str(general.get("contractorlicensenumber") or "").strip().upper()
        ins = pick_best_insurance_row(insurance_grouped.get(lic, [])) or {}
        bond_rows = bond_grouped.get(lic, [])
        bond = pick_best_bond_row(bond_rows) if bond_rows else {}
        specialty, specialties = format_lni_specialties(general)
        resolved[norm_key] = {
            "contractor_license": lic,
            "contractor_name": clean_text(ins.get("businessname")) or clean_text(general.get("businessname")),
            "contractor_license_status": (
                clean_text(ins.get("licensestatusdesc"))
                or clean_text(general.get("contractorlicensestatus"))
            ),
            "contractor_ubi": (
                clean_text(general.get("ubi"))
                or clean_text(ins.get("ubi"))
                or clean_text(bond.get("ubi"))
            ),
            "contractor_insurance_amount": ins.get("insuranceamt"),
            "contractor_insurance_expires_date": date_prefix(ins.get("expirationdate")),
            "contractor_phone": format_us_phone(general.get("phonenumber")),
            "contractor_address": format_lni_address(general),
            "contractor_specialty": specialty,
            "contractor_specialties": specialties,
            "contractor_years_active": compute_years_active(general.get("licenseeffectivedate")),
            "contractor_bonding_capacity": format_bond_amount(bond.get("bondamt")),
        }
    return resolved


def build_official_enrichment_record(
    permit_number,
    *,
    base_row=None,
    review_level=None,
    dev_site_id=None,
    parcel_attrs=None,
    contractor=None,
):
    """Build a flat /ingest/permit/enrichment/batch item from official API outputs."""
    base = base_row or {}
    parcel = parcel_attrs or {}
    contr = contractor or {}
    link_obj = base.get("link")
    permit_detail_url = (
        clean_text(link_obj.get("url")) if isinstance(link_obj, dict) else None
    ) or detail_url(permit_number)

    return {
        "permit_number": permit_number,
        "permit_detail_url": permit_detail_url,
        "record_status_detail": clean_text(base.get("statuscurrent")),
        "expires_date": date_prefix(base.get("expiresdate")),
        "detailed_description": None,
        "review_level": review_level,
        "primary_property_use": clean_text(base.get("permitclass")) or clean_text(parcel.get("PRES_USE")),
        "work_performed_by": None,
        "parcel_number": dev_site_id or normalize_parcel_id(parcel.get("PIN")),
        "housing_units_existing": positive_int_or_none(parcel.get("NR_UNITS")),
        "sleeping_rooms": None,
        "has_required_inspections": None,
        "has_completed_inspections": None,
        "contractor_source": "wa_lni_license" if contractor else "official_api",
        "contractor_license": contr.get("contractor_license"),
        "contractor_name": contr.get("contractor_name"),
        "contractor_license_status": contr.get("contractor_license_status"),
        "contractor_ubi": contr.get("contractor_ubi"),
        "contractor_insurance_amount": contr.get("contractor_insurance_amount"),
        "contractor_insurance_expires_date": contr.get("contractor_insurance_expires_date"),
        "contractor_phone": contr.get("contractor_phone"),
        "contractor_address": contr.get("contractor_address"),
        "contractor_specialty": contr.get("contractor_specialty"),
        "contractor_specialties": contr.get("contractor_specialties"),
        "contractor_years_active": contr.get("contractor_years_active"),
        "contractor_bonding_capacity": contr.get("contractor_bonding_capacity"),
    }


async def enrich_permits_official(
    permit_numbers,
    *,
    concurrency=3,
    d1_rows_by_permit=None,
    client=None,
    app_token=None,
    retries=4,
):
    """Enrich a list of permit numbers via official Seattle/WA public APIs."""
    if not permit_numbers:
        return []
    if client is None:
        async with httpx.AsyncClient(timeout=60.0, headers={"User-Agent": USER_AGENT}) as owned_client:
            return await enrich_permits_official(
                permit_numbers,
                concurrency=concurrency,
                d1_rows_by_permit=d1_rows_by_permit,
                client=owned_client,
                app_token=app_token,
                retries=retries,
            )

    resolved_token = (
        app_token
        if app_token is not None
        else ((os.environ.get("SOCRATA_APP_TOKEN") or "").strip() or None)
    )

    (base_by_permit, base_errors), (review_by_permit, review_errors) = await asyncio.gather(
        fetch_base_permits(client, permit_numbers, app_token=resolved_token, retries=retries),
        fetch_plan_review_levels(client, permit_numbers, app_token=resolved_token, retries=retries),
    )

    d1_map = d1_rows_by_permit or {}
    permit_ctx = {}
    unique_coords = []
    seen_coords = set()

    for pnum in permit_numbers:
        if pnum in base_errors:
            permit_ctx[pnum] = {"error": base_errors[pnum]}
            continue
        if pnum in review_errors:
            permit_ctx[pnum] = {"error": review_errors[pnum]}
            continue
        base_row = base_by_permit.get(pnum) or {}
        d1_row = d1_map.get(pnum) or {}
        lat = parse_coord(base_row.get("latitude"), is_lat=True)
        if lat is None:
            lat = parse_coord(d1_row.get("lat"), is_lat=True)
        lng = parse_coord(base_row.get("longitude"), is_lat=False)
        if lng is None:
            lng = parse_coord(d1_row.get("lng"), is_lat=False)
        coord_key = (round(lat, 6), round(lng, 6)) if (lat is not None and lng is not None) else None
        if coord_key is not None and coord_key not in seen_coords:
            seen_coords.add(coord_key)
            unique_coords.append(coord_key)
        address_hint = clean_text(base_row.get("originaladdress1")) or clean_text(d1_row.get("address"))
        permit_ctx[pnum] = {
            "base_row": base_row,
            "coord_key": coord_key,
            "address_hint": address_hint,
        }

    semaphore = asyncio.Semaphore(max(1, int(concurrency or 1)))
    spatial_by_coord = {}
    spatial_errors = {}

    async def query_point(coord_key):
        async with semaphore:
            try:
                spatial_by_coord[coord_key] = await fetch_spatial_features_for_point(
                    client,
                    coord_key[0],
                    coord_key[1],
                    retries=retries,
                )
            except Exception as exc:
                spatial_errors[coord_key] = f"GIS spatial lookup failed: {exc}"

    if unique_coords:
        await asyncio.gather(*(query_point(key) for key in unique_coords))

    company_names = []
    for pnum in permit_numbers:
        ctx = permit_ctx[pnum]
        if "error" in ctx:
            continue
        coord_key = ctx["coord_key"]
        if coord_key is not None and coord_key in spatial_errors:
            continue
        name = clean_text(ctx["base_row"].get("contractorcompanyname"))
        if name:
            company_names.append(name)

    contractors_by_norm = (
        await resolve_contractors_by_name(
            client,
            company_names,
            app_token=resolved_token,
            retries=retries,
        )
        if company_names
        else {}
    )

    results = []
    for pnum in permit_numbers:
        ctx = permit_ctx[pnum]
        if "error" in ctx:
            results.append({"permit_number": pnum, "error": ctx["error"]})
            continue
        coord_key = ctx["coord_key"]
        if coord_key is not None and coord_key in spatial_errors:
            results.append({"permit_number": pnum, "error": spatial_errors[coord_key]})
            continue

        dev_site_id = None
        parcel_attrs = {}
        if coord_key is not None and coord_key in spatial_by_coord:
            dev_features, parcel_features = spatial_by_coord[coord_key]
            dev_site_id = pick_best_dev_site(dev_features, ctx["address_hint"])
            parcel_attrs = pick_best_parcel(parcel_features, ctx["address_hint"])

        company_name = clean_text(ctx["base_row"].get("contractorcompanyname"))
        contractor = (
            contractors_by_norm.get(normalize_company_name(company_name))
            if company_name
            else None
        )
        results.append(
            build_official_enrichment_record(
                pnum,
                base_row=ctx["base_row"],
                review_level=review_by_permit.get(pnum),
                dev_site_id=dev_site_id,
                parcel_attrs=parcel_attrs,
                contractor=contractor,
            )
        )
    return results
