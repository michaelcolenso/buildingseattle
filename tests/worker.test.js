import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { PERMIT_UPSERT_COLUMNS } from "../permit_upsert.js";
import worker, {
  summarizePlanReview,
  percentileSorted,
  summarizeDays,
  summarizeNetHousing,
  projectSeattle,
  latestPermitActivity,
  renderPermitTimeline,
  renderProjectReviewSummary,
} from "../worker.js";
import {
  ADU_CLASSIFICATION_VERSION,
  ADU_DADU_SQL,
  ADU_NORMALIZED_TEXT_SQL,
  classifyAduPermit,
} from "../adu.js";

const samplePermits = [
  {
    id: 1,
    permit_number: "PERM123",
    contractor_id: 9,
    address: "407 Stewart St, Seattle, WA",
    neighborhood: "Downtown",
    type: "commercial",
    value: 62000000,
    status: "active",
    description: "Tower renovation",
    issued_date: "2026-03-10",
    contractor_name: "Seattle Construction Group",
    contractor_slug: "seattle-construction-group",
    contractor_specialty: "General Contractor",
    contractor_phone: "206-555-0100",
    contractor_email: "hello@scg.test",
    owner_name: null,
    owner_address: null,
    applicant_name: null,
    architect_name: null,
  },
  {
    id: 2,
    permit_number: "PERM456",
    contractor_id: 10,
    address: "5100 Ballard Ave NW, Seattle, WA",
    neighborhood: "Ballard",
    type: "residential",
    value: 1800000,
    status: "pending",
    description: "Townhome project",
    issued_date: "2026-03-12",
    contractor_name: "Ballard Build Co",
    contractor_slug: "ballard-build-co",
    contractor_specialty: "Residential Builder",
    contractor_phone: null,
    contractor_email: null,
    owner_name: null,
    owner_address: null,
    applicant_name: null,
    architect_name: null,
  },
];

const sampleContractors = [
  {
    id: 9,
    name: "Seattle Construction Group",
    slug: "seattle-construction-group",
    specialty: "General Contractor",
    description: "Commercial builder",
    active_projects: 4,
    phone: "206-555-0100",
    email: "hello@scg.test",
    website: "https://scg.test",
  },
];

const sampleStatusChanges = [
  {
    id: 1,
    permit_number: "PERM123",
    previous_status: "pending",
    new_status: "active",
    changed_at: "2026-05-15 10:00:00",
    address: "407 Stewart St, Seattle, WA",
    neighborhood: "Downtown",
    type: "commercial",
    value: 62000000,
    issued_date: "2026-03-10",
    contractor_name: "Seattle Construction Group",
    contractor_slug: "seattle-construction-group",
  },
];

function createEnv() {
  const permits = structuredClone(samplePermits);
  const contractors = structuredClone(sampleContractors);
  const statusChanges = structuredClone(sampleStatusChanges);
  const leads = [];
  const alertSubscriptions = [];
  const sentEmails = [];
  const ingestLogs = [];
  const suppressions = new Set();
  const rateLimitHits = new Map();
  const deliveries = new Map();

  return {
    _state: { permits, contractors, statusChanges, leads, alertSubscriptions, sentEmails, ingestLogs, suppressions, deliveries },
    INGEST_API_TOKEN: "test-ingest-token",
    EMAIL: {
      async send(message) {
        sentEmails.push(structuredClone(message));
        return { messageId: `message-${sentEmails.length}` };
      },
    },
    DB: {
      prepare(query) {
        const sql = query.replace(/\s+/g, " ").trim();
        let params = [];

        const statement = {
          bind(...values) {
            params = values;
            return statement;
          },
          async all() {
            if (sql.includes("FROM permit_alert_subscriptions s") && sql.includes("JOIN permit_status_changes sc")) {
              return {
                results: alertSubscriptions.flatMap((subscription) => {
                  if (subscription.status !== "active") return [];
                  return statusChanges
                    .filter(
                      (change) =>
                        change.permit_number === subscription.permit_number &&
                        change.id > (subscription.last_notified_change_id || 0),
                    )
                    .map((change) => {
                      const permit = permits.find((item) => item.permit_number === change.permit_number);
                      return {
                        subscription_id: subscription.id,
                        email: subscription.email,
                        permit_number: subscription.permit_number,
                        unsubscribe_token: subscription.unsubscribe_token,
                        change_id: change.id,
                        previous_status: change.previous_status,
                        new_status: change.new_status,
                        changed_at: change.changed_at,
                        address: permit?.address || null,
                      };
                    });
                }),
              };
            }

            if (sql.includes("SELECT * FROM ingest_logs ORDER BY start_time DESC LIMIT 20")) {
              return { results: ingestLogs.map((log) => ({ ...log })) };
            }

            if (sql.includes("SELECT * FROM leads ORDER BY created_at DESC LIMIT 50")) {
              return { results: leads.map((lead) => ({ ...lead })) };
            }

            if (sql.includes("SELECT DISTINCT neighborhood")) {
              const neighborhoods = [...new Set(permits.map((permit) => permit.neighborhood).filter(Boolean))]
                .sort()
                .map((neighborhood) => ({ neighborhood }));
              return { results: neighborhoods };
            }

            if (sql.includes("SELECT DISTINCT type")) {
              const types = [...new Set(permits.map((permit) => permit.type).filter(Boolean))]
                .sort()
                .map((type) => ({ type }));
              return { results: types };
            }

            if (sql.includes("SELECT DISTINCT status")) {
              const statuses = [...new Set(permits.map((permit) => permit.status).filter(Boolean))]
                .sort()
                .map((status) => ({ status }));
              return { results: statuses };
            }

            if (sql.trim() === "SELECT id, slug FROM contractors") {
              return { results: contractors.map((contractor) => ({ id: contractor.id, slug: contractor.slug })) };
            }

            if (sql.includes("SELECT id, slug FROM contractors WHERE slug IN")) {
              return {
                results: contractors
                  .filter((contractor) => params.includes(contractor.slug))
                  .map((contractor) => ({ id: contractor.id, slug: contractor.slug })),
              };
            }

            if (sql.includes("SELECT permit_number, status") && sql.includes("FROM permits WHERE permit_number IN")) {
              return {
                results: permits
                  .filter((permit) => params.includes(permit.permit_number))
                  .map((permit) => ({ permit_number: permit.permit_number, status: permit.status, status_raw: permit.status_raw ?? null })),
              };
            }

            if (sql.includes("SELECT permit_number FROM permits WHERE permit_number IN")) {
              return {
                results: permits
                  .filter((permit) => params.includes(permit.permit_number))
                  .map((permit) => ({ permit_number: permit.permit_number })),
              };
            }

            if (sql.includes("FROM permits p") && sql.includes("WHERE 1=1")) {
              let results = permits.map((permit) => ({ ...permit }));

              if (sql.includes("p.neighborhood = ?")) {
                results = results.filter((permit) => permit.neighborhood === params[0]);
              }

              if (sql.includes("p.type = ?")) {
                const typeParam = params[params.length - 1];
                results = results.filter((permit) => permit.type === typeParam);
              }

              results.sort((a, b) => String(b.issued_date).localeCompare(String(a.issued_date)));
              return { results };
            }

            if (sql.includes("FROM permit_status_changes sc")) {
              return {
                results: statusChanges
                  .slice()
                  .sort((a, b) => String(b.changed_at).localeCompare(String(a.changed_at)) || b.id - a.id)
                  .map((change) => ({ ...change }))
                  .slice(0, 20),
              };
            }

            if (sql.includes("WHERE p.permit_number = ?")) {
              const permit = permits.find((item) => item.permit_number === params[0]);
              return { results: permit ? [{ ...permit }] : [] };
            }

            if (sql.includes("SELECT * FROM permits WHERE contractor_id = ?")) {
              return {
                results: permits
                  .filter((permit) => permit.contractor_id === params[0])
                  .map((permit) => ({ ...permit })),
              };
            }

            if (sql.includes("GROUP BY neighborhood") && sql.includes("-7 days")) {
              return { results: [] };
            }

            throw new Error(`Unhandled all() query: ${sql}`);
          },
          async first() {
            if (sql.includes("COUNT(DISTINCT neighborhood) as neighborhoods")) {
              return {
                permits: permits.length,
                total_value: permits.reduce((sum, permit) => sum + (permit.value || 0), 0),
                neighborhoods: new Set(permits.map((permit) => permit.neighborhood).filter(Boolean)).size,
                contractors: new Set(permits.map((permit) => permit.contractor_id).filter(Boolean)).size,
              };
            }

            if (sql.includes("SELECT permit_number, address, status FROM permits WHERE permit_number = ?")) {
              const permit = permits.find((item) => item.permit_number === params[0]);
              return permit
                ? { permit_number: permit.permit_number, address: permit.address, status: permit.status }
                : null;
            }

            if (sql.includes("INSERT INTO request_rate_limits")) {
              const key = `${params[0]}|${params[1]}`;
              rateLimitHits.set(key, (rateLimitHits.get(key) || 0) + 1);
              return { hits: rateLimitHits.get(key) };
            }

            if (sql.includes("FROM alert_email_suppressions WHERE email = ?")) {
              return suppressions.has(params[0]) ? { suppressed: 1 } : null;
            }

            if (sql.includes("FROM permit_alert_subscriptions") && sql.includes("lower(email) = ?")) {
              const subscription = alertSubscriptions.find(
                (item) => item.email.toLowerCase() === String(params[1]).toLowerCase() && item.permit_number === params[2],
              );
              // The mock treats any stored confirmation as outside the resend cooldown.
              return subscription ? { ...subscription, recently_sent: 0 } : null;
            }

            if (sql.includes("FROM permit_alert_subscriptions") && sql.includes("confirmation_token_hash = ?")) {
              return (
                alertSubscriptions.find(
                  (subscription) =>
                    subscription.confirmation_token_hash === params[0] && subscription.status === "pending",
                ) || null
              );
            }

            if (sql.includes("FROM permit_alert_subscriptions") && sql.includes("unsubscribe_token = ?")) {
              return alertSubscriptions.find((subscription) => subscription.unsubscribe_token === params[0]) || null;
            }

            if (sql.includes("SELECT * FROM contractors WHERE slug = ?")) {
              return contractors.find((contractor) => contractor.slug === params[0]) || null;
            }

            if (sql.includes("SELECT * FROM ingest_logs WHERE run_type NOT IN ('entity_graph', 'development_sites') ORDER BY start_time DESC LIMIT 1")) {
              return ingestLogs[0] || null;
            }

            if (sql.includes("SELECT SUM(records_added) as added FROM ingest_logs")) {
              return { added: ingestLogs.reduce((sum, log) => sum + (log.records_added || 0), 0) };
            }

            if (sql.includes("COUNT(CASE WHEN status = 'success' THEN 1 END)")) {
              return { avg_duration: 0, success_rate: 100 };
            }

            if (sql.includes("(SELECT COUNT(*) FROM permits) as permits")) {
              return { permits: permits.length, contractors: contractors.length, leads: leads.length };
            }

            if (sql.includes("SELECT COUNT(*) as count FROM leads")) {
              return { count: leads.length };
            }

            if (sql.includes("SELECT COUNT(*) as count FROM permits")) {
              return { count: permits.length };
            }

            if (sql.includes("SELECT COUNT(*) as total FROM permits p")) {
              return { total: permits.length };
            }

            if (sql.includes("SELECT end_time FROM ingest_logs")) {
              return null;
            }

            if (sql.includes("SELECT COUNT(*) as count FROM contractors")) {
              return { count: contractors.length };
            }

            if (sql.includes("SELECT id FROM contractors WHERE name = ? COLLATE NOCASE")) {
              const contractor = contractors.find(
                (item) => item.name.toLowerCase() === String(params[0]).toLowerCase(),
              );
              return contractor ? { id: contractor.id } : null;
            }

            if (sql.includes("SELECT id FROM permits WHERE permit_number = ?")) {
              const permit = permits.find((item) => item.permit_number === params[0]);
              return permit ? { id: permit.id } : null;
            }

            if (sql.includes("FROM permits WHERE permit_number = ?") && /SELECT status(, status_raw)? FROM/.test(sql)) {
              const permit = permits.find((item) => item.permit_number === params[0]);
              return permit ? { status: permit.status } : null;
            }

            throw new Error(`Unhandled first() query: ${sql}`);
          },
          async run() {
            if (sql.includes("INSERT INTO permit_alert_subscriptions")) {
              const existingIndex = alertSubscriptions.findIndex(
                (subscription) =>
                  subscription.email.toLowerCase() === String(params[0]).toLowerCase() &&
                  subscription.permit_number === params[1],
              );
              const subscription = {
                id: existingIndex >= 0 ? alertSubscriptions[existingIndex].id : alertSubscriptions.length + 1,
                email: String(params[0]).toLowerCase(),
                permit_number: params[1],
                status: "pending",
                confirmation_token_hash: params[2],
                unsubscribe_token: params[3],
                confirmation_sent_at: "2026-06-12 08:00:00",
                confirmed_at: null,
                unsubscribed_at: null,
                last_notified_change_id: null,
                last_notified_at: null,
              };
              if (existingIndex >= 0) {
                alertSubscriptions[existingIndex] = subscription;
              } else {
                alertSubscriptions.push(subscription);
              }
              return { success: true, meta: { changes: 1 } };
            }

            if (sql.includes("DELETE FROM permit_alert_subscriptions")) {
              const index = alertSubscriptions.findIndex(
                (subscription) =>
                  subscription.email === params[0] &&
                  subscription.permit_number === params[1] &&
                  subscription.confirmation_token_hash === params[2] &&
                  subscription.status === "pending",
              );
              if (index >= 0) alertSubscriptions.splice(index, 1);
              return { success: true, meta: { changes: index >= 0 ? 1 : 0 } };
            }

            if (sql.includes("UPDATE permit_alert_subscriptions") && sql.includes("status = 'active'")) {
              const subscription = alertSubscriptions.find((item) => item.id === params[0]);
              if (!subscription || subscription.status !== "pending") {
                return { success: true, meta: { changes: 0 } };
              }
              subscription.status = "active";
              subscription.confirmation_token_hash = null;
              subscription.confirmed_at = "2026-06-12 08:01:00";
              subscription.last_notified_change_id = statusChanges
                .filter((change) => change.permit_number === subscription.permit_number)
                .reduce((max, change) => Math.max(max, change.id), 0);
              return { success: true, meta: { changes: 1 } };
            }

            if (sql.includes("UPDATE permit_alert_subscriptions") && sql.includes("status = 'unsubscribed'")) {
              const matches = sql.includes("lower(email) = ?")
                ? alertSubscriptions.filter((item) => item.email.toLowerCase() === params[0])
                : alertSubscriptions.filter((item) => item.id === params[0]);
              for (const subscription of matches) {
                subscription.status = "unsubscribed";
                subscription.unsubscribed_at = "2026-06-12 08:02:00";
              }
              return { success: true, meta: { changes: matches.length } };
            }

            if (sql.includes("DELETE FROM request_rate_limits")) {
              return { success: true, meta: { changes: 0 } };
            }

            if (sql.includes("INSERT INTO alert_email_suppressions")) {
              suppressions.add(params[0]);
              return { success: true, meta: { changes: 1 } };
            }

            if (sql.includes("INSERT INTO permit_alert_deliveries")) {
              const key = `${params[0]}:${params[1]}`;
              const existing = deliveries.get(key);
              if (existing && existing !== "failed") return { success: true, meta: { changes: 0 } };
              deliveries.set(key, "sending");
              return { success: true, meta: { changes: 1 } };
            }

            if (sql.includes("UPDATE permit_alert_deliveries")) {
              deliveries.set(`${params[0]}:${params[1]}`, sql.includes("status = 'sent'") ? "sent" : "failed");
              return { success: true, meta: { changes: 1 } };
            }

            if (sql.includes("UPDATE permit_alert_subscriptions") && sql.includes("last_notified_change_id = MAX(")) {
              const subscription = alertSubscriptions.find((item) => item.id === params[2]);
              if (!subscription) return { success: true, meta: { changes: 0 } };
              subscription.last_notified_change_id = Math.max(subscription.last_notified_change_id || 0, params[0]);
              subscription.last_notified_at = "2026-06-12 08:03:00";
              return { success: true, meta: { changes: 1 } };
            }

            if (sql.includes("INSERT INTO ingest_logs")) {
              ingestLogs.push({
                run_type: params[0],
                source: params[1],
                status: params[2],
                records_added: params[3],
                records_updated: params[4],
                error_message: params[5],
              });
              return { success: true };
            }

            if (sql.includes("INSERT INTO leads") || sql.includes("INSERT OR IGNORE INTO leads")) {
              leads.push({
                email: params[0],
                company: params[1],
                interest: params[2],
              });
              return { success: true };
            }

            if (sql.includes("INSERT INTO permits") && sql.includes("ON CONFLICT(permit_number)")) {
              const existingIndex = permits.findIndex((permit) => permit.permit_number === params[0]);
              const row = Object.fromEntries(PERMIT_UPSERT_COLUMNS.map((column, index) => [column, params[index]]));
              const { permit_number: _permitNumber, contractor_id: _contractorId, applicant_name: _applicant, ...baseFields } = row;
              if (existingIndex >= 0) {
                const existing = permits[existingIndex];
                permits[existingIndex] = {
                  ...existing,
                  ...baseFields,
                  contractor_id: row.contractor_id ?? existing.contractor_id,
                  applicant_name: row.applicant_name ?? existing.applicant_name,
                  updated_at: "2026-05-16 12:00:00",
                };
              } else {
                permits.push({
                  id: permits.length + 1,
                  permit_number: row.permit_number,
                  contractor_id: row.contractor_id,
                  applicant_name: row.applicant_name,
                  ...baseFields,
                });
              }
              return { success: true };
            }

            if (sql.includes("INSERT INTO permit_status_changes")) {
              statusChanges.push({
                id: statusChanges.length + 1,
                permit_number: params[0],
                previous_status: params[1],
                new_status: params[2],
                changed_at: "2026-05-16 12:00:00",
              });
              return { success: true };
            }

            if (sql.includes("INSERT INTO contractors") && sql.includes("license_status")) {
              const existingIndex = contractors.findIndex((contractor) => contractor.slug === params[1]);
              const contractor = {
                id: existingIndex >= 0 ? contractors[existingIndex].id : contractors.length + 20,
                name: params[0],
                slug: params[1],
                specialty: params[2],
                license_number: params[3],
                license_status: params[4],
                ubi: params[5],
                insurance_amount: params[6],
                insurance_expires_date: params[7],
                specialties: params[8],
                phone: params[9],
                address: params[10],
                years_active: params[11],
                bonding_capacity: params[12],
              };
              if (existingIndex >= 0) {
                contractors[existingIndex] = { ...contractors[existingIndex], ...contractor };
              } else {
                contractors.push(contractor);
              }
              return { success: true };
            }

            if (sql.includes("adu-materialize:reclassify")) {
              for (const permitNumber of params) {
                const permit = permits.find((item) => item.permit_number === permitNumber);
                if (!permit) continue;
                permit.adu_type = classifyAduPermit(permit);
                permit.adu_classification_version = ADU_CLASSIFICATION_VERSION;
              }
              return { success: true };
            }

            if (sql.includes("UPDATE permits SET")) {
              const permit = permits.find((item) => item.permit_number === params[17]);
              if (permit) {
                permit.contractor_id = params[0] ?? permit.contractor_id;
                permit.permit_detail_url = params[1] ?? permit.permit_detail_url;
                permit.contractor_license = params[2] ?? permit.contractor_license;
                permit.contractor_source =
                  permit.contractor_source === "wa_lni_license"
                    ? permit.contractor_source
                    : (params[3] ?? permit.contractor_source);
                permit.work_performed_by = params[4] ?? permit.work_performed_by;
                permit.review_level = params[5] ?? permit.review_level;
                permit.primary_property_use = params[6] ?? permit.primary_property_use;
                permit.parcel_number = params[7] ?? permit.parcel_number;
                permit.detailed_description = params[8] ?? permit.detailed_description;
                permit.record_status_detail = params[9] ?? permit.record_status_detail;
                permit.expires_date = params[10] ?? permit.expires_date;
                permit.housing_units_added = params[11] ?? permit.housing_units_added;
                permit.housing_units_removed = params[12] ?? permit.housing_units_removed;
                permit.housing_units_existing = params[13] ?? permit.housing_units_existing;
                permit.sleeping_rooms = params[14] ?? permit.sleeping_rooms;
                permit.has_required_inspections = params[15] ?? permit.has_required_inspections;
                permit.has_completed_inspections = params[16] ?? permit.has_completed_inspections;
                permit.last_enriched_at = "2026-05-16 12:00:00";
              }
              return { success: true };
            }

            if (sql.includes("INSERT INTO contractors")) {
              return { success: true };
            }

            if (sql.includes("DELETE FROM permit_status_changes")) {
              const changes = statusChanges.length;
              statusChanges.length = 0;
              return { success: true, meta: { changes } };
            }

            if (sql.includes("DELETE FROM permits")) {
              const changes = permits.length;
              permits.length = 0;
              return { success: true, meta: { changes } };
            }

            if (sql.includes("DELETE FROM contractors")) {
              const changes = contractors.length;
              contractors.length = 0;
              return { success: true, meta: { changes } };
            }

            throw new Error(`Unhandled run() query: ${sql}`);
          },
        };

        return statement;
      },
      async batch(statements) {
        const results = [];
        for (const statement of statements) {
          results.push(await statement.run());
        }
        return results;
      },
    },
  };
}

