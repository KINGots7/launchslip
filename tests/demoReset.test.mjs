import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkResetSecret,
  isValidIssueKey,
  isValidPageId,
  selectAppComments,
  firstValue,
  adfText,
  overrideCount
} from '../src/lib/demoReset.js';

test('checkResetSecret accepts only an exact match', () => {
  assert.equal(checkResetSecret('s3cret', 's3cret'), true);
  assert.equal(checkResetSecret('s3creT', 's3cret'), false);
  assert.equal(checkResetSecret('s3cret ', 's3cret'), false);
  assert.equal(checkResetSecret('a-much-longer-value', 's3cret'), false); // different lengths do not throw
});

test('checkResetSecret fails closed when the env var is unset or empty', () => {
  assert.equal(checkResetSecret('anything', undefined), false);
  assert.equal(checkResetSecret('anything', ''), false);
  assert.equal(checkResetSecret('', ''), false);
  assert.equal(checkResetSecret(undefined, undefined), false);
});

test('checkResetSecret rejects a missing header', () => {
  assert.equal(checkResetSecret(undefined, 's3cret'), false);
  assert.equal(checkResetSecret('', 's3cret'), false);
  assert.equal(checkResetSecret(['s3cret'], 's3cret'), false); // must be unwrapped by firstValue first
});

test('isValidIssueKey', () => {
  for (const ok of ['LAUNCH-2', 'AB-1', 'A1-999']) assert.equal(isValidIssueKey(ok), true, ok);
  for (const bad of ['launch-2', 'A-1', 'LAUNCH-', 'LAUNCH-2 ', 'LAUNCH-2/../x', '1AB-2', '', undefined, 12])
    assert.equal(isValidIssueKey(bad), false, String(bad));
});

test('isValidPageId', () => {
  assert.equal(isValidPageId('123456'), true);
  for (const bad of ['', '12a', '-1', '1 2', '123/..', undefined, 123]) assert.equal(isValidPageId(bad), false, String(bad));
});

test('firstValue reads Forge array maps and plain strings', () => {
  assert.equal(firstValue({ 'x-reset-secret': ['abc', 'def'] }, 'x-reset-secret'), 'abc');
  assert.equal(firstValue({ pageId: '42' }, 'pageId'), '42');
  assert.equal(firstValue({ pageId: [] }, 'pageId'), undefined);
  assert.equal(firstValue(undefined, 'pageId'), undefined);
});

const adf = (text) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

test('selectAppComments keeps only app-authored Launchslip comments', () => {
  const comments = [
    { id: '1', author: { accountId: 'app' }, body: adf('⚠️ Launchslip slip alert: LAUNCH-1 moved') },
    { id: '2', author: { accountId: 'human' }, body: adf('Launchslip said this slipped') }, // other author
    { id: '3', author: { accountId: 'app' }, body: adf('unrelated app note') }, // no marker
    { id: 4, author: { accountId: 'app' }, body: adf('Not ready - Launchslip') },
    { id: '5', body: adf('Launchslip') }, // no author
    null
  ];
  assert.deepEqual(selectAppComments(comments, 'app'), ['1', '4']);
});

test('selectAppComments selects nothing without an app accountId', () => {
  const comments = [{ id: '1', author: { accountId: '' }, body: adf('Launchslip') }];
  assert.deepEqual(selectAppComments(comments, ''), []);
  assert.deepEqual(selectAppComments(comments, undefined), []);
  assert.deepEqual(selectAppComments(undefined, 'app'), []);
});

test('adfText and overrideCount', () => {
  assert.equal(adfText(adf('hello')), 'hello');
  assert.equal(adfText(null), '');
  assert.equal(overrideCount(['h1', 'h2']), 2);
  assert.equal(overrideCount({ h1: 'A-1' }), 1);
  assert.equal(overrideCount(null), 0);
});
