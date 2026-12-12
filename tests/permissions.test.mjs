// Unit tests for src/lib/permissions.js (run with `npm test`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  projectKeyOf,
  distinctProjectKeys,
  isPermittedFromViewIssueSearch,
  filterByPermittedProjects
} from '../src/lib/permissions.js';

const issues = [
  { id: '10001', key: 'LAUNCH-1', summary: 'PDF export' },
  { id: '10002', key: 'SECRET-1', summary: 'Hidden acquisition' },
  { id: '10003', key: 'LAUNCH-3', summary: 'Dark mode' },
  { id: '10004', key: 'OPS_2-9', summary: 'Runbook' }
];

/* projectKeyOf / distinctProjectKeys */

test('projectKeyOf takes the prefix before "-" and upper-cases it', () => {
  assert.equal(projectKeyOf('LAUNCH-7'), 'LAUNCH');
  assert.equal(projectKeyOf('launch-7'), 'LAUNCH');
  assert.equal(projectKeyOf('OPS_2-9'), 'OPS_2');
  assert.equal(projectKeyOf(' AB-1 '), 'AB');
});

test('projectKeyOf returns null for malformed keys', () => {
  for (const bad of [null, undefined, 42, '', 'LAUNCH', 'LAUNCH-', '-1', '1AB-2', 'A-B-3', 'AB-1x', '../X-1']) {
    assert.equal(projectKeyOf(bad), null, String(bad));
  }
});

test('distinctProjectKeys de-duplicates in first-seen order and skips bad keys', () => {
  assert.deepEqual(distinctProjectKeys([...issues, { key: 'launch-9' }, { key: 'bad' }, null]), ['LAUNCH', 'SECRET', 'OPS_2']);
  assert.deepEqual(distinctProjectKeys(null), []);
});

/* isPermittedFromViewIssueSearch */

test('permitted when the array contains the viewer accountId', () => {
  assert.equal(isPermittedFromViewIssueSearch([{ accountId: 'acc-1', displayName: 'Ada' }], 'acc-1'), true);
  assert.equal(isPermittedFromViewIssueSearch([{ accountId: 'other' }, { accountId: 'acc-1' }], 'acc-1'), true);
});

test('not permitted for an empty array or a different user', () => {
  assert.equal(isPermittedFromViewIssueSearch([], 'acc-1'), false);
  assert.equal(isPermittedFromViewIssueSearch([{ accountId: 'acc-2' }], 'acc-1'), false);
  // Exact match only - no prefix/case tricks.
  assert.equal(isPermittedFromViewIssueSearch([{ accountId: 'ACC-1' }, { accountId: 'acc-10' }], 'acc-1'), false);
});

test('malformed bodies or a missing accountId fail closed', () => {
  for (const bad of [null, undefined, {}, { accountId: 'acc-1' }, 'acc-1', 42, [null], ['acc-1'], [{}]]) {
    assert.equal(isPermittedFromViewIssueSearch(bad, 'acc-1'), false, JSON.stringify(bad));
  }
  for (const badId of [undefined, null, '', 42]) {
    assert.equal(isPermittedFromViewIssueSearch([{ accountId: badId }], badId), false, String(badId));
  }
});

/* filterByPermittedProjects */

test('keeps only issues in permitted projects, in original order', () => {
  const kept = filterByPermittedProjects(issues, new Set(['LAUNCH', 'OPS_2']));
  assert.deepEqual(kept.map((i) => i.key), ['LAUNCH-1', 'LAUNCH-3', 'OPS_2-9']);
});

test('all projects permitted keeps everything; none permitted keeps nothing', () => {
  assert.deepEqual(filterByPermittedProjects(issues, new Set(['LAUNCH', 'SECRET', 'OPS_2'])), issues);
  assert.deepEqual(filterByPermittedProjects(issues, new Set()), []);
});

test('issues with missing/malformed keys are dropped', () => {
  const mixed = [{ id: '1' }, { key: null }, { key: 'nope' }, null, issues[0]];
  assert.deepEqual(filterByPermittedProjects(mixed, new Set(['LAUNCH'])).map((i) => i.key), ['LAUNCH-1']);
});

test('bad inputs fail closed -> []', () => {
  assert.deepEqual(filterByPermittedProjects(null, new Set(['LAUNCH'])), []);
  assert.deepEqual(filterByPermittedProjects(issues, null), []);
  assert.deepEqual(filterByPermittedProjects(issues, ['LAUNCH']), []);
});