function createCtx() {
  const promises = [];
  return {
    promises,
    waitUntil(promise) {
      promises.push(Promise.resolve(promise));
    },
  };
}

function createSitemapEnv({ statsByType = {}, rowsByType = {}, aduAvailable = true } = {}) {
  return {
    DB: {
      prepare(query) {
        const sql = query.replace(/\s+/g, " ").trim();
        const marker = sql.match(/\/\* sitemap:(stats|rows|lastmod):([a-z-]+) \*\//);
        let params = [];

        const statement = {
          bind(...values) {
            params = values;
            return statement;
          },
          async first() {
            if (sql.includes("adu-tracker:availability")) {
              return aduAvailable ? { has_data: 1 } : null;
            }
            if (marker?.[1] === "lastmod" && marker[2] === "permits") {
              const dates = Object.entries(statsByType)
                .filter(([type]) => type.startsWith("permits-"))
                .map(([, stats]) => stats.lastmod)
                .filter(Boolean)
                .sort();
              return { lastmod: dates.at(-1) || null };
            }
            if (!marker || marker[1] !== "stats") {
              throw new Error(`Unhandled sitemap first() query: ${sql}`);
            }
            return statsByType[marker[2]] || { total: 0, lastmod: null };
          },
          async all() {
            if (!marker || marker[1] !== "rows") {
              throw new Error(`Unhandled sitemap all() query: ${sql}`);
            }
            const limit = Number(params[0]) || 45000;
            const offset = Number(params[1]) || 0;
            return { results: (rowsByType[marker[2]] || []).slice(offset, offset + limit) };
          },
        };

        return statement;
      },
    },
  };
}

async function subscribeAndConfirm(env, permitNumber = "PERM123", email = "reader@example.com") {
  const subscribeResponse = await worker.fetch(
    new Request("http://example.com/alerts/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, permit_number: permitNumber }),
    }),
    env,
    createCtx(),
  );
  assert.equal(subscribeResponse.status, 202);

  const confirmationEmail = env._state.sentEmails.at(-1);
  const confirmationUrl = confirmationEmail.text.match(/https?:\/\/\S+\/alerts\/confirm\?token=[^\s]+/)[0];
  // GET only shows the confirmation page; the button's POST activates it.
  const pageResponse = await worker.fetch(new Request(confirmationUrl), env, createCtx());
  assert.equal(pageResponse.status, 200);
  assert.match(await pageResponse.text(), /<form method="post" action="\/alerts\/confirm"/);
  const token = new URL(confirmationUrl).searchParams.get("token");
  const confirmResponse = await worker.fetch(
    new Request("http://example.com/alerts/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }).toString(),
    }),
    env,
    createCtx(),
  );
  assert.equal(confirmResponse.status, 200);
}

test("GET / links the web manifest from the primary entry page", async () => {
  const response = await worker.fetch(new Request("http://example.com/"), createEnv(), createCtx());
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /<link rel="manifest" href="\/site\.webmanifest">/);
});

test("GET /permits renders a public permit browser instead of returning 404", async () => {
  const response = await worker.fetch(
    new Request("http://example.com/permits?neighborhood=Ballard&type=residential"),
    createEnv(),
    createCtx(),
  );

  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Type") || "", /text\/html/);

  const html = await response.text();
  assert.match(html, /<link rel="manifest" href="\/site\.webmanifest">/);
  assert.match(html, /<h1>Seattle Construction Permits<\/h1>/);
  assert.match(html, /action="\/permits"/);
  assert.match(html, /option value="Ballard" selected/);
  assert.match(html, /option value="residential" selected/);
  assert.match(html, /\/permits\/PERM456/);
  assert.doesNotMatch(html, /\/api\/permits\?permit=/);
  // The unrelated status-change feed is hidden on filtered views so it can't
  // be mistaken for results; the heading names the filters instead.
  assert.doesNotMatch(html, /Recently changed status/);
  assert.match(html, /<h2 style="margin:0;">\d[\d,]* permits? · Ballard · /);
  assert.match(html, /pending/);
  assert.match(html, /active/);
  assert.match(html, /<meta name="robots" content="noindex,follow">/);
  assert.match(html, /<link rel="canonical" href="https:\/\/buildingseattle\.com\/permits">/);
});

test("GET /permits aligns search and social metadata with its SDCI research guide", async () => {
  const response = await worker.fetch(new Request("http://example.com/permits"), createEnv(), createCtx());

  assert.equal(response.status, 200);
  const html = await response.text();
  const title = "Seattle Building Permits & SDCI Records | Building Seattle";
  const description =
    "Search Seattle building permits, project descriptions, status changes, contractors, valuations, and property history in public SDCI records refreshed daily.";

  const encodedTitle = title.replace("&", "&amp;");
  assert.ok(html.includes(`<title>${encodedTitle}</title>`));
  assert.ok(html.includes(`<meta name="description" content="${description}">`));
  assert.ok(html.includes(`<meta property="og:title" content="${encodedTitle}">`));
  assert.ok(html.includes(`<meta property="og:description" content="${description}">`));
  assert.ok(html.includes(`<meta name="twitter:title" content="${encodedTitle}">`));
  assert.ok(html.includes(`<meta name="twitter:description" content="${description}">`));

  const guide = html.match(/<section class="permit-guide"[^>]*>([\s\S]*?)<\/section>/)?.[1] || "";
  assert.match(guide, /<h2[^>]*>How to search Seattle permit records<\/h2>/);
  assert.match(guide, /href="\/methodology"/);
  assert.match(guide, /href="\/contractors"/);
  assert.match(guide, /href="\/neighborhoods"/);
  assert.match(guide, /href="\/addresses"/);
  assert.ok(
    html.indexOf('<form class="filters"') < html.indexOf('<section class="permit-guide"'),
    "search form should come before the explainer",
  );
});

test("GET /permits falls back to legacy search columns when graph columns are missing", async () => {
  const env = createEnv();
  const queries = [];
  const originalPrepare = env.DB.prepare;
  env.DB.prepare = (query) => {
    queries.push(query);
    if (query.includes("detailed_description")) {
      throw new Error("no such column: p.detailed_description");
    }
    return originalPrepare(query);
  };

  const response = await worker.fetch(new Request("http://example.com/permits?q=Tower"), env, createCtx());

  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /\/permits\/PERM123/);
  assert.match(html, /407 Stewart St, Seattle, WA/);

  const permitQueries = queries.filter((query) => query.includes("FROM permits p"));
  assert.equal(permitQueries.length, 3);
  assert.match(permitQueries[0], /detailed_description/);
  assert.doesNotMatch(permitQueries[1], /detailed_description|JOIN addresses/);
  assert.doesNotMatch(permitQueries[2], /detailed_description|JOIN addresses/);
});

test("GET /admin rejects public requests before reading dashboard data", async () => {
  const response = await worker.fetch(new Request("http://example.com/admin"), createEnv(), createCtx());

  assert.equal(response.status, 401);
  assert.match(response.headers.get("Content-Type") || "", /application\/json/);
});

test("admin rejects a spoofed CF-Access JWT when Access verification is not configured", async () => {
  const env = createEnv();
  env.ADMIN_API_TOKEN = "test-admin-token";

  const response = await worker.fetch(
    new Request("http://example.com/admin", {
      headers: { "CF-Access-Jwt-Assertion": "header.payload.signature" },
    }),
    env,
    createCtx(),
  );

  assert.equal(response.status, 401);
});

test("admin accepts the configured X-Admin-Token", async () => {
  const env = createEnv();
  env.ADMIN_API_TOKEN = "test-admin-token";

  const response = await worker.fetch(
    new Request("http://example.com/admin", {
      headers: { "X-Admin-Token": "test-admin-token" },
    }),
    env,
    createCtx(),
  );

  assert.equal(response.status, 200);
  assert.match(await response.text(), /System Health/);
});

test("api/user rejects a spoofed CF-Access JWT when Access verification is not configured", async () => {
  const response = await worker.fetch(
    new Request("http://example.com/api/user", {
      headers: { "CF-Access-Jwt-Assertion": "header.payload.signature" },
    }),
    createEnv(),
    createCtx(),
  );

  assert.equal(response.status, 401);
});

test("POST /leads/batch requires the ingest token", async () => {
  const env = createEnv();
  const response = await worker.fetch(
    new Request("http://example.com/leads/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: [{ email: "a@example.com", company: "Acme", interest: "contractor" }] }),
    }),
    env,
    createCtx(),
  );

  assert.equal(response.status, 401);
  assert.equal(env._state.leads.length, 0);
});

test("POST /leads/batch accepts valid items with the ingest token and rejects invalid rows", async () => {
  const env = createEnv();
  const response = await worker.fetch(
    new Request("http://example.com/leads/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ingest-Token": "test-ingest-token" },
      body: JSON.stringify({
        items: [
          { email: "A@Example.com", company: "Acme", interest: "contractor" },
          { email: "not-an-email", company: "Acme", interest: "contractor" },
          { email: "missing@example.com", company: "", interest: "contractor" },
        ],
      }),
    }),
    env,
    createCtx(),
  );

  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.processed, 3);
  assert.equal(payload.results.filter((item) => item.status === "success").length, 1);
  assert.equal(env._state.leads.length, 1);
  assert.equal(env._state.leads[0].email, "a@example.com");
});

test("POST /leads/batch caps batch size at 500 records", async () => {
  const env = createEnv();
  const items = Array.from({ length: 501 }, (_, index) => ({
    email: `lead${index}@example.com`,
    company: "Acme",
    interest: "contractor",
  }));
  const response = await worker.fetch(
    new Request("http://example.com/leads/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ingest-Token": "test-ingest-token" },
      body: JSON.stringify({ items }),
    }),
    env,
    createCtx(),
  );

  assert.equal(response.status, 400);
  assert.equal(env._state.leads.length, 0);
});

test("rendered pages ship a visible :focus-visible ring", async () => {
  const response = await worker.fetch(new Request("http://example.com/permits"), createEnv(), createCtx());
  const html = await response.text();

  assert.match(html, /:focus-visible\s*\{\s*outline:\s*2px solid var\(--accent\)/);
});

test("homepage no longer removes focus outlines from form fields", async () => {
  const response = await worker.fetch(new Request("http://example.com/"), createEnv(), createCtx());
  const html = await response.text();

  assert.match(html, /:focus-visible\s*\{[^}]*outline:\s*3px solid var\(--focus\)/);
  assert.doesNotMatch(html, /outline:\s*none/);
});

test("HTML and JSON responses include baseline security headers", async () => {
  const htmlResponse = await worker.fetch(new Request("http://example.com/permits"), createEnv(), createCtx());
  const jsonResponse = await worker.fetch(new Request("http://example.com/api/permits"), createEnv(), createCtx());

  for (const response of [htmlResponse, jsonResponse]) {
    assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(response.headers.get("Referrer-Policy"), "strict-origin-when-cross-origin");
    assert.match(response.headers.get("Strict-Transport-Security") || "", /max-age=/);
  }

  assert.match(htmlResponse.headers.get("Content-Security-Policy-Report-Only") || "", /frame-ancestors 'none'/);
});

test("GET /api/permits honors bounded per_page requests", async () => {
  const response = await worker.fetch(new Request("http://example.com/api/permits?per_page=1"), createEnv(), createCtx());

  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.per_page, 1);
  assert.equal(payload.results.length, 1);
});

test("permit browser escapes permit and contractor data before rendering HTML", async () => {
  const env = createEnv();
  env._state.permits[0].address = `<img src=x onerror=alert(1)>`;
  env._state.permits[0].description = `<script>alert("permit")</script>`;
  env._state.permits[0].contractor_name = `<b>Unsafe Contractor</b>`;

  const response = await worker.fetch(new Request("http://example.com/permits"), env, createCtx());
  const html = await response.text();

  assert.doesNotMatch(html, /<img src=x onerror=alert\(1\)>/);
  assert.doesNotMatch(html, /<script>alert\("permit"\)<\/script>/);
  assert.doesNotMatch(html, /<b>Unsafe Contractor<\/b>/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /&lt;script&gt;alert\(&quot;permit&quot;\)&lt;\/script&gt;/);
});

test("/favicon.ico is the 32px site icon, served as a static asset", () => {
  const bytes = new Uint8Array(readFileSync(new URL("../public/favicon.ico", import.meta.url)));
  assert.equal(bytes.length, 895);
  assert.deepEqual([...bytes.slice(16, 24)], [0, 0, 0, 32, 0, 0, 0, 32]);
  const headers = readFileSync(new URL("../public/_headers", import.meta.url), "utf8");
  assert.match(headers, /\/favicon\.ico\n\s+Cache-Control: public, max-age=604800, immutable/);
});

test("/icons are square install icons at their declared dimensions, served as static assets", () => {
  for (const [size, expectedLength] of [
    [32, 895],
    [192, 1367],
    [512, 3605],
  ]) {
    const bytes = new Uint8Array(readFileSync(new URL(`../public/icons/icon-${size}.png`, import.meta.url)));
    assert.equal(bytes.length, expectedLength);
    assert.deepEqual([...bytes.slice(16, 24)], [
      (size >>> 24) & 255,
      (size >>> 16) & 255,
      (size >>> 8) & 255,
      size & 255,
      (size >>> 24) & 255,
      (size >>> 16) & 255,
      (size >>> 8) & 255,
      size & 255,
    ]);
  }
});

