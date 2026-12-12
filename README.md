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
| `src/lib/pagePermission.js` | Pure: Confluence permission-check helpers and the editor-only guard (fail closed) |
| `src/lib/jira.js`, `src/lib/confluence.js` | REST wrappers (`@forge/api`) |
| `src/lib/engine.js` | Analysis, sign-off and the KVS snapshot/index |
| `src/index.js` | Rovo actions, Jira trigger, UI resolver |
| `src/frontend/index.jsx` | Confluence byline UI (UI Kit) |

## Try it without a terminal

### Install

1. Open the app's installation link: **https://developer.atlassian.com/console/install/5801b456-a1b5-4f75-a3be-8b3ea43defdd?signature=AYABeK9kGa1r1jwkrKzfsb8aAc8AAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBrbBgx5NKQsN1SlGhxfTJEQAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDKfqmDoAMtHZE6BLVQIBEIA7U2WPihtj%2BcQGbJh6OwbRwYltLF1K7XsvnhwvJDm%2Fc%2FNu879cDlqvv6CjoR1tC3KhayBrDvQBSRRYxLgAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgEY3zIvcgOY8htWsJHFKAyMAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMJT%2BjH2Y9Yi%2BKUMCSAgEQgDu3ZtcxLN3We6Mr%2FwVmbRAXuqJGVR2mTw0cZP3uqZ0eElUgus%2B5axrjTo71cxF6DDUuFP7VpHOd3i3%2FkwAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAVhLpY2eZmrpqRhf337PchIAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAx0SVfF4SdxLZzcLZMCARCAO35QFRgw1FZ%2FnVdIH0VMshs9lI8sEp4sNXrurpDHWjRddqWHQSiWOshCTHPSICkZ55s%2B0NPKfpIOAJA1AgAAAAAMAAAQAAAAAAAAAAAAAAAAAJtAZRXs1R2neH25dEMsaYz%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADKyWqVlFwGqLhynhfznzzzlIZL1m2eQ3gpkgJFrKYMf%2Fr86uhHS1DiLqJMfVK4pdvZlDSNx1YEIJBIEfT7q8xK30Y0%3D&product=confluence&product=jira**
2. Pick your site and install into **Confluence** (required).
3. Connect **Jira** to that **same installation**, either from the same install screen or later from **Settings > Apps > Manage apps** in Jira. This is not a second install: Jira joins the Confluence installation, and that is what turns on slip alerts.

It is **one shared installation**: one app, one installation ID, one Rovo agent and shared storage across Confluence and Jira.

### 1. Create the demo Jira tickets

Create a Jira project with key **`LAUNCH`** (a team-managed Kanban project works well). Create these work items **in this order** so the keys match `LAUNCH-1` … `LAUNCH-12`, then move each one to its target status:

| Key | Summary | Target status |
| --- | --- | --- |
| LAUNCH-1 | Export reports to PDF | Done |
| LAUNCH-2 | Single sign-on (SSO) with Okta | Done |
| LAUNCH-3 | Dark mode for dashboards | Done |
| LAUNCH-4 | Bulk CSV import | In Progress |
| LAUNCH-5 | Slack notifications | Done |
| LAUNCH-6 | Two-factor authentication | Done |
| LAUNCH-7 | Offline mode for mobile app | To Do |
| LAUNCH-8 | Custom domains | In Progress |
| LAUNCH-9 | AI summaries for weekly reports | In Progress |
| LAUNCH-10 | Audit log export | Done |
| LAUNCH-11 | Public API rate limit increase | To Do |
| LAUNCH-12 | Team templates library | To Do |

### 2. Add a "Won't Do" status

To demo a slip you need a cut status. Open the **LAUNCH** board > **⋯ > Board settings** (or **Project settings > Board**) > **Columns and statuses**, create a status named **Won't Do**, and put it in the **Done** column (status category *Done*). Launchslip treats *Won't Do* as **cut**.

### 3. Create the launch page

Create a new Confluence page titled **`Launch: Spring 2027 release`** and paste this text (use a bulleted list for the "What's new" items):

