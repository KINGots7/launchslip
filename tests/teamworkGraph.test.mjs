// Unit tests for src/lib/teamworkGraph.js (run with `npm test`).
// The executor is tested with an injected fake `api`, so no Forge runtime is needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildSchema, parse, validate } from 'graphql';
import {
  ariForIssue,
  ariForProject,
  buildRelatedQuery,
  buildTeamsQuery,
  parseRelated,
  parseOwner,
  parseTeams,
  shapeGraphInfo,
  graphSummary,
  fetchGraphInfo,
  attachGraphInfo,
  redactForLog,
  summarizeErrors,
  isValidOperationName,
  OPERATION_NAMES,
  MAX_RELATED
} from '../src/lib/teamworkGraph.js';

const CLOUD = 'a1b2c3d4-0000-4000-8000-123456789abc';

/* ARIs */

test('ariForIssue / ariForProject build Jira ARIs', () => {
  assert.equal(ariForIssue(CLOUD, '10001'), `ari:cloud:jira:${CLOUD}:issue/10001`);
  assert.equal(ariForIssue(CLOUD, 10001), `ari:cloud:jira:${CLOUD}:issue/10001`);
  assert.equal(ariForProject(CLOUD, '10000'), `ari:cloud:jira:${CLOUD}:project/10000`);
});

test('ARI helpers return null for missing or malformed input', () => {
  for (const [cloud, id] of [
    [null, '1'],
    ['', '1'],
    [CLOUD, null],
    [CLOUD, ''],
    [CLOUD, 'LAUNCH-1'],
    [CLOUD, '1/../2'],
    ['bad cloud id', '1'],
    ['x:y', '1']
  ]) {
    assert.equal(ariForIssue(cloud, id), null, `${cloud} ${id}`);
    assert.equal(ariForProject(cloud, id), null, `${cloud} ${id}`);
  }
});

/* Query builders: validated against the real TWG schema of the site */

const schema = buildSchema(readFileSync(new URL('./fixtures/twg-schema.graphql', import.meta.url), 'utf8'));

test('buildRelatedQuery is valid against the Teamwork Graph schema', () => {
  const query = buildRelatedQuery();
  assert.deepEqual(validate(schema, parse(query)).map((e) => e.message), []);
  for (const kind of ['BLOCKED_BY', 'PARENT', 'LINKED']) assert.match(query, new RegExp(`kinds: \\[${kind}\\]`));
  assert.match(query, /objects\(ids: \[\$id\]\)/);
  assert.doesNotMatch(query, /cypher/i);
});

test('buildTeamsQuery is valid against the Teamwork Graph schema', () => {
  const query = buildTeamsQuery();
  assert.deepEqual(validate(schema, parse(query)).map((e) => e.message), []);
  assert.match(query, /atlassianTeamsBySpace\(spaceAri: \$spaceAri, first: 3\)/);
});

test('operation names have the Teamwork Graph <company>_<operation> shape and match the query text', () => {
  for (const name of Object.values(OPERATION_NAMES)) {
    assert.ok(isValidOperationName(name), name);
    const [company, ...rest] = name.split('_');
    assert.ok(company.length >= 3, `company part of ${name}`);
    assert.ok(rest.join('_').length >= 4, `operation part of ${name}`);
    assert.ok(name.length <= 100);
  }
  assert.equal(parse(buildRelatedQuery()).definitions[0].name.value, OPERATION_NAMES.related);
  assert.equal(parse(buildTeamsQuery()).definitions[0].name.value, OPERATION_NAMES.teams);
  // The old, rejected names (no underscore) and other bad shapes are refused.
  for (const bad of ['LaunchslipRelatedWork', 'LaunchslipTeams', 'ab_query', 'launchslip_abc', '_launchslip', `launchslip_${'x'.repeat(100)}`, null]) {
    assert.equal(isValidOperationName(bad), false, String(bad));
  }
});

test('schema validation would catch a wrong field name (sanity check)', () => {
  const bad = buildTeamsQuery().replace('displayName', 'teamName');
  assert.ok(validate(schema, parse(bad)).length > 0);
});

/* Parsers */

const node = (key, summary, status) => ({ node: { key, summary, status: status === undefined ? { name: 'In Progress' } : status } });

