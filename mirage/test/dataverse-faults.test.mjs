// @test-kind contract: dataverse.faults simulates delays and failures for client tests; a local model, not recorded.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createDataverseFaults } from '../lib/dataverse-faults.mjs';
import { dataverseSettings, FAULT_OPERATIONS, faultRules } from '../lib/dataverse-settings.mjs';
import { FAULT_ANSWERS, FAULT_METHODS, MAX_FAULT_DELAY_MS, MAX_FAULT_RULES } from '../lib/simulation-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { DataStore } from '../lib/data.mjs';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { simulatorAdmin } from './support/simulator-admin.mjs';

const APP_ID = '44444444-4444-4444-8444-444444444444';
const SECRET_VAR = 'PAQVILO_FAULTS_TEST_SECRET';
const API = '/api/data/v9.2/';
const MAPPINGS = { x_project: { logicalName: 'x_project', entitySet: 'x_projects' } };

// An adapter alone, and what it decides for a request: the rule number it marks and the delay it drew.
function engine(rules, options = {}) {
  const delays = [];
  const faults = createDataverseFaults({ rules, store: { state: { mappings: MAPPINGS } }, ...options });
  const span = { set: (attributes) => delays.push(attributes.simulatedDelayMs) };
  const decide = (method, target) => {
    let rule = 0;
    const res = { setHeader: (name, value) => (rule = Number(value)), destroyed: true, destroy() {} };
    res.req = { resume() {} };
    void faults.intercept({ method, pathname: `${API}${target}`, requestId: 'r', span }, res);
    return rule;
  };
  return { faults, delays, decide };
}

// `runtime` null is the Power Pages host; 'dataverse-api' the standalone one. Both mount the listener and the
// administration.
async function start(t, dataverse = {}, runtime = null) {
  process.env[SECRET_VAR] = 'faults-test-secret';
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-dataverse-faults-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, 'website.yml'), 'adx_websiteid: site\nadx_name: Contoso\n');
  const app = await createSimulator({
    ...(runtime ? { runtime: { kind: runtime }, projectRoot: directory } : { sourceDir: directory }),
    watch: false,
    dataverse: {
      enabled: true,
      applications: [
        {
          appId: APP_ID,
          displayName: 'Contoso client',
          secretEnvironmentVariable: SECRET_VAR,
          roles: ['System Administrator'],
        },
      ],
      ...dataverse,
    },
  });
  ownedFixture(t).add(() => app.close());
  const admin = simulatorAdmin(app);
  const tokenRequest = () =>
    fetch(`${app.dataverse.authority}/oauth2/v2.0/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: APP_ID,
        client_secret: process.env[SECRET_VAR],
        scope: `${app.dataverse.origin}/.default`,
      }),
    });
  const { access_token: token } = await (await tokenRequest()).json();
  const call = (target, { method = 'GET', body, headers = {}, signal } = {}) =>
    fetch(`${app.dataverse.origin}${API}${target}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body),
      signal,
    });
  const setFaults = (faults) => admin('/dataverse/environment', { method: 'PATCH', body: { faults } });
  const named = async (name) => {
    const response = await call(`accounts?$select=name&$filter=name eq '${name}'`);
    assert.equal(response.status, 200);
    return (await response.json()).value.length;
  };
  // The Power Pages host answers the findings as a list, the standalone one beside their counts.
  const faultFinding = async () => {
    const { body } = await admin('/diagnostics');
    return (body.diagnostics ?? body).find((entry) => entry.code === 'DATAVERSE_FAULTS_ACTIVE');
  };
  return { app, admin, call, setFaults, tokenRequest, named, faultFinding };
}

