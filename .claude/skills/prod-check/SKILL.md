---
name: prod-check
description: Read-only health check of the live site and its scheduled jobs (data freshness, SEO crawl health, workflow-failure issues, latest scheduled runs). Use after a merge to main, when a monitor issue opens, or when Michael asks whether production is healthy.
---

# Production health check (read-only)

Run these from the repo root. None of them writes anything.

1. Data freshness, same check as `.github/workflows/data-freshness.yml`:
   `python3 scripts/check_freshness.py`
2. SEO crawl health, same check as `.github/workflows/seo-health.yml`
   (samples sitemap URLs; takes a minute or two):
   `node scripts/check_seo_health.mjs`
3. Open monitor issues:
   `gh api "repos/michaelcolenso/buildingseattle/issues?state=open&per_page=20" --jq '.[] | select(.title | test("Workflow failure|SEO monitor")) | "#\(.number) \(.title)"'`
4. Latest scheduled runs and their result:
   `gh api "repos/michaelcolenso/buildingseattle/actions/runs?per_page=20&event=schedule" --jq '.workflow_runs[] | "\(.created_at[:16]) \(.name) \(.conclusion)"'`
5. Optional, read-only D1 count:
   `npx wrangler d1 execute buildingseattle --remote --command "SELECT COUNT(*) FROM permits"`

Report one line per check: pass, or what failed and the likely cause. When a
monitor fails right after a merge, check first whether the monitor's rule or
the site changed (December 2026 failures were monitor drift: PR #122, #134,
#137), before treating it as a site outage.
