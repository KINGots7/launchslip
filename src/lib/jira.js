/**
 * jira.js - thin wrappers around the Jira Cloud REST API using @forge/api.
 *
 * SECURITY MODEL (read this before adding a new Jira call)
 * -------------------------------------------------------
 * Anything that shows Jira data to a person (Rovo actions, the Confluence
 * byline) MUST only reveal issues that person may browse. Those "user-context
 * lookups" take a `viewer` argument ({ accountId }) and use this strategy:
 *
 *   1. asUser first: api.asUser().requestJira(...) runs with the user's own
 *      Jira permissions, so Jira itself filters the results.
 *   2. Checked fallback: if asUser is unavailable (it throws - e.g. no user
 *      context, cross-product impersonation unavailable, consent needed - or
 *      Jira answers 401/403), we fetch with api.asApp() and then keep ONLY the
 *      issues in projects the viewer may browse. For each distinct project we
 *      call GET /rest/api/3/user/viewissue/search?projectKey=..&accountId=..
 *      as the app (needs only the "Browse users and groups" permission; the
 *      POST /rest/api/3/permissions/check endpoint needs "Administer Jira" to
 *      check other users, so apps get 403 from it).
 *      LIMITATION: this check is PROJECT-LEVEL. Issue-level security schemes
 *      are NOT evaluated in the fallback; the asUser path does respect them.
 *   3. Fail closed: no accountId, or a failed/malformed project check => the
 *      issues of that project are dropped.
 *
 * api.asApp() WITHOUT a permission filter is reserved for:
 *   - the avi:jira:updated:issue trigger (getIssue, addJiraComment) - no user exists there,
 *   - the launchslip-signoff issue property reads/writes (app bookkeeping data),
 *   - the per-project browse check itself (user/viewissue/search).
 *
 * `route` is a tagged template that safely URL-encodes the values interpolated
 * into the path, preventing path-injection bugs.
 */
import * as ApiPkg from '@forge/api';

// ESM/CJS interop guard: @forge/api is CommonJS; depending on bundler interop
// the default export may arrive wrapped. Prefer the object that actually has
// asUser/asApp, falling back to the namespace itself (which also exports them).
const route = ApiPkg.route ?? ApiPkg.default?.route;
const api = [ApiPkg.default?.default, ApiPkg.default, ApiPkg].find((m) => m && typeof m.asUser === 'function') ?? ApiPkg;
import { keywordsFor, issueKeysIn, synonymTermsFor } from './claims.js';
import { distinctProjectKeys, isPermittedFromViewIssueSearch, filterByPermittedProjects } from './permissions.js';

// Re-exported so callers can import everything Jira-related from one place.
export { isPermittedFromViewIssueSearch, filterByPermittedProjects, projectKeyOf } from './permissions.js';

// Only fetch the fields we need, to keep responses small and fast.
// `project` gives the numeric project id, used to build the Jira project ARI
// for Teamwork Graph team lookups (lib/teamworkGraph.js).
const FIELDS = ['summary', 'status', 'resolution', 'duedate', 'fixVersions', 'project'];

/** Throw a helpful error (status + body) when Jira returns a non-2xx response. */
async function ensureOk(res, what) {
  if (res.ok) return res;
  const body = await res.text().catch(() => '');
  throw new Error(`${what} failed: ${res.status} ${body.slice(0, 300)}`);
}

/**
 * Flatten the bits of a Jira issue Launchslip cares about.
 * `key` (e.g. "LAUNCH-7") is needed for the project-level permission check.
 * `id` and `projectId` (numeric strings) are used to build Teamwork Graph ARIs.
 * @returns {{id:string, key:string, projectId:string|null, summary:string, statusName:string,
 *            statusCategoryKey:string, resolutionName:string, dueDate:string|null,
 *            fixVersionReleaseDates:string[]}}
 */
