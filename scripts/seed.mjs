#!/usr/bin/env node
/**
 * Seed a demo site for Launchslip.
 *
 *   SITE=https://your-site.atlassian.net ATLASSIAN_EMAIL=you@example.com \
 *   ATLASSIAN_API_TOKEN=... node scripts/seed.mjs
 *
 * Creates (or reuses) Jira project LAUNCH with ~12 feature issues in mixed
 * statuses, and a Confluence launch page making claims about them.
 */
import { BASE, call, must, transitionsFor, doTransition } from './atlassian.mjs';

const PROJECT_KEY = 'LAUNCH';
const PAGE_TITLE = 'Launch: Spring 2027 release';

// Feature tickets and the status each should end up in.
const ISSUES = [
  ['Export reports to PDF', 'done'],
  ['Single sign-on (SSO) with Okta', 'done'],
  ['Dark mode for dashboards', 'done'],
  ['Bulk CSV import', 'progress'],
  ['Slack notifications', 'done'],
  ['Two-factor authentication', 'done'],
  ['Offline mode for mobile app', 'todo'],
  ['Custom domains', 'progress'],
  ['AI summaries for weekly reports', 'progress'],
  ['Audit log export', 'done'],
  ['Public API rate limit increase', 'todo'],
  ['Team templates library', 'todo']
];

// Launch copy: headline claims in the first paragraph, body claims in a list, and tone sentences.
const PAGE_BODY = `
<p>Spring 2027 is here: you can now export reports to PDF. Single sign-on (SSO) with Okta is now available on every plan.</p>
<p>We're so excited to finally share this with you!</p>
<h2>What's new</h2>
<ul>
  <li>Dark mode for dashboards is now available.</li>
  <li>Bulk CSV import lets you bring in thousands of records at once.</li>
  <li>You can now get Slack notifications when a report changes.</li>
  <li>Two-factor authentication now protects every account.</li>
  <li>Custom domains are now supported for your workspace.</li>
  <li>AI summaries for weekly reports are now available.</li>
  <li>The mobile app now supports offline mode.</li>
  <li>You can export the audit log with one click.</li>
</ul>
<p>Thank you to all our beta testers. Stay tuned for more! Have questions? Talk to us.</p>
`;

/** Create the Jira project, or reuse it if it already exists. */
async function ensureProject(accountId) {
  const existing = await call('GET', `/rest/api/3/project/${PROJECT_KEY}`);
  if (existing.ok) {
    console.log(`Reusing project ${PROJECT_KEY}`);
    return existing.data;
  }
  for (const template of ['com.pyxis.greenhopper.jira:gh-simplified-kanban-classic', 'com.pyxis.greenhopper.jira:gh-simplified-scrum-classic']) {
    const r = await call('POST', '/rest/api/3/project', {
      key: PROJECT_KEY,
      name: 'Launch Demo',
      projectTypeKey: 'software',
      projectTemplateKey: template,
      leadAccountId: accountId
    });
    if (r.ok) {
      console.log(`Created project ${PROJECT_KEY} (${template})`);
      return must('GET', `/rest/api/3/project/${PROJECT_KEY}`);
    }
    console.error(`Project create with ${template} failed (${r.status}):`, JSON.stringify(r.data));
  }
  throw new Error('Could not create project LAUNCH');
}

/** Move an issue towards a target: "done" | "progress" | "todo". */
async function moveTo(key, target) {
  if (target === 'todo') return;
  const transitions = await transitionsFor(key);
  const pick =
    target === 'done'
      ? transitions.find((t) => /^done$/i.test(t.to?.name)) || transitions.find((t) => t.to?.statusCategory?.key === 'done')
      : transitions.find((t) => /in progress/i.test(t.to?.name)) || transitions.find((t) => t.to?.statusCategory?.key === 'indeterminate');
  if (!pick) {
    console.error(`  No ${target} transition for ${key}; available: ${transitions.map((t) => t.to?.name).join(', ')}`);
    return;
  }
  const r = await doTransition(key, pick.id);
  if (!r.ok) console.error(`  Transition ${key} -> ${pick.to?.name} failed (${r.status}):`, JSON.stringify(r.data));
}

async function seedJira(project) {
  const found = await must('POST', '/rest/api/3/search/jql', {
    jql: `project = ${PROJECT_KEY} ORDER BY key ASC`,
    maxResults: 50,
    fields: ['summary', 'status']
  });
  if ((found.issues || []).length >= 8) {
    console.log(`Project already has ${found.issues.length} issues; skipping issue creation.`);
    return found.issues;
  }

  const types = project.issueTypes || [];
  const type = types.find((t) => /^task$/i.test(t.name) && !t.subtask) || types.find((t) => !t.subtask);
  if (!type) throw new Error('No usable issue type in project');

  for (const [summary, target] of ISSUES) {
    const created = await must('POST', '/rest/api/3/issue', {
      fields: { project: { key: PROJECT_KEY }, issuetype: { id: type.id }, summary }
    });
    await moveTo(created.key, target);
    console.log(`  ${created.key} ${summary}`);
  }
  const after = await must('POST', '/rest/api/3/search/jql', {
    jql: `project = ${PROJECT_KEY} ORDER BY key ASC`,
    maxResults: 50,
    fields: ['summary', 'status']
  });
  return after.issues || [];
}

/** First global space, or create space LAUNCH. */
async function ensureSpace() {
  const list = await must('GET', '/wiki/api/v2/spaces?type=global&limit=1');
  if (list.results?.length) return list.results[0];
  const r = await call('POST', '/wiki/rest/api/space', { key: 'LAUNCH', name: 'Launch Demo' });
  if (!r.ok) throw new Error(`Space create failed (${r.status}): ${JSON.stringify(r.data)}`);
  const again = await must('GET', '/wiki/api/v2/spaces?keys=LAUNCH');
  return again.results[0];
}

async function ensurePage(space) {
  const existing = await must('GET', `/wiki/api/v2/pages?space-id=${space.id}&title=${encodeURIComponent(PAGE_TITLE)}`);
  if (existing.results?.length) {
    console.log('Reusing existing launch page');
    return existing.results[0];
  }
  return must('POST', '/wiki/api/v2/pages', {
    spaceId: space.id,
    status: 'current',
    title: PAGE_TITLE,
    body: { representation: 'storage', value: PAGE_BODY.trim() }
  });
}

async function main() {
  const me = await must('GET', '/rest/api/3/myself');
  console.log(`Seeding ${BASE} as accountId ${me.accountId}`);

  const project = await ensureProject(me.accountId);
  const issues = await seedJira(project);
  console.log(`\nProject ${PROJECT_KEY}:`);
  for (const i of issues) console.log(`  ${i.key.padEnd(10)} ${String(i.fields.status?.name).padEnd(14)} ${i.fields.summary}`);

  const space = await ensureSpace();
  const page = await ensurePage(space);
  console.log(`\nConfluence space: ${space.key} (${space.id})`);
  console.log(`Page id: ${page.id}`);
  console.log(`Page URL: ${BASE}/wiki${page._links?.webui || `/spaces/${space.key}/pages/${page.id}`}`);
}

main().catch((err) => {
  console.error('Seed failed:', err.message);
  process.exit(1);
});