const relatedData = {
  blockedBy: { edges: [node('API-9', 'Rate limits'), node('API-10', 'Auth', { name: 'To Do' })] },
  parent: { edges: [node('LAUNCH-1', 'Q3 launch epic', { name: 'In Progress' })] },
  linked: { edges: [node('API-9', 'dup of blocked-by'), node('WEB-2', 'Landing page', null), null, { node: null }, { node: {} }] },
  item: [{ id: 'ari', data: { assignee: { name: 'Ana Lopez' }, reporter: { name: 'Ben Ode' } } }]
};

test('parseRelated derives relation from the alias, dedupes and handles nulls', () => {
  assert.deepEqual(parseRelated(relatedData), [
    { relation: 'blocked by', key: 'API-9', summary: 'Rate limits', statusName: 'In Progress' },
    { relation: 'blocked by', key: 'API-10', summary: 'Auth', statusName: 'To Do' },
    { relation: 'parent', key: 'LAUNCH-1', summary: 'Q3 launch epic', statusName: 'In Progress' },
    { relation: 'linked', key: 'WEB-2', summary: 'Landing page', statusName: '' }
  ]);
});

test('parseRelated accepts an un-aliased field (relation "related") and caps the list', () => {
  const edges = Array.from({ length: 30 }, (_, i) => node(`X-${i + 1}`, `s${i}`));
  const out = parseRelated({ jiraWorkItemHierarchy: { edges } });
  assert.equal(out.length, MAX_RELATED);
  assert.equal(out[0].relation, 'related');
});

test('parseRelated tolerates missing / null data', () => {
  for (const data of [null, undefined, {}, { blockedBy: null }, { blockedBy: { edges: null } }, 'x']) {
    assert.deepEqual(parseRelated(data), []);
  }
});

test('parseOwner prefers the assignee, then the reporter', () => {
  assert.deepEqual(parseOwner(relatedData), { name: 'Ana Lopez', role: 'assignee' });
  assert.deepEqual(parseOwner({ item: [{ data: { assignee: null, reporter: { name: 'Ben Ode' } } }] }), { name: 'Ben Ode', role: 'reporter' });
  assert.deepEqual(parseOwner({ objects: [{ data: { assignee: { name: 'Cy' } } }] }), { name: 'Cy', role: 'assignee' });
});

test('parseOwner returns null when nothing usable is present', () => {
  for (const data of [null, {}, { item: null }, { item: [] }, { item: [null, { data: null }] }, { item: [{ data: { assignee: { name: '  ' } } }] }]) {
    assert.equal(parseOwner(data), null);
  }
});

test('parseTeams returns de-duplicated display names, capped at 3', () => {
  const data = {
    atlassianTeamsBySpace: {
      edges: [
        { node: { displayName: 'Payments' } },
        { node: { displayName: 'Payments' } },
        { node: {} },
        null,
        { node: { displayName: 'Web' } },
        { node: { displayName: 'Platform' } },
        { node: { displayName: 'Extra' } }
      ]
    }
  };
  assert.deepEqual(parseTeams(data), ['Payments', 'Web', 'Platform']);
  assert.deepEqual(parseTeams(null), []);
  assert.deepEqual(parseTeams({ atlassianTeamsBySpace: null }), []);
});

/* shapeGraphInfo / graphSummary / attachGraphInfo */

test('shapeGraphInfo combines owner, teams and related work', () => {
  const teamsData = { atlassianTeamsBySpace: { edges: [{ node: { displayName: 'Payments' } }] } };
  const graph = shapeGraphInfo({ relatedData, teamsData });
  assert.equal(graph.source, 'teamwork-graph');
  assert.deepEqual(graph.owner, { name: 'Ana Lopez', role: 'assignee' });
  assert.deepEqual(graph.teams, ['Payments']);
  assert.equal(graph.related.length, 4);
});

test('shapeGraphInfo returns null when there is nothing to show', () => {
  assert.equal(shapeGraphInfo(), null);
  assert.equal(shapeGraphInfo({ relatedData: null, teamsData: null }), null);
  assert.equal(shapeGraphInfo({ relatedData: { blockedBy: { edges: [] }, item: [] }, teamsData: { atlassianTeamsBySpace: { edges: [] } } }), null);
});

test('shapeGraphInfo keeps partial data (e.g. teams only)', () => {
  const graph = shapeGraphInfo({ relatedData: null, teamsData: { atlassianTeamsBySpace: { edges: [{ node: { displayName: 'Web' } }] } } });
  assert.deepEqual(graph, { owner: null, teams: ['Web'], related: [], source: 'teamwork-graph' });
});

