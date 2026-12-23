# CLAUDE.md

Building Seattle (buildingseattle.com) aggregates Seattle permit and contractor data. One Cloudflare Worker (`worker.js`, about 12,000 lines, all HTML inlined as template literals, no build step) serves pages and JSON from a D1 database; Python scripts handle scraping and enrichment. The repo is public.

Topic detail lives in `.claude/rules/`, and each file loads when you open a matching file: `worker.md`, `ingest.md`, `database.md`, `entity-graph.md`, `alerts-and-api.md`, `seo.md`, `gumroad.md`, `ci.md`. Release steps are in `docs/deploy-runbook.md`; brand direction is in `.impeccable.md`.

## Production is one push away

- **A push to `main` deploys production immediately** (Cloudflare Workers Builds). Work on a branch and open a PR.
- **Production migrations, including the one-time `d1_migrations` bootstrap: run it BEFORE merging** the PR that needs them, because new code fails against an unmigrated database. The order is in `.claude/rules/database.md` and step 6 of `docs/deploy-runbook.md`.
- `npx wrangler d1 execute buildingseattle --remote` is for read-only queries. Never run `schema.sql` or a migration file against production with `d1 execute --file`.
- There is no wipe endpoint. To recover from bad data, restore D1 with Time Travel (`npx wrangler d1 time-travel info buildingseattle`, then `time-travel restore --timestamp=<ISO time before the damage>`), then rebuild the entity graph.
- Secrets for local `wrangler dev` go in `.dev.vars` (gitignored). Never commit generated data: JSONL exports, `sql_*.sql` chunks, `.b64` blobs, `gumroad/dist/`.

## Commands

```bash
npm test                                   # all Node tests (about 4 s)
node --test tests/entity_graph.test.js     # one file
node --test --test-name-pattern="name" tests/worker.test.js   # one test
node --check worker.js                     # syntax check
npx wrangler deploy --dry-run --outdir /tmp/wb   # bundle check, uploads nothing
uv sync --extra dev                        # Python deps
uv run --extra dev pytest tests/           # Python tests
uv run --extra dev pytest tests/test_direct_import.py -k name
npx wrangler dev                           # local Worker
npx wrangler d1 execute buildingseattle --local --file schema.sql   # fresh local DB
npx wrangler d1 migrations apply buildingseattle --local
```

CI (`.github/workflows/test.yml`) runs the syntax check, every Node test, the dry-run bundle and pytest on every push and PR.

## Rules for every change

These hold however a file is edited, so they live here rather than in a path-scoped rule.

- **Never add a non-function named export to `worker.js`.** The Workers runtime rejects it and `wrangler dev` fails at startup. Put shared constants and SQL fragments in a sibling module. `tests/worker_exports.test.js` checks this.
- **Schema changes:** a new `migrations/NNNN_*.sql` (additive, idempotent) plus the matching `schema.sql` edit in the same commit. Never edit a migration production has applied. `tests/schema_migrations.test.js` checks the mirror. Use the `new-migration` skill.
- **Permit values:** any `SUM` of permit value uses `countedValueSql()` from `value_counting.js` (a valuation SDCI repeats across a project's demolition permits counts once).
- **Publishing policy** (which entity URLs are indexable, sitemapped or listed in hubs) is decided only in `entity_hubs.js`. Pages, sitemaps and hubs read it.
- **Edge cache:** when a page starts reading a query param, add it to `HTML_CACHE_QUERY_PARAMS` in `edge_cache.js`.
- **CSP is enforced:** no inline `<script>` (except the hashed theme boot script, `THEME_BOOT_SCRIPT_SHA256` in `security.js`) and no inline `on*` handlers. Page behaviour goes in static files under `public/brand/`.
- **License facts:** never render `license_status` or insurance columns directly. Use `currentCredentials()` / `withCurrentCredentials()` from `contractor_license.js`.
- **Mappings:** SDCI status and neighborhood mappings live only in `data/sdci_mappings.json`. Permit-type classification is still duplicated in `sdci_scraper.py` (`classify_permit_type`) and `worker.js` (`classifyPermitType`); change both together.
- **Auth:** ingest routes require `X-Ingest-Token` (`env.INGEST_API_TOKEN`); admin routes require `X-Admin-Token` (`env.ADMIN_API_TOKEN`) and refuse cross-site Origins. Keep SQL parameterized with D1 `prepare().bind()`.
- Do not change the D1 binding or database ID in `wrangler.toml` without a data migration plan.
- The Gumroad dataset build in `gumroad/` is kept but sales are paused; no page links Gumroad.

## Style

2-space indent, semicolons and double quotes in JS; 4-space indent and snake_case in Python. Match existing patterns. Commit subjects are short and imperative, optionally prefixed with the area (`url_inspection: validate --urls before signing in`). Keep Worker, schema and data-refresh changes in separate commits where possible. PRs that change HTML output include screenshots.

## Claude Code setup

- Hooks in `.claude/settings.json`: `guard-prod.mjs` blocks pushes to `main` and production deploys and asks before production D1 writes; `quick-check.mjs` runs the edited file's syntax check and tests; `stop-tests.mjs` runs the full suite before a session ends.
- Skills: `new-migration`, `prod-check` (read-only production health), and the UI review skills from jakubkrehel/skills.
- Subagent: `release-reviewer` checks a branch for this repo's release risks before a PR.
- `AGENTS.md` holds the same guidance for other coding agents. Claude Code does not read it while this file exists, so when a fact changes, update this file or the matching rule and then `AGENTS.md`.
