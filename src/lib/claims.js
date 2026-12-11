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
  /\badd(s|ed)?\b/i
];

// Phrases that mark tone / opinion / sign-off sentences we never treat as claims.
const TONE_SIGNALS = [
  /\bwe('re| are) (so |really |very )?(excited|thrilled|proud|delighted|happy)\b/i,
  /\bthank(s| you)\b/i,
  /\bstay tuned\b/i,
  /\bwe love\b/i,
  /\bwe can'?t wait\b/i,
  /\bhappy (launching|shipping)\b/i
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
  if (TONE_SIGNALS.some((re) => re.test(s))) return false;
  if (issueKeysIn(s).length > 0) return true;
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

  const push = (text, headline) => {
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
  const hits = summaryStems.filter((w) => claimStems.has(w)).length;
  return Math.round((hits / summaryStems.length) * 100) / 100;
}