test("GET /sitemap.xml returns a category index and splits large sections", async () => {
  const env = createSitemapEnv({
    statsByType: {
      "permits-strong": { total: 45001, lastmod: "2026-06-11" },
      "permits-medium": { total: 4, lastmod: "2026-06-13" },
      "permits-thin": { total: 1, lastmod: "2026-06-08" },
      addresses: { total: 2, lastmod: "2026-06-12" },
      projects: { total: 0, lastmod: null },
      contractors: { total: 3, lastmod: "2026-06-10" },
      neighborhoods: { total: 1, lastmod: "2026-06-09" },
    },
  });

  const response = await worker.fetch(new Request("http://example.com/sitemap.xml"), env, createCtx());
  const xml = await response.text();

  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Type") || "", /application\/xml/);
  assert.match(xml, /<sitemapindex/);
  assert.match(xml, /https:\/\/buildingseattle\.com\/sitemaps\/static\.xml/);
  // The permit sitemap is split by record strength (strong / medium / thin);
  // each tier pages on its own, and the old single permits-N files are gone.
  assert.match(xml, /https:\/\/buildingseattle\.com\/sitemaps\/permits-strong-1\.xml/);
  assert.match(xml, /https:\/\/buildingseattle\.com\/sitemaps\/permits-strong-2\.xml/);
  assert.match(xml, /https:\/\/buildingseattle\.com\/sitemaps\/permits-medium-1\.xml/);
  assert.match(xml, /https:\/\/buildingseattle\.com\/sitemaps\/permits-thin-1\.xml/);
  assert.doesNotMatch(xml, /permits-medium-2\.xml|permits-thin-2\.xml/);
  assert.doesNotMatch(xml, /sitemaps\/permits-\d+\.xml/);
  // static.xml carries the newest permit lastmod across the three tiers.
  assert.match(xml, /static\.xml<\/loc>\s*<lastmod>2026-06-13<\/lastmod>/);
  assert.match(xml, /https:\/\/buildingseattle\.com\/sitemaps\/addresses-1\.xml/);
  assert.match(xml, /https:\/\/buildingseattle\.com\/sitemaps\/contractors-1\.xml/);
  assert.match(xml, /https:\/\/buildingseattle\.com\/sitemaps\/neighborhoods\.xml/);
  assert.doesNotMatch(xml, /projects-1\.xml/);
  assert.doesNotMatch(xml, /<priority>|<changefreq>/);
});

test("GET /sitemaps/permits-strong-1.xml returns canonical URLs with accurate lastmod values", async () => {
  const env = createSitemapEnv({
    statsByType: {
      "permits-strong": { total: 2, lastmod: "2026-06-11" },
    },
    rowsByType: {
      "permits-strong": [
        { slug: "PERM 1 & A", lastmod: "2026-06-11" },
        { slug: "PERM-2", lastmod: "2026-06-12" },
      ],
    },
  });

  const response = await worker.fetch(
    new Request("http://example.com/sitemaps/permits-strong-1.xml"),
    env,
    createCtx(),
  );
  const xml = await response.text();

  assert.equal(response.status, 200);
  assert.match(xml, /<urlset/);
  assert.match(xml, /https:\/\/buildingseattle\.com\/permits\/PERM%201%20%26%20A/);
  assert.match(xml, /<lastmod>2026-06-12<\/lastmod>/);
  assert.equal((xml.match(/<url>/g) || []).length, 2);
  assert.doesNotMatch(xml, /<priority>|<changefreq>/);
});

test("GET /data describes the shipped release, not live D1 counts (audit F6/E12/G11)", async () => {
  const env = createEnv();
  const queries = [];
  const prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = (sql) => { queries.push(sql); return prepare(sql); };
  const response = await worker.fetch(new Request("http://example.com/data"), env, createCtx());
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /The Seattle Permit Dataset/);
  assert.match(html, /gumroad\.com\/l\/seattle-permits/);
  assert.match(html, /utm_source=buildingseattle/);
  assert.match(html, /\$49/);
  assert.match(html, /\$89/);
  // Counts, coverage and version come from the release constants. The mock
  // DB holds 2 permits; none of its figures may leak onto the sales page.
  assert.equal(queries.filter((sql) => /FROM permits/i.test(sql)).length, 0, "the /data page reads no live counts");
  assert.match(html, /15,581/);
  assert.match(html, /2,367/);
  assert.match(html, /\$11\.3B/);
  assert.match(html, /applied for May 15, 2024 to November 6, 2026/);
  assert.match(html, /Release 2026-11, built November 8, 2026/);
  assert.doesNotMatch(html, /\$0\.06B|\$12B\+|13,000\+|2,000\+/);
  // No coverage overclaims or the old "parcel numbers" claim.
  assert.doesNotMatch(html, /Every construction permit|Every Seattle construction permit|Everything on this site/i);
  assert.doesNotMatch(html, /parcel numbers,/i);
  assert.match(html, /City of Seattle/);
  // Tier differences are explicit.
  assert.match(html, /<table class="tier-table">/);
  assert.match(html, /Contractor CSV: 2,367 contractors/);
  assert.match(html, /"version":"2026-11"/);
  assert.match(html, /"temporalCoverage":"2024-05-15\/2026-11-06"/);
  assert.match(html, /href="\/privacy"/);
});

test("trust, dataset, API, and error pages ship complete metadata and schema", async () => {
  const pages = [
    { path: "/about", expectedType: "AboutPage" },
    { path: "/data", expectedType: "Dataset" },
    { path: "/api-docs", expectedType: "TechArticle" },
  ];

  for (const { path, expectedType } of pages) {
    const response = await worker.fetch(new Request(`http://example.com${path}`), createEnv(), createCtx());
    const html = await response.text();
    assert.equal(response.status, 200, `${path} should render`);

    const title = html.match(/<title>([^<]+)<\/title>/)?.[1] || "";
    assert.ok(title.length > 0 && title.length <= 70, `${path} title is ${title.length} characters`);
    const description = html.match(/<meta name="description" content="([^"]+)"/i)?.[1] || "";
    assert.ok(description.length > 0 && description.length <= 160, `${path} description is ${description.length} characters`);

    assert.match(html, /<meta name="robots" content="index,follow,max-image-preview:large">/, `${path} robots`);
    assert.ok(html.includes(`<link rel="canonical" href="https://buildingseattle.com${path}">`), `${path} canonical`);
    assert.match(html, /<meta name="twitter:card" content="summary_large_image">/, `${path} twitter card`);
    assert.match(html, /<meta name="twitter:image" content="https:\/\/buildingseattle\.com\/social\/insight\.png">/, `${path} twitter image`);
    assert.match(html, /<meta property="og:image:width" content="1200">/, `${path} og image width`);
    assert.match(html, /<a class="skip-link" href="#main-content">Skip to content<\/a>/, `${path} skip link`);
    assert.match(html, /<main id="main-content"/, `${path} main landmark`);

    // Heading levels must nest without skipping.
    const levels = [...html.matchAll(/<h([1-6])[\s>]/gi)].map((match) => Number(match[1]));
    assert.equal(levels.filter((level) => level === 1).length, 1, `${path} has exactly one h1`);
    for (let i = 1; i < levels.length; i += 1) {
      assert.ok(levels[i] - levels[i - 1] <= 1, `${path} heading skip: h${levels[i - 1]} to h${levels[i]}`);
    }

    // Every JSON-LD block must parse, and the route must declare its own type.
    const blocks = [...html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)].map((match) => match[1]);
    assert.ok(blocks.length > 0, `${path} ships JSON-LD`);
    const types = [];
    const visit = (value) => {
      if (!value || typeof value !== "object") return;
      if (Array.isArray(value)) { value.forEach(visit); return; }
      if (value["@type"]) [].concat(value["@type"]).forEach((type) => typeof type === "string" && types.push(type));
      Object.values(value).forEach(visit);
    };
    blocks.map((block) => JSON.parse(block)).forEach(visit);
    assert.ok(types.includes(expectedType), `${path} should declare ${expectedType}, found ${types.join(", ")}`);
    assert.ok(types.includes("BreadcrumbList"), `${path} should declare BreadcrumbList`);
  }

  const notFound = await worker.fetch(new Request("http://example.com/definitely-missing-page"), createEnv(), createCtx());
  const notFoundHtml = await notFound.text();
  assert.equal(notFound.status, 404);
  assert.match(notFoundHtml, /<meta name="robots" content="noindex">/);
  assert.doesNotMatch(notFoundHtml, /rel="canonical"/);
});

test("GET /sitemaps/static.xml lists the public aggregate pages", async () => {
  const env = createSitemapEnv({
    statsByType: {
      "permits-strong": { total: 2, lastmod: "2026-06-11" },
    },
  });

  const response = await worker.fetch(new Request("http://example.com/sitemaps/static.xml"), env, createCtx());
  const xml = await response.text();

  assert.equal(response.status, 200);
  assert.equal((xml.match(/<url>/g) || []).length, 23);
  assert.match(xml, /<loc>https:\/\/buildingseattle\.com\/alerts<\/loc>/);
  assert.match(xml, /<loc>https:\/\/buildingseattle\.com\/privacy<\/loc>/);
  assert.match(xml, /https:\/\/buildingseattle\.com\/api-docs/);
  assert.match(xml, /https:\/\/buildingseattle\.com\/insights\/network/);
  assert.match(xml, /https:\/\/buildingseattle\.com\/insights\/adu-dadu/);
  assert.match(xml, /https:\/\/buildingseattle\.com\/insights\/commercial-projects/);
  assert.match(xml, /https:\/\/buildingseattle\.com\/insights\/multifamily-pipeline/);
  assert.match(xml, /https:\/\/buildingseattle\.com\/insights\/tenant-improvements/);
  assert.match(xml, /https:\/\/buildingseattle\.com\/methodology/);
  assert.match(xml, /https:\/\/buildingseattle\.com\/data/);
  assert.match(xml, /https:\/\/buildingseattle\.com\/contractors/);
  assert.match(xml, /https:\/\/buildingseattle\.com\/neighborhoods/);
  assert.match(xml, /<lastmod>2026-06-11<\/lastmod>/);
});

test("GET /sitemaps/static.xml omits the ADU tracker while its page is noindex", async () => {
  const env = createSitemapEnv({
    statsByType: {
      "permits-strong": { total: 2, lastmod: "2026-06-11" },
    },
    aduAvailable: false,
  });

  const response = await worker.fetch(new Request("http://example.com/sitemaps/static.xml"), env, createCtx());
  const xml = await response.text();

  assert.equal(response.status, 200);
  assert.equal((xml.match(/<url>/g) || []).length, 22);
  assert.doesNotMatch(xml, /https:\/\/buildingseattle\.com\/insights\/adu-dadu/);
});

test("out-of-range sitemap pages return 404", async () => {
  const env = createSitemapEnv({
    statsByType: {
      "permits-strong": { total: 2, lastmod: "2026-06-11" },
    },
  });

  const response = await worker.fetch(
    new Request("http://example.com/sitemaps/permits-strong-2.xml"),
    env,
    createCtx(),
  );

  assert.equal(response.status, 404);
});

test("the retired single permit sitemap and malformed tier paths return 404", async () => {
  const env = createSitemapEnv({
    statsByType: {
      "permits-strong": { total: 2, lastmod: "2026-06-11" },
      "permits-medium": { total: 2, lastmod: "2026-06-11" },
      "permits-thin": { total: 2, lastmod: "2026-06-11" },
    },
  });

  for (const path of [
    "/sitemaps/permits-1.xml",
    "/sitemaps/permits.xml",
    "/sitemaps/permits-strong.xml",
    "/sitemaps/permits-strong-0.xml",
    "/sitemaps/permits-thin-01.xml",
    "/sitemaps/permits--1.xml",
    "/sitemaps/permits-weak-1.xml",
    "/sitemaps/constructor-1.xml",
    "/sitemaps/static-1.xml",
  ]) {
    const response = await worker.fetch(new Request(`http://example.com${path}`), env, createCtx());
    assert.equal(response.status, 404, path);
  }
});

test("entity hub pages use the entity-graph schema, expose links, and safely serialize JSON-LD", async () => {
  const cases = [
    {
      type: "contractors",
      pathPrefix: "/contractor/",
      sqlFragments: ["FROM people_orgs o", "JOIN permit_participants pp", "JOIN permits p", "pp.role = 'contractor'"],
    },
    {
      type: "neighborhoods",
      pathPrefix: "/neighborhood/",
      sqlFragments: ["FROM neighborhoods n", "JOIN address_neighborhoods an", "JOIN permits p"],
    },
    {
      type: "projects",
      pathPrefix: "/project/",
      sqlFragments: ["FROM projects pr", "JOIN project_permits pp", "JOIN permits p", "LEFT JOIN addresses a"],
    },
    {
      type: "addresses",
      pathPrefix: "/address/",
      sqlFragments: ["FROM addresses a", "JOIN permits p"],
    },
  ];

  for (const testCase of cases) {
    let seenSql = "";
    const items = [
      {
        slug: "dangerous",
        label: 'Dangerous </script><script>alert("hub")</script>',
        detail: "Seattle construction activity",
        permit_count: 27,
        total_value: 12000000,
      },
    ];
    const env = {
      DB: {
        prepare(sql) {
          seenSql = sql;
          return {
            async all() {
              if (sql.includes("seo-hub:" + testCase.type)) return { results: items };
              throw new Error("unexpected hub query");
            },
            bind() { return this; },
            async run() { return {}; },
          };
        },
      },
    };

    const response = await worker.fetch(new Request("http://example.com/" + testCase.type), env, createCtx());
    const html = await response.text();

    assert.equal(response.status, 200);
    assert.match(
      html,
      new RegExp('<link rel="canonical" href="https:\\/\\/buildingseattle\\.com\\/' + testCase.type + '">'),
    );
    assert.match(html, /<meta name="robots" content="index,follow,max-image-preview:large">/);
    assert.match(html, /<meta property="og:image:width" content="1200">/);
    assert.ok(html.includes(`<meta name="twitter:image" content="https://buildingseattle.com/social/${testCase.type === "addresses" ? "address" : testCase.type.replace(/s$/, "")}.png">`));
    assert.match(html, /<meta property="og:image:type" content="image\/png">/);
    assert.ok(html.includes('href="' + testCase.pathPrefix + 'dangerous"'));
    assert.match(html, /"@type":"ItemList"/);
    if (testCase.type === "projects") {
      assert.match(html, /Seattle Construction Projects by Permit Activity/);
      assert.doesNotMatch(html, /Active Seattle Construction Projects/);
    }
    assert.ok(html.includes("\\u003c/script>\\u003cscript>alert"));
    assert.doesNotMatch(html, /<\/script><script>alert\("hub"\)<\/script>/);

    assert.ok(seenSql.includes("seo-hub:" + testCase.type));
    for (const fragment of testCase.sqlFragments) assert.ok(seenSql.includes(fragment));
  }
});

test("entity hubs paginate deterministically and noindex bounded filter states", async () => {
  let seenSql = "";
  let seenBinds = [];
  const items = Array.from({ length: 49 }, (_, index) => ({
    slug: `contractor-${index}`,
    label: `Contractor ${index}`,
    detail: "organization",
    permit_count: 10,
    total_value: 2000000,
    latest_activity: "2026-07-20",
  }));
  const env = {
    DB: {
      prepare(sql) {
        seenSql = sql;
        return {
          bind(...binds) {
            seenBinds = binds;
            return this;
          },
          async all() {
            return { results: items };
          },
        };
      },
    },
  };
  const response = await worker.fetch(
    new Request(
      "http://example.com/contractors?page=3&sort=value&activity=active&neighborhood=Ballard&permit_type=Construction&min_value=1000000",
    ),
    env,
    createCtx(),
  );
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /<meta name="robots" content="noindex,follow">/);
  assert.match(html, /<link rel="canonical" href="https:\/\/buildingseattle\.com\/contractors">/);
  assert.match(html, /rel="prev"/);
  assert.match(html, /rel="next"/);
  assert.match(seenSql, /p\.neighborhood = \?/);
  assert.match(seenSql, /p\.type = \?/);
  assert.match(seenSql, /lower\(COALESCE\(p\.status/);
  // Minimum-value filters use the counted value (repeated demolition valuations once).
  assert.match(seenSql, /HAVING COALESCE\(SUM\(\(CASE WHEN p\.permit_number LIKE '%-DM'[\s\S]*?END\)\), 0\) >= \?/);
  assert.match(seenSql, /ORDER BY total_value DESC, permit_count DESC, o.slug ASC/);
  assert.match(seenSql, /LIMIT 49 OFFSET 96/);
  assert.deepEqual(seenBinds, ["Ballard", "Construction", 1000000]);
});

test("project views expose explicit active, recent, and all-time criteria", async () => {
  const queries = [];
  const env = {
    DB: {
      prepare(sql) {
        queries.push(sql);
        return {
          bind() {
            return this;
          },
          async all() {
            return {
              results: [{
                slug: "project-one",
                label: "Project One",
                detail: "1 Main St",
                permit_count: 2,
                total_value: 4000000,
                latest_activity: "2026-07-20",
              }],
            };
          },
        };
      },
    },
  };
  for (const view of ["active", "recent", "all"]) {
    const response = await worker.fetch(
      new Request(`http://example.com/projects?view=${view}`),
      env,
      createCtx(),
    );
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /<meta name="robots" content="noindex,follow">/);
  }
  const defaultResponse = await worker.fetch(new Request("http://example.com/projects"), env, createCtx());
  assert.match(await defaultResponse.text(), /<meta name="robots" content="index,follow,max-image-preview:large">/);
  assert.ok(queries.some((sql) => sql.includes("lower(COALESCE(p.status")));
  assert.ok(queries.some((sql) => sql.includes("date('now', '-365 days')")));
});

test("address hub filters by bounded latest activity, neighborhood, permit count, and value", async () => {
  let seenSql = "";
  let seenBinds = [];
  const env = {
    DB: {
      prepare(sql) {
        seenSql = sql;
        return {
          bind(...binds) {
            seenBinds = binds;
            return this;
          },
          async all() {
            return { results: [] };
          },
        };
      },
    },
  };
  const response = await worker.fetch(
    new Request("http://example.com/addresses?activity=recent90&neighborhood=Ballard&min_permits=5&min_value=1000000"),
    env,
    createCtx(),
  );
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /<meta name="robots" content="noindex,follow">/);
  assert.match(html, /<link rel="canonical" href="https:\/\/buildingseattle\.com\/addresses">/);
  assert.match(html, /<option value="recent90" selected>Past 90 days<\/option>/);
  assert.match(seenSql, /p\.neighborhood = \?/);
  assert.match(seenSql, /date\('now', '-90 days'\)/);
  // The hub only lists addresses with more than one permit (single-permit
  // addresses are noindex), then applies the requested filters.
  assert.match(seenSql, /HAVING COUNT\(DISTINCT p\.id\) >= 2 AND COALESCE\(SUM\(\(CASE WHEN p\.permit_number LIKE '%-DM'[\s\S]*?END\)\), 0\) >= \? AND COUNT\(DISTINCT p\.id\) >= \?/);
  assert.deepEqual(seenBinds, ["Ballard", 1000000, 5]);
});

