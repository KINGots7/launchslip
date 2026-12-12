// Unit tests for src/lib/pagePermission.js and the editor-only guard (run with `npm test`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  hasPermissionFromResponse,
  checkPagePermission,
  createEditorGuard,
  EDITOR_REQUIRED_MESSAGE
} from '../src/lib/pagePermission.js';

/** Fake fetch-like request: records calls and returns a canned response. */
function fakeRequest(response) {
  const calls = [];
  const fn = async (pageId, init) => {
    calls.push({ pageId, init });
    if (response instanceof Error) throw response;
    return response;
  };
  fn.calls = calls;
  return fn;
}
const okJson = (body) => ({ ok: true, status: 200, json: async () => body });

/* hasPermissionFromResponse */

test('hasPermissionFromResponse: only hasPermission === true counts', () => {
  assert.equal(hasPermissionFromResponse({ hasPermission: true }), true);
  assert.equal(hasPermissionFromResponse({ hasPermission: true, errors: [] }), true);
  for (const bad of [null, undefined, {}, [], 'true', 42, { hasPermission: false }, { hasPermission: 'true' }, { hasPermission: 1 }, [{ hasPermission: true }]]) {
    assert.equal(hasPermissionFromResponse(bad), false, JSON.stringify(bad));
  }
});

/* checkPagePermission */

test('checkPagePermission sends the documented body for update', async () => {
  const req = fakeRequest(okJson({ hasPermission: true }));
  assert.equal(await checkPagePermission(req, '123', 'acc-1', 'update'), true);
  assert.equal(req.calls.length, 1);
  assert.equal(req.calls[0].pageId, '123');
  assert.equal(req.calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(req.calls[0].init.body), { subject: { type: 'user', identifier: 'acc-1' }, operation: 'update' });
});

test('checkPagePermission sends operation read for read checks', async () => {
  const req = fakeRequest(okJson({ hasPermission: true }));
  assert.equal(await checkPagePermission(req, 456, 'acc-1', 'read'), true);
  assert.equal(JSON.parse(req.calls[0].init.body).operation, 'read');
});

test('checkPagePermission fails closed on denied, non-2xx, malformed and thrown', async () => {
  assert.equal(await checkPagePermission(fakeRequest(okJson({ hasPermission: false })), '1', 'a', 'update'), false);
  assert.equal(await checkPagePermission(fakeRequest({ ok: false, status: 403, json: async () => ({ hasPermission: true }) }), '1', 'a', 'update'), false);
  assert.equal(await checkPagePermission(fakeRequest(okJson('nope')), '1', 'a', 'update'), false);
  assert.equal(await checkPagePermission(fakeRequest(okJson(null)), '1', 'a', 'update'), false);
  assert.equal(await checkPagePermission(fakeRequest(null), '1', 'a', 'update'), false);
  const badJson = { ok: true, json: async () => { throw new SyntaxError('bad json'); } };
  const origError = console.error;
  console.error = () => {}; // expected error logs
  try {
    assert.equal(await checkPagePermission(fakeRequest(badJson), '1', 'a', 'update'), false);
    assert.equal(await checkPagePermission(fakeRequest(new Error('network down')), '1', 'a', 'update'), false);
  } finally {
    console.error = origError;
  }
});

test('checkPagePermission refuses bad inputs without making a request', async () => {
  const req = fakeRequest(okJson({ hasPermission: true }));
  for (const accountId of [undefined, null, '', '   ', 42]) {
    assert.equal(await checkPagePermission(req, '1', accountId, 'update'), false, String(accountId));
  }
  for (const pageId of [undefined, null, '', 'abc', '1/../2', '12a']) {
    assert.equal(await checkPagePermission(req, pageId, 'acc-1', 'update'), false, String(pageId));
  }
  assert.equal(await checkPagePermission(req, '1', 'acc-1', 'delete'), false);
  assert.equal(await checkPagePermission(null, '1', 'acc-1', 'update'), false);
  assert.equal(req.calls.length, 0);
});

/* createEditorGuard */