test('graphSummary gives one short line for the Rovo agent', () => {
  const graph = { owner: { name: 'Ben', role: 'reporter' }, teams: ['Web', 'Platform'], related: [{ relation: 'blocked by', key: 'API-9', statusName: 'To Do' }] };
  assert.equal(graphSummary(graph), 'Owner: Ben (reporter) · Team: Web, Platform · blocked by API-9 (To Do)');
  assert.equal(graphSummary(null), null);
  assert.equal(graphSummary({ owner: null, teams: [], related: [] }), null);
});

test('attachGraphInfo sets graph on non-shipped claims only', () => {
  const claims = [{ status: 'shipped' }, { status: 'at_risk' }, { status: 'cut' }];
  const out = attachGraphInfo(claims, [undefined, { owner: null, teams: ['T'], related: [] }, undefined]);
  assert.equal('graph' in out[0], false);
  assert.deepEqual(out[1].graph.teams, ['T']);
  assert.equal(out[2].graph, null);
  assert.equal('graph' in claims[1], false, 'input not mutated');
});

/* Executor (fake api injected) */

const claim = (status, issueId, projectId = '10000') => ({ status, match: { key: `K-${issueId}`, issueId, projectId } });

/** Fake api whose requestTeamworkGraph is implemented by `impl(query, variables)`; records calls (incl. the 3rd arg). */
function fakeApi(impl) {
  const calls = [];
  return {
    calls,
    asUser: () => ({
      requestTeamworkGraph: async (query, variables, operationName) => {
        calls.push({ query, variables, operationName });
        return impl(query, variables);
      }
    }),
    asApp: () => {
      throw new Error('asApp must never be used for Teamwork Graph');
    }
  };
}

const jsonResponse = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

/** Silence the LAUNCHSLIP_TWG log lines during a test and return them. */
async function captureLogs(fn) {
  const original = console.log;
  const lines = [];
  console.log = (...args) => lines.push(args);
  try {
    return { result: await fn(), lines };
  } finally {
    console.log = original;
  }
}

test('fetchGraphInfo returns graph data for eligible claims and shares team lookups per project', async () => {
  const api = fakeApi((query) =>
    query.includes('atlassianTeamsBySpace')
      ? jsonResponse({ data: { atlassianTeamsBySpace: { edges: [{ node: { displayName: 'Payments' } }] } } })
      : jsonResponse({ data: relatedData })
  );
  const claims = [claim('shipped', '1'), claim('at_risk', '2'), claim('cut', '3'), { status: 'at_risk', match: null }];
  const { result, lines } = await captureLogs(() => fetchGraphInfo(claims, { cloudId: CLOUD, api }));
  assert.equal(result[0], undefined, 'shipped claims are not looked up');
  assert.equal(result[3], undefined, 'unmatched claims are not looked up');
  assert.deepEqual(result[1].teams, ['Payments']);
  assert.equal(result[2].owner.name, 'Ana Lopez');
  // 2 related queries + 1 teams query (same project).
  assert.equal(api.calls.length, 3);
  assert.deepEqual(
    api.calls.filter((c) => c.variables.id).map((c) => c.variables.id).sort(),
    [`ari:cloud:jira:${CLOUD}:issue/2`, `ari:cloud:jira:${CLOUD}:issue/3`]
  );
  assert.deepEqual(api.calls.find((c) => c.variables.spaceAri).variables, { spaceAri: `ari:cloud:jira:${CLOUD}:project/10000` });
  // Logs never contain ARIs, keys or names.
  const flat = JSON.stringify(lines);
  for (const secret of [CLOUD, 'Ana Lopez', 'API-9', 'Payments']) assert.ok(!flat.includes(secret), secret);
  assert.ok(lines.every((l) => l[0] === 'LAUNCHSLIP_TWG'));
});

test('fetchGraphInfo fails soft when requestTeamworkGraph throws', async () => {
  const api = fakeApi(async () => {
    const err = new Error('no user context');
    err.name = 'NeedsAuthenticationError';
    throw err;
  });
  const { result, lines } = await captureLogs(() => fetchGraphInfo([claim('at_risk', '2'), claim('shipped', '1')], { cloudId: CLOUD, api }));
  assert.deepEqual(result, [null, undefined]);
  assert.ok(lines.some((l) => l.includes('error') && l.includes('threw-NeedsAuthenticationError')));
});

