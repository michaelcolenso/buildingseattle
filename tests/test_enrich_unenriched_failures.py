"""scripts/enrich_unenriched.py source switching, failure visibility, and --dry-run tests."""

import asyncio
import importlib.util
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("enrich_unenriched", REPO_ROOT / "scripts" / "enrich_unenriched.py")
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


def wire(monkeypatch, results, extra_argv=(), *, include_ingest_token=True):
    for name in ("CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"):
        monkeypatch.setenv(name, "x")
    if include_ingest_token:
        monkeypatch.setenv("INGEST_API_TOKEN", "x")
    else:
        monkeypatch.delenv("INGEST_API_TOKEN", raising=False)
    monkeypatch.setattr(sys, "argv", ["enrich_unenriched.py", "--sleep", "0", *extra_argv])

    async def d1_query(account_id, db_id, token, sql):
        return (
            [{"permit_number": r["permit_number"], "lat": 47.65, "lng": -122.35, "address": "100 MAIN ST"} for r in results]
            if "status_changed" not in sql
            else []
        )

    async def run_probe(chunk, concurrency):
        return [dict(r) for r in results]

    async def passthrough(probe_results, concurrency):
        return probe_results

    async def enrich_permits_official(chunk, concurrency=3, d1_rows_by_permit=None, client=None):
        assert d1_rows_by_permit and chunk[0] in d1_rows_by_permit
        return [dict(r) for r in results]

    posted = []

    async def post_chunk(client, url, flat, batch, retries):
        posted.extend(flat)
        return len(flat)

    monkeypatch.setattr(runner, "d1_query", d1_query)
    monkeypatch.setattr(runner, "run_probe", run_probe)
    monkeypatch.setattr(runner, "enrich_with_license_data", passthrough)
    monkeypatch.setattr(runner, "enrich_permits_official", enrich_permits_official)
    monkeypatch.setattr(runner, "post_chunk", post_chunk)
    monkeypatch.setattr(runner, "flatten_enrichment", lambda r: {"permit_number": r["permit_number"]})
    return posted


def test_default_api_source_fails_loudly_when_every_lookup_fails(monkeypatch, capsys):
    wire(monkeypatch, [
        {"permit_number": "A-CN", "error": "k44w-2dcq lookup failed: 503 Service Unavailable"},
        {"permit_number": "B-CN", "error": "k44w-2dcq lookup failed: 503 Service Unavailable"},
    ])
    with pytest.raises(RuntimeError, match="every official-API enrichment failed"):
        asyncio.run(runner.main())
    out = capsys.readouterr().out
    assert "source=api" in out
    assert "probe errors (up to 3 distinct):" in out
    assert out.count("503 Service Unavailable") == 1


def test_default_api_source_partial_errors_still_post_ok_rows(monkeypatch, capsys):
    posted = wire(monkeypatch, [
        {"permit_number": "A-CN", "parcel_number": "DV0033454", "review_level": "Full +"},
        {"permit_number": "B-CN", "error": "GIS spatial lookup failed: timeout"},
    ])
    asyncio.run(runner.main())
    assert [r["permit_number"] for r in posted] == ["A-CN"]
    out = capsys.readouterr().out
    assert "parcels 1" in out
    assert "review_levels 1" in out
    assert "GIS spatial lookup failed: timeout" in out


def test_dry_run_skips_ingest_token_and_post(monkeypatch, capsys):
    posted = wire(
        monkeypatch,
        [{"permit_number": "A-CN", "parcel_number": "DV0033454", "review_level": "Full +"}],
        extra_argv=("--dry-run",),
        include_ingest_token=False,
    )
    asyncio.run(runner.main())
    assert posted == []
    assert "DONE: posted 0/1, enriched 1/1" in capsys.readouterr().out


def test_portal_source_fails_loudly_when_every_probe_is_turned_away(monkeypatch, capsys):
    wire(
        monkeypatch,
        [
            {"permit_number": "A-CN", "error": "Client error '403 Forbidden' for url 'https://services.seattle.gov/...'"},
            {"permit_number": "B-CN", "error": "Client error '403 Forbidden' for url 'https://services.seattle.gov/...'"},
        ],
        extra_argv=("--source", "portal"),
    )
    with pytest.raises(RuntimeError, match="every SDCI detail probe failed"):
        asyncio.run(runner.main())
    out = capsys.readouterr().out
    assert "source=portal" in out
    assert "probe errors (up to 3 distinct):" in out
    assert out.count("403 Forbidden") == 1


def test_portal_source_partial_errors_still_pass(monkeypatch, capsys):
    posted = wire(
        monkeypatch,
        [
            {"permit_number": "A-CN"},
            {"permit_number": "B-CN", "error": "timed out"},
        ],
        extra_argv=("--source", "portal"),
    )
    asyncio.run(runner.main())
    assert [r["permit_number"] for r in posted] == ["A-CN"]
    assert "timed out" in capsys.readouterr().out
