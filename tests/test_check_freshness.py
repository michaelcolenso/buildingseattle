"""scripts/check_freshness.py: the public /api/stats staleness check."""

import datetime as dt
import importlib.util
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("check_freshness", REPO_ROOT / "scripts" / "check_freshness.py")
freshness = importlib.util.module_from_spec(spec)
spec.loader.exec_module(freshness)

NOW = dt.datetime(2026, 11, 27, 16, 0, tzinfo=dt.timezone.utc)


def test_fresh_stats_pass():
    ok, lines = freshness.evaluate(
        {"latest_record_date": "2026-11-25", "last_ingest_at": "2026-11-27 13:02:11"}, NOW)
    assert ok, lines
    assert all(line.startswith("ok") for line in lines)


def test_old_record_date_fails():
    ok, lines = freshness.evaluate(
        {"latest_record_date": "2026-11-20", "last_ingest_at": "2026-11-27T13:02:11.000Z"}, NOW)
    assert not ok
    assert lines[0].startswith("FAIL newest permit")


def test_old_ingest_fails():
    ok, lines = freshness.evaluate(
        {"latest_record_date": "2026-11-26", "last_ingest_at": "2026-11-25 13:00:00"}, NOW)
    assert not ok
    assert lines[1].startswith("FAIL last successful ingest")


def test_license_check_is_watched_once_reported():
    stats = {"latest_record_date": "2026-11-25", "last_ingest_at": "2026-11-27 13:02:11"}
    assert freshness.evaluate(stats, NOW)[0]
    assert freshness.evaluate({**stats, "last_license_check_at": "2026-11-26 15:20:40"}, NOW)[0]
    for stale in (None, "2026-11-25 15:20:00"):
        ok, lines = freshness.evaluate({**stats, "last_license_check_at": stale}, NOW)
        assert not ok and any("license check" in line for line in lines)


def test_missing_fields_fail():
    ok, lines = freshness.evaluate({"permits": 10}, NOW)
    assert not ok
    assert all("missing" in line for line in lines)
    ok, _ = freshness.evaluate(None, NOW)
    assert not ok


def test_thresholds_are_configurable():
    stats = {"latest_record_date": "2026-11-21", "last_ingest_at": "2026-11-27 13:00:00"}
    assert not freshness.evaluate(stats, NOW)[0]
    assert freshness.evaluate(stats, NOW, max_record_age_days=7)[0]


def test_main_reads_api_stats_from_configured_base(monkeypatch, capsys):
    seen = []

    def fake_fetch(base_url):
        seen.append(base_url)
        return {"permits": 5, "latest_record_date": "2026-01-01", "last_ingest_at": "2026-01-01 00:00:00"}

    monkeypatch.setattr(freshness, "fetch_stats", fake_fetch)
    monkeypatch.setenv("BUILDINGSEATTLE_URL", "https://example.test")
    assert freshness.main([]) == 1
    assert seen == ["https://example.test"]
    assert "FAIL" in capsys.readouterr().out


def test_parse_timestamp_formats():
    assert freshness.parse_timestamp("2026-11-25") == dt.datetime(2026, 11, 25, tzinfo=dt.timezone.utc)
    assert freshness.parse_timestamp("2026-11-27 13:02:11").hour == 13
    assert freshness.parse_timestamp("not a date") is None


def test_degraded_feed_run_fails_unless_allowed():
    stats = {"latest_record_date": "2026-11-26", "last_ingest_at": "2026-11-27 13:02:11",
             "last_feed_status": "degraded"}
    ok, lines = freshness.evaluate(stats, NOW)
    assert not ok
    assert lines[-1].startswith("FAIL base-feed run: degraded")
    ok, lines = freshness.evaluate(stats, NOW, allow_degraded=True)
    assert ok, lines
    assert lines[-1].startswith("warn")
    stats["last_feed_status"] = "success"
    assert freshness.evaluate(stats, NOW)[0]