test("market-segment landing pages render source-backed reports", async () => {
  const env = {
    DB: {
      prepare(sql) {
        return {
          bind() {
            return this;
          },
          async first() {
            if (sql.includes(":totals")) {
              return {
                total: 12,
                total_value: 42000000,
                issued: 8,
                active: 5,
                updated_through: "2026-07-26",
              };
            }
            return null;
          },
          async all() {
            if (sql.includes(":year")) return { results: [{ year: "2026", permits: 12, total_value: 42000000 }] };
            if (sql.includes(":neighborhood")) return { results: [{ label: "Downtown", permits: 8, total_value: 38000000 }] };
            if (sql.includes(":recent")) {
              return {
                results: [{
                  permit_number: "TEST-CN",
                  address: "1 Main St",
                  neighborhood: "Downtown",
                  status: "active",
                  type: "Commercial",
                  value: 5000000,
                  activity_date: "2026-07-26",
                }],
              };
            }
            return { results: [] };
          },
        };
      },
    },
  };

  for (const path of [
    "/insights/multifamily-pipeline",
    "/insights/commercial-projects",
    "/insights/tenant-improvements",
  ]) {
    const response = await worker.fetch(new Request(`http://example.com${path}`), env, createCtx());
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.match(html, /<meta name="robots" content="index,follow,max-image-preview:large">/);
    assert.match(html, /"@type":"Dataset"/);
    assert.match(html, /"@type":"Article"/);
    assert.match(html, /TEST-CN/);
    assert.match(html, /Read the full methodology and limitations/);
  }
});

test("methodology page documents source, freshness, matching, and cost limitations", async () => {
  const env = {
    DB: {
      prepare(sql) {
        assert.match(sql, /data-freshness/);
        return {
          bind() {
            return this;
          },
          async first() {
            return { updated_through: "2026-07-26", permit_count: 13623 };
          },
        };
      },
    },
  };
  const response = await worker.fetch(new Request("http://example.com/methodology"), env, createCtx());
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /13,623/);
  assert.match(html, /Declared permit value is not verified project cost/);
  assert.match(html, /Entity grouping is deterministic but inferred/);
  assert.match(html, /data\.seattle\.gov\/resource\/k44w-2dcq\.json/);
  assert.match(html, /"@type":"AboutPage"/);
});

test("social, OG and app-icon PNGs are static assets with immutable caching", async () => {
  // Served by the [assets] binding from public/ (moved out of inlined base64
  // in worker.js); the Worker no longer has routes for them.
  const png = (path) => new Uint8Array(readFileSync(new URL(`../public/${path}`, import.meta.url)));
  for (const type of ["permit", "contractor", "project", "address", "neighborhood", "insight"]) {
    const bytes = png(`social/${type}.png`);
    assert.deepEqual([...bytes.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.deepEqual([...bytes.slice(16, 24)], [0, 0, 4, 176, 0, 0, 2, 118], `${type} is 1200x630`);
  }
  assert.deepEqual([...png("og-image.png").slice(16, 24)], [0, 0, 4, 176, 0, 0, 2, 118]);
  for (const size of [32, 192, 512]) {
    const bytes = png(`icons/icon-${size}.png`);
    const width = (bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19];
    assert.equal(width, size);
  }
  assert.deepEqual(png("favicon.ico"), png("icons/icon-32.png"));

  const headers = readFileSync(new URL("../public/_headers", import.meta.url), "utf8");
  assert.match(headers, /\/social\/\*\n\s+Cache-Control: public, max-age=604800, immutable/);
  assert.match(headers, /\/icons\/\*\n\s+Cache-Control: public, max-age=604800, immutable/);

  const source = readFileSync(new URL("../worker.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /iVBORw0KGgo/, "no inlined base64 PNGs left in worker.js");

  const response = await worker.fetch(
    new Request("http://example.com/social/not-a-real-type.png"),
    createEnv(),
    createCtx(),
  );
  assert.equal(response.status, 404);
});

test("robots policy disallows AI training, /api/, and scrapers, and web manifest describes the app", async () => {
  const robots = await worker.fetch(new Request("http://example.com/robots.txt"), createEnv(), createCtx());
  const robotsText = await robots.text();
  assert.match(robotsText, /ai-train=no/);
  assert.match(robotsText, /^Disallow: \/api\/$/m);
  assert.match(robotsText, /^User-agent: ShapBot\nDisallow: \/$/m);
  assert.match(robotsText, /^User-agent: ClaudeBot\nDisallow: \/$/m);
  assert.doesNotMatch(robotsText, /^User-agent: Googlebot/m);
  const wildcardBlock = robotsText.split(/\n\n/)[0];
  assert.doesNotMatch(wildcardBlock, /^Disallow: \/$/m);
  const { robotsTxtProblems } = await import("../scripts/check_seo_health.mjs");
  assert.deepEqual(robotsTxtProblems(robotsText, "https://buildingseattle.com"), []);

  const manifest = await worker.fetch(new Request("http://example.com/site.webmanifest"), createEnv(), createCtx());
  assert.equal(manifest.headers.get("Content-Type"), "application/manifest+json; charset=utf-8");
  const payload = await manifest.json();
  assert.equal(payload.name, "Building Seattle");
  assert.deepEqual(payload.icons, [
    { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
    { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
  ]);
});

test("summarizePlanReview computes count, mean, median, p90, and day buckets", () => {
  const values = [10, 20, 30, 40, 200, -5, null, "x"];
  const s = summarizePlanReview(values);

  assert.equal(s.count, 5); // negatives and non-numerics dropped
  assert.equal(s.median, 30);
  assert.equal(s.mean, 60); // (10+20+30+40+200)/5
  assert.equal(s.max, 200);
  assert.equal(s.histogram.length, 6);
  // 10,20,30 land in 0–30; 40 in 31–60; 200 in 181–365
  assert.equal(s.histogram[0].count, 3);
  assert.equal(s.histogram[1].count, 1);
  assert.equal(s.histogram[4].count, 1);
});

test("summarizePlanReview handles empty input without dividing by zero", () => {
  const s = summarizePlanReview([]);
  assert.equal(s.count, 0);
  assert.equal(s.mean, 0);
  assert.equal(s.median, 0);
  assert.equal(s.p90, 0);
  assert.equal(s.histogram.reduce((sum, b) => sum + b.count, 0), 0);
});

test("percentileSorted interpolates between ranks", () => {
  assert.equal(percentileSorted([10, 20, 30, 40], 50), 25);
  assert.equal(percentileSorted([5], 90), 5);
  assert.equal(percentileSorted([], 50), 0);
});

test("summarizeDays returns count/mean/median/p90 and drops invalid values", () => {
  const s = summarizeDays([10, 20, 30, 40, null, -3, "x"]);
  assert.equal(s.count, 4);
  assert.equal(s.median, 25);
  assert.equal(s.mean, 25);
  assert.equal(s.p90, 37);

  const empty = summarizeDays([]);
  assert.deepEqual(empty, { count: 0, mean: 0, median: 0, p90: 0 });
});

test("summarizeNetHousing sums added/removed and computes net", () => {
  const s = summarizeNetHousing([
    { added: 10, removed: 2 },
    { added: 5, removed: 0 },
    { added: null, removed: "3" },
  ]);
  assert.equal(s.added, 15);
  assert.equal(s.removed, 5);
  assert.equal(s.net, 10);

  assert.deepEqual(summarizeNetHousing([]), { added: 0, removed: 0, net: 0 });
});

test("GET /api/pipeline returns a pipeline payload", async () => {
  const response = await worker.fetch(new Request("http://example.com/api/pipeline"), createEnv(), createCtx());

  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Type") || "", /application\/json/);
  const payload = await response.json();
  assert.ok(payload.stages, "stages present");
  assert.ok(payload.applied_to_issued, "apply→issue timing present");
  assert.ok(Array.isArray(payload.by_type));
});

test("GET /api/housing returns a housing payload", async () => {
  const response = await worker.fetch(new Request("http://example.com/api/housing"), createEnv(), createCtx());

  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Type") || "", /application\/json/);
  const payload = await response.json();
  assert.ok(payload.totals, "totals present");
  assert.ok(Array.isArray(payload.by_year));
  assert.ok(Array.isArray(payload.by_neighborhood));
});

function createAduTrackerEnv({ empty = false, failure = false } = {}) {
  const queries = [];
  return {
    _queries: queries,
    DB: {
      prepare(sql) {
        if (failure) throw new Error("D1 unavailable");
        queries.push(sql);
        const statement = {
          bind() {
            return statement;
          },
          async first() {
            if (sql.includes("adu-tracker:totals")) {
              return empty
                ? { total: 0, adu_count: 0, dadu_count: 0, total_value: 0, units_added: 0, issued: 0, active: 0 }
                : {
                    total: 12,
                    adu_count: 7,
                    dadu_count: 5,
                    total_value: 2400000,
                    units_added: 9,
                    issued: 8,
                    active: 3,
                    data_updated_through: "2026-07-25",
                  };
            }
            if (sql.includes("adu-tracker:index")) return { total: empty ? 0 : 12 };
            return null;
          },
          async all() {
            if (empty) return { results: [] };
            if (sql.includes("adu-tracker:by-year")) {
              return {
                results: [
                  { yr: "2025", permits: 5, adu_count: 3, dadu_count: 2 },
                  { yr: "2026", permits: 7, adu_count: 4, dadu_count: 3 },
                ],
              };
            }
            if (sql.includes("adu-tracker:by-neighborhood")) {
              return {
                results: [
                  { label: "West Seattle", permits: 6, adu_count: 3, dadu_count: 3, total_value: 1400000 },
                ],
              };
            }
            if (sql.includes("adu-tracker:recent")) {
              return {
                results: [
                  {
                    permit_number: "ADU-123",
                    address: "1234 Test Ave SW",
                    neighborhood: "West Seattle",
                    status: "active",
                    value: 350000,
                    housing_units_added: 1,
                    activity_date: "2026-07-20",
                    adu_type: "DADU",
                  },
                ],
              };
            }
            return { results: [] };
          },
          async run() {
            return {};
          },
        };
        return statement;
      },
    },
  };
}

test("GET /api/adu-dadu returns classified permit aggregates", async () => {
  const env = createAduTrackerEnv();
  const response = await worker.fetch(new Request("http://example.com/api/adu-dadu"), env, createCtx());

  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.deepEqual(payload.totals, {
    total: 12,
    adu_count: 7,
    dadu_count: 5,
    total_value: 2400000,
    units_added: 9,
    issued: 8,
    active: 3,
    data_updated_through: "2026-07-25",
  });
  assert.equal(payload.by_year[1].year, "2026");
  assert.equal(payload.by_neighborhood[0].label, "West Seattle");
  assert.equal(payload.recent[0].adu_type, "DADU");
  assert.ok(env._queries.every((sql) => sql.includes("adu_type")));
  assert.ok(env._queries.every((sql) => !sql.includes("detailed_description")));
  assert.equal(response.headers.get("X-Robots-Tag"), "noindex");
});

test("ADU classification migration backfills realistic permit descriptions", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE permits (
      id INTEGER PRIMARY KEY,
      permit_number TEXT UNIQUE,
      neighborhood TEXT,
      issued_date TEXT,
      applied_date TEXT,
      detailed_description TEXT,
      description TEXT,
      primary_property_use TEXT,
      dwelling_unit_type TEXT
    )
  `);
  const insert = db.prepare(`
    INSERT INTO permits (
      permit_number, neighborhood, issued_date, applied_date,
      detailed_description, description, primary_property_use, dwelling_unit_type
    ) VALUES (?, 'Seattle', '2026-01-01', '2025-12-01', ?, ?, ?, ?)
  `);
  const fixtures = [
    ["AADU", "", "SFR & AADU", "", ""],
    ["PLUS", "", "SFR+AADU+DADU", "", ""],
    ["DETACHED", "Construct detached ADU behind existing home", "", "", ""],
    ["DETACHED_INTERRUPTED", "", "Detached and attached accessory dwelling units", "", ""],
    ["DETACHED_TWO_UNIT", "", "Detached two-unit accessory dwelling", "", ""],
    ["ADU1", "", "Construct stacked ADU1 and ADU2", "", ""],
    ["DADU2", "", "Construct DADU2", "", ""],
    ["DADU_HASH", "", "Construct DADU#2", "", ""],
    ["EXPANDED", "", "New accessory dwelling unit", "", ""],
    ["COTTAGE", "", "New backyard cottage", "", ""],
    ["CONTROL", "", "Graduate studies tenant improvement", "", ""],
  ];
  for (const fixture of fixtures) insert.run(...fixture);

  const migration = readFileSync(
    new URL("../migrations/legacy/migration_permit_adu_classification.sql", import.meta.url),
    "utf8",
  );
  db.exec(migration);
  const rows = db
    .prepare(
      `SELECT permit_number, adu_type, adu_classification_version
       FROM permits
       ORDER BY permit_number`,
    )
    .all();
  assert.deepEqual(
    Object.fromEntries(rows.map((row) => [row.permit_number, row.adu_type])),
    {
      AADU: "ADU",
      ADU1: "ADU",
      COTTAGE: "DADU",
      DADU2: "DADU",
      DADU_HASH: "DADU",
      DETACHED: "DADU",
      DETACHED_INTERRUPTED: "DADU",
      DETACHED_TWO_UNIT: "DADU",
      EXPANDED: "ADU",
      PLUS: "DADU",
      CONTROL: null,
    },
  );
  assert.ok(rows.every((row) => row.adu_classification_version === ADU_CLASSIFICATION_VERSION));
  assert.deepEqual(
    db
      .prepare(`EXPLAIN QUERY PLAN SELECT * FROM permits WHERE adu_type = 'DADU'`)
      .all()
      .some((row) => String(row.detail).includes("idx_permits_adu_type")),
    true,
  );
  db.close();
});

// The migration backfills the table and buildAduReclassificationStatement keeps
// new/enriched permits in step, so the SQL predicate is the source of truth. This
// runs each fixture through the real migration and through the JS classifier and
// requires both to agree -- a divergence silently mislabels permits.
const ADU_DIFFERENTIAL_FIXTURES = [
  ["ADU", "SFR & AADU"],
  ["DADU", "SFR+AADU+DADU"],
  ["DADU", "Detached and attached accessory dwelling units"],
  ["DADU", "Detached two-unit accessory dwelling"],
  ["DADU", "Construct DADU#2"],
  ["ADU", "Construct stacked ADU1 and ADU2"],
  // Bracketed and quoted markers: SDCI wraps these constantly.
  ["DADU", "Construct WEST one-family dwelling [DADU] per plan."],
  ["DADU", 'Construct "DADU" per plan.'],
  ["ADU", "Construct [ADU] within existing basement"],
  // Plural markers.
  ["DADU", "12036 Hiram Pl NE for (2) new SFRs + (2) new DADUs"],
  ["DADU", "Two attached SFRs, one detached SFR and two DADUs at common wall"],
  // An AADU is attached by definition: an unrelated "detached" nearby must not
  // promote it to DADU.
  ["ADU", "Construct detached garage, alterations to existing SFR+AADU, per plan"],
  ["ADU", "Existing detached dwelling with AADU to remain"],
  [null, "Graduate studies tenant improvement"],
  [null, "Construct detached garage, per plan"],
  // Markers split across lines: the token rules are space-delimited, so the
  // normalizer has to flatten tabs and newlines too.
  ["DADU", "Construct detached\nADU behind home"],
  ["DADU", "Construct detached\tADU behind home"],
  ["DADU", "Construct detached\r\nADU behind home"],
  ["DADU", "Construct\nDADU behind home"],
  ["ADU", "Construct new\nADU in basement"],
];

test("ADU classification agrees between the migration SQL and the worker classifier", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE permits (
      id INTEGER PRIMARY KEY,
      permit_number TEXT UNIQUE,
      neighborhood TEXT,
      issued_date TEXT,
      applied_date TEXT,
      detailed_description TEXT,
      description TEXT,
      primary_property_use TEXT,
      dwelling_unit_type TEXT
    );
  `);
  const insert = db.prepare(
    `INSERT INTO permits (permit_number, description) VALUES (?, ?)`,
  );
  ADU_DIFFERENTIAL_FIXTURES.forEach(([, description], index) =>
    insert.run(`DIFF${index}`, description),
  );
  db.exec(
    readFileSync(new URL("../migrations/legacy/migration_permit_adu_classification.sql", import.meta.url), "utf8"),
  );
  const sqlResults = new Map(
    db
      .prepare(`SELECT permit_number, adu_type FROM permits`)
      .all()
      .map((row) => [row.permit_number, row.adu_type]),
  );
  db.close();

  ADU_DIFFERENTIAL_FIXTURES.forEach(([expected, description], index) => {
    assert.equal(sqlResults.get(`DIFF${index}`), expected, `migration: ${description}`);
    assert.equal(classifyAduPermit({ description }), expected, `worker: ${description}`);
  });
});

test("migration SQL and worker reclassification SQL do not drift", () => {
  const migration = readFileSync(
    new URL("../migrations/legacy/migration_permit_adu_classification.sql", import.meta.url),
    "utf8",
  );
  const collapse = (sql) => sql.replace(/\s+/g, " ").trim();
  for (const [label, sql] of [
    ["normalized text", ADU_NORMALIZED_TEXT_SQL],
    ["DADU predicate", ADU_DADU_SQL],
  ]) {
    assert.ok(
      collapse(migration).includes(collapse(sql)),
      `${label} in worker.js is missing from migration_permit_adu_classification.sql`,
    );
  }
  assert.match(migration, new RegExp(`adu_classification_version = ${ADU_CLASSIFICATION_VERSION}`));
});

test("GET /insights/adu-dadu renders an indexable tracker with methodology and recent permits", async () => {
  const env = createAduTrackerEnv();
  const response = await worker.fetch(new Request("http://example.com/insights/adu-dadu"), env, createCtx());
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /<link rel="canonical" href="https:\/\/buildingseattle\.com\/insights\/adu-dadu">/);
  assert.match(html, /<meta name="robots" content="index,follow,max-image-preview:large">/);
  assert.match(html, /Seattle ADU &amp; DADU permit timeline and tracker/i);
  assert.match(html, /12/);
  assert.match(html, /West Seattle/);
  assert.match(html, /href="\/permits\/ADU-123"/);
  assert.match(html, /ADU vs\. DADU/);
  assert.match(html, /matching permit records, not a count of guaranteed completed dwellings/i);
  assert.match(html, /"@type":"Dataset"/);
  assert.match(html, /"@type":"FAQPage"/);
  assert.match(html, /"dateModified":"2026-07-25"/);
  assert.match(html, /Source data updated through/);
  assert.match(html, /mentioning both attached and detached units is classified as DADU/);
  assert.match(html, /href="\/api\/adu-dadu"/);
});

test("GET /insights/adu-dadu noindexes an empty classification result", async () => {
  const response = await worker.fetch(
    new Request("http://example.com/insights/adu-dadu"),
    createAduTrackerEnv({ empty: true }),
    createCtx(),
  );
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /<meta name="robots" content="noindex,follow">/);
  assert.match(html, /ADU data is being classified/);
});

test("ADU tracker failures return uncached 503 responses instead of transient noindex pages", async () => {
  for (const path of ["/api/adu-dadu", "/insights/adu-dadu"]) {
    const response = await worker.fetch(
      new Request(`http://example.com${path}`),
      createAduTrackerEnv({ failure: true }),
      createCtx(),
    );
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal(response.headers.get("Retry-After"), "300");
  }
});

test("GET /insights renders the insights index with all three reports", async () => {
  const response = await worker.fetch(new Request("http://example.com/insights"), createEnv(), createCtx());

  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Type") || "", /text\/html/);
  const html = await response.text();
  assert.match(html, /Plan review times/i);
  assert.match(html, /permit pipeline/i);
  assert.match(html, /Housing units tracker/i);
  assert.match(html, /ADU &amp; DADU timeline and tracker/i);
  assert.match(html, /href="\/insights\/adu-dadu"/);
  assert.match(html, /href="\/insights\/pipeline"/);
});

test("GET /insights/pipeline and /insights/housing render", async () => {
  for (const path of ["/insights/pipeline", "/insights/housing"]) {
    const response = await worker.fetch(new Request(`http://example.com${path}`), createEnv(), createCtx());
    assert.equal(response.status, 200, `${path} status`);
    const html = await response.text();
    assert.match(html, /Insights/);
  }
});

test("projectSeattle maps the bounding box corners into the padded canvas", () => {
  const W = 470;
  const H = 820;
  const pad = 40;
  // North-west corner (max lat, min lng) projects to top-left of the inner area.
  const [x0, y0] = projectSeattle(47.745, -122.435, W, H, pad);
  assert.ok(Math.abs(x0 - pad) < 0.01, "min lng -> left pad");
  assert.ok(Math.abs(y0 - pad) < 0.01, "max lat -> top pad");
  // South-east corner (min lat, max lng) projects to bottom-right of inner area.
  const [x1, y1] = projectSeattle(47.5, -122.245, W, H, pad);
  assert.ok(Math.abs(x1 - (W - pad)) < 0.01, "max lng -> right pad");
  assert.ok(Math.abs(y1 - (H - pad)) < 0.01, "min lat -> bottom pad");
});

test("GET /api/map returns neighborhood aggregates", async () => {
  const response = await worker.fetch(new Request("http://example.com/api/map"), createEnv(), createCtx());
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Type") || "", /application\/json/);
  const payload = await response.json();
  assert.ok(Array.isArray(payload.neighborhoods));
  assert.ok("total_permits" in payload);
  assert.ok("mapped_count" in payload);
});

test("GET /api/contractor-scorecards returns ranked contractors", async () => {
  const response = await worker.fetch(
    new Request("http://example.com/api/contractor-scorecards"),
    createEnv(),
    createCtx(),
  );
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.ok(payload.totals, "totals present");
  assert.ok(Array.isArray(payload.top_by_permits));
  assert.ok(Array.isArray(payload.top_by_value));
});

test("GET /api/network returns nodes and edges", async () => {
  const response = await worker.fetch(new Request("http://example.com/api/network"), createEnv(), createCtx());
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.ok(Array.isArray(payload.contractors));
  assert.ok(Array.isArray(payload.neighborhoods));
  assert.ok(Array.isArray(payload.edges));
});

test("GET /insights lists all seven reports", async () => {
  const response = await worker.fetch(new Request("http://example.com/insights"), createEnv(), createCtx());
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /Construction activity map/i);
  assert.match(html, /Contractor scorecards/i);
  assert.match(html, /Who builds where/i);
  assert.match(html, /ADU &amp; DADU timeline and tracker/i);
  assert.match(html, /href="\/insights\/map"/);
  assert.match(html, /href="\/insights\/network"/);
});

test("GET /insights/map, /insights/contractors, /insights/network render", async () => {
  for (const path of ["/insights/map", "/insights/contractors", "/insights/network"]) {
    const response = await worker.fetch(new Request(`http://example.com${path}`), createEnv(), createCtx());
    assert.equal(response.status, 200, `${path} status`);
    const html = await response.text();
    assert.match(html, /Insights/);
  }
});

test("GET /api/plan-review returns a plan-review summary payload", async () => {
  const response = await worker.fetch(new Request("http://example.com/api/plan-review"), createEnv(), createCtx());

  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Type") || "", /application\/json/);
  const payload = await response.json();
  assert.ok(payload.summary, "summary present");
  assert.equal(payload.summary.histogram.length, 6);
  assert.ok(Array.isArray(payload.by_type));
  assert.ok(Array.isArray(payload.by_neighborhood));
  assert.ok(Array.isArray(payload.by_cycles));
});

test("GET /insights/plan-review renders the insights page", async () => {
  const response = await worker.fetch(new Request("http://example.com/insights/plan-review"), createEnv(), createCtx());

  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Type") || "", /text\/html/);
  const html = await response.text();
  assert.match(html, /plan review/i);
  assert.match(html, /Insights/);
});

test("latestPermitActivity selects the newest SDCI source event, not row-touch timestamps", () => {
  // updated_at/created_at are bumped by every upsert, so they would report
  // the ingest date rather than permit activity (audit E14).
  assert.equal(latestPermitActivity([
    { issued_date: "2026-06-01", updated_at: "2026-07-30" },
    { applied_date: "2026-07-01", created_at: "2026-07-02" },
  ]), "2026-07-01");
  assert.equal(latestPermitActivity([{ applied_date: "2026-05-01", completed_date: "2026-08-02T00:00:00" }]), "2026-08-02");
  assert.equal(latestPermitActivity([{ updated_at: "2026-07-30" }]), null);
  assert.equal(latestPermitActivity([]), null);
});

test("address detail renders record-level freshness and methodology context", async () => {
  const env = {
    DB: {
      prepare(sql) {
        return {
          bind() { return this; },
          async first() {
            if (sql.includes("FROM addresses WHERE slug")) {
              return { id: 1, slug: "1-main-st", display_address: "1 Main St", city: "Seattle", state: "WA" };
            }
            return null;
          },
          async all() {
            if (sql.includes("FROM permits p LEFT JOIN contractors")) {
              return { results: [{ permit_number: "TEST-1", type: "Construction", status: "active", value: 100000, issued_date: "2026-07-30", updated_at: "2026-11-27" }] };
            }
            return { results: [] };
          },
        };
      },
    },
  };
  const response = await worker.fetch(new Request("http://example.com/address/1-main-st"), env, createCtx());
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /Latest permit activity on record here: Jul 30, 2026\./);
  assert.doesNotMatch(html, /Nov 27, 2026/);
  assert.match(html, /declared value is not verified project cost/i);
  assert.match(html, /Read the full methodology and limitations/);
});

