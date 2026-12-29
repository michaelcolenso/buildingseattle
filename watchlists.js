// Pure rendering and email-building helpers for entity watchlists
// (contractor, neighborhood, address, new businesses). Kept separate from worker.js so
// constants and templates can be unit-tested directly.

import { displayName, escapeHtml, isClosedPermitStatus, statusLabel } from "./site_content.js";
import { businessFilterFromValue, businessFilterPath } from "./new_businesses.js";

export const WATCHLIST_ENTITY_TYPES = Object.freeze(["contractor", "neighborhood", "address", "new_businesses"]);
export const WATCHLIST_SLUG_MAX_LENGTH = 160;
export const WATCHLIST_SEND_BATCH_LIMIT = 500;
export const WATCHLIST_PERMITS_PER_DIGEST = 25;

export function isValidWatchlistEntityType(type) {
  return WATCHLIST_ENTITY_TYPES.includes(String(type || "").trim().toLowerCase());
}

export function watchlistEntityUrl(baseUrl, entityType, entityValue) {
  const root = String(baseUrl || "").replace(/\/+$/, "");
  const encoded = encodeURIComponent(String(entityValue || ""));
  if (entityType === "contractor") return `${root}/contractor/${encoded}`;
  if (entityType === "neighborhood") return `${root}/neighborhood/${encoded}`;
  if (entityType === "address") return `${root}/address/${encoded}`;
  if (entityType === "new_businesses") {
    return `${root}${businessFilterPath(businessFilterFromValue(entityValue) || {})}`;
  }
  return `${root}/permits`;
}

/** Sign-up, confirmation and unsubscribe wording for one kind of watchlist. */
export function watchlistCopy(entityType, label) {
  if (entityType === "new_businesses") {
    return {
      interest: "new_businesses",
      cadence: "weekly",
      heading: "Get this list every Monday",
      intro: `Free weekly email with ${label}, including street address and phone. Double opt-in, one-click unsubscribe.`,
      inputLabel: `Email address for ${label}`,
      button: "Email me",
      target: label,
      confirmSubject: `Confirm your weekly email: ${label}`,
      schedule: "You will receive one email a week, on Mondays, only when there are new businesses to list.",
      start: `Press the button to start a Monday email of ${label}.`,
      confirmed: `You will receive an email on Mondays when there are ${label}.`,
      stop: `Press the button to stop the weekly email of ${label}.`,
      stopped: `You will no longer receive the weekly email of ${label}.`,
    };
  }
  return {
    interest: "new_permits",
    cadence: "daily",
    heading: `Watch ${label} for new permits`,
    intro: `Free daily email when a new Seattle permit is filed for ${label}. Double opt-in, one-click unsubscribe.`,
    inputLabel: `Email address for ${label} permit alerts`,
    button: "Watch",
    target: `${label} (${entityType})`,
    confirmSubject: `Confirm watchlist alerts for ${label}`,
    schedule: "You will receive a daily digest only when new permits are filed for this target.",
    start: `Press the button to start daily new-permit alerts for ${label}.`,
    confirmed: `You will receive a daily digest when new Seattle permits are filed for ${label}.`,
    stop: `Press the button to stop new-permit alerts for ${label}.`,
    stopped: `You will no longer receive new-permit alerts for ${label}.`,
  };
}

/**
 * Render an inline new-permit watchlist sign-up card for entity pages.
 * Keeps an entry point to per-permit status alerts when an open permit exists.
 */
