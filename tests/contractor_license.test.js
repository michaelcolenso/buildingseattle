import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

import worker from "../worker.js";
import { bondLabel, currentCredentials, LICENSE_REFRESH_CRON, pickCurrentInsurance, refreshContractorLicenses, withCurrentCredentials } from "../contractor_license.js";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const row = (extra) => ({
  license_status: "SUSPENDED", insurance_amount: 1000000, insurance_expires_date: "2027-10-01",
  bonding_capacity: "$30,000", license_checked_at: "2026-12-21 15:20:00", ...extra,
});

test("L&I facts are published only while recently checked", () => {
  assert.equal(currentCredentials(row(), NOW).status, "SUSPENDED");
  for (const license_checked_at of [null, undefined, "", "junk", "2026-12-18 11:00:00"]) {
    const facts = currentCredentials(row({ license_checked_at }), NOW);
    assert.deepEqual([facts.fresh, facts.status, facts.insuranceAmount, facts.bond], [false, null, null, null], String(license_checked_at));
  }
  // A lapsed policy date is left out rather than shown as proof of a lapse.
  const lapsed = currentCredentials(row({ insurance_expires_date: "2026-07-05" }), NOW);
  assert.deepEqual([lapsed.insuranceAmount, lapsed.insuranceExpires], [null, null]);
  assert.equal(withCurrentCredentials(row({ license_checked_at: null }), NOW).license_status, null);
});

function createEnv() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  db.exec(`INSERT INTO contractors (id, name, slug, license_number, license_status, insurance_amount, insurance_expires_date, updated_at) VALUES
      (1, 'DOWNTOWN BUILT INC', 'downtown-built', 'DOWNTB*818BD', 'SUSPENDED', 1000000, '2026-07-01', '2026-06-01 00:00:00'),
      (2, 'UNTOUCHED LLC', 'untouched', 'UNTOUL123AB', 'EXPIRED', NULL, NULL, '2026-06-01 00:00:00');
    INSERT INTO permits (id, permit_number, address, status, contractor_id) VALUES
      (1, 'P-1', '1 MAIN ST', 'active', 1), (2, 'P-2', '2 MAIN ST', 'active', 1), (3, 'P-3', '3 MAIN ST', 'active', 2);`);
  const wrap = (sql, binds = []) => ({
    sql, binds,
    bind: (...next) => wrap(sql, next),
    all: async () => ({ results: db.prepare(sql).all(...binds) }),
    first: async () => db.prepare(sql).get(...binds) ?? null,
    run: async () => ({ meta: db.prepare(sql).run(...binds) }),
  });
  return {
    db,
    env: {
      INGEST_API_TOKEN: "tok",
      DB: { prepare: (sql) => wrap(sql), batch: async (list) => list.map((s) => ({ meta: { changes: Number(db.prepare(s.sql).run(...s.binds).changes) } })) },
    },
  };
}
const ctx = { waitUntil() {} };
// L&I's three datasets, answering only for the licenses it is given.
function lni(general, { insurance = [], bonds = [] } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(decodeURIComponent(String(url).replaceAll("+", " ")));
    const rows = url.includes("m8qx-ubtq") ? general : url.includes("ciwg-agsx") ? insurance : bonds;
    return Response.json(rows);
  };
  return { calls, options: { fetchImpl, wait: async () => {} } };
}
const ACTIVE = { contractorlicensenumber: "DOWNTB*818BD", contractorlicensestatus: "Active" };
const OTHER = { contractorlicensenumber: "UNTOUL123AB", contractorlicensestatus: "EXPIRED" };
const POLICY = { contractorlicensenumber: "DOWNTB*818BD", insuranceamt: "1000000.0000", expirationdate: "2099-10-01T00:00:00.000" };
const BOND = { contractorlicensenumber: "DOWNTB*818BD", bondamt: "30000.0000", bondexpirationdate: "Until Canceled" };
const page = async (env, slug) => (await worker.fetch(new Request(`https://buildingseattle.com/contractor/${slug}`), env, ctx)).text();

test("a stale SUSPENDED label is hidden, then replaced by the refreshed status", async () => {
  const { db, env } = createEnv();
  const before = await page(env, "downtown-built");
  assert.doesNotMatch(before, />SUSPENDED<|July 1, 2026/);
  assert.match(before, /Check current license status with L&amp;I/);
  assert.match(before, /secure\.lni\.wa\.gov\/verify/);

  const full = lni([ACTIVE, OTHER], { insurance: [{ ...POLICY, expirationdate: "2026-07-01T00:00:00.000" }, POLICY], bonds: [BOND] });
  assert.deepEqual(await refreshContractorLicenses(env, full.options), { licenses: 2, checked: 2 });
  assert.equal(full.calls.length, 3);
  assert.match(full.calls[0], /in \('DOWNTB\*818BD','UNTOUL123AB'\)/);
  const after = await page(env, "downtown-built");
  assert.match(after, />ACTIVE</);
  assert.match(after, /through October 1, 2099/);
  assert.match(after, /\$30,000/);
  assert.match(after, /Checked with WA Labor &amp; Industries on /);
  assert.match(await page(env, "untouched"), />EXPIRED</);

  // An unchanged re-check moves the stamp, not updated_at (the sitemap lastmod).
  db.exec("UPDATE contractors SET updated_at = '2026-06-01 00:00:00', license_checked_at = '2026-06-01 00:00:00' WHERE id = 1");
  await refreshContractorLicenses(env, full.options);
  const saved = db.prepare("SELECT * FROM contractors WHERE id = 1").get();
  assert.equal(saved.updated_at, "2026-06-01 00:00:00");
  assert.notEqual(saved.license_checked_at, "2026-06-01 00:00:00");
  // Cleared at L&I means cleared here.
  await refreshContractorLicenses(env, lni([ACTIVE, OTHER]).options);
  assert.equal(db.prepare("SELECT insurance_expires_date e FROM contractors WHERE id = 1").get().e, null);
});

