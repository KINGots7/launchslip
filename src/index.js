/**
 * index.js - every Forge function handler referenced from manifest.yml.
 *
 *  - Rovo actions:   checkPage, extractClaimsAction, canISay, signOffAction, suggestWording,
 *                    publishGate
 *  - Jira trigger:   onIssueUpdated (avi:jira:updated:issue)
 *  - UI resolver:    handler (used by the Confluence byline item)
 */
import * as ResolverPkg from '@forge/resolver';
import { kvs } from '@forge/kvs';
import { extractClaims } from './lib/claims.js';
import { classifyIssueDetailed, STATUS_LABEL, publishGate as computeGate, gateMessage } from './lib/scoring.js';
import {
  detectSlips,
  saferWording,
  mergeSignoffProperty,
  alertMarkerKey,
  shouldSkipAlert,
  DEDUP_WINDOW_MS
} from './lib/slip.js';
import { getPage, normalisePageId, userCanReadPage, addPageFooterComment, escapeHtml } from './lib/confluence.js';
import { getIssue, addJiraComment, getSignoffProperty, setSignoffProperty } from './lib/jira.js';
import {
  analysePage,
  matchClaim,
  signOff,
  getSnapshot,
  saveSnapshot,
  pagesForIssue
} from './lib/engine.js';

/**
 * ESM/CJS interop guard. @forge/resolver is published as CommonJS with
 * `exports.default = Resolver`. Depending on how the bundler wraps it, the
 * namespace import can expose the class directly, as `.default`, or as
 * `.default.default`. Unwrap until we reach the actual constructor so that
 * `new Resolver()` never fails with "is not a constructor" at module load.
 */
function unwrapDefault(mod) {
  let value = mod;
  while (value && typeof value !== 'function' && value.default) value = value.default;
  return value;
}
const Resolver = unwrapDefault(ResolverPkg);

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

/**
 * Find the calling user's accountId for a Rovo action. Forge passes it in the
 * second "context" argument (principal); some payloads also carry payload.context.
 */
function actorFrom(payload, context) {
  return context?.principal?.accountId || payload?.context?.accountId || null;
}

/**
 * Resolve a page id from a Rovo payload (input, URL, or the page the user is
 * currently looking at) and verify the user may read it. The app reads pages
 * with asApp(), so this check stops users from reading pages they cannot see.
 */
async function authorisedPageId(payload, context) {
  const raw = payload?.pageId || payload?.context?.confluence?.contentId;
  if (!raw) throw new Error('Please provide a Confluence page ID or page URL.');
  const pageId = normalisePageId(raw);
  const accountId = actorFrom(payload, context);
  if (!(await userCanReadPage(pageId, accountId))) {
    throw new Error(`You do not have permission to view page ${pageId} (or it does not exist).`);
  }
  return { pageId, accountId };
}

/** Wrap a Rovo action so failures become a readable message instead of a crash. */
function rovoAction(fn) {
  return async (payload, context) => {
    try {
      return await fn(payload || {}, context);
    } catch (err) {
      console.error('Launchslip action failed:', err);
      return { error: err.message || String(err) };
    }
  };
}

/** Compact, JSON-able view of an analysis for the Rovo agent. */
function summarise(analysis) {
  const { score, percent, passes, counts } = analysis.readiness;
  return {
    pageId: analysis.pageId,
    title: analysis.title,
    readiness: { score, percent, passes, counts },
    formula: 'readiness = sum(w*s)/sum(w); w = 2 for headline claims (title/first paragraph) else 1; s = 1 shipped, 0.5 at risk, 0 cut. Passes only at 100% with no cut claims.',
    claims: analysis.claims.map((c) => ({
      id: c.id,
      claim: c.text,
      headline: c.headline,
      status: c.status,
      label: STATUS_LABEL[c.status],
      ticket: c.match ? c.match.key : null,
      ticketSummary: c.match ? c.match.summary : null,
      jiraStatus: c.match ? c.match.statusName : null,
      overdue: c.match ? c.match.overdue : false,
      confidence: c.match ? c.match.confidence : 0,
      lowConfidence: !c.match || c.match.confidence < 0.67,
      otherCandidates: c.candidates.filter((x) => !c.match || x.key !== c.match.key).map((x) => `${x.key} (${x.summary}, ${x.confidence})`),
      saferWording: c.saferWording
    }))
  };
}

