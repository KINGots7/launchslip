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
 *   Comments written BY THE APP usually cannot be deleted with a user token
 *   (Jira answers 400/403); that is not fatal - the next step handles them.
 * - Web trigger (src/reset.js, runs as the app): deletes the app's own
 *   Launchslip comments on the issue and clears the page's "Not a claim" /
 *   "Link ticket" overrides in KVS, then prints the overrides state to verify.
 *   The sign-off snapshot is kept.
 *
 * Web trigger URL: env LAUNCHSLIP_RESET_URL, else resolved with
 *   forge webtrigger create -f reset -s <site host> -p confluence -e production
 * Web trigger secret: env LAUNCHSLIP_RESET_SECRET, else the gitignored file
 *   .reset-secret in the repo root. Sent as the x-reset-secret header.
 *
 * Node 20+ (global fetch). Uses SITE, ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN
 * with Basic auth via ./atlassian.mjs. Neither the token nor the reset secret
 * is ever printed.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { call, BASE } from './atlassian.mjs';

const execFileAsync = promisify(execFile);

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
  let skipped = 0;
  for (const id of toDelete) {
    const d = await call('DELETE', `/rest/api/3/issue/${key}/comment/${encodeURIComponent(id)}`);
    if (d.ok) deleted += 1;
    // 400/403: typically a comment written by the app, which this user token
    // may not delete. Not fatal - the web trigger (runs as the app) handles it.
    else if (d.status === 400 || d.status === 403) skipped += 1;
    else console.error(`  could not delete comment ${id} -> ${d.status}: ${JSON.stringify(d.data)}`);
  }
  console.log(`Jira issue ${issueKey}: ${deleted} Launchslip comment(s) deleted (of ${total} comments).`);
  if (skipped) console.log(`  note: ${skipped} comment(s) not deletable with your token (app-authored); the web trigger step will handle them.`);
}

/* ------------------------------------------------------------------ */
/* Web trigger step                                                    */
/* ------------------------------------------------------------------ */

/** Web trigger URL: LAUNCHSLIP_RESET_URL, else ask the Forge CLI. Null if unavailable. */
async function resolveTriggerUrl() {
  if (process.env.LAUNCHSLIP_RESET_URL) return process.env.LAUNCHSLIP_RESET_URL.trim();
  const site = new URL(BASE).host;
  const args = ['webtrigger', 'create', '-f', 'reset', '-s', site, '-p', 'confluence', '-e', 'production', '--non-interactive'];
  try {
    const { stdout, stderr } = await execFileAsync('forge', args, { timeout: 120000 });
    // Strip ANSI colour codes, then take the first https URL in the output.
    const out = `${stdout}\n${stderr}`.replace(/\x1b\[[0-9;]*m/g, '');
    const match = out.match(/https:\/\/[^\s'"<>]+/);
    return match ? match[0] : null;
  } catch (err) {
    console.error(`  forge webtrigger create failed: ${String(err.message || err).split('\n')[0]}`);
    return null;
  }
}

/** Reset secret: LAUNCHSLIP_RESET_SECRET, else ./.reset-secret (trimmed). Null if unavailable. */
async function resolveSecret() {
  const fromEnv = (process.env.LAUNCHSLIP_RESET_SECRET || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const fromFile = (await readFile(new URL('../.reset-secret', import.meta.url), 'utf8')).trim();
    return fromFile || null;
  } catch {
    return null;
  }
}

/** Call the web trigger with the given query parameters. Returns { status, data }. */
async function callTrigger(baseUrl, secret, params) {
  const url = new URL(baseUrl);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, { method: 'POST', headers: { 'x-reset-secret': secret, Accept: 'application/json' } });
  const text = await res.text();
  let data = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // keep raw text
  }
  return { status: res.status, data };
}

/** Delete the app's own comments and clear page overrides via the web trigger, then verify. */
async function resetViaTrigger() {
  const secret = await resolveSecret();
  if (!secret) {
    console.log('Web trigger: skipped - set LAUNCHSLIP_RESET_SECRET or create .reset-secret (same value as the Forge variable).');
    return;
  }
  const url = await resolveTriggerUrl();
  if (!url) {
    console.log('Web trigger: skipped - set LAUNCHSLIP_RESET_URL (from "forge webtrigger create -f reset ...").');
    return;
  }

  const r = await callTrigger(url, secret, { issueKey, pageId });
  if (r.status !== 200) {
    console.error(`Web trigger reset -> ${r.status}: ${JSON.stringify(r.data)}`);
    process.exitCode = 1;
    return;
  }
  const { issue, page } = r.data;
  const failed = issue.failed?.length ? `, ${issue.failed.length} failed` : '';
  console.log(`Web trigger: ${issue.deleted} app comment(s) deleted on ${issueKey}${failed}; cleared ${page.dismissedCleared} dismissed + ${page.linksCleared} linked override(s) on page ${pageId}.`);

  const s = await callTrigger(url, secret, { issueKey, pageId, status: '1' });
  if (s.status !== 200) {
    console.error(`Web trigger status -> ${s.status}: ${JSON.stringify(s.data)}`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `Status: dismissed=${JSON.stringify(s.data.page.dismissed)} links=${JSON.stringify(s.data.page.links)} ` +
      `appCommentsRemaining=${s.data.issue.appCommentsRemaining} (sign-off snapshot kept)`
  );
}

async function main() {
  await resetConfluence();
  // A Jira failure must not stop the web trigger step, which runs as the app.
  try {
    await resetJira();
  } catch (err) {
    console.error(`Jira step failed (continuing): ${err.message}`);
  }
  await resetViaTrigger();
}

main().catch((err) => {
  console.error('Reset failed:', err.message);
  process.exit(1);
});
