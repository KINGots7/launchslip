/**
 * slip.js - pure helpers that detect when a signed-off claim becomes untrue
 * ("slips") and propose safer wording. No Forge imports (unit-testable).
 */
import { RANK } from './scoring.js';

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

// Rewrites from "it exists now" phrasing to "it is coming" phrasing (at_risk).
const SOON_REWRITES = [
  [/\byou can now\b/gi, 'soon you will be able to'],
  [/\byou can\b/gi, 'soon you will be able to'],
  [/\bis now available\b/gi, 'is coming soon'],
  [/\bare now available\b/gi, 'are coming soon'],
  [/\bis available\b/gi, 'is coming soon'],
  [/\bare available\b/gi, 'are coming soon'],
  [/\bnow supports\b/gi, 'will soon support'],
  [/\bsupports\b/gi, 'will soon support'],
  [/\bnow lets you\b/gi, 'will soon let you'],
  [/\blets you\b/gi, 'will soon let you'],
  [/\bintroducing\b/gi, 'coming soon:'],
  [/\bwe('re| are) launching\b/gi, "we're preparing to launch"],
  [/\bships with\b/gi, 'will soon ship with'],
  [/\bships\b/gi, 'is coming soon']
];

// Rewrites for cut features: never claim it, at most say it is on the roadmap.
const ROADMAP_REWRITES = [
  [/\byou can now\b/gi, 'in the future you may be able to'],
  [/\byou can\b/gi, 'in the future you may be able to'],
  [/\b(is|are) now available\b/gi, '$1 on our roadmap'],
  [/\b(is|are) available\b/gi, '$1 on our roadmap'],
  [/\bnow supports\b/gi, 'may support in future'],
  [/\bsupports\b/gi, 'may support in future'],
  [/\bnow lets you\b/gi, 'may in future let you'],
  [/\blets you\b/gi, 'may in future let you'],
  [/\bintroducing\b/gi, 'on our roadmap:'],
  [/\bwe('re| are) launching\b/gi, "we're exploring"],
  [/\bships with\b/gi, 'may ship with'],
  [/\bships\b/gi, 'is on our roadmap']
];

/** Apply the first matching rewrite rule (one rule keeps the output readable). */
function applyFirst(text, rules) {
  for (const [re, replacement] of rules) {
    re.lastIndex = 0;
    if (re.test(text)) {
      re.lastIndex = 0;
      return text.replace(re, replacement);
    }
  }
  return null;
}

/** Upper-case the first character and make sure the sentence ends with a period. */
function tidy(text) {
  const t = text.replace(/\s+/g, ' ').trim().replace(/[.!]+$/, '');
  return t.charAt(0).toUpperCase() + t.slice(1) + '.';
}

/**
 * Deterministic "safer" rewrite of a claim sentence for its current status.
 * - shipped: unchanged (the sentence is true).
 * - at_risk: "coming soon" phrasing.
 * - cut:     remove the claim, or reframe it as "on our roadmap".
 *
 * @param {string} claimText
 * @param {"shipped"|"at_risk"|"cut"} status
 * @returns {string}
 */
export function saferWording(claimText, status) {
  const text = String(claimText || '').trim();
  if (!text || status === 'shipped') return text;
  if (status === 'cut') {
    const rewritten = applyFirst(text, ROADMAP_REWRITES);
    return rewritten
      ? tidy(rewritten)
      : `Remove this sentence, or say: "${tidy(text).replace(/\.$/, '')}" is on our roadmap.`;
  }
  const rewritten = applyFirst(text, SOON_REWRITES);
  return rewritten ? tidy(rewritten) : `Coming soon: ${tidy(text)}`;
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
