/**
 * teamworkGraph.js - "who owns this, which team, and what is it waiting on?"
 *
 * For claims that are AT RISK or CUT and have a matched Jira ticket, Launchslip
 * asks Atlassian's Teamwork Graph (TWG) for extra context:
 *   - related work: tickets that BLOCK the matched ticket, its PARENT, and
 *     tickets LINKED to it (curated query `jiraWorkItemHierarchy`),
 *   - owner: the ticket's assignee, falling back to its reporter (via
 *     `objects(ids: [...])`, which hydrates a JiraWorkItem by its ARI),
 *   - teams: Atlassian teams linked to the ticket's Jira project/space
 *     (curated query `atlassianTeamsBySpace`).
 *
 * HOW THE API IS CALLED
 * ---------------------
 * Teamwork Graph is a GraphQL API. From a Forge function it is called with
 *   api.asUser().requestTeamworkGraph(query, variables, operationName)
 * which POSTs { query, variables, operationName } to the TWG endpoint and
 * returns a fetch-like Response; `await res.json()` gives the usual GraphQL
 * `{ data, errors }`.
 *
 * OPERATION NAMES MATTER: Teamwork Graph requires every operation to be named
 * `<company>_<operation>` (company >= 3 chars, operation >= 4 chars, at most
 * 100 chars in total), and the name must also be sent as `operationName`.
 * A missing or badly shaped name does NOT give an HTTP error - it comes back as
 * HTTP 200 with a `DataFetchingException` in `errors`. See OPERATION_NAMES.
 *
 * SECURITY
 * --------
 * - Always asUser(): Teamwork Graph cannot be called as the app, and running as
 *   the user means TWG filters every result by that user's own permissions, so
 *   nothing they cannot already see is revealed. There is deliberately NO
 *   asApp() code path in this file.
 * - Only CURATED queries are used (no raw Cypher, no query registration).
 * - Logs contain only an operation name, ok/error, the HTTP status, a short
 *   error code, a redacted error "detail" line (message/path/extensions of at
 *   most 3 GraphQL errors) and whether an owner was found - never ticket keys,
 *   summaries, people's names, ARIs, tokens or request headers.
 *
 * FAIL SOFT
 * ---------
 * The graph is a nice-to-have. Any problem (no user context, missing scopes,
 * GraphQL errors, HTTP errors, timeouts, the feature being unavailable on the
 * site) results in `graph: null` for the affected claim. fetchGraphInfo()
 * never throws, so it can never break the analysis itself. Readiness and the
 * publish gate are computed WITHOUT this data and are never affected by it.
 *
 * The pure functions (ARI helpers, query builders, parsers, shapeGraphInfo)
 * have no side effects and are unit-tested in tests/teamworkGraph.test.mjs.
 */
import * as ApiPkg from '@forge/api';

// ESM/CJS interop guard (same as lib/jira.js): pick whichever export object
// actually exposes asUser().
const defaultApi = [ApiPkg.default?.default, ApiPkg.default, ApiPkg].find((m) => m && typeof m.asUser === 'function') ?? ApiPkg;

/** Maximum number of claims looked up per analysis (keeps the request count small). */
export const MAX_GRAPH_CLAIMS = 8;
/** Overall time budget for all graph requests of one analysis, in milliseconds. */
export const GRAPH_TIMEOUT_MS = 4000;
/** At most this many related tickets are kept per claim. */
export const MAX_RELATED = 10;
/** At most this many team names are kept per claim. */
export const MAX_TEAMS = 3;

/* ------------------------------------------------------------------ */
/* ARIs (Atlassian Resource Identifiers)                               */
/* ------------------------------------------------------------------ */

// A cloudId is a UUID-like string; issue and project ids are numeric. Being
// strict here means we never build an ARI out of unexpected input.
const CLOUD_ID_RE = /^[0-9a-f][0-9a-f-]{7,63}$/i;
const NUMERIC_ID_RE = /^\d{1,20}$/;

