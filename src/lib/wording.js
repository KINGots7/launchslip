/**
 * wording.js - ONE deterministic generator for "safer wording".
 *
 * Every place that rewrites a claim uses saferWording() from this file:
 *   - the Rovo "can-i-say" and "suggest-wording" actions,
 *   - the per-claim saferWording returned by the analysis engine,
 *   - the slip alert comments posted by the Jira trigger,
 *   - the publish gate blockers.
 *
 * Pure module (no imports, no Forge APIs) so it can be unit-tested with node:test.
 *
 * How it works
 * ------------
 * 1. normalise():  trim, drop trailing punctuation and time words ("today",
 *                  "now"), drop lead-ins like "Good news," or "Starting today,".
 * 2. parse():      try an ordered list of patterns. Each pattern recognises one
 *                  common way to phrase a feature claim and returns a small
 *                  "parsed claim" object, e.g. { kind:'feature', feature:'Dark mode' }.
 *                  If the sentence has a lead-in ending in a colon
 *                  ("Spring 2027 is here: you can now export ..."), the part
 *                  after the colon is tried first.
 * 3. render():     turn the parsed claim into natural text for the status:
 *                  - at_risk -> "... is coming soon." / "Soon you will be able to ..."
 *                  - cut     -> "... is not part of this release." (never says
 *                               or implies it shipped, and never promises it).
 * 4. Fallbacks:    only when nothing matched do we use the generic
 *                  "Coming soon: <sentence>." / "Remove this sentence ..." forms.
 */

// Words that say "this already exists" in a trailing position, e.g. "... is available today".
const TRAILING_TIME_RE = /[\s,]+(?:starting today|from today|as of today|right now|today|now|this week|this month|at last|finally)$/i;

// Lead-ins that add no meaning, e.g. "Good news, ..." or "Starting today, ...".
const LEADING_FILLER_RE = /^(?:good news|great news|big news|starting today|as of today|from today|today|now|and|plus|also|finally|at last)\s*[,:!–—-]?\s+/i;

// Words that mean the claim is already phrased as a future/hedged statement.
const ALREADY_SAFE_RE = /\b(?:will|soon|coming|planned|upcoming|roadmap|in the future|not yet)\b/i;

// "X lets you ..." style verbs: the subject IS the feature, so for a cut claim
// the honest rewrite is "<subject> is not part of this release".
const FEATURE_SUBJECT_VERBS = new Set(['let', 'allow', 'enable', 'help']);

// Verbs we recognise after a subject even without the word "now".
// Only the third-person singular form (supports, lets, ...) is accepted here;
// plural subjects need "now" (e.g. "Dashboards now support ...") so that nouns
// such as "Okta support lets you ..." are not mistaken for the verb.
const KNOWN_VERB_RE =
  /^(.+?)\s+(?:now\s+)?(supports|includes|offers|features|provides|lets|allows|enables|helps|ships with|comes with|integrates with|works with|syncs with|connects to|has)\s+(.+)$/i;

// Any "<subject> now <verb>s <rest>" sentence, e.g. "2FA now protects every account".
const NOW_VERB_RE = /^(.+?)\s+now\s+([a-z]+)\s+(.+)$/i;

// States that mean "it exists now", used with "is/are" (e.g. "X is now available").
const STATE_WORDS = '(?:generally\\s+)?available|live|here|supported|enabled|included|out|launched|released|shipped|ready';

/** Collapse whitespace, upper-case the first letter (unless "iOS"-style), end with one period. */
function tidy(text) {
  const t = String(text).replace(/\s+/g, ' ').trim().replace(/[.!;:,]+$/, '');
  if (!t) return t;
  const keepCase = /^[a-z][A-Z]/.test(t); // "iOS app", "eBay"
  return (keepCase ? t : t.charAt(0).toUpperCase() + t.slice(1)) + '.';
}

/** Strip trailing punctuation, trailing time words and filler lead-ins. */
function normalise(text) {
  let t = String(text || '').replace(/\s+/g, ' ').trim().replace(/[.!]+$/, '').trim();
  // Repeat because a sentence can have both, e.g. "Good news, X is available today".
  for (let i = 0; i < 3; i += 1) {
    const before = t;
    t = t.replace(TRAILING_TIME_RE, '').replace(LEADING_FILLER_RE, '').trim();
    if (t === before) break;
  }
  return t;
}

/**
 * Guess whether a feature noun phrase is plural ("Custom domains") or singular
 * ("SSO with Okta"). Looks at the head noun before the first preposition.
 */
export function isPluralFeature(feature) {
  const f = String(feature || '').trim();
  const head = f.split(/\s+(?:with|for|in|on|to|from|of|across|via|by|that|which|when)\s+/i)[0];
  if (/\s(?:and|&)\s/i.test(head)) return true; // "Dark mode and themes"
  const last = (head.split(/\s+/).pop() || '').replace(/[^A-Za-z]/g, '');
  if (!last || last === last.toUpperCase()) return false; // acronyms: "SSO", "(SSO)"
  return /s$/i.test(last) && !/(?:ss|us|is|ics|news|series)$/i.test(last);
}

