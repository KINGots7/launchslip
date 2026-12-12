/**
 * engine.js - orchestrates the pure helpers with Jira/Confluence/storage calls.
 *
 * Storage layout (Forge Key-Value Store, @forge/kvs):
 *   snapshot-<pageId>  -> { pageId, title, type, signedOffBy, signedOffAt,
 *                           claims:[{id,text,key,status,statusName}] }
 *   issue-<ISSUEKEY>   -> [pageId, ...]   (reverse index used by the trigger)
 *   dismissed-<pageId> -> [claimHash, ...]  ("Not a claim" in the byline)
 *   links-<pageId>     -> { claimHash: "KEY" } ("Link ticket" in the byline)
 *   banner-<pageId>    -> { at, html }    (dedup for the "Not ready to publish"
 *                                          comment; expires via KVS TTL)
 *
 * Confluence and Jira share ONE installation (see `app.compatibility` in
 * manifest.yml), so sign-off, the byline and the Jira trigger all read and
 * write the same KVS. Sign-off additionally mirrors the per-issue data onto
 * each linked Jira issue as the `launchslip-signoff` entity property:
 * { pages: { "<pageId>": { title, type, signedOffBy, signedOffAt,
 * claims:[...] } } } - claims limited to that issue key.
 *
 * Jira visibility: every function that reads Jira on behalf of a person takes a
 * `viewer` ({ accountId }) and passes it to jira.js, which only returns issues
 * that person may browse (asUser first, permission-checked asApp fallback, fail
 * closed). Claims whose tickets are hidden simply come back unmatched (at
 * risk) - we never reveal that a hidden ticket exists.
 *
 * Editor-only mutations: every function here that CHANGES state on behalf of
 * a person (signOff, dismissClaim, undismissClaim, linkTicket) starts with
 * `await requireEditor(pageId, viewer.accountId)`, BEFORE reading or writing
 * anything. Because the guard lives here (not only in the callers), the byline
 * resolver, the Rovo sign-off action and any future entry point all get it.
 */
import { kvs } from '@forge/kvs';
import { extractClaims, confidence } from './claims.js';
import { classifyIssueDetailed, readiness, publishGate } from './scoring.js';
import {
  saferWording,
  mergeSignoffProperty,
  bannerMarkerKey,
  shouldSkipBanner,
  buildNotReadyBannerHtml,
  DEDUP_WINDOW_MS
} from './slip.js';
import { getPage, addPageFooterComment, userCanEditPage } from './confluence.js';
import { createEditorGuard } from './pagePermission.js';
import { searchIssues, getRecentIssues, getSignoffProperty, setSignoffProperty, getIssueForViewer } from './jira.js';
import { applyOverrides, addDismissed, removeDismissed, normaliseIssueKey } from './overrides.js';

// Below this confidence a candidate ticket is not linked to the claim.
export const MIN_CONFIDENCE = 0.34;

const snapshotKey = (pageId) => `snapshot-${pageId}`;
const indexKey = (issueKey) => `issue-${issueKey}`;
const dismissedKey = (pageId) => `dismissed-${pageId}`;
const linksKey = (pageId) => `links-${pageId}`;

/**
 * Throws "Only page editors can sign off / change claims on this page." unless
 * Confluence confirms `accountId` may edit ('update') the page. Fails closed:
 * a missing accountId or any error during the check also refuses.
 * Exported so other entry points can reuse it.
 */
export const requireEditor = createEditorGuard(userCanEditPage);

/** Read the writer's per-page overrides (dismissed claims and manual links). */
export async function getOverrides(pageId) {
  const [dismissed, links] = await Promise.all([kvs.get(dismissedKey(pageId)), kvs.get(linksKey(pageId))]);
  return { dismissed: dismissed || [], links: links || {} };
}

/**
 * Mark a claim (by hash) as "Not a claim" for a page.
 * @param {{accountId?:string}} viewer - must be able to edit the page
 */
