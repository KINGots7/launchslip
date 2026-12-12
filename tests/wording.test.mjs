// Unit tests for src/lib/wording.js - the single safer-wording generator
// used by can-i-say, suggest-wording, the engine and slip alerts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { saferWording, isPluralFeature, parseClaim, stripDecorations } from '../src/lib/wording.js';

// [claim, at_risk wording, cut wording]
const CASES = [
  // Short first-person claims (what people type into "Can I say ...?")
  ['we support SSO with Okta', 'Support for SSO with Okta is coming soon.', 'Support for SSO with Okta is not part of this release.'],
  ['We now support SSO', 'Support for SSO is coming soon.', 'Support for SSO is not part of this release.'],
  ["We've added support for SAML", 'Support for SAML is coming soon.', 'Support for SAML is not part of this release.'],
  ['you can export reports to PDF', 'Soon you will be able to export reports to PDF.', 'The ability to export reports to PDF is not part of this release.'],
  ['Users can now invite guests', 'Soon users will be able to invite guests.', 'The ability to invite guests is not part of this release.'],
  ['Dark mode is available', 'Dark mode is coming soon.', 'Dark mode is not part of this release.'],
  ['Introducing custom domains', 'Custom domains are coming soon.', 'Custom domains are not part of this release.'],
  ['We launched bulk CSV import', 'Bulk CSV import is coming soon.', 'Bulk CSV import is not part of this release.'],
  ["We're launching a new mobile app", 'A new mobile app is coming soon.', 'A new mobile app is not part of this release.'],
  ['We now offer audit logs', 'Audit logs are coming soon.', 'Audit logs are not part of this release.'],
  // Full sentences from the seeded launch page
  ['Spring 2027 is here: you can now export reports to PDF.', 'Soon you will be able to export reports to PDF.', 'The ability to export reports to PDF is not part of this release.'],
  ['Single sign-on (SSO) with Okta is now available on every plan.', 'Single sign-on (SSO) with Okta is coming soon to every plan.', 'Single sign-on (SSO) with Okta is not part of this release.'],
  ['Dark mode for dashboards is now available.', 'Dark mode for dashboards is coming soon.', 'Dark mode for dashboards is not part of this release.'],
  ['Bulk CSV import lets you bring in thousands of records at once.', 'Bulk CSV import will soon let you bring in thousands of records at once.', 'Bulk CSV import is not part of this release.'],
  ['You can now get Slack notifications when a report changes.', 'Soon you will be able to get Slack notifications when a report changes.', 'The ability to get Slack notifications when a report changes is not part of this release.'],
  ['Two-factor authentication now protects every account.', 'Two-factor authentication will soon protect every account.', 'Two-factor authentication will not protect every account in this release.'],
  ['Custom domains are now supported for your workspace.', 'Custom domains are coming soon for your workspace.', 'Custom domains are not part of this release.'],
  ['AI summaries for weekly reports are now available.', 'AI summaries for weekly reports are coming soon.', 'AI summaries for weekly reports are not part of this release.'],
  ['The mobile app now supports offline mode.', 'The mobile app will soon support offline mode.', 'The mobile app will not support offline mode in this release.'],
  ['You can export the audit log with one click.', 'Soon you will be able to export the audit log with one click.', 'The ability to export the audit log with one click is not part of this release.'],
  // Other phrasings
  ['Launchpad supports SSO with Okta.', 'Launchpad will soon support SSO with Okta.', 'Launchpad will not support SSO with Okta in this release.'],
  ['Dashboards now support dark mode', 'Dashboards will soon support dark mode.', 'Dashboards will not support dark mode in this release.'],
  ['Okta support lets you sign in faster.', 'Okta support will soon let you sign in faster.', 'Okta support is not part of this release.'],
  ['Dark mode ships today.', 'Dark mode is coming soon.', 'Dark mode is not part of this release.'],
  ['Good news, dark mode is available today!', 'Dark mode is coming soon.', 'Dark mode is not part of this release.'],
  ['New: Dark mode', 'Dark mode is coming soon.', 'Dark mode is not part of this release.'],
  ['Dark mode now available', 'Dark mode is coming soon.', 'Dark mode is not part of this release.'],
  ['Slack notifications have arrived', 'Slack notifications are coming soon.', 'Slack notifications are not part of this release.'],
  ['Dark mode and custom themes are here', 'Dark mode and custom themes are coming soon.', 'Dark mode and custom themes are not part of this release.'],
  ['Dark mode is coming soon.', 'Dark mode is coming soon.', 'Dark mode is not part of this release.']
];

