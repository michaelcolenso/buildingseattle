// Newly licensed Seattle businesses: the daily import, the /new-businesses
// page body and the Monday email.
//
// Source: "Active Business License Tax Certificate" on data.seattle.gov
// (wnbq-64tb, public domain, refreshed daily). The city's ArcGIS copy of the
// same register is not used: in December 2026 it said "nightly" but was missing
// about two months of accounts.
//
// What counts as new: an account whose location number (the last 7 digits of
// the account number, handed out in order) is near or above the highest one
// seen, and that was not in the list the day before. The license start date is
// not used, because about a third of new accounts are backdated by more than
// 90 days and others start in the future. An old account that becomes active
// again has a low number, so it is never reported as new.

import { detectNeighborhood, NEIGHBORHOOD_BOUNDS } from "./sdci_mappings.js";
import { displayName, escapeHtml, formatCalendarDate } from "./site_content.js";
import { makeSlug } from "./entity_graph.js";
import { logError, logWarn } from "./log.js";

export const BUSINESS_IMPORT_CRON = "10 19 * * *";
export const BUSINESS_FEED_PAGE = "https://data.seattle.gov/d/wnbq-64tb";
const FEED_URL = "https://data.seattle.gov/resource/wnbq-64tb.json";
// The city's Master Address File: the only lookup, so no address leaves for a
// third-party geocoder.
const ADDRESS_URL =
  "https://services.arcgis.com/ZOyb2t4B0UYuYNYH/arcgis/rest/services/Active_Addresses_(MAF)NEW/FeatureServer/0/query";

const BASELINE_ROWS = 1000;
// Location numbers re-read below the highest one seen (about 11 weeks). Between
// 2026-12-23 and 12-29 one new account arrived 341 numbers out of order.
export const LOCATION_OVERLAP = 1500;
const FEED_LIMIT = 5000;
const ACTIVE_LIMIT = 50000;
const ADDRESSES_PER_QUERY = 40;
const FETCH_ATTEMPTS = 3;
// The feed adds about 80 kept accounts a week, so ten days without one means
// the city's copy stopped moving.
const STALL_DAYS = 10;
export const PAGE_SIZE = 50;
export const DIGEST_LIMIT = 200;

const LOCATION_SQL = "substring(city_account_number,10,7)";
// Accounts held in a person's own name are left out.
const FEED_FILTER =
  "upper(city)='SEATTLE' AND ownership_type not in ('Sole proprietorship','General Partnership')";

// Checked in order; the first matching NAICS prefix wins.
export const BUSINESS_CATEGORIES = Object.freeze([
  { slug: "food-drink", label: "Food and drink", prefixes: ["722", "312"] },
  { slug: "retail", label: "Retail", prefixes: ["44", "45"] },
  { slug: "personal-repair", label: "Personal and repair services", prefixes: ["81"] },
  { slug: "health-care", label: "Health care", prefixes: ["62"] },
  { slug: "construction", label: "Construction", prefixes: ["23"] },
  { slug: "real-estate-lodging", label: "Real estate and lodging", prefixes: ["53", "721"] },
  { slug: "professional-tech", label: "Professional and tech", prefixes: ["51", "52", "54", "55"] },
  { slug: "business-support", label: "Business support", prefixes: ["56"] },
  { slug: "arts-education", label: "Arts, fitness and education", prefixes: ["61", "71"] },
  { slug: "other", label: "Other", prefixes: [""] },
]);

export const BUSINESS_NEIGHBORHOODS = Object.freeze(
  NEIGHBORHOOD_BOUNDS.map(([name]) => name)
    .sort((a, b) => a.localeCompare(b))
    .map((name) => Object.freeze({ slug: makeSlug(name), name })),
);

export function businessCategory(naics) {
  const code = String(naics || "").trim();
  return BUSINESS_CATEGORIES.find(({ prefixes }) => prefixes.some((prefix) => code.startsWith(prefix))).slug;
}

const categoryLabel = (slug) => BUSINESS_CATEGORIES.find((item) => item.slug === slug)?.label || "Other";

export function locationNumber(account) {
  const text = String(account || "").trim();
  return /^\d{16}$/.test(text) ? Number(text.slice(9)) : null;
}