test("plan-review landing page links neighborhood evidence and publishes source-backed structured data", async () => {
  const env = {
    DB: {
      prepare(sql) {
        return {
          bind() { return this; },
          async all() {
            if (sql.includes("MAX((SELECT n.slug")) {
              return { results: [{ label: "Ballard", slug: "ballard", cnt: 8, avg_days: 42 }] };
            }
            if (sql.includes("SELECT total_days_plan_review AS d")) {
              return { results: [{ d: 20 }, { d: 42 }, { d: 64 }] };
            }
            return { results: [] };
          },
          async first() {
            if (sql.includes("data-freshness")) return { updated_through: "2026-07-30" };
            return { avg_cycles: 2, avg_corrections: 12 };
          },
        };
      },
    },
  };
  const response = await worker.fetch(
    new Request("http://example.com/insights/plan-review"),
    env,
    createCtx(),
  );
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /href="\/neighborhood\/ballard">Ballard<\/a>/);
  assert.match(html, /"@type":"Dataset"/);
  assert.match(html, /"@type":"Article"/);
  assert.match(html, /"@type":"BreadcrumbList"/);
  assert.match(html, /"dateModified":"2026-07-30"/);
  assert.match(html, /data\.seattle\.gov\/resource\/k44w-2dcq\.json/);
});

test("GET /api/status-changes returns recent permit status transitions", async () => {
  const response = await worker.fetch(new Request("http://example.com/api/status-changes"), createEnv(), createCtx());

  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.total, 1);
  assert.equal(payload.results[0].permit_number, "PERM123");
  assert.equal(payload.results[0].previous_status, "pending");
  assert.equal(payload.results[0].new_status, "active");
});

test("GET /permits/:permit_number hides empty people cards and shows the email alert CTA", async () => {
  const response = await worker.fetch(new Request("http://example.com/permits/PERM123"), createEnv(), createCtx());

  assert.equal(response.status, 200);

  const html = await response.text();
  assert.match(html, /Email Me Permit Updates/i);
  assert.doesNotMatch(html, /Contact Property Owner/);
  assert.doesNotMatch(html, /Watch This Project/);
  assert.doesNotMatch(html, /Property Owner/);
  assert.doesNotMatch(html, /Applicant/);
  assert.doesNotMatch(html, /Architect/);
});

test("lead modals expose accessible dialog markup and associated labels", async () => {
  const response = await worker.fetch(new Request("http://example.com/permits/PERM123"), createEnv(), createCtx());

  assert.equal(response.status, 200);

  const html = await response.text();
  // Native <dialog> opened with showModal() supplies the dialog role, modality,
  // an inert background and Escape handling, so no hand-rolled ARIA is needed.
  assert.match(html, /<dialog id="leadModal"[^>]*aria-labelledby="leadModalTitle"/);
  // The dialog behaviour lives in a static script (the CSP forbids inline ones).
  assert.match(html, /<script src="\/brand\/permit-alert\.js" defer><\/script>/);
  const script = readFileSync(new URL("../public/brand/permit-alert.js", import.meta.url), "utf8");
  assert.match(script, /leadModal\.showModal\(\)/);
  assert.match(script, /addEventListener\('close', function \(\) \{[^}]*leadTrigger\.focus\(\)/);
  assert.match(script, /aria-describedby', 'lead-error'/);
  assert.doesNotMatch(script, /alert\(err\.message/);
  assert.match(html, /<iframe title="Map of /);
  assert.match(html, /aria-label="Close dialog"/);
  assert.match(html, /<label for="lead-email">Email \*<\/label>/);
  assert.match(html, /<input[^>]+id="lead-email"/);
});

test("permit alert form requests only an email and posts to the alert subscription endpoint", async () => {
  const response = await worker.fetch(new Request("http://example.com/permits/PERM123"), createEnv(), createCtx());
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /Email Me Permit Updates/i);
  assert.match(html, /data-permit-number="PERM123"/);
  assert.match(readFileSync(new URL("../public/brand/permit-alert.js", import.meta.url), "utf8"), /fetch\('\/alerts\/subscribe'/);
  assert.doesNotMatch(html, /name="company"/);
  assert.doesNotMatch(html, /name="interest"/);
  assert.match(html, /Check your inbox to confirm/i);
});

test("POST /alerts/subscribe creates a pending permit subscription and sends confirmation email", async () => {
  const env = createEnv();
  const response = await worker.fetch(
    new Request("http://example.com/alerts/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "Reader@Example.com", permit_number: "PERM123" }),
    }),
    env,
    createCtx(),
  );

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { success: true, status: "pending_confirmation" });
  assert.equal(env._state.alertSubscriptions.length, 1);
  assert.equal(env._state.alertSubscriptions[0].email, "reader@example.com");
  assert.equal(env._state.alertSubscriptions[0].permit_number, "PERM123");
  assert.equal(env._state.alertSubscriptions[0].status, "pending");
  assert.equal(env._state.sentEmails.length, 1);
  assert.match(env._state.sentEmails[0].subject, /Confirm permit alerts/i);
  assert.match(env._state.sentEmails[0].text, /\/alerts\/confirm\?token=/);
});

test("one email address can subscribe to multiple permits", async () => {
  const env = createEnv();

  for (const permitNumber of ["PERM123", "PERM456"]) {
    const response = await worker.fetch(
      new Request("http://example.com/alerts/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "reader@example.com", permit_number: permitNumber }),
      }),
      env,
      createCtx(),
    );
    assert.equal(response.status, 202);
  }

  assert.deepEqual(
    env._state.alertSubscriptions.map((subscription) => subscription.permit_number).sort(),
    ["PERM123", "PERM456"],
  );
});

test("confirmation activates a permit alert without replaying historical status changes", async () => {
  const env = createEnv();
  await subscribeAndConfirm(env);

  assert.equal(env._state.alertSubscriptions[0].status, "active");
  assert.equal(env._state.alertSubscriptions[0].last_notified_change_id, 1);
});

test("unsubscribe link deactivates only the selected permit alert", async () => {
  const env = createEnv();
  await subscribeAndConfirm(env, "PERM123");
  await subscribeAndConfirm(env, "PERM456");

  const firstSubscription = env._state.alertSubscriptions.find(
    (subscription) => subscription.permit_number === "PERM123",
  );
  // A plain GET (link scanner, prefetch) only shows the confirmation page.
  const page = await worker.fetch(
    new Request(`http://example.com/alerts/unsubscribe?token=${firstSubscription.unsubscribe_token}`),
    env,
    createCtx(),
  );
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<form method="post" action="\/alerts\/unsubscribe\?token=/);
  assert.equal(firstSubscription.status, "active");

  const response = await worker.fetch(
    new Request(`http://example.com/alerts/unsubscribe?token=${firstSubscription.unsubscribe_token}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: firstSubscription.unsubscribe_token }).toString(),
    }),
    env,
    createCtx(),
  );

  assert.equal(response.status, 200);
  assert.equal(firstSubscription.status, "unsubscribed");
  assert.equal(
    env._state.alertSubscriptions.find((subscription) => subscription.permit_number === "PERM456").status,
    "active",
  );
});

test("one-click unsubscribe accepts the email provider POST request", async () => {
  const env = createEnv();
  await subscribeAndConfirm(env);
  const subscription = env._state.alertSubscriptions[0];

  const response = await worker.fetch(
    new Request(`http://example.com/alerts/unsubscribe?token=${subscription.unsubscribe_token}`, {
      method: "POST",
    }),
    env,
    createCtx(),
  );

  assert.equal(response.status, 200);
  assert.equal(subscription.status, "unsubscribed");
});

test("permit status changes email confirmed subscribers and advance the delivery cursor", async () => {
  const env = createEnv();
  await subscribeAndConfirm(env);
  const emailCountBeforeChange = env._state.sentEmails.length;
  const ctx = createCtx();

  const response = await worker.fetch(
    new Request("http://example.com/ingest/permit", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Ingest-Token": "test-ingest-token",
      },
      body: JSON.stringify({
        permit_number: "PERM123",
        address: "407 Stewart St, Seattle, WA",
        status: "completed",
      }),
    }),
    env,
    ctx,
  );
  await Promise.all(ctx.promises);

  assert.equal(response.status, 200);
  assert.equal(env._state.sentEmails.length, emailCountBeforeChange + 1);
  const notification = env._state.sentEmails.at(-1);
  assert.match(notification.subject, /Permit PERM123 changed to completed/i);
  assert.match(notification.text, /pending|active/i);
  assert.match(notification.text, /unsubscribe/i);
  assert.equal(env._state.alertSubscriptions[0].last_notified_change_id, 2);
});

test("GET /permits/:permit_number safely serializes JSON-LD and uses the official detail URL", async () => {
  const env = createEnv();
  Object.assign(env._state.permits[0], {
    address: '407 Stewart St </script><script>alert("jsonld")</script>',
    review_level: "Field",
    permit_detail_url: "https://services.seattle.gov/detail/PERM123",
    detailed_description: '<script>alert("detail")</script>',
  });

  const response = await worker.fetch(new Request("http://example.com/permits/PERM123"), env, createCtx());
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /Permit Intelligence/);
  assert.match(html, /<link rel="manifest" href="\/site\.webmanifest">/);
  assert.match(html, /https:\/\/services\.seattle\.gov\/detail\/PERM123/);
  assert.ok(html.includes('"isBasedOn":"https://services.seattle.gov/detail/PERM123"'));
  assert.ok(html.includes("\\u003c/script>\\u003cscript>alert"));
  assert.doesNotMatch(html, /<\/script><script>alert\("jsonld"\)<\/script>/);
  assert.doesNotMatch(html, /<script>alert\("detail"\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(&quot;detail&quot;\)&lt;\/script&gt;/);
});

