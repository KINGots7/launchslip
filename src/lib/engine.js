/**
 * engine.js - orchestrates the pure helpers with Jira/Confluence/storage calls.
 *
 * Storage layout (Forge Key-Value Store, @forge/kvs):
 *   snapshot-<pageId>  -> { pageId, title, type, signedOffBy, signedOffAt,
 *                           claims:[{id,text,key,status,statusName}] }
 *   issue-<ISSUEKEY>   -> [pageId, ...]   (reverse index used by the trigger)
 */
import { kvs } from '@forge/kvs';
import { extractClaims, confidence } from './claims.js';
import { classifyIssueDetailed, readiness } from './scoring.js';
import { saferWording } from './slip.js';
import { getPage } from './confluence.js';
import { searchIssues } from './jira.js';

// Below this confidence a candidate ticket is not linked to the claim.
export const MIN_CONFIDENCE = 0.34;

const snapshotKey = (pageId) => `snapshot-${pageId}`;
const indexKey = (issueKey) => `issue-${issueKey}`;

/**
 * Match one claim sentence to its best Jira ticket.
 * @returns {Promise<{match:object|null, candidates:object[]}>}
 */
export async function matchClaim(claimText) {
  const issues = await searchIssues(claimText);
  const candidates = issues
    .map((issue) => {
      const detail = classifyIssueDetailed(issue);
      return {
        key: issue.key,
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
 */
export async function analysePage(pageId) {
  const page = await getPage(pageId);
  const extracted = extractClaims(page.title, page.body);

  // Match claims in parallel; each claim makes at most a few small requests.
  const claims = await Promise.all(
    extracted.map(async (claim) => {
      const { match, candidates } = await matchClaim(claim.text);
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
 */
export async function signOff(pageId, accountId) {
  const analysis = await analysePage(pageId);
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

  return { snapshot, readiness: analysis.readiness };
}
