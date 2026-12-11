"""Unit and mocked end-to-end tests for scripts/official_enrichment.py."""

import importlib.util
from pathlib import Path

import httpx
import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location(
    "official_enrichment",
    REPO_ROOT / "scripts" / "official_enrichment.py",
)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


def test_normalize_company_name_strips_commas_periods_and_collapses_spaces():
    assert mod.normalize_company_name("  Gorman Roofing Services, LLC. ") == "GORMAN ROOFING SERVICES LLC"
    assert mod.normalize_company_name("Washington  Weather Shield, Inc.") == "WASHINGTON WEATHER SHIELD INC"
    assert mod.normalize_company_name(None) == ""


def test_pick_best_dev_site_prefers_dv_address_match_and_status_rank():
    features = [
        {"attributes": {"PRCLID": "RW0229209", "PRCLSTAT": "ACTIVE", "ADDRESS": "8704 28TH AVE NW"}},
        {"attributes": {"PRCLID": "DV0099999", "PRCLSTAT": "PRESUMED", "ADDRESS": "OTHER ST"}},
        {"attributes": {"PRCLID": "DV0033454", "PRCLSTAT": "UPDATE", "ADDRESS": "8704   28TH AVE NW"}},
        {"attributes": {"PRCLID": "INVALID ID!", "PRCLSTAT": "ACTIVE", "ADDRESS": "8704 28TH AVE NW"}},
    ]
    assert mod.pick_best_dev_site(features, "8704 28th Ave NW") == "DV0033454"

    # Without address hint, ACTIVE outranks UPDATE/PRESUMED; deterministic tiebreak on PRCLID.
    tie_features = [
        {"attributes": {"PRCLID": "DV0000020", "PRCLSTAT": "ACTIVE", "ADDRESS": "A"}},
        {"attributes": {"PRCLID": "DV0000010", "PRCLSTAT": "ACTIVE", "ADDRESS": "B"}},
        {"attributes": {"PRCLID": "DV0000005", "PRCLSTAT": "PRESUMED", "ADDRESS": "C"}},
    ]
    assert mod.pick_best_dev_site(tie_features) == "DV0000010"
    assert mod.pick_best_dev_site([{"attributes": {"PRCLID": "BAD ID"}}]) is None


def test_pick_best_parcel_prefers_address_match_pin_and_units():
    features = [
        {"attributes": {"PIN": "1111111111", "PRES_USE": "Vacant", "NR_UNITS": 0, "ADDRESS": "100 OTHER ST"}},
        {"attributes": {"PIN": "3566800455", "PRES_USE": "Single Family(Res Use/Zone)", "NR_UNITS": 1, "ADDRESS": "8704   28TH AVE NW"}},
    ]
    best = mod.pick_best_parcel(features, "8704 28TH AVE NW")
    assert best["PIN"] == "3566800455"
    assert mod.pick_best_parcel([]) == {}


def test_pick_review_level_prefers_reviewcomplexity_over_desc():
    assert mod.pick_review_level([
        {"reviewcomplexity": "Full +", "reviewcomplexitydesc": "Simple/Medium"},
        {"reviewcomplexity": "Full C", "reviewcomplexitydesc": "Complex"},
    ]) == "Full C"
    assert mod.pick_review_level([
        {"reviewcomplexity": None, "reviewcomplexitydesc": "Simple/Medium"},
    ]) == "Simple/Medium"
    assert mod.pick_review_level([]) is None


def test_pick_unambiguous_lni_match():
    single = [{"contractorlicensenumber": "LIC1", "contractorlicensestatus": "EXPIRED"}]
    assert mod.pick_unambiguous_lni_match(single)["contractorlicensenumber"] == "LIC1"

    one_active = [
        {"contractorlicensenumber": "VALENRI927J8", "contractorlicensestatus": "EXPIRED"},
        {"contractorlicensenumber": "VALENRL781RW", "contractorlicensestatus": "ACTIVE"},
    ]
    assert mod.pick_unambiguous_lni_match(one_active)["contractorlicensenumber"] == "VALENRL781RW"

    two_active = [
        {"contractorlicensenumber": "A1", "contractorlicensestatus": "ACTIVE"},
        {"contractorlicensenumber": "A2", "contractorlicensestatus": "ACTIVE"},
    ]
    assert mod.pick_unambiguous_lni_match(two_active) is None

    two_inactive = [
        {"contractorlicensenumber": "I1", "contractorlicensestatus": "EXPIRED"},
        {"contractorlicensenumber": "I2", "contractorlicensestatus": "SUSPENDED"},
    ]
    assert mod.pick_unambiguous_lni_match(two_inactive) is None


