---
paths:
  - "gumroad/**"
  - "tests/test_build_dataset.py"
---

# Gumroad dataset build (paused)

The site sells nothing as of December 2026: no page links Gumroad, and `/data` explains sources and coverage. The build scripts are kept in case that changes.

```bash
# Rebuild every shipped dataset artifact (CSVs, dictionary, VERSION,
# CHANGELOG, Foundation/Pro ZIPs) from a fresh snapshot. Paid CSVs and ZIPs
# land in gitignored gumroad/dist/ — never commit them
python3 gumroad/build_dataset.py

# D1-snapshot source (drift-checked against live COUNT(*)); falls back to
# public API pagination if CLOUDFLARE_ACCOUNT_ID/CLOUDFLARE_API_TOKEN unset
python3 gumroad/build_dataset.py --source api
```

`gumroad/build_dataset.py` is the single source of truth for the shipped Gumroad
product — rebuild every artifact (permit/sample/contractor CSVs, data dictionary,
VERSION.txt, CHANGELOG.md, Foundation/Pro ZIPs) with one command. **The repo is
public:** the paid full permit CSV, contractor CSV and ZIPs are written only to
gitignored `gumroad/dist/` and uploaded to Gumroad; only the free 100-row sample
is tracked (see `docs/gumroad-dataset-in-git-history.md`). Column contracts
live in `gumroad/columns.py`; `refresh.py` (ships standalone inside the Pro ZIP)
keeps its own inline copy that tests assert never drifts. The scripts this
pipeline superseded (`export_full.py`, `generate_csv.py`, the old requests-based
`enrich_sdci.py`, and other one-off import/push helpers) live in `scripts/legacy/`
for reference only. Despite its name, root `sdci_detail_probe.py` remains live for
detail URLs and `--source portal`, while `scripts/official_enrichment.py` handles
the default keyless API enrichment path.
