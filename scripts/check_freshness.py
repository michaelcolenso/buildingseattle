#!/usr/bin/env python3
"""Fail when production permit data has gone stale (stdlib only).

Reads the public, read-only /api/stats endpoint and exits 1 when either

  latest_record_date  newest issued/applied date in the permits table, or
  last_ingest_at      end time of the last completed city-feed run

is older than its threshold, or missing, or when

  last_feed_status    status of the latest scheduled base-feed run

is 'degraded' and degraded runs are not allowed. 'degraded' means the Worker
saw a full-dataset-replace pattern on the SDCI feed and fell back to
newest-first reads (permits outside the newest pages then refresh only in the
weekly sweep). SDCI does republish the whole feed: on 2026-11-27 and again on
2026-12-02 every row of k44w-2dcq carried one shared :updated_at. So a degraded
run is expected and only warns by default; set FRESHNESS_ALLOW_DEGRADED=0 (or
pass --fail-on-degraded) to fail on it again. Run daily by
.github/workflows/data-freshness.yml, which opens an issue on failure.

Environment (all optional):
  BUILDINGSEATTLE_URL             site base URL (default https://buildingseattle.com)
  FRESHNESS_MAX_RECORD_AGE_DAYS   default 4, counted in weekdays: Saturdays and
                                  Sundays do not age the newest permit date,
                                  because SDCI issues and takes permits on
                                  weekdays and the Monday feed holds nothing
                                  newer than Friday. Date-only stamps also
                                  anchor at 00:00 UTC, and SDCI lags ~2 days,
                                  so before the 13:00 UTC Worker cron runs a
                                  healthy permit date reaches ~85 weekday
                                  hours (~3.5 weekdays); delayed GitHub runs
                                  on 2026-12-11 (07:53 UTC) tripped a 3-weekday
                                  limit at 79.9 weekday hours while production
                                  was healthy. Four weekdays (96 weekday h)
                                  clears the pre-ingest window while still
                                  catching multi-weekday stalls.
  FRESHNESS_MAX_INGEST_AGE_HOURS  default 36 (the Worker cron runs daily)
  FRESHNESS_ALLOW_DEGRADED        default 1; 0 fails on a degraded base-feed run

Note: /api/stats `last_ingest_at` is the daily base-feed run only (run_type
'scheduled'); enrichment and sweep runs do not count, so a dead cron shows here.
"""

import argparse
import datetime as dt
import json
import os
import sys
import urllib.error
import urllib.request

DEFAULT_BASE_URL = "https://buildingseattle.com"
DEFAULT_MAX_RECORD_AGE_DAYS = 4
DEFAULT_MAX_INGEST_AGE_HOURS = 36
MAX_LICENSE_CHECK_AGE_HOURS = 48
MAX_BUSINESS_IMPORT_AGE_HOURS = 48
USER_AGENT = "buildingseattle-freshness/1.0 (+https://buildingseattle.com)"


def parse_timestamp(value):
    """Parse a D1/ISO date or timestamp to an aware UTC datetime, or None."""
    if not value or not isinstance(value, str):
        return None
    text = value.strip().replace("Z", "+00:00")
    if len(text) == 10:
        text += "T00:00:00+00:00"
    text = text.replace(" ", "T", 1)
    try:
        parsed = dt.datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.timezone.utc)  # D1 CURRENT_TIMESTAMP is UTC
    return parsed.astimezone(dt.timezone.utc)


def weekday_age(start, end):
    """Time between two aware datetimes, not counting Saturdays or Sundays (UTC)."""
    if end <= start:
        return end - start
    total = dt.timedelta(0)
    cursor = start
    while cursor < end:
        next_midnight = dt.datetime.combine(cursor.date() + dt.timedelta(days=1), dt.time(), tzinfo=dt.timezone.utc)
        segment_end = min(next_midnight, end)
        if cursor.weekday() < 5:
            total += segment_end - cursor
        cursor = segment_end
    return total