@pytest.mark.asyncio
async def test_enrich_permits_official_end_to_end_fallbacks_dedup_and_headers():
    seen_requests = []
    spatial_calls = []

    def handler(request):
        url = str(request.url)
        seen_requests.append((request.url.host, url, dict(request.headers)))

        if "k44w-2dcq" in url:
            return httpx.Response(
                200,
                json=[
                    {
                        "permitnum": "P-MAIN",
                        "permitclass": "Single Family/Duplex",
                        "statuscurrent": "Issued",
                        "expiresdate": "2027-06-15T00:00:00.000",
                        "link": {"url": "https://services.seattle.gov/portal/customize/LinkToRecord.aspx?altId=P-MAIN"},
                        "latitude": "47.692246",
                        "longitude": "-122.392704",
                        "originaladdress1": "8704 28TH AVE NW",
                        "contractorcompanyname": "Gorman Roofing Services, LLC",
                    },
                    {
                        "permitnum": "P-SAME-COORD",
                        "permitclass": "Single Family/Duplex",
                        "statuscurrent": "Reviews In Process",
                        "latitude": "47.692246",
                        "longitude": "-122.392704",
                        "originaladdress1": "8704 28TH AVE NW",
                    },
                    {
                        "permitnum": "P-FALLBACK-PIN",
                        "permitclass": "N/A",
                        "statuscurrent": "Application Completed",
                        "latitude": "47.610000",
                        "longitude": "-122.330000",
                        "originaladdress1": "500 UNION ST",
                    },
                ],
            )
        if "tqk8-y2z5" in url:
            return httpx.Response(
                200,
                json=[
                    {"permitnum": "P-MAIN", "reviewcomplexity": "Full +", "reviewcomplexitydesc": "Simple/Medium"},
                    {"permitnum": "P-D1-COORDS", "reviewcomplexity": "Full C", "reviewcomplexitydesc": "Complex"},
                ],
            )
        if "Development_Sites" in url:
            geom = request.url.params.get("geometry", "")
            spatial_calls.append(("DS", geom))
            if geom.startswith("-122.392704"):
                return httpx.Response(200, json={"features": [{"attributes": {"PRCLID": "DV0033454", "PRCLSTAT": "ACTIVE", "ADDRESS": "8704 28TH AVE NW"}}]})
            if geom.startswith("-122.33"):
                return httpx.Response(200, json={"features": []})
            return httpx.Response(200, json={"features": [{"attributes": {"PRCLID": "DV0077777", "PRCLSTAT": "PRESUMED", "ADDRESS": "99 D1 WAY"}}]})
        if "PARCEL_GEO" in url:
            geom = request.url.params.get("geometry", "")
            spatial_calls.append(("PG", geom))
            if geom.startswith("-122.392704"):
                return httpx.Response(200, json={"features": [{"attributes": {"PIN": "3566800455", "PRES_USE": "Single Family(Res Use/Zone)", "NR_UNITS": 1, "ADDRESS": "8704 28TH AVE NW"}}]})
            if geom.startswith("-122.33"):
                return httpx.Response(200, json={"features": [{"attributes": {"PIN": "0999990001", "PRES_USE": "Office Building", "NR_UNITS": 0, "ADDRESS": "500 UNION ST"}}]})
            return httpx.Response(200, json={"features": [{"attributes": {"PIN": "1234567890", "PRES_USE": "Apartment", "NR_UNITS": 12, "ADDRESS": "99 D1 WAY"}}]})
        if "m8qx-ubtq" in url:
            return httpx.Response(
                200,
                json=[
                    {
                        "businessname": "GORMAN ROOFING SERVICES LLC",
                        "contractorlicensenumber": "GORMARS760CM",
                        "contractorlicensestatus": "ACTIVE",
                        "ubi": "604111222",
                        "phonenumber": "2065550144",
                        "address1": "100 PINE ST",
                        "city": "SEATTLE",
                        "state": "WA",
                        "zip": "98101",
                        "specialtycode1desc": "GENERAL",
                        "licenseeffectivedate": "2018-01-01T00:00:00.000",
                    }
                ],
            )
        if "ciwg-agsx" in url:
            return httpx.Response(
                200,
                json=[
                    {
                        "businessname": "Gorman Roofing Services LLC",
                        "contractorlicensenumber": "GORMARS760CM",
                        "licensestatusdesc": "ACTIVE",
                        "ubi": "604111222",
                        "insuranceamt": "1000000.0000",
                        "expirationdate": "2027-10-01T00:00:00.000",
                    }
                ],
            )
        if "bzff-4fmt" in url:
            return httpx.Response(
                200,
                json=[
                    {
                        "contractorlicensenumber": "GORMARS760CM",
                        "bondamt": "30000.0000",
                        "bondexpirationdate": "Until Canceled",
                        "licensestatus": "A",
                        "ubi": "604111222",
                    }
                ],
            )
        raise AssertionError(f"Unexpected request: {url}")

    d1_rows = {"P-D1-COORDS": {"permit_number": "P-D1-COORDS", "lat": 47.65, "lng": -122.35, "address": "99 D1 WAY"}}
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        results = await mod.enrich_permits_official(
            ["P-MAIN", "P-SAME-COORD", "P-FALLBACK-PIN", "P-D1-COORDS"],
            concurrency=2,
            d1_rows_by_permit=d1_rows,
            client=client,
            app_token="secret-socrata-tok",
            retries=0,
        )

    by_num = {r["permit_number"]: r for r in results}
    assert [r["permit_number"] for r in results] == ["P-MAIN", "P-SAME-COORD", "P-FALLBACK-PIN", "P-D1-COORDS"]

    # Normal permit + WA L&I punctuation-normalized resolution
    p_main = by_num["P-MAIN"]
    assert p_main["parcel_number"] == "DV0033454"
    assert p_main["primary_property_use"] == "Single Family/Duplex"
    assert p_main["housing_units_existing"] == 1
    assert p_main["review_level"] == "Full +"
    assert p_main["record_status_detail"] == "Issued"
    assert p_main["expires_date"] == "2027-06-15"
    assert p_main["contractor_source"] == "wa_lni_license"
    assert p_main["contractor_license"] == "GORMARS760CM"
    assert p_main["contractor_bonding_capacity"] == "$30,000"
    assert p_main["contractor_phone"] == "(206) 555-0144"

    # Portal-only fields stay None
    for field in ("work_performed_by", "sleeping_rooms", "detailed_description", "has_required_inspections", "has_completed_inspections"):
        assert p_main[field] is None

    # Coordinate dedup: P-MAIN + P-SAME-COORD share 1 DS + 1 PG query (total 3 unique coords -> 6 spatial queries)
    assert len(spatial_calls) == 6
    assert by_num["P-SAME-COORD"]["parcel_number"] == "DV0033454"

    # Development_Sites empty -> PIN fallback, N/A permitclass -> PRES_USE fallback, NR_UNITS=0 -> None
    p_fb = by_num["P-FALLBACK-PIN"]
    assert p_fb["parcel_number"] == "0999990001"
    assert p_fb["primary_property_use"] == "Office Building"
    assert p_fb["housing_units_existing"] is None
    assert p_fb["contractor_source"] == "official_api"

    # Absent from k44w-2dcq -> uses D1 lat/lng fallback & tqk8-y2z5 review level & default detail_url
    p_d1 = by_num["P-D1-COORDS"]
    assert p_d1["parcel_number"] == "DV0077777"
    assert p_d1["primary_property_use"] == "Apartment"
    assert p_d1["housing_units_existing"] == 12
    assert p_d1["review_level"] == "Full C"
    assert p_d1["permit_detail_url"].endswith("altId=P-D1-COORDS")

    # X-App-Token sent ONLY to Socrata hosts, NEVER to ArcGIS
    for host, _url, hdrs in seen_requests:
        lower_hdrs = {k.lower(): v for k, v in hdrs.items()}
        if host in {"data.seattle.gov", "data.wa.gov"}:
            assert lower_hdrs.get("x-app-token") == "secret-socrata-tok"
        else:
            assert "x-app-token" not in lower_hdrs


