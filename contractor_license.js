// WA L&I license and insurance facts: when they may be shown, and the daily
// refresh that keeps them current.
//
// A license status is a statement about a named business, so it is published
// only while it is fresh. The LICENSE_REFRESH_CRON run re-checks every licensed
// contractor and stamps license_checked_at. If it stops, or L&I no longer returns a license, the stamp ages out and the page
// falls back to the license number plus a link to L&I's own lookup. An old
// status is never shown as if it were current.

export const LICENSE_CHECK_MAX_AGE_DAYS = 3;
// Its own trigger, after the 13:00 UTC ingest and the 14:00 UTC enrichment job.
export const LICENSE_REFRESH_CRON = "20 15 * * *";
export const LNI_VERIFY_URL = "https://secure.lni.wa.gov/verify/";

const LNI = "https://data.wa.gov/resource";
const LICENSES_PER_QUERY = 100;
// Below this share the answer looks like a partial outage: write nothing.
const MIN_MATCH_SHARE = 0.9;
const FETCH_ATTEMPTS = 3;

const DAY_MS = 86400000;

function parseTimestamp(value) {
  const text = String(value || "").trim();
  if (!text) return NaN;
  // D1's CURRENT_TIMESTAMP is UTC without a zone marker.
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(text) ? `${text.replace(" ", "T")}Z` : text);
}

/** Current L&I facts for a contractors row; every field is null when stale. */
export function currentCredentials(contractor, now = Date.now()) {
  const none = { fresh: false, status: null, checkedAt: null, insuranceAmount: null, insuranceExpires: null, bond: null };
  const checked = parseTimestamp(contractor?.license_checked_at);
  if (!Number.isFinite(checked) || now - checked > LICENSE_CHECK_MAX_AGE_DAYS * DAY_MS) return none;
  const status = String(contractor.license_status || "").trim().toUpperCase() || null;
  const expires = String(contractor.insurance_expires_date || "").slice(0, 10);
  // A lapsed policy date is omitted, not published: L&I can lag a renewal.
  const insured = expires && expires >= new Date(now).toISOString().slice(0, 10);
  const amount = Number(contractor.insurance_amount);
  return {
    fresh: true,
    status,
    checkedAt: contractor.license_checked_at,
    insuranceAmount: insured && Number.isFinite(amount) && amount > 0 ? amount : null,
    insuranceExpires: insured ? expires : null,
    bond: contractor.bonding_capacity || null,
  };
}

/** A contractors row for the API/MCP with stale L&I facts blanked. */
export function withCurrentCredentials(row, now = Date.now()) {
  const facts = currentCredentials(row, now);
  return {
    ...row,
    license_status: facts.status,
    insurance_amount: facts.insuranceAmount,
    insurance_expires_date: facts.insuranceExpires,
    bonding_capacity: facts.bond,
    license_checked_at: facts.checkedAt,
  };
}

// For the ON CONFLICT(slug) contractor upserts in worker.js: an ingest that
// changes a license fact did not come from the daily check, so it clears the
// stamp and the facts stay hidden until the next check confirms them.
export const LICENSE_STAMP_ON_UPSERT_SQL = `license_checked_at = CASE WHEN ${[
  "license_number", "license_status", "insurance_amount", "insurance_expires_date", "bonding_capacity",
].map((column) => `COALESCE(excluded.${column}, contractors.${column}) IS NOT contractors.${column}`).join(" OR ")}
            THEN NULL ELSE contractors.license_checked_at END`;

// Overwrites (never COALESCEs) so a cleared value at L&I clears here too.
// updated_at moves only when a fact changed: it feeds the sitemap lastmod.
export const LICENSE_REFRESH_SQL = `UPDATE contractors SET
    updated_at = CASE
      WHEN license_status IS NOT ?1 OR insurance_amount IS NOT ?2
        OR insurance_expires_date IS NOT ?3 OR bonding_capacity IS NOT ?4
      THEN CURRENT_TIMESTAMP ELSE updated_at END,
    license_status = ?1,
    insurance_amount = ?2,
    insurance_expires_date = ?3,
    bonding_capacity = ?4,
    license_checked_at = CURRENT_TIMESTAMP
  WHERE license_number = ?5`;

