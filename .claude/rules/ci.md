---
paths:
  - ".github/**"
  - "tests/test_workflows.py"
  - "scripts/check_freshness.py"
---

# GitHub workflows and monitors

- `.github/workflows/test.yml` runs on every push and PR: `npm ci`, `node --check worker.js`, `node --test "tests/**/*.test.js"`, `npx wrangler deploy --dry-run` (bundles and validates bindings, uploads nothing), then `uv sync --extra dev --frozen` and pytest. Node must be 22.13 or later (`node:sqlite`).
- Scheduled workflows (`enrich-daily`, `development-sites`, `data-freshness`) end with the reusable `notify-failure.yml` job, which opens or comments on a `[Workflow failure] <name>` issue and closes it on the next success.
- `data-freshness.yml` runs `python3 scripts/check_freshness.py` daily against the public `/api/stats`. It fails if `latest_record_date` is more than 4 weekdays old or `last_ingest_at` more than 36 hours old, and it also watches `last_license_check_at` and `last_business_import_at`. It warns on a `degraded` feed run (set `FRESHNESS_ALLOW_DEGRADED=0` to fail instead).
- `seo-health.yml` runs `scripts/check_seo_health.mjs` against production daily and keeps its own issue logic (`[SEO monitor]` issues).
- Pin third-party actions to full commit SHAs (Dependabot keeps them current). Pass dispatch inputs through `env:`, never inline `${{ }}` in `run:`. `tests/test_workflows.py` enforces SHA pins, declared `permissions` and job timeouts, concurrency and failure alerts on scheduled workflows, and no workers.dev hosts.
- When a monitor fails right after a merge, check whether the monitor's rule drifted from the site before treating it as an outage (December 2026: #122, #134, #137).
