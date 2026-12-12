/**
 * overrides.js - pure helpers for per-page writer overrides made in the byline:
 *   - "Not a claim": dismissed claims are hidden and excluded from scoring.
 *   - "Link ticket": a manual claim -> issue key link that overrides matching.
 *
 * Storage (Forge KVS, written by engine.js):
 *   dismissed-<pageId> -> [claimHash, ...]
 *   links-<pageId>     -> { [claimHash]: "ISSUE-KEY" }
 *
 * Claims are identified by a hash of their NORMALISED text (lowercase, no
 * punctuation, single spaces) so the id is stable across reloads and small
 * punctuation edits, unlike the positional c1/c2 ids.
 * No imports: unit tested with plain Node.
 */

/** Lowercase, strip punctuation/quotes and collapse whitespace. */
export function normaliseClaimText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Stable short hash of a claim's normalised text (32-bit FNV-1a, hex).
 * Not cryptographic - it only needs to be a deterministic identifier.
 */
export function claimHash(text) {
  const s = normaliseClaimText(text);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `h${h.toString(16).padStart(8, '0')}`;
}

/** Issue key format check (e.g. LAUNCH-3). Returns the upper-cased key or null. */
export function normaliseIssueKey(key) {
  const k = String(key || '').trim().toUpperCase();
  return /^[A-Z][A-Z0-9_]+-\d+$/.test(k) ? k : null;
}

/**
 * Split extracted claims into active and dismissed, attaching `hash` to each
 * and `manualKey` to claims the writer linked by hand.
 *
 * @param {{text:string}[]} claims
 * @param {{dismissed?:string[], links?:Object<string,string>}} overrides
 * @returns {{active:object[], dismissed:object[]}}
 */
export function applyOverrides(claims, overrides = {}) {
  const dismissedSet = new Set(overrides.dismissed || []);
  const links = overrides.links || {};
  const active = [];
  const dismissed = [];
  for (const claim of claims || []) {
    const hash = claimHash(claim.text);
    const withHash = { ...claim, hash, manualKey: links[hash] || null };
    (dismissedSet.has(hash) ? dismissed : active).push(withHash);
  }
  return { active, dismissed };
}

/** Return a new dismissed list with `hash` added (no duplicates). */
export function addDismissed(list, hash) {
  return Array.from(new Set([...(list || []), hash]));
}

/** Return a new dismissed list without `hash`. */
export function removeDismissed(list, hash) {
  return (list || []).filter((h) => h !== hash);
}