test('dataverse.faults takes checked rules only and is absent unless it is set', () => {
  assert.equal(Object.hasOwn(dataverseSettings({ enabled: true }), 'faults'), false);
  assert.equal(Object.hasOwn(dataverseSettings({ faults: null }), 'faults'), false);
  const rules = [
    { table: 'x_project', operation: 'create', method: 'post', share: 0.5, seed: 3, answer: 503, retryAfter: 2 },
    { delayMs: [10, 20], times: 1 },
    { answer: 'drop' },
    { answer: 'timeout', delayMs: 0 },
    { answer: 500 },
  ];
  const checked = dataverseSettings({ faults: rules }).faults;
  assert.deepEqual(checked, [{ ...rules[0], method: 'POST' }, ...rules.slice(1)]);
  // Operations are read in any letter case, as the Web API message names are written.
  assert.equal(faultRules([{ operation: 'CreateMultiple', answer: 503 }])[0].operation, 'createMultiple');
  // A checked list is valid input again, as a host that receives normalized settings needs.
  assert.deepEqual(faultRules(checked), checked);
  for (const [value, message] of [
    [{}, /faults must be a list of at most 50 rules/],
    [Array.from({ length: 51 }, () => ({ answer: 503 })), /at most 50 rules/],
    [[{ answer: 503, tabel: 'x' }], /Unknown dataverse\.faults\[0\] key 'tabel'; expected table/],
    [[{ table: 'x_project' }], /faults\[0\] needs delayMs, answer or both/],
    [[{ answer: 502 }], /answer must be one of 503, 500, 429, timeout, drop/],
    [[{ answer: '503' }], /answer must be one of/],
    [[{ answer: 503, operation: 'write' }], /operation must be one of read, create, update, delete, action, batch/],
    [[{ answer: 503, path: 'api/data' }], /path must be the start of a URL path/],
    [[{ answer: 503, method: 'HEAD' }], /method must be one of GET, POST, PATCH, PUT, DELETE/],
    [[{ answer: 503, share: 2 }], /share must be a number from 0 to 1/],
    [[{ answer: 503, share: '0.5' }], /share must be a number from 0 to 1/],
    [[{ answer: 503, seed: -1 }], /seed must be an integer from 0/],
    [[{ answer: 503, times: 0 }], /times must be an integer from 1/],
    [[{ delayMs: -1 }], /delayMs must be whole milliseconds from 0 to 300000/],
    [[{ delayMs: [20, 10] }], /delayMs must be/],
    [[{ delayMs: [1, 2, 3] }], /delayMs must be/],
    [[{ delayMs: 300001 }], /delayMs must be/],
    [[{ answer: 500, retryAfter: 1 }], /retryAfter is sent only with answer 503 or 429/],
    [[{ answer: 429, retryAfter: -1 }], /retryAfter must be an integer from 0 to 86400/],
  ])
    assert.throws(() => dataverseSettings({ faults: value }), message, JSON.stringify(value).slice(0, 80));
});

test('every listed answer and method and the highest numbers are taken, and one more is refused', () => {
  const rules = [
    ...FAULT_ANSWERS.map((answer) => ({ answer })),
    ...FAULT_METHODS.map((method) => ({ method, answer: 503 })),
    { delayMs: MAX_FAULT_DELAY_MS },
  ];
  assert.deepEqual(faultRules(rules), rules);
  assert.throws(() => faultRules([{ delayMs: MAX_FAULT_DELAY_MS + 1 }]), /delayMs must be/);
  const many = (length) => Array.from({ length }, () => ({ answer: 503 }));
  assert.equal(faultRules(many(MAX_FAULT_RULES)).length, MAX_FAULT_RULES);
  assert.throws(() => faultRules(many(MAX_FAULT_RULES + 1)), /a list of at most/);
});

test('a rule finds a table whose mapping names only its entity set', () => {
  const { decide } = engine([{ table: 'x_plain', answer: 503 }], {
    store: { state: { mappings: { ...MAPPINGS, x_plain: { entitySet: 'x_plains' } } } },
  });
  assert.equal(decide('GET', 'x_plains'), 1);
  assert.equal(decide('GET', 'x_projects'), 0);
});