test("a partial or failed L&I answer writes nothing", async () => {
  const { db, env } = createEnv();
  const stamps = () => db.prepare("SELECT COUNT(license_checked_at) n FROM contractors").get().n;
  await assert.rejects(refreshContractorLicenses(env, lni([ACTIVE]).options), /1 of 2 licenses; nothing written/);
  let tries = 0;
  const down = async () => { tries += 1; return new Response("busy", { status: 503 }); };
  await assert.rejects(refreshContractorLicenses(env, { fetchImpl: down, wait: async () => {} }), /HTTP 503/);
  assert.ok(tries >= 3, "retried");
  assert.equal(stamps(), 0);
});

test("the license cron runs the check, logs it, and never starts the permit ingest", async () => {
  const { db, env } = createEnv();
  const original = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => { urls.push(String(url)); return Response.json(String(url).includes("m8qx-ubtq") ? [ACTIVE, OTHER] : []); };
  try {
    const waits = [];
    await worker.scheduled({ cron: LICENSE_REFRESH_CRON }, env, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
  } finally {
    globalThis.fetch = original;
  }
  assert.ok(urls.length && urls.every((url) => url.startsWith("https://data.wa.gov/")));
  const runs = db.prepare("SELECT run_type, status, records_updated FROM ingest_logs").all().map((r) => ({ ...r }));
  assert.deepEqual(runs, [{ run_type: "contractor_license", status: "success", records_updated: 2 }]);
  const stats = await (await worker.fetch(new Request("https://buildingseattle.com/api/stats"), env, ctx)).json();
  assert.equal(stats.last_ingest_at, null, "a license check is not a permit-feed update");
});

test("insurance must be in force and uncancelled; the open bond wins", () => {
  const rows = [
    { expirationdate: "2026-07-01", insuranceamt: "1" },
    { expirationdate: "2028-01-01", canceldate: "2026-11-01", insuranceamt: "2" },
    { expirationdate: "2027-10-01", insuranceamt: "3" },
  ];
  assert.equal(pickCurrentInsurance(rows, "2026-12-22").insuranceamt, "3");
  assert.equal(pickCurrentInsurance(rows.slice(0, 2), "2026-12-22"), null);
  const renewal = { effectivedate: "2027-01-01T00:00:00.000", expirationdate: "2028-01-01", insuranceamt: "4" };
  assert.equal(pickCurrentInsurance([...rows, renewal], "2026-12-22").insuranceamt, "3", "a renewal that has not started is not coverage");
  assert.equal(pickCurrentInsurance([renewal], "2026-12-22"), null);
  assert.equal(pickCurrentInsurance([renewal], "2027-01-01").insuranceamt, "4");
  assert.equal(bondLabel([{ bondamt: "50000", bondexpirationdate: "01/01/2020" }, BOND]), "$30,000");
  assert.equal(bondLabel([]), null);
});

test("/api/contractors never returns stale L&I facts", async () => {
  const { env } = createEnv();
  const rows = await (await worker.fetch(new Request("https://buildingseattle.com/api/contractors"), env, ctx)).json();
  assert.ok(rows.length);
  for (const item of rows) assert.equal(item.license_status, null);
});

test("completion rate waits for enough closed permits", async () => {
  const { db, env } = createEnv();
  assert.doesNotMatch(await page(env, "downtown-built"), /Closed Permits Completed/);
  for (let i = 10; i < 15; i += 1) db.exec(`INSERT INTO permits (id, permit_number, address, status, contractor_id) VALUES (${i}, 'C-${i}', '1 MAIN ST', '${i === 10 ? "expired" : "completed"}', 1)`);
  assert.match(await page(env, "downtown-built"), />80%<\/div>\s*<div class="bs-metric__label">Closed Permits Completed/);
});

test("an ingest that changes a license fact clears the check; one that repeats it does not", async () => {
  const { db, env } = createEnv();
  await refreshContractorLicenses(env, lni([ACTIVE, OTHER], { insurance: [POLICY], bonds: [BOND] }).options);
  const stamp = () => db.prepare("SELECT license_checked_at s FROM contractors WHERE id = 1").get().s;
  const ingest = async (path, item) => {
    const response = await worker.fetch(new Request(`https://buildingseattle.com${path}`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Ingest-Token": "tok" }, body: JSON.stringify({ items: [item] }),
    }), env, ctx);
    assert.equal(response.status, 200);
  };
  const same = { name: "DOWNTOWN BUILT INC", slug: "downtown-built", license_number: "DOWNTB*818BD", license_status: "ACTIVE" };
  await ingest("/ingest/contractor/batch", { ...same, phone: "(206) 555-0100" });
  assert.ok(stamp(), "a phone update keeps the check");
  await ingest("/ingest/contractor/batch", { ...same, license_number: "OTHERL999ZZ", license_status: "SUSPENDED" });
  assert.equal(stamp(), null);
  assert.doesNotMatch(await page(env, "downtown-built"), />SUSPENDED</);

  db.exec("UPDATE contractors SET slug = 'downtown-built-inc', license_checked_at = CURRENT_TIMESTAMP WHERE id = 1");
  await ingest("/ingest/permit/enrichment/batch", { permit_number: "P-1", contractor_name: "DOWNTOWN BUILT INC", contractor_license_status: "EXPIRED" });
  assert.equal(stamp(), null, "the enrichment path clears it too");
});