export function simplifyIssue(issue) {
  const f = issue.fields || {};
  return {
    id: issue.id != null ? String(issue.id) : null,
    key: issue.key,
    projectId: f.project?.id != null ? String(f.project.id) : null,
    summary: f.summary || '',
    statusName: f.status?.name || '',
    statusCategoryKey: f.status?.statusCategory?.key || '',
    resolutionName: f.resolution?.name || '',
    dueDate: f.duedate || null,
    fixVersionReleaseDates: (f.fixVersions || []).map((v) => v.releaseDate).filter(Boolean)
  };
}

/* ------------------------------------------------------------------ */
/* Viewer-aware request plumbing                                       */
/* ------------------------------------------------------------------ */

/**
 * Per-viewer state, kept outside the viewer object itself. A WeakMap entry
 * disappears automatically when the viewer object is garbage collected (i.e.
 * when the request that created it is finished).
 *   - forceChecked: asUser already failed once for this viewer, so skip
 *     straight to the checked fallback (saves a wasted round trip per claim).
 *   - logged: which "op:path" combinations were already logged, so each call
 *     path logs once per request instead of once per claim.
 *   - projectAccess: Map<projectKey, Promise<boolean>> caching the result of
 *     the per-project browse check, so each distinct project is checked at
 *     most once per request/analysis (the viewer object lives exactly that
 *     long). Promises are cached (not booleans) so two concurrent lookups for
 *     the same project share a single HTTP call.
 */
const viewerState = new WeakMap();
function stateFor(viewer) {
  let state = viewerState.get(viewer);
  if (!state) {
    state = { forceChecked: false, reason: null, logged: new Set(), projectAccess: new Map() };
    viewerState.set(viewer, state);
  }
  return state;
}

/**
 * Log which authorisation path was used. Only ids/codes are logged: never
 * tokens, ticket keys, summaries or other content.
 */
function logAuth(viewer, op, path, reason) {
  const state = stateFor(viewer);
  const tag = `${op}:${path}:${reason || ''}`;
  if (state.logged.has(tag)) return;
  state.logged.add(tag);
  const parts = ['LAUNCHSLIP_JIRA_AUTH', `path=${path}`, `op=${op}`];
  if (reason) parts.push(`reason=${reason}`);
  console.log(...parts);
}

/**
 * Perform a GET/POST for a user-context lookup, following the asUser-first
 * strategy described at the top of this file.
 *
 * @param {{accountId?:string}} viewer
 * @param {string} op - short label for logs ("search", "recent", "issue")
 * @param {() => object} makeRoute - returns a fresh `route` object
 * @param {object} init - fetch options
 * @returns {Promise<{res:Response, checked:boolean}|null>} null = denied (fail closed)
 */
async function viewerRequest(viewer, op, makeRoute, init) {
  // A missing viewer object is a programming error in a user-facing path: deny.
  if (!viewer || typeof viewer !== 'object') {
    console.log('LAUNCHSLIP_JIRA_AUTH', 'path=denied', `op=${op}`, 'reason=no-viewer');
    return null;
  }
  const state = stateFor(viewer);

  // Step 1: try as the user. Jira applies the user's own permissions.
  if (!state.forceChecked) {
    try {
      const res = await api.asUser().requestJira(makeRoute(), init);
      if (res.status !== 401 && res.status !== 403) {
        logAuth(viewer, op, 'asUser');
        return { res, checked: false };
      }
      state.reason = `asUser-${res.status}`;
    } catch (err) {
      // Only the error *name* is logged (e.g. NeedsAuthenticationError).
      state.reason = `asUser-threw-${err?.name || 'Error'}`;
    }
    state.forceChecked = true;
  }

  // Step 2: checked fallback. Without an accountId we cannot check: fail closed.
  if (!viewer.accountId) {
    logAuth(viewer, op, 'denied', 'no-account');
    return null;
  }
  const res = await api.asApp().requestJira(makeRoute(), init);
  logAuth(viewer, op, 'checked', state.reason);
  return { res, checked: true };
}

