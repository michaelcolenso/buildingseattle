---
paths:
  - "security.js"
  - "watchlists.js"
  - "mcp.js"
  - "tests/security.test.js"
  - "tests/watchlists.test.js"
  - "tests/mcp.test.js"
---

# Alerts, abuse controls and public API tiers

## Alerts

`/alerts/*` is a free, per-permit status-change email subscription (double
opt-in, one-click unsubscribe) backed by `permit_alert_subscriptions` and
`permit_status_changes`. `sendPendingPermitAlerts` runs after each scheduled
ingest. This is the free top-of-funnel product; there is no paid alert tier yet.

Abuse controls: sign-up is JSON-only, same-origin (no CORS), throttled per IP
(the `ALERTS_RATE_LIMITER` binding as a per-minute burst limit when it exists,
plus the hourly cap in a D1 counter, `request_rate_limits`, always; `/leads`
works the same way) and per address (daily cap; over it the sign-up answers 429
with a message that says so), with a resend cooldown, a suppression list
(`alert_email_suppressions`) and optional Turnstile, which is on only when both
`TURNSTILE_SITE_KEY` (renders the widget) and `TURNSTILE_SECRET_KEY` (verifies)
are set; one alone is ignored with a warning. If the D1 counter is down the
forms fail closed with a 503. Every other accepted sign-up answers the same 202. GET `/alerts/confirm` and `/alerts/unsubscribe` only render a page;
the state change is the page's POST (RFC 8058 one-click POST still works).
Confirmation links expire after 7 days. Each alert is claimed in
`permit_alert_deliveries` before sending, so overlapping runs never double-send.
Tables: `migrations/0002_security_hardening.sql` (newer migrations live in
`migrations/`).

## Public API tiers

`/api/permits` and the MCP `search_permits` tool give anonymous callers a sample
(25 slim rows per page, first 10 pages; constants in `security.js`). An
`X-API-Key` (or `Authorization: Bearer`) matching `env.API_KEYS` (comma list) or
an unrevoked sha256 in `api_keys` unlocks full rows and paging. `/api/contractors`
and MCP `list_contractors` drop contractor `phone` and `email` for anonymous
callers (`slimContractorRow`); keyed answers are `private, no-store`. `API_RATE_LIMITER`
/ `API_KEY_RATE_LIMITER` throttle `/api/*` and `/mcp` when bound. JSON responses
carry `X-Robots-Tag: noindex`. The CSP forbids inline scripts except the theme
boot script (allowed by hash, `THEME_BOOT_SCRIPT_SHA256`) and all inline `on*`
handlers; page behaviour goes in static files under `public/brand/`. It is enforced: `CSP_ENFORCE = "1"` in `wrangler.toml` (turned on in
December 2026) sends `Content-Security-Policy`; removing the var falls back to
`Content-Security-Policy-Report-Only`. Violations still go to `POST /csp-report`,
which logs a `CSP violation:` line to Workers Logs. A var change is a new
deployment version, so the HTML edge cache starts fresh with the new header.