test('editor guard allows only a confirmed editor', async () => {
  const seen = [];
  const guard = createEditorGuard(async (pageId, accountId) => {
    seen.push([pageId, accountId]);
    return accountId === 'editor';
  });
  await guard('123', 'editor'); // resolves
  await assert.rejects(guard('123', 'viewer'), { message: EDITOR_REQUIRED_MESSAGE });
  assert.deepEqual(seen, [['123', 'editor'], ['123', 'viewer']]);
});

test('editor guard fails closed: no accountId, truthy non-true, or a throwing check', async () => {
  let called = 0;
  const guard = createEditorGuard(async () => { called += 1; return true; });
  await assert.rejects(guard('123', null), { message: EDITOR_REQUIRED_MESSAGE });
  await assert.rejects(guard('123', ''), { message: EDITOR_REQUIRED_MESSAGE });
  assert.equal(called, 0);
  await assert.rejects(createEditorGuard(async () => 'yes')('1', 'a'), { message: EDITOR_REQUIRED_MESSAGE });
  await assert.rejects(createEditorGuard(async () => { throw new Error('boom'); })('1', 'a'), { message: EDITOR_REQUIRED_MESSAGE });
});

test('editor message matches the spec', () => {
  assert.equal(EDITOR_REQUIRED_MESSAGE, 'Only page editors can sign off / change claims on this page.');
});

/* Engine wiring: the real mutating functions refuse before any state change */

test('engine mutations refuse non-editors before touching storage/Jira/Confluence', async (t) => {
  // Outside the Forge runtime the permission request throws, so the check fails
  // closed; any KVS/Jira call would fail with a DIFFERENT error, so getting the
  // editor message proves the guard ran first.
  t.mock.method(console, 'error', () => {});
  const engine = await import('../src/lib/engine.js');
  const viewers = [undefined, {}, { accountId: null }, { accountId: 'viewer-1' }];
  for (const viewer of viewers) {
    await assert.rejects(engine.signOff('123', viewer), { message: EDITOR_REQUIRED_MESSAGE });
    await assert.rejects(engine.dismissClaim('123', 'h0000abcd', viewer), { message: EDITOR_REQUIRED_MESSAGE });
    await assert.rejects(engine.undismissClaim('123', 'h0000abcd', viewer), { message: EDITOR_REQUIRED_MESSAGE });
    await assert.rejects(engine.linkTicket('123', 'h0000abcd', 'LAUNCH-1', viewer), { message: EDITOR_REQUIRED_MESSAGE });
    await assert.rejects(engine.linkTicket('123', 'h0000abcd', '', viewer), { message: EDITOR_REQUIRED_MESSAGE });
  }
});

test('engine source: requireEditor is the first statement of every mutating function', () => {
  const src = readFileSync(new URL('../src/lib/engine.js', import.meta.url), 'utf8');
  for (const name of ['signOff', 'dismissClaim', 'undismissClaim', 'linkTicket']) {
    const re = new RegExp(`export async function ${name}\\([^)]*\\) \\{\\n\\s*await requireEditor\\(pageId, viewer\\?\\.accountId\\)`);
    assert.match(src, re, `${name} must start with requireEditor`);
  }
  assert.match(src, /export const requireEditor = createEditorGuard\(userCanEditPage\)/);
});

test('index.js passes the context viewer to every override resolver and exposes canEdit', () => {
  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(src, /dismissClaim\(contextPageId\(req\), requireHash\(req\), contextViewer\(req\)\)/);
  assert.match(src, /undismissClaim\(contextPageId\(req\), requireHash\(req\), contextViewer\(req\)\)/);
  assert.match(src, /linkTicket\(contextPageId\(req\), requireHash\(req\), req\.payload\?\.key, contextViewer\(req\)\)/);
  assert.match(src, /signOff\(contextPageId\(req\), contextViewer\(req\)\)/);
  assert.equal((src.match(/canEdit: canEdit === true/g) || []).length, 2, 'analyse and getSnapshot return canEdit');
});