```markdown
Spring 2027 is here: you can now export reports to PDF. Single sign-on (SSO) with Okta is now available on every plan.

We're so excited to finally share this with you!

## What's new

- Dark mode for dashboards is now available.
- Bulk CSV import lets you bring in thousands of records at once.
- You can now get Slack notifications when a report changes.
- Two-factor authentication now protects every account.
- Custom domains are now supported for your workspace.
- AI summaries for weekly reports are now available.
- The mobile app now supports offline mode.
- You can export the audit log with one click.

Thank you to all our beta testers. Stay tuned for more! Have questions? Talk to us.
```

Publish the page, then click **Launchslip** in the page byline (or ask the Rovo agent *"Ready to publish?"*). In the byline you can mark a sentence as **Not a claim** (excluded from the score, with **Undo** under *Dismissed (n)*) or **Link ticket** to pin a claim to a specific issue key.

## Use from Claude or any MCP client

Launchslip exposes three tools over the Forge MCP server: **`check-page`**, **`can-i-say`** and **`publish-gate`** (`pageId` accepts a Confluence page URL or numeric ID).

- **Endpoint:** `https://mcp.atlassian.com/forge/5801b456-a1b5-4f75-a3be-8b3ea43defdd`
- **Step 1 (admin, once):** an org/site admin must enable external MCP exposure for the app: **Atlassian Administration > Apps > Sites > (your site) > Connected apps > Launchslip**, then turn on its tools.
- **Step 2:** add the URL as a remote MCP server in Claude, either **Settings > Connectors > Add custom connector**, or from Claude Code:

  ```bash
  claude mcp add --transport http launchslip https://mcp.atlassian.com/forge/5801b456-a1b5-4f75-a3be-8b3ea43defdd
  ```

- **Step 3:** complete the OAuth consent and pick your site.

Tools run with **the user's own permissions**: you only see pages and Jira issues you can already see. The same tools are also available to **custom agents in Rovo Studio**.

## Setup

Requirements: Node 20+, the [Forge CLI](https://developer.atlassian.com/platform/forge/getting-started/), and a Confluence + Jira Cloud site with Rovo enabled.

```bash
npm install
forge deploy -e development
# One shared installation: install into Confluence first (required)...
forge install -p confluence --site your-site.atlassian.net -e development
# ...then connect Jira on the SAME site. Jira joins the existing installation
# (same installation ID); it does not create a second one.
forge install -p jira --site your-site.atlassian.net -e development
```

Run `forge install list` to check: Confluence and Jira should show the **same installation ID**. Then in Confluence open **Rovo Chat → Browse agents → Launchslip**. There is a single Launchslip agent for the whole installation.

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

Comments the **app** wrote on the Jira issue usually can't be deleted with your API token (Jira answers 400). That's not fatal. `reset.mjs` then calls the **`reset` web trigger** (`src/reset.js`), which runs as the app and:

- deletes only the app's own comments on the issue (author = the app's account, text contains "Launchslip"). It never deletes anyone else's comments.
- clears the page's writer overrides in storage (`dismissed-<pageId>` and `links-<pageId>`, which hold "Not a claim" and "Link ticket").
- **keeps** the sign-off snapshot, the issue index and the Jira sign-off property.

Then it calls the trigger again with `status=1` (read-only) and prints the remaining overrides so you can check the reset worked.

One-time setup: the trigger needs a shared secret. Without one, every request gets a 401.

```bash
forge variables set --encrypt -e production LAUNCHSLIP_RESET_SECRET <long-random-value>
forge deploy -e production                      # variables take effect on deploy
echo '<same-value>' > .reset-secret             # gitignored; or export LAUNCHSLIP_RESET_SECRET
```

The script sends the secret in the `x-reset-secret` header. To find the trigger URL, it uses `LAUNCHSLIP_RESET_URL` if set. Otherwise it runs `forge webtrigger create -f reset -s <site> -p confluence -e production`. Query parameters: `issueKey` (e.g. `LAUNCH-2`), `pageId` (numeric) and optionally `status=1`.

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

## Teamwork Graph