export async function dismissClaim(pageId, hash, viewer) {
  await requireEditor(pageId, viewer?.accountId); // editors only, before any change
  const { dismissed } = await getOverrides(pageId);
  await kvs.set(dismissedKey(pageId), addDismissed(dismissed, String(hash)));
  return { ok: true };
}

/**
 * Undo "Not a claim".
 * @param {{accountId?:string}} viewer - must be able to edit the page
 */
export async function undismissClaim(pageId, hash, viewer) {
  await requireEditor(pageId, viewer?.accountId); // editors only, before any change
  const { dismissed } = await getOverrides(pageId);
  await kvs.set(dismissedKey(pageId), removeDismissed(dismissed, String(hash)));
  return { ok: true };
}

/**
 * Manually link a claim to an issue key. The key must exist AND be visible to
 * the viewer (checked via getIssueForViewer), otherwise an error is thrown.
 * An empty key removes the manual link. Only page editors may link/unlink.
 */
export async function linkTicket(pageId, hash, rawKey, viewer) {
  await requireEditor(pageId, viewer?.accountId); // editors only, before any change
  const { links } = await getOverrides(pageId);
  const next = { ...links };
  if (!String(rawKey || '').trim()) {
    delete next[hash];
    await kvs.set(linksKey(pageId), next);
    return { ok: true, key: null };
  }
  const key = normaliseIssueKey(rawKey);
  if (!key) throw new Error(`"${rawKey}" is not a valid Jira issue key (expected something like LAUNCH-3).`);
  const issue = await getIssueForViewer(key, viewer).catch(() => null);
  if (!issue) throw new Error(`Issue ${key} was not found, or you do not have permission to view it.`);
  next[hash] = key;
  await kvs.set(linksKey(pageId), next);
  return { ok: true, key };
}

/**
 * Build a match object for a manually linked key, re-reading the issue with
 * the viewer's permissions. Returns null if the viewer can no longer see it.
 */
async function manualMatch(key, viewer) {
  const issue = await getIssueForViewer(key, viewer).catch(() => null);
  if (!issue) return null;
  const detail = classifyIssueDetailed(issue);
  return {
    key: issue.key,
    // Numeric ids, used only to build Teamwork Graph ARIs (lib/teamworkGraph.js).
    issueId: issue.id,
    projectId: issue.projectId,
    summary: issue.summary,
    status: detail.status,
    statusName: issue.statusName,
    overdue: detail.overdue,
    confidence: 1,
    manual: true
  };
}

/**
 * Create a per-request cache for the "recent issues" fallback. Pass the same
 * object to every matchClaim() call within one analysis so the fallback JQL
 * request runs at most once, even when claims are matched in parallel (we cache
 * the in-flight Promise, not just the result).
 */
export function createMatchContext() {
  return { recentIssues: null };
}

/**
 * Lazily fetch (once per context) the recently updated issues the viewer may
 * see. Never throws. A match context must only be shared between calls for the
 * SAME viewer, otherwise one user's issue list could leak into another's.
 */
function recentIssuesFor(ctx, viewer) {
  if (!ctx.recentIssues) {
    ctx.recentIssues = getRecentIssues(viewer).catch((err) => {
      // The fallback is best-effort: if it fails we still have text-search results.
      console.error('Launchslip: recent-issues fallback search failed:', err);
      return [];
    });
  }
  return ctx.recentIssues;
}

/**
 * Match one claim sentence to its best Jira ticket.
 * Candidates come from (a) Jira text search / explicit keys and (b) a cached list
 * of recently updated issues; both are scored locally with confidence(),
 * de-duplicated by issue key, and the best one at/above MIN_CONFIDENCE wins.
 *
 * @param {string} claimText
 * @param {{accountId?:string}} viewer - the person the result is shown to;
 *                         only issues they may browse are considered.
 * @param {object} [ctx] - from createMatchContext(); share it across calls for
 *                         the same viewer to avoid re-fetching the fallback list.
 * @returns {Promise<{match:object|null, candidates:object[]}>}
 */
