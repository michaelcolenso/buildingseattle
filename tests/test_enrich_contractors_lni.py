"""Unit tests for scripts/enrich_contractors_lni.py (mocked HTTP only)."""
import importlib.util
import json
from pathlib import Path

import httpx
import pytest

spec = importlib.util.spec_from_file_location(
    "enrich_contractors_lni",
    Path(__file__).resolve().parents[1] / "scripts" / "enrich_contractors_lni.py",
)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


def test_build_contractor_payload_formats_contact_address_specialties_and_bond():
    contractor = {"id": 7, "name": "ACME BUILDERS LLC", "slug": "acme-builders-llc", "license_number": "ACMEBLD123AB"}
    general = {
        "contractorlicensenumber": "ACMEBLD123AB",
        "contractorlicensestatus": "ACTIVE",
        "ubi": "601234567",
        "phonenumber": "2065550100",
        "address1": "100 PINE ST",
        "address2": "STE 200",
        "city": "SEATTLE",
        "state": "WA",
        "zip": "98101",
        "specialtycode1desc": "GENERAL",
        "specialtycode2desc": "PLUMBING",
        "licenseeffectivedate": "2016-01-15T00:00:00.000",
    }
    bond = {"contractorlicensenumber": "ACMEBLD123AB", "bondamt": "30000.0000", "bondexpirationdate": "Until Canceled"}

    payload = mod.build_contractor_payload(contractor, general, bond)
    assert payload["slug"] == "acme-builders-llc"
    assert payload["license_status"] == "ACTIVE"
    assert payload["ubi"] == "601234567"
    assert payload["phone"] == "(206) 555-0100"
    assert payload["address"] == "100 Pine St, Ste 200, Seattle, WA 98101"
    assert payload["specialty"] == "General Contractor"
    assert payload["specialties"] == "General, Plumbing"
    assert payload["years_active"] >= 10
    assert payload["bonding_capacity"] == "$30,000"


def test_pick_best_bond_row_prefers_uncanceled_and_highest_amount():
    best = mod._pick_best_bond_row(
        [
            {"bondamt": "12000.0000", "bondexpirationdate": "03/03/2026", "licensestatus": "A"},
            {"bondamt": "30000.0000", "bondexpirationdate": "Until Canceled", "licensestatus": "A"},
        ]
    )
    assert best["bondamt"] == "30000.0000"
    assert mod.format_bond_amount("0") is None
    assert mod.format_bond_amount(None) is None


@pytest.mark.asyncio
async def test_fetch_all_lni_maps_and_main_dry_run_vs_post(monkeypatch):
    posted_batches = []

    def handler(request):
        url = str(request.url)
        if "/d1/database/" in url:
            return httpx.Response(
                200,
                json={
                    "success": True,
                    "result": [
                        {
                            "results": [
                                {"id": 1, "name": "Acme Builders LLC", "slug": "acme-builders-llc", "license_number": "ACME1"},
                                {"id": 2, "name": "Unmatched Co", "slug": "unmatched-co", "license_number": "NONE9"},
                            ]
                        }
                    ],
                },
            )
        if "m8qx-ubtq" in url:
            return httpx.Response(
                200,
                json=[
                    {
                        "contractorlicensenumber": "ACME1",
                        "contractorlicensestatus": "ACTIVE",
                        "phonenumber": "2065550199",
                        "address1": "500 UNION ST",
                        "city": "SEATTLE",
                        "state": "WA",
                        "zip": "98101",
                        "specialtycode1desc": "GENERAL",
                    }
                ],
            )
        if "bzff-4fmt" in url:
            return httpx.Response(
                200,
                json=[{"contractorlicensenumber": "ACME1", "bondamt": "30000.0000", "bondexpirationdate": "Until Canceled", "licensestatus": "A"}],
            )
        if "/ingest/contractor/batch" in url:
            body = json.loads(request.content)
            posted_batches.append(body)
            return httpx.Response(200, json={"processed": len(body["items"])})
        raise AssertionError(f"Unexpected URL: {url}")

    monkeypatch.setenv("CLOUDFLARE_ACCOUNT_ID", "acct")
    monkeypatch.setenv("CLOUDFLARE_API_TOKEN", "cf-tok")
    monkeypatch.setenv("INGEST_API_TOKEN", "ing-tok")

    real_async_client = httpx.AsyncClient
    monkeypatch.setattr(mod.httpx, "AsyncClient", lambda **kwargs: real_async_client(transport=httpx.MockTransport(handler), **kwargs))

    monkeypatch.setattr("sys.argv", ["enrich_contractors_lni.py", "--dry-run"])
    await mod.main()
    assert posted_batches == []

    monkeypatch.setattr("sys.argv", ["enrich_contractors_lni.py", "--worker-url", "https://example.com"])
    await mod.main()
    assert len(posted_batches) == 1
    assert len(posted_batches[0]["items"]) == 1
    assert posted_batches[0]["items"][0]["phone"] == "(206) 555-0199"
    assert posted_batches[0]["items"][0]["bonding_capacity"] == "$30,000"