test('a rule names requests by method, operation and table, and the first that does decides', () => {
  const operations = FAULT_OPERATIONS;
  const { decide } = engine(operations.map((operation) => ({ operation, answer: 503 })));
  const operationOf = (method, target) => operations[decide(method, target) - 1] ?? null;
  const id = '(11111111-1111-4111-8111-111111111111)';
  for (const [method, target, operation] of [
    ['GET', 'x_projects', 'read'],
    ['GET', `x_projects${id}`, 'read'],
    ['GET', 'WhoAmI', 'read'],
    ['GET', '$metadata', 'read'],
    ['POST', 'x_projects', 'create'],
    ['POST', `x_projects${id}/x_project_x_task`, 'create'],
    ['PATCH', `x_projects${id}`, 'update'],
    ['PUT', `x_projects${id}/x_name`, 'update'],
    ['DELETE', `x_projects${id}/x_name`, 'update'],
    ['POST', `x_projects${id}/x_project_x_task/$ref`, 'update'],
    ['DELETE', `x_projects${id}/x_project_x_task/$ref`, 'update'],
    ['DELETE', `x_projects${id}`, 'delete'],
    ['POST', 'WinOpportunity', 'action'],
    ['POST', `x_projects${id}/Microsoft.Dynamics.CRM.x_Approve`, 'action'],
    ['POST', '$batch', 'batch'],
    ['POST', 'x_projects/Microsoft.Dynamics.CRM.CreateMultiple', 'createMultiple'],
    ['POST', 'x_projects/Microsoft.Dynamics.CRM.UpdateMultiple', 'updateMultiple'],
    ['POST', 'x_projects/Microsoft.Dynamics.CRM.UpsertMultiple', 'upsertMultiple'],
    ['POST', 'x_projects/Microsoft.Dynamics.CRM.DeleteMultiple', 'deleteMultiple'],
  ])
    assert.equal(operationOf(method, target), operation, `${method} ${target}`);

  const tables = engine([
    { table: 'x_project', method: 'GET', answer: 500 },
    { table: 'x_projects', answer: 503 },
    { answer: 'drop' },
  ]);
  assert.equal(tables.decide('GET', 'x_projects'), 1);
  // The entity set name reads as the table too.
  assert.equal(tables.decide('POST', 'x_projects'), 2);
  assert.equal(tables.decide('GET', 'x_others'), 3);
  // A $batch names no table: only a rule without one takes it.
  assert.equal(tables.decide('POST', '$batch'), 3);

  const paths = engine([{ path: `${API}WhoAmI`, answer: 503 }]);
  assert.equal(paths.decide('GET', 'whoami'), 1);
  assert.equal(paths.decide('GET', 'x_projects'), 0);
});

test('a delay takes real time while the simulated clock stands still', async (t) => {
  const store = await new DataStore().init();
  const api = await startDataverseApi({
    store,
    settings: dataverseSettings({ faults: [{ delayMs: 200 }] }),
    clock: () => Date.UTC(2030, 0, 1),
    log: () => {},
  });
  t.after(() => api.close());
  const started = performance.now();
  const response = await fetch(`${api.origin}${API}WhoAmI`);
  assert.ok(performance.now() - started >= 190);
  assert.equal(response.headers.get('x-sim-fault'), '1');
  // No token: the delayed request is answered as it would have been.
  assert.equal(response.status, 401);
});

test('share is reproducible from the seed and the count of matching requests', () => {
  const run = (rule) => {
    const { decide } = engine([rule]);
    return Array.from({ length: 1000 }, () => (decide('GET', 'x_projects') ? 1 : 0)).join('');
  };
  const count = (pattern) => [...pattern].filter((hit) => hit === '1').length;
  const first = run({ share: 0.3, seed: 1, answer: 503 });
  assert.ok(count(first) > 260 && count(first) < 340, `${count(first)} of 1000 at share 0.3`);
  assert.equal(run({ share: 0.3, seed: 1, answer: 503 }), first);
  assert.notEqual(run({ share: 0.3, seed: 2, answer: 503 }), first);
  assert.equal(count(run({ share: 0, answer: 503 })), 0);
  assert.equal(count(run({ share: 1, answer: 503 })), 1000);
  assert.equal(count(run({ answer: 503 })), 1000);
});

test('times bounds how often a rule acts, a used up rule lets the next one take over', () => {
  const { decide, faults } = engine([
    { times: 2, answer: 503 },
    { delayMs: 1, times: 1 },
  ]);
  assert.deepEqual(
    Array.from({ length: 4 }, () => decide('GET', 'x_projects')),
    [1, 1, 2, 0],
  );
  assert.deepEqual(
    faults.report().map(({ matched, applied }) => [matched, applied]),
    [
      [2, 2],
      [1, 1],
    ],
  );
  faults.reset();
  assert.equal(decide('GET', 'x_projects'), 1);
});

