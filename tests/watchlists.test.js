import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import worker, { sendPendingWatchlistDigests } from "../worker.js";
import { buildWatchlistDigestEmail, renderWatchlistCard } from "../watchlists.js";

function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  db.exec(`
    INSERT INTO neighborhoods (id, slug, name) VALUES (1, 'ballard', 'Ballard');
    INSERT INTO addresses (id, slug, normalized_address, display_address)
      VALUES (1, '100-main-st-seattle-wa', '100 MAIN ST, SEATTLE, WA', '100 MAIN ST, SEATTLE, WA');
    INSERT INTO address_neighborhoods (address_id, neighborhood_id) VALUES (1, 1);
    INSERT INTO contractors (id, name, slug, specialty)
      VALUES (1, 'Cascade Builders LLC', 'cascade-builders-llc', 'General Contractor');
    INSERT INTO people_orgs (id, slug, name, normalized_name, type_guess)
      VALUES (10, 'north-sound-design-llc', 'North Sound Design LLC', 'north sound design llc', 'organization');
    INSERT INTO permits (id, permit_number, contractor_id, address_id, address, neighborhood, type, value, status, applied_date, issued_date)
      VALUES (1, 'P-INIT-1', 1, 1, '100 MAIN ST, SEATTLE, WA', 'Ballard', 'residential', 100000, 'active', '2026-11-01', '2026-11-05');
  `);

  const sentEmails = [];
  const wrap = (sql, binds = []) => ({
    sql,
    binds,
    bind: (...params) => wrap(sql, params),
    all: async () => ({ results: db.prepare(sql).all(...binds) }),
    first: async () => db.prepare(sql).get(...binds) ?? null,
    run: async () => ({ success: true, meta: db.prepare(sql).run(...binds) }),
  });

  const env = {
    DB: {
      prepare: (sql) => wrap(sql),
      batch: async (statements) => {
        db.exec("BEGIN");
        try {
          const out = statements.map((s) => ({ success: true, meta: db.prepare(s.sql).run(...s.binds) }));
          db.exec("COMMIT");
          return out;
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      },
    },
    EMAIL: {
      send: async (message) => {
        sentEmails.push(message);
      },
    },
  };

  const fetch = (path, options = {}) =>
    worker.fetch(
      new Request(`https://buildingseattle.com${path}`, {
        headers: { Origin: "https://buildingseattle.com", ...(options.headers || {}) },
        ...options,
      }),
      env,
      { waitUntil() {} },
    );

  return { db, env, sentEmails, fetch };
}

test("watchlist UI helper renders native hidden status regions and open-permit link", () => {
  const html = renderWatchlistCard({
    entityType: "neighborhood",
    entityValue: "ballard",
    entityLabel: "Ballard",
    permits: [{ permit_number: "P-10", status: "active" }],
  });
  assert.match(html, /data-watchlist-form/);
  assert.match(html, /data-entity-type="neighborhood"/);
  assert.match(html, /data-entity-value="ballard"/);
  assert.match(html, /data-watchlist-error[^>]*\shidden\b/);
  assert.match(html, /data-watchlist-status[^>]*\shidden\b/);
  assert.match(html, /href="\/permits\/P-10#permit-alerts"/);
  assert.doesNotMatch(html, /on(click|submit)=/i);
});

test("watchlist digest email includes permit details and unsubscribe links", () => {
  const email = buildWatchlistDigestEmail({
    baseUrl: "https://buildingseattle.com",
    watchlist: { entity_type: "contractor", entity_value: "cascade-builders-llc", entity_label: "Cascade Builders LLC" },
    permits: [{ permit_number: "P-NEW-1", address: "100 MAIN ST, SEATTLE, WA", value: 250000, status: "active" }],
    unsubscribeUrl: "https://buildingseattle.com/watchlists/unsubscribe?token=abc",
    blockAllUrl: "https://buildingseattle.com/watchlists/unsubscribe?token=abc&scope=all",
  });
  assert.equal(email.subject, "1 new permit for Cascade Builders LLC");
  assert.match(email.text, /P-NEW-1/);
  assert.match(email.text, /100 Main St, Seattle, WA/);
  assert.match(email.html, /https:\/\/buildingseattle\.com\/contractor\/cascade-builders-llc/);
  assert.match(email.html, /scope=all/);
});

