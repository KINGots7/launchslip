/**
 * reset.js - demo-reset web trigger (manifest: webtrigger "reset" -> reset-fn).
 *
 * Runs AS THE APP. Protected by a shared secret: the caller must send the
 * header "x-reset-secret" matching the encrypted Forge environment variable
 * LAUNCHSLIP_RESET_SECRET (set with `forge variables set --encrypt`).
 *
 *   ?issueKey=LAUNCH-2&pageId=123456
 *     (a) deletes the app's OWN comments on the Jira issue that mention
 *         "Launchslip" (never comments by anyone else), and
 *     (b) clears the per-page overrides in KVS: "dismissed-<pageId>" and
 *         "links-<pageId>". Snapshots ("snapshot-<pageId>"), the issue index
 *         ("issue-<KEY>") and sign-off data are deliberately left alone.
 *     Either parameter may be omitted; at least one is required.
 *
 *   ?status=1&pageId=123456[&issueKey=LAUNCH-2]
 *     READ-ONLY: returns the current dismissed/links overrides (and, with
 *     issueKey, how many deletable app comments remain) so a reset can be
 *     verified. Nothing is changed.
 *
 * The secret is never logged or returned.
 */
import * as ApiPkg from '@forge/api';
import { kvs } from '@forge/kvs';
import {
  checkResetSecret,
  firstValue,
  isValidIssueKey,
  isValidPageId,
  selectAppComments,
  overrideCount
} from './lib/demoReset.js';

// ESM/CJS interop guard (same pattern as lib/jira.js): @forge/api is CommonJS,
// so pick whichever wrapper actually exposes asApp().
const route = ApiPkg.route ?? ApiPkg.default?.route;
const api = [ApiPkg.default?.default, ApiPkg.default, ApiPkg].find((m) => m && typeof m.asApp === 'function') ?? ApiPkg;

// Same key layout as lib/engine.js. Only these two keys are ever deleted here.
const dismissedKey = (pageId) => `dismissed-${pageId}`;
const linksKey = (pageId) => `links-${pageId}`;

/** Build a dynamic web trigger JSON response. */
function json(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': ['application/json'] },
    body: JSON.stringify(body)
  };
}

/** The app's own Jira accountId (GET /myself as the app). */
async function appAccountId() {
  const res = await api.asApp().requestJira(route`/rest/api/3/myself`, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`GET /myself as app failed: ${res.status}`);
  const me = await res.json();
  if (!me?.accountId) throw new Error('GET /myself as app returned no accountId');
  return me.accountId;
}

/** All comments on an issue (offset pagination), fetched as the app. */
async function listComments(issueKey) {
  const all = [];
  let startAt = 0;
  for (;;) {
    const res = await api
      .asApp()
      .requestJira(route`/rest/api/3/issue/${issueKey}/comment?startAt=${startAt}&maxResults=100`, {
        headers: { Accept: 'application/json' }
      });
    if (!res.ok) throw new Error(`GET comments on ${issueKey} failed: ${res.status}`);
    const data = await res.json();
    const page = Array.isArray(data?.comments) ? data.comments : [];
    all.push(...page);
    startAt += page.length;
    if (page.length === 0 || startAt >= (data?.total ?? 0)) break;
  }
  return all;
}

/** Delete the app's own Launchslip comments on the issue. */
async function deleteAppComments(issueKey) {
  const me = await appAccountId();
  const comments = await listComments(issueKey);
  // Select first, delete afterwards, so pagination offsets never shift under us.
  const ids = selectAppComments(comments, me);
  let deleted = 0;
  const failed = [];
  for (const id of ids) {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/comment/${id}`, { method: 'DELETE' });
    if (res.ok) deleted += 1;
    else failed.push({ id, status: res.status });
  }
  return { scanned: comments.length, matched: ids.length, deleted, failed };
}

/** Read the per-page overrides (read-only). */
async function readOverrides(pageId) {
  const [dismissed, links] = await Promise.all([kvs.get(dismissedKey(pageId)), kvs.get(linksKey(pageId))]);
  return { dismissed: dismissed ?? [], links: links ?? {} };
}

/** Clear the per-page overrides and report how many entries were removed. */
async function clearOverrides(pageId) {
  const before = await readOverrides(pageId);
  await Promise.all([kvs.delete(dismissedKey(pageId)), kvs.delete(linksKey(pageId))]);
  return { dismissedCleared: overrideCount(before.dismissed), linksCleared: overrideCount(before.links) };
}

/**
 * Web trigger handler. `request.headers` and `request.queryParameters` map
 * names to arrays of strings (header names are lower-case).
 */
export async function resetDemo(request) {
  // 1. Authenticate before looking at anything else. Fails closed when the
  //    environment variable is unset or empty.
  const provided = firstValue(request?.headers, 'x-reset-secret');
  if (!checkResetSecret(provided, process.env.LAUNCHSLIP_RESET_SECRET)) {
    return json(401, { error: 'Unauthorized' });
  }

  // 2. Validate inputs. Absent parameters are allowed; malformed ones are not.
  const query = request?.queryParameters;
  const issueKey = firstValue(query, 'issueKey');
  const pageId = firstValue(query, 'pageId');
  const statusOnly = firstValue(query, 'status') === '1';
  if (issueKey !== undefined && !isValidIssueKey(issueKey)) return json(400, { error: 'Invalid issueKey' });
  if (pageId !== undefined && !isValidPageId(pageId)) return json(400, { error: 'Invalid pageId' });
  if (!issueKey && !pageId) return json(400, { error: 'Provide issueKey and/or pageId' });

  try {
    // 3a. Read-only status for verification.
    if (statusOnly) {
      const result = { mode: 'status' };
      if (pageId) result.page = { pageId, ...(await readOverrides(pageId)) };
      if (issueKey) {
        const remaining = selectAppComments(await listComments(issueKey), await appAccountId());
        result.issue = { issueKey, appCommentsRemaining: remaining.length };
      }
      return json(200, result);
    }

    // 3b. Reset.
    const result = { mode: 'reset' };
    if (issueKey) result.issue = { issueKey, ...(await deleteAppComments(issueKey)) };
    if (pageId) result.page = { pageId, ...(await clearOverrides(pageId)) };
    return json(200, result);
  } catch (err) {
    // Log the message only (never the request: its headers carry the secret).
    console.error('resetDemo failed:', err?.message);
    return json(500, { error: 'Reset failed', detail: String(err?.message || err).slice(0, 300) });
  }
}