const upper = (value) => String(value ?? "").trim().toUpperCase();
const day = (value) => String(value ?? "").slice(0, 10);

async function fetchRows(dataset, licenses, fetchImpl, wait) {
  const quoted = licenses.map((license) => `'${upper(license).replaceAll("'", "''")}'`).join(",");
  const params = new URLSearchParams({
    $where: `contractorlicensenumber in (${quoted})`,
    // Past policies and bonds come back too; never let the default cap cut them.
    $limit: "10000",
  });
  let failure;
  for (let attempt = 0; attempt < FETCH_ATTEMPTS; attempt += 1) {
    if (attempt) await wait(1000 * 2 ** attempt);
    try {
      const response = await fetchImpl(`${LNI}/${dataset}.json?${params}`, { headers: { Accept: "application/json" } });
      if (!response.ok) throw new Error(`L&I ${dataset} answered HTTP ${response.status}`);
      const rows = await response.json();
      if (!Array.isArray(rows)) throw new Error(`L&I ${dataset} did not return a list`);
      const grouped = new Map();
      for (const row of rows) {
        const key = upper(row.contractorlicensenumber);
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(row);
      }
      return grouped;
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

/** The in-force policy that runs longest, or null when there is none. */
export function pickCurrentInsurance(rows, today) {
  return (rows || [])
    // A renewal can be filed before it starts; ISO days compare as text and a
    // missing start date ("") passes.
    .filter((row) => day(row.effectivedate) <= today && day(row.expirationdate) >= today)
    .filter((row) => !day(row.canceldate) || day(row.canceldate) > today)
    .sort((a, b) => day(b.expirationdate).localeCompare(day(a.expirationdate)))[0] || null;
}

/** "$30,000" for the best bond on file: uncancelled first, then the largest. */
export function bondLabel(rows) {
  const best = (rows || [])
    .map((row) => ({ amount: Math.round(Number(row.bondamt)) || 0, open: /until canceled/i.test(row.bondexpirationdate || "") }))
    .filter((bond) => bond.amount > 0)
    .sort((a, b) => Number(b.open) - Number(a.open) || b.amount - a.amount)[0];
  return best ? `$${best.amount.toLocaleString("en-US")}` : null;
}

/**
 * Re-check every licensed contractor. A license L&I does not return is skipped,
 * never guessed, so its old facts age out. Every lookup finishes before the
 * first write, so a failure part-way changes nothing.
 */
export async function refreshContractorLicenses(env, { fetchImpl = fetch, now = Date.now(), wait = (ms) => new Promise((done) => setTimeout(done, ms)) } = {}) {
  const today = new Date(now).toISOString().slice(0, 10);
  const { results } = await env.DB.prepare(
    "SELECT DISTINCT license_number FROM contractors WHERE COALESCE(license_number, '') != '' ORDER BY license_number",
  ).all();
  const licenses = (results || []).map((row) => row.license_number);
  const statements = [];
  for (let i = 0; i < licenses.length; i += LICENSES_PER_QUERY) {
    const chunk = licenses.slice(i, i + LICENSES_PER_QUERY);
    const [general, insurance, bonds] = await Promise.all(
      ["m8qx-ubtq", "ciwg-agsx", "bzff-4fmt"].map((dataset) => fetchRows(dataset, chunk, fetchImpl, wait)),
    );
    for (const license of chunk) {
      const status = upper(general.get(upper(license))?.[0]?.contractorlicensestatus);
      if (!status) continue;
      const policy = pickCurrentInsurance(insurance.get(upper(license)), today);
      const amount = Math.round(Number(policy?.insuranceamt)) || 0;
      statements.push(
        env.DB.prepare(LICENSE_REFRESH_SQL).bind(
          status,
          amount > 0 ? amount : null,
          policy ? day(policy.expirationdate) : null,
          bondLabel(bonds.get(upper(license))),
          license,
        ),
      );
    }
  }
  if (statements.length < MIN_MATCH_SHARE * licenses.length) {
    throw new Error(`L&I returned ${statements.length} of ${licenses.length} licenses; nothing written`);
  }
  for (let i = 0; i < statements.length; i += 100) await env.DB.batch(statements.slice(i, i + 100));
  return { licenses: licenses.length, checked: statements.length };
}
