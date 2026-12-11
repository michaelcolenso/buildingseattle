"""Enrichment from the city's public data, for when the SDCI portal is out of reach.

Since 2026-12-08 the SDCI permit portal (services.seattle.gov) answers
GitHub's runners with a bot check, so sdci_detail_probe gets nothing. Two of
the fields it read are also published openly, keyless and unguarded:

- parcel_number: the SDCI development site ID (DV...), from the city's
  Development_Sites map layer, found by the permit's own coordinates. This
  is the same ID the portal shows as "Development Site Parcel", and the one
  development_sites.site_id joins on.
- review_level: "Field", "Full +", "Full C"..., from the Plan Review open
  dataset (tqk8-y2z5), the same codes the portal's "Review Level" holds.

Everything else (contractor disclosure, inspections, sleeping rooms) stays
portal-only. This module never touches the portal.
"""

import asyncio
import re
from collections import Counter

DEV_SITES_QUERY_URL = (
    "https://services.arcgis.com/ZOyb2t4B0UYuYNYH/ArcGIS/rest/services/"
    "Development_Sites/FeatureServer/0/query"
)
PLAN_REVIEW_URL = "https://data.seattle.gov/resource/tqk8-y2z5.json"
PLAN_REVIEW_CHUNK = 50

_SITE_ID = re.compile(r"[A-Z]{2}[0-9]{4,12}")
_PERMIT_NUMBER = re.compile(r"[A-Za-z0-9-]{1,40}")
# Seattle, with room to spare. A point outside this is a bad geocode.
_LAT_RANGE = (47.40, 47.80)
_LNG_RANGE = (-122.50, -122.20)


def valid_point(lat, lng):
    try:
        lat, lng = float(lat), float(lng)
    except (TypeError, ValueError):
        return None
    if _LAT_RANGE[0] <= lat <= _LAT_RANGE[1] and _LNG_RANGE[0] <= lng <= _LNG_RANGE[1]:
        return lat, lng
    return None


def dev_site_params(lat, lng):
    return {
        "geometry": f"{lng},{lat}",
        "geometryType": "esriGeometryPoint",
        "inSR": "4326",
        "spatialRel": "esriSpatialRelIntersects",
        "outFields": "PRCLID,PRCLSTAT",
        "returnGeometry": "false",
        "f": "json",
    }


def pick_dev_site(payload):
    """The one development site under the point, or None when unclear.

    Several sites under one point happen where lots were redrawn; the
    ACTIVE one wins if there is exactly one, otherwise we leave it blank
    rather than guess.
    """
    if not isinstance(payload, dict) or "error" in payload:
        raise ValueError(f"Development_Sites query failed: {str(payload.get('error'))[:200] if isinstance(payload, dict) else 'bad response'}")
    sites = {}
    for feature in payload.get("features") or []:
        attrs = (feature or {}).get("attributes") or {}
        site_id = str(attrs.get("PRCLID") or "").strip().upper()
        if _SITE_ID.fullmatch(site_id):
            sites[site_id] = str(attrs.get("PRCLSTAT") or "").upper()
    if len(sites) == 1:
        return next(iter(sites))
    active = [site for site, status in sites.items() if status == "ACTIVE"]
    return active[0] if len(active) == 1 else None


def plan_review_params(permit_numbers):
    safe = [p for p in permit_numbers if _PERMIT_NUMBER.fullmatch(p or "")]
    quoted = ",".join(f"'{p}'" for p in safe)
    return {
        "$select": "permitnum,reviewcomplexity,count(*) AS n",
        "$group": "permitnum,reviewcomplexity",
        "$where": f"permitnum in({quoted})",
        "$limit": "5000",
    }


def pick_review_levels(rows):
    """permit_number -> the review level most of its review rows carry."""
    tallies = {}
    for row in rows or []:
        permit = str(row.get("permitnum") or "").strip()
        level = str(row.get("reviewcomplexity") or "").strip()
        if not permit or not level:
            continue
        try:
            n = int(float(row.get("n") or 1))
        except (TypeError, ValueError):
            n = 1
        tallies.setdefault(permit, Counter())[level] += n
    return {permit: counts.most_common(1)[0][0] for permit, counts in tallies.items()}


async def lookup_dev_site(client, lat, lng):
    response = await client.get(DEV_SITES_QUERY_URL, params=dev_site_params(lat, lng))
    response.raise_for_status()
    return pick_dev_site(response.json())


async def lookup_review_levels(client, permit_numbers):
    levels = {}
    numbers = [p for p in permit_numbers if _PERMIT_NUMBER.fullmatch(p or "")]
    for i in range(0, len(numbers), PLAN_REVIEW_CHUNK):
        response = await client.get(PLAN_REVIEW_URL, params=plan_review_params(numbers[i : i + PLAN_REVIEW_CHUNK]))
        response.raise_for_status()
        levels.update(pick_review_levels(response.json()))
    return levels


async def public_enrichments(client, permits, concurrency=4):
    """Enrichment items for permits the portal could not be read for.

    `permits` is a list of {"permit_number", "lat", "lng"} dicts. Returns
    (items, errors): an item only for a permit where a public source found
    something, holding only the fields found, so the Worker keeps whatever
    the portal wrote before. errors holds up to 3 distinct failures.
    """
    errors = []

    def note(exc):
        message = f"{type(exc).__name__}: {exc}"[:300]
        if len(errors) < 3 and message not in errors:
            errors.append(message)

    sem = asyncio.Semaphore(max(1, concurrency))

    async def site_for(permit):
        point = valid_point(permit.get("lat"), permit.get("lng"))
        if not point:
            return None
        async with sem:
            try:
                return await lookup_dev_site(client, *point)
            except Exception as exc:  # one bad lookup must not sink the run
                note(exc)
                return None

    numbers = [p["permit_number"] for p in permits if p.get("permit_number")]
    sites = await asyncio.gather(*(site_for(p) for p in permits))
    try:
        levels = await lookup_review_levels(client, numbers)
    except Exception as exc:
        note(exc)
        levels = {}

    items = []
    for permit, site in zip(permits, sites):
        number = permit.get("permit_number")
        if not number:
            continue
        item = {"permit_number": number, "enrichment_source": "public_data"}
        if site:
            item["parcel_number"] = site
        if levels.get(number):
            item["review_level"] = levels[number]
        if len(item) > 2:
            items.append(item)
    return items, errors