test("watchlist double opt-in, scanner-safe confirm/unsubscribe, rate limit, and suppressions", async () => {
  const { db, sentEmails, fetch } = fixture();
  try {
    // Unknown entity returns 404.
    const missing = await fetch("/watchlists/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "1.2.3.4" },
      body: JSON.stringify({ email: "user@example.com", entity_type: "contractor", entity_value: "does-not-exist" }),
    });
    assert.equal(missing.status, 404);
    assert.equal(sentEmails.length, 0);

    // Valid subscription sends confirmation email.
    const sub = await fetch("/watchlists/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "1.2.3.4" },
      body: JSON.stringify({ email: "Builder@Example.com", entity_type: "contractor", entity_value: "cascade-builders-llc" }),
    });
    assert.equal(sub.status, 202);
    assert.equal(sentEmails.length, 1);

    const confirmUrl = sentEmails[0].text.match(/https:\/\/buildingseattle\.com\/watchlists\/confirm\?token=[^\s]+/)[0];
    const token = new URL(confirmUrl).searchParams.get("token");

    // GET /watchlists/confirm does not mutate state (scanner-safe).
    const getConfirm = await fetch(`/watchlists/confirm?token=${encodeURIComponent(token)}`);
    assert.equal(getConfirm.status, 200);
    assert.equal(db.prepare("SELECT status FROM watchlists WHERE email = 'builder@example.com'").get().status, "pending");

    // POST /watchlists/confirm activates and sets watermark to MAX(permits.id) = 1.
    const postConfirm = await fetch("/watchlists/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `token=${encodeURIComponent(token)}`,
    });
    assert.equal(postConfirm.status, 200);
    const activeRow = db.prepare("SELECT status, last_notified_permit_id, unsubscribe_token FROM watchlists WHERE email = 'builder@example.com'").get();
    assert.equal(activeRow.status, "active");
    assert.equal(activeRow.last_notified_permit_id, 1);
    assert.equal(db.prepare("SELECT baseline_permit_id FROM watchlists WHERE email = 'builder@example.com'").get().baseline_permit_id, 1);

    // GET /watchlists/unsubscribe does not mutate state; POST with scope=all suppresses future signups.
    const getUnsub = await fetch(`/watchlists/unsubscribe?token=${encodeURIComponent(activeRow.unsubscribe_token)}`);
    assert.equal(getUnsub.status, 200);
    assert.equal(db.prepare("SELECT status FROM watchlists WHERE email = 'builder@example.com'").get().status, "active");

    const postUnsubAll = await fetch(`/watchlists/unsubscribe?token=${encodeURIComponent(activeRow.unsubscribe_token)}&scope=all`, {
      method: "POST",
      body: "List-Unsubscribe=One-Click",
    });
    assert.equal(postUnsubAll.status, 200);
    assert.equal(db.prepare("SELECT status FROM watchlists WHERE email = 'builder@example.com'").get().status, "unsubscribed");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM alert_email_suppressions WHERE email = 'builder@example.com'").get().n, 1);

    // Subsequent signup from suppressed address returns 202 without sending email.
    const suppressedSub = await fetch("/watchlists/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "1.2.3.4" },
      body: JSON.stringify({ email: "builder@example.com", entity_type: "neighborhood", entity_value: "ballard" }),
    });
    assert.equal(suppressedSub.status, 202);
    assert.equal(sentEmails.length, 1);

    // Rate limiting kicks in after ALERT_IP_HOURLY_LIMIT (10).
    for (let i = 0; i < 8; i++) {
      await fetch("/watchlists/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "1.2.3.4" },
        body: JSON.stringify({ email: `u${i}@example.com`, entity_type: "neighborhood", entity_value: "ballard" }),
      });
    }
    const limited = await fetch("/watchlists/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "1.2.3.4" },
      body: JSON.stringify({ email: "u99@example.com", entity_type: "neighborhood", entity_value: "ballard" }),
    });
    assert.equal(limited.status, 429);
  } finally {
    db.close();
  }
});

