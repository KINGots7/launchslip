/**
 * permissions.js - PURE helpers for the Jira "checked fallback" authorisation.
 *
 * Background: when Launchslip cannot call Jira as the user (api.asUser()), it
 * fetches issues as the app (api.asApp(), which can usually see MORE than the
 * user) and then keeps only the issues in projects the user may browse.
 *
 * How we find out whether the user may browse a project:
 *   GET /rest/api/3/user/viewissue/search?projectKey=<KEY>&accountId=<id>&maxResults=1
 * called as the app. Jira returns a JSON array of the users (matching the
 * filter) who have the Browse Projects permission in that project. If the
 * array contains an entry whose accountId is the viewer's, the viewer may
 * browse the project. (We do NOT use POST /rest/api/3/permissions/check: it
 * requires "Administer Jira" to check another user, so an app gets 403.)
 *
 * IMPORTANT LIMITATION - this check is PROJECT-LEVEL. Issue-level security
 * schemes (which can hide individual issues inside a browsable project) are
 * NOT evaluated by this fallback. The asUser path does respect them, because
 * Jira applies the user's full permissions itself.
 *
 * These helpers have no Forge dependencies so they can be unit tested with
 * `npm test`. The network call lives in jira.js.
 */

/**
 * Jira project keys start with a letter, followed by letters, digits or
 * underscores, and never contain '-'. An issue key is "<PROJECTKEY>-<number>".
 */
const ISSUE_KEY_PATTERN = /^([A-Za-z][A-Za-z0-9_]*)-\d+$/;

/**
 * Extract the project key from an issue key, e.g. "LAUNCH-7" -> "LAUNCH".
 * Returns null for anything that is not a well-formed issue key, so callers
 * can drop (fail closed on) issues whose project cannot be determined.
 *
 * @param {string} issueKey
 * @returns {string|null} upper-cased project key, or null
 */
export function projectKeyOf(issueKey) {
  if (typeof issueKey !== 'string') return null;
  const match = ISSUE_KEY_PATTERN.exec(issueKey.trim());
  // Jira project keys are case-insensitive; normalise so "launch-1" and
  // "LAUNCH-2" share one permission check and one cache entry.
  return match ? match[1].toUpperCase() : null;
}

/**
 * The distinct project keys of a list of issues, in first-seen order.
 * Issues with a missing or malformed key are skipped (they will be filtered
 * out later anyway, because their project can never be "permitted").
 *
 * @param {Array<{key?:string}>} issues
 * @returns {string[]}
 */
export function distinctProjectKeys(issues) {
  if (!Array.isArray(issues)) return [];
  const keys = new Set();
  for (const issue of issues) {
    const projectKey = projectKeyOf(issue?.key);
    if (projectKey) keys.add(projectKey);
  }
  return [...keys];
}

/**
 * Decide, from the parsed JSON body of GET /rest/api/3/user/viewissue/search,
 * whether `accountId` may browse the project.
 *
 * Fails CLOSED: a non-array body, a missing accountId, or no exact match all
 * return false.
 *
 * @param {unknown} users - expected: Array<{accountId:string, ...}>
 * @param {string} accountId - the viewer's Atlassian account id
 * @returns {boolean}
 */
export function isPermittedFromViewIssueSearch(users, accountId) {
  if (!Array.isArray(users) || typeof accountId !== 'string' || accountId === '') return false;
  return users.some((user) => user && typeof user === 'object' && user.accountId === accountId);
}

/**
 * Keep only the issues whose project is in `permittedProjects`.
 * Original order is preserved. Issues with a missing/malformed key are dropped.
 *
 * @param {Array<{key?:string}>} issues - simplified issues (must carry `key`)
 * @param {Set<string>} permittedProjects - upper-cased project keys the viewer may browse
 * @returns {Array<object>} the permitted subset
 */
export function filterByPermittedProjects(issues, permittedProjects) {
  if (!Array.isArray(issues) || !(permittedProjects instanceof Set)) return [];
  return issues.filter((issue) => {
    const projectKey = projectKeyOf(issue?.key);
    return projectKey !== null && permittedProjects.has(projectKey);
  });
}