/**
 * ARI of a Jira work item (issue): ari:cloud:jira:<cloudId>:issue/<numeric issue id>.
 * @returns {string|null} null when either part is missing or malformed
 */
export function ariForIssue(cloudId, issueId) {
  const cloud = String(cloudId ?? '').trim();
  const id = String(issueId ?? '').trim();
  if (!CLOUD_ID_RE.test(cloud) || !NUMERIC_ID_RE.test(id)) return null;
  return `ari:cloud:jira:${cloud}:issue/${id}`;
}

/**
 * ARI of a Jira project (called a "Jira space" in Teamwork Graph):
 * ari:cloud:jira:<cloudId>:project/<numeric project id>.
 * @returns {string|null} null when either part is missing or malformed
 */
export function ariForProject(cloudId, projectId) {
  const cloud = String(cloudId ?? '').trim();
  const id = String(projectId ?? '').trim();
  if (!CLOUD_ID_RE.test(cloud) || !NUMERIC_ID_RE.test(id)) return null;
  return `ari:cloud:jira:${cloud}:project/${id}`;
}

/* ------------------------------------------------------------------ */
/* Query builders                                                      */
/* ------------------------------------------------------------------ */

/**
 * GraphQL operation names. Teamwork Graph rejects operations whose name is not
 * shaped `<company>_<operation>` (see the header comment), so every query we
 * send uses one of these, both in the query text AND as the `operationName`
 * argument of requestTeamworkGraph().
 */
export const OPERATION_NAMES = Object.freeze({
  related: 'launchslip_relatedWork',
  teams: 'launchslip_teams'
});

/**
 * Shape Teamwork Graph expects for an operation name: a company part of at
 * least 3 characters, an underscore, then an operation part of at least 4
 * characters (GraphQL name characters only). Length (<= 100) is checked
 * separately by isValidOperationName().
 */
export const OPERATION_NAME_RE = /^[A-Za-z][A-Za-z0-9]{2,}_[A-Za-z0-9_]{4,}$/;

/** True when `name` is an acceptable Teamwork Graph operation name. */
export function isValidOperationName(name) {
  return typeof name === 'string' && name.length <= 100 && OPERATION_NAME_RE.test(name);
}

/**
 * The relationship kinds we ask for. Each kind gets its own ALIASED copy of
 * the `jiraWorkItemHierarchy` field, because the connection's edges do not say
 * which relationship produced them - the alias tells us. Order = display order.
 *   alias      -> kind (JiraWorkItemHierarchyKind enum) -> label shown to people
 */
export const RELATION_KINDS = [
  { alias: 'blockedBy', kind: 'BLOCKED_BY', relation: 'blocked by', first: MAX_RELATED },
  { alias: 'parent', kind: 'PARENT', relation: 'parent', first: 1 },
  { alias: 'linked', kind: 'LINKED', relation: 'linked', first: MAX_RELATED }
];

// Fields selected for each related work item. `... on JiraWorkItem` is needed
// because the edge node is a union (JiraWorkItemHierarchyResponse).
const WORK_ITEM_FIELDS = '... on JiraWorkItem { key summary status { name } }';

/**
 * GraphQL document for one claim's related work AND owner, in a single request.
 * Variables: { id: <work item ARI> }.
 *   - blockedBy / parent / linked: curated `jiraWorkItemHierarchy` per kind.
 *   - item: `objects(ids: [$id])` hydrates the ticket itself so we can read
 *     its assignee / reporter (both of type User, which has `name`).
 * @returns {string}
 */
export function buildRelatedQuery() {
  const hierarchy = RELATION_KINDS.map(
    ({ alias, kind, first }) =>
      `  ${alias}: jiraWorkItemHierarchy(id: $id, kinds: [${kind}], first: ${first}) {\n` +
      `    edges { node { ${WORK_ITEM_FIELDS} } }\n` +
      '  }'
  ).join('\n');
  return (
    `query ${OPERATION_NAMES.related}($id: ID!) {\n` +
    `${hierarchy}\n` +
    '  item: objects(ids: [$id]) {\n' +
    '    id\n' +
    '    data { ... on JiraWorkItem { assignee { name } reporter { name } } }\n' +
    '  }\n' +
    '}'
  );
}