test("GET /permits/:permit_number builds a specific title, meta description, and on-page summary from verified permit and entity data", async () => {
  const env = createEnv();
  Object.assign(env._state.permits[0], {
    address: "760 Aloha St, Seattle, WA",
    description: "Tenant improvement for offices (MangoApps) on 5th floor of existing commercial building  per plan.",
    detailed_description: "MangoApps Tenant improvement for offices (MangoApps) on 5th floor of existing commercial building, per plan.",
    status: "active",
    value: 760000,
    address_slug: "760-aloha-st-seattle-wa",
    address_display: "760 ALOHA ST, SEATTLE, WA",
    contractor_name: "D P Inc General Contractors",
    contractor_slug: "d-p-inc-general-contractors",
  });

  const response = await worker.fetch(new Request("http://example.com/permits/PERM123"), env, createCtx());
  const html = await response.text();

  assert.equal(response.status, 200);

  // Title: street address + a real work-scope highlight from source data + Seattle, not a generic label.
  // The enriched detail text leads with the tenant/project name ("MangoApps") ahead
  // of the work summary, so it should appear immediately, not just buried mid-sentence.
  assert.match(html, /<title>760 Aloha St, Seattle — MangoApps Tenant improvement for offices[^<]*\| Building Seattle<\/title>/);
  assert.doesNotMatch(html, /<title>[^<]*undefined[^<]*<\/title>/);

  // Meta description answers: what work, where, permit number/status, contractor.
  const descriptionMatch = html.match(/<meta name="description" content="([^"]*)">/);
  assert.ok(descriptionMatch, "expected a meta description tag");
  const metaDescription = descriptionMatch[1];
  assert.match(metaDescription, /MangoApps Tenant improvement for offices/);
  assert.match(metaDescription, /760 Aloha St/);
  assert.match(metaDescription, /PERM123/);
  assert.match(metaDescription, /active/);
  assert.ok(metaDescription.length <= 165);

  // A single H1, with a concise factual summary directly below it that links
  // to the verified address and contractor entity pages.
  const h1Matches = html.match(/<h1[^>]*>/g) || [];
  assert.equal(h1Matches.length, 1);
  assert.match(html, /<h1 class="permit-title">760 Aloha St, Seattle, WA <span class="permit-title-id">Permit <span class="bs-id">PERM123<\/span><\/span><\/h1>\s*<span class="bs-status"[^>]*>[^<]*<\/span>\s*<p class="permit-summary">([\s\S]*?)<\/p>/);
  const summaryMatch = html.match(/<p class="permit-summary">([\s\S]*?)<\/p>/);
  assert.ok(summaryMatch);
  const summaryHtml = summaryMatch[1];
  assert.match(summaryHtml, /MangoApps Tenant improvement for offices \(MangoApps\)/);
  assert.match(summaryHtml, /<a href="\/address\/760-aloha-st-seattle-wa"[^>]*>760 Aloha St, Seattle, WA<\/a>/);
  assert.match(summaryHtml, /<a href="\/contractor\/d-p-inc-general-contractors"[^>]*>D P Inc General Contractors<\/a>/);
  assert.match(summaryHtml, /PERM123/);
  assert.match(summaryHtml, /active/);
  assert.match(summaryHtml, /\$760,000/);

  // Canonical is unchanged and correct.
  assert.match(html, /<link rel="canonical" href="https:\/\/buildingseattle\.com\/permits\/PERM123">/);
});

test("GET /permits/:permit_number falls back to permit type and plain text for sparse permits without a description, entity links, or contractor", async () => {
  const env = createEnv();
  Object.assign(env._state.permits[0], {
    address: "1200 5th Ave, Seattle, WA",
    description: "",
    detailed_description: null,
    contractor_name: null,
    contractor_slug: null,
    address_slug: null,
    project_slug: null,
    value: null,
    status: "new",
  });

  const response = await worker.fetch(new Request("http://example.com/permits/PERM123"), env, createCtx());
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /<link rel="canonical" href="https:\/\/buildingseattle\.com\/permits\/PERM123">/);

  const h1Matches = html.match(/<h1[^>]*>/g) || [];
  assert.equal(h1Matches.length, 1);

  // No placeholder text leaking into the title/summary for missing fields.
  assert.doesNotMatch(html, /undefined|null|NaN/);

  const titleMatch = html.match(/<title>([^<]*)<\/title>/);
  assert.ok(titleMatch);
  assert.match(titleMatch[1], /^1200 5th Ave, Seattle —/);
  assert.match(titleMatch[1], /\| Building Seattle$/);

  const summaryMatch = html.match(/<p class="permit-summary">([\s\S]*?)<\/p>/);
  assert.ok(summaryMatch);
  // No entity links render when there is no verified slug to link to.
  assert.doesNotMatch(summaryMatch[1], /<a href="\/address\//);
  assert.doesNotMatch(summaryMatch[1], /<a href="\/contractor\//);
  assert.match(summaryMatch[1], /1200 5th Ave, Seattle, WA/);
});

test("GET /permits/:permit_number keeps the permit number, status, and full contractor name intact in the meta description even with a long address and description", async () => {
  const env = createEnv();
  Object.assign(env._state.permits[0], {
    address: "1234 Martin Luther King Jr Way S Apartment Complex Building B, Seattle, WA",
    description: "Long description",
    detailed_description:
      "Construct extensive alterations and substantial tenant improvements to convert existing commercial retail space into a mixed-use office and light-industrial fabrication facility with full mechanical, electrical, and plumbing upgrades throughout the entire five story structure, subject to field inspection, per plan.",
    contractor_name: "A Very Long General Contracting And Construction Management Company LLC",
    contractor_slug: "a-very-long-gc",
  });

  const response = await worker.fetch(new Request("http://example.com/permits/PERM123"), env, createCtx());
  const html = await response.text();

  assert.equal(response.status, 200);
  const descriptionMatch = html.match(/<meta name="description" content="([^"]*)">/);
  assert.ok(descriptionMatch);
  const metaDescription = descriptionMatch[1];
  assert.ok(metaDescription.length <= 165, `expected <=165 chars, got ${metaDescription.length}`);
  // The permit number, status, and full contractor name must survive truncation
  // intact — only the leading work/address snippet may be shortened.
  assert.match(metaDescription, /Permit PERM123 \(active\)\./);
  assert.match(metaDescription, /Contractor: A Very Long General Contracting And Construction Management Company LLC\.$/);

  // The above-the-fold summary paragraph stays bounded instead of reproducing
  // the entire long scraped description verbatim.
  const summaryMatch = html.match(/<p class="permit-summary">([\s\S]*?)<\/p>/);
  assert.ok(summaryMatch);
  const summaryText = summaryMatch[1].replace(/<[^>]+>/g, "");
  assert.ok(summaryText.length < 500, `expected a bounded summary, got ${summaryText.length} chars`);
});

test("POST /ingest/permit/batch rejects payloads without an items array", async () => {
  const response = await worker.fetch(
    new Request("http://example.com/ingest/permit/batch", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Ingest-Token": "test-ingest-token",
      },
      body: JSON.stringify({ items: null }),
    }),
    createEnv(),
    createCtx(),
  );

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "items must be an array" });
});

test("POST /ingest/permit/batch links permits to imported contractors", async () => {
  const env = createEnv();
  const response = await worker.fetch(
    new Request("http://example.com/ingest/permit/batch", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Ingest-Token": "test-ingest-token",
      },
      body: JSON.stringify({
        items: [
          {
            permit_number: "PERM999",
            contractor_name: "Seattle Construction Group",
            address: "123 Test St, Seattle, WA",
            description: "Construct DADU#2 behind existing home",
          },
        ],
      }),
    }),
    env,
    createCtx(),
  );

  assert.equal(response.status, 200);
  const permit = env._state.permits.find((item) => item.permit_number === "PERM999");
  assert.equal(permit.contractor_id, 9);
  assert.equal(permit.adu_type, "DADU");
  assert.equal(permit.adu_classification_version, ADU_CLASSIFICATION_VERSION);
});

test("POST /ingest/permit/batch records status changes for existing permits", async () => {
  const env = createEnv();
  const response = await worker.fetch(
    new Request("http://example.com/ingest/permit/batch", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Ingest-Token": "test-ingest-token",
      },
      body: JSON.stringify({
        items: [
          {
            permit_number: "PERM456",
            address: "5100 Ballard Ave NW, Seattle, WA",
            status: "active",
          },
        ],
      }),
    }),
    env,
    createCtx(),
  );

  assert.equal(response.status, 200);
  const change = env._state.statusChanges.find((item) => item.permit_number === "PERM456");
  assert.equal(change.previous_status, "pending");
  assert.equal(change.new_status, "active");
});

test("POST /ingest/permit preserves enrichment-only columns on re-ingest", async () => {
  const env = createEnv();
  const seeded = env._state.permits.find((permit) => permit.permit_number === "PERM456");
  seeded.parcel_number = "DV1200889";
  seeded.contractor_license = "GREENBN861QE";
  seeded.review_level = "Field";
  seeded.has_required_inspections = 1;
  seeded.last_enriched_at = "2026-05-10 09:00:00";

  const response = await worker.fetch(
    new Request("http://example.com/ingest/permit", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Ingest-Token": "test-ingest-token",
      },
      body: JSON.stringify({
        permit_number: "PERM456",
        address: "5100 Ballard Ave NW, Seattle, WA",
        value: 2200000,
        status: "active",
      }),
    }),
    env,
    createCtx(),
  );

  assert.equal(response.status, 200);
  const permit = env._state.permits.find((item) => item.permit_number === "PERM456");
  assert.equal(permit.value, 2200000, "base column should update");
  assert.equal(permit.status, "active", "base column should update");
  assert.equal(permit.parcel_number, "DV1200889", "enrichment column must survive base re-ingest");
  assert.equal(permit.contractor_license, "GREENBN861QE", "enrichment column must survive base re-ingest");
  assert.equal(permit.review_level, "Field", "enrichment column must survive base re-ingest");
  assert.equal(permit.has_required_inspections, 1, "enrichment column must survive base re-ingest");
  assert.equal(permit.last_enriched_at, "2026-05-10 09:00:00", "enrichment column must survive base re-ingest");
  assert.equal(permit.contractor_id, 10, "existing contractor_id should not be cleared when payload omits contractor_name");
});

test("POST /ingest/permit/enrichment/batch links permits from contractor license enrichment", async () => {
  const env = createEnv();
  env._state.permits.find((permit) => permit.permit_number === "PERM456").contractor_id = null;

  const response = await worker.fetch(
    new Request("http://example.com/ingest/permit/enrichment/batch", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Ingest-Token": "test-ingest-token",
      },
      body: JSON.stringify({
        items: [
          {
            permit_number: "PERM456",
            permit_detail_url: "https://services.seattle.gov/detail/PERM456",
            contractor_name: "Green Built Northwest LLC",
            contractor_license: "GREENBN861QE",
            contractor_license_status: "ACTIVE",
            contractor_ubi: "603448643",
            contractor_insurance_amount: "1000000.0000",
            contractor_insurance_expires_date: "2026-12-26T00:00:00.000",
            work_performed_by: "Licensed Contractor",
            review_level: "Field",
            primary_property_use: "Single Family/Duplex",
            parcel_number: "DV1200889",
            detailed_description: "Detached two-unit accessory dwelling behind existing home",
            record_status_detail: "Issued",
            expires_date: "12/26/2026",
            housing_units_existing: "1",
            housing_units_added: "0",
            housing_units_removed: "0",
            sleeping_rooms: "3",
            has_required_inspections: true,
          },
        ],
      }),
    }),
    env,
    createCtx(),
  );

  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.processed, 1);
  assert.equal(payload.contractors_linked, 1);

  const contractor = env._state.contractors.find((item) => item.slug === "green-built-northwest-llc");
  assert.equal(contractor.name, "Green Built Northwest LLC");
  assert.equal(contractor.license_number, "GREENBN861QE");
  assert.equal(contractor.license_status, "ACTIVE");

  const permit = env._state.permits.find((item) => item.permit_number === "PERM456");
  assert.equal(permit.contractor_id, contractor.id);
  assert.equal(permit.contractor_license, "GREENBN861QE");
  assert.equal(permit.adu_type, "DADU");
  assert.equal(permit.adu_classification_version, ADU_CLASSIFICATION_VERSION);
  assert.equal(permit.review_level, "Field");
  assert.equal(permit.parcel_number, "DV1200889");
  assert.equal(permit.detailed_description, "Detached two-unit accessory dwelling behind existing home");
  assert.equal(permit.expires_date, "2026-12-26");
  assert.equal(permit.sleeping_rooms, 3);
  assert.equal(permit.has_required_inspections, 1);
});

test("POST /ingest/permit/enrichment/batch preserves portal fields and wa_lni_license when null fields arrive", async () => {
  const env = createEnv();
  const seeded = env._state.permits.find((permit) => permit.permit_number === "PERM456");
  seeded.contractor_id = 1;
  seeded.contractor_source = "wa_lni_license";
  seeded.work_performed_by = "Licensed Contractor";
  seeded.has_required_inspections = 1;
  seeded.has_completed_inspections = 1;

  const preserveResp = await worker.fetch(
    new Request("http://example.com/ingest/permit/enrichment/batch", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Ingest-Token": "test-ingest-token",
      },
      body: JSON.stringify({
        items: [
          {
            permit_number: "PERM456",
            contractor_source: "official_api",
            review_level: "Full +",
            primary_property_use: "Single Family/Duplex",
            parcel_number: "DV0033454",
            housing_units_existing: 1,
            record_status_detail: "Issued",
            expires_date: "2027-06-01",
            work_performed_by: null,
            has_required_inspections: null,
            has_completed_inspections: null,
          },
        ],
      }),
    }),
    env,
    createCtx(),
  );

  assert.equal(preserveResp.status, 200);
  assert.equal(seeded.contractor_id, 1);
  assert.equal(seeded.contractor_source, "wa_lni_license");
  assert.equal(seeded.work_performed_by, "Licensed Contractor");
  assert.equal(seeded.has_required_inspections, 1);
  assert.equal(seeded.has_completed_inspections, 1);
  assert.equal(seeded.parcel_number, "DV0033454");
  assert.equal(seeded.review_level, "Full +");
  assert.equal(seeded.primary_property_use, "Single Family/Duplex");
  assert.equal(seeded.housing_units_existing, 1);
  assert.equal(seeded.record_status_detail, "Issued");
  assert.equal(seeded.expires_date, "2027-06-01");

  const explicitFalseResp = await worker.fetch(
    new Request("http://example.com/ingest/permit/enrichment/batch", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Ingest-Token": "test-ingest-token",
      },
      body: JSON.stringify({
        items: [
          {
            permit_number: "PERM456",
            has_required_inspections: false,
          },
        ],
      }),
    }),
    env,
    createCtx(),
  );

  assert.equal(explicitFalseResp.status, 200);
  assert.equal(seeded.has_required_inspections, 0);
  assert.equal(seeded.has_completed_inspections, 1);
});

test("POST /ingest/refresh no longer exists, so the ingest token cannot wipe production", async () => {
  const env = createEnv();
  const permitsBefore = env._state.permits.length;
  const contractorsBefore = env._state.contractors.length;
  const response = await worker.fetch(
    new Request("http://example.com/ingest/refresh", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Ingest-Token": "test-ingest-token",
      },
      body: JSON.stringify({ confirm: "replace-all" }),
    }),
    env,
    createCtx(),
  );

  assert.notEqual(response.status, 200);
  assert.equal(env._state.permits.length, permitsBefore);
  assert.equal(env._state.contractors.length, contractorsBefore);
});

test("POST /ingest/permit/batch rejects more than 100 items", async () => {
  const env = createEnv();
  const items = Array.from({ length: 101 }, (_, i) => ({ permit_number: `P${i}`, address: `${i} Main St, Seattle, WA` }));
  const response = await worker.fetch(
    new Request("http://example.com/ingest/permit/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ingest-Token": "test-ingest-token" },
      body: JSON.stringify({ items }),
    }),
    env,
    createCtx(),
  );
  assert.equal(response.status, 413);
  assert.equal(env._state.permits.some((permit) => permit.permit_number === "P0"), false);
});

test("POST /ingest/permit rejects requests without the ingest token", async () => {
  const response = await worker.fetch(
    new Request("http://example.com/ingest/permit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        permit_number: "PERM999",
        address: "123 Test St, Seattle, WA",
      }),
    }),
    createEnv(),
    createCtx(),
  );

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "Unauthorized ingest request" });
});

test("POST /ingest/permit accepts requests with the configured ingest token", async () => {
  const response = await worker.fetch(
    new Request("http://example.com/ingest/permit", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Ingest-Token": "test-ingest-token",
      },
      body: JSON.stringify({
        permit_number: "PERM999",
        address: "123 Test St, Seattle, WA",
      }),
    }),
    createEnv(),
    createCtx(),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true });
});

test("renderPermitTimeline derives City control as total plan-review days minus corrections", () => {
  const html = renderPermitTimeline({
    status: "completed",
    applied_date: "2018-01-10",
    issued_date: "2019-06-01",
    completed_date: "2021-07-04",
    total_days_plan_review: 1276,
    days_out_corrections: 921,
    number_review_cycles: 5,
  });
  assert.match(html, /Construction Permit Timeline/);
  assert.match(html, /Plan Review Days — Total/);
  assert.match(html, /1,276/);
  // City control = 1276 - 921 = 355 (the SDCI screenshot's headline number).
  assert.match(html, /Plan Review Days — City Control/);
  assert.match(html, /355/);
  assert.match(html, /All reviews complete/);
});