test("sendPendingWatchlistDigests notifies contractor (curated + org), neighborhood, and address once per new permit", async () => {
  const { db, env, sentEmails, fetch } = fixture();
  try {
    const targets = [
      ["c@example.com", "contractor", "cascade-builders-llc"],
      ["org@example.com", "contractor", "north-sound-design-llc"],
      ["nb@example.com", "neighborhood", "ballard"],
      ["addr@example.com", "address", "100-main-st-seattle-wa"],
    ];
    for (const [email, entityType, entityValue] of targets) {
      await fetch("/watchlists/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": `9.9.9.${targets.indexOf(targets.find((t) => t[0] === email)) + 1}` },
        body: JSON.stringify({ email, entity_type: entityType, entity_value: entityValue }),
      });
      const mail = sentEmails.at(-1);
      const token = new URL(mail.text.match(/https:\/\/buildingseattle\.com\/watchlists\/confirm\?token=[^\s]+/)[0]).searchParams.get("token");
      await fetch("/watchlists/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `token=${encodeURIComponent(token)}`,
      });
    }
    sentEmails.length = 0;

    // Before new permits arrive, 0 digests are sent.
    const emptyRun = await sendPendingWatchlistDigests(env);
    assert.equal(emptyRun.sent, 0);
    assert.equal(emptyRun.skipped, 4);

    // Insert new permit matching curated contractor, org participant, neighborhood, and address.
    db.exec(`
      INSERT INTO permits (id, permit_number, contractor_id, address_id, address, neighborhood, type, value, status, applied_date)
      VALUES (2, 'P-NEW-2', 1, 1, '100 MAIN ST, SEATTLE, WA', 'Ballard', 'commercial', 500000, 'new', '2026-12-03');
      INSERT INTO permit_participants (permit_id, people_org_id, role) VALUES (2, 10, 'architect');
    `);

    const firstRun = await sendPendingWatchlistDigests(env);
    assert.equal(firstRun.sent, 4);
    assert.equal(firstRun.failed, 0);
    assert.equal(sentEmails.length, 4);
    for (const email of sentEmails) {
      assert.match(email.text, /P-NEW-2/);
      assert.ok(email.headers["List-Unsubscribe"]);
    }

    // Second run does not re-send P-NEW-2.
    const secondRun = await sendPendingWatchlistDigests(env);
    assert.equal(secondRun.sent, 0);
    assert.equal(secondRun.skipped, 4);
    assert.equal(sentEmails.length, 4);
  } finally {
    db.close();
  }
});

// Active, confirmed watchlist rows inserted directly (as after a confirm with MAX(permits.id) = 1).
function addConfirmedWatchlists(db, rows) {
  const insert = db.prepare(`
    INSERT INTO watchlists (email, company, interest, entity_type, entity_value, entity_label, status, confirmed_at, unsubscribe_token, last_notified_permit_id, baseline_permit_id)
    VALUES (?, '', 'watchlist', ?, ?, ?, 'active', datetime('now'), ?, 1, 1)
  `);
  rows.forEach(([email, type, value], i) => insert.run(email, type, value, value, `tok-${i}-${email}`));
}

const permitNumbers = (email) => [...new Set([...email.text.matchAll(/P-\d+/g)].map((m) => m[0]))];

