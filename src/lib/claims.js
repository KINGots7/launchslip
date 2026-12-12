/**
 * claims.js - pure helpers that turn launch copy into "feature claims".
 *
 * This file deliberately has NO Forge imports so it can be unit tested with
 * plain Node (`npm test`) and reused anywhere (resolvers, Rovo actions, triggers).
 *
 * A "claim" is a sentence in the launch copy that promises a feature exists,
 * e.g. "You can now export reports to PDF." Tone sentences such as
 * "We're so excited to share this!" are not claims and are ignored.
 */

// Pure helper shared with the wording generator: strips leading/trailing emoji
// and decorative symbols ("🚀 Reports load 3x faster." -> "Reports load 3x faster.").
import { stripDecorations } from './wording.js';

// Matches Jira issue keys such as ABC-12 or LAUNCH-7.
const ISSUE_KEY_RE = /\b[A-Z][A-Z0-9_]+-\d+\b/g;

// Words/phrases that usually signal a feature claim in launch copy.
const CLAIM_SIGNALS = [
  /\bnow\b/i,
  /\bsupports?\b/i,
  /\bsupporting\b/i,
  /\byou can\b/i,
  /\bavailable\b/i,
  /\bintroduc(e|es|ing)\b/i,
  /\bnew\b/i,
  /\blaunch(es|ed|ing)?\b/i,
  /\bships?\b/i,
  /\blets? you\b/i,
  /\bwith\b/i,
  /\badd(s|ed)?\b/i,
  // Performance / effort claims are feature claims too: "Reports load 3x faster",
  // "40% faster sync", "Export to PDF in one click", "Search results appear instantly".
  /\b\d+(\.\d+)?\s?(x|times)\s+(faster|quicker|smaller|cheaper)\b/i,
  /\b\d+(\.\d+)?\s?%\s+(faster|quicker|smaller|cheaper|less|more)\b/i,
  /\b(in )?(one|a single|1)[- ]click\b/i,
  /\binstant(ly)?\b/i
];

// Performance metrics that keep a sentence a claim even if it also sounds like
// marketing ("The fastest way to export: 3x faster PDFs").
const PERFORMANCE_SIGNALS = CLAIM_SIGNALS.slice(-4);

