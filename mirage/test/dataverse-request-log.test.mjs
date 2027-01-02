// @test-kind contract: the request log of the Dataverse listener tells requests apart by their queries, hides literal values unless the trace level is full, stays bounded and answers polling clients, and groups repeated requests by application
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { createRequestLog, requestQuery } from '../lib/dataverse-request-log.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const guid = (n) => `5b000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const FETCH =
  '<fetch top="5"><entity name="account"><attribute name="name"/><filter><condition attribute="name" operator="in"><value>Contoso</value><value>Fabrikam</value></condition></filter></entity></fetch>';

async function start(t, { level = 'summary', dataverse = {} } = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-request-log-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'site'));
  await fs.writeFile(path.join(root, 'site', 'website.yml'), `adx_websiteid: ${guid(1)}\nadx_name: Contoso\n`);
  const sim = await createSimulator({
    sourceDir: path.join(root, 'site'),
    projectRoot: root,
    simulation: { level: 'dry-run' },
    watch: false,
    trace: { level },
    dataverse: { enabled: true, tls: false, port: 0, tds: { enabled: false }, ...dataverse },
    initial: {
      mappings: {
        account: {
          entitySet: 'accounts',
          idColumn: 'accountid',
          nameColumn: 'name',
          fields: { statecode: { dataverseType: 'state' }, name: { dataverseType: 'string' } },
        },
      },
      tables: { account: [{ accountid: guid(30), name: 'Contoso', statecode: 0 }] },
    },
  });
  ownedFixture(t).add(() => sim.close());
  const { origin, tenantId } = sim.state().dataverse;
  const admin = async (route, options) => {
    const response = await fetch(`${sim.url}/_sim/api${route}`, options);
    return { status: response.status, body: await response.json() };
  };
  const application = async (displayName) => {
    const { body: made } = await admin('/dataverse/applications', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': sim.csrf },
      body: JSON.stringify({ displayName, roles: ['System Administrator'] }),
    });
    const answer = await fetch(`${origin}/${tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: made.appId,
        client_secret: made.secret,
        scope: `${origin}/.default`,
      }),
    });
    const { access_token: token } = await answer.json();
    const call = async (query, options = {}) => {
      const response = await fetch(`${origin}/api/data/v9.2/${query}`, {
        ...options,
        headers: { authorization: `Bearer ${token}`, ...options.headers },
      });
      await response.arrayBuffer();
      return response.status;
    };
    return { appId: made.appId, secret: made.secret, token, call };
  };
  // The entry is written when the answer is finished, which its client can see first.
  const log = async (count, query = '') => {
    for (;;) {
      const { status, body } = await admin(`/dataverse/requests${query}`);
      assert.equal(status, 200, JSON.stringify(body));
      const requests = body.requests.filter((entry) => entry.kind === 'data');
      if (requests.length >= count) return { ...body, requests };
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return { admin, application, log };
}
const batch = (parts) => ({
  method: 'POST',
  headers: { 'content-type': 'multipart/mixed; boundary=b' },
  body: [
    ...parts.flatMap(([method, url]) => [
      '--b',
      'Content-Type: application/http',
      'Content-Transfer-Encoding: binary',
      '',
      `${method} ${url} HTTP/1.1`,
      'Accept: application/json',
      '',
      '',
    ]),
    '--b--',
    '',
  ].join('\r\n'),
});
const PARTS = [
  ['GET', `/api/data/v9.2/accounts?$filter=name eq 'Contoso'`],
  ['GET', '/api/data/v9.2/WhoAmI'],
  ['GET', `/api/data/v9.2/accounts(${guid(30)})?$select=name`],
];

test('two reads of one table are told apart, and their literal values are hidden at the default trace level', async (t) => {
  const { application, log, admin } = await start(t);
  const { call, token, secret } = await application('Invented client');
  assert.equal(await call('accounts?$filter=statecode eq 0&$select=name'), 200);
  assert.equal(await call(`accounts?fetchXml=${encodeURIComponent(FETCH)}`), 200);
  assert.equal(await call('WhoAmI'), 200);
  assert.equal(await call('$batch', batch(PARTS)), 200);
  const { requests } = await log(4);
  assert.deepEqual(
    requests.map(({ path: route, query, operation }) => [route.split('/v9.2/')[1], query, operation]),
    [
      ['accounts', '$filter=statecode eq ?&$select=name', undefined],
      [
        'accounts',
        'fetchXml=<fetch top="5"><entity name="account"><attribute name="name"/><filter><condition attribute="name" operator="in"><value>?</value></condition></filter></entity></fetch>',
        undefined,
      ],
      ['WhoAmI', null, 'WhoAmI'],
      ['$batch', null, undefined],
    ],
  );
  assert.deepEqual(requests[3].parts, [
    { method: 'GET', path: '/api/data/v9.2/accounts', query: '$filter=name eq ?' },
    { method: 'GET', path: '/api/data/v9.2/WhoAmI', query: null, operation: 'WhoAmI' },
    { method: 'GET', path: `/api/data/v9.2/accounts(${guid(30)})`, query: '$select=name' },
  ]);
  const text = JSON.stringify(requests);
  for (const hidden of ['Contoso', 'Fabrikam', token, secret]) assert.equal(text.includes(hidden), false);

  const spansOf = async ({ traceId }) => (await admin(`/trace/id/${traceId}`)).body.spans;
  const spans = await spansOf(requests[3]);
  assert.deepEqual(
    spans.filter((span) => span.kind === 'part').map((span) => span.attributes.requestQuery),
    ['$filter=name eq ?', undefined, '$select=name'],
  );
  const root = (await spansOf(requests[0])).find((span) => span.kind === 'http');
  assert.equal(root.attributes.requestQuery, '$filter=statecode eq ?&$select=name');
});

test('at trace level full the log shows values and still no credential', async (t) => {
  const { application, log } = await start(t, { level: 'full' });
  const { call } = await application('Invented client');
  await call(`accounts?$filter=name eq 'Contoso'`);
  await call(`accounts?$filter=x_password eq 'hunter2'`);
  await call('$batch', batch(PARTS));
  const { requests } = await log(3);
  assert.equal(requests[0].query, `$filter=name eq 'Contoso'`);
  assert.equal(requests[2].parts[0].query, `$filter=name eq 'Contoso'`);
  assert.equal(JSON.stringify(requests).includes('hunter2'), false);
});

test('a client that polls with since reads 2,000 requests completely, and can ask for one application', async (t) => {
  const { application, log, admin } = await start(t);
  const [first, second] = [await application('First'), await application('Second')];
  const { until } = (await admin('/dataverse/requests')).body;
  const send = async (from) => {
    for (let n = from; n < 2000; n += 20) await first.call(`accounts?$top=1&$filter=name eq '${n}'`);
  };
  await Promise.all(Array.from({ length: 20 }, (_, from) => send(from)));
  await second.call('WhoAmI');
  const all = await log(2001, `?since=${until}`);
  assert.equal(all.requests.length, 2001);
  assert.equal(all.complete, true);
  assert.equal(new Set(all.requests.map((entry) => entry.requestId)).size, 2001);
  const iso = encodeURIComponent(new Date(Math.floor(until)).toISOString());
  assert.equal((await log(2001, `?since=${iso}`)).requests.length, 2001);
  const own = (await admin(`/dataverse/requests?since=${until}&appId=${second.appId.toUpperCase()}`)).body.requests;
  assert.deepEqual(
    own.map(({ operation, appId }) => [operation, appId]),
    [['WhoAmI', second.appId]],
  );
  assert.deepEqual((await admin(`/dataverse/requests?since=${all.until + 60000}`)).body.requests, []);
  for (const query of ['since=yesterday', 'since=2026-12-31T10:00:00', 'appId=first'])
    assert.equal((await admin(`/dataverse/requests?${query}`)).status, 400, query);
});

test('requests are grouped by application and query, with their part of the request limit', async (t) => {
  const { application, log, admin } = await start(t, {
    dataverse: { serviceProtection: { requestsPer300s: 8 } },
  });
  const [first, second] = [await application('First'), await application('Second')];
  for (const name of ['a', 'b', 'c']) await first.call(`accounts?$filter=name eq '${name}'`);
  await first.call('$batch', batch(PARTS));
  await second.call(`accounts?$filter=name eq 'a'`);
  // Refused by the limit of 8: Dataverse's limit does not count it here, and the group shows it as failed.
  for (let n = 0; n < 5; n += 1) await first.call('WhoAmI');
  await log(10);
  const { status, body } = await admin('/dataverse/requests/groups');
  assert.equal(status, 200);
  assert.partialDeepStrictEqual(body, { windowSeconds: 300, complete: true, requestLimit: 8 });
  const row = ({ displayName, count, failed, countedRequests, limitShare }) => [
    displayName,
    count,
    failed,
    countedRequests,
    limitShare,
  ];
  assert.deepEqual(body.applications.filter((app) => app.appId).map(row), [
    ['First', 9, 1, 8, 1],
    ['Second', 1, 0, 1, 0.125],
  ]);
  const groupsOf = (name) => body.groups.filter((group) => group.displayName === name);
  assert.deepEqual(
    groupsOf('First').map((group) => [group.path.split('/v9.2/')[1], group.query, ...row(group).slice(1)]),
    [
      ['WhoAmI', null, 5, 1, 4, 0.5],
      ['accounts', '$filter=name eq ?', 3, 0, 3, 0.375],
      ['$batch', null, 1, 0, 1, 0.125],
    ],
  );
  assert.deepEqual(groupsOf('First')[2].parts, [
    { request: 'GET /api/data/v9.2/WhoAmI', count: 1 },
    { request: 'GET /api/data/v9.2/accounts(?)?$select=name', count: 1 },
    { request: 'GET /api/data/v9.2/accounts?$filter=name eq ?', count: 1 },
  ]);
  const { body: one } = await admin(`/dataverse/requests/groups?appId=${second.appId}`);
  assert.deepEqual(
    one.groups.map((group) => group.displayName),
    ['Second'],
  );
});

test('without a request limit no share is stated, and the size of the log is a setting', async (t) => {
  const { application, admin, log } = await start(t, { dataverse: { requestLogSize: 100 } });
  const { call } = await application('Invented client');
  const { until } = (await admin('/dataverse/requests')).body;
  for (let n = 0; n < 101; n += 1) await call('WhoAmI');
  const body = await log(100, `?since=${until}`);
  assert.equal(body.requests.length, 100);
  assert.equal(body.complete, false, 'the client learns that it missed requests');
  assert.equal(body.limit, 100);
  const groups = (await admin('/dataverse/requests/groups')).body;
  assert.equal(groups.complete, false);
  assert.equal(groups.requestLimit, null);
  assert.equal(groups.groups[0].limitShare, null);
  assert.partialDeepStrictEqual((await admin('/dataverse?summary=1')).body.requestCounts, {
    retained: 100,
  });
});

test('an organization without the HTTP API answers an empty log', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-request-log-off-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'website.yml'), `adx_websiteid: ${guid(1)}\nadx_name: Contoso\n`);
  const sim = await createSimulator({ sourceDir: root, watch: false });
  ownedFixture(t).add(() => sim.close());
  const read = async (route) => (await fetch(`${sim.url}/_sim/api/dataverse${route}`)).json();
  assert.partialDeepStrictEqual((await read('?summary=1')).requestCounts, { retained: 0, failed: 0 });
  assert.partialDeepStrictEqual(await read('/requests'), { requests: [], complete: true });
  assert.partialDeepStrictEqual(await read('/requests/groups'), { applications: [], groups: [], requestLimit: null });
});

test('a group leaves the window after 300 seconds, and the text of all entries together is bounded', () => {
  let now = 1000;
  const log = createRequestLog({ size: 50000, clock: () => now });
  const request = { method: 'GET', path: '/api/data/v9.2/accounts', status: 200, ms: 0, appId: null, userId: 'u' };
  log.add({ ...request, at: now, admitted: true });
  assert.equal(log.groups({ requestLimit: 10 }).groups[0].limitShare, 0.1);
  now += 300000;
  assert.deepEqual(log.groups().groups, []);
  const parts = Array.from({ length: 1000 }, (_, n) => ({
    method: 'GET',
    url: `accounts?$select=${`x_${n}_`.repeat(2000)}`,
  }));
  for (let n = 0; n < 6; n += 1) log.add({ ...request, at: now, parts, base: 'http://localhost/api/data/v9.2/' });
  assert.ok(log.counts().retained < 6, `${log.counts().retained} entries kept`);
  assert.ok(JSON.stringify(log.entries()).length < 20e6);
  assert.equal(log.read({ since: now }).complete, false);
});

test('a query without its literal values keeps tables, columns and operators', () => {
  const cases = {
    "?$filter=name eq 'O''Brien' and createdon gt 2026-01-02T03:04:05Z": '$filter=name eq ? and createdon gt ?',
    '?$filter=name eq Contoso Ltd': '$filter=name eq ?',
    "?$filter=name eq 'unterminated": '$filter=name eq ?',
    "?$filter=name in ('a','b')": '$filter=name in (?)',
    "?$filter=Microsoft.Dynamics.CRM.In(PropertyName='statecode',PropertyValues=['1','2'])":
      "$filter=Microsoft.Dynamics.CRM.In(PropertyName='statecode',PropertyValues=[?])",
    "?$expand=x_lines($select=x_name;$filter=x_name eq 'q')&$top=5":
      '$expand=x_lines($select=x_name;$filter=x_name eq ?)&$top=5',
    "?$filter=x_on eq true and x_ref eq null&@p1='x'&$skiptoken=abc":
      // The log's text redaction takes the hidden value of a name that ends in "token" for a credential.
      '$filter=x_on eq ? and x_ref eq null&@p1=?&$skiptoken=[redacted]',
    "?$filter=name eq 'A&B'": '$filter=name eq ?&?',
  };
  for (const [query, expected] of Object.entries(cases)) assert.equal(requestQuery(query), expected);
  assert.equal(
    requestQuery(
      `?fetchXml=${encodeURIComponent('<fetch><!-- Bob --><entity name="account"><filter><condition attribute="x_a" operator="eq" value="a > b" uiname="Bob"/></filter></entity></fetch>')}`,
    ),
    'fetchXml=<fetch><entity name="account"><filter><condition attribute="x_a" operator="eq" value="?" uiname="?"/></filter></entity></fetch>',
  );
  const long = (end) => `?$select=${'x_name,'.repeat(1000)}${end}`;
  assert.ok(requestQuery(long('x_a')).length < 4100);
  assert.notEqual(requestQuery(long('x_a')), requestQuery(long('x_b')));
});

// @test-kind security: every literal value of a request that a client can send, malformed ones included, stays out of the log
test('values stay hidden in double quotes, unclosed texts, comments, CDATA and malformed tags', () => {
  const filters = {
    'name eq "Bob"': 'name eq ?',
    'name eq "Bob \\"B\\" Ray" and x_n eq 5': 'name eq ? and x_n eq ?',
    'name eq "Bob': 'name eq ?',
    'name eq "Bob\\\nRay" and x_n eq 5': 'name eq ?',
    "name eq Bob\u00a0\t , 'Ray' or x_n eq 5": 'name eq ? or x_n eq ?',
    "name eq 'Bob''s' 'Ray'": 'name eq ?',
    'x_id eq 5b000000-0000-4000-8000-000000000001': 'x_id eq ?',
  };
  for (const [filter, expected] of Object.entries(filters))
    assert.equal(requestQuery(`?$filter=${encodeURIComponent(filter)}`), `$filter=${expected}`);
  const fetches = {
    '<fetch><![CDATA[Bob]]>Ray</fetch>': '<fetch>??</fetch>',
    '<fetch><![CDATA[Bob': '<fetch>?',
    '<fetch><!-- Bob': '<fetch>',
    "<condition attribute = 'x_a' value='Bob > Ray' /><value>Bob": '<condition attribute="x_a" value="?"/><value>?',
    '<condition value="Bob': '<condition value="?">',
    '<condition x_a Bob value = "Ray"  operator="eq">': '<condition value="?" operator="eq">',
  };
  for (const [xml, expected] of Object.entries(fetches))
    assert.equal(requestQuery(`?fetchXml=${encodeURIComponent(xml)}`), `fetchXml=${expected}`);
});

// @test-kind security: a query from a request must not pin the event loop with backtracking; a repeated search of these texts would take many minutes
test('queries of 1 MiB with unclosed texts, long names and long white space are read in one pass', () => {
  const long = (unit) => unit.repeat((1024 * 1024) / unit.length);
  const filter = (text) => requestQuery(`?$filter=${encodeURIComponent(text)}`);
  // Each of the escaped quotes could start a text, and none of these texts ends.
  assert.equal(filter(`name eq "${long('\\"')}\\\n`), '$filter=name eq ? ');
  assert.equal(filter(`name eq '${long("''")}`), '$filter=name eq ?');
  assert.equal(filter(`name eq 5${long(' ')}`), '$filter=name eq ? ');
  const fetch = (text) => requestQuery(`?fetchXml=${encodeURIComponent(text)}`);
  assert.equal(fetch(`<fetch ${long('a')}>`), 'fetchXml=<fetch>');
  assert.equal(fetch(`<fetch a${long(' ')}>`), 'fetchXml=<fetch>');
  assert.equal(fetch(`<fetch ${long('a ')}top="5">`), 'fetchXml=<fetch top="5">');
  assert.equal(fetch(long('<')), 'fetchXml=?');
});

