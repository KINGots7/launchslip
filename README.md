<p align="center"><img src="assets/launchslip-logo.png" alt="Launchslip logo" width="160"></p>

<h1 align="center">Launchslip</h1>
<p align="center"><em>If it didn't ship, don't say it.</em></p>

Launchslip is an Atlassian Forge app for Confluence and Jira. It checks the feature claims in your launch copy (a Confluence page or blog post) against the real status of the matching Jira tickets. It then:

- **Extracts claims.** It keeps sentences like *"You can now export reports to PDF."* and skips tone like *"We're so excited!"* and questions.
- **Links each claim to a ticket.** It runs a JQL text search on the claim's keywords, plus a direct lookup when the sentence names an issue key such as `LAUNCH-7`. Each link gets a confidence score.
- **Classifies each claim** as ✅ **Shipped**, ⚠️ **At risk** or ❌ **Cut** (Won't Do, Cancelled, Duplicate, …).
- **Scores readiness**, with headline claims (title or first paragraph) counting double.
- **Suggests safer wording** from one generator for full sentences and short claims, e.g. *"we support SSO with Okta"* → *"Support for SSO with Okta is coming soon."* (at risk) or *"…is not part of this release."* (cut).
- **Gates publishing.** *"Ready to publish?"* passes only when every claim has shipped (*"✅ Ready to publish: 10 of 10 claims shipped"* / *"⛔ Blocked: 8 of 10 claims shipped"*).
- **Signs off** a page, and after that **alerts on slips**. If a linked ticket gets worse (for example Done → Won't Do), Launchslip comments on the Confluence page and on the Jira issue.

You can use it through the **Launchslip Rovo agent** or the **Launchslip byline item** at the top of every Confluence page.

## Readiness formula

$$
\text{readiness} = \frac{\sum_i w_i \, s_i}{\sum_i w_i},\qquad
w_i = \begin{cases} 2 & \text{headline claim} \\ 1 & \text{otherwise} \end{cases},\qquad
s_i = \begin{cases} 1 & \text{shipped} \\ 0.5 & \text{at risk (or no matching ticket)} \\ 0 & \text{cut} \end{cases}
$$

A page **passes** only when readiness is 100% and no claim is cut. A slip is any move down the rank order `cut < at_risk < shipped`. Moving within a rank, such as *In Review → In Progress*, is harmless and does not raise an alert.

## Architecture

```mermaid
flowchart LR
  page[Confluence page / blog post] --> agent[Rovo agent: Launchslip]
  page --> byline[Byline item UI Kit]
  agent --> engine[engine.js]
  byline -->|invoke| engine
  engine -->|claims.js| claims[Claim extraction]
  engine -->|search/jql + issue GET| jira[(Jira)]
  engine -->|scoring.js| score[Readiness]
  engine -->|sign-off| kvs[(Forge KVS: snapshot + issue index)]
  jira -->|avi:jira:updated:issue| trigger[slip-trigger]
  trigger --> kvs
  trigger -->|slip.js detectSlips| slip{Status got worse?}
  slip -->|yes| ccomment[Confluence footer comment]
  slip -->|yes| jcomment[Jira issue comment]
```

| File | Purpose |
| --- | --- |
| `src/lib/claims.js` | Pure: storage HTML to sentences, claim detection, keywords, confidence |
| `src/lib/scoring.js` | Pure: issue classification and readiness |
| `src/lib/scoring.js` (gate) | Pure: `publishGate()` verdict, label and blockers |
| `src/lib/wording.js` | Pure: the single `saferWording()` generator |
| `src/lib/slip.js` | Pure: slip detection, alert/banner dedup, not-ready banner HTML |
| `src/lib/jira.js`, `src/lib/confluence.js` | REST wrappers (`@forge/api`) |
| `src/lib/engine.js` | Analysis, sign-off and the KVS snapshot/index |
| `src/index.js` | Rovo actions, Jira trigger, UI resolver |
| `src/frontend/index.jsx` | Confluence byline UI (UI Kit) |

## Setup

Requirements: Node 20+, the [Forge CLI](https://developer.atlassian.com/platform/forge/getting-started/), and a Confluence + Jira Cloud site with Rovo enabled.

```bash
npm install
forge deploy -e development
# Install into BOTH products on the same site
forge install --product confluence --site your-site.atlassian.net -e development
forge install --product jira       --site your-site.atlassian.net -e development
```

Then in Confluence open **Rovo Chat → Browse agents → Launchslip**.

### Seed demo data

The seed script creates the Jira project `LAUNCH` with 12 feature issues in mixed statuses, plus a Confluence page called "Launch: Spring 2027 release" full of claims. It reuses existing data where it can. It needs an [API token](https://id.atlassian.com/manage-profile/security/api-tokens). Pass it through the environment and never commit it.

```bash
export SITE=https://your-site.atlassian.net
export ATLASSIAN_EMAIL=you@example.com
export ATLASSIAN_API_TOKEN=...   # never printed by the scripts
node scripts/seed.mjs
```

The script prints the issue keys with their statuses, plus the page id and URL.

## Demo script

### One-time setup: a "Won't Do" status

`LAUNCH` is a team-managed Kanban project, and its simplified workflow has no **Won't Do** status out of the box. Run:

```bash
node scripts/ensure-wontdo.mjs
```

The script adds the **Won't Do** status to the LAUNCH workflow automatically (verified on the demo site) and prints every HTTP result. It is safe to run again: nothing changes if the status already exists.

If the script ever reports a failure, add the status by hand: open the **LAUNCH** board, go to **Board settings > Columns and statuses**, and add a **Won't Do** status to the **Done** column.

### Reset before recording

```bash
node scripts/move.mjs LAUNCH-2 "Done"          # put LAUNCH-2 back to Done
node scripts/reset.mjs <PAGE_ID> LAUNCH-1      # delete old Launchslip comments (page + issue)
node scripts/reset.mjs <PAGE_ID> LAUNCH-2
```

`reset.mjs` deletes footer comments on the page that contain "Launchslip slip alert" or "Not ready to publish", plus Jira comments on the issue that contain "Launchslip". It prints how many it deleted.

Then sign off again so the snapshot is fresh: press **Sign off** in the byline, or ask the agent *"Sign off my launch page"*. Because the seeded page is not 100% shipped, sign-off also posts a **⛔ Not ready to publish** comment (see [Publish gate](#publish-gate)).

### Recording

1. Open the seeded page and click **Launchslip** in the byline. The publish gate indicator sits at the top (**⛔ Blocked - X of Y claims shipped**), followed by readiness, per-claim status and safer wording.
2. In Rovo, try *"Check my launch page <page URL>"*, then *"Can I say we support SSO?"* and *"Ready to publish?"*.
3. **The demo moment:** make a shipped claim slip.
   ```bash
   node scripts/move.mjs LAUNCH-1 "Won't Do"
   ```
   The claim turns ❌ **Cut**. Within a few seconds a **Launchslip slip alert** comment appears on the page and on the issue, quoting the exact sentence and the safer wording. If the workflow still has no *Won't Do* status, `move.mjs` falls back to Done with resolution *Won't Do*, which Launchslip also classifies as cut.
4. Moving a ticket from **Done** back to **In Progress** also raises an alert (shipped → at risk):
   ```bash
   node scripts/move.mjs LAUNCH-2 "In Progress"
   ```
5. To show that harmless moves are ignored, move an *In Progress* ticket to another in-progress status. No alert is posted.
6. Check the logs:
   ```bash
   forge logs -e development --since 15m | grep -E "LAUNCHSLIP_(SLIP_ALERT|DEDUP_SKIP)"
   ```

## Publish gate

A page is **ready to publish** only when every claim has shipped. Anything else blocks it. Blockers are listed with ❌ cut claims first, then ⚠️ at-risk or unmatched claims, each with its exact sentence and safer wording.

- **Rovo:** ask *"Ready to publish?"* (also a conversation starter). The `publish-gate` action returns a verdict such as *"⛔ Blocked: 8 of 10 claims shipped"* or *"✅ Ready to publish: 10 of 10 claims shipped"*. The agent shows the verdict first, then a table of blockers.
- **Byline:** a prominent indicator at the top: **⛔ Blocked - 8 of 10 claims shipped** (red) or **✅ Ready to publish - 10 of 10 claims shipped** (green), followed by the list of blockers.
- **Signing off a blocked page:** the snapshot is still saved, so slip alerts keep working. Launchslip also posts a footer comment that starts with **⛔ Not ready to publish**, giving the "X of Y claims shipped" label and the blocking claims. The sign-off response includes the gate, so the byline and the agent can show it. An identical banner is not posted again within 2 minutes. Pages that pass get no banner.
- Forge has no supported way to stop a Confluence page from being published, so Launchslip warns instead of blocking.

**Alert dedup:** Jira can deliver the same issue-updated event more than once. Before posting, the trigger checks a KVS marker (`alerted-<issue>-<page>-<from>-<to>`) and skips any alert identical to one posted in the last 2 minutes. It logs `LAUNCHSLIP_DEDUP_SKIP` when it does.

## Two "Launchslip" agents in Rovo

Rovo lists one **Launchslip** agent for each product installation, so you will see two: one from Confluence and one from Jira. The app has to be installed in both products because the `avi:jira:updated:issue` trigger only runs from the Jira installation. Either agent works. They run the same actions against the same site.

## Verified end to end

Tested on a Forge demo site:

- The agent analysis matched **10/10** claims on the seeded page (readiness **75%**).
- Sign-off was mirrored to a Jira issue property.
- Moving **LAUNCH-2** from *Done* to *In Progress* fired the slip trigger. It posted a Confluence footer comment with the exact sentence and safer wording, plus a Jira comment.

## Tests

```bash
npm test
```

The tests use `node:test` and cover claim extraction, confidence, classification, readiness weights, the publish gate, slip detection (a harmless move raises no alert, Won't Do does), alert/banner dedup, the not-ready banner HTML and safer wording (many sentence shapes, at risk and cut). They have no Forge dependencies.

## Security notes

- Product APIs are called with `asApp()` so the Jira trigger works without a user. Before reading a page, the Rovo actions check that the requesting user can view it, using Confluence's content permission check. The byline only runs on pages the user is already viewing.
- The app requests only the scopes it needs. Data is stored in Forge KVS inside the app's own storage.

## Codegeist 2026

Launchslip was built for **Atlassian Codegeist 2026** as a Rovo agent plus Forge app that keeps launch announcements honest.

## License

[MIT](LICENSE)