def evaluate(stats, now, max_record_age_days=DEFAULT_MAX_RECORD_AGE_DAYS,
             max_ingest_age_hours=DEFAULT_MAX_INGEST_AGE_HOURS, allow_degraded=False):
    """Return (ok, lines) for a /api/stats payload at time `now`."""
    lines, ok = [], True
    checks = (
        ("latest_record_date", dt.timedelta(days=max_record_age_days),
         f"{max_record_age_days:g} weekdays", "newest permit issued/applied date", True),
        ("last_ingest_at", dt.timedelta(hours=max_ingest_age_hours),
         f"{max_ingest_age_hours:g} hours", "last successful ingest", False),
    )
    for field, limit, limit_label, label, weekdays_only in checks:
        raw = stats.get(field) if isinstance(stats, dict) else None
        when = parse_timestamp(raw)
        if when is None:
            ok = False
            lines.append(f"FAIL {label}: /api/stats {field} is missing or unparseable ({raw!r})")
            continue
        age = weekday_age(when, now) if weekdays_only else now - when
        hours = age.total_seconds() / 3600
        status = "ok  " if age <= limit else "FAIL"
        if age > limit:
            ok = False
        unit = "weekday h" if weekdays_only else "h"
        lines.append(f"{status} {label}: {raw} ({hours:.1f} {unit} old, limit {limit_label})")
    # Reported since December 2026. Contractor pages hide license status after 3
    # days without a check, so warn the owner before that happens.
    if isinstance(stats, dict) and "last_license_check_at" in stats:
        raw = stats["last_license_check_at"]
        when = parse_timestamp(raw)
        if when is None or now - when > dt.timedelta(hours=MAX_LICENSE_CHECK_AGE_HOURS):
            ok = False
            lines.append(f"FAIL WA L&I license check: {raw!r} (limit {MAX_LICENSE_CHECK_AGE_HOURS} hours; see ingest_logs run_type 'contractor_license')")
        else:
            lines.append(f"ok   WA L&I license check: {raw}")
    # The import also fails when the city's table stops gaining accounts, so a
    # frozen source shows up here too. Null means no run yet; "never" means runs
    # so far have all failed.
    if isinstance(stats, dict) and stats.get("last_business_import_at") is not None:
        raw = stats["last_business_import_at"]
        when = parse_timestamp(raw)
        if when is None or now - when > dt.timedelta(hours=MAX_BUSINESS_IMPORT_AGE_HOURS):
            ok = False
            lines.append(f"FAIL business license import: {raw!r} (limit {MAX_BUSINESS_IMPORT_AGE_HOURS} hours; see ingest_logs run_type 'business_licenses')")
        else:
            lines.append(f"ok   business license import: {raw}")
    feed_status = stats.get("last_feed_status") if isinstance(stats, dict) else None
    if feed_status == "degraded":
        if allow_degraded:
            lines.append("warn base-feed run: degraded (SDCI republished the whole feed; older permits refresh in the weekly sweep)")
        else:
            ok = False
            lines.append("FAIL base-feed run: degraded (the SDCI feed looks fully replaced; see ingest_logs.error_message)")
    return ok, lines


def fetch_stats(base_url):
    req = urllib.request.Request(f"{base_url.rstrip('/')}/api/stats",
                                 headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read())


def env_number(name, default, cast):
    raw = (os.environ.get(name) or "").strip()
    return cast(raw) if raw else default


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--base-url", default=os.environ.get("BUILDINGSEATTLE_URL") or DEFAULT_BASE_URL)
    parser.add_argument("--max-record-age-days", type=float,
                        default=env_number("FRESHNESS_MAX_RECORD_AGE_DAYS", DEFAULT_MAX_RECORD_AGE_DAYS, float))
    parser.add_argument("--max-ingest-age-hours", type=float,
                        default=env_number("FRESHNESS_MAX_INGEST_AGE_HOURS", DEFAULT_MAX_INGEST_AGE_HOURS, float))
    parser.add_argument("--allow-degraded", dest="allow_degraded", action="store_true",
                        default=(os.environ.get("FRESHNESS_ALLOW_DEGRADED") or "1").strip() != "0",
                        help="warn, not fail, on a degraded base-feed run (default)")
    parser.add_argument("--fail-on-degraded", dest="allow_degraded", action="store_false",
                        help="fail on a degraded base-feed run")
    args = parser.parse_args(argv)

    try:
        stats = fetch_stats(args.base_url)
    except (urllib.error.URLError, OSError, ValueError) as exc:
        print(f"FAIL could not read {args.base_url}/api/stats: {exc}")
        return 1
    ok, lines = evaluate(stats, dt.datetime.now(dt.timezone.utc),
                         args.max_record_age_days, args.max_ingest_age_hours, args.allow_degraded)
    print(f"Data freshness for {args.base_url} (permits: {stats.get('permits', '?')})")
    for line in lines:
        print(line)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
