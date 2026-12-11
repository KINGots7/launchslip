/**
 * confluence.js - thin wrappers around the Confluence Cloud REST API (v2) using @forge/api.
 */
import * as ApiPkg from '@forge/api';

// ESM/CJS interop guard: @forge/api is CommonJS; depending on bundler interop
// the default export may arrive wrapped. Prefer the object that actually has
// asUser/asApp, falling back to the namespace itself (which also exports them).
const route = ApiPkg.route ?? ApiPkg.default?.route;
const api = [ApiPkg.default?.default, ApiPkg.default, ApiPkg].find((m) => m && typeof m.asUser === 'function') ?? ApiPkg;

/** Throw a helpful error (status + body) when Confluence returns a non-2xx response. */
async function ensureOk(res, what) {
  if (res.ok) return res;
  const body = await res.text().catch(() => '');
  throw new Error(`${what} failed: ${res.status} ${body.slice(0, 300)}`);
}

/**
 * Accept a raw page id ("123456") or a Confluence URL containing /pages/<id>/
 * (or /blog/.../<id>/) and return just the numeric id as a string.
 */
export function normalisePageId(input) {
  const s = String(input ?? '').trim();
  const fromUrl = s.match(/\/(?:pages|blog(?:posts)?(?:\/\d{4}\/\d{2}\/\d{2})?)\/(\d+)/);
  if (fromUrl) return fromUrl[1];
  const pageIdParam = s.match(/pageId=(\d+)/);
  if (pageIdParam) return pageIdParam[1];
  const digits = s.match(/^\d+$/);
  if (digits) return s;
  throw new Error(`"${s}" is not a Confluence page id or page URL`);
}

/**
 * Load a page (or, if not found, a blog post) with its storage-format body.
 * @returns {Promise<{id:string, title:string, body:string, type:"page"|"blogpost", url:string|null}>}
 */
export async function getPage(pageId) {
  const opts = { headers: { Accept: 'application/json' } };
  let type = 'page';
  let res = await api.asApp().requestConfluence(route`/wiki/api/v2/pages/${pageId}?body-format=storage`, opts);
  if (res.status === 404) {
    type = 'blogpost';
    res = await api.asApp().requestConfluence(route`/wiki/api/v2/blogposts/${pageId}?body-format=storage`, opts);
  }
  await ensureOk(res, `GET ${type} ${pageId}`);
  const data = await res.json();
  return {
    id: String(data.id),
    title: data.title || '',
    body: data.body?.storage?.value || '',
    type,
    url: data._links?.webui || null
  };
}

/**
 * Check that a specific user can view a page. Used on user-facing entry points
 * because the app reads content with asApp() (app permissions), so we must not
 * reveal pages the requesting user cannot see.
 */
export async function userCanReadPage(pageId, accountId) {
  if (!accountId) return false;
  const res = await api.asApp().requestConfluence(route`/wiki/rest/api/content/${pageId}/permission/check`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ subject: { type: 'user', identifier: accountId }, operation: 'read' })
  });
  if (!res.ok) return false;
  const data = await res.json();
  return data.hasPermission === true;
}

/**
 * Add a footer comment (storage-format HTML) to a page or blog post.
 * @param {string} pageId
 * @param {string} html - storage-format value; caller must escape user text.
 * @param {"page"|"blogpost"} [type]
 */
export async function addPageFooterComment(pageId, html, type = 'page') {
  const target = type === 'blogpost' ? { blogPostId: pageId } : { pageId };
  const res = await api.asApp().requestConfluence(route`/wiki/api/v2/footer-comments`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...target, body: { representation: 'storage', value: html } })
  });
  await ensureOk(res, `Add footer comment to ${type} ${pageId}`);
  return res.json();
}

/** Escape text so it can be embedded safely in storage-format HTML. */
export function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
