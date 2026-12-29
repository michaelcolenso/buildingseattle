import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import worker, { sendPendingWatchlistDigests } from "../worker.js";
import {
  addressCandidates, BUSINESS_IMPORT_CRON, businessCategory, businessFilterFromValue, importNewBusinesses,
  LOCATION_OVERLAP, locationNumber, sendBusinessDigests, weekStart,
} from "../new_businesses.js";

const DAY = 86400000;
const MONDAY = Date.parse("2027-01-04T19:10:00Z");
const account = (location, business = 900000) => `${String(business).padStart(9, "0")}${String(location).padStart(7, "0")}`;
const license = (location, extra = {}) => ({
  city_account_number: account(location),
  business_legal_name: `COMPANY ${location} LLC`,
  trade_name: `SHOP ${location}`,
  ownership_type: "LLC - Single Member",
  naics_code: "722511",
  naics_description: "Full-Service Restaurants",
  license_start_date: "20270101",
  street_address: "100 MAIN ST # 5",
  zip: "98107-1234",
  business_phone: "2065550100",
  ...extra,
});

function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const wrap = (sql, binds = []) => ({
    bind: (...params) => wrap(sql, params),
    all: async () => ({ results: db.prepare(sql).all(...binds) }),
    first: async () => db.prepare(sql).get(...binds) ?? null,
    run: async () => ({ success: true, meta: db.prepare(sql).run(...binds) }),
  });
  const emails = [];
  const env = {
    DB: {
      prepare: (sql) => wrap(sql),
      // One transaction per batch, like D1. `failBatch` counts down to a failure.
      batch: async (list) => {
        if (env.failBatch && (env.failBatch -= 1) === 0) throw new Error("D1_ERROR: batch failed");
        const results = [];
        for (const item of list) results.push(await item.all());
        return results;
      },
    },
    EMAIL: { send: async (message) => { emails.push(message); } },
  };
  // `feed` is what the city lists; the $where bound is applied like Socrata would.
  const source = { feed: [], addresses: { "100 MAIN ST": { x: -122.38, y: 47.67 } }, addressStatus: 200, requests: [] };
  const fetchImpl = async (input) => {
    const url = new URL(input);
    source.requests.push(url);
    if (url.hostname === "data.seattle.gov") {
      const floor = Number(url.searchParams.get("$where").match(/> '(\d{7})'/)?.[1] || 0);
      return Response.json(source.feed.filter((row) => Number(row.city_account_number.slice(9)) > floor));
    }
    const names = [...url.searchParams.get("where").matchAll(/'([^']*)'/g)].map((match) => match[1]);
    return new Response(JSON.stringify({
      features: names.filter((name) => source.addresses[name])
        .map((name) => ({ attributes: { MAF_ADDRESS: name }, geometry: source.addresses[name] })),
    }), { status: source.addressStatus });
  };
  const run = (now) => importNewBusinesses(env, { fetchImpl, now, wait: async () => {} });
  const rows = () => db.prepare("SELECT * FROM business_licenses ORDER BY id").all();
  return { db, env, emails, source, run, rows };
}

async function seeded() {
  const f = fixture();
  f.source.feed = Array.from({ length: 30 }, (_, i) => license(810000 + i));
  await f.run(MONDAY - 7 * DAY);
  return f;
}

test("the first import is a baseline: nothing in it is called new", async () => {
  const f = await seeded();
  const rows = f.rows();
  assert.equal(rows.length, 30);
  assert.ok(rows.every((row) => row.first_seen_on === null));
  assert.equal(rows[0].neighborhood, "Ballard");
  assert.equal(rows[0].category, "food-drink");
  assert.equal(rows[0].start_date, "2027-01-01");
  assert.equal(rows[0].zip, "98107");
  const where = f.source.requests[0].searchParams.get("$where");
  assert.match(where, /not in \('Sole proprietorship','General Partnership'\)/);
});

test("a later import adds only unseen accounts, including one slightly out of order", async () => {
  const f = await seeded();
  f.source.feed = f.source.feed.filter((row) => row.city_account_number !== account(810010));
  f.source.feed.push(license(810500), license(809700), license(700000));
  assert.deepEqual(await f.run(MONDAY - DAY), { baseline: false, added: 2, closed: 1, reopened: 0 });
  const added = f.rows().filter((row) => row.first_seen_on);
  // 700000 is an old account that became active again, not a new business.
  assert.deepEqual(added.map((row) => row.location_number), [809700, 810500]);
  assert.equal(added[0].first_seen_on, "2027-01-03");
  assert.ok(LOCATION_OVERLAP > 341);

  f.source.feed.push(license(810010));
  assert.deepEqual(await f.run(MONDAY), { baseline: false, added: 0, closed: 0, reopened: 1 });
  assert.equal(f.rows().find((row) => row.location_number === 810010).first_seen_on, null);
});