/* ------------------------------------------------------------------ */
/* Rovo actions                                                        */
/* ------------------------------------------------------------------ */

/** Analyse a page: per-claim status, linked ticket, readiness and safer wording. */
export const checkPage = rovoAction(async (payload, context) => {
  const { pageId } = await authorisedPageId(payload, context);
  return summarise(await analysePage(pageId));
});

/** Only list the claims (no Jira lookups). */
export const extractClaimsAction = rovoAction(async (payload, context) => {
  const { pageId } = await authorisedPageId(payload, context);
  const page = await getPage(pageId);
  return { pageId, title: page.title, claims: extractClaims(page.title, page.body) };
});

/** "Can I say X?" - find the best ticket for a single sentence and give a verdict. */
export const canISay = rovoAction(async (payload) => {
  const claim = String(payload.claim || '').trim();
  if (!claim) throw new Error('Please provide the sentence (claim) you want to check.');
  const { match, candidates } = await matchClaim(claim);
  const verdicts = { shipped: 'Yes, shipped', at_risk: 'Not yet', cut: 'No, cut' };
  if (!match) {
    return {
      claim,
      verdict: 'Not yet',
      reason: 'No Jira ticket confidently matches this claim, so it cannot be proven shipped.',
      candidates: candidates.slice(0, 3).map((c) => ({ key: c.key, summary: c.summary, jiraStatus: c.statusName, confidence: c.confidence })),
      saferWording: saferWording(claim, 'at_risk')
    };
  }
  return {
    claim,
    verdict: verdicts[match.status],
    ticket: match.key,
    ticketSummary: match.summary,
    jiraStatus: match.statusName,
    status: match.status,
    confidence: match.confidence,
    saferWording: match.status === 'shipped' ? null : saferWording(claim, match.status)
  };
});

/**
 * Sign off a page: freeze claims so later slips trigger alerts.
 * A blocked page is still signed off, but engine.signOff() also posts a
 * "Not ready to publish" footer comment; the gate is returned for the agent.
 */
export const signOffAction = rovoAction(async (payload, context) => {
  const { pageId, accountId } = await authorisedPageId(payload, context);
  const { snapshot, readiness, gate, bannerPosted } = await signOff(pageId, accountId);
  const watching = 'Launchslip will comment on the page and the ticket if any linked ticket slips.';
  return {
    pageId: snapshot.pageId,
    title: snapshot.title,
    signedOffAt: snapshot.signedOffAt,
    readiness,
    gate,
    bannerPosted,
    linkedTickets: snapshot.claims.filter((c) => c.key).map((c) => `${c.key} (${c.statusName})`),
    message:
      gate.verdict === 'ok'
        ? `Signed off. ${gateMessage(gate)}. ${watching}`
        : `Signed off, but NOT ready to publish (${gate.label}). A "Not ready to publish" comment ${
            bannerPosted ? 'was posted on the page' : 'was already posted on the page recently'
          }. ${watching}`
  };
});

/**
 * "Ready to publish?" - the publish gate. Passes only when every claim on the
 * page is shipped; otherwise lists the blocking claims (cut first, then at risk).
 */
export const publishGate = rovoAction(async (payload, context) => {
  const { pageId } = await authorisedPageId(payload, context);
  return gateResult(pageId);
});

/**
 * Shared publish gate logic (used by the publish-gate action).
 * Callers are responsible for any authorisation check.
 */
async function gateResult(pageId) {
  const analysis = await analysePage(pageId);
  const gate = computeGate(analysis.claims);
  return {
    pageId: analysis.pageId,
    title: analysis.title,
    message: gateMessage(gate),
    ...gate,
    readinessPercent: analysis.readiness.percent
  };
}

/** Deterministic safer wording for a claim given a status. */
export const suggestWording = rovoAction(async (payload) => {
  const claim = String(payload.claim || '').trim();
  const status = ['shipped', 'at_risk', 'cut'].includes(payload.status) ? payload.status : 'at_risk';
  if (!claim) throw new Error('Please provide the sentence (claim) to rewrite.');
  return { claim, status, saferWording: saferWording(claim, status) };
});

