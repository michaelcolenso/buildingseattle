"""public_enrichment.py: parcel and review level from the city's open data."""

import asyncio
import sys
from pathlib import Path
from urllib.parse import unquote

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import public_enrichment as pe  # noqa: E402


def feature(site, status="ACTIVE"):
    return {"attributes": {"PRCLID": site, "PRCLSTAT": status}}


def test_one_site_under_the_point_wins():
    assert pe.pick_dev_site({"features": [feature("DV1140354")]}) == "DV1140354"


def test_overlapping_sites_resolve_to_the_single_active_one_or_nothing():
    assert pe.pick_dev_site({"features": [feature("DV1111", "EXPIRE"), feature("DV2222")]}) == "DV2222"
    assert pe.pick_dev_site({"features": [feature("DV1111"), feature("DV2222")]}) is None
    assert pe.pick_dev_site({"features": []}) is None


def test_malformed_site_ids_are_ignored():
    assert pe.pick_dev_site({"features": [feature("not a site"), feature("")]}) is None


def test_arcgis_error_payload_raises():
    try:
        pe.pick_dev_site({"error": {"code": 400}})
    except ValueError:
        return
    raise AssertionError("expected ValueError")


def test_points_outside_seattle_are_skipped():
    assert pe.valid_point(47.65, -122.41) == (47.65, -122.41)
    assert pe.valid_point(0, 0) is None
    assert pe.valid_point(None, -122.3) is None


def test_review_level_is_the_most_common_code():
    rows = [
        {"permitnum": "A-CN", "reviewcomplexity": "Full +", "n": "15"},
        {"permitnum": "A-CN", "reviewcomplexity": "Field", "n": "1"},
        {"permitnum": "B-CN", "reviewcomplexity": "Full C", "n": "6"},
        {"permitnum": "C-CN", "reviewcomplexity": "", "n": "3"},
    ]
    assert pe.pick_review_levels(rows) == {"A-CN": "Full +", "B-CN": "Full C"}


def test_plan_review_query_drops_unsafe_permit_numbers():
    where = pe.plan_review_params(["7174405-CN", "x') OR 1=1 --"])["$where"]
    assert where == "permitnum in('7174405-CN')"


def test_public_enrichments_send_only_what_was_found():
    def handler(request):
        url = unquote(str(request.url))
        if "Development_Sites" in url:
            site = "DV1140354" if "-122.4097829,47.65167715" in url else None
            return httpx.Response(200, json={"features": [feature(site)] if site else []})
        return httpx.Response(200, json=[{"permitnum": "B-CN", "reviewcomplexity": "Field", "n": "4"}])

    permits = [
        {"permit_number": "A-CN", "lat": 47.65167715, "lng": -122.4097829},
        {"permit_number": "B-CN", "lat": None, "lng": None},
        {"permit_number": "C-CN", "lat": 47.6, "lng": -122.3},
    ]

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await pe.public_enrichments(client, permits)

    items, errors = asyncio.run(run())
    assert errors == []
    assert items == [
        {"permit_number": "A-CN", "enrichment_source": "public_data", "parcel_number": "DV1140354"},
        {"permit_number": "B-CN", "enrichment_source": "public_data", "review_level": "Field"},
    ]


def test_a_failing_source_is_reported_not_raised():
    def handler(request):
        return httpx.Response(503, text="down")

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await pe.public_enrichments(client, [{"permit_number": "A-CN", "lat": 47.6, "lng": -122.3}])

    items, errors = asyncio.run(run())
    assert items == []
    assert errors and "503" in errors[0]