/**
 * GraphQL document for the Atlassian teams linked to a Jira project/space.
 * Variables: { spaceAri: <Jira project ARI> }.
 * @returns {string}
 */
export function buildTeamsQuery() {
  return (
    `query ${OPERATION_NAMES.teams}($spaceAri: ID!) {\n` +
    `  atlassianTeamsBySpace(spaceAri: $spaceAri, first: ${MAX_TEAMS}) {\n` +
    '    edges { node { ... on AtlassianTeam { displayName } } }\n' +
    '  }\n' +
    '}'
  );
}

/* ------------------------------------------------------------------ */
/* Response parsers (pure, defensive: any field may be missing/null)   */
/* ------------------------------------------------------------------ */

/** Trim a string to `max` characters (adds "…" when cut). Non-strings become ''. */
function clip(value, max) {
  const s = typeof value === 'string' ? value.trim() : '';
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Nodes of a GraphQL connection ({ edges: [{ node }] }), skipping nulls. */
function nodesOf(connection) {
  const edges = Array.isArray(connection?.edges) ? connection.edges : [];
  return edges.map((e) => e?.node).filter((n) => n && typeof n === 'object');
}

/**
 * Related work items from a buildRelatedQuery() response's `data`.
 * Also accepts an un-aliased `jiraWorkItemHierarchy` field (relation 'related').
 * De-duplicated by key (first relation wins), capped at `limit`.
 * @returns {{relation:string, key:string, summary:string, statusName:string}[]}
 */
export function parseRelated(data, limit = MAX_RELATED) {
  if (!data || typeof data !== 'object') return [];
  const sources = [...RELATION_KINDS.map(({ alias, relation }) => ({ alias, relation })), { alias: 'jiraWorkItemHierarchy', relation: 'related' }];
  const seen = new Set();
  const out = [];
  for (const { alias, relation } of sources) {
    for (const node of nodesOf(data[alias])) {
      const key = typeof node.key === 'string' ? node.key.trim() : '';
      if (!key || seen.has(key) || out.length >= limit) continue;
      seen.add(key);
      out.push({ relation, key, summary: clip(node.summary, 120), statusName: clip(node.status?.name, 40) });
    }
  }
  return out;
}

/**
 * Owner of the ticket from a buildRelatedQuery() response's `data`: the
 * assignee's display name, else the reporter's.
 * @returns {{name:string, role:'assignee'|'reporter'}|null}
 */
export function parseOwner(data) {
  const results = Array.isArray(data?.item) ? data.item : Array.isArray(data?.objects) ? data.objects : [];
  for (const role of ['assignee', 'reporter']) {
    for (const result of results) {
      const name = clip(result?.data?.[role]?.name, 80);
      if (name) return { name, role };
    }
  }
  return null;
}

/**
 * Team display names from a buildTeamsQuery() response's `data`.
 * De-duplicated, capped at `limit`.
 * @returns {string[]}
 */
export function parseTeams(data, limit = MAX_TEAMS) {
  const names = [];
  for (const node of nodesOf(data?.atlassianTeamsBySpace)) {
    const name = clip(node.displayName, 80);
    if (name && !names.includes(name) && names.length < limit) names.push(name);
  }
  return names;
}

/**
 * Combine the parsed pieces into the object attached to a claim as `claim.graph`.
 * Returns null when there is nothing worth showing (so the UI can hide it).
 * @param {{relatedData?:object|null, teamsData?:object|null}} parts - GraphQL `data` objects
 * @returns {{owner:object|null, teams:string[], related:object[], source:'teamwork-graph'}|null}
 */
export function shapeGraphInfo({ relatedData = null, teamsData = null } = {}) {
  const owner = parseOwner(relatedData);
  const related = parseRelated(relatedData);
  const teams = parseTeams(teamsData);
  if (!owner && related.length === 0 && teams.length === 0) return null;
  return { owner, teams, related, source: 'teamwork-graph' };
}

/**
 * One-line summary of `claim.graph` for the Rovo agent, e.g.
 * "Owner: Ana Lopez · Team: Payments · blocked by PAY-9 (In Progress)".
 * @returns {string|null}
 */
export function graphSummary(graph) {
  if (!graph) return null;
  const parts = [];
  if (graph.owner?.name) parts.push(`Owner: ${graph.owner.name}${graph.owner.role === 'reporter' ? ' (reporter)' : ''}`);
  if (graph.teams?.length) parts.push(`Team: ${graph.teams.join(', ')}`);
  for (const r of (graph.related || []).slice(0, 5)) {
    parts.push(`${r.relation} ${r.key}${r.statusName ? ` (${r.statusName})` : ''}`);
  }
  return parts.length ? parts.join(' · ') : null;
}

/* ------------------------------------------------------------------ */
/* Executor                                                            */
/* ------------------------------------------------------------------ */

const TIMEOUT = Symbol('timeout');

/** Short, content-free error code for a GraphQL `errors` array. */
function errorCode(errors) {
  const first = Array.isArray(errors) ? errors[0] : null;
  const ext = first?.extensions || {};
  const code = ext.errorType || ext.classification || ext.code || ext.statusCode || 'graphql-error';
  // Keep logs tidy and safe: only short identifier-like codes.
  return String(code).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40) || 'graphql-error';
}

