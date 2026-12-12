#!/usr/bin/env node
/**
 * Best effort: add a "Won't Do" status (category Done) to the Jira project LAUNCH
 * so the demo can mark a claim as Cut.
 *
 *   node scripts/ensure-wontdo.mjs [PROJECT_KEY]
 *
 * Steps (each HTTP status/body is printed; the token never is):
 *  1. GET the project to learn its id and style (classic = company-managed,
 *     next-gen = team-managed).
 *  2. Create the status with the bulk statuses API - GLOBAL scope for
 *     company-managed, PROJECT scope for team-managed. Skipped if it exists.
 *  3. Find the project's workflow and try to add the status plus a global
 *     "any status -> Won't Do" transition via the workflow update API.
 *
 * Idempotent: re-running detects the existing status/transition. If a step
 * fails, the fallback is the UI: Board settings > Columns and statuses.
 * Uses SITE, ATLASSIAN_EMAIL, ATLASSIAN_API_TOKEN (see ./atlassian.mjs).
 */
import { call } from './atlassian.mjs';

const PROJECT = process.argv[2] || 'LAUNCH';
const NAME = "Won't Do";

/** Print a step result without dumping huge bodies. */
function show(step, r) {
  const body = typeof r.data === 'string' ? r.data : JSON.stringify(r.data);
  console.log(`${step} -> HTTP ${r.status}${r.ok ? '' : `: ${String(body).slice(0, 600)}`}`);
}

function giveUp(reason) {
  console.log(`\n✗ Could not finish automatically: ${reason}`);
  console.log(`  Add it in the UI: ${PROJECT} board > Board settings > Columns and statuses > add status "${NAME}" to the Done column.`);
  process.exit(2);
}

async function main() {
  // 1. Project details.
  const p = await call('GET', `/rest/api/3/project/${encodeURIComponent(PROJECT)}`);
  show(`GET project ${PROJECT}`, p);
  if (!p.ok) giveUp('project not readable');
  const projectId = p.data.id;
  const teamManaged = p.data.style === 'next-gen' || p.data.simplified === true;
  console.log(`Project id ${projectId}, style ${p.data.style} (${teamManaged ? 'team-managed' : 'company-managed'})`);

  // 2. Find or create the status in the right scope.
  const search = await call('GET', `/rest/api/3/statuses/search?projectId=${projectId}&searchString=${encodeURIComponent(NAME)}`);
  show('Search existing status', search);
  let status = (search.data?.values || []).find((s) => s.name.toLowerCase() === NAME.toLowerCase());
  if (!status) {
    const scope = teamManaged ? { type: 'PROJECT', project: { id: projectId } } : { type: 'GLOBAL' };
    const created = await call('POST', '/rest/api/3/statuses', { scope, statuses: [{ name: NAME, statusCategory: 'DONE' }] });
    show(`Create status (${scope.type} scope)`, created);
    if (!created.ok) giveUp('status creation was rejected');
    status = created.data?.[0];
  }
  console.log(`Status "${NAME}" id ${status.id}`);

  // 3. Add it to the project's workflow (workflow update API).
  // The bulk read API needs workflow names; find them via the project's workflow scheme.
  const usage = await call('GET', `/rest/api/3/workflowscheme/project?projectId=${projectId}`);
  show('GET workflow scheme for project', usage);
  const schemeMappings = usage.data?.values?.[0]?.workflowScheme;
  const workflowNames = [
    ...new Set([schemeMappings?.defaultWorkflow, ...Object.values(schemeMappings?.issueTypeMappings || {})].filter(Boolean))
  ];
  if (workflowNames.length === 0) giveUp('could not find the project workflow (team-managed workflows may not be exposed here)');

  const read = await call('POST', '/rest/api/3/workflows?expand=values.transitions', { workflowNames });
  show(`Read workflows ${workflowNames.join(', ')}`, read);
  if (!read.ok) giveUp('workflow read failed');

  const statusRef = (s) => s.statusReference ?? s.id;
  const workflows = (read.data?.workflows || []).map((w) => {
    const has = (w.statuses || []).some((s) => statusRef(s) === status.id);
    const hasTransition = (w.transitions || []).some((t) => t.toStatusReference === status.id);
    if (has && hasTransition) return null;
    // Only send the fields the update API accepts.
    return {
      id: w.id,
      version: w.version,
      description: w.description,
      startPointLayout: w.startPointLayout,
      statuses: has ? w.statuses : [...w.statuses, { statusReference: status.id, layout: { x: 0, y: 0 }, properties: {} }],
      transitions: hasTransition
        ? w.transitions
        : [
            ...w.transitions,
            // GLOBAL transition: available from any status, which is all the demo needs.
            { id: String(Math.max(0, ...w.transitions.map((t) => Number(t.id) || 0)) + 1), name: NAME, type: 'GLOBAL', toStatusReference: status.id, links: [], properties: {} }
          ]
    };
  }).filter(Boolean);

  if (workflows.length === 0) {
    console.log(`\n✓ "${NAME}" is already in the workflow with a transition. Nothing to do.`);
    return;
  }
  const statuses = [...new Map((read.data?.statuses || []).concat([status]).map((s) => [s.id, {
    id: s.id, statusReference: s.id, name: s.name, statusCategory: s.statusCategory, scope: s.scope
  }])).values()];
  const update = await call('POST', '/rest/api/3/workflows/update', { statuses, workflows });
  show('Update workflow', update);
  if (!update.ok) giveUp('workflow update rejected (team-managed workflows often require the UI)');
  console.log(`\n✓ "${NAME}" added to ${workflowNames.join(', ')} with a global transition.`);
  console.log('  You may still need to map the status to the Done column in Board settings > Columns and statuses.');
}

main().catch((err) => {
  console.error('ensure-wontdo failed:', err.message);
  process.exit(1);
});