test('fetchGraphInfo fails soft when asUser() itself throws', async () => {
  const api = {
    asUser: () => {
      throw new Error('asUser unavailable');
    }
  };
  const { result } = await captureLogs(() => fetchGraphInfo([claim('cut', '5')], { cloudId: CLOUD, api }));
  assert.deepEqual(result, [null]);
});

test('fetchGraphInfo treats GraphQL errors without data and HTTP errors as failures', async () => {
  const api = fakeApi((query) =>
    query.includes('atlassianTeamsBySpace')
      ? jsonResponse({ errors: [{ message: 'nope' }] }, 403)
      : jsonResponse({ data: null, errors: [{ message: 'Forbidden', extensions: { errorType: 'FORBIDDEN' } }] })
  );
  const { result, lines } = await captureLogs(() => fetchGraphInfo([claim('at_risk', '2')], { cloudId: CLOUD, api }));
  assert.deepEqual(result, [null]);
  assert.ok(lines.some((l) => l[1] === 'related' && l[2] === 'error' && l[4] === 'FORBIDDEN'));
  assert.ok(lines.some((l) => l[1] === 'teams' && l[2] === 'error' && l[3] === 403));
});

test('fetchGraphInfo keeps partial data returned alongside GraphQL errors', async () => {
  const api = fakeApi((query) =>
    query.includes('atlassianTeamsBySpace')
      ? jsonResponse({ data: { atlassianTeamsBySpace: null }, errors: [{ message: 'x' }] })
      : jsonResponse({ data: { ...relatedData, item: null }, errors: [{ message: 'y', extensions: { classification: 'DataFetchingException' } }] })
  );
  const { result } = await captureLogs(() => fetchGraphInfo([claim('at_risk', '2')], { cloudId: CLOUD, api }));
  assert.equal(result[0].owner, null);
  assert.deepEqual(result[0].teams, []);
  assert.equal(result[0].related.length, 4);
});

test('fetchGraphInfo fails soft on invalid JSON', async () => {
  const api = fakeApi(async () => ({ ok: true, status: 200, json: async () => JSON.parse('<html>') }));
  const { result } = await captureLogs(() => fetchGraphInfo([claim('at_risk', '2')], { cloudId: CLOUD, api }));
  assert.deepEqual(result, [null]);
});

test('fetchGraphInfo times out slow requests', async () => {
  const api = fakeApi(() => new Promise(() => {})); // never settles
  const started = Date.now();
  const { result, lines } = await captureLogs(() => fetchGraphInfo([claim('at_risk', '2'), claim('cut', '3')], { cloudId: CLOUD, api, timeoutMs: 50 }));
  assert.deepEqual(result, [null, null]);
  assert.ok(Date.now() - started < 1000);
  assert.ok(lines.some((l) => l.includes('timeout')));
});

test('fetchGraphInfo skips without a cloudId (no requests made)', async () => {
  const api = fakeApi(() => jsonResponse({ data: relatedData }));
  const { result } = await captureLogs(() => fetchGraphInfo([claim('at_risk', '2'), claim('shipped', '1')], { cloudId: undefined, api }));
  assert.deepEqual(result, [null, undefined]);
  assert.equal(api.calls.length, 0);
});

test('fetchGraphInfo limits the number of claims, cut first', async () => {
  const api = fakeApi((query) => (query.includes('atlassianTeamsBySpace') ? jsonResponse({ data: {} }) : jsonResponse({ data: relatedData })));
  const claims = [...Array.from({ length: 9 }, (_, i) => claim('at_risk', String(i + 1))), claim('cut', '99')];
  const { result } = await captureLogs(() => fetchGraphInfo(claims, { cloudId: CLOUD, api }));
  const relatedCalls = api.calls.filter((c) => c.variables.id);
  assert.equal(relatedCalls.length, 8);
  assert.ok(relatedCalls.some((c) => c.variables.id.endsWith('/99')), 'cut claim is always included');
  assert.ok(result[9], 'cut claim got data');
  assert.equal(result[8], null, 'claims beyond the limit get null');
});

