---
paths:
  - "scripts/check_seo_health.mjs"
  - "scripts/seo_investigation/**"
  - ".github/workflows/seo-health.yml"
  - "tests/seo_health.test.js"
  - "tests/routing_seo.test.js"
  - "tests/test_url_inspection.py"
---

# SEO tooling

Search indexing is a major concern (programmatic entity pages + sitemaps). `scripts/check_seo_health.mjs` runs daily in `.github/workflows/seo-health.yml` against production (tests: `tests/seo_health.test.js`; it enforces e.g. required homepage links and filter-URL canonical policy). `scripts/seo_investigation/` is a separate, manually-run analysis toolkit with its own `requirements.txt` and generated `.seo_data/` (gitignored); see its README and the dated findings in `docs/`. `url_inspection.py` there is stdlib-only and tested by `tests/test_url_inspection.py`.
