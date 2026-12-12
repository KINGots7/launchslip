/**
 * demoReset.js - PURE helpers for the demo-reset web trigger (src/reset.js).
 *
 * Nothing in here talks to Forge or the network, so every function can be unit
 * tested with plain Node (see tests/demoReset.test.mjs).
 *
 *  - checkResetSecret: constant-time shared-secret check (fails closed).
 *  - isValidIssueKey / isValidPageId: strict input validation.
 *  - adfText: flatten Atlassian Document Format (Jira comment bodies) to text.
 *  - selectAppComments: pick ONLY the comments the app itself wrote that
 *    mention "Launchslip" - the only comments the trigger may ever delete.
 *  - firstValue: read one value from Forge's { name: [values] } maps.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

/** Marker every Launchslip Jira comment contains (extra deletion safety). */
export const LAUNCHSLIP_MARKER = 'Launchslip';

const ISSUE_KEY_RE = /^[A-Z][A-Z0-9]+-\d+$/;
const PAGE_ID_RE = /^\d+$/;

/** True for a Jira issue key such as "LAUNCH-2" (upper case project key). */
export function isValidIssueKey(value) {
  return typeof value === 'string' && ISSUE_KEY_RE.test(value);
}

/** True for a numeric Confluence page id such as "123456". */
export function isValidPageId(value) {
  return typeof value === 'string' && PAGE_ID_RE.test(value);
}

/**
 * Compare the secret sent by the caller with the configured one.
 *
 * Both values are hashed with SHA-256 first so the buffers handed to
 * timingSafeEqual always have the same length (timingSafeEqual throws on
 * different lengths, and an early length check would leak the secret length).
 *
 * Fails CLOSED: returns false when the configured secret is missing or empty
 * (so an unconfigured install can never be reset), or when the caller sent
 * nothing.
 *
 * @param {string|undefined} provided - value of the x-reset-secret header
 * @param {string|undefined} expected - process.env.LAUNCHSLIP_RESET_SECRET
 * @returns {boolean}
 */
export function checkResetSecret(provided, expected) {
  if (typeof expected !== 'string' || expected.length === 0) return false;
  if (typeof provided !== 'string' || provided.length === 0) return false;
  const a = createHash('sha256').update(provided, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

/**
 * Forge web triggers pass headers and query parameters as objects whose values
 * are ARRAYS of strings (e.g. { 'x-reset-secret': ['abc'] }). Return the first
 * value, tolerating a plain string too. Header names arrive lower-cased.
 */
export function firstValue(map, name) {
  const raw = map?.[name];
  if (Array.isArray(raw)) return typeof raw[0] === 'string' ? raw[0] : undefined;
  return typeof raw === 'string' ? raw : undefined;
}

/** Collect all text nodes from an Atlassian Document Format (ADF) tree. */
export function adfText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  const own = typeof node.text === 'string' ? node.text : '';
  return own + (Array.isArray(node.content) ? node.content.map(adfText).join(' ') : '');
}

/**
 * From a list of Jira comments, return the ids the reset may delete: comments
 * whose author is the app's OWN account AND whose text mentions "Launchslip".
 * Comments by anyone else are never selected, whatever they say.
 *
 * @param {Array<object>} comments - Jira comment objects ({ id, author, body })
 * @param {string} appAccountId - accountId from GET /rest/api/3/myself (asApp)
 * @returns {string[]} comment ids
 */
export function selectAppComments(comments, appAccountId) {
  // Without a known app accountId we cannot prove authorship: select nothing.
  if (typeof appAccountId !== 'string' || appAccountId.length === 0) return [];
  return (Array.isArray(comments) ? comments : [])
    .filter((c) => c && c.author?.accountId === appAccountId)
    .filter((c) => adfText(c.body).includes(LAUNCHSLIP_MARKER))
    .map((c) => String(c.id));
}

/** Size of a stored override value (array length or number of object keys). */
export function overrideCount(value) {
  if (Array.isArray(value)) return value.length;
  if (value && typeof value === 'object') return Object.keys(value).length;
  return 0;
}
