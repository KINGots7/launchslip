// Unit tests for src/lib/slip.js (run with `npm test`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectSlips,
  saferWording,
  shouldSkipAlert,
  alertMarkerKey,
  bannerMarkerKey,
  shouldSkipBanner,
  buildNotReadyBannerHtml,
  DEDUP_WINDOW_MS
} from '../src/lib/slip.js';
import { saferWording as wordingSaferWording } from '../src/lib/wording.js';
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
  assert.equal(slips[0].saferWording, 'Dark mode for dashboards is not part of this release.');
});

test('shipped -> at_risk is a slip; improvements and other keys are not', () => {
  assert.equal(detectSlips(snapshot, 'LAUNCH-1', 'at_risk').length, 1);
  assert.equal(detectSlips(snapshot, 'LAUNCH-1', 'cut').length, 1);
  assert.equal(detectSlips(snapshot, 'LAUNCH-3', 'shipped').length, 0);
  assert.equal(detectSlips(snapshot, 'LAUNCH-99', 'cut').length, 0);
  assert.deepEqual(detectSlips(null, 'LAUNCH-1', 'cut'), []);
});

test('saferWording is deterministic (slip.js re-exports the single generator)', () => {
  assert.equal(saferWording('You can now export reports to PDF.', 'shipped'), 'You can now export reports to PDF.');
  assert.equal(saferWording('You can now export reports to PDF.', 'at_risk'), 'Soon you will be able to export reports to PDF.');
  assert.equal(saferWording('You can now export reports to PDF.', 'cut'), 'The ability to export reports to PDF is not part of this release.');
  assert.equal(saferWording('Launchpad supports SSO with Okta.', 'at_risk'), 'Launchpad will soon support SSO with Okta.');
  assert.equal(saferWording('Dark mode ships today.', 'cut'), 'Dark mode is not part of this release.');
  assert.match(saferWording('LAUNCH-7 is fixed.', 'cut'), /^Remove this sentence/);
  assert.equal(saferWording('LAUNCH-7 is fixed.', 'at_risk'), 'LAUNCH-7 will soon be fixed.');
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

test('slip.js and wording.js expose the same saferWording function', () => {
  assert.equal(saferWording, wordingSaferWording);
});

test('shouldSkipAlert: skip only inside the 2 minute window', () => {
  const now = 1_000_000_000;
  assert.equal(DEDUP_WINDOW_MS, 120000);
  assert.equal(shouldSkipAlert(null, now), false);
  assert.equal(shouldSkipAlert(undefined, now), false);
  assert.equal(shouldSkipAlert('garbage', now), false);
  assert.equal(shouldSkipAlert(now, now), true);
  assert.equal(shouldSkipAlert(now - 1000, now), true);
  assert.equal(shouldSkipAlert(now - 119999, now), true);
  assert.equal(shouldSkipAlert(now - 120000, now), false);
  assert.equal(shouldSkipAlert(now - 600000, now), false);
  assert.equal(shouldSkipAlert(now - 5000, now, 1000), false); // custom window
  assert.equal(shouldSkipAlert(now + 500, now), true); // small clock skew
  assert.equal(shouldSkipAlert(now + 10 * 60000, now), false); // bogus future timestamp
});

test('alertMarkerKey / bannerMarkerKey are KVS-safe', () => {
  assert.equal(alertMarkerKey('LAUNCH-1', '123', 'shipped', 'cut'), 'alerted-LAUNCH-1-123-shipped-cut');
  assert.equal(alertMarkerKey('LAUNCH-1', '123', "Won't Do", 'at_risk'), 'alerted-LAUNCH-1-123-Won_t_Do-at_risk');
  assert.equal(bannerMarkerKey('987'), 'banner-987');
  assert.match(alertMarkerKey('A/B', 'x y', 'a', 'b'), /^[a-zA-Z0-9:._#-]+$/);
});

test('shouldSkipBanner requires identical content inside the window', () => {
  const now = 5_000_000;
  assert.equal(shouldSkipBanner(null, '<p>x</p>', now), false);
  assert.equal(shouldSkipBanner({ at: now - 1000, html: '<p>x</p>' }, '<p>x</p>', now), true);
  assert.equal(shouldSkipBanner({ at: now - 1000, html: '<p>x</p>' }, '<p>y</p>', now), false);
  assert.equal(shouldSkipBanner({ at: now - 130000, html: '<p>x</p>' }, '<p>x</p>', now), false);
});

test('buildNotReadyBannerHtml starts with the banner heading and escapes text', () => {
  const html = buildNotReadyBannerHtml({
    label: '1 of 3 claims shipped',
    blockers: [
      { text: 'Dark <mode> & "themes" are here.', key: 'LAUNCH-1', jiraStatus: "Won't Do", status: 'cut', saferWording: 'Dark <mode> is not part of this release.' },
      { text: 'SSO is available.', key: null, status: 'at_risk', saferWording: 'SSO is coming soon.' }
    ]
  });
  assert.ok(html.startsWith('<p><strong>\u26d4 Not ready to publish</strong> - 1 of 3 claims shipped.'));
  assert.ok(html.includes('Dark &lt;mode&gt; &amp; &quot;themes&quot; are here.'));
  assert.ok(!html.includes('<mode>'));
  assert.ok(html.indexOf('\u274c Cut') < html.indexOf('\u26a0\ufe0f At risk'));
  assert.ok(html.includes('(no matching ticket)'));
  assert.ok(html.includes("(LAUNCH-1, Won't Do)"));
});