/** "supports" -> "support", "has" -> "have", "matches" -> "match", "lets" -> "let". */
function baseVerb(verb) {
  const v = verb.toLowerCase();
  if (v === 'has') return 'have';
  if (v === 'does') return 'do';
  if (/ies$/.test(v)) return v.slice(0, -3) + 'y';
  if (/(?:ss|sh|ch|x|z)es$/.test(v)) return v.slice(0, -2);
  if (/s$/.test(v) && !/ss$/.test(v)) return v.slice(0, -1);
  return v;
}

/** Turn "on every plan" into "to every plan" so "coming soon to every plan" reads well. */
function tidyTail(tail) {
  const t = String(tail || '').trim();
  if (!t || /^[:;]/.test(t)) return '';
  return ' ' + t.replace(/^on\s+(every|all|each)\b/i, 'to $1');
}

/**
 * Ordered patterns. Each returns a parsed claim or null. Order matters: the
 * more specific patterns ("we support X", "you can X") go first.
 */
const RULES = [
  // "you can (now) export reports", "Now you can ...", "Users can now ..."
  (t) => {
    const m = t.match(/^(?:now\s+)?(you|users|teams|admins|administrators|customers|everyone|anyone|developers)\s+can\s+(?:now\s+)?(?:also\s+)?(.+)$/i);
    return m && { kind: 'ability', who: m[1].toLowerCase(), action: m[2] };
  },
  // "we support X", "we now support X", "we've added support for X"
  (t) => {
    const m = t.match(/^we(?:'ve|\s+have)?\s+(?:now\s+|also\s+|finally\s+)*(?:support|added support for|have support for)\s+(.+)$/i);
    return m && { kind: 'support', feature: m[1] };
  },
  // "we're launching X", "we are introducing X"
  (t) => {
    const m = t.match(/^we(?:'re|\s+are)\s+(?:now\s+|excited to be\s+|proud to be\s+)?(?:launching|releasing|shipping|introducing|rolling out|adding|announcing)\s+(.+)$/i);
    return m && { kind: 'feature', feature: m[1] };
  },
  // "we launched X", "we've just shipped X", "we now offer X"
  (t) => {
    const m = t.match(/^we(?:'ve|\s+have)?\s+(?:now\s+|just\s+|finally\s+|also\s+)*(?:launched|released|shipped|added|built|introduced|rolled out|delivered|offer|provide)\s+(.+)$/i);
    return m && { kind: 'feature', feature: m[1] };
  },
  // "Introducing X", "Meet X", "New: X", "Now available: X"
  (t) => {
    const m = t.match(/^(?:introducing|announcing|meet|say hello to|new|now available|available now|available)\s*[:!–—-]?\s+(.+)$/i);
    return m && { kind: 'feature', feature: m[1] };
  },
  // "X has arrived", "X has been released", "X have landed"
  (t) => {
    const m = t.match(/^(.+?)\s+(has|have)\s+(?:now\s+|finally\s+)?(?:been\s+)?(?:arrived|launched|shipped|landed|added|released|rolled out)\b(.*)$/i);
    return m && { kind: 'feature', feature: m[1], plural: m[2].toLowerCase() === 'have', tail: m[3] };
  },
  // "X is coming soon" (already future, but still needs rewriting when cut)
  (t) => {
    const m = t.match(/^(.+?)\s+(is|are)\s+coming(?:\s+soon)?\b(.*)$/i);
    return m && { kind: 'feature', feature: m[1], plural: m[2].toLowerCase() === 'are', tail: m[3] };
  },
  // "X is (now) available on every plan", "X are now supported for your workspace"
  (t) => {
    const m = t.match(new RegExp(`^(.+?)\\s+(is|are)\\s+(?:now\\s+)?(?:${STATE_WORDS})\\b(.*)$`, 'i'));
    return m && { kind: 'feature', feature: m[1], plural: m[2].toLowerCase() === 'are', tail: m[3] };
  },
  // Headline style without a verb: "Dark mode now available"
  (t) => {
    const m = t.match(new RegExp(`^(.+?)\\s+now\\s+(?:${STATE_WORDS})\\b(.*)$`, 'i'));
    return m && { kind: 'feature', feature: m[1], tail: m[2] };
  },
  // "Dark mode ships", "X launches", "X ship" (time words already stripped)
  (t) => {
    const m = t.match(/^(.+?)\s+(?:now\s+)?(ships|launches|lands|arrives|ship|launch|land|arrive)$/i);
    return m && { kind: 'feature', feature: m[1], plural: !/s$/i.test(m[2]) };
  },
  // "Launchpad supports SSO", "Bulk import lets you ...", "Dashboards now support dark mode"
  (t) => {
    const m = t.match(KNOWN_VERB_RE) || t.match(/^(.+?)\s+now\s+(support|include|offer|provide|let|allow|enable|help|have)\s+(.+)$/i);
    if (!m) return null;
    const [first, ...more] = m[2].split(/\s+/); // "ships with" -> verb "ships", particle "with"
    return {
      kind: 'subjectVerb',
      subject: m[1],
      verb: baseVerb(first),
      particle: more.join(' '),
      plural: !/s$/i.test(first),
      rest: m[3]
    };
  },
  // "Two-factor authentication now protects every account"
  (t) => {
    const m = t.match(NOW_VERB_RE);
    if (!m || !/s$/i.test(m[2]) || /^(?:is|was|does|has)$/i.test(m[2])) return null;
    return { kind: 'subjectVerb', subject: m[1], verb: baseVerb(m[2]), particle: '', plural: false, rest: m[3] };
  },
  // Generic copula: "LAUNCH-7 is fixed", "Search is now faster" (at_risk only, see render)
  (t) => {
    const m = t.match(/^(.+?)\s+(is|are)\s+(?:now\s+)?(?!not\b)(.+)$/i);
    return m && { kind: 'copula', subject: m[1], plural: m[2].toLowerCase() === 'are', rest: m[3] };
  }
];

/** Try every rule in order; return the first parsed claim (or null). */
function parseOnce(text) {
  for (const rule of RULES) {
    const parsed = rule(text);
    if (parsed) return parsed;
  }
  return null;
}

/**
 * Parse a claim into a structured form. Lead-ins ending with a colon
 * ("Spring 2027 is here: you can now ...") are tried without the lead-in first.
 * The generic copula rule is NOT used for the part after the colon, so that
 * "New: X" style headlines fall back to the full sentence instead.
 */
export function parseClaim(text) {
  const t = normalise(text);
  if (!t) return null;
  const colon = t.match(/^[^:]{1,80}:\s+(.+)$/);
  if (colon) {
    const parsed = parseOnce(normalise(colon[1]));
    if (parsed && parsed.kind !== 'copula') return parsed;
  }
  return parseOnce(t);
}

/** Render a parsed claim for a status. Returns null if this kind can't be rendered. */
function render(p, status) {
  const cut = status === 'cut';
  switch (p.kind) {
    case 'ability':
      return cut
        ? `The ability to ${p.action} is not part of this release`
        : `Soon ${p.who} will be able to ${p.action}`;
    case 'support':
      return cut ? `Support for ${p.feature} is not part of this release` : `Support for ${p.feature} is coming soon`;
    case 'feature': {
      const be = (p.plural ?? isPluralFeature(p.feature)) ? 'are' : 'is';
      // For cut claims the availability tail ("on every plan") is dropped:
      // the feature is not coming at all, so "where" no longer matters.
      return cut ? `${p.feature} ${be} not part of this release` : `${p.feature} ${be} coming soon${tidyTail(p.tail)}`;
    }
    case 'subjectVerb': {
      const verbPhrase = [p.verb, p.particle, p.rest].filter(Boolean).join(' ');
      if (!cut) return `${p.subject} will soon ${verbPhrase}`;
      if (FEATURE_SUBJECT_VERBS.has(p.verb)) return `${p.subject} ${p.plural ? 'are' : 'is'} not part of this release`;
      return `${p.subject} will not ${verbPhrase} in this release`;
    }
    case 'copula':
      // "X is fixed" -> "X will soon be fixed" is safe for at-risk claims. For a
      // cut claim we can't know what part of the sentence is false, so we let
      // the caller fall back to "Remove this sentence".
      return cut ? null : `${p.subject} will soon be ${p.rest}`;
    default:
      return null;
  }
}

/**
 * Deterministic "safer" rewrite of a claim sentence for its current status.
 * - shipped:          unchanged (the sentence is true).
 * - at_risk/unknown:  "coming soon" phrasing.
 * - cut:              "not part of this release" phrasing (never claims it shipped).
 *
 * @param {string} claimText
 * @param {"shipped"|"at_risk"|"cut"} status
 * @returns {string}
 */
export function saferWording(claimText, status) {
  const text = String(claimText || '').trim();
  if (!text || status === 'shipped') return text;
  const cut = status === 'cut';

  // An at-risk sentence that is already hedged ("will", "coming soon") is fine as is.
  if (!cut && ALREADY_SAFE_RE.test(text)) return tidy(text);

  const parsed = parseClaim(text);
  const rendered = parsed ? render(parsed, status) : null;
  if (rendered) return tidy(rendered);

  // Last-resort fallbacks: we could not understand the sentence structure.
  const core = tidy(text).replace(/\.$/, '');
  return cut ? `Remove this sentence - "${core}" is not part of this release.` : `Coming soon: ${core}.`;
}