test('a range delay is drawn inside its bounds and repeats with the seed', () => {
  const delays = () => {
    const drawn = engine([{ delayMs: [20, 40], seed: 5 }]);
    for (let i = 0; i < 50; i++) drawn.decide('GET', 'x_projects');
    return drawn.delays;
  };
  const first = delays();
  assert.ok(first.every((ms) => Number.isInteger(ms) && ms >= 20 && ms <= 40));
  assert.ok(new Set(first).size > 5);
  assert.deepEqual(delays(), first);
});

test('a request held for a timeout is closed without an answer after the bounded maximum', async (t) => {
  const { faults } = engine([{ answer: 'timeout' }], { holdMs: 50 });
  let outcome;
  const server = http.createServer(async (req, res) => {
    outcome = await faults.intercept({ method: 'GET', pathname: `${API}x_projects`, requestId: 'r' }, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const started = Date.now();
  await assert.rejects(fetch(`http://127.0.0.1:${server.address().port}/`));
  assert.ok(Date.now() - started >= 45);
  assert.equal(outcome.closed, true);
  assert.equal(outcome.error.message, 'dataverse.faults rule 1 closed the connection');
});

test('without the setting the listener serves as before, with no mark, status entry or finding', async (t) => {
  const { app, admin, call, faultFinding } = await start(t);
  const response = await call('WhoAmI');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-sim-fault'), null);
  assert.equal(Object.hasOwn(app.state().dataverse, 'faults'), false);
  assert.equal(Object.hasOwn((await admin('/dataverse')).body.environment, 'faults'), false);
  assert.equal(await faultFinding(), undefined);
});

test('a 429 can throttle just two reads of one table without consuming the caller’s service limits', async (t) => {
  const { call, setFaults } = await start(t, {
    faults: [{ table: 'account', operation: 'read', answer: 429, retryAfter: 5, times: 2 }],
    serviceProtection: { requestsPer300s: 3 },
  });
  assert.equal((await call('accounts', { method: 'POST', body: { name: 'A' } })).status, 204);
  for (let i = 0; i < 2; i++) {
    const response = await call('accounts?$select=name');
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '5');
    assert.equal(response.headers.get('x-sim-fault'), '1');
    assert.equal((await response.json()).error.code, '0x80072322');
    if (i === 0) assert.equal((await call('contacts')).status, 200);
  }
  assert.equal((await call('accounts')).status, 200);
  const limited = await call('accounts');
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('x-sim-fault'), null);

  assert.equal((await setFaults([{ table: 'account', answer: 429 }])).status, 200);
  const throttled = await call('accounts');
  assert.equal(throttled.status, 429);
  assert.equal(throttled.headers.get('x-sim-fault'), '1');
  assert.equal(throttled.headers.get('retry-after'), '1');
});

test('rules are set and cleared while the runtime runs, named in status and diagnostics, and a failed write stores nothing', async (t) => {
  const { app, admin, call, setFaults, tokenRequest, named, faultFinding } = await start(t);
  const create = (name) => call('accounts', { method: 'POST', body: { name } });

  const patched = await setFaults([{ table: 'account', operation: 'create', answer: 503, retryAfter: 7 }]);
  assert.equal(patched.status, 200);
  assert.deepEqual(patched.body.faults, [{ table: 'account', operation: 'create', answer: 503, retryAfter: 7 }]);

  const revision = app.state().revision;
  const unavailable = await create('Contoso 503');
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get('retry-after'), '7');
  assert.equal(unavailable.headers.get('x-sim-fault'), '1');
  assert.equal(unavailable.headers.get('odata-version'), '4.0');
  assert.match(unavailable.headers.get('content-type'), /^application\/json/);
  assert.deepEqual(await unavailable.json(), {
    error: { code: '', message: 'Service Unavailable. (Simulated by dataverse.faults rule 1.)' },
  });
  // A browser app on another origin reads the status and Retry-After.
  const crossOrigin = await call('accounts', {
    method: 'POST',
    body: { name: 'Contoso 503' },
    headers: { origin: 'http://localhost:3000' },
  });
  assert.equal(crossOrigin.headers.get('access-control-allow-origin'), '*');
  assert.match(crossOrigin.headers.get('access-control-expose-headers'), /Retry-After/);
  // A preflight is not one of the requests.
  const preflight = await call('accounts', {
    method: 'OPTIONS',
    headers: { origin: 'http://localhost:3000', 'access-control-request-method': 'POST' },
  });
  assert.equal(preflight.status, 200);
  assert.equal(await named('Contoso 503'), 0, 'a read is not named by the rule and finds no row');
  assert.equal(app.state().revision, revision, 'the refused writes changed no stored state');

  const status = app.state().dataverse.faults;
  assert.deepEqual(
    status.map(({ rule, table, matched, applied }) => ({ rule, table, matched, applied })),
    [{ rule: 1, table: 'account', matched: 2, applied: 2 }],
  );
  assert.equal((await admin('/dataverse')).body.faults.length, 1);
  const finding = await faultFinding();
  assert.equal(finding.severity, 'warning');
  assert.match(finding.message, /rule 1 \(create account\): answer 503/);

  for (const answer of [500, 'drop', 'timeout']) {
    await setFaults([{ method: 'POST', answer }]);
    const name = `Contoso ${answer}`;
    if (answer === 500) {
      const failed = await create(name);
      assert.equal(failed.status, 500);
      assert.equal((await failed.json()).error.code, '0x80040216');
    } else if (answer === 'drop') await assert.rejects(create(name), TypeError);
    else
      await assert.rejects(
        call('accounts', { method: 'POST', body: { name }, signal: AbortSignal.timeout(300) }),
        (error) => error.name === 'TimeoutError',
      );
    assert.equal(await named(name), 0, `${answer} stores nothing`);
  }

  // A $batch is one request: its change set does not run.
  await setFaults([
    { table: 'account', answer: 503 },
    { operation: 'create', answer: 503 },
    { method: 'POST', answer: 'drop' },
  ]);
  const batch = [
    '--batch_x',
    'Content-Type: multipart/mixed; boundary=changeset_x',
    '',
    '--changeset_x',
    'Content-Type: application/http',
    'Content-Transfer-Encoding: binary',
    'Content-ID: 1',
    '',
    `POST ${app.dataverse.origin}${API}accounts HTTP/1.1`,
    'Content-Type: application/json',
    '',
    '{"name":"Contoso batch"}',
    '--changeset_x--',
    '--batch_x--',
    '',
  ].join('\r\n');
  const sendBatch = () =>
    call('$batch', { method: 'POST', body: batch, headers: { 'content-type': 'multipart/mixed; boundary=batch_x' } });
  await assert.rejects(sendBatch(), TypeError);
  await setFaults(null);
  assert.equal(await named('Contoso batch'), 0);

  // Invalid rules change nothing, and the administration keeps its token check.
  await setFaults([{ answer: 503 }]);
  const refused = await setFaults([{ answer: 418 }]);
  assert.equal(refused.status, 400);
  assert.match(refused.body.error.message, /faults\[0\]\.answer must be one of/);
  const forged = await fetch(`${app.url}/_sim/api/dataverse/environment`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: '{"faults":[]}',
  });
  assert.equal(forged.status, 403);
  // A rule for every request leaves the token endpoint and the administration alone.
  assert.equal((await call('WhoAmI')).status, 503);
  assert.equal((await tokenRequest()).status, 200);
  assert.equal((await admin('/status')).status, 200);

  await setFaults([]);
  assert.equal((await create('Contoso after')).status, 204);
  assert.equal(await named('Contoso after'), 1);
  assert.equal(Object.hasOwn(app.state().dataverse, 'faults'), false);
  assert.equal(await faultFinding(), undefined);
});

