/**
 * slip.js - pure helpers that detect when a signed-off claim becomes untrue
 * ("slips"), dedup helpers for alerts/banners, and the not-ready banner HTML.
 * No Forge imports (unit-testable).
 */
import { RANK } from './scoring.js';
import { saferWording } from './wording.js';
import { escapeHtml } from './html.js';

/**
 * Compare a signed-off snapshot with a ticket's new status.
 * Only reports claims whose status got WORSE by rank (shipped -> at_risk,
 * shipped -> cut, at_risk -> cut). Moves inside the same rank (for example
 * "In Review" -> "In Progress", both at_risk) are harmless and ignored.
 *
 * @param {{claims:{id:string,text:string,key:string|null,status:string}[]}} snapshot
 * @param {string} issueKey
 * @param {"shipped"|"at_risk"|"cut"} newStatus
 * @returns {{claim:object, from:string, to:string, saferWording:string}[]}
 */
export function detectSlips(snapshot, issueKey, newStatus) {
  if (!snapshot || !Array.isArray(snapshot.claims) || !(newStatus in RANK)) return [];
  return snapshot.claims
    .filter((c) => c.key === issueKey)
    .filter((c) => (RANK[c.status] ?? RANK.at_risk) > RANK[newStatus])
    .map((claim) => ({
      claim,
      from: claim.status,
      to: newStatus,
      saferWording: saferWording(claim.text, newStatus)
    }));
}

// The single safer-wording generator lives in wording.js; re-exported here so
// existing imports (`import { saferWording } from './slip.js'`) keep working.
export { saferWording };

/* ------------------------------------------------------------------ */
/* Dedup helpers (pure)                                                */
/* ------------------------------------------------------------------ */

/** Default dedup window: 2 minutes. */
export const DEDUP_WINDOW_MS = 120000;

/**
 * Decide whether an alert (or banner) should be skipped because an identical
 * one was posted recently. Jira can deliver the same issue-updated event more
 * than once, and users may click "Sign off" repeatedly.
 *
 * @param {number|null|undefined} lastAlertedAtMs - epoch ms of the previous alert, if any
 * @param {number} nowMs - current epoch ms (injectable for tests)
 * @param {number} [windowMs=120000]
 * @returns {boolean} true when the previous alert is less than windowMs old
 */
export function shouldSkipAlert(lastAlertedAtMs, nowMs, windowMs = DEDUP_WINDOW_MS) {
  const last = Number(lastAlertedAtMs);
  if (lastAlertedAtMs === null || lastAlertedAtMs === undefined || !Number.isFinite(last)) return false;
  const age = nowMs - last;
  // Small negative ages (clock skew between invocations) count as "just now";
  // a timestamp far in the future is treated as bogus so alerts are never muted forever.
  return age < windowMs && age > -windowMs;
}

/**
 * Forge KVS keys may only contain letters, digits and : . _ - # and spaces,
 * so anything else (e.g. the apostrophe in "Won't Do") becomes "_".
 */
function kvsSafe(part) {
  return String(part ?? '').replace(/[^a-zA-Z0-9:._#-]/g, '_');
}

/** KVS key for the slip alert dedup marker: alerted-<issue>-<page>-<from>-<to>. */
export function alertMarkerKey(issueKey, pageId, from, to) {
  return ['alerted', issueKey, pageId, from, to].map(kvsSafe).join('-');
}

/** KVS key for the "not ready to publish" banner dedup marker. */
export function bannerMarkerKey(pageId) {
  return `banner-${kvsSafe(pageId)}`;
}

/**
 * Skip a banner only if the previous banner for the page had the SAME content
 * and was posted inside the window. A changed set of blockers posts again.
 *
 * @param {{at:number, html:string}|null|undefined} previous
 * @param {string} html
 * @param {number} nowMs
 */
export function shouldSkipBanner(previous, html, nowMs, windowMs = DEDUP_WINDOW_MS) {
  return Boolean(previous && previous.html === html && shouldSkipAlert(previous.at, nowMs, windowMs));
}

/**
 * Storage-format HTML for the "Not ready to publish" footer comment posted
 * when a blocked page is signed off. All user text is escaped.
 *
 * @param {{label:string, blockers:{text:string,key:string|null,status:string,jiraStatus?:string|null,saferWording:string|null}[]}} gate
 * @returns {string}
 */
export function buildNotReadyBannerHtml(gate) {
  const icon = { cut: '\u274c Cut', at_risk: '\u26a0\ufe0f At risk' };
  const items = (gate.blockers || [])
    .map((b) => {
      const ticket = b.key
        ? ` (${escapeHtml(b.key)}${b.jiraStatus ? `, ${escapeHtml(b.jiraStatus)}` : ''})`
        : ' (no matching ticket)';
      const safer = b.saferWording ? ` Safer wording: <em>"${escapeHtml(b.saferWording)}"</em>` : '';
      return `<li>${icon[b.status] || icon.at_risk}: <em>"${escapeHtml(b.text)}"</em>${ticket}.${safer}</li>`;
    })
    .join('');
  return (
    `<p><strong>\u26d4 Not ready to publish</strong> - ${escapeHtml(gate.label)}. ` +
    'Launchslip signed off this page, but these claims are not shipped yet:</p>' +
    `<ul>${items}</ul>`
  );
}

/**
 * Pure helper: merge one page's signed-off claims for `issueKey` into an
 * existing launchslip-signoff issue property value. Only claims linked to that
 * key are stored. If the page no longer has claims for the key, the page entry
 * is removed. Returns a NEW object (input is not mutated).
 *
 * @param {{pages?:object}|null} property existing property value (or null)
 * @param {{pageId:string,title:string,type?:string,signedOffBy:string|null,signedOffAt:string,claims:object[]}} snapshot
 * @param {string} issueKey
 * @returns {{pages:object}}
 */
export function mergeSignoffProperty(property, snapshot, issueKey) {
  const pages = { ...(property?.pages || {}) };
  const claims = (snapshot.claims || [])
    .filter((c) => c.key === issueKey)
    .map(({ id, text, key, status, statusName }) => ({ id, text, key, status, statusName }));
  if (claims.length > 0) {
    pages[String(snapshot.pageId)] = {
      title: snapshot.title,
      type: snapshot.type || 'page',
      signedOffBy: snapshot.signedOffBy ?? null,
      signedOffAt: snapshot.signedOffAt,
      claims
    };
  } else {
    delete pages[String(snapshot.pageId)];
  }
  return { pages };
}
