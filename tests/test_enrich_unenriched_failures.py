"""scripts/enrich_unenriched.py must not report green when nothing was enriched."""

import asyncio
import importlib.util
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("enrich_unenriched", REPO_ROOT / "scripts" / "enrich_unenriched.py")
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


def wire(monkeypatch, probe_results, public_items=()):
    for name in ("CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "INGEST_API_TOKEN"):
        monkeypatch.setenv(name, "x")
    monkeypatch.setattr(sys, "argv", ["enrich_unenriched.py", "--sleep", "0"])

    async def d1_query(account_id, db_id, token, sql):
        return [{"permit_number": r["permit_number"]} for r in probe_results] if "status_changed" not in sql else []

    async def run_probe(chunk, concurrency):
        return [dict(r) for r in probe_results]

    async def passthrough(results, concurrency):
        return results

    class Posted(list):
        pass

    posted = Posted()

    async def post_chunk(client, url, flat, batch, retries):
        posted.extend(flat)
        return len(flat)

    monkeypatch.setattr(runner, "d1_query", d1_query)
    monkeypatch.setattr(runner, "run_probe", run_probe)
    monkeypatch.setattr(runner, "enrich_with_license_data", passthrough)
    monkeypatch.setattr(runner, "post_chunk", post_chunk)
    monkeypatch.setattr(runner, "flatten_enrichment", lambda r: {"permit_number": r["permit_number"]})

    asked = []

    async def public_enrichments(client, permits, concurrency):
        asked.extend(p["permit_number"] for p in permits)
        wanted = set(asked)
        return [dict(i) for i in public_items if i["permit_number"] in wanted], []

    monkeypatch.setattr(runner, "public_enrichments", public_enrichments)
    posted.asked = asked
    return posted


def test_run_fails_and_shows_why_when_every_probe_is_turned_away(monkeypatch, capsys):
    wire(monkeypatch, [
        {"permit_number": "A-CN", "error": "Client error '403 Forbidden' for url 'https://services.seattle.gov/...'"},
        {"permit_number": "B-CN", "error": "Client error '403 Forbidden' for url 'https://services.seattle.gov/...'"},
    ])
    with pytest.raises(RuntimeError, match="every SDCI detail probe failed"):
        asyncio.run(runner.main())
    out = capsys.readouterr().out
    assert "probe errors (up to 3 distinct):" in out
    assert out.count("403 Forbidden") == 1


def test_partial_probe_errors_still_pass(monkeypatch, capsys):
    posted = wire(monkeypatch, [
        {"permit_number": "A-CN"},
        {"permit_number": "B-CN", "error": "timed out"},
    ])
    asyncio.run(runner.main())
    assert [r["permit_number"] for r in posted] == ["A-CN"]
    assert "timed out" in capsys.readouterr().out


def test_public_data_fills_new_permits_the_portal_turned_away(monkeypatch, capsys):
    posted = wire(
        monkeypatch,
        [
            {"permit_number": "A-CN", "error": "403 Forbidden"},
            {"permit_number": "B-CN", "error": "403 Forbidden"},
        ],
        public_items=[{"permit_number": "A-CN", "parcel_number": "DV0000001", "enrichment_source": "public_data"}],
    )
    asyncio.run(runner.main())  # green: something was written
    assert posted.asked == ["A-CN", "B-CN"]
    assert posted == [{"permit_number": "A-CN", "parcel_number": "DV0000001", "enrichment_source": "public_data"}]
    out = capsys.readouterr().out
    assert "::warning title=SDCI portal unreachable::" in out
    assert "1 from public data only" in out


def test_run_still_fails_when_public_data_finds_nothing_either(monkeypatch):
    wire(monkeypatch, [{"permit_number": "A-CN", "error": "403 Forbidden"}], public_items=[])
    with pytest.raises(RuntimeError, match="every SDCI detail probe failed"):
        asyncio.run(runner.main())


def test_portal_successes_get_no_public_lookup(monkeypatch):
    posted = wire(monkeypatch, [{"permit_number": "A-CN"}, {"permit_number": "B-CN", "error": "timed out"}])
    asyncio.run(runner.main())
    assert posted.asked == ["B-CN"]