/**
 * Ask Jira (as the app) whether `viewer` may browse project `projectKey`.
 *
 * GET /rest/api/3/user/viewissue/search returns the users matching the filter
 * who can browse issues in the project. Filtering by the viewer's own
 * accountId with maxResults=1 means the answer is either [viewer] or [].
 *
 * Fails CLOSED: a non-2xx status, a thrown error or a malformed body all
 * resolve to false. Never rejects.
 *
 * @returns {Promise<boolean>}
 */
async function checkProjectAccess(viewer, projectKey, op) {
  try {
    const res = await api
      .asApp()
      .requestJira(
        route`/rest/api/3/user/viewissue/search?projectKey=${projectKey}&accountId=${viewer.accountId}&maxResults=1`,
        { headers: { Accept: 'application/json' } }
      );
    if (!res.ok) {
      logAuth(viewer, op, 'denied', `project-check-${res.status}`);
      return false;
    }
    const permitted = isPermittedFromViewIssueSearch(await res.json(), viewer.accountId);
    // A clean "no" is not an error, so it is not logged as one; the caller
    // logs path=checked for the request as a whole.
    return permitted;
  } catch (err) {
    // Covers network errors and invalid JSON. Only the error *name* is logged.
    logAuth(viewer, op, 'denied', `project-check-threw-${err?.name || 'Error'}`);
    return false;
  }
}

/**
 * Keep only the issues in projects `viewer` may browse (checked fallback).
 * Each distinct project is checked once per viewer object (i.e. per
 * request/analysis) thanks to the projectAccess cache.
 *
 * PROJECT-LEVEL ONLY: issue security levels are not evaluated here.
 * Fails CLOSED: issues from projects whose check failed are dropped.
 */
async function permittedFor(viewer, issues, op) {
  if (issues.length === 0) return [];
  if (!viewer?.accountId) {
    logAuth(viewer, op, 'denied', 'no-account');
    return [];
  }
  const cache = stateFor(viewer).projectAccess;
  const projectKeys = distinctProjectKeys(issues);

  // Start (or reuse) one check per project, then wait for all of them.
  const results = await Promise.all(
    projectKeys.map((projectKey) => {
      if (!cache.has(projectKey)) cache.set(projectKey, checkProjectAccess(viewer, projectKey, op));
      return cache.get(projectKey).then((permitted) => [projectKey, permitted]);
    })
  );

  const permittedProjects = new Set(results.filter(([, permitted]) => permitted).map(([projectKey]) => projectKey));
  return filterByPermittedProjects(issues, permittedProjects);
}

/* ------------------------------------------------------------------ */
/* User-context lookups (always take a viewer)                         */
/* ------------------------------------------------------------------ */

/**
 * Fetch a single issue by key on behalf of `viewer`.
 * Returns null when it does not exist, is not visible to the viewer, or the
 * viewer cannot be authorised (fail closed).
 */
export async function getIssueForViewer(key, viewer) {
  const result = await viewerRequest(
    viewer,
    'issue',
    () => route`/rest/api/3/issue/${key}?fields=${FIELDS.join(',')}`,
    { headers: { Accept: 'application/json' } }
  );
  if (!result) return null;
  // As the user, 404 also means "you cannot see it" - same answer either way.
  if (result.res.status === 404) return null;
  await ensureOk(result.res, `GET issue ${key}`);
  const issue = simplifyIssue(await result.res.json());
  if (!result.checked) return issue;
  const [permitted] = await permittedFor(viewer, [issue], 'issue');
  return permitted || null;
}

