/**
 * Shared helpers for the demo scripts (Node 20+, uses global fetch).
 *
 * Reads SITE, ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN from the environment.
 * The token is only ever placed in the Authorization header; it is never logged.
 */
const { SITE, ATLASSIAN_EMAIL, ATLASSIAN_API_TOKEN } = process.env;

if (!SITE || !ATLASSIAN_EMAIL || !ATLASSIAN_API_TOKEN) {
  console.error('Set SITE (e.g. https://your-site.atlassian.net), ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN.');
  process.exit(1);
}

export const BASE = SITE.replace(/\/+$/, '');
const AUTH = 'Basic ' + Buffer.from(`${ATLASSIAN_EMAIL}:${ATLASSIAN_API_TOKEN}`).toString('base64');

/**
 * Call an Atlassian REST endpoint. Returns { ok, status, data }.
 * Error bodies are printed by callers to aid troubleshooting (they never include the token).
 */
export async function call(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      Authorization: AUTH,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { ok: res.ok, status: res.status, data };
}

/** Like call() but throws with the response body on failure. */
export async function must(method, path, body) {
  const r = await call(method, path, body);
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status}: ${typeof r.data === 'string' ? r.data : JSON.stringify(r.data)}`);
  return r.data;
}

/** List the transitions available to an issue (with target status + category). */
export async function transitionsFor(key) {
  const data = await must('GET', `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`);
  return data.transitions || [];
}

/** Perform a transition, optionally with extra fields (e.g. resolution). */
export async function doTransition(key, transitionId, fields) {
  return call('POST', `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, {
    transition: { id: transitionId },
    ...(fields ? { fields } : {})
  });
}

/** Current status + resolution of an issue. */
export async function issueState(key) {
  const d = await must('GET', `/rest/api/3/issue/${encodeURIComponent(key)}?fields=status,resolution,summary`);
  return { key: d.key, summary: d.fields.summary, status: d.fields.status?.name, resolution: d.fields.resolution?.name || null };
}