For every **at-risk** or **cut** claim that has a matched ticket, Launchslip asks Atlassian's [Teamwork Graph](https://developer.atlassian.com/platform/teamwork-graph/call-the-teamwork-graph-api/) who owns the work and what it is waiting on. The byline shows two compact lines under the ticket, and the Rovo `check-page` result adds a short `teamworkGraph` line per claim (for example `Owner: Ana Lopez · Team: Payments · blocked by API-9 (In Progress)`), so the agent can tell the writer whom to ask.

**What is queried** (`src/lib/teamworkGraph.js`). Only [curated queries](https://developer.atlassian.com/platform/teamwork-graph/curated-queries/) and direct object lookup are used. There is no raw Cypher and no query registration.

| Data | Query |
| --- | --- |
| Related work | `jiraWorkItemHierarchy(id: <work item ARI>, kinds: [...])`. The query asks for each of `BLOCKED_BY`, `PARENT` and `LINKED` under its own alias, so each related ticket is labelled *blocked by*, *parent* or *linked*. Up to 10 tickets, each with key, summary and status. |
| Owner | `objects(ids: [<work item ARI>])` → the `JiraWorkItem`'s `assignee { name }`, falling back to `reporter { name }`. This is sent in the same request as the related work. |
| Teams | `atlassianTeamsBySpace(spaceAri: <Jira project ARI>, first: 3)` → team `displayName`s. One request per distinct project. |

ARIs are built from the site's `cloudId` (from the resolver or Rovo action context) and the numeric ids Jira returns: `ari:cloud:jira:<cloudId>:issue/<issueId>` and `ari:cloud:jira:<cloudId>:project/<projectId>`. Both documents are validated against the site's Teamwork Graph schema in `tests/teamworkGraph.test.mjs` (`tests/fixtures/twg-schema.graphql`).

**Always as the user.** Calls use `api.asUser().requestTeamworkGraph(query, variables, operationName)`, with operation names shaped `<company>_<operation>` (`launchslip_relatedWork`, `launchslip_teams`) as Teamwork Graph requires; a wrongly named operation fails as HTTP 200 with a `DataFetchingException`. Teamwork Graph cannot be called as the app, and this code never uses `asApp()` for it. Results are permission-filtered by Teamwork Graph for the viewing user, so nothing they cannot already see is shown.

**Scopes.** These scopes are read-only, one per object type the queries touch. A site admin must grant them when installing or upgrading (`forge install --upgrade`):

- `read:graph:issue:jira` (work items)
- `read:graph:issue-status:jira` (status of related work)
- `read:graph:user:atlassian` (assignee and reporter)
- `read:graph:project:jira` (the Jira project/space passed to `atlassianTeamsBySpace`)
- `read:graph:team:atlassian` (teams)

A missing scope does not raise an error. Teamwork Graph silently leaves out those rows, so the matching line simply does not appear.

**Fail soft.** Graph lookups run only in the byline `analyse` resolver and the Rovo `check-page` action. They never run in sign-off, the publish gate or the Jira trigger. They are limited to 8 claims per analysis (cut first), run in parallel and share one ~4 s budget. Any problem leaves that claim with `graph: null` and the UI hides the lines. That covers: no user context, missing consent or scopes, HTTP or GraphQL errors, invalid JSON, a timeout, or Teamwork Graph being unavailable on the site (it is in Forge *Preview*). If GraphQL returns partial `data` together with `errors`, the fields that did resolve are kept. Readiness and the publish gate never use graph data. Each request logs one line, `LAUNCHSLIP_TWG <related|teams> ok|error <httpStatus> <code>`, with only a short error code. Logs never contain ticket content, names, ARIs or tokens.

## One shared installation (Confluence + Jira)

The manifest declares `app.compatibility` with Confluence **required** and Jira **optional**. Confluence and Jira therefore share **one** installation: one install ID, one Launchslip agent in Rovo, and one shared storage (KVS). Connect Jira to that installation (see [Install](#install) or [Setup](#setup)) so the `avi:jira:updated:issue` slip trigger runs. Sign-off is also mirrored to the `launchslip-signoff` Jira issue property, which the slip trigger reads first to find the signed-off pages that quote an issue.

## Verified end to end

Tested on a Forge demo site:

- The agent analysis matched **10/10** claims on the seeded page (readiness **75%**).
- Sign-off was mirrored to a Jira issue property.
- Moving **LAUNCH-2** from *Done* to *In Progress* fired the slip trigger. It posted a Confluence footer comment with the exact sentence and safer wording, plus a Jira comment.

## Tests

```bash
npm test
```

The tests use `node:test` and cover claim extraction, the Jira project-level permission filter (fail closed), confidence, classification, readiness weights, the publish gate, slip detection (a harmless move raises no alert, Won't Do does), alert/banner dedup, the not-ready banner HTML, safer wording (many sentence shapes, at risk and cut) the Confluence page permission checks (editor-only mutations, fail closed) and the Teamwork Graph helpers (ARIs, schema-validated queries, parsers, fail-soft executor with a mocked `requestTeamworkGraph`). They need no Forge runtime: outside Forge every permission check fails closed, which the editor-guard tests rely on.

## Security model

Launchslip only shows a person the Jira tickets they are allowed to browse.

- **Only page editors change things:** signing off, **Not a claim**, its **Undo** and **Link ticket** require permission to **edit** the page (Confluence `POST /wiki/rest/api/content/{id}/permission/check` with operation `update`, called as the app for the requesting user). The check runs inside the engine functions before anything is written, so it covers the byline and the Rovo sign-off action alike, including the Jira issue property mirror and the "Not ready to publish" comment. It fails closed (no `accountId`, non-2xx, malformed response or error means no). Read-only viewers can still see the analysis and the publish gate; the byline hides the edit controls for them.
- **Who is asking:** every user-facing entry point (all Rovo actions and the byline resolver) works out the caller's `accountId` and passes it down as a `viewer`. If the Rovo actions can't identify the caller, they fail closed with an error.
- **Jira lookups are asUser first:** ticket search, the recent-issues fallback and fetching an issue by key are tried with `api.asUser()` first, so Jira applies the user's own permissions.
- **Permission-checked fallback:** if `asUser` is unavailable (it throws, for example because there is no user context or consent is needed, or Jira returns 401/403), Launchslip fetches as the app. It then keeps only the issues in projects the viewer may browse. Each distinct project (the part of the issue key before `-`) is checked once per request with `GET /rest/api/3/user/viewissue/search?projectKey=<KEY>&accountId=<viewer>&maxResults=1`, called as the app. The viewer is allowed if the returned list contains their `accountId`. This needs only the "Browse users and groups" permission and the `read:jira-user` scope. (`POST /rest/api/3/permissions/check` isn't used because it needs "Administer Jira" to check other users, so apps get 403.)
- **Project-level only in the fallback:** the fallback checks whether the viewer can browse the *project*. It does **not** evaluate issue-level security schemes, so an issue hidden by an issue security level inside a project the viewer can browse could still be matched. The asUser path does respect issue security, because Jira applies the user's full permissions.
- **Fail closed:** with no `accountId`, no tickets are returned. If a project check fails (non-2xx, error or malformed response), that project's tickets are dropped. Claims whose tickets are hidden are simply unmatched (at risk), and nothing hints that hidden tickets exist.
- **asApp is used only for:** the `avi:jira:updated:issue` trigger (issue fetch and slip comments, with no user involved), the `launchslip-signoff` issue property reads and writes, and the per-project browse check itself. Confluence pages are read as the app, but only after Confluence's content permission check confirms the user can view the page. The byline only runs on pages the user is already viewing.
- Logs show which path was used (`LAUNCHSLIP_JIRA_AUTH path=asUser|checked|denied`). They never include ticket content or secrets.
- **Teamwork Graph is asUser only:** owner, team and related-work lookups use `api.asUser().requestTeamworkGraph`, which Teamwork Graph permission-filters for the viewer. There is no asApp path (see [Teamwork Graph](#teamwork-graph)).
- The app requests only the scopes it needs. Data is stored in Forge KVS inside the app's own storage.

## Codegeist 2026

Launchslip was built for **Atlassian Codegeist 2026** as a Rovo agent plus Forge app that keeps launch announcements honest.

## License

[MIT](LICENSE)