// Phrases that mark tone / opinion / sign-off sentences we never treat as claims.
const TONE_SIGNALS = [
  /\bwe('re| are) (so |really |very )?(excited|thrilled|proud|delighted|happy)\b/i,
  /\bthank(s| you)\b/i,
  /\bstay tuned\b/i,
  /\bwe love\b/i,
  /\bwe can'?t wait\b/i,
  /\bhappy (launching|shipping)\b/i,
  // Partnership / announcement / marketing fluff - promises no concrete feature.
  /\b(we('ve| have)? )?(partnered|teamed up|joined forces|collaborated)\b/i,
  /\b(thrilled|proud|excited|delighted)\b/i,
  /\b(we|you('ll)?|teams?|customers?) (love|adore)\b/i,
  /^(the|our|a|your) (best|fastest|easiest|simplest|smartest|most \w+) way to\b/i
];

// Common English words that carry no meaning for matching against Jira summaries.
const STOPWORDS = new Set(
  (
    'a an and are as at be been but by can could did do does for from has have how i in into is it its ' +
    'just let lets me more most my new now of on or our out over own so some such than that the their them ' +
    'then there these they this those to too up us use using very was we were what when where which while ' +
    'who will with within without you your yours also all any every each get gets got make makes made ' +
    'available introducing introduce introduces support supports supporting launch launches launched ' +
    'ship ships shipped shipping today finally feature features release released able allow allows ' +
    'want need way ways one two first across like even better faster easier easy simply ' +
    // Release-naming words, so a title like "Launch: Spring 2027 release" is not a claim.
    'spring summer autumn fall winter q1 q2 q3 q4 edition update updates here'
  ).split(/\s+/)
);

/**
 * Small synonym map: concept -> phrases that mean the same thing in launch
 * copy or Jira summaries. Used by conceptsIn()/synonymTermsFor() and confidence().
 * Phrases are matched case-insensitively on word boundaries.
 */
export const SYNONYMS = {
  sso: ['sso', 'single sign-on', 'single sign on', 'sign in with', 'sign-in with', 'log in with', 'login with', 'company account', 'okta', 'saml'],
  '2fa': ['2fa', 'two-factor', 'two factor', 'mfa', 'multi-factor', 'multi factor'],
  'pdf export': ['pdf export', 'export to pdf', 'export reports to pdf', 'pdf'],
  'dark mode': ['dark mode', 'dark theme', 'night mode'],
  'csv import': ['csv import', 'bulk import', 'import csv', 'csv'],
  notifications: ['notifications', 'notification', 'alerts', 'alert']
};

// Concept -> set of stemmed words used in its phrases (e.g. sso -> single, sign, sso, okta ...).
const SYNONYM_VOCAB = Object.fromEntries(
  Object.entries(SYNONYMS).map(([concept, phrases]) => [
    concept,
    Array.from(new Set(phrases.flatMap((p) => p.toLowerCase().split(/[\s-]+/)).filter((w) => w.length > 1 && !STOPWORDS.has(w)).map(stem)))
  ])
);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Concepts from SYNONYMS mentioned in a piece of text, e.g. ["sso"]. */
export function conceptsIn(text) {
  const t = String(text || '').toLowerCase();
  return Object.keys(SYNONYMS).filter((concept) =>
    SYNONYMS[concept].some((p) => new RegExp(`(^|[^a-z0-9])${escapeRe(p)}($|[^a-z0-9])`).test(t))
  );
}

/**
 * Extra Jira search terms for a claim: the first (canonical) phrase of each
 * concept the claim mentions, so "company account" also searches for "sso".
 */
export function synonymTermsFor(text) {
  return conceptsIn(text).map((c) => SYNONYMS[c][0]);
}

/**
 * Convert Confluence "storage format" (XHTML-ish) into plain text chunks.
 * Each paragraph / list item / heading / table cell becomes its own chunk so
 * sentences never accidentally run together across block boundaries.
 *
 * @param {string} html - Confluence storage format body.
 * @returns {string[]} non-empty text chunks in document order.
 */
export function storageToChunks(html) {
  if (!html) return [];
  let text = String(html)
    // Drop macros' parameter blocks and CDATA wrappers but keep their inner text.
    // Jira issue macros render as the issue key on the page, so keep the key
    // in the text: "Dark mode is here <jira macro LAUNCH-3>" -> "Dark mode is here LAUNCH-3".
    .replace(/<ac:structured-macro\b[^>]*ac:name="jira"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi, (whole, inner) => {
      const m = inner.match(/<ac:parameter[^>]*ac:name="key"[^>]*>\s*([A-Z][A-Z0-9_]+-\d+)\s*<\/ac:parameter>/i);
      return m ? ` ${m[1].toUpperCase()} ` : ' ';
    })
    .replace(/<ac:parameter[^>]*>[\s\S]*?<\/ac:parameter>/gi, ' ')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    // Block-level boundaries become a sentinel newline.
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/?(p|li|h[1-6]|tr|td|th|div|blockquote|ul|ol|table)[^>]*>/gi, '\n')
    // Strip any remaining tags (inline formatting, links, etc).
    .replace(/<[^>]+>/g, '');
  text = decodeEntities(text);
  return text
    .split(/\n+/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/** Decode the handful of HTML entities that commonly appear in storage format. */
function decodeEntities(s) {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;|&rsquo;|&lsquo;/g, "'")
    .replace(/&ldquo;|&rdquo;/g, '"')
    .replace(/&mdash;|&ndash;/g, '-')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

/**
 * Split a chunk of text into sentences. Simple, deterministic rule:
 * split after ".", "!" or "?" when followed by whitespace.
 */
export function splitSentences(text) {
  return String(text || '')
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Return all explicit Jira issue keys mentioned in a piece of text. */
export function issueKeysIn(text) {
  return Array.from(new Set(String(text || '').match(ISSUE_KEY_RE) || []));
}

/**
 * Decide whether a single sentence is a feature claim.
 * - Questions and tone/opinion sentences are never claims.
 * - Sentences with an explicit issue key always are.
 * - Otherwise a claim signal word must be present and at least one keyword.
 */
export function isClaim(sentence) {
  const s = String(sentence || '').trim();
  if (!s || s.endsWith('?')) return false;
  if (issueKeysIn(s).length > 0) return true;
  // Tone / fluff never counts, unless it also states a measurable performance
  // claim (which must be backed by a ticket like any other feature).
  if (TONE_SIGNALS.some((re) => re.test(s)) && !PERFORMANCE_SIGNALS.some((re) => re.test(s))) return false;
  if (!CLAIM_SIGNALS.some((re) => re.test(s))) return false;
  return keywordsFor(s).length > 0;
}

/**
 * Extract feature claims from a page.
 *
 * @param {string} title - page title (its sentences are headline claims).
 * @param {string} bodyStorage - Confluence storage-format body (HTML is fine; plain text also works).
 * @returns {{id:string, text:string, headline:boolean}[]}
 */
export function extractClaims(title, bodyStorage) {
  const claims = [];
  const seen = new Set();

  const push = (rawText, headline) => {
    // Emoji/symbols around a sentence are decoration, not part of the claim.
    const text = stripDecorations(rawText);
    if (!text) return;
    const norm = text.toLowerCase();
    if (seen.has(norm) || !isClaim(text)) return;
    seen.add(norm);
    claims.push({ id: `c${claims.length + 1}`, text, headline });
  };

  // Title sentences are headline claims.
  for (const sentence of splitSentences(title)) push(sentence, true);

  // First paragraph (first chunk) is also "headline" copy.
  const chunks = storageToChunks(bodyStorage);
  chunks.forEach((chunk, index) => {
    for (const sentence of splitSentences(chunk)) push(sentence, index === 0);
  });
  return claims;
}

/**
 * Lowercase keywords for matching: punctuation removed, stopwords removed,
 * very short tokens dropped, de-duplicated, order preserved.
 */
export function keywordsFor(text) {
  const withoutKeys = String(text || '').replace(ISSUE_KEY_RE, ' ');
  const tokens = withoutKeys
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/[\s-]+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t) && !/^\d+$/.test(t));
  return Array.from(new Set(tokens));
}

/**
 * Light stemming so simple plural / tense variants compare equal, e.g.
 * "exports"/"export", "notifications"/"notification", "supported"/"support",
 * "changes"/"changed"/"change", "shipping"/"shipped"/"ship".
 * Deliberately crude (not a full Porter stemmer): both sides of a comparison go
 * through the same function, so it only needs to be consistent, not "correct".
 * Exported for unit tests.
 */
export function stem(word) {
  let w = String(word || '').toLowerCase();
  // Leave short words alone ("is", "sso", "bus") - stripping would destroy them.
  if (w.length <= 3) return w;
  if (w.endsWith('ies') && w.length > 4) w = w.slice(0, -3) + 'y';
  else if (w.endsWith('ing') && w.length > 5) w = w.slice(0, -3);
  else if (w.endsWith('ed') && w.length > 4) w = w.slice(0, -2);
  else if (/(ss|x|z|ch|sh)es$/.test(w)) w = w.slice(0, -2);
  else if (w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
  // Collapse a doubled final consonant left by -ed/-ing ("shipp" -> "ship").
  w = w.replace(/([b-df-hj-np-tv-z])\1$/, '$1');
  // Drop a trailing silent "e" so "change" and "chang(ed)" agree.
  if (w.length > 3 && w.endsWith('e')) w = w.slice(0, -1);
  return w;
}

/**
 * How confident are we that `issueSummary` is the ticket behind `claimText`?
 * - Explicit issue key in the claim that matches `issueKey` -> 1.
 * - Otherwise the share of the issue summary's keywords that appear in the claim
 *   (so a short, specific summary fully mentioned in the claim scores 1).
 *
 * @param {string} claimText
 * @param {string} issueSummary
 * @param {string} [issueKey] - optional; enables the explicit-key shortcut.
 * @returns {number} value in [0, 1], rounded to 2 decimals.
 */
export function confidence(claimText, issueSummary, issueKey) {
  const keys = issueKeysIn(claimText);
  if (issueKey && keys.includes(issueKey)) return 1;
  // Without a key to compare against, any explicit key in the sentence is decisive.
  if (!issueKey && keys.length > 0) return 1;

  const claimStems = new Set(keywordsFor(claimText).map(stem));
  const summaryStems = Array.from(new Set(keywordsFor(issueSummary).map(stem)));
  if (claimStems.size === 0 || summaryStems.length === 0) return 0;

  // Synonyms: when claim and summary talk about the same concept ("sign in with
  // your company account" vs "Single sign-on (SSO) with Okta"), every summary
  // word that belongs to that concept's vocabulary counts as a hit.
  const shared = conceptsIn(claimText).filter((c) => conceptsIn(issueSummary).includes(c));
  const conceptVocab = new Set(shared.flatMap((c) => SYNONYM_VOCAB[c]));
  const hits = summaryStems.filter((w) => claimStems.has(w) || conceptVocab.has(w)).length;
  return Math.round((hits / summaryStems.length) * 100) / 100;
}