/** The one place a result log line is written. Never pass content (keys, names, ARIs) here. */
function logResult(op, ok, status, code) {
  console.log('LAUNCHSLIP_TWG', op, ok ? 'ok' : 'error', status ?? '-', ok ? '' : code || 'unknown');
}

/* ---- Error diagnostics ------------------------------------------- */

/** At most this many GraphQL errors are described in a "detail" log line. */
const MAX_LOGGED_ERRORS = 3;
/** Error messages are cut to this many characters in logs. */
const MAX_LOGGED_MESSAGE = 240;
/** Extension values longer than this are left out of logs (only "short fields" are kept). */
const MAX_LOGGED_EXT_VALUE = 80;
/** At most this many extension fields per error are logged. */
const MAX_LOGGED_EXT_FIELDS = 10;
// Extension keys that could carry credentials or request headers: never logged.
const SENSITIVE_KEY_RE = /header|auth|token|cookie|secret|password|session|credential|key$/i;

/**
 * Remove anything that could be a credential or an identifier from a string
 * before it is logged:
 *   - "Bearer xxx" / "Basic xxx" authorization values,
 *   - JWTs (eyJ....),
 *   - ARIs (they contain the site's cloudId and object ids),
 *   - long hex strings (>= 24 chars) and long base64/base64url-like runs (>= 32 chars).
 * Exported for tests only.
 */