export async function matchClaim(claimText, viewer, ctx = createMatchContext()) {
  const [searched, recent] = await Promise.all([searchIssues(claimText, viewer), recentIssuesFor(ctx, viewer)]);

  // Text-search results go first so that, on equal confidence, they win the
  // (stable) sort below. Dedupe by key.
  const seen = new Set();
  const issues = [];
  // Fallback issues with zero keyword overlap are irrelevant noise - drop them.
  const relevantRecent = recent.filter((issue) => confidence(claimText, issue.summary, issue.key) > 0);
  for (const issue of [...searched, ...relevantRecent]) {
    if (issue && !seen.has(issue.key)) {
      seen.add(issue.key);
      issues.push(issue);
    }
  }

  const candidates = issues
    .map((issue) => {
      const detail = classifyIssueDetailed(issue);
      return {
        key: issue.key,
        // Numeric ids, used only to build Teamwork Graph ARIs (lib/teamworkGraph.js).
        issueId: issue.id,
        projectId: issue.projectId,
        summary: issue.summary,
        status: detail.status,
        statusName: issue.statusName,
        overdue: detail.overdue,
        confidence: confidence(claimText, issue.summary, issue.key)
      };
    })
    .sort((a, b) => b.confidence - a.confidence);
  const best = candidates[0];
  return { match: best && best.confidence >= MIN_CONFIDENCE ? best : null, candidates };
}

/**
 * Analyse a page: extract claims, link each to a ticket, compute readiness.
 * Callers must already have checked that the viewer can read the page.
 *
 * @param {string} pageId
 * @param {{accountId?:string}} viewer - only Jira issues this person may browse are used
 */
export async function analysePage(pageId, viewer) {
  const page = await getPage(pageId);
  // Writer overrides: dismissed claims are dropped from scoring, gate and
  // sign-off; manual links replace automatic matching.
  const overrides = await getOverrides(page.id || pageId);
  const { active: extracted, dismissed } = applyOverrides(extractClaims(page.title, page.body), overrides);
  // One shared cache per analysis: the fallback issue list is fetched once.
  const ctx = createMatchContext();

  // Match claims in parallel; each claim makes at most a few small requests.
  const claims = await Promise.all(
    extracted.map(async (claim) => {
      const { match, candidates } = claim.manualKey
        ? { match: await manualMatch(claim.manualKey, viewer), candidates: [] }
        : await matchClaim(claim.text, viewer, ctx);
      // Unmatched claims are treated as at risk: we cannot prove they shipped.
      const status = match ? match.status : 'at_risk';
      return {
        ...claim,
        match,
        candidates: candidates.slice(0, 3),
        status,
        saferWording: status === 'shipped' ? null : saferWording(claim.text, status)
      };
    })
  );

  return {
    pageId: page.id,
    title: page.title,
    type: page.type,
    url: page.url,
    claims,
    dismissed: dismissed.map((c) => ({ hash: c.hash, text: c.text })),
    readiness: readiness(claims)
  };
}

/** Read the signed-off snapshot for a page (or null). */
export async function getSnapshot(pageId) {
  return (await kvs.get(snapshotKey(pageId))) || null;
}

/** Overwrite a snapshot (used by the trigger after an alert). */
export async function saveSnapshot(snapshot) {
  await kvs.set(snapshotKey(snapshot.pageId), snapshot);
}

/** Pages that reference an issue key in their signed-off snapshot. */
export async function pagesForIssue(issueKey) {
  return (await kvs.get(indexKey(issueKey))) || [];
}

/**
 * Sign off a page: freeze the current claim -> ticket links and statuses so
 * future slips can be detected, and update the issue -> pages index.
 *
 * The analysis runs with the signing user's Jira visibility, so the snapshot
 * (and the issue properties written below) only link tickets they can see.
 *
 * Only page editors may sign off. The guard runs first, so for anyone else
 * nothing is written: no snapshot, no index, no Jira issue properties and no
 * "Not ready to publish" comment.
 *
 * @param {string} pageId
 * @param {{accountId?:string}} viewer - the signing user (must be able to edit the page)
 */
