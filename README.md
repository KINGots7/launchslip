<p align="center"><img src="assets/launchslip-logo.png" alt="Launchslip logo" width="160"></p>

<h1 align="center">Launchslip</h1>
<p align="center"><em>If it didn't ship, don't say it.</em></p>

Launchslip is an Atlassian Forge app for Confluence and Jira. It checks the feature claims in your launch copy (a Confluence page or blog post) against the real status of the matching Jira tickets. It then:

- **Extracts claims.** It keeps sentences like *"You can now export reports to PDF."* and skips tone like *"We're so excited!"* and questions.
- **Links each claim to a ticket.** It runs a JQL text search on the claim's keywords, plus a direct lookup when the sentence names an issue key such as `LAUNCH-7`. Each link gets a confidence score.
- **Classifies each claim** as ✅ **Shipped**, ⚠️ **At risk** or ❌ **Cut** (Won't Do, Cancelled, Duplicate, …).
- **Scores readiness**, with headline claims (title or first paragraph) counting double.
- **Suggests safer wording**, e.g. *"…is coming soon"* or *"…is on our roadmap"*.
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
| `src/lib/slip.js` | Pure: slip detection and safer wording |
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

1. Open the seeded page and click **Launchslip** in the byline to see readiness, per-claim status and safer wording.
2. In Rovo, try *"Check my launch page <page URL>"*, then *"Can I say we support SSO?"*.
3. Sign off the page with the byline button or *"Sign off my launch page"*.
4. Make a ticket slip:
   ```bash
   node scripts/move.mjs LAUNCH-3 "Won't Do"
   ```
   If the workflow has no *Won't Do* status, the script moves the issue to Done with resolution *Won't Do*.
5. Within a few seconds a **Launchslip slip alert** comment appears on the page and on the issue. Check the logs:
   ```bash
   forge logs -e development --since 15m | grep LAUNCHSLIP_SLIP_ALERT
   ```
6. To show that harmless moves are ignored, move an *In Progress* ticket to another in-progress status. No alert is posted.

> Simplified Jira workflows have no **Won't Do** status. Add one in **Board settings > Columns** (status category **Done**), then run `node scripts/move.mjs LAUNCH-1 "Won't Do"` to mark that claim **Cut**. Alternatively, move a **Done** ticket back to **In Progress**: shipped → at risk is also a slip.

## Verified end to end

Tested on a Forge demo site:

- The agent analysis matched **10/10** claims on the seeded page (readiness **75%**).
- Sign-off was mirrored to a Jira issue property.
- Moving **LAUNCH-2** from *Done* to *In Progress* fired the slip trigger. It posted a Confluence footer comment with the exact sentence and safer wording, plus a Jira comment.

## Tests

```bash
npm test
```

The tests use `node:test` and cover claim extraction, confidence, classification, readiness weights, slip detection (a harmless move raises no alert, Won't Do does) and safer wording. They have no Forge dependencies.

## Security notes

- Product APIs are called with `asApp()` so the Jira trigger works without a user. Before reading a page, the Rovo actions check that the requesting user can view it, using Confluence's content permission check. The byline only runs on pages the user is already viewing.
- The app requests only the scopes it needs. Data is stored in Forge KVS inside the app's own storage.

## Codegeist 2026

Launchslip was built for **Atlassian Codegeist 2026** as a Rovo agent plus Forge app that keeps launch announcements honest.

## License

[MIT](LICENSE)