/** Escape a value for use inside a double-quoted JQL string. */
export function escapeJql(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Run a JQL search (POST /rest/api/3/search/jql) on behalf of `viewer`.
 * @returns {Promise<object[]>} simplified issues the viewer may browse
 */
async function searchJqlForViewer(jql, maxResults, viewer, op) {
  const result = await viewerRequest(viewer, op, () => route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    // `key` is always returned by the search endpoint; we need it for the project check.
    body: JSON.stringify({ jql, maxResults, fields: FIELDS })
  });
  if (!result) return [];
  await ensureOk(result.res, 'JQL search');
  const data = await result.res.json();
  const issues = (data.issues || []).map(simplifyIssue);
  return result.checked ? permittedFor(viewer, issues, op) : issues;
}

/**
 * Find candidate tickets for a claim sentence, limited to what `viewer` may see.
 * 1. Any explicit issue keys (e.g. "LAUNCH-7") are fetched directly.
 * 2. A text search with the top keywords; if that finds nothing we retry with fewer
 *    keywords, because Jira's `text ~` requires every term to match.
 *
 * @param {string} claimText
 * @param {{accountId?:string}} viewer
 * @returns {Promise<object[]>} de-duplicated simplified issues
 */
export async function searchIssues(claimText, viewer) {
  const results = [];
  const seen = new Set();
  const add = (issue) => {
    if (issue && !seen.has(issue.key)) {
      seen.add(issue.key);
      results.push(issue);
    }
  };

  for (const key of issueKeysIn(claimText)) add(await getIssueForViewer(key, viewer).catch(() => null));

  const words = keywordsFor(claimText).slice(0, 4);
  // Try 4 keywords, then 2, then 1 until we get hits.
  for (const n of [4, 2, 1]) {
    if (words.length === 0 || results.length >= 5) break;
    const terms = words.slice(0, Math.min(n, words.length)).join(' ');
    const jql = `text ~ "${escapeJql(terms)}" ORDER BY updated DESC`;
    const issues = await searchJqlForViewer(jql, 5, viewer, 'search');
    issues.forEach(add);
    if (issues.length > 0 || n >= words.length) break;
  }

  // Synonym pass: "Sign in with your company account" also searches for "sso",
  // so it can find "Single sign-on (SSO) with Okta". Results are still scored
  // locally with confidence(), so extra candidates never force a bad match.
  for (const term of synonymTermsFor(claimText)) {
    if (results.length >= 8) break;
    (await searchJqlForViewer(`text ~ "${escapeJql(term)}" ORDER BY updated DESC`, 3, viewer, 'search')).forEach(add);
  }
  return results;
}

/**
 * Fetch recently updated issues (visible to `viewer`) as a local-scoring
 * fallback for claim matching.
 *
 * Jira's `text ~` search needs every term to match (and does not stem the way we
 * do), so claims like "Custom domains are now supported" can miss an issue
 * titled "Custom domain support". Pulling the 100 most recently updated issues
 * once per analysis and scoring them locally with confidence() catches those.
 *
 * @param {{accountId?:string}} viewer
 * @returns {Promise<object[]>} simplified issues (same shape as searchIssues)
 */
export async function getRecentIssues(viewer) {
  return searchJqlForViewer('updated >= -180d ORDER BY updated DESC', 100, viewer, 'recent');
}

/* ------------------------------------------------------------------ */
/* App-only calls (trigger path) - NEVER use these to show data to a user */
/* ------------------------------------------------------------------ */

/**
 * TRIGGER ONLY: fetch a single issue by key as the app. Used by the
 * avi:jira:updated:issue trigger, where there is no user. Do not call this
 * from a Rovo action or resolver - use getIssueForViewer() instead.
 * Returns null when the issue does not exist.
 */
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

/** TRIGGER ONLY (asApp): add a plain-text comment to a Jira issue (wrapped in Atlassian Document Format). */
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

// The per-issue sign-off data is mirrored onto the Jira issue itself as an
// entity property, so the issue trigger can find the pages quoting an issue
// straight from the issue. (With the shared Confluence + Jira installation,
// KVS is shared too; the property also keeps older separate installations
// working.) These are app bookkeeping reads/writes, so they use asApp(); the
// property only ever holds data derived from issues the signing user could see.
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
