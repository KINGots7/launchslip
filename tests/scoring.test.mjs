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

test('publishGate: ok only when every claim shipped', async () => {
  const { publishGate, gateMessage } = await import('../src/lib/scoring.js');
  const gate = publishGate([
    { text: 'A is available.', status: 'shipped', match: { key: 'L-1', statusName: 'Done' } },
    { text: 'B is available.', status: 'shipped', key: 'L-2' }
  ]);
  assert.equal(gate.verdict, 'ok');
  assert.equal(gate.shippedCount, 2);
  assert.equal(gate.total, 2);
  assert.equal(gate.label, '2 of 2 claims shipped');
  assert.deepEqual(gate.blockers, []);
  assert.equal(gateMessage(gate), '✅ Ready to publish: 2 of 2 claims shipped');
});

test('publishGate: blockers list cut first, then at risk / unmatched, keeping page order', async () => {
  const { publishGate, gateMessage } = await import('../src/lib/scoring.js');
  const gate = publishGate({
    claims: [
      { text: 'Dark mode is now available.', status: 'at_risk', match: { key: 'L-3', statusName: 'In Progress' }, saferWording: 'Dark mode is coming soon.' },
      { text: 'We support SSO with Okta.', status: 'shipped', match: { key: 'L-4', statusName: 'Done' } },
      { text: 'Custom domains are now supported.', status: 'cut', match: { key: 'L-1', statusName: "Won't Do" } },
      { text: 'AI summaries are now available.', status: null, match: null },
      { text: 'You can export the audit log.', status: 'cut', key: 'L-9', statusName: 'Cancelled' }
    ]
  });
  assert.equal(gate.verdict, 'blocked');
  assert.equal(gate.label, '1 of 5 claims shipped');
  assert.equal(gateMessage(gate), '⛔ Blocked: 1 of 5 claims shipped');
  assert.deepEqual(gate.blockers.map((b) => b.key), ['L-1', 'L-9', 'L-3', null]);
  assert.deepEqual(gate.blockers.map((b) => b.status), ['cut', 'cut', 'at_risk', 'at_risk']);
  assert.equal(gate.blockers[0].label, '❌ Cut');
  assert.equal(gate.blockers[0].jiraStatus, "Won't Do");
  // Existing safer wording is kept; missing safer wording is generated.
  assert.equal(gate.blockers[2].saferWording, 'Dark mode is coming soon.');
  assert.equal(gate.blockers[0].saferWording, 'Custom domains are not part of this release.');
  assert.equal(gate.blockers[1].saferWording, 'The ability to export the audit log is not part of this release.');
  assert.equal(gate.blockers[3].saferWording, 'AI summaries are coming soon.');
  assert.equal(gate.blockers[3].text, 'AI summaries are now available.');
});

test('publishGate: agent-summary shape and empty input', async () => {
  const { publishGate } = await import('../src/lib/scoring.js');
  const gate = publishGate([{ claim: 'X is live.', ticket: 'L-5', jiraStatus: 'To Do', status: 'at_risk' }]);
  assert.equal(gate.blockers[0].text, 'X is live.');
  assert.equal(gate.blockers[0].key, 'L-5');
  assert.equal(gate.blockers[0].saferWording, 'X is coming soon.');
  const empty = publishGate([]);
  assert.equal(empty.verdict, 'ok');
  assert.equal(empty.label, '0 of 0 claims shipped');
  assert.deepEqual(publishGate(undefined).blockers, []);
});
