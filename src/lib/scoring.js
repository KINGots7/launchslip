/**
 * scoring.js - pure helpers that turn Jira issue state into a claim status
 * and compute the page "readiness" score. No Forge imports (unit-testable).
 *
 * Claim statuses:
 *   "shipped" - the ticket is done; the sentence is true.
 *   "at_risk" - work exists but is not done (or we could not find a ticket).
 *   "cut"     - the ticket was abandoned (Won't Do, Cancelled, ...); the sentence is false.
 */
import { saferWording as rewrite } from './wording.js';

// Rank order used to detect "slips" (a lower rank is worse).
export const RANK = Object.freeze({ cut: 0, at_risk: 1, shipped: 2 });

// Status/resolution names that mean "this will not ship".
const CUT_RE = /\b(won'?t\s*(do|fix)|cancel+ed|declined|duplicate|obsolete|rejected|abandoned)\b/i;

// Status names that mean "shipped" even if the status category is misconfigured.
const SHIPPED_RE = /^(done|released|closed|shipped|complete|completed)$/i;

/**
 * Classify a Jira issue.
 *
 * @param {object} p
 * @param {string} [p.statusName]            e.g. "In Progress"
 * @param {string} [p.statusCategoryKey]     "new" | "indeterminate" | "done"
 * @param {string} [p.resolutionName]        e.g. "Won't Do"
 * @param {string} [p.dueDate]               ISO date "2027-03-01"
 * @param {string[]} [p.fixVersionReleaseDates] ISO dates of fix versions
 * @param {Date|string|number} [p.now]       injectable clock for tests
 * @returns {"shipped"|"at_risk"|"cut"}
 */
export function classifyIssue(p = {}) {
  return classifyIssueDetailed(p).status;
}

/**
 * Same as classifyIssue but also reports whether a not-shipped issue is overdue
 * (due date or every fix-version release date is in the past).
 * @returns {{status:"shipped"|"at_risk"|"cut", overdue:boolean}}
 */
export function classifyIssueDetailed({
  statusName = '',
  statusCategoryKey = '',
  resolutionName = '',
  dueDate = null,
  fixVersionReleaseDates = [],
  now = Date.now()
} = {}) {
  if (CUT_RE.test(resolutionName || '') || CUT_RE.test(statusName || '')) {
    return { status: 'cut', overdue: false };
  }
  if (String(statusCategoryKey).toLowerCase() === 'done' || SHIPPED_RE.test(String(statusName).trim())) {
    return { status: 'shipped', overdue: false };
  }
  const nowMs = new Date(now).getTime();
  const dates = [dueDate, ...(fixVersionReleaseDates || [])].filter(Boolean).map((d) => new Date(d).getTime());
  const overdue = dates.length > 0 && dates.every((t) => !Number.isNaN(t) && t < nowMs);
  return { status: 'at_risk', overdue };
}

/** Score for a single claim status: shipped 1, at_risk 0.5, cut 0. Unknown counts as at_risk. */
export function statusScore(status) {
  if (status === 'shipped') return 1;
  if (status === 'cut') return 0;
  return 0.5;
}

/**
 * Weighted readiness for a page.
 *   score = sum(w_i * s_i) / sum(w_i), w_i = 2 for headline claims else 1.
 * A page passes only when every claim is shipped (score === 1) and nothing is cut.
 * Claims without a matched ticket (status null/undefined) count as at_risk.
 *
 * @param {{headline?:boolean, status?:string|null}[]} claims
 * @returns {{score:number, percent:number, passes:boolean, counts:{shipped:number, at_risk:number, cut:number, total:number}}}
 */
export function readiness(claims = []) {
  const counts = { shipped: 0, at_risk: 0, cut: 0, total: claims.length };
  let weighted = 0;
  let weights = 0;
  for (const claim of claims) {
    const status = claim.status === 'shipped' || claim.status === 'cut' ? claim.status : 'at_risk';
    counts[status] += 1;
    const w = claim.headline ? 2 : 1;
    weights += w;
    weighted += w * statusScore(status);
  }
  // A page with no claims has nothing false in it, so it is trivially ready.
  const score = weights === 0 ? 1 : weighted / weights;
  return {
    score,
    percent: Math.round(score * 100),
    passes: score === 1 && counts.cut === 0,
    counts
  };
}

/** Human labels with emoji, shared by the UI and the Rovo agent output. */
export const STATUS_LABEL = Object.freeze({
  shipped: '✅ Shipped',
  at_risk: '⚠️ At risk',
  cut: '❌ Cut'
});


/**
 * Normalise one claim from any of the shapes used in the app:
 *  - analysis claims  { text, status, match:{key,statusName}, saferWording }
 *  - snapshot claims  { text, key, status, statusName }
 *  - agent summaries  { claim, ticket, jiraStatus, status, saferWording }
 * Unknown/missing statuses count as at_risk (cannot be proven shipped).
 */
function gateClaim(c = {}) {
  const status = c.status === 'shipped' || c.status === 'cut' ? c.status : 'at_risk';
  const text = String(c.text ?? c.claim ?? '');
  return {
    text,
    key: c.match?.key ?? c.key ?? c.ticket ?? null,
    jiraStatus: c.match?.statusName ?? c.statusName ?? c.jiraStatus ?? null,
    status,
    label: STATUS_LABEL[status],
    saferWording: status === 'shipped' ? null : c.saferWording || rewrite(text, status)
  };
}

/**
 * Publish gate: a page may be published only when EVERY claim has shipped.
 *
 * Accepts an array of claims, or any object with a `claims` array (an
 * analysis result or a signed-off snapshot).
 *
 * @param {object[]|{claims:object[]}} readinessOrClaims
 * @returns {{verdict:'ok'|'blocked', shippedCount:number, total:number, label:string,
 *            blockers:{text:string,key:string|null,jiraStatus:string|null,status:string,label:string,saferWording:string|null}[]}}
 *          blockers: every cut claim first, then at-risk / unmatched claims
 *          (page order is kept inside each group).
 */
export function publishGate(readinessOrClaims) {
  const raw = Array.isArray(readinessOrClaims) ? readinessOrClaims : readinessOrClaims?.claims || [];
  const claims = raw.map(gateClaim);
  const shippedCount = claims.filter((c) => c.status === 'shipped').length;
  const total = claims.length;
  const blockers = [...claims.filter((c) => c.status === 'cut'), ...claims.filter((c) => c.status === 'at_risk')];
  return {
    verdict: blockers.length === 0 ? 'ok' : 'blocked',
    shippedCount,
    total,
    label: `${shippedCount} of ${total} claims shipped`,
    blockers
  };
}

/** One-line message for the gate, e.g. "⛔ Blocked: 8 of 10 claims shipped". */
export function gateMessage(gate) {
  return gate.verdict === 'ok' ? `\u2705 Ready to publish: ${gate.label}` : `\u26d4 Blocked: ${gate.label}`;
}
