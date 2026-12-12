import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { claimHash, normaliseClaimText, applyOverrides, addDismissed, removeDismissed, normaliseIssueKey } from '../src/lib/overrides.js';
import { MIN_CONFIDENCE_FOR_TESTS } from './helpers/threshold.mjs';

test('claimHash is stable across punctuation, case and whitespace', () => {
  assert.equal(claimHash('Dark mode is here!'), claimHash('  dark   mode is here. '));
  assert.notEqual(claimHash('Dark mode is here'), claimHash('Light mode is here'));
  assert.match(claimHash('anything'), /^h[0-9a-f]{8}$/);
  assert.equal(normaliseClaimText('“Export” to PDF!'), 'export to pdf');
});

test('applyOverrides splits dismissed claims and attaches manual links', () => {
  const claims = [{ id: 'c1', text: 'A is here.' }, { id: 'c2', text: 'B is here.' }, { id: 'c3', text: 'C is here.' }];
  const { active, dismissed } = applyOverrides(claims, {
    dismissed: [claimHash('B is here')],
    links: { [claimHash('C is here')]: 'LAUNCH-9' }
  });
  assert.deepEqual(active.map((c) => c.id), ['c1', 'c3']);
  assert.deepEqual(dismissed.map((c) => c.id), ['c2']);
  assert.equal(active[1].manualKey, 'LAUNCH-9');
  assert.equal(active[0].manualKey, null);
  assert.deepEqual(applyOverrides(claims).active.length, 3);
});

test('dismiss list helpers and issue key validation', () => {
  assert.deepEqual(addDismissed(['h1'], 'h1'), ['h1']);
  assert.deepEqual(addDismissed(undefined, 'h2'), ['h2']);
  assert.deepEqual(removeDismissed(['h1', 'h2'], 'h1'), ['h2']);
  assert.equal(normaliseIssueKey(' launch-3 '), 'LAUNCH-3');
  assert.equal(normaliseIssueKey('LAUNCH'), null);
  assert.equal(normaliseIssueKey('3-LAUNCH'), null);
});

test('test threshold matches engine MIN_CONFIDENCE', () => {
  const src = readFileSync(new URL('../src/lib/engine.js', import.meta.url), 'utf8');
  assert.match(src, new RegExp(`MIN_CONFIDENCE = ${MIN_CONFIDENCE_FOR_TESTS}\\b`));
});