def _degraded_stats():
    # Fresh relative to the real clock, since main() reads datetime.now().
    now = dt.datetime.now(dt.timezone.utc)
    return {"latest_record_date": now.date().isoformat(),
            "last_ingest_at": (now - dt.timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "last_feed_status": "degraded"}


def _run_main(monkeypatch, capsys, argv, env_value):
    monkeypatch.setattr(freshness, "fetch_stats", lambda base: _degraded_stats())
    if env_value is None:
        monkeypatch.delenv("FRESHNESS_ALLOW_DEGRADED", raising=False)
    else:
        monkeypatch.setenv("FRESHNESS_ALLOW_DEGRADED", env_value)
    code = freshness.main(argv)
    return code, capsys.readouterr().out


def test_main_warns_on_degraded_by_default(monkeypatch, capsys):
    code, out = _run_main(monkeypatch, capsys, [], None)
    assert code == 0, out
    assert "warn base-feed run: degraded" in out


def test_main_fails_on_degraded_when_asked(monkeypatch, capsys):
    code, out = _run_main(monkeypatch, capsys, [], "0")
    assert code == 1, out
    assert "FAIL base-feed run: degraded" in out
    code, out = _run_main(monkeypatch, capsys, ["--fail-on-degraded"], None)
    assert code == 1, out


def test_record_age_skips_weekends():
    # 2026-12-08 04:44 UTC run: newest permit Friday 2026-12-04. A Monday 13:00
    # ingest holds nothing newer than Friday, and GitHub started the 16:00
    # check almost 13 hours late. That is 100.7 calendar hours but only 52.7
    # weekday hours, so it must pass.
    late_run = dt.datetime(2026, 12, 8, 4, 44, tzinfo=dt.timezone.utc)
    stats = {"latest_record_date": "2026-12-04", "last_ingest_at": "2026-12-07 13:00:37"}
    ok, lines = freshness.evaluate(stats, late_run)
    assert ok, lines
    assert "52.7 weekday h old" in lines[0]


def test_record_age_still_fails_when_weekdays_pass_without_data():
    # Same Friday date, still nothing new by Thursday morning: 100.7 weekday h (>4 weekdays).
    thursday = dt.datetime(2026, 12, 10, 4, 44, tzinfo=dt.timezone.utc)
    stats = {"latest_record_date": "2026-12-04", "last_ingest_at": "2026-12-09 13:00:00"}
    ok, lines = freshness.evaluate(stats, thursday)
    assert not ok
    assert lines[0].startswith("FAIL newest permit")


def test_record_age_clears_healthy_pre_ingest_lag_on_delayed_runs():
    # 2026-12-11 07:53 UTC (before the 13:00 UTC ingest) holding Tuesday's 2026-12-08 date:
    # 79.9 weekday h old, and up to 85.0 weekday h just before 13:00 UTC, both healthy.
    stats = {"latest_record_date": "2026-12-08", "last_ingest_at": "2026-12-11 06:52:41"}
    early_friday = dt.datetime(2026, 12, 11, 7, 53, tzinfo=dt.timezone.utc)
    ok, lines = freshness.evaluate(stats, early_friday)
    assert ok, lines
    assert "79.9 weekday h old" in lines[0]

    pre_ingest_friday = dt.datetime(2026, 12, 11, 12, 59, tzinfo=dt.timezone.utc)
    ok, lines = freshness.evaluate(stats, pre_ingest_friday)
    assert ok, lines
    assert "85.0 weekday h old" in lines[0]


def test_weekday_age_counts_only_monday_to_friday():
    fri = dt.datetime(2026, 12, 4, tzinfo=dt.timezone.utc)
    mon = dt.datetime(2026, 12, 7, tzinfo=dt.timezone.utc)
    assert freshness.weekday_age(fri, mon) == dt.timedelta(days=1)
    sat = dt.datetime(2026, 12, 5, 12, tzinfo=dt.timezone.utc)
    sun = dt.datetime(2026, 12, 6, 12, tzinfo=dt.timezone.utc)
    assert freshness.weekday_age(sat, sun) == dt.timedelta(0)


def test_business_import_is_watched_once_it_has_run():
    stats = {"latest_record_date": "2026-11-26", "last_ingest_at": "2026-11-26 13:05:00"}
    assert freshness.evaluate({**stats, "last_business_import_at": None}, NOW)[0]
    assert freshness.evaluate({**stats, "last_business_import_at": "2026-11-26 19:10:40"}, NOW)[0]
    for bad in ("never", "2026-11-20 19:10:40"):
        ok, lines = freshness.evaluate({**stats, "last_business_import_at": bad}, NOW)
        assert not ok and any("business license import" in line for line in lines)