/** Spellings of a license address to look for in the city's address file. */
export function addressCandidates(address) {
  const full = String(address || "").toUpperCase().replace(/\s+/g, " ").trim()
    .replace(/\bMARTIN LUTHER KING\b/, "M L KING")
    .replace(/\bALY\b/, "AL");
  const street = full.replace(/\s*(#|,|\b(APT|UNIT|STE|SUITE|FL|FLOOR|BLDG|RM|ROOM)\b).*$/, "").trim();
  if (!/^\d/.test(street)) return [];
  // "9212 FREMONT AVE N # B" is "9212B FREMONT AVE N" in the address file.
  const letter = full.match(/(?:#|\bAPT|\bUNIT|\bSTE)\s*([A-Z])$/)?.[1];
  return letter ? [street, street.replace(/^(\d+)/, `$1${letter}`)] : [street];
}

async function fetchJson(url, params, { fetchImpl, wait, headers = {} }) {
  let failure;
  for (let attempt = 0; attempt < FETCH_ATTEMPTS; attempt += 1) {
    if (attempt) await wait(1000 * 2 ** attempt);
    try {
      const response = await fetchImpl(`${url}?${new URLSearchParams(params)}`, {
        headers: { Accept: "application/json", ...headers },
      });
      if (!response.ok) throw new Error(`${new URL(url).hostname} answered HTTP ${response.status}`);
      const body = await response.json();
      // ArcGIS reports query errors with HTTP 200.
      if (body?.error) throw new Error(`${new URL(url).hostname}: ${body.error.message || "query failed"}`);
      return body;
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

async function locateAddresses(addresses, options) {
  const wanted = [...new Set(addresses.flatMap(addressCandidates))];
  const points = new Map();
  for (let i = 0; i < wanted.length; i += ADDRESSES_PER_QUERY) {
    const quoted = wanted.slice(i, i + ADDRESSES_PER_QUERY).map((item) => `'${item.replaceAll("'", "''")}'`);
    const body = await fetchJson(ADDRESS_URL, {
      where: `MAF_ADDRESS IN (${quoted.join(",")})`,
      outFields: "MAF_ADDRESS",
      outSR: "4326",
      f: "json",
    }, options);
    if (!Array.isArray(body?.features)) throw new Error("Seattle address file did not return a list");
    for (const { attributes, geometry } of body.features) {
      if (geometry) points.set(String(attributes.MAF_ADDRESS).trim(), geometry);
    }
  }
  return (address) => {
    const point = addressCandidates(address).map((item) => points.get(item)).find(Boolean);
    const name = point ? detectNeighborhood(point.y, point.x) : null;
    return BUSINESS_NEIGHBORHOODS.some((item) => item.name === name) ? name : null;
  };
}

const INSERT_COLUMNS = [
  "account_number", "location_number", "legal_name", "trade_name", "ownership_type", "naics_code", "naics_description",
  "category", "start_date", "street_address", "zip", "phone", "neighborhood", "first_seen_on",
];

function isoDay(value) {
  const match = String(value || "").match(/^(\d{4})(\d{2})(\d{2})$/);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

const text = (value) => String(value ?? "").replace(/\s+/g, " ").trim() || null;

/**
 * Bring business_licenses up to date. Every read finishes before the one
 * transaction that writes, so a failed run changes nothing and the next one
 * starts over (a half-written baseline would make the rest look new).
 */
export async function importNewBusinesses(env, {
  fetchImpl = fetch,
  now = Date.now(),
  wait = (ms) => new Promise((done) => setTimeout(done, ms)),
} = {}) {
  const options = {
    fetchImpl: (...args) => fetchImpl(...args),
    wait,
  };
  const today = new Date(now).toISOString().slice(0, 10);
  const stored = await env.DB.prepare(
    "SELECT MIN(location_number) AS lowest, MAX(location_number) AS highest, MAX(created_at) AS newest FROM business_licenses",
  ).first();
  const baseline = !stored?.highest;
  const floor = baseline ? 0 : Number(stored.highest) - LOCATION_OVERLAP;

  const above = (location) => `${FEED_FILTER} AND ${LOCATION_SQL} > '${String(location).padStart(7, "0")}'`;
  const feedOptions = { ...options, headers: env.SOCRATA_APP_TOKEN ? { "X-App-Token": env.SOCRATA_APP_TOKEN } : {} };

  const feed = await fetchJson(FEED_URL, {
    $where: baseline ? FEED_FILTER : above(floor),
    $order: `${LOCATION_SQL} DESC`,
    $limit: String(baseline ? BASELINE_ROWS : FEED_LIMIT),
  }, feedOptions);
  if (!Array.isArray(feed)) throw new Error("Seattle business license feed did not return a list");
  if (feed.length >= FEED_LIMIT) throw new Error(`Seattle business license feed returned ${feed.length} rows; numbering may have changed`);
  const listed = new Map();
  for (const row of feed) {
    if (locationNumber(row.city_account_number) && text(row.business_legal_name)) listed.set(row.city_account_number, row);
  }
  if (!listed.size || listed.size < feed.length * 0.9) {
    throw new Error(`Seattle business license feed: ${listed.size} of ${feed.length} rows usable; nothing written`);
  }

  // Every stored account is checked for closure, however long ago it was added.
  const active = new Set(listed.keys());
  if (!baseline) {
    const accounts = await fetchJson(FEED_URL, {
      $select: "city_account_number",
      $where: above(Number(stored.lowest) - 1),
      $limit: String(ACTIVE_LIMIT),
    }, feedOptions);
    if (!Array.isArray(accounts) || accounts.length >= ACTIVE_LIMIT) {
      throw new Error("Seattle business license feed did not return a complete account list");
    }
    for (const row of accounts) active.add(row.city_account_number);
  }

  const { results: known } = await env.DB.prepare("SELECT account_number, closed_on FROM business_licenses").all();
  const knownAccounts = new Set(known.map((row) => row.account_number));
  const open = known.filter((row) => !row.closed_on);
  const closed = open.filter((row) => !active.has(row.account_number));
  const reopened = known.filter((row) => row.closed_on && active.has(row.account_number));
  if (closed.length > Math.max(20, open.length * 0.2)) {
    throw new Error(`Seattle business license feed dropped ${closed.length} of ${open.length} accounts; nothing written`);
  }

  // Oldest first, so ids follow the order the city opened the accounts.
  const added = [...listed.values()]
    .filter((row) => !knownAccounts.has(row.city_account_number))
    .sort((a, b) => locationNumber(a.city_account_number) - locationNumber(b.city_account_number));
  if (!added.length && now - Date.parse(`${String(stored.newest).replace(" ", "T")}Z`) > STALL_DAYS * 86400000) {
    throw new Error(`Seattle business license feed has added no account since ${stored.newest}`);
  }
  const neighborhoodOf = await locateAddresses(added.map((row) => row.street_address), options);

  const rows = added.map((row) => ({
    account_number: row.city_account_number,
    location_number: locationNumber(row.city_account_number),
    legal_name: text(row.business_legal_name),
    trade_name: text(row.trade_name),
    ownership_type: text(row.ownership_type),
    naics_code: text(row.naics_code),
    naics_description: text(row.naics_description),
    category: businessCategory(row.naics_code),
    start_date: isoDay(row.license_start_date),
    street_address: text(row.street_address),
    zip: text(row.zip)?.slice(0, 5) || null,
    phone: text(row.business_phone),
    neighborhood: neighborhoodOf(row.street_address),
    first_seen_on: baseline ? null : today,
  }));
  const accountList = (items) => JSON.stringify(items.map((row) => row.account_number));
  // JSON parameters keep this to three statements in one transaction, whatever
  // the row count.
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO business_licenses (${INSERT_COLUMNS.join(", ")})
      SELECT ${INSERT_COLUMNS.map((column) => `json_extract(value, '$.${column}')`).join(", ")}
      FROM json_each(?) ORDER BY key`).bind(JSON.stringify(rows)),
    env.DB.prepare("UPDATE business_licenses SET closed_on = ? WHERE account_number IN (SELECT value FROM json_each(?))")
      .bind(today, accountList(closed)),
    env.DB.prepare("UPDATE business_licenses SET closed_on = NULL WHERE account_number IN (SELECT value FROM json_each(?))")
      .bind(accountList(reopened)),
  ]);
  return { baseline, added: added.length, closed: closed.length, reopened: reopened.length };
}

// --- Filters, shared by the page and the email sign-up ----------------------

/** Unknown values are dropped, so a filter is always one the page offers. */
export function parseBusinessFilter(neighborhood, category) {
  return {
    neighborhood: BUSINESS_NEIGHBORHOODS.find((item) => item.slug === neighborhood) || null,
    category: BUSINESS_CATEGORIES.find((item) => item.slug === category) || null,
  };
}

/** The watchlists.entity_value for a filter: "ballard:retail", "all:all". */
export function businessFilterValue({ neighborhood, category }) {
  return `${neighborhood?.slug || "all"}:${category?.slug || "all"}`;
}

/** The filter behind an entity_value, or null when the value is not valid. */
export function businessFilterFromValue(value) {
  const [neighborhood, category] = String(value || "").split(":");
  const filter = parseBusinessFilter(neighborhood, category);
  return businessFilterValue(filter) === value ? filter : null;
}

export function businessFilterLabel({ neighborhood, category }) {
  const kind = category ? ` (${category.label.toLowerCase()})` : "";
  return `new businesses in ${neighborhood?.name || "Seattle"}${kind}`;
}

export function businessFilterPath({ neighborhood, category }, page = 1) {
  const params = new URLSearchParams();
  if (neighborhood) params.set("neighborhood", neighborhood.slug);
  if (category) params.set("category", category.slug);
  if (page > 1) params.set("page", String(page));
  const query = params.toString();
  return `/new-businesses${query ? `?${query}` : ""}`;
}

const FILTER_SQL = "closed_on IS NULL AND (?1 IS NULL OR neighborhood = ?1) AND (?2 IS NULL OR category = ?2)";
const filterBinds = ({ neighborhood, category }) => [neighborhood?.name || null, category?.slug || null];

// --- Page -------------------------------------------------------------------

export async function hasBusinessRows(env) {
  return Boolean(await env.DB.prepare("SELECT 1 AS found FROM business_licenses LIMIT 1").first());
}

export async function getBusinessPage(env, filter, page) {
  const binds = filterBinds(filter);
  const [totals, list, categories, neighborhoods] = await Promise.all([
    env.DB.prepare(`SELECT
        (SELECT date(MIN(created_at)) FROM business_licenses) AS tracking_since,
        (SELECT COUNT(*) FROM business_licenses WHERE ${FILTER_SQL}) AS total,
        (SELECT COUNT(*) FROM business_licenses WHERE ${FILTER_SQL} AND first_seen_on > date('now', '-7 days')) AS week`).bind(...binds).all(),
    env.DB.prepare(`SELECT legal_name, trade_name, naics_description, category, start_date, neighborhood, first_seen_on
      FROM business_licenses WHERE ${FILTER_SQL}
      ORDER BY location_number DESC LIMIT ${PAGE_SIZE} OFFSET ?3`).bind(...binds, (page - 1) * PAGE_SIZE).all(),
    env.DB.prepare(`SELECT category AS name, COUNT(*) AS n FROM business_licenses WHERE ${FILTER_SQL}
      GROUP BY category ORDER BY n DESC, name`).bind(...binds).all(),
    env.DB.prepare(`SELECT neighborhood AS name, COUNT(*) AS n FROM business_licenses WHERE ${FILTER_SQL} AND neighborhood IS NOT NULL
      GROUP BY neighborhood ORDER BY n DESC, name LIMIT 10`).bind(...binds).all(),
  ]);
  return {
    ...totals.results[0],
    businesses: list.results,
    categories: categories.results,
    neighborhoods: neighborhoods.results,
  };
}

const businessName = (row) => displayName(row.trade_name || row.legal_name);
const dayLabel = (value) => (value ? formatCalendarDate(value) : "Not listed");

export function renderBusinessPageBody({ filter, page, data, signupCard, now = Date.now() }) {
  const options = (items, selected) => items
    .map(({ slug, label, name }) => `<option value="${slug}"${selected?.slug === slug ? " selected" : ""}>${escapeHtml(label || name)}</option>`)
    .join("");
  const totalPages = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
  const rows = data.businesses.map((row) => `<tr>
        <td><strong>${escapeHtml(businessName(row))}</strong><br><span style="color:var(--text-muted);">${escapeHtml(row.naics_description || categoryLabel(row.category))}</span></td>
        <td>${row.neighborhood ? escapeHtml(row.neighborhood) : "Not mapped"}</td>
        <td style="white-space:nowrap;">${row.first_seen_on ? dayLabel(row.first_seen_on) : `Before ${dayLabel(data.tracking_since)}`}</td>
        <td style="white-space:nowrap;">${dayLabel(row.start_date)}</td>
      </tr>`).join("");
  const counts = (items) => `<ul class="ent-list">${items
    .map(({ href, label, n }) => `<li style="display:flex;justify-content:space-between;gap:1rem;"><a class="ent-link" href="${escapeHtml(href)}">${escapeHtml(label)}</a><span>${n}</span></li>`)
    .join("")}</ul>`;
  const byCategory = counts(data.categories.map(({ name, n }) => ({
    href: businessFilterPath({ ...filter, category: BUSINESS_CATEGORIES.find((item) => item.slug === name) }),
    label: categoryLabel(name),
    n,
  })));
  const byNeighborhood = counts(data.neighborhoods.map(({ name, n }) => ({
    href: businessFilterPath({ ...filter, neighborhood: BUSINESS_NEIGHBORHOODS.find((item) => item.name === name) }),
    label: name,
    n,
  })));
  // A 7-day count means nothing until the import has run for 7 days.
  const tracked = now - Date.parse(`${data.tracking_since}T00:00:00Z`) >= 7 * 86400000;
  const summary = tracked
    ? `${data.week} added in the last 7 days.`
    : `Daily tracking began ${dayLabel(data.tracking_since)}.`;
  const pager = totalPages > 1 ? `<nav aria-label="Pages" style="display:flex;gap:1rem;align-items:center;margin-top:1rem;">
        ${page > 1 ? `<a class="ent-link" href="${escapeHtml(businessFilterPath(filter, page - 1))}">Newer</a>` : ""}
        <span style="color:var(--text-muted);">Page ${page} of ${totalPages}</span>
        ${page < totalPages ? `<a class="ent-link" href="${escapeHtml(businessFilterPath(filter, page + 1))}">Older</a>` : ""}
      </nav>` : "";
  const heading = businessFilterLabel(filter);

  return `<div class="ent-hero">
      <div class="ent-kicker">Business licenses</div>
      <h1>${escapeHtml(heading[0].toUpperCase() + heading.slice(1))}</h1>
      <p style="color:var(--text-muted);max-width:68ch;margin:0;">The latest companies to get a City of Seattle business license, newest first. ${escapeHtml(summary)} <a class="ent-link" href="#entity-watchlist">Get it by email every Monday</a></p>
    </div>
    <form method="get" action="/new-businesses" class="hub-filters">
      <label>Neighborhood<select name="neighborhood"><option value="">All of Seattle</option>${options(BUSINESS_NEIGHBORHOODS, filter.neighborhood)}</select></label>
      <label>Type<select name="category"><option value="">All types</option>${options(BUSINESS_CATEGORIES, filter.category)}</select></label>
      <button type="submit">Apply filters</button>
      <a class="ent-link" href="/new-businesses">Clear filters</a>
    </form>
    <div class="ent-grid">
      <div>
        <section class="bs-card">
          <h2>${Number(data.total).toLocaleString("en-US")} ${data.total === 1 ? "business" : "businesses"}</h2>
          ${rows
            ? `<div class="table-scroll" role="region" aria-label="Newly licensed businesses" tabindex="0"><table class="ent"><thead><tr><th>Business</th><th>Neighborhood</th><th>Added to city list</th><th>License start</th></tr></thead><tbody>${rows}</tbody></table></div>${pager}`
            : `<p style="margin:0;">No businesses match these filters. <a class="ent-link" href="/new-businesses">Show all of Seattle</a></p>`}
        </section>
        <section class="bs-card">
          <h2>About this list</h2>
          <p>Source: the City of Seattle's <a class="ent-link" href="${BUSINESS_FEED_PAGE}" rel="external">active business license table</a>, read daily. &ldquo;Added to city list&rdquo; is the day an account first appeared there. The license start date can be much earlier or in the future, so it does not decide what is new.</p>
          <p style="margin:0;">Sole proprietors and general partnerships are left out, and so are businesses based outside Seattle. A new license can be a new branch or a change of owner, not only a new company. Neighborhoods are approximate.</p>
        </section>
      </div>
      <div>
        ${signupCard}
        ${data.categories.length ? `<section class="bs-card"><h3>By type</h3>${byCategory}</section>` : ""}
        ${data.neighborhoods.length ? `<section class="bs-card"><h3>Top neighborhoods</h3>${byNeighborhood}</section>` : ""}
      </div>
    </div>`;
}

// --- Monday email -----------------------------------------------------------

function phoneLabel(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  return digits.length === 10 ? `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}` : "";
}

export function buildBusinessDigestEmail({ baseUrl, filter, businesses, unsubscribeUrl, blockAllUrl }) {
  const label = businessFilterLabel(filter);
  const subject = `${businesses.length} ${businesses.length === 1 ? label.replace("businesses", "business") : label}`;
  const pageUrl = `${baseUrl}${businessFilterPath(filter)}`;
  const items = businesses.map((row) => ({
    name: businessName(row),
    kind: row.naics_description || categoryLabel(row.category),
    contact: [displayName(row.street_address), row.neighborhood, phoneLabel(row.phone)].filter(Boolean).join(", "),
    start: `License start: ${dayLabel(row.start_date)}`,
  }));
  const note = "From the City of Seattle's active business license table. Sole proprietors are left out.";
  return {
    subject,
    text: [
      `${subject}, added to the city's list since your last email.`,
      "",
      ...items.flatMap((item) => [item.name, item.kind, item.contact, item.start, ""]),
      note,
      `See the full list: ${pageUrl}`,
      `Unsubscribe from this list: ${unsubscribeUrl}`,
      `Stop all Building Seattle emails: ${blockAllUrl}`,
    ].join("\n"),
    html: `
    <h1>${escapeHtml(subject)}</h1>
    <p>Added to the city's list since your last email:</p>
    <ul>${items.map((item) => `<li style="margin-bottom:0.75rem;"><strong>${escapeHtml(item.name)}</strong><br>${escapeHtml(item.kind)}<br>${escapeHtml(item.contact)}<br><span style="color:#555;font-size:0.9em;">${escapeHtml(item.start)}</span></li>`).join("")}</ul>
    <p>${escapeHtml(note)} <a href="${escapeHtml(pageUrl)}">See the full list</a></p>
    <p style="color:#666;font-size:0.9em;">
      <a href="${escapeHtml(unsubscribeUrl)}">Unsubscribe from this list</a> &middot;
      <a href="${escapeHtml(blockAllUrl)}">Stop all Building Seattle emails</a>
    </p>`,
  };
}

/** The Monday (UTC) on or before `now`, as a D1 timestamp. */
export function weekStart(now) {
  const day = new Date(now);
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return `${day.toISOString().slice(0, 10)} 00:00:00`;
}

/**
 * Email each `new_businesses` watchlist once a week. Runs after every daily
 * import but picks only watchlists not handled since Monday, so a Monday
 * failure is retried on Tuesday. A list with nothing new gets no email.
 */
export async function sendBusinessDigests(env, { from, baseUrl, now = Date.now(), limit = 500 }) {
  const outcome = { sent: 0, failed: 0, skipped: 0 };
  if (!env.EMAIL) {
    logWarn("business_digest_skipped", { reason: "email_binding_unavailable" });
    return outcome;
  }
  const { results: watchlists } = await env.DB.prepare(`
    SELECT id, email, entity_value, unsubscribe_token, last_notified_business_id
    FROM watchlists w
    WHERE w.entity_type = 'new_businesses' AND w.status = 'active'
      AND w.confirmed_at IS NOT NULL AND w.unsubscribe_token IS NOT NULL
      AND COALESCE(w.last_checked_at, w.confirmed_at) < ?
      AND NOT EXISTS (SELECT 1 FROM alert_email_suppressions x WHERE x.email = lower(w.email))
    ORDER BY w.id LIMIT ?
  `).bind(weekStart(now), limit).all();

  for (const watchlist of watchlists) {
    const filter = businessFilterFromValue(watchlist.entity_value);
    const { results: businesses } = filter
      ? await env.DB.prepare(`SELECT * FROM business_licenses
          WHERE ${FILTER_SQL} AND first_seen_on IS NOT NULL AND id > ?3
          ORDER BY id LIMIT ${DIGEST_LIMIT}`)
        .bind(...filterBinds(filter), Number(watchlist.last_notified_business_id) || 0).all()
      : { results: [] };
    if (businesses.length) {
      const unsubscribeUrl = `${baseUrl}/watchlists/unsubscribe?token=${encodeURIComponent(watchlist.unsubscribe_token)}`;
      const message = buildBusinessDigestEmail({
        baseUrl, filter, businesses, unsubscribeUrl, blockAllUrl: `${unsubscribeUrl}&scope=all`,
      });
      try {
        await env.EMAIL.send({
          from,
          to: watchlist.email,
          ...message,
          headers: {
            "List-Unsubscribe": `<${unsubscribeUrl}>`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          },
        });
      } catch (error) {
        outcome.failed += 1;
        logError("business_digest_failed", error, { watchlist_id: watchlist.id });
        continue;
      }
    }
    await env.DB.prepare(`UPDATE watchlists SET
        last_checked_at = datetime('now'),
        last_briefed_at = CASE WHEN ?1 THEN datetime('now') ELSE last_briefed_at END,
        last_notified_business_id = COALESCE(?2, last_notified_business_id)
      WHERE id = ?3`)
      .bind(businesses.length ? 1 : 0, businesses.at(-1)?.id ?? null, watchlist.id).run();
    outcome[businesses.length ? "sent" : "skipped"] += 1;
  }
  return outcome;
}