for (const [claim, atRisk, cut] of CASES) {
  test(`saferWording: "${claim}"`, () => {
    assert.equal(saferWording(claim, 'at_risk'), atRisk);
    assert.equal(saferWording(claim, 'cut'), cut);
    assert.equal(saferWording(claim, 'shipped'), claim.trim());
  });
}

test('never uses the "Coming soon:" prefix when a pattern matches', () => {
  for (const [claim] of CASES) assert.ok(!saferWording(claim, 'at_risk').startsWith('Coming soon:'), claim);
});

test('cut wording never claims the feature shipped or is available', () => {
  for (const [claim] of CASES) {
    const out = saferWording(claim, 'cut');
    assert.match(out, /not part of this release|will not .* in this release/, claim);
    assert.doesNotMatch(out, /\b(is|are) (now )?available\b|\bcoming soon\b|\bwill soon\b/, claim);
  }
});

test('fallbacks are only used for sentences we cannot parse', () => {
  assert.equal(saferWording('Customers love it.', 'at_risk'), 'We\'re still working on this: "Customers love it" isn\'t shipped yet.');
  assert.equal(saferWording('Customers love it.', 'cut'), 'Remove this sentence - "Customers love it" is not part of this release.');
  assert.equal(saferWording('LAUNCH-7 is fixed.', 'at_risk'), 'LAUNCH-7 will soon be fixed.');
});

test('already-hedged at-risk sentences are left alone; unknown status is treated as at risk', () => {
  assert.equal(saferWording('Launchpad will support SSO', 'at_risk'), 'Launchpad will support SSO.');
  assert.equal(saferWording('Dark mode is available', undefined), 'Dark mode is coming soon.');
  assert.equal(saferWording('', 'cut'), '');
  assert.equal(saferWording(null, 'at_risk'), '');
});

test('isPluralFeature heuristics', () => {
  assert.equal(isPluralFeature('Custom domains'), true);
  assert.equal(isPluralFeature('AI summaries for weekly reports'), true);
  assert.equal(isPluralFeature('SSO with Okta'), false);
  assert.equal(isPluralFeature('Single sign-on (SSO)'), false);
  assert.equal(isPluralFeature('Dark mode'), false);
  assert.equal(isPluralFeature('Analytics'), false);
  assert.equal(isPluralFeature('Dark mode and themes'), true);
});

test('parseClaim prefers the part after a lead-in colon', () => {
  assert.equal(parseClaim('Spring 2027 is here: you can now export reports').kind, 'ability');
  assert.equal(parseClaim('Reports load 2x faster').kind, 'performance');
  assert.equal(parseClaim('Customers love it'), null);
});

test('performance claims get natural safer wording', () => {
  assert.equal(saferWording('Reports load 3x faster.', 'at_risk'), 'Faster report loading is coming soon.');
  assert.equal(saferWording('Reports load 3x faster.', 'cut'), 'Faster report loading is not part of this release.');
  assert.equal(saferWording('The dashboard now opens much faster on mobile', 'at_risk'), 'Faster dashboard opening on mobile is coming soon.');
  assert.equal(saferWording('API queries run 50% faster', 'at_risk'), "We're working on making API queries run faster.");
  assert.equal(saferWording('API queries run 50% faster', 'cut'), 'API queries will not run faster in this release.');
  assert.equal(saferWording('Reports in the admin area load 3x faster', 'at_risk'), "We're working on making reports in the admin area load faster.");
});

test('emoji and decorative symbols are stripped before rewriting', () => {
  assert.equal(stripDecorations('🚀 Reports load 3x faster.'), 'Reports load 3x faster.');
  assert.equal(stripDecorations('✅ Dark mode is here! 🎉'), 'Dark mode is here!');
  assert.equal(stripDecorations('🇬🇧 ★ - SSO is live ✨'), 'SSO is live');
  assert.equal(stripDecorations('Works with C# and 🚀 rockets.'), 'Works with C# and 🚀 rockets.');
  assert.equal(saferWording('🚀 Reports load 3x faster.', 'at_risk'), 'Faster report loading is coming soon.');
  assert.equal(saferWording('✨ Dark mode is here! 🎉', 'cut'), 'Dark mode is not part of this release.');
  assert.equal(saferWording('🎉 Customers love it 🎉', 'at_risk'), 'We\'re still working on this: "Customers love it" isn\'t shipped yet.');
  assert.equal(saferWording('🚀 Reports load 3x faster.', 'shipped'), '🚀 Reports load 3x faster.');
});

test('never uses the old "Coming soon:" last-resort prefix', () => {
  for (const s of ['Customers love it.', 'Something weird happened', 'Reports load 2x faster.']) {
    assert.ok(!saferWording(s, 'at_risk').startsWith('Coming soon:'), s);
  }
});
