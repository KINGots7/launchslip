/**
 * jira.js - thin wrappers around the Jira Cloud REST API using @forge/api.
 *
 * `api.asApp()` makes requests as the app itself (needed in triggers, where
 * there is no user). `route` is a tagged template that safely URL-encodes the
 * values interpolated into the path, preventing path-injection bugs.
 */
import * as ApiPkg from '@forge/api';

// ESM/CJS interop guard: @forge/api is CommonJS; depending on bundler interop
// the default export may arrive wrapped. Prefer the object that actually has
// asUser/asApp, falling back to the namespace itself (which also exports them).
const route = ApiPkg.route ?? ApiPkg.default?.route;
const api = [ApiPkg.default?.default, ApiPkg.default, ApiPkg].find((m) => m && typeof m.asUser === 'function') ?? ApiPkg;
import { keywordsFor, issueKeysIn } from './claims.js';

// Only fetch the fields we need, to keep responses small and fast.
const FIELDS = ['summary', 'status', 'resolution', 'duedate', 'fixVersions'];

/** Throw a helpful error (status + body) when Jira returns a non-2xx response. */
async function ensureOk(res, what) {
  if (res.ok) return res;
  const body = await res.text().catch(() => '');
  throw new Error(`${what} failed: ${res.status} ${body.slice(0, 300)}`);
}

/**
 * Flatten the bits of a Jira issue Launchslip cares about.
 * @returns {{key:string, summary:string, statusName:string, statusCategoryKey:string,
 *            resolutionName:string, dueDate:string|null, fixVersionReleaseDates:string[]}}
 */
export function simplifyIssue(issue) {
  const f = issue.fields || {};
  return {
    key: issue.key,
    summary: f.summary || '',
    statusName: f.status?.name || '',
    statusCategoryKey: f.status?.statusCategory?.key || '',
    resolutionName: f.resolution?.name || '',
    dueDate: f.duedate || null,
    fixVersionReleaseDates: (f.fixVersions || []).map((v) => v.releaseDate).filter(Boolean)
  };
}

/** Fetch a single issue by key; returns null when it does not exist / is not visible. */
export async function getIssue(key) {
  const res = await api
    .asApp()
    .requestJira(route`/rest/api/3/issue/${key}?fields=${FIELDS.join(',')}`, {
      headers: { Accept: 'application/json' }
    });
  if (res.status === 404) return null;
  await ensureOk(res, `GET issue ${key}`);
  return simplifyIssue(await res.json());
}

/** Escape a value for use inside a double-quoted JQL string. */
export function escapeJql(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** Run a JQL search with the enhanced search endpoint (POST /rest/api/3/search/jql). */
async function searchJql(jql, maxResults = 5) {
  const res = await api.asApp().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jql, maxResults, fields: FIELDS })
  });
  await ensureOk(res, 'JQL search');
  const data = await res.json();
  return (data.issues || []).map(simplifyIssue);
}

/**
 * Find candidate tickets for a claim sentence.
 * 1. Any explicit issue keys (e.g. "LAUNCH-7") are fetched directly.
 * 2. A text search with the top keywords; if that finds nothing we retry with fewer
 *    keywords, because Jira's `text ~` requires every term to match.
 *
 * @param {string} claimText
 * @returns {Promise<object[]>} de-duplicated simplified issues
 */
export async function searchIssues(claimText) {
  const results = [];
  const seen = new Set();
  const add = (issue) => {
    if (issue && !seen.has(issue.key)) {
      seen.add(issue.key);
      results.push(issue);
    }
  };

  for (const key of issueKeysIn(claimText)) add(await getIssue(key).catch(() => null));

  const words = keywordsFor(claimText).slice(0, 4);
  // Try 4 keywords, then 2, then 1 until we get hits.
  for (const n of [4, 2, 1]) {
    if (words.length === 0 || results.length >= 5) break;
    const terms = words.slice(0, Math.min(n, words.length)).join(' ');
    const jql = `text ~ "${escapeJql(terms)}" ORDER BY updated DESC`;
    const issues = await searchJql(jql, 5);
    issues.forEach(add);
    if (issues.length > 0 || n >= words.length) break;
  }
  return results;
}

/**
 * Fetch recently updated issues as a local-scoring fallback for claim matching.
 *
 * Jira's `text ~` search needs every term to match (and does not stem the way we
 * do), so claims like "Custom domains are now supported" can miss an issue
 * titled "Custom domain support". Pulling the 100 most recently updated issues
 * once per analysis and scoring them locally with confidence() catches those.
 *
 * @returns {Promise<object[]>} simplified issues (same shape as searchIssues)
 */
export async function getRecentIssues() {
  return searchJql('updated >= -180d ORDER BY updated DESC', 100);
}

/** Add a plain-text comment to a Jira issue (wrapped in Atlassian Document Format). */
export async function addJiraComment(key, text) {
  const body = {
    body: {
      type: 'doc',
      version: 1,
      content: [{ type: 'paragraph', content: [{ type: 'text', text }] }]
    }
  };
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${key}/comment`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  await ensureOk(res, `Add comment to ${key}`);
  return res.json();
}

/* ------------------------------------------------------------------ */
/* Issue entity property: launchslip-signoff                           */
/* ------------------------------------------------------------------ */

// Forge KVS is scoped per installation. Sign-off runs in the Confluence
// installation but the issue trigger runs in the Jira installation, so the
// trigger cannot see the Confluence-side KVS. We therefore mirror the per-issue
// sign-off data onto the Jira issue itself as an entity property, which both
// installations can read/write through the Jira REST API.
export const SIGNOFF_PROPERTY = 'launchslip-signoff';

/**
 * Read the launchslip-signoff property of an issue.
 * @returns {Promise<{pages:object}|null>} the property value, or null if it does not exist (404).
 */
export async function getSignoffProperty(key) {
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${key}/properties/${SIGNOFF_PROPERTY}`, {
    headers: { Accept: 'application/json' }
  });
  if (res.status === 404) return null;
  await ensureOk(res, `Read ${SIGNOFF_PROPERTY} on ${key}`);
  const json = await res.json();
  return json?.value || null;
}

/** Create or overwrite the launchslip-signoff property of an issue. */
export async function setSignoffProperty(key, value) {
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${key}/properties/${SIGNOFF_PROPERTY}`, {
    method: 'PUT',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(value)
  });
  await ensureOk(res, `Write ${SIGNOFF_PROPERTY} on ${key}`);
}
