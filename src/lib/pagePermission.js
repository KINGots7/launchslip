/**
 * pagePermission.js - pure helpers for Confluence content permission checks.
 *
 * Confluence exposes POST /wiki/rest/api/content/{id}/permission/check, which
 * answers "may user X perform operation Y on this page?" with a body like
 *   { "hasPermission": true, "errors": [] }
 *
 * The app reads pages as itself (asApp), so before showing or CHANGING anything
 * on behalf of a person we ask Confluence whether THAT person may 'read' or
 * 'update' the page. Every helper here FAILS CLOSED: if anything is missing,
 * unexpected or throws, the answer is "no permission".
 *
 * No imports: the HTTP call is injected (`request`), so this module can be
 * unit tested with plain Node and a fake fetch-like function.
 */

/** Operations we ask Confluence about. 'update' = edit the page. */
export const PAGE_OPERATIONS = Object.freeze(['read', 'update']);

/** Error shown when a non-editor tries to sign off or change claims. */
export const EDITOR_REQUIRED_MESSAGE = 'Only page editors can sign off / change claims on this page.';

/**
 * Interpret a permission/check response body.
 * Only an object with hasPermission === true (the boolean, not "true") counts.
 * @param {unknown} data - parsed JSON body
 * @returns {boolean}
 */
export function hasPermissionFromResponse(data) {
  return Boolean(data) && typeof data === 'object' && !Array.isArray(data) && data.hasPermission === true;
}

/**
 * Ask Confluence whether `accountId` may perform `operation` on `pageId`.
 *
 * @param {(pageId:string, init:object) => Promise<{ok:boolean, json:() => Promise<unknown>}>} request
 *        performs the POST (in production: api.asApp().requestConfluence(route`...`)).
 * @param {string} pageId - numeric Confluence content id
 * @param {string} accountId - the Atlassian account to check
 * @param {'read'|'update'} operation
 * @returns {Promise<boolean>} true only on a 2xx response that says hasPermission: true
 */
export async function checkPagePermission(request, pageId, accountId, operation) {
  // Fail closed on missing / malformed inputs before making any request.
  if (typeof request !== 'function') return false;
  if (typeof accountId !== 'string' || !accountId.trim()) return false;
  if (!/^\d+$/.test(String(pageId ?? ''))) return false;
  if (!PAGE_OPERATIONS.includes(operation)) return false;

  try {
    const res = await request(String(pageId), {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject: { type: 'user', identifier: accountId }, operation })
    });
    if (!res || !res.ok) return false;
    return hasPermissionFromResponse(await res.json());
  } catch (err) {
    // Network error, invalid JSON, runtime not available... -> no permission.
    console.error(`Launchslip: ${operation} permission check failed for page ${pageId}:`, err);
    return false;
  }
}

/**
 * Build a guard that throws unless the user may edit the page.
 * `canEdit` is injected so the guard can be tested without Forge.
 *
 * @param {(pageId:string, accountId:string) => Promise<boolean>} canEdit
 * @returns {(pageId:string, accountId:string|null|undefined) => Promise<void>}
 */
export function createEditorGuard(canEdit) {
  return async function requireEditor(pageId, accountId) {
    let allowed = false;
    try {
      allowed = Boolean(accountId) && (await canEdit(String(pageId), accountId)) === true;
    } catch {
      allowed = false; // fail closed
    }
    if (!allowed) throw new Error(EDITOR_REQUIRED_MESSAGE);
  };
}