/* ------------------------------------------------------------------ */
/* Jira trigger: avi:jira:updated:issue                                */
/* ------------------------------------------------------------------ */

/**
 * When an issue changes, check every signed-off page that quotes it. If the
 * issue got worse (e.g. Done -> Won't Do), comment on the page and the issue,
 * then update the snapshot so the same alert is not posted twice.
 */
export async function onIssueUpdated(event) {
  const issueKey = event?.issue?.key;
  const items = event?.changelog?.items;
  // Diagnostic log first, so we can always see the trigger fired in `forge logs`.
  console.log('LAUNCHSLIP_TRIGGER', issueKey, JSON.stringify(Array.isArray(items) ? items.map((i) => i.field) : []));
  if (!issueKey) return;

  // Skip updates that did not touch status/resolution (comments, labels, ...).
  if (Array.isArray(items) && items.length > 0 && !items.some((i) => ['status', 'resolution'].includes(String(i.field).toLowerCase()))) {
    return;
  }

  // Collect snapshots (pageId -> snapshot). Primary source: the Jira issue
  // property written by sign-off (visible across installations). Secondary:
  // KVS, which only has data if sign-off ran in this same installation.
  const snapshots = new Map();
  let property = null;
  try {
    property = await getSignoffProperty(issueKey);
  } catch (err) {
    console.error(`Launchslip: failed to read sign-off property on ${issueKey}:`, err);
  }
  for (const [pageId, page] of Object.entries(property?.pages || {})) {
    snapshots.set(String(pageId), { pageId: String(pageId), ...page, claims: (page.claims || []).map((c) => ({ ...c })) });
  }
  try {
    for (const pageId of await pagesForIssue(issueKey)) {
      if (snapshots.has(String(pageId))) continue;
      const snap = await getSnapshot(pageId);
      if (snap) snapshots.set(String(pageId), snap);
    }
  } catch (err) {
    console.error(`Launchslip: failed to read KVS snapshots for ${issueKey}:`, err);
  }
  if (snapshots.size === 0) return;

  // Always re-fetch: the event payload may be stale or partial.
  const issue = await getIssue(issueKey);
  if (!issue) return;
  const { status } = classifyIssueDetailed(issue);

  // Working copy of the property; written back once at the end if anything changed.
  let nextProperty = property ? { pages: { ...(property.pages || {}) } } : null;
  let propertyChanged = false;

  for (const [pageId, snapshot] of snapshots) {
    try {
      const slips = detectSlips(snapshot, issueKey, status);

      // Refresh stored status even if nothing slipped (e.g. at_risk -> shipped),
      // so future comparisons start from the latest known state.
      let changed = false;
      for (const c of snapshot.claims || []) {
        if (c.key === issueKey && (c.status !== status || c.statusName !== issue.statusName)) {
          c.status = status;
          c.statusName = issue.statusName;
          changed = true;
        }
      }

      // Dedup guard: Jira may deliver the same event twice, and the property
      // and KVS copies can race. Skip if this exact issue + page + from->to
      // transition was alerted within the last 2 minutes. The marker lives in
      // this (Jira) installation's KVS; only the trigger reads it.
      if (slips.length > 0 && (await alreadyAlerted(issueKey, pageId, slips[0].from, status))) {
        console.log(`LAUNCHSLIP_DEDUP_SKIP key=${issueKey} page=${pageId} from=${slips[0].from} to=${status}`);
        slips.length = 0; // still fall through so the stored status is refreshed below
      }

      if (slips.length > 0) {
        const label = issue.resolutionName ? `${issue.statusName} (${issue.resolutionName})` : issue.statusName;

        // Jira comment always (same product as this trigger, so it should work).
        const jiraText = slips
          .map((s) => `Launchslip slip alert: ${issueKey} moved to ${label}. Signed-off launch page "${snapshot.title}" (${pageId}) says: "${s.claim.text}". Safer wording: "${s.saferWording}"`)
          .join('\n');
        await addJiraComment(issueKey, jiraText);

        // Confluence footer comment is best effort: cross-product calls from the
        // Jira installation may fail, and that must not block the Jira alert.
        try {
          const html = slips
            .map(
              (s) =>
                `<p><strong>Launchslip slip alert:</strong> ${escapeHtml(issueKey)} moved to ${escapeHtml(label)}. ` +
                `This sentence is no longer true: <em>"${escapeHtml(s.claim.text)}"</em>. ` +
                `Safer wording: <em>"${escapeHtml(s.saferWording)}"</em></p>`
            )
            .join('');
          await addPageFooterComment(pageId, html, snapshot.type || 'page');
        } catch (err) {
          console.error(`Launchslip: Confluence footer comment failed for page ${pageId}:`, err);
        }

        console.log(`LAUNCHSLIP_SLIP_ALERT key=${issueKey} page=${pageId} from=${slips[0].from} to=${status} claims=${slips.length}`);
      }

      if (changed) {
        // Update the issue property so the same alert is not repeated.
        if (nextProperty?.pages?.[pageId]) {
          nextProperty = mergeSignoffProperty(nextProperty, snapshot, issueKey);
          propertyChanged = true;
        }
        // Also keep the KVS copy in sync if this installation has one. The
        // property copy only holds this issue's claims, so patch the stored
        // full snapshot's claims in place rather than overwriting it.
        try {
          const stored = await getSnapshot(pageId);
          if (stored) {
            for (const c of stored.claims || []) {
              if (c.key === issueKey) {
                c.status = status;
                c.statusName = issue.statusName;
              }
            }
            await saveSnapshot(stored);
          }
        } catch (err) {
          console.error(`Launchslip: failed to update KVS snapshot ${pageId}:`, err);
        }
      }
    } catch (err) {
      // One broken page must not stop alerts for the others.
      console.error(`Launchslip: failed to process page ${pageId} for ${issueKey}:`, err);
    }
  }

  if (propertyChanged) {
    try {
      await setSignoffProperty(issueKey, nextProperty);
    } catch (err) {
      console.error(`Launchslip: failed to update sign-off property on ${issueKey}:`, err);
    }
  }
}

