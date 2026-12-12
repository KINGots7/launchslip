// Robustness tests on a realistic, punchy launch post (tests/fixtures/realistic-post.html).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extractClaims, isClaim, confidence, storageToChunks, issueKeysIn, conceptsIn } from '../src/lib/claims.js';
import { saferWording, looksBroken } from '../src/lib/wording.js';
import { MIN_CONFIDENCE_FOR_TESTS } from './helpers/threshold.mjs';

const html = readFileSync(new URL('./fixtures/realistic-post.html', import.meta.url), 'utf8');
const claims = extractClaims('Meet Launchpad 2.0', html);
const texts = claims.map((c) => c.text);
const has = (fragment) => texts.some((t) => t.includes(fragment));

test('a) performance and one-click claims are extracted', () => {
  assert.ok(has('Reports load 3x faster'), texts.join(' | '));
  assert.ok(has('Export to PDF in one click'));
  assert.equal(isClaim('Sync is 40% faster.'), true);
  assert.equal(isClaim('Search results appear instantly.'), true);
});

test('b) partnership / marketing fluff is not a claim', () => {
  assert.ok(!has('partnered with Okta'));
  assert.ok(!has('fastest way'));
  assert.ok(!has('thrilled'));
  assert.equal(isClaim('We teamed up with Slack to bring you more.'), false);
  assert.equal(isClaim('Teams love the new dashboard.'), false);
  assert.equal(isClaim('The best way to plan your launches.'), false);
  assert.equal(isClaim('Meet Launchpad 2.0'), false);
});

test('d) Jira issue macro is replaced by its key', () => {
  const chunks = storageToChunks(html);
  assert.ok(chunks.some((c) => c.includes('Dark mode is here LAUNCH-3')), chunks.join(' | '));
  const dark = claims.find((c) => c.text.includes('Dark mode'));
  assert.ok(dark, 'dark mode claim extracted');
  assert.deepEqual(issueKeysIn(dark.text), ['LAUNCH-3']);
  assert.equal(confidence(dark.text, 'Dark mode for dashboards', 'LAUNCH-3'), 1);
  // Other macro parameters (server name/id) never leak into the text.
  assert.ok(!chunks.some((c) => /System Jira|abc-123/.test(c)));
});

test('e) synonyms: company account sign-in matches the SSO ticket', () => {
  assert.ok(has('Sign in with your company account'));
  assert.deepEqual(conceptsIn('Sign in with your company account.'), ['sso']);
  const c = confidence('Sign in with your company account.', 'Single sign-on (SSO) with Okta', 'LAUNCH-2');
  assert.ok(c >= MIN_CONFIDENCE_FOR_TESTS, `confidence ${c}`);
  assert.ok(confidence('Protect accounts with 2FA.', 'Two-factor authentication', 'LAUNCH-6') >= MIN_CONFIDENCE_FOR_TESTS);
  assert.ok(confidence('Dashboards now have a dark theme.', 'Dark mode for dashboards', 'LAUNCH-3') >= MIN_CONFIDENCE_FOR_TESTS);
  assert.ok(confidence('Bulk import is here.', 'Bulk CSV import', 'LAUNCH-4') >= MIN_CONFIDENCE_FOR_TESTS);
  assert.ok(confidence('Get Slack alerts.', 'Slack notifications', 'LAUNCH-5') >= MIN_CONFIDENCE_FOR_TESTS);
  // Synonyms must not create matches between unrelated concepts.
  assert.ok(confidence('Sign in with your company account.', 'Bulk CSV import', 'LAUNCH-4') < MIN_CONFIDENCE_FOR_TESTS);
});

test('c) safer rewrites are always grammatical', () => {
  const tricky = [
    'The fastest way to run your launches.',
    'Everything you need is in our.',
    'Built for teams like yours.',
    'Reports load 3x faster.',
    'Export to PDF in one click.',
    'Sign in with your company account.',
    'A better way to ship launches.',
    'Your team ships.',
    'Plans for the.',
    'Our new app launches.',
    'Introducing the.',
    'Dark mode is here LAUNCH-3.',
    'We now support SSO with Okta.',
    'Workflows for your.'
  ];
  for (const s of tricky) {
    for (const status of ['at_risk', 'cut']) {
      const out = saferWording(s, status);
      assert.ok(!looksBroken(out, s) || out.startsWith('Remove this sentence') || out.startsWith("We're still working"), `${status}: ${s} -> ${out}`);
      assert.doesNotMatch(out, /\b(your|our|the|their|my|a|an) (is|are|will)\b/i, `${status}: ${s} -> ${out}`);
      assert.notEqual(out.trim(), s.trim());
    }
  }
  assert.equal(
    saferWording('The fastest way to run your launches.', 'at_risk'),
    `We're still working on this: "The fastest way to run your launches" isn't shipped yet.`
  );
});

test('looksBroken detects garbage rewrites', () => {
  assert.equal(looksBroken('The fastest way to run your are coming soon.', 'x'), true);
  assert.equal(looksBroken('Is coming soon.', 'x'), true);
  assert.equal(looksBroken('Dark mode is here.', 'Dark mode is here.'), true);
  assert.equal(looksBroken('Everything will soon be in our.', 'x'), true);
  assert.equal(looksBroken('Dark mode is coming soon.', 'Dark mode is here.'), false);
  assert.equal(looksBroken('Support for SSO with Okta is not part of this release.', 'We support SSO with Okta.'), false);
});