test('the standalone runtime takes the same rules, status entry and finding', async (t) => {
  const { app, admin, call, setFaults, faultFinding } = await start(t, {}, 'dataverse-api');
  assert.equal((await call('WhoAmI')).status, 200);
  assert.equal((await setFaults([{ operation: 'read', answer: 503 }])).status, 200);
  const refused = await call('WhoAmI');
  assert.equal(refused.status, 503);
  assert.equal(refused.headers.get('x-sim-fault'), '1');
  assert.equal(refused.headers.get('retry-after'), null);
  assert.equal(app.state().dataverse.faults[0].applied, 1);
  assert.equal((await admin('/dataverse')).body.faults[0].applied, 1);
  assert.match((await faultFinding()).message, /rule 1 \(read\): answer 503/);
  await setFaults(null);
  assert.equal((await call('WhoAmI')).status, 200);
  assert.equal(await faultFinding(), undefined);
});

test('a read, each single and bulk write and a whole $batch can be failed by name, and change nothing', async (t) => {
  const { app, call, setFaults } = await start(t, {}, 'dataverse-api');
  const made = await call('accounts', {
    method: 'POST',
    body: { name: 'Contoso' },
    headers: { prefer: 'return=representation' },
  });
  assert.equal(made.status, 201);
  const { accountid } = await made.json();
  const row = { '@odata.type': 'Microsoft.Dynamics.CRM.account', accountid, name: 'Contoso changed' };
  const bulk = (name) => [`accounts/Microsoft.Dynamics.CRM.${name}`, { method: 'POST', body: { Targets: [row] } }];
  const requests = {
    read: [`accounts(${accountid})`, {}],
    create: ['accounts', { method: 'POST', body: { name: 'Contoso second' } }],
    update: [`accounts(${accountid})`, { method: 'PATCH', body: { name: 'Contoso changed' } }],
    delete: [`accounts(${accountid})`, { method: 'DELETE' }],
    batch: [
      '$batch',
      {
        method: 'POST',
        body: '--batch_x--\r\n',
        headers: { 'content-type': 'multipart/mixed; boundary=batch_x' },
      },
    ],
    createMultiple: bulk('CreateMultiple'),
    updateMultiple: bulk('UpdateMultiple'),
    upsertMultiple: bulk('UpsertMultiple'),
    deleteMultiple: bulk('DeleteMultiple'),
  };
  const send = ([target, options]) => call(target, options);
  const revision = app.state().revision;
  for (const [operation, request] of Object.entries(requests)) {
    assert.equal((await setFaults([{ operation, answer: 503 }])).status, 200);
    const refused = await send(request);
    assert.equal(refused.status, 503, operation);
    assert.equal(refused.headers.get('x-sim-fault'), '1', operation);
    // Another operation passes the rule.
    if (operation !== 'read') assert.equal((await send(requests.read)).status, 200, `read while ${operation} fails`);
    assert.equal(app.state().dataverse.faults[0].applied, 1, operation);
    // A table rule takes the table's requests; a $batch names no table.
    await setFaults([{ table: 'account', answer: 503 }]);
    const byTable = await send(request);
    if (operation === 'batch') assert.equal(byTable.headers.get('x-sim-fault'), null);
    else assert.equal(byTable.status, 503, `${operation} by table`);
  }
  assert.equal(app.state().revision, revision, 'no refused request changed stored state');
});

