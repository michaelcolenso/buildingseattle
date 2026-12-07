import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import worker from "../worker.js";

// The permit sitemap is split into three files by record strength so Search
// Console can report indexed vs not indexed per tier. These tests run the real
// worker SQL against SQLite with the production schema: every permit lands in
// exactly one tier, the score boundaries are where the proposal put them, and
// nothing is dropped from the sitemap.

const BASE = "https://buildingseattle.com";
const LONG = "x".repeat(80);
const SHORT = "x".repeat(79);

function createEnv(db) {
  const wrap = (sql, binds = []) => ({
    bind: (...next) => wrap(sql, next),
    all: async () => ({ results: db.prepare(sql).all(...binds) }),
    first: async () => db.prepare(sql).get(...binds) ?? null,
    run: async () => {
      db.prepare(sql).run(...binds);
      return { meta: {} };
    },
  });
  return { DB: { prepare: (sql) => wrap(sql) } };
}

function seededDatabase() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  db.exec("PRAGMA foreign_keys = OFF; DELETE FROM permits;");
  const insert = db.prepare(`INSERT INTO permits
    (permit_number, address, contractor_id, value, issued_date, description, detailed_description,
     number_review_cycles, total_days_plan_review, updated_at)
    VALUES (?, '1 TEST ST', ?, ?, ?, ?, ?, ?, ?, ?)`);
  // [permit, contractor, value, issued, description, detailed, cycles, days, updated] -> expected tier
  const rows = [
    ["S5", 1, 1000, "2026-01-01", LONG, null, 2, null, "2026-06-01"], // 5: strong
    ["S4", 1, 1000, "2026-01-01", LONG, null, null, null, "2026-06-02"], // 4: strong
    ["S4B", null, 1000, "2026-01-01", null, LONG, null, 30, "2026-06-03"], // 4 via detailed + days: strong
    ["M3", 1, 1000, "2026-01-01", SHORT, null, null, null, "2026-06-04"], // 3: medium (79 chars is short)
    ["M3B", null, 0, "2026-01-01", LONG, null, 1, null, "2026-06-05"], // 3 (value 0 is no value): medium
    ["T2", null, 1000, "", LONG, null, null, null, "2026-06-06"], // 2 (empty issued date): thin
    ["T1", null, null, null, SHORT, LONG, null, null, "2026-06-07"], // 1 (detailed wins COALESCE): thin
    ["T0", null, null, null, null, null, null, null, "2026-06-08"], // 0: thin
  ];
  for (const row of rows) insert.run(...row);
  return db;
}

async function get(env, path) {
  const response = await worker.fetch(new Request(`${BASE}${path}`), env, { waitUntil() {} });
  return { status: response.status, xml: await response.text() };
}

function locs(xml) {
  return [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname);
}

test("every permit is in exactly one record-strength sitemap, at the proposal's boundaries", async () => {
  const env = createEnv(seededDatabase());
  const index = await get(env, "/sitemap.xml");
  assert.equal(index.status, 200);
  const children = locs(index.xml);
  assert.deepEqual(
    children.filter((path) => path.includes("permits")),
    ["/sitemaps/permits-strong-1.xml", "/sitemaps/permits-medium-1.xml", "/sitemaps/permits-thin-1.xml"],
  );

  const byTier = {};
  for (const tier of ["strong", "medium", "thin"]) {
    const page = await get(env, `/sitemaps/permits-${tier}-1.xml`);
    assert.equal(page.status, 200, tier);
    byTier[tier] = locs(page.xml).map((path) => path.replace("/permits/", ""));
  }
  assert.deepEqual(byTier, {
    strong: ["S4", "S4B", "S5"],
    medium: ["M3", "M3B"],
    thin: ["T0", "T1", "T2"],
  });

  const all = Object.values(byTier).flat();
  assert.equal(new Set(all).size, all.length, "no permit is listed twice");
  assert.equal(all.length, 8, "no permit is dropped");
});

test("each tier's index lastmod is its own newest permit, and static.xml takes the newest overall", async () => {
  const env = createEnv(seededDatabase());
  const index = await get(env, "/sitemap.xml");
  const lastmodFor = (path) => index.xml.match(new RegExp(`${path}</loc>\\s*<lastmod>([^<]+)</lastmod>`))?.[1];
  assert.equal(lastmodFor("/sitemaps/permits-strong-1\\.xml"), "2026-06-03");
  assert.equal(lastmodFor("/sitemaps/permits-medium-1\\.xml"), "2026-06-05");
  assert.equal(lastmodFor("/sitemaps/permits-thin-1\\.xml"), "2026-06-08");
  assert.equal(lastmodFor("/sitemaps/static\\.xml"), "2026-06-08");

  const staticXml = await get(env, "/sitemaps/static.xml");
  assert.equal(staticXml.status, 200);
  assert.match(staticXml.xml, /<lastmod>2026-06-08<\/lastmod>/);
});

test("an empty tier is left out of the index rather than listed as an empty file", async () => {
  const db = seededDatabase();
  db.exec("DELETE FROM permits WHERE permit_number LIKE 'M%'");
  const env = createEnv(db);
  const index = await get(env, "/sitemap.xml");
  assert.doesNotMatch(index.xml, /permits-medium/);
  assert.equal((await get(env, "/sitemaps/permits-medium-1.xml")).status, 404);
});