export async function signOff(pageId, viewer) {
  await requireEditor(pageId, viewer?.accountId);
  const accountId = viewer?.accountId || null;
  const analysis = await analysePage(pageId, viewer);
  const previous = await getSnapshot(analysis.pageId);

  const snapshot = {
    pageId: analysis.pageId,
    title: analysis.title,
    type: analysis.type,
    signedOffBy: accountId || null,
    signedOffAt: new Date().toISOString(),
    claims: analysis.claims.map((c) => ({
      id: c.id,
      text: c.text,
      key: c.match ? c.match.key : null,
      status: c.status,
      statusName: c.match ? c.match.statusName : null
    }))
  };
  await saveSnapshot(snapshot);

  // Maintain the reverse index: add this page to new keys, remove from dropped keys.
  const newKeys = new Set(snapshot.claims.map((c) => c.key).filter(Boolean));
  const oldKeys = new Set((previous?.claims || []).map((c) => c.key).filter(Boolean));
  for (const key of new Set([...newKeys, ...oldKeys])) {
    const pages = new Set(await pagesForIssue(key));
    if (newKeys.has(key)) pages.add(snapshot.pageId);
    else pages.delete(snapshot.pageId);
    if (pages.size > 0) await kvs.set(indexKey(key), Array.from(pages));
    else await kvs.delete(indexKey(key));
  }

  // Mirror to Jira issue properties (asApp: app bookkeeping data) so the
  // issue trigger can find this page from the issue. Read-modify-write so other pages quoting the same issue are
  // kept. Keys dropped since the last sign-off get this page removed.
  for (const key of new Set([...newKeys, ...oldKeys])) {
    try {
      const existing = await getSignoffProperty(key);
      await setSignoffProperty(key, mergeSignoffProperty(existing, snapshot, key));
    } catch (err) {
      // Don't fail the whole sign-off for one issue; the KVS copy is saved.
      console.error(`Launchslip: failed to mirror sign-off to ${key}:`, err);
    }
  }

  // Publish gate: sign-off is still recorded for a blocked page (so slip
  // alerts work), but the page gets a visible "Not ready to publish" comment.
  const gate = publishGate(analysis.claims);
  const bannerPosted = gate.verdict === 'blocked' ? await postNotReadyBanner(snapshot, gate) : false;

  return { snapshot, readiness: analysis.readiness, gate, bannerPosted };
}

/**
 * Post the "Not ready to publish" footer comment for a blocked page, unless the
 * identical banner was posted for this page within the last 2 minutes.
 *
 * Note on actually *blocking* publishing: as far as we know Forge has no
 * supported hook that can veto a Confluence publish - page events such as
 * avi:confluence:updated:page fire after the content is already published.
 * So Launchslip warns (byline indicator, Rovo verdict, this comment) instead.
 *
 * Never throws: a failed banner must not fail the sign-off itself.
 * @returns {Promise<boolean>} true if a comment was posted
 */
async function postNotReadyBanner(snapshot, gate) {
  try {
    const html = buildNotReadyBannerHtml(gate);
    const key = bannerMarkerKey(snapshot.pageId);
    const now = Date.now();
    const previous = await kvs.get(key);
    if (shouldSkipBanner(previous, html, now)) {
      console.log(`LAUNCHSLIP_BANNER_DEDUP_SKIP page=${snapshot.pageId}`);
      return false;
    }
    await addPageFooterComment(snapshot.pageId, html, snapshot.type || 'page');
    // TTL lets KVS clean the marker up; we still compare the timestamp because
    // TTL expiry is not guaranteed to be exact.
    await kvs.set(key, { at: now, html }, { ttl: { value: Math.ceil((DEDUP_WINDOW_MS * 5) / 1000), unit: 'SECONDS' } });
    return true;
  } catch (err) {
    console.error(`Launchslip: failed to post not-ready banner on page ${snapshot.pageId}:`, err);
    return false;
  }
}