test("renderPermitTimeline omits review metrics that are null instead of rendering NaN/null", () => {
  const html = renderPermitTimeline({
    status: "pending",
    applied_date: "2026-05-14",
    issued_date: null,
    total_days_plan_review: null,
    days_out_corrections: null,
    number_review_cycles: 2,
  });
  assert.doesNotMatch(html, /null|NaN|undefined/);
  // No total days -> City control cannot be derived and must be absent.
  assert.doesNotMatch(html, /City Control/);
  assert.match(html, /Review Cycles/);
  assert.match(html, /In City review/);
});

test("renderPermitTimeline returns empty string when there is no date or review data", () => {
  assert.equal(renderPermitTimeline({ status: "new" }), "");
});

test("renderProjectReviewSummary aggregates across permits and hides when no review data", () => {
  assert.equal(renderProjectReviewSummary([{ applied_date: "2020-01-01" }]), "");
  const html = renderProjectReviewSummary([
    { applied_date: "2019-01-01", completed_date: "2020-01-01", total_days_plan_review: 300, days_out_corrections: 100, number_review_cycles: 2 },
    { applied_date: "2018-01-01", issued_date: "2019-01-01", total_days_plan_review: 200, days_out_corrections: 50, number_review_cycles: 1 },
  ]);
  assert.match(html, /Review timeline/);
  assert.match(html, /500/); // total plan review days 300 + 200
  assert.match(html, /350/); // city control (500 - 150)
  assert.doesNotMatch(html, /null|NaN|undefined/);
});

test("renderPermitTimeline shows plan-review and ready-to-issue milestones when present", () => {
  const html = renderPermitTimeline({
    status: "pending",
    applied_date: "2025-01-02",
    plan_review_complete_date: "2025-06-15",
    ready_to_issue_date: "2025-07-01",
    issued_date: null,
    number_review_cycles: 3,
  });
  assert.match(html, /Reviews Done/);
  assert.match(html, /June 15, 2025/);
  assert.match(html, /Ready to Issue/);
  assert.match(html, /July 1, 2025/);
  // ready-to-issue but not yet issued -> the sharpened next-step hint
  assert.match(html, /ready to issue/i);
});

test("renderPermitTimeline omits optional milestones when their dates are absent", () => {
  const html = renderPermitTimeline({
    status: "active",
    applied_date: "2025-01-02",
    issued_date: "2025-03-03",
    number_review_cycles: 1,
  });
  assert.doesNotMatch(html, /Reviews Done|Ready to Issue/);
  assert.doesNotMatch(html, /null|NaN|undefined/);
});

