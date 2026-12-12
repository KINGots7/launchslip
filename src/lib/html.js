/**
 * html.js - pure HTML helpers (no Forge imports, unit-testable).
 */

/** Escape text so it can be embedded safely in Confluence storage-format HTML. */
export function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
