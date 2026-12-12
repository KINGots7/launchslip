// Unit tests for src/lib/claims.js (run with `npm test`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractClaims, keywordsFor, confidence, storageToChunks, isClaim } from '../src/lib/claims.js';

const BODY = `
<p>You can now export reports to PDF. We're so excited to share this!</p>
<h2>What's new</h2>
<ul>
  <li><strong>Single sign-on</strong> with Okta is available for every plan.</li>
  <li>Dark mode for dashboards ships today.</li>
  <li>Thank you to our beta testers.</li>
</ul>
<p>Did you know we love feedback? Stay tuned for more.</p>
<p>LAUNCH-7 is fixed.</p>`;

test('storageToChunks splits paragraphs and list items', () => {
  const chunks = storageToChunks(BODY);
  assert.ok(chunks.includes('Dark mode for dashboards ships today.'));
  assert.ok(chunks.includes('Single sign-on with Okta is available for every plan.'));
});

test('extractClaims keeps feature claims and skips tone', () => {
  const claims = extractClaims('Introducing Bulk CSV import', BODY);
  const texts = claims.map((c) => c.text);
  assert.deepEqual(texts, [
    'Introducing Bulk CSV import',
    'You can now export reports to PDF.',
    'Single sign-on with Okta is available for every plan.',
    'Dark mode for dashboards ships today.',
    'LAUNCH-7 is fixed.'
  ]);
  assert.ok(!texts.some((t) => /excited|Thank you|Stay tuned|\?/.test(t)));
});

test('headline = title or first paragraph', () => {
  const claims = extractClaims('Introducing Bulk CSV import', BODY);
  const byText = Object.fromEntries(claims.map((c) => [c.text, c.headline]));
  assert.equal(byText['Introducing Bulk CSV import'], true);
  assert.equal(byText['You can now export reports to PDF.'], true);
  assert.equal(byText['Dark mode for dashboards ships today.'], false);
  assert.deepEqual(claims.map((c) => c.id), ['c1', 'c2', 'c3', 'c4', 'c5']);
});

test('questions are never claims', () => {
  assert.equal(isClaim('Can you now export to PDF?'), false);
});

test('keywordsFor lowercases and removes stopwords', () => {
  assert.deepEqual(keywordsFor('You can now export Reports to PDF!'), ['export', 'reports', 'pdf']);
});

test('confidence by keyword overlap, explicit key = 1', () => {
  assert.equal(confidence('You can now export reports to PDF.', 'Export reports to PDF'), 1);
  assert.ok(confidence('Sign in with SSO via Okta.', 'Single sign-on (SSO) with Okta') >= 0.75);
  assert.equal(confidence('Dark mode is here.', 'Bulk CSV import'), 0);
  assert.equal(confidence('LAUNCH-7 is fixed.', 'Something unrelated', 'LAUNCH-7'), 1);
  const c = confidence('Dark mode for dashboards.', 'Dark mode for mobile');
  assert.ok(c > 0 && c < 1);
});

test('release-name titles are not claims', () => {
  assert.equal(isClaim('Launch: Spring 2027 release'), false);
});

test('stem() normalises simple plural/tense variants', async () => {
  const { stem } = await import('../src/lib/claims.js');
  assert.equal(stem('notifications'), stem('notification'));
  assert.equal(stem('changes'), stem('change'));
  assert.equal(stem('changed'), stem('change'));
  assert.equal(stem('supported'), stem('support'));
  assert.equal(stem('shipping'), stem('ship'));
  assert.equal(stem('shipped'), stem('ship'));
  assert.equal(stem('boxes'), stem('box'));
  assert.equal(stem('policies'), stem('policy'));
  assert.equal(stem('sso'), 'sso'); // short words untouched
});

test('confidence tolerates plural/stem differences in real launch claims', () => {
  assert.equal(confidence('You can now get Slack notifications when a report changes.', 'Slack notifications'), 1);
  assert.equal(confidence('Custom domains are now supported.', 'Custom domain support'), 1);
  assert.equal(confidence('You can export the audit log with one click.', 'Audit log export'), 1);
  assert.equal(confidence('Two-factor authentication now protects every account.', 'Two-factor authentication'), 1);
  assert.equal(confidence('Bulk CSV import lets you upload thousands of rows.', 'Bulk CSV import'), 1);
});

test('extractClaims strips leading/trailing emoji from claim text', () => {
  const claims = extractClaims('Release notes', '<p>🚀 Reports now load 3x faster. ✨ Dark mode is now available! 🎉</p>');
  assert.deepEqual(claims.map((c) => c.text), ['Reports now load 3x faster.', 'Dark mode is now available!']);
});