test("a first import that fails part-way leaves nothing behind to be called new later", async () => {
  for (const failBatch of [1, 2]) {
    const f = fixture();
    f.source.feed = Array.from({ length: 250 }, (_, i) => license(810000 + i));
    f.env.failBatch = failBatch;
    await f.run(MONDAY - DAY).catch(() => {});
    f.env.failBatch = 0;
    await f.run(MONDAY);
    assert.equal(f.rows().length, 250);
    assert.equal(f.rows().filter((row) => row.first_seen_on).length, 0);
  }
});

test("an account that closes long after it was added is still marked closed", async () => {
  const f = await seeded();
  f.source.feed.push(license(810000 + LOCATION_OVERLAP * 3));
  await f.run(MONDAY - DAY);
  f.source.feed = f.source.feed.filter((row) => row.city_account_number !== account(810005));
  assert.equal((await f.run(MONDAY)).closed, 1);
  assert.equal(f.rows().find((row) => row.location_number === 810005).closed_on, "2027-01-04");
  assert.equal((await f.run(MONDAY + DAY)).closed, 0);
});

test("a broken source writes nothing", async () => {
  const f = await seeded();
  const before = JSON.stringify(f.rows());
  const full = f.source.feed;

  f.source.feed = [];
  await assert.rejects(f.run(MONDAY), /0 of 0 rows usable/);
  f.source.feed = [license(810900)];
  await assert.rejects(f.run(MONDAY), /dropped 30 of 30/);
  f.source.feed = [...full, license(810900)];
  f.source.addressStatus = 500;
  await assert.rejects(f.run(MONDAY), /HTTP 500/);
  assert.equal(JSON.stringify(f.rows()), before);
});

test("a feed that stops gaining accounts fails instead of looking healthy", async () => {
  const f = await seeded();
  f.db.exec("UPDATE business_licenses SET created_at = '2026-12-28 19:10:00'");
  await f.run(MONDAY);
  await assert.rejects(f.run(MONDAY + 5 * DAY), /added no account since/);
});

test("address, account and category helpers", () => {
  assert.deepEqual(addressCandidates("9212 Fremont Ave N # B"), ["9212 FREMONT AVE N", "9212B FREMONT AVE N"]);
  assert.deepEqual(addressCandidates("2921 MARTIN LUTHER KING JR WAY S"), ["2921 M L KING JR WAY S"]);
  assert.deepEqual(addressCandidates("7324 FLORA AVE S STE 504"), ["7324 FLORA AVE S"]);
  assert.deepEqual(addressCandidates("PO BOX 16064"), []);
  assert.equal(locationNumber("0008976290815634"), 815634);
  assert.equal(locationNumber("123"), null);
  assert.deepEqual(["722511", "721199", "812112", "561720", "111", ""].map(businessCategory),
    ["food-drink", "real-estate-lodging", "personal-repair", "business-support", "other", "other"]);
  assert.equal(businessFilterFromValue("ballard:nope"), null);
  assert.equal(businessFilterFromValue("ballard:retail").neighborhood.name, "Ballard");
  assert.equal(weekStart(MONDAY), "2027-01-04 00:00:00");
  assert.equal(weekStart(MONDAY - DAY), "2026-12-28 00:00:00");
});

function get(f, path) {
  return worker.fetch(new Request(`https://buildingseattle.com${path}`), f.env, { waitUntil() {} });
}