/**
 * Check-and-set the slip alert dedup marker. Returns true if the same alert was
 * posted less than 2 minutes ago; otherwise records "now" and returns false.
 * The marker is written BEFORE the comments are posted so a duplicate event
 * arriving moments later is also skipped. KVS failures never block an alert.
 */
async function alreadyAlerted(issueKey, pageId, from, to) {
  const key = alertMarkerKey(issueKey, pageId, from, to);
  const now = Date.now();
  try {
    const last = await kvs.get(key);
    if (shouldSkipAlert(last, now, DEDUP_WINDOW_MS)) return true;
    // TTL lets KVS clean the marker up; the timestamp comparison above is the
    // real check because TTL expiry is not exact.
    await kvs.set(key, now, { ttl: { value: Math.ceil((DEDUP_WINDOW_MS * 5) / 1000), unit: 'SECONDS' } });
  } catch (err) {
    console.error(`Launchslip: dedup marker check failed for ${key}:`, err);
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* UI resolver (Confluence byline item)                                */
/* ------------------------------------------------------------------ */

const resolver = new Resolver();

/** The byline is rendered on a page the user is viewing, so context gives the page id. */
function contextPageId(req) {
  const id = req.context?.extension?.content?.id;
  if (!id) throw new Error('No Confluence content in context.');
  return String(id);
}

// Analysis plus the publish gate, so the byline can show "Blocked" / "Ready".
resolver.define('analyse', async (req) => {
  const analysis = await analysePage(contextPageId(req));
  return { ...analysis, gate: computeGate(analysis.claims) };
});

// Sign-off from the byline button. Same behaviour as the Rovo action: a blocked
// page is still signed off, and engine.signOff() posts the not-ready comment.
resolver.define('signOff', async (req) => {
  const { snapshot, readiness, gate, bannerPosted } = await signOff(contextPageId(req), req.context.accountId);
  return { snapshot, readiness, gate, bannerPosted };
});

resolver.define('getSnapshot', async (req) => getSnapshot(contextPageId(req)));

export const handler = resolver.getDefinitions();