export function redactForLog(value) {
  return String(value ?? '')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]*)?/g, '[redacted-jwt]')
    .replace(/\bari:cloud:[^\s"'),\]]+/gi, 'ari:[redacted]')
    .replace(/\b[0-9a-f]{24,}\b/gi, '[redacted-hex]')
    .replace(/[A-Za-z0-9+/_=-]{32,}/g, '[redacted]');
}

/**
 * Turn a GraphQL `errors` array into a small, log-safe summary: up to
 * MAX_LOGGED_ERRORS entries of { message, path, extensions }. Messages are
 * redacted and clipped; only short primitive extension fields are kept (the
 * well-known classification / errorType / code / statusCode first), and keys
 * that could hold headers or credentials are skipped. Exported for tests.
 * @returns {object[]}
 */
export function summarizeErrors(errors) {
  const list = Array.isArray(errors) ? errors.slice(0, MAX_LOGGED_ERRORS) : [];
  return list.map((err) => {
    const out = { message: clip(redactForLog(typeof err?.message === 'string' ? err.message : ''), MAX_LOGGED_MESSAGE) };
    if (Array.isArray(err?.path)) {
      // Path segments are field aliases / list indexes, e.g. ["item", 0, "data"].
      out.path = err.path.slice(0, 10).map((p) => (typeof p === 'number' ? p : clip(redactForLog(p), 60)));
    }
    const ext = err?.extensions && typeof err.extensions === 'object' ? err.extensions : null;
    if (ext) {
      const preferred = ['classification', 'errorType', 'code', 'statusCode'];
      const keys = [...preferred.filter((k) => k in ext), ...Object.keys(ext).filter((k) => !preferred.includes(k))];
      const safe = {};
      for (const k of keys) {
        if (Object.keys(safe).length >= MAX_LOGGED_EXT_FIELDS) break;
        if (SENSITIVE_KEY_RE.test(k) && !preferred.includes(k)) continue;
        const v = ext[k];
        if (typeof v === 'number' || typeof v === 'boolean') safe[k] = v;
        else if (typeof v === 'string' && v.length <= MAX_LOGGED_EXT_VALUE) safe[k] = redactForLog(v);
        // objects, arrays and long strings are skipped on purpose
      }
      if (Object.keys(safe).length) out.extensions = safe;
    }
    return out;
  });
}

/** Write ONE "detail" log line describing the GraphQL errors of a request. Never throws. */
function logErrorDetail(op, errors) {
  try {
    console.log('LAUNCHSLIP_TWG', op, 'detail', JSON.stringify(summarizeErrors(errors)));
  } catch {
    // Logging must never break the request.
  }
}

/**
 * Run one curated query as the user. Never rejects.
 * Partial results are kept: GraphQL may return `data` together with `errors`
 * (for example when one field is blocked by a missing scope); the fields that
 * did resolve are still permission-filtered for this user, so they are used.
 * @returns {Promise<object|null>} the GraphQL `data` object, or null on failure
 */
async function runQuery(api, op, query, variables, deadline, operationName) {
  const attempt = (async () => {
    // asUser() itself may throw when there is no user context.
    // operationName MUST match the name inside `query` (Teamwork Graph checks it).
    const res = await api.asUser().requestTeamworkGraph(query, variables, operationName);
    const status = res?.status;
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null; // empty or non-JSON body
    }
    const hasData = body?.data && typeof body.data === 'object';
    const hasErrors = Array.isArray(body?.errors) && body.errors.length > 0;
    // One redacted diagnostics line per request that came back with errors.
    if (hasErrors) logErrorDetail(op, body.errors);
    if (!res?.ok || !hasData) {
      logResult(op, false, status, hasErrors ? errorCode(body.errors) : `http-${status ?? 'unknown'}`);
      return null;
    }
    logResult(op, !hasErrors, status, hasErrors ? `partial-${errorCode(body.errors)}` : '');
    return body.data;
  })().catch((err) => {
    // Only the error *name* is logged (e.g. NeedsAuthenticationError).
    logResult(op, false, null, `threw-${err?.name || 'Error'}`);
    return null;
  });

  const result = await Promise.race([attempt, deadline]);
  if (result === TIMEOUT) {
    logResult(op, false, null, 'timeout');
    return null;
  }
  return result;
}

/** Does this claim qualify for a graph lookup? (not shipped + matched ticket with an id) */
function isEligible(claim) {
  return Boolean(claim && claim.status !== 'shipped' && claim.match && claim.match.issueId);
}