test('fetchGraphInfo never throws on junk input', async () => {
  const api = fakeApi(() => jsonResponse({ data: {} }));
  const { result } = await captureLogs(() => fetchGraphInfo(null, { cloudId: CLOUD, api }));
  assert.deepEqual(result, []);
  const { result: r2 } = await captureLogs(() => fetchGraphInfo([null, 42, { status: 'cut', match: { issueId: 'abc' } }], { cloudId: CLOUD, api }));
  assert.deepEqual(r2, [undefined, undefined, null]);
});

/* Operation name + diagnostics */

test('runQuery passes operationName (3rd arg) equal to the name in the query text', async () => {
  const api = fakeApi((query) =>
    query.includes('atlassianTeamsBySpace') ? jsonResponse({ data: { atlassianTeamsBySpace: { edges: [] } } }) : jsonResponse({ data: relatedData })
  );
  await captureLogs(() => fetchGraphInfo([claim('at_risk', '2')], { cloudId: CLOUD, api }));
  assert.equal(api.calls.length, 2);
  for (const call of api.calls) {
    assert.ok(isValidOperationName(call.operationName), call.operationName);
    assert.equal(parse(call.query).definitions[0].name.value, call.operationName);
  }
  assert.deepEqual(api.calls.map((c) => c.operationName).sort(), [OPERATION_NAMES.related, OPERATION_NAMES.teams].sort());
});

test('fetchGraphInfo logs one redacted detail line per failing request and the owner outcome', async () => {
  const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlc2lnbmF0dXJl';
  const errors = [
    {
      message: `Operation name invalid. Authorization: Bearer abc.DEF-123 token ${token} on ari:cloud:jira:${CLOUD}:issue/2 hash ${'ab12'.repeat(10)}`,
      path: ['item', 0, 'data'],
      extensions: { classification: 'DataFetchingException', errorType: 'BadRequest', statusCode: 400, requestHeaders: 'Authorization: x', nested: { a: 1 }, long: 'z'.repeat(200), retryable: false }
    },
    { message: 'x'.repeat(500) },
    { message: 'third' },
    { message: 'fourth (not logged)' }
  ];
  const api = fakeApi(() => jsonResponse({ data: null, errors }));
  const { result, lines } = await captureLogs(() => fetchGraphInfo([claim('at_risk', '2')], { cloudId: CLOUD, api }));
  assert.deepEqual(result, [null]);

  const details = lines.filter((l) => l[2] === 'detail');
  assert.equal(details.filter((l) => l[1] === 'related').length, 1, 'once per request');
  assert.equal(details.filter((l) => l[1] === 'teams').length, 1, 'once per request');
  const parsed = JSON.parse(details.find((l) => l[1] === 'related')[3]);
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0].path, ['item', 0, 'data']);
  assert.deepEqual(parsed[0].extensions, { classification: 'DataFetchingException', errorType: 'BadRequest', statusCode: 400, retryable: false });
  assert.ok(parsed[1].message.length <= 240);
  assert.ok(!JSON.stringify(parsed).includes('fourth'));

  const flat = JSON.stringify(lines);
  for (const secret of [CLOUD, token, 'abc.DEF-123', 'ab12ab12ab12ab12ab12ab12', 'Authorization: x']) assert.ok(!flat.includes(secret), secret);
  assert.ok(lines.some((l) => l[1] === 'owner' && l[2] === 'error'));
});

test('owner outcome is logged as found / none without names', async () => {
  const run = async (data) => {
    const api = fakeApi((query) => (query.includes('atlassianTeamsBySpace') ? jsonResponse({ data: {} }) : jsonResponse({ data })));
    const { lines } = await captureLogs(() => fetchGraphInfo([claim('at_risk', '2')], { cloudId: CLOUD, api }));
    return lines.filter((l) => l[1] === 'owner');
  };
  const found = await run(relatedData);
  assert.deepEqual(found, [['LAUNCHSLIP_TWG', 'owner', 'found']]);
  assert.deepEqual(await run({ item: [] }), [['LAUNCHSLIP_TWG', 'owner', 'none']]);
});

test('redactForLog / summarizeErrors are safe on junk input', () => {
  assert.equal(redactForLog(null), '');
  assert.equal(redactForLog('Bearer abc123'), 'Bearer [redacted]');
  assert.equal(redactForLog('short and fine'), 'short and fine');
  assert.deepEqual(summarizeErrors(null), []);
  assert.deepEqual(summarizeErrors([null, { message: 42, extensions: 'x' }]), [{ message: '' }, { message: '' }]);
});
