#!/usr/bin/env node
/**
 * Reset the Launchslip demo by deleting old Launchslip comments.
 *
 *   node scripts/reset.mjs <PAGE_ID> <ISSUE_KEY>
 *   node scripts/reset.mjs 123456 LAUNCH-2
 *
 * - Confluence: deletes footer comments on the page whose storage body contains
 *   "Launchslip slip alert" or "Not ready to publish".
 * - Jira: deletes comments on the issue whose text contains "Launchslip".
 *
 * Node 20+ (global fetch). Uses SITE, ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN
 * with Basic auth via ./atlassian.mjs. The token is never printed.
 */
import { call, BASE } from './atlassian.mjs';

const [pageId, issueKey] = process.argv.slice(2);
if (!pageId || !issueKey) {
  console.error('Usage: node scripts/reset.mjs <PAGE_ID> <ISSUE_KEY>');
  process.exit(1);
}

const CONFLUENCE_MARKERS = ['Launchslip slip alert', 'Not ready to publish'];

/** Collect all text nodes from an Atlassian Document Format (ADF) tree. */
function adfText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  const own = typeof node.text === 'string' ? node.text : '';
  return own + (Array.isArray(node.content) ? node.content.map(adfText).join(' ') : '');
}

/** Delete Launchslip footer comments on the page (follows cursor pagination). */
async function resetConfluence() {
  let path = `/wiki/api/v2/pages/${encodeURIComponent(pageId)}/footer-comments?body-format=storage&limit=100`;
  let deleted = 0;
  let seen = 0;
  while (path) {
    const r = await call('GET', path);
    if (!r.ok) throw new Error(`GET footer comments -> ${r.status}: ${JSON.stringify(r.data)}`);
    for (const c of r.data?.results || []) {
      seen += 1;
      const body = c.body?.storage?.value || '';
      if (!CONFLUENCE_MARKERS.some((m) => body.includes(m))) continue;
      const d = await call('DELETE', `/wiki/api/v2/footer-comments/${encodeURIComponent(c.id)}`);
      if (d.ok) deleted += 1;
      else console.error(`  could not delete footer comment ${c.id} -> ${d.status}: ${JSON.stringify(d.data)}`);
    }
    // _links.next is a site-relative path such as "/wiki/api/v2/pages/..?cursor=..".
    const next = r.data?._links?.next;
    path = next ? next.replace(BASE, '') : null;
  }
  console.log(`Confluence page ${pageId}: ${deleted} Launchslip comment(s) deleted (of ${seen} footer comments).`);
}

/** Delete Launchslip comments on the Jira issue (offset pagination). */
async function resetJira() {
  const key = encodeURIComponent(issueKey);
  const toDelete = [];
  let startAt = 0;
  let total = 0;
  for (;;) {
    const r = await call('GET', `/rest/api/3/issue/${key}/comment?startAt=${startAt}&maxResults=100`);
    if (!r.ok) throw new Error(`GET comments -> ${r.status}: ${JSON.stringify(r.data)}`);
    const comments = r.data?.comments || [];
    total = r.data?.total ?? comments.length;
    for (const c of comments) if (adfText(c.body).includes('Launchslip')) toDelete.push(c.id);
    startAt += comments.length;
    if (comments.length === 0 || startAt >= total) break;
  }
  // Delete after listing so pagination offsets don't shift under us.
  let deleted = 0;
  for (const id of toDelete) {
    const d = await call('DELETE', `/rest/api/3/issue/${key}/comment/${encodeURIComponent(id)}`);
    if (d.ok) deleted += 1;
    else console.error(`  could not delete comment ${id} -> ${d.status}: ${JSON.stringify(d.data)}`);
  }
  console.log(`Jira issue ${issueKey}: ${deleted} Launchslip comment(s) deleted (of ${total} comments).`);
}

async function main() {
  await resetConfluence();
  await resetJira();
}

main().catch((err) => {
  console.error('Reset failed:', err.message);
  process.exit(1);
});