test('configured delays hold back one request only, and setting the list again counts from the start', async (t) => {
  const rules = [{ table: 'account', delayMs: 400, times: 1 }];
  const { admin, call, setFaults } = await start(t, { faults: rules });
  assert.deepEqual((await admin('/dataverse')).body.environment.faults, rules);
  const timed = async (target) => {
    const started = performance.now();
    const response = await call(target);
    return { response, ms: performance.now() - started, ended: performance.now() };
  };
  const [slow, quick] = await Promise.all([timed('accounts'), timed('contacts')]);
  assert.equal(slow.response.status, 200);
  assert.equal(slow.response.headers.get('x-sim-fault'), '1');
  assert.ok(slow.ms >= 390, `${slow.ms} ms`);
  assert.equal(quick.response.headers.get('x-sim-fault'), null);
  assert.ok(quick.ended < slow.ended, 'another request is answered while one waits');
  assert.equal((await call('accounts')).headers.get('x-sim-fault'), null, 'used up');
  await setFaults(rules);
  assert.equal((await call('accounts')).headers.get('x-sim-fault'), '1');
});

test('stopping the runtime ends held and delayed requests at once, and a delayed write does not run', async (t) => {
  const { app, call } = await start(t, {
    faults: [
      { operation: 'read', answer: 'timeout' },
      { operation: 'create', delayMs: 300000 },
    ],
  });
  const held = assert.rejects(call('accounts'), TypeError);
  const delayed = assert.rejects(call('accounts', { method: 'POST', body: { name: 'Contoso late' } }), TypeError);
  while (app.state().dataverse.faults.some((rule) => rule.applied === 0))
    await new Promise((resolve) => setTimeout(resolve, 10));
  const started = performance.now();
  await app.close();
  await Promise.all([held, delayed]);
  assert.ok(performance.now() - started < 10000);
});