export function renderWatchlistCard({
  entityType,
  entityValue,
  entityLabel,
  permits = [],
  turnstileSiteKey = "",
} = {}) {
  const label = String(entityLabel || entityValue || "this entity");
  const open = (permits || []).find((p) => p?.permit_number && !isClosedPermitStatus(p.status));
  const typeAttr = escapeHtml(entityType || "");
  const valueAttr = escapeHtml(entityValue || "");
  const labelAttr = escapeHtml(label);
  const copy = watchlistCopy(entityType, label);
  const turnstileHtml = turnstileSiteKey
    ? `<div class="cf-turnstile" data-sitekey="${escapeHtml(turnstileSiteKey)}" style="margin-top:0.5rem;"></div>`
    : "";
  const statusAlertNote = open
    ? `<p style="margin:0.65rem 0 0;font-size:0.8rem;color:var(--text-muted);">Tracking a single permit instead? <a class="ent-link" href="/permits/${encodeURIComponent(open.permit_number)}#permit-alerts">Watch permit ${escapeHtml(open.permit_number)} status &rarr;</a></p>`
    : `<p style="margin:0.65rem 0 0;font-size:0.8rem;color:var(--text-muted);">${entityType === "new_businesses" ? "" : '<a class="ent-link" href="/alerts">How alerts work</a> &middot; '}<a class="ent-link" href="/privacy">Privacy</a></p>`;

  return `<aside class="bs-card ent-cta" id="entity-watchlist" aria-label="${entityType === "new_businesses" ? "Weekly email" : "Watch for new permits"}">
      <h3 style="margin:0 0 0.35rem;">${escapeHtml(copy.heading)}</h3>
      <p style="margin:0 0 0.75rem;font-size:0.9rem;color:var(--text-muted);">${escapeHtml(copy.intro)}</p>
      <form data-watchlist-form data-entity-type="${typeAttr}" data-entity-value="${valueAttr}" data-entity-label="${labelAttr}" style="display:flex;flex-direction:column;gap:0.5rem;">
        <div style="display:flex;gap:0.5rem;flex-wrap:wrap;">
          <input type="email" name="email" required autocomplete="email" aria-label="${escapeHtml(copy.inputLabel)}" placeholder="you@company.com" style="flex:1 1 11rem;min-width:0;padding:0.55rem 0.7rem;border:1px solid var(--border);border-radius:0.5rem;background:var(--surface);color:var(--text);font-size:0.9rem;">
          <button type="submit" class="bs-btn bs-btn--primary" style="padding:0.55rem 0.95rem;font-size:0.875rem;white-space:nowrap;">${escapeHtml(copy.button)}</button>
        </div>
        ${turnstileHtml}
        <p data-watchlist-error role="alert" hidden style="margin:0;font-size:0.8rem;color:var(--danger-solid);"></p>
      </form>
      <div data-watchlist-status role="status" tabindex="-1" hidden style="margin:0;padding:0.65rem 0.75rem;border-radius:0.5rem;background:var(--bg-alt);border:1px solid var(--border);font-size:0.875rem;color:var(--text);"></div>
      ${statusAlertNote}
    </aside>`;
}

/**
 * Build plain-text and HTML digest bodies for newly filed permits matching a watchlist.
 */
export function buildWatchlistDigestEmail({ baseUrl, watchlist, permits, unsubscribeUrl, blockAllUrl }) {
  const root = String(baseUrl || "").replace(/\/+$/, "");
  const label = watchlist.entity_label || watchlist.entity_value;
  const entityUrl = watchlistEntityUrl(root, watchlist.entity_type, watchlist.entity_value);
  const shown = (permits || []).slice(0, WATCHLIST_PERMITS_PER_DIGEST);
  const countWord = shown.length === 1 ? "new permit" : "new permits";
  const subject = `${shown.length} ${countWord} for ${label}`;

  const textLines = [
    `${shown.length} ${countWord} filed for ${label} on Building Seattle.`,
    "",
  ];
  for (const permit of shown) {
    const addr = displayName(permit.address) || "Seattle property";
    const val = permit.value ? `$${Number(permit.value).toLocaleString("en-US")}` : "Value not reported";
    const status = statusLabel(permit.status);
    const permitUrl = `${root}/permits/${encodeURIComponent(permit.permit_number)}`;
    textLines.push(`${permit.permit_number} — ${addr} (${val}, ${status})`, permitUrl, "");
  }
  textLines.push(
    `View ${label}: ${entityUrl}`,
    `Unsubscribe from this watchlist: ${unsubscribeUrl}`,
    `Stop all Building Seattle emails: ${blockAllUrl}`,
  );

  const itemsHtml = shown
    .map((permit) => {
      const addr = displayName(permit.address) || "Seattle property";
      const val = permit.value ? `$${Number(permit.value).toLocaleString("en-US")}` : "Value not reported";
      const status = statusLabel(permit.status);
      const permitUrl = `${root}/permits/${encodeURIComponent(permit.permit_number)}`;
      return `<li style="margin-bottom:0.75rem;">
        <a href="${escapeHtml(permitUrl)}"><strong>${escapeHtml(permit.permit_number)}</strong></a>: ${escapeHtml(addr)}<br>
        <span style="color:#555;font-size:0.9em;">${escapeHtml(val)} &middot; ${escapeHtml(status)}</span>
      </li>`;
    })
    .join("");

  const html = `
    <h1>${escapeHtml(subject)}</h1>
    <p>New Seattle building permit filings for <strong>${escapeHtml(label)}</strong>:</p>
    <ul>${itemsHtml}</ul>
    <p><a href="${escapeHtml(entityUrl)}">View all activity for ${escapeHtml(label)}</a></p>
    <p style="color:#666;font-size:0.9em;">
      <a href="${escapeHtml(unsubscribeUrl)}">Unsubscribe from this watchlist</a> &middot;
      <a href="${escapeHtml(blockAllUrl)}">Stop all Building Seattle emails</a>
    </p>
  `;

  return { subject, text: textLines.join("\n"), html };
}