@pytest.mark.asyncio
async def test_arcgis_retry_and_http_200_error_handling(monkeypatch):
    ds_attempts = 0

    async def no_sleep(_):
        return None

    monkeypatch.setattr(mod.asyncio, "sleep", no_sleep)

    def handler(request):
        nonlocal ds_attempts
        url = str(request.url)
        if "k44w-2dcq" in url:
            return httpx.Response(
                200,
                json=[
                    {"permitnum": "P-RETRY", "latitude": "47.60", "longitude": "-122.30"},
                    {"permitnum": "P-ARC-ERR", "latitude": "47.61", "longitude": "-122.31"},
                ],
            )
        if "tqk8-y2z5" in url:
            return httpx.Response(200, json=[])
        if "Development_Sites" in url:
            geom = request.url.params.get("geometry", "")
            if geom.startswith("-122.3"):
                if geom == "-122.3,47.6":
                    ds_attempts += 1
                    if ds_attempts == 1:
                        return httpx.Response(503, json={"message": "busy"})
                    return httpx.Response(200, json={"features": [{"attributes": {"PRCLID": "DV0011111", "PRCLSTAT": "ACTIVE"}}]})
                return httpx.Response(200, json={"error": {"code": 500, "message": "GIS failure"}})
        if "PARCEL_GEO" in url:
            return httpx.Response(200, json={"features": [{"attributes": {"PIN": "1111111111", "PRES_USE": "Commercial", "NR_UNITS": 0}}]})
        raise AssertionError(f"Unexpected URL: {url}")

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        results = await mod.enrich_permits_official(
            ["P-RETRY", "P-ARC-ERR"],
            concurrency=2,
            client=client,
            app_token="",
            retries=1,
        )

    assert ds_attempts == 2
    assert results[0]["parcel_number"] == "DV0011111"
    assert "error" not in results[0]
    assert "error" in results[1]
    assert "GIS failure" in results[1]["error"]


