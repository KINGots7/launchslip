// Unit tests for src/lib/scoring.js (run with `npm test`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyIssue, classifyIssueDetailed, readiness, RANK } from '../src/lib/scoring.js';

test('done category is shipped', () => {
  assert.equal(classifyIssue({ statusName: 'Done', statusCategoryKey: 'done', resolutionName: 'Done' }), 'shipped');
  assert.equal(classifyIssue({ statusName: 'Released', statusCategoryKey: 'indeterminate' }), 'shipped');
});

test("won't do / cancelled / duplicate are cut, even in done category", () => {
  assert.equal(classifyIssue({ statusName: 'Done', statusCategoryKey: 'done', resolutionName: "Won't Do" }), 'cut');
  assert.equal(classifyIssue({ statusName: 'Cancelled', statusCategoryKey: 'done' }), 'cut');
  assert.equal(classifyIssue({ statusName: 'Closed', resolutionName: 'Duplicate' }), 'cut');
  assert.equal(classifyIssue({ statusName: 'Declined' }), 'cut');
});

test('everything else is at_risk, with overdue detection', () => {
  const now = '2027-03-10';
  assert.equal(classifyIssue({ statusName: 'In Progress', statusCategoryKey: 'indeterminate' }), 'at_risk');
  assert.equal(classifyIssue({ statusName: 'To Do', statusCategoryKey: 'new' }), 'at_risk');
  assert.deepEqual(classifyIssueDetailed({ statusName: 'In Review', dueDate: '2027-03-01', now }), { status: 'at_risk', overdue: true });
  assert.deepEqual(classifyIssueDetailed({ statusName: 'In Review', dueDate: '2027-04-01', now }), { status: 'at_risk', overdue: false });
});

test('rank order cut < at_risk < shipped', () => {
  assert.ok(RANK.cut < RANK.at_risk && RANK.at_risk < RANK.shipped);
});

test('readiness weights headline claims x2', () => {
  // headline shipped (2*1) + at_risk (1*0.5) + cut (1*0) = 2.5 / 4
  const r = readiness([
    { headline: true, status: 'shipped' },
    { headline: false, status: 'at_risk' },
    { headline: false, status: 'cut' }
  ]);
  assert.equal(r.score, 0.625);
  assert.equal(r.percent, 63);
  assert.equal(r.passes, false);
  assert.deepEqual(r.counts, { shipped: 1, at_risk: 1, cut: 1, total: 3 });
});

test('headline at_risk weighs more than body at_risk', () => {
  const a = readiness([{ headline: true, status: 'at_risk' }, { headline: false, status: 'shipped' }]);
  const b = readiness([{ headline: false, status: 'at_risk' }, { headline: true, status: 'shipped' }]);
  assert.equal(a.score, 2 / 3);
  assert.equal(b.score, 5 / 6);
});

test('unmatched claims count as at_risk; all shipped passes', () => {
  const r = readiness([{ headline: false, status: null }]);
  assert.equal(r.score, 0.5);
  assert.equal(r.counts.at_risk, 1);
  const ok = readiness([{ headline: true, status: 'shipped' }, { headline: false, status: 'shipped' }]);
  assert.equal(ok.passes, true);
  assert.equal(ok.percent, 100);
});
