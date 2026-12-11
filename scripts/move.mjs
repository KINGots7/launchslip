#!/usr/bin/env node
/**
 * Move a Jira issue to a status (used in the Launchslip demo).
 *
 *   node scripts/move.mjs LAUNCH-3 "Won't Do"
 *   node scripts/move.mjs LAUNCH-3 "In Progress"
 *
 * Picks the transition whose target status name matches (case-insensitive).
 * If none matches, falls back to a "done" transition with resolution "Won't Do"
 * (which Launchslip classifies as cut). Uses SITE, ATLASSIAN_EMAIL, ATLASSIAN_API_TOKEN.
 */
import { transitionsFor, doTransition, issueState } from './atlassian.mjs';

const [key, statusName] = process.argv.slice(2);
if (!key || !statusName) {
  console.error('Usage: node scripts/move.mjs <ISSUE-KEY> "<Status name>"');
  process.exit(1);
}

async function main() {
  const before = await issueState(key);
  console.log(`${key} "${before.summary}" is ${before.status}${before.resolution ? ` (${before.resolution})` : ''}`);

  const transitions = await transitionsFor(key);
  const exact = transitions.find((t) => t.to?.name?.toLowerCase() === statusName.toLowerCase());
  let r;
  if (exact) {
    r = await doTransition(key, exact.id);
  } else {
    const done = transitions.find((t) => t.to?.statusCategory?.key === 'done');
    if (!done) throw new Error(`No transition to "${statusName}" or Done. Available: ${transitions.map((t) => t.to?.name).join(', ')}`);
    console.log(`No "${statusName}" status; using "${done.to.name}" with resolution "Won't Do".`);
    r = await doTransition(key, done.id, { resolution: { name: "Won't Do" } });
    if (!r.ok) {
      console.error(`Setting resolution failed (${r.status}): ${JSON.stringify(r.data)}`);
      console.error('Tip: add a "Won\'t Do" status to the workflow, or add Resolution to the transition screen.');
    }
  }
  if (r && !r.ok && exact) console.error(`Transition failed (${r.status}): ${JSON.stringify(r.data)}`);

  const after = await issueState(key);
  console.log(`${key} is now ${after.status}${after.resolution ? ` (${after.resolution})` : ''}`);
}

main().catch((err) => {
  console.error('Move failed:', err.message);
  process.exit(1);
});