/**
 * Fetch Teamwork Graph context for the at-risk / cut claims of an analysis.
 *
 * Up to MAX_GRAPH_CLAIMS claims (cut first, then at risk) are looked up. All
 * requests run in parallel and share ONE overall deadline (GRAPH_TIMEOUT_MS):
 * whatever has not answered by then counts as failed. Team lookups are made
 * once per distinct Jira project.
 *
 * Never throws.
 *
 * @param {object[]} claims - analysis claims ({ status, match: { issueId, projectId } })
 * @param {{cloudId?:string, api?:object, timeoutMs?:number, maxClaims?:number}} [options]
 *        `api` defaults to @forge/api; tests inject a fake.
 * @returns {Promise<Array<object|null|undefined>>} aligned with `claims`:
 *          undefined = not eligible (e.g. shipped), null = eligible but no graph data,
 *          object = the shapeGraphInfo() result
 */
export async function fetchGraphInfo(claims, { cloudId, api = defaultApi, timeoutMs = GRAPH_TIMEOUT_MS, maxClaims = MAX_GRAPH_CLAIMS } = {}) {
  const list = Array.isArray(claims) ? claims : [];
  const results = list.map((c) => (isEligible(c) ? null : undefined));
  let timer = null;
  try {
    // Pick the claims to look up: cut before at risk, then page order.
    const picked = list
      .map((claim, index) => ({ claim, index, issueAri: isEligible(claim) ? ariForIssue(cloudId, claim.match.issueId) : null }))
      .filter((x) => x.issueAri)
      .sort((a, b) => (a.claim.status === 'cut' ? 0 : 1) - (b.claim.status === 'cut' ? 0 : 1) || a.index - b.index)
      .slice(0, maxClaims);
    if (picked.length === 0) {
      if (results.some((r) => r === null)) console.log('LAUNCHSLIP_TWG', 'skip', cloudId ? 'no-eligible-ari' : 'no-cloud-id');
      return results;
    }

    // One shared deadline for every request in this analysis.
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => resolve(TIMEOUT), timeoutMs);
    });

    // Teams: one request per distinct project (cached as a promise so claims
    // in the same project share it).
    const teamsByProject = new Map();
    const teamsFor = (projectId) => {
      const spaceAri = ariForProject(cloudId, projectId);
      if (!spaceAri) return Promise.resolve(null);
      if (!teamsByProject.has(spaceAri)) {
        teamsByProject.set(spaceAri, runQuery(api, 'teams', buildTeamsQuery(), { spaceAri }, deadline, OPERATION_NAMES.teams));
      }
      return teamsByProject.get(spaceAri);
    };

    const relatedQuery = buildRelatedQuery();
    await Promise.all(
      picked.map(async ({ claim, index, issueAri }) => {
        const [relatedData, teamsData] = await Promise.all([
          runQuery(api, 'related', relatedQuery, { id: issueAri }, deadline, OPERATION_NAMES.related),
          teamsFor(claim.match.projectId)
        ]);
        // Owner outcome for this ticket (never the name itself):
        // error = the related/owner request failed, none = it worked but no
        // assignee/reporter was visible, found = an owner was found.
        const ownerOutcome = relatedData == null ? 'error' : parseOwner(relatedData) ? 'found' : 'none';
        console.log('LAUNCHSLIP_TWG', 'owner', ownerOutcome);
        results[index] = shapeGraphInfo({ relatedData, teamsData });
      })
    );
    return results;
  } catch (err) {
    // Defensive: nothing above should throw, but the graph must never break analysis.
    logResult('fetch', false, null, `threw-${err?.name || 'Error'}`);
    return list.map((c) => (isEligible(c) ? null : undefined));
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Return copies of `claims` with `graph` set on every claim that is not
 * shipped (null when there is no data). Shipped claims are returned unchanged.
 * @param {object[]} claims
 * @param {Array<object|null|undefined>} graphs - from fetchGraphInfo()
 */
export function attachGraphInfo(claims, graphs) {
  return (claims || []).map((claim, i) => (claim && claim.status !== 'shipped' ? { ...claim, graph: graphs?.[i] ?? null } : claim));
}