test("a digest capped at 25 permits delivers the rest on the next run instead of skipping them", async () => {
  const { db, env, sentEmails } = fixture();
  try {
    addConfirmedWatchlists(db, [["c@example.com", "contractor", "cascade-builders-llc"]]);
    const insert = db.prepare(`
      INSERT INTO permits (id, permit_number, contractor_id, address_id, address, type, value, status)
      VALUES (?, ?, 1, 1, '100 MAIN ST, SEATTLE, WA', 'residential', 1000, 'new')
    `);
    for (let id = 2; id <= 31; id++) insert.run(id, `P-${id}`);

    const first = await sendPendingWatchlistDigests(env);
    assert.equal(first.sent, 1);
    const firstBatch = new Set(permitNumbers(sentEmails[0]));
    assert.equal(firstBatch.size, 25);
    assert.ok(firstBatch.has("P-2"), "oldest unsent permit goes first");

    const second = await sendPendingWatchlistDigests(env);
    assert.equal(second.sent, 1);
    const secondBatch = new Set(permitNumbers(sentEmails[1]));
    assert.equal(secondBatch.size, 5);
    for (let id = 2; id <= 31; id++) {
      assert.ok(firstBatch.has(`P-${id}`) !== secondBatch.has(`P-${id}`), `P-${id} sent exactly once`);
    }

    const third = await sendPendingWatchlistDigests(env);
    assert.equal(third.sent, 0);
    assert.equal(third.skipped, 1);
  } finally {
    db.close();
  }
});

test("more watchlists than one batch all get turns across runs", async () => {
  const { db, env, sentEmails } = fixture();
  try {
    const rows = [];
    for (let i = 0; i < 505; i++) rows.push([`w${i}@example.com`, "contractor", "cascade-builders-llc"]);
    addConfirmedWatchlists(db, rows);
    db.exec(`
      INSERT INTO permits (id, permit_number, contractor_id, address_id, address, type, value, status)
      VALUES (2, 'P-2', 1, 1, '100 MAIN ST, SEATTLE, WA', 'residential', 1000, 'new')
    `);

    const first = await sendPendingWatchlistDigests(env);
    assert.equal(first.sent, 500);
    const second = await sendPendingWatchlistDigests(env);
    assert.equal(second.sent, 5, "the 5 watchlists past the first 500 are reached on the next run");
    assert.equal(new Set(sentEmails.map((m) => m.to)).size, 505);
    assert.equal(sentEmails.length, 505);
  } finally {
    db.close();
  }
});

test("an older permit that gains a contractor link after a newer one was sent is still delivered", async () => {
  const { db, env, sentEmails } = fixture();
  try {
    addConfirmedWatchlists(db, [["c@example.com", "contractor", "cascade-builders-llc"]]);
    // Permit 2 arrives without a contractor; permit 3 arrives linked and is sent.
    db.exec(`
      INSERT INTO permits (id, permit_number, contractor_id, address_id, address, type, value, status)
      VALUES (2, 'P-2', NULL, 1, '100 MAIN ST, SEATTLE, WA', 'residential', 1000, 'new'),
             (3, 'P-3', 1, 1, '100 MAIN ST, SEATTLE, WA', 'residential', 1000, 'new');
    `);
    assert.equal((await sendPendingWatchlistDigests(env)).sent, 1);
    assert.deepEqual(permitNumbers(sentEmails[0]), ["P-3"]);

    // Enrichment links permit 2 to the contractor later.
    db.exec("UPDATE permits SET contractor_id = 1 WHERE id = 2");
    assert.equal((await sendPendingWatchlistDigests(env)).sent, 1);
    assert.deepEqual(permitNumbers(sentEmails[1]), ["P-2"]);

    // Nothing is sent twice, and permits from before the subscription are never sent.
    const again = await sendPendingWatchlistDigests(env);
    assert.equal(again.sent, 0);
    assert.ok(!sentEmails.some((m) => permitNumbers(m).includes("P-INIT-1")));
  } finally {
    db.close();
  }
});

test("entity pages include watchlist signup form and /brand/watchlist.js", async () => {
  const { db, fetch } = fixture();
  try {
    for (const path of [
      "/neighborhood/ballard",
      "/address/100-main-st-seattle-wa",
      "/contractor/cascade-builders-llc",
      "/contractor/north-sound-design-llc",
    ]) {
      if (path.includes("north-sound")) {
        db.exec("INSERT INTO permit_participants (permit_id, people_org_id, role) VALUES (1, 10, 'contractor')");
      }
      const html = await (await fetch(path)).text();
      assert.match(html, /data-watchlist-form/, `${path} missing watchlist form`);
      assert.match(html, /\/brand\/watchlist\.js/, `${path} missing watchlist.js script`);
    }
  } finally {
    db.close();
  }
});