@pytest.mark.asyncio
async def test_lni_outage_does_not_fail_parcel_or_review_enrichment():
    def handler(request):
        url = str(request.url)
        if "k44w-2dcq" in url:
            return httpx.Response(
                200,
                json=[
                    {
                        "permitnum": "P-LNI-DOWN",
                        "permitclass": "Commercial",
                        "latitude": "47.62",
                        "longitude": "-122.34",
                        "contractorcompanyname": "Some Builder LLC",
                    }
                ],
            )
        if "tqk8-y2z5" in url:
            return httpx.Response(200, json=[{"permitnum": "P-LNI-DOWN", "reviewcomplexity": "Full C"}])
        if "Development_Sites" in url:
            return httpx.Response(200, json={"features": [{"attributes": {"PRCLID": "DV0055555", "PRCLSTAT": "ACTIVE"}}]})
        if "PARCEL_GEO" in url:
            return httpx.Response(200, json={"features": [{"attributes": {"PIN": "5555555555", "PRES_USE": "Retail", "NR_UNITS": 0}}]})
        if "m8qx-ubtq" in url:
            return httpx.Response(500, text="L&I down")
        raise AssertionError(f"Unexpected URL: {url}")

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        results = await mod.enrich_permits_official(
            ["P-LNI-DOWN"],
            concurrency=1,
            client=client,
            app_token="",
            retries=0,
        )

    assert len(results) == 1
    row = results[0]
    assert "error" not in row
    assert row["parcel_number"] == "DV0055555"
    assert row["review_level"] == "Full C"
    assert row["contractor_source"] == "official_api"
    assert row["contractor_license"] is None