test("permit and address pages promote source-backed project descriptors and entity links", async () => {
  const pilotPermit = {
    id: 7120268,
    permit_number: "7120268-CN",
    address: "760 ALOHA ST, SEATTLE, WA",
    address_display: "760 Aloha St, Seattle, WA",
    address_slug: "760-aloha-st",
    project_name: "Tenant improvement at 760 Aloha St",
    project_slug: "tenant-improvement-at-760-aloha-st",
    neighborhood: "South Lake Union",
    type: "commercial",
    value: 760000,
    status: "active",
    description: "Tenant improvement for offices (MangoApps) on 5th floor of existing commercial building  per plan.",
    detailed_description: "MangoApps Tenant improvement for offices (MangoApps) on 5th floor of existing commercial building, per plan.",
    applied_date: "2026-02-18",
    issued_date: "2026-04-07",
    contractor_name: "D P INC GENERAL CONTRACTORS",
    contractor_slug: "d-p-inc-general-contractors",
  };
  const env = {
    DB: {
      prepare(sql) {
        return {
          bind() { return this; },
          async all() {
            if (sql.includes("WHERE p.permit_number = ?")) return { results: [pilotPermit] };
            if (sql.includes("FROM permits p LEFT JOIN contractors")) return { results: [pilotPermit] };
            return { results: [] };
          },
          async first() {
            if (sql.includes("FROM addresses WHERE slug")) {
              return { id: 1, slug: "760-aloha-st", display_address: "760 Aloha St, Seattle, WA", city: "Seattle", state: "WA" };
            }
            if (sql.includes("SELECT COUNT(*) as total")) return { total: 1 };
            return null;
          },
        };
      },
    },
  };

  const permitResponse = await worker.fetch(new Request("http://example.com/permits/7120268-CN"), env, createCtx());
  const permitHtml = await permitResponse.text();
  assert.equal(permitResponse.status, 200);
  assert.match(permitHtml, /<title>760 Aloha St, Seattle — MangoApps Tenant improvement for offices \(#7120268-CN\) \| Building Seattle<\/title>/);
  assert.doesNotMatch(permitHtml, /<title>[^<]*MangoApps Tenant improvement for offices \(MangoApps\)/);
  assert.match(permitHtml, /<meta name="description" content="[^>]*MangoApps[^>]*760 ALOHA ST/);
  assert.match(permitHtml, /<h1 class="permit-title">760 Aloha St, Seattle, WA <span class="permit-title-id">Permit <span class="bs-id">7120268-CN<\/span><\/span><\/h1>[\s\S]*MangoApps/);
  assert.match(permitHtml, /href="\/address\/760-aloha-st"/);
  assert.match(permitHtml, /href="\/contractor\/d-p-inc-general-contractors"/);
  assert.match(permitHtml, /href="\/project\/tenant-improvement-at-760-aloha-st"/);
  assert.match(permitHtml, /<link rel="canonical" href="https:\/\/buildingseattle\.com\/permits\/7120268-CN">/);

  const browserResponse = await worker.fetch(new Request("http://example.com/permits?q=MangoApps"), env, createCtx());
  const browserHtml = await browserResponse.text();
  assert.equal(browserResponse.status, 200);
  assert.match(browserHtml, /MangoApps Tenant improvement/);
  assert.match(browserHtml, /href="\/address\/760-aloha-st"[^>]*>Property history/);

  const addressResponse = await worker.fetch(new Request("http://example.com/address/760-aloha-st"), env, createCtx());
  const addressHtml = await addressResponse.text();
  assert.equal(addressResponse.status, 200);
  // Address titles keep the full address and add compact, source-backed facts.
  const addressTitle = addressHtml.match(/<title>([^<]+)<\/title>/)?.[1] || "";
  assert.equal(addressTitle, "760 Aloha St, Seattle, WA — 1 Active Permit · $760K");
  assert.ok(addressTitle.length <= 62, `address title is ${addressTitle.length} characters`);
  assert.match(addressHtml, /<meta name="description" content="[^>]*MangoApps/);
  assert.match(addressHtml, /<h1>760 Aloha St, Seattle, WA<\/h1>[\s\S]*MangoApps/);
  assert.match(addressHtml, /href="\/permits\/7120268-CN"/);
  assert.doesNotMatch(addressHtml, /undefined|null|NaN/);
});

test("GET /address/:slug leads long-address snippets with complete permit facts", async () => {
  const marketPermit = {
    id: 2316,
    permit_number: "6929817-CN",
    address: "2316 NW MARKET ST, SEATTLE, WA",
    address_id: 2316,
    type: "commercial",
    value: 650000,
    status: "active",
    detailed_description: "Exit 5 Korean BBQ Change of use from general retail sales and services to restaurant and construct tenant improvements, per plan.",
    applied_date: "2022-08-01",
    contractor_name: "K S CONSTRUCTION INC",
    contractor_slug: "k-s-construction-inc",
  };
  const env = {
    DB: {
      prepare(sql) {
        return {
          bind() { return this; },
          async all() {
            if (sql.includes("FROM permits p LEFT JOIN contractors")) return { results: [marketPermit] };
            return { results: [] };
          },
          async first() {
            if (sql.includes("FROM addresses WHERE slug")) {
              return {
                id: 2316,
                slug: "2316-nw-market-st-seattle-wa",
                display_address: "2316 NW Market St, Seattle, WA",
                city: "Seattle",
                state: "WA",
              };
            }
            return null;
          },
        };
      },
    },
  };

  const response = await worker.fetch(
    new Request("http://example.com/address/2316-nw-market-st-seattle-wa"),
    env,
    createCtx(),
  );
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /<title>2316 NW Market St, Seattle, WA — 1 Active Permit · \$650K<\/title>/);
  const description = html.match(/<meta name="description" content="([^"]*)">/)?.[1] || "";
  assert.match(description, /^1 active construction permit at 2316 NW Market St, Seattle, WA; \$650,000 declared value\./);
  assert.match(description, /Contractor: K S Construction INC\./);
  assert.ok(description.length >= 155 && description.length <= 165, `meta description is ${description.length} characters`);
  assert.doesNotMatch(description, /services to… at 2316/);
});

test("permit and address pages use safe, useful fallbacks for sparse records", async () => {
  const sparsePermit = {
    permit_number: "SPARSE-1",
    address: null,
    neighborhood: null,
    type: null,
    value: null,
    status: null,
    description: null,
    detailed_description: null,
    applied_date: null,
    issued_date: null,
    contractor_name: null,
    contractor_slug: null,
  };
  const env = {
    DB: {
      prepare(sql) {
        return {
          bind() { return this; },
          async all() {
            if (sql.includes("WHERE p.permit_number = ?")) return { results: [sparsePermit] };
            if (sql.includes("FROM permits p LEFT JOIN contractors")) return { results: [sparsePermit] };
            return { results: [] };
          },
          async first() {
            if (sql.includes("FROM addresses WHERE slug")) {
              return { id: 2, slug: "sparse-address", display_address: "12 Example St, Seattle, WA", city: "Seattle", state: "WA" };
            }
            return null;
          },
        };
      },
    },
  };

  const permitResponse = await worker.fetch(new Request("http://example.com/permits/SPARSE-1"), env, createCtx());
  const permitHtml = await permitResponse.text();
  assert.equal(permitResponse.status, 200);
  assert.match(permitHtml, /<h1 class="permit-title">Seattle <span class="permit-title-id">Permit <span class="bs-id">SPARSE-1<\/span><\/span><\/h1>/);
  assert.match(permitHtml, /<title>Seattle — General Construction permit \(#SPARSE-1\) \| Building Seattle<\/title>/);
  assert.match(permitHtml, /<meta name="description" content="[^>]*Permit SPARSE-1/);
  assert.doesNotMatch(permitHtml, /undefined|null|NaN/);

  const addressResponse = await worker.fetch(new Request("http://example.com/address/sparse-address"), env, createCtx());
  const addressHtml = await addressResponse.text();
  assert.equal(addressResponse.status, 200);
  assert.match(addressHtml, /<h1>12 Example St, Seattle, WA<\/h1>/);
  assert.match(addressHtml, /<meta name="description" content="[^>]*12 Example St/);
  assert.doesNotMatch(addressHtml, /undefined|null|NaN/);
});

test("homepage ships a single task-first implementation inside SERP title/description budgets", async () => {
  const response = await worker.fetch(new Request("https://buildingseattle.com/"), createEnv(), createCtx());
  const html = await response.text();
  assert.equal(response.status, 200);

  // The retired duplicate homepage template must not come back: it was only
  // reachable on non-GET requests, so metadata edits to it never shipped.
  assert.doesNotMatch(html, /Seattle construction: permits, projects & market data/);
  assert.doesNotMatch(html, /id="leadModal"/);
  assert.match(html, /<h1>Seattle construction permits, projects &amp; contractor activity<\/h1>/);

  const title = (html.match(/<title>([^<]+)<\/title>/)?.[1] || "").replaceAll("&amp;", "&");
  assert.ok(title.length <= 60, `homepage title is ${title.length} characters`);
  assert.match(title, /Building Seattle/);

  const description = html.match(/<meta name="description" content="([^"]+)"/i)?.[1] || "";
  assert.ok(description.length <= 160, `homepage description is ${description.length} characters`);
  assert.match(description, /Seattle construction/i);
  assert.match(html, /Seattle Department of Construction and Inspections/);
  assert.match(html, /"@type":"FAQPage"/);
  assert.match(html, /"@type":"WebSite"/);
});

test("entity hub pages highlight their own nav item", async () => {
  const env = {
    DB: {
      prepare() {
        return {
          bind() {
            return this;
          },
          async all() {
            return { results: [{ slug: "one", label: "One", detail: "Seattle", permit_count: 2, total_value: 0 }] };
          },
        };
      },
    },
  };
  // Projects and Addresses are in the global nav now (audit E20), so their
  // hubs highlight their own item too.
  const expected = { contractors: "Contractors", neighborhoods: "Neighborhoods", projects: "Projects", addresses: "Addresses" };
  for (const [slug, label] of Object.entries(expected)) {
    const response = await worker.fetch(new Request(`http://example.com/${slug}`), env, createCtx());
    const html = await response.text();
    const active = [...html.matchAll(/<a href="[^"]*" class="active">([^<]+)<\/a>/g)].map((m) => m[1]);
    assert.deepEqual(active, label ? [label] : [], `/${slug} active nav`);
  }
});

function createContractorPageEnv({ contractor, permits, totalCount, neighborhoods = [], types = [], addresses = [], projects = [] }) {
  return {
    DB: {
      prepare(query) {
        const sql = query.replace(/\s+/g, " ").trim();
        const statement = {
          bind() {
            return statement;
          },
          async first() {
            if (sql.startsWith("SELECT * FROM contractors WHERE slug = ?")) return contractor;
            if (sql.includes("AVG(JulianDay(issued_date) - JulianDay(applied_date))")) {
              return {
                avg_permit_days: 1,
                avg_build_days: 62,
                avg_review_cycles: 1,
                avg_plan_review_days: null,
                avg_corrections_days: null,
                units_added: 0,
                units_removed: 0,
                total_count: totalCount,
                active_count: 18,
                completed_count: 5,
              };
            }
            return null;
          },
          async all() {
            if (sql.startsWith("SELECT * FROM permits WHERE contractor_id = ?")) return { results: permits };
            if (sql.includes("GROUP BY neighborhood")) return { results: neighborhoods };
            if (sql.includes("GROUP BY type")) return { results: types };
            if (sql.includes("JOIN addresses a")) return { results: addresses };
            if (sql.includes("JOIN projects pr")) return { results: projects };
            return { results: [] };
          },
          async run() {
            return { success: true };
          },
        };
        return statement;
      },
    },
  };
}

test("GET /contractor/:slug reports the true permit total, not the capped list length", async () => {
  const permits = Array.from({ length: 10 }, (_, i) => ({
    permit_number: `P${i}`,
    address: `${100 + i} PINE ST, SEATTLE, WA`,
    type: "commercial",
    value: i === 0 ? null : 1000 * i,
    status: "active",
  }));
  const env = createContractorPageEnv({
    contractor: {
      id: 1,
      name: "ABBOTT CONSTRUCTION LLC",
      slug: "abbott-construction-llc",
      specialty: "General Contractor",
      description: null,
      license_status: "ACTIVE",
      license_number: "ABBOTCL781KS",
    },
    permits,
    totalCount: 27,
    neighborhoods: [{ neighborhood: "Downtown", count: 1, total_value: 0 }],
    addresses: [{ slug: "100-pine-st", display_address: "100 PINE ST, SEATTLE, WA", permits: 1, total_value: 0 }],
  });

  const response = await worker.fetch(new Request("http://example.com/contractor/abbott-construction-llc"), env, createCtx());
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /Recent permits \(10 of 27\)/);
  assert.match(html, /involved in 27 permits/);
  assert.match(html, /<meta name="description" content="[^"]*27 permits, 18 active/);
  assert.doesNotMatch(html, /General Contractor contractor/);
  assert.match(html, /is a General Contractor operating in Seattle/);
  assert.doesNotMatch(html, /Seattle area construction professional/);
  assert.match(html, /General Contractor · 27 Seattle permits · Downtown/);
  assert.match(html, /href="\/neighborhood\/downtown"[^>]*>Downtown<\/a>\s*<span[^>]*>1 permit<\/span>/);
  assert.match(html, /· 1 permit<\/span>/);
  assert.match(html, /1 <span[^>]*>day<\/span>/);
  assert.match(html, /Value not reported/);
  assert.match(html, /<main id="main-content"/);
  assert.match(html, /<a class="skip-link" href="#main-content">/);
  assert.match(html, /About Abbott Construction LLC/);
  assert.doesNotMatch(html, /#3b82f6/);
  assert.match(html, /color:var\(--text-muted\)">Verified via WA Labor/);
  assert.match(html, /background:var\(--success\);color:var\(--surface\)/);
});

test("global nav hamburger exposes and toggles its expanded state", async () => {
  const response = await worker.fetch(new Request("http://example.com/contractor/abbott-construction-llc"), createContractorPageEnv({
    contractor: { id: 1, name: "X LLC", slug: "x-llc", specialty: null },
    permits: [],
    totalCount: 0,
  }), createCtx());
  const html = await response.text();
  assert.match(html, /aria-controls="global-nav-links"/);
  // Toggle and Escape handling live in the hashed theme boot script, not in
  // inline on* attributes (the CSP sets script-src-attr 'none').
  assert.match(html, /setAttribute\("aria-expanded",String\(n\.classList\.toggle\("open"\)\)\)/);
  assert.match(html, /e\.key!=="Escape"/);
  assert.doesNotMatch(html, / on(click|keydown)=/);
  assert.match(html, /scroll-padding-block-start: 5rem/);
});

test("GET /permits shows the status feed only on the unfiltered first page, above a counted results heading", async () => {
  const response = await worker.fetch(new Request("http://example.com/permits"), createEnv(), createCtx());
  const html = await response.text();
  const feedAt = html.indexOf("Recently changed status");
  const headingAt = html.search(/<h2 style="margin:0;">\d[\d,]* permits?<\/h2>/);
  const resultsAt = html.indexOf('aria-label="Permit results"');
  assert.ok(feedAt > -1, "feed shown on unfiltered page 1");
  assert.ok(headingAt > feedAt && resultsAt > headingAt, "heading sits directly above the results");
  assert.match(html, />Apply filters</);
  assert.match(html, />Clear filters</);
  assert.doesNotMatch(html, /<label>&nbsp;<\/label>/);
  assert.match(html, /<span class="bs-status" data-status="[a-z]+">/);
});

test("GET /permits empty search names the query and offers a way out", async () => {
  const env = createEnv();
  env._state.permits.length = 0;
  const response = await worker.fetch(new Request("http://example.com/permits?q=zzqqxx"), env, createCtx());
  const html = await response.text();
  assert.doesNotMatch(html, /Recently changed status/);
  assert.match(html, /No permits matching “zzqqxx”/);
  assert.match(html, /<a class="empty-link" href="\/permits">Clear all filters<\/a>/);
  assert.doesNotMatch(html, /search: &quot;/);
});

test("GET /projects tells a failed query apart from an empty result", async () => {
  const hubEnv = (all) => ({
    DB: {
      prepare() {
        const statement = { bind: () => statement, all, first: async () => null, run: async () => ({}) };
        return statement;
      },
    },
  });
  // A failed read is a 503 the edge never caches, not a 200 noindex page.
  const failedResponse = await worker.fetch(new Request("http://example.com/projects"), hubEnv(async () => { throw new Error("no such table"); }), createCtx());
  const failed = await failedResponse.text();
  assert.equal(failedResponse.status, 503);
  assert.equal(failedResponse.headers.get("Cache-Control"), "no-store");
  assert.equal(failedResponse.headers.get("Retry-After"), "3600");
  assert.doesNotMatch(failed, /No matching projects/);

  const empty = await (
    await worker.fetch(new Request("http://example.com/projects?view=active"), hubEnv(async () => ({ results: [] })), createCtx())
  ).text();
  assert.match(empty, /No matching projects/);
  assert.match(empty, /<a class="ent-link" href="\/projects">View all projects<\/a>/);
  assert.match(empty, />Apply filters</);
  assert.match(empty, /font:inherit;font-size:1rem/);
});

test("GET /insights/basis-reset degrades to a 503 page when its tables are missing", async () => {
  const env = {
    DB: {
      prepare() {
        const statement = {
          bind: () => statement,
          all: async () => { throw new Error("D1_ERROR: no such table: basis_reset_scores"); },
          first: async () => { throw new Error("D1_ERROR: no such table: basis_reset_scores"); },
          run: async () => ({}),
        };
        return statement;
      },
    },
  };
  const response = await worker.fetch(new Request("http://example.com/insights/basis-reset"), env, createCtx());
  const html = await response.text();
  assert.equal(response.status, 503);
  assert.match(response.headers.get("Content-Type") || "", /text\/html/);
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<main /);
  assert.match(html, /Temporarily unavailable/);
  assert.match(html, /noindex/);
  assert.doesNotMatch(html, /D1_ERROR/);
});

test("GET /insights/basis-reset uses the site shell when scores load", async () => {
  const env = {
    DB: {
      prepare() {
        const statement = {
          bind: () => statement,
          all: async () => ({
            results: [{
              event_type: "sale",
              event_date: "2026-09-17",
              display_address: "600 STEWART ST, SEATTLE, WA",
              address_slug: "600-stewart-st-seattle-wa",
              opportunity_score: 57,
              reset_pct: null,
              prior_basis: null,
              current_basis: 12500000,
              reset_score: 20,
              readiness_score: 88,
              signal_score: 85,
              source_url: "https://portal.djc.com/re/re-sales.php?id=4395589",
              source_name: "DJC",
            }],
          }),
          first: async () => null,
          run: async () => ({}),
        };
        return statement;
      },
    },
  };
  const response = await worker.fetch(new Request("http://example.com/insights/basis-reset"), env, createCtx());
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /class="skip-link"/);
  assert.match(html, /<main /);
  assert.match(html, /href="\/brand\/tokens.css"/);
  assert.match(html, /class="global-nav"/);
  assert.match(html, /600 STEWART ST/);
  assert.match(html, /class="bs-card"/);
  assert.doesNotMatch(html, /font-family:Arial/);
});

test("global header and permit timeline reflow at 320px instead of widening the page", async () => {
  const response = await worker.fetch(new Request("http://example.com/permits/PERM123"), createEnv(), createCtx());
  const html = await response.text();
  // The 209px lockup may shrink so the theme toggle and menu button stay on screen.
  assert.match(html, /\.global-nav \.logo \{ min-width: 0; flex: 0 1 auto; \}/);
  assert.match(html, /\.global-nav \.logo img \{[^}]*max-width: 100%/);
  // Grid tracks can shrink, so the timeline scrolls inside its card.
  assert.match(html, /grid-template-columns: minmax\(0, 1fr\);/);
  assert.doesNotMatch(html, /\.detail-grid \{ grid-template-columns: repeat\(\d, 1fr\)/);

  const browser = await worker.fetch(new Request("http://example.com/permits"), createEnv(), createCtx());
  assert.match(await browser.text(), /button \{ background: var\(--accent\); color: var\(--on-accent\)/);
});

test("GET /project/:slug counts a valuation SDCI repeats on demolition permits once", async () => {
  const permits = Array.from({ length: 12 }, (_, i) => ({
    id: i + 1, permit_number: `70093${20 + i}-DM`, address_id: 1, value: 129000000,
    type: "commercial", status: "active", issued_date: "2025-10-06",
  }));
  const env = {
    DB: {
      prepare(query) {
        const statement = {
          bind: () => statement,
          first: async () => (/FROM projects pr/.test(query)
            ? { id: 1, slug: "demolition-at-4747-30th-ave-ne", name: "Demolition at 4747 30TH AVE NE", address_id: 1,
                display_address: "4747 30TH AVE NE, SEATTLE, WA", address_slug: "a", total_estimated_value: 1548000000,
                confidence_score: 90, first_seen_date: "2025-10-06", latest_activity_date: "2025-10-06" }
            : null),
          all: async () => ({ results: /project_permits jp/.test(query) ? permits : [] }),
          run: async () => ({}),
        };
        return statement;
      },
    },
  };
  const response = await worker.fetch(new Request("http://example.com/project/demolition-at-4747-30th-ave-ne"), env, createCtx());
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /\$129,000,000<\/span><span class="bs-metric__label">Total value/);
  assert.doesNotMatch(html, /\$1,548,000,000/);
  assert.match(html, /SDCI repeats \$129,000,000 on 12 permits; it is counted once\./);
});

test("GET /methodology explains how repeated demolition valuations are counted", async () => {
  const response = await worker.fetch(new Request("http://example.com/methodology"), createEnv(), createCtx());
  assert.match(await response.text(), /Repeated demolition valuations are counted once in totals/);
});

function countedValueEnv({ first = () => null, all = () => [] } = {}) {
  const seen = [];
  return {
    seen,
    DB: {
      prepare(query) {
        seen.push(query);
        const statement = {
          bind: () => statement,
          first: async () => first(query),
          all: async () => ({ results: all(query) }),
          run: async () => ({}),
        };
        return statement;
      },
    },
  };
}

const blakeleyDemolitions = Array.from({ length: 12 }, (_, i) => ({
  id: i + 1, permit_number: `70093${20 + i}-DM`, address_id: 7, value: 129000000,
  type: "commercial", status: "active", issued_date: "2025-10-06", address: "4747 30TH AVE NE, SEATTLE, WA",
}));

test("GET /address/:slug totals a repeated demolition valuation once", async () => {
  const env = countedValueEnv({
    first: (q) => (/FROM addresses WHERE slug/.test(q)
      ? { id: 7, slug: "4747-30th-ave-ne-seattle-wa", display_address: "4747 30TH AVE NE, SEATTLE, WA", street: "4747 30TH AVE NE" }
      : null),
    all: (q) => (/FROM permits p LEFT JOIN contractors c ON c\.id = p\.contractor_id\s+WHERE p\.address_id = \?/.test(q) ? blakeleyDemolitions : []),
  });
  const html = await (await worker.fetch(new Request("http://example.com/address/4747-30th-ave-ne-seattle-wa"), env, createCtx())).text();
  assert.doesNotMatch(html, /1,548,000,000|\$1\.5B|\$1\.55B/);
  assert.match(html, /\$129,000,000|\$129M/);
});

test("GET /project/:slug judges repeats against every permit at the address", async () => {
  // The $13M construction permit sits in a different project at the same address.
  const projectPermits = [{ id: 2, permit_number: "7100002-DM", address_id: 9, value: 13000000, type: "demolition", status: "completed", issued_date: "2025-01-02" },
    { id: 3, permit_number: "7100003-DM", address_id: 9, value: 40000, type: "demolition", status: "completed", issued_date: "2025-01-03" }];
  const addressPermits = [{ id: 1, permit_number: "7100001-CN", address_id: 9, value: 13000000 }, ...projectPermits];
  const env = countedValueEnv({
    first: (q) => (/FROM projects pr/.test(q)
      ? { id: 5, slug: "demolition-at-10-elm-st", name: "Demolition at 10 ELM ST", address_id: 9, display_address: "10 ELM ST, SEATTLE, WA",
          address_slug: "10-elm-st", total_estimated_value: 40000, confidence_score: 80, first_seen_date: "2025-01-02", latest_activity_date: "2025-01-03" }
      : null),
    all: (q) => (/project_permits jp/.test(q) ? projectPermits : /SELECT id, permit_number, address_id, value FROM permits WHERE address_id = \?/.test(q) ? addressPermits : []),
  });
  const html = await (await worker.fetch(new Request("http://example.com/project/demolition-at-10-elm-st"), env, createCtx())).text();
  assert.match(html, /\$40,000<\/span><span class="bs-metric__label">Total value/);
  assert.match(html, /SDCI repeats \$13,000,000 on 2 permits; it is counted once\./);
});

test("org contractor pages total value with the counted-value rule across all their permits", async () => {
  const env = countedValueEnv({
    first: (q) => (/FROM contractors WHERE slug/.test(q) ? null
      : /FROM people_orgs WHERE slug/.test(q) ? { id: 3, slug: "uw", name: "UNIVERSITY OF WASHINGTON", type_guess: "organization" }
      : /SUM\(counted\)/.test(q) ? { total: 129000000 } : null),
    all: (q) => (/FROM permit_participants pp JOIN permits p ON p\.id = pp\.permit_id\s+LEFT JOIN addresses/.test(q) ? blakeleyDemolitions : []),
  });
  const html = await (await worker.fetch(new Request("http://example.com/contractor/uw"), env, createCtx())).text();
  const totalQuery = env.seen.find((q) => /SUM\(counted\)/.test(q));
  assert.ok(totalQuery, "org total comes from SQL");
  assert.match(totalQuery, /CASE WHEN p\.permit_number LIKE '%-DM'/);
  assert.doesNotMatch(totalQuery, /LIMIT/);
  assert.doesNotMatch(html, /1,548,000,000|\$1\.5B|\$1\.55B/);
});

test("org contractor pages count every permit, not the 50-row list", async () => {
  const listed = Array.from({ length: 50 }, (_, i) => ({
    id: i + 1, permit_number: `8000${i}-CN`, status: "active", issued_date: "2026-01-01",
  }));
  const env = countedValueEnv({
    first: (q) => (/FROM contractors WHERE slug/.test(q) ? null
      : /FROM people_orgs WHERE slug/.test(q) ? { id: 9, slug: "big-org", name: "BIG ORG", type_guess: "organization" }
      : /COUNT\(DISTINCT p\.id\) AS permit_count/.test(q) ? { permit_count: 118, active_count: 40 }
      : /SUM\(counted\)/.test(q) ? { total: 1000 } : null),
    all: (q) => (/LEFT JOIN addresses/.test(q) ? listed : []),
  });
  const html = await (await worker.fetch(new Request("http://example.com/contractor/big-org"), env, createCtx())).text();
  assert.ok(env.seen.some((q) => /COUNT\(DISTINCT p\.id\) AS permit_count/.test(q)));
  assert.match(html, />118<\/span><span class="bs-metric__label">Permits/);
  assert.match(html, /Recent permits \(50 of 118\)/);
  assert.doesNotMatch(html, />50<\/span><span class="bs-metric__label">Permits/);
});

test("permit pages at one address get distinct titles and H1s (audit E6)", async () => {
  const titles = new Set();
  const h1s = new Set();
  for (const permitNumber of ["UNIT-A", "UNIT-B"]) {
    const env = createEnv();
    Object.assign(env._state.permits[0], {
      permit_number: permitNumber,
      address: "4500 Rainier Ave S, Seattle, WA",
      description: "Construct townhouse unit per plan.",
      detailed_description: null,
    });
    const html = await (await worker.fetch(new Request(`http://example.com/permits/${permitNumber}`), env, createCtx())).text();
    titles.add(html.match(/<title>([^<]*)<\/title>/)[1]);
    h1s.add(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)[1]);
  }
  assert.equal(titles.size, 2);
  assert.equal(h1s.size, 2);
});

test("open permits offer alerts beside the timeline; closed permits do not (audit E5/G13)", async () => {
  const openEnv = createEnv();
  Object.assign(openEnv._state.permits[0], { status: "active", contractor_name: "ACME\\BUILD LLC", contractor_slug: "acme" });
  const openHtml = await (await worker.fetch(new Request("http://example.com/permits/PERM123"), openEnv, createCtx())).text();
  assert.match(openHtml, /id="permit-alerts"/);
  assert.match(openHtml, /<dialog id="leadModal"/);
  assert.match(openHtml, /Work is being performed by/);
  assert.match(openHtml, /Acme\/Build LLC/);
  assert.match(openHtml, /href="\/privacy"[^>]*>Privacy notice/);

  const closedEnv = createEnv();
  Object.assign(closedEnv._state.permits[0], { status: "completed", contractor_name: null, contractor_slug: null, work_performed_by: null });
  const closedHtml = await (await worker.fetch(new Request("http://example.com/permits/PERM123"), closedEnv, createCtx())).text();
  assert.match(closedHtml, /id="permit-alerts"[\s\S]*?has no status changes left/);
  assert.doesNotMatch(closedHtml, /<dialog id="leadModal"/);
  assert.doesNotMatch(closedHtml, /openModal\(\)/);
  assert.doesNotMatch(closedHtml, /Get an email if a contractor is attached/);
  assert.match(closedHtml, /<span class="bs-status"[^>]*>[^<]*Completed/);
});

test("POST /ingest/contractor/batch persists WA L&I contact, address, bond and specialties; contractor page renders them", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { readFileSync } = await import("node:fs");
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const wrap = (sql, binds = []) => ({
    sql,
    binds,
    bind: (...params) => wrap(sql, params),
    all: async () => ({ results: db.prepare(sql).all(...binds) }),
    first: async () => db.prepare(sql).get(...binds) ?? null,
    run: async () => ({ success: true, meta: db.prepare(sql).run(...binds) }),
  });
  const env = {
    INGEST_API_TOKEN: "test-ingest",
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
  };
  try {
    const res = await worker.fetch(
      new Request("https://buildingseattle.com/ingest/contractor/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Ingest-Token": "test-ingest" },
        body: JSON.stringify({
          items: [
            {
              name: "Cascadia Builders LLC",
              license_number: "CASCABL123AB",
              license_status: "ACTIVE",
              ubi: "604123456",
              phone: "(206) 555-0144",
              address: "100 Main St, Seattle, WA 98104",
              specialty: "General Contractor",
              specialties: "General, Commercial",
              years_active: 11,
              bonding_capacity: "$30,000",
              insurance_amount: 1000000,
              insurance_expires_date: "2027-06-01",
            },
          ],
        }),
      }),
      env,
      createCtx(),
    );
    assert.equal(res.status, 200);
    const saved = db.prepare("SELECT * FROM contractors WHERE slug = 'cascadia-builders-llc'").get();
    assert.equal(saved.phone, "(206) 555-0144");
    assert.equal(saved.address, "100 Main St, Seattle, WA 98104");
    assert.equal(saved.bonding_capacity, "$30,000");
    assert.equal(saved.years_active, 11);
    assert.equal(saved.specialties, "General, Commercial");

    const html = await (
      await worker.fetch(new Request("https://buildingseattle.com/contractor/cascadia-builders-llc"), env, createCtx())
    ).text();
    assert.match(html, /\(206\) 555-0144/);
    assert.match(html, /100 Main St, Seattle, WA 98104/);
    assert.match(html, /\$30,000/);
    assert.match(html, /11 years/);
    assert.match(html, /General, Commercial/);
    assert.match(html, /data-watchlist-form/);
  } finally {
    db.close();
  }
});

test("GET /permits includes a contextual dataset CTA", async () => {
  const html = await (
    await worker.fetch(new Request("https://buildingseattle.com/permits?neighborhood=Ballard"), createEnv(), createCtx())
  ).text();
  assert.match(html, /utm_content=permits/);
  assert.match(html, /Ballard permits in a spreadsheet/);
});

test("POST /ingest/permit/enrichment/batch and /ingest/contractor/batch reject >500 items with 413", async () => {
  const env = createEnv();
  const oversized = Array.from({ length: 501 }, (_, i) => ({ permit_number: `P-${i}`, name: `Co ${i}` }));

  const enrichRes = await worker.fetch(
    new Request("http://example.com/ingest/permit/enrichment/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ingest-Token": "test-ingest-token" },
      body: JSON.stringify({ items: oversized }),
    }),
    env,
    createCtx(),
  );
  assert.equal(enrichRes.status, 413);

  const contractorRes = await worker.fetch(
    new Request("http://example.com/ingest/contractor/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ingest-Token": "test-ingest-token" },
      body: JSON.stringify({ items: oversized }),
    }),
    env,
    createCtx(),
  );
  assert.equal(contractorRes.status, 413);
});