test("GET /new-businesses lists, filters and escapes, and shows no phone or street address", async () => {
  const f = await seeded();
  f.source.feed.push(license(810500, { trade_name: "<script>alert(1)</script>", naics_code: "445110", street_address: "9 NOWHERE ST" }));
  await f.run(MONDAY);

  const res = await get(f, "/new-businesses");
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.match(html, /<meta name="robots" content="index,follow/);
  assert.match(html, /31 businesses/);
  assert.match(html, /data-entity-value="all:all"/);
  assert.match(html, /Not mapped/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /555-?0100|100 MAIN|100 Main/);

  const filtered = await (await get(f, "/new-businesses?neighborhood=ballard&category=food-drink")).text();
  assert.match(filtered, /New businesses in Ballard \(food and drink\)/);
  assert.match(filtered, /30 businesses/);
  assert.match(filtered, /content="noindex,follow"/);
  assert.match(filtered, /data-entity-value="ballard:food-drink"/);
  assert.match(await (await get(f, "/new-businesses?category=construction")).text(), /No businesses match/);
  assert.match(await (await get(f, "/sitemaps/static.xml")).text(), /\/new-businesses</);
});

test("before the first import the page is noindex and out of the sitemap; without the table it is a 503", async () => {
  const f = fixture();
  const res = await get(f, "/new-businesses");
  assert.equal(res.status, 200);
  assert.match(await res.text(), /content="noindex,follow"/);
  assert.doesNotMatch(await (await get(f, "/sitemaps/static.xml")).text(), /new-businesses/);
  f.db.exec("DROP TABLE business_licenses");
  assert.equal((await get(f, "/new-businesses")).status, 503);
});

test("sign up, confirm, get one Monday email, unsubscribe", async () => {
  const f = await seeded();
  const subscribe = (entity_value) => worker.fetch(new Request("https://buildingseattle.com/watchlists/subscribe", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://buildingseattle.com", "CF-Connecting-IP": "192.0.2.1" },
    body: JSON.stringify({ email: "buyer@example.com", entity_type: "new_businesses", entity_value }),
  }), f.env, { waitUntil() {} });
  assert.equal((await subscribe("atlantis:retail")).status, 404);
  assert.equal((await subscribe("ballard:food-drink")).status, 202);
  assert.match(f.emails[0].text, /one email a week, on Mondays/);
  assert.doesNotMatch(f.emails[0].text, /permit/i);

  const token = f.emails[0].text.match(/confirm\?token=(\S+)/)[1];
  const confirmed = await worker.fetch(new Request("https://buildingseattle.com/watchlists/confirm", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://buildingseattle.com" },
    body: `token=${token}`,
  }), f.env, { waitUntil() {} });
  assert.equal(confirmed.status, 200);
  f.db.exec("UPDATE watchlists SET confirmed_at = '2026-12-30 00:00:00'");
  f.emails.length = 0;

  f.source.feed.push(license(810500), license(810501, { naics_code: "445110" }));
  await f.run(MONDAY);
  const send = (now) => sendBusinessDigests(f.env, { from: "alerts@buildingseattle.com", baseUrl: "https://buildingseattle.com", now });
  // The daily permit digest must leave this watchlist alone.
  await sendPendingWatchlistDigests(f.env);
  assert.equal(f.emails.length, 0);

  // Not due on Sunday (the week began before the sign-up); due on Monday.
  assert.equal((await send(MONDAY - DAY)).sent, 0);
  f.env.EMAIL.send = async () => { throw new Error("mail down"); };
  assert.equal((await send(MONDAY)).failed, 1);
  f.env.EMAIL.send = async (message) => { f.emails.push(message); };
  assert.equal((await send(MONDAY + DAY)).sent, 1);
  assert.equal(f.emails[0].subject, "1 new business in Ballard (food and drink)");
  assert.match(f.emails[0].text, /Shop 810500/);
  assert.match(f.emails[0].text, /206-555-0100/);
  assert.doesNotMatch(f.emails[0].text, /810501|Shop 810000/);
  assert.match(f.emails[0].headers["List-Unsubscribe"], /unsubscribe\?token=/);

  // Handled this week: no second email.
  f.db.exec("UPDATE watchlists SET last_checked_at = '2027-01-05 19:10:00'");
  assert.deepEqual(await send(MONDAY + 2 * DAY), { sent: 0, failed: 0, skipped: 0 });
  // Nothing new next week: no email, and not retried daily.
  assert.equal((await send(MONDAY + 7 * DAY)).skipped, 1);

  f.db.exec("INSERT INTO alert_email_suppressions (email, reason) VALUES ('buyer@example.com', 'user_request')");
  f.db.exec("UPDATE watchlists SET last_checked_at = NULL");
  assert.deepEqual(await send(MONDAY + 14 * DAY), { sent: 0, failed: 0, skipped: 0 });
});

test("the import cron is registered in wrangler.toml", () => {
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  assert.ok(toml.includes(`"${BUSINESS_IMPORT_CRON}"`));
});

test("/api/stats reports the last good import, and 'never' while every run has failed", async () => {
  const f = fixture();
  const log = (type, status, end) => f.db.prepare(
    "INSERT INTO ingest_logs (run_type, source, status, start_time, end_time) VALUES (?, 'x', ?, ?, ?)").run(type, status, end, end);
  const reported = async () => (await (await get(f, "/api/stats")).json()).last_business_import_at;
  log("scheduled", "success", "2027-01-04 13:05:00");
  assert.equal(await reported(), null);
  log("business_licenses", "error", "2027-01-04 19:10:05");
  assert.equal(await reported(), "never");
  log("business_licenses", "success", "2027-01-05 19:10:05");
  assert.equal(await reported(), "2027-01-05 19:10:05");
});