// @test-kind security: a bare word where a value belongs is a value that a client forgot to quote, so it stays out of the log
test('unquoted values in function arguments and lists are hidden, and names stay', () => {
  const filters = {
    'contains(name,Bob)': 'contains(name,?)',
    'name in (Bob,Al)': 'name in (?)',
    'not contains(name,Bob) and (x_a eq Al or x_b eq null)': 'not contains(name,?) and (x_a eq ? or x_b eq null)',
    'x/any(o:o/name eq Bob and o/x_n gt 5)': 'x/any(o:o/name eq ? and o/x_n gt ?)',
    'year(createdon) eq 2024': 'year(createdon) eq ?',
  };
  for (const [filter, expected] of Object.entries(filters))
    assert.equal(requestQuery(`?$filter=${encodeURIComponent(filter)}`), `$filter=${expected}`);
  for (const filter of [
    'contains(tolower(name),tolower(Bob))',
    'name eq Smith, Bob',
    'name eq (Bob)',
    'contains(name,Al or Bob)',
    "Microsoft.Dynamics.CRM.In(PropertyName='x_a',PropertyValues=[Al,Bob])",
    'startswith(x_a,Bob) or indexof(x_b,Bob) eq 1',
  ])
    assert.doesNotMatch(requestQuery(`?$filter=${encodeURIComponent(filter)}`), /Bob/, filter);
  for (const query of [
    '$select=x_a,x_b',
    '$orderby=x_a desc,x_b asc',
    '$expand=x_lines($select=x_a,x_b;$orderby=x_a desc,x_b),x_other',
    '$apply=groupby((x_a,x_b),aggregate(x_c with sum as x_d,$count as x_n))',
  ])
    assert.equal(requestQuery(`?${query}`), query);
});

// @test-kind security: a query from a request must not pin the event loop, however deep or long its lists are
test('queries of 1 MiB with nested functions and long lists are read in one pass', () => {
  for (const unit of ['a(', ')', 'a(b,', 'in (a,', 'a,', 'a=', 'x;']) {
    const text = unit.repeat((1024 * 1024) / unit.length);
    assert.ok(requestQuery(`?$filter=${encodeURIComponent(text)}`).length < 4100, unit);
  }
});
