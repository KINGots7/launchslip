// Unit tests for src/lib/slip.js (run with `npm test`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectSlips, saferWording } from '../src/lib/slip.js';
import { classifyIssue } from '../src/lib/scoring.js';

const snapshot = {
  pageId: '123',
  claims: [
    { id: 'c1', text: 'You can now export reports to PDF.', key: 'LAUNCH-1', status: 'shipped' },
    { id: 'c2', text: 'Dark mode for dashboards is available.', key: 'LAUNCH-3', status: 'at_risk' },
    { id: 'c3', text: 'Unrelated claim.', key: null, status: 'at_risk' }
  ]
};

test('harmless move In Review -> In Progress raises no alert', () => {
  const to = classifyIssue({ statusName: 'In Progress', statusCategoryKey: 'indeterminate' });
  assert.deepEqual(detectSlips(snapshot, 'LAUNCH-3', to), []);
});

test("Won't Do raises an alert", () => {
  const to = classifyIssue({ statusName: 'Done', statusCategoryKey: 'done', resolutionName: "Won't Do" });
  const slips = detectSlips(snapshot, 'LAUNCH-3', to);
  assert.equal(slips.length, 1);
  assert.equal(slips[0].from, 'at_risk');
  assert.equal(slips[0].to, 'cut');
  assert.equal(slips[0].claim.id, 'c2');
  assert.equal(slips[0].saferWording, 'Dark mode for dashboards is on our roadmap.');
});

test('shipped -> at_risk is a slip; improvements and other keys are not', () => {
  assert.equal(detectSlips(snapshot, 'LAUNCH-1', 'at_risk').length, 1);
  assert.equal(detectSlips(snapshot, 'LAUNCH-1', 'cut').length, 1);
  assert.equal(detectSlips(snapshot, 'LAUNCH-3', 'shipped').length, 0);
  assert.equal(detectSlips(snapshot, 'LAUNCH-99', 'cut').length, 0);
  assert.deepEqual(detectSlips(null, 'LAUNCH-1', 'cut'), []);
});

test('saferWording is deterministic', () => {
  assert.equal(saferWording('You can now export reports to PDF.', 'shipped'), 'You can now export reports to PDF.');
  assert.equal(saferWording('You can now export reports to PDF.', 'at_risk'), 'Soon you will be able to export reports to PDF.');
  assert.equal(saferWording('You can now export reports to PDF.', 'cut'), 'In the future you may be able to export reports to PDF.');
  assert.equal(saferWording('Launchpad supports SSO with Okta.', 'at_risk'), 'Launchpad will soon support SSO with Okta.');
  assert.equal(saferWording('Dark mode ships today.', 'cut'), 'Dark mode is on our roadmap today.');
  assert.match(saferWording('LAUNCH-7 is fixed.', 'cut'), /^Remove this sentence/);
  assert.equal(saferWording('LAUNCH-7 is fixed.', 'at_risk'), 'Coming soon: LAUNCH-7 is fixed.');
});

test('mergeSignoffProperty keeps other pages and only stores claims for the key', async () => {
  const { mergeSignoffProperty } = await import('../src/lib/slip.js');
  const snap = {
    pageId: '42', title: 'T', signedOffBy: 'u', signedOffAt: 'now',
    claims: [
      { id: 'c1', text: 'A', key: 'L-1', status: 'shipped', statusName: 'Done' },
      { id: 'c2', text: 'B', key: 'L-2', status: 'shipped', statusName: 'Done' }
    ]
  };
  const merged = mergeSignoffProperty({ pages: { 7: { title: 'Other', claims: [] } } }, snap, 'L-1');
  assert.ok(merged.pages['7']);
  assert.deepEqual(merged.pages['42'].claims.map((c) => c.id), ['c1']);
  assert.equal(mergeSignoffProperty(merged, snap, 'L-9').pages['42'], undefined);
});
