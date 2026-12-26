// Server objects in exported server logic, through runExportedServerLogic (the production caller), not the bare worker:
// environment variables, Dataverse.InvokeCustomApi, CloudFlow.TriggerAsync, HttpClient (loopback contract) and Logger.
// @test-kind contract: exported server logic, custom API bridges and connector envelopes over invented fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { createOrganizationRuntime } from '../lib/dataverse-organization.mjs';
import { sourceOrganizationExtensions } from '../lib/source-organization-extensions.mjs';
import { organizationCustomApi, runExportedServerLogic } from '../lib/exported-operations.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const SITE = '77777777-7777-4777-8777-777777777730';
const CONTACT = '77777777-7777-4777-8777-777777777731';
const portal = { settings: {}, website: { id: SITE, name: 'Invented site' } };
// These tests are about the bridges, not the local 5 s bound: each run has the platform's default limit
// (ServerLogic/TimeoutInSeconds 120), so a loaded machine cannot end it early.
const PLATFORM_DEFAULT_TIMEOUT_MS = 120_000;
const identity = { id: CONTACT, contactId: CONTACT, roleIds: ['77777777-7777-4777-8777-777777777732'] };

async function logic(t, code) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'server-logic-bridges-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'logic.js'), code);
  return { name: 'invented', file: await fs.realpath(path.join(dir, 'logic.js')) };
}
const run = async (t, code, options = {}) =>
  JSON.parse(
    await runExportedServerLogic({
      record: await logic(t, code),
      portal,
      store: options.store ?? { state: emptyState() },
      identity,
      method: 'POST',
      operation: 'post',
      timeout: PLATFORM_DEFAULT_TIMEOUT_MS,
      ...options,
    }),
  );

// @test-kind security: server code never receives a Secret environment variable value
test('Server.EnvironmentVariable.get reads the store effective values when the caller passes none; a Secret answers null', async (t) => {
  const state = emptyState();
  state.tables.environmentvariabledefinition = [
    {
      environmentvariabledefinitionid: '77777777-7777-4777-8777-777777777740',
      schemaname: 'fx_SitePath',
      type: 100000000,
      defaultvalue: '/invented/',
    },
    {
      environmentvariabledefinitionid: '77777777-7777-4777-8777-777777777741',
      schemaname: 'fx_Key',
      type: 100000005,
      defaultvalue: 'https://fx.vault.example.test/secrets/key',
    },
  ];
  state.tables.environmentvariablevalue = [];
  const diagnostics = [];
  const result = await run(
    t,
    "function post(){ return [Server.EnvironmentVariable.get('FX_SITEPATH'), Server.EnvironmentVariable.get('fx_Key')]; }",
    { store: { state }, services: { diagnostic: (entry) => diagnostics.push(entry) } },
  );
  assert.deepEqual(result, ['/invented/', null]);
  assert.deepEqual(
    diagnostics.map((entry) => entry.code),
    ['SECRET_NOT_EXPOSED_TO_SERVER_LOGIC'],
  );
  assert.ok(diagnostics[0].operationId);
  assert.doesNotMatch(JSON.stringify(diagnostics), /vault/);
});

test('a custom API function parameter keeps commas inside its quoted literal', async (t) => {
  const store = await new DataStore({ state: emptyState() }).init();
  const handler = async (context) => ({ outputs: { Result: `echo:${context.inputs.Text}` } });
  const organization = await createOrganizationRuntime({
    store,
    extensions: await sourceOrganizationExtensions({ customApis: new Map([['fx_echo', { handler }]]) }),
    settings: dataverseSettings({ enabled: false }),
  });
  ownedFixture(t).add(() => organization.close());
  const api = await store.create(
    'customapi',
    { uniquename: 'fx_Echo', name: 'Echo', bindingtype: 0, isfunction: true },
    { admin: true },
  );
  const customApiid = { id: api.customapiid, logical_name: 'customapi' };
  await store.create(
    'customapirequestparameter',
    { uniquename: 'Text', name: 'Text', type: 10, isoptional: false, customapiid: customApiid },
    { admin: true },
  );
  await store.create(
    'customapiresponseproperty',
    { uniquename: 'Result', name: 'Result', type: 10, customapiid: customApiid },
    { admin: true },
  );
  const system =
    store.tableRows('systemuser').find((row) => /SYSTEM/i.test(String(row.fullname ?? row.domainname ?? ''))) ??
    store.tableRows('systemuser')[0];
  const invoke = organizationCustomApi(organization, { principal: system.systemuserid });
  const response = await invoke({ method: 'GET', url: "fx_Echo(Text='a,b')" });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.Result, 'echo:a,b');
});

test('Dataverse.InvokeCustomApi runs the custom API through the organization', async (t) => {
  const store = await new DataStore({ state: emptyState() }).init();
  const callers = [];
  const handler = async (context) => {
    callers.push(context.caller);
    return { outputs: { Result: `echo:${context.inputs.Text}` } };
  };
  const organization = await createOrganizationRuntime({
    store,
    extensions: await sourceOrganizationExtensions({ customApis: new Map([['fx_echo', { handler }]]) }),
    settings: dataverseSettings({ enabled: false }),
  });
  ownedFixture(t).add(() => organization.close());
  await (async () => {
    const api = await store.create(
      'customapi',
      { uniquename: 'fx_Echo', name: 'Echo', bindingtype: 0, isfunction: false },
      { admin: true },
    );
    const id = api.customapiid;
    await store.create(
      'customapirequestparameter',
      { uniquename: 'Text', name: 'Text', type: 10, isoptional: false, customapiid: { id, logical_name: 'customapi' } },
      { admin: true },
    );
    await store.create(
      'customapiresponseproperty',
      { uniquename: 'Result', name: 'Result', type: 10, customapiid: { id, logical_name: 'customapi' } },
      { admin: true },
    );
  })();
  const system =
    store.tableRows('systemuser').find((row) => /SYSTEM/i.test(String(row.fullname ?? row.domainname ?? ''))) ??
    store.tableRows('systemuser')[0];
  const notes = [];
  const services = {
    invokeCustomApi: organizationCustomApi(organization, { principal: system.systemuserid }),
    diagnostic: (entry) => notes.push(entry),
  };
  const [ok, missing] = await run(
    t,
    "function post(){ return [JSON.parse(Server.Connector.Dataverse.InvokeCustomApi('post', 'fx_Echo', JSON.stringify({ Text: 'hi' }))), JSON.parse(Server.Connector.Dataverse.InvokeCustomApi('post', 'fx_Missing', '{}'))]; }",
    { services },
  );
  assert.equal(ok.StatusCode, 200, JSON.stringify(ok));
  assert.equal(ok.IsSuccessStatusCode, true);
  assert.equal(JSON.parse(ok.Body).Result, 'echo:hi');
  assert.equal(callers.length, 1);
  assert.deepEqual([missing.StatusCode, missing.IsSuccessStatusCode], [400, false]);
  // The hosted text names no cause: the finding does, with the name of the server logic.
  assert.doesNotMatch(missing.ServerErrorMessage, /segment/);
  assert.deepEqual(
    notes.map(({ code, name, message }) => [code, name, message]),
    [
      [
        'SERVER_LOGIC_CUSTOM_API_REFUSED',
        'invented',
        "InvokeCustomApi post fx_Missing: Resource not found for the segment 'fx_Missing'.",
      ],
    ],
  );
  // sl-dec21 demo unbound action, two runs. The connector's API version is independent of the standalone API.
  const hosted = await run(
    t,
    `function post(){return Server.Connector.Dataverse.InvokeCustomApi('post','fx_Echo','{"Text":"hi"}');}`,
    { services, hosted: true },
  );
  assert.equal(hosted.StatusCode, 200);
  assert.match(
    JSON.parse(hosted.Body)['@odata.context'],
    /\/api\/data\/v9\.1\/\$metadata#Microsoft\.Dynamics\.CRM\.fx_EchoResponse$/,
  );
  assert.equal(JSON.parse(hosted.Body).Result, 'echo:hi');
  assert.ok(hosted.Headers.REQ_ID);
  assert.equal(hosted.Headers.REQ_ID, hosted.Headers['x-ms-service-request-id']);
  assert.equal(hosted.Headers['Content-Type'], 'application/json; odata.metadata=minimal');
  assert.equal(hosted.Headers['OData-Version'], '4.0');
  assert.equal(hosted.Headers.Allow, 'OPTIONS, GET, HEAD, POST');
  assert.equal(hosted.Headers.Public, 'OPTIONS,GET,HEAD,POST');
  assert.equal(hosted.Headers['Cache-Control'], 'no-cache');
  // Without the host service the bridge answers an error envelope, never a success.
  const unwired = await run(
    t,
    "function post(){ return JSON.parse(Server.Connector.Dataverse.InvokeCustomApi('post', 'fx_Echo', '{}')); }",
  );
  assert.deepEqual([unwired.StatusCode, unwired.IsSuccessStatusCode, unwired.ServerError], [501, false, true]);
});

// @test-kind security: a caller without the web role cannot trigger a cloud flow
test('CloudFlow.TriggerAsync answers the trigger pipeline envelope, including the web-role refusal and 202', async (t) => {
  const calls = [];
  const triggerFlow = async ({ flowId, payload, identity: caller }) => {
    calls.push({ flowId, payload });
    if (!caller?.roleIds?.length) return { status: 403, body: { error: 'Forbidden' } };
    return flowId.endsWith('51') ? { status: 202, body: null } : { status: 200, body: { Echo: payload.Location } };
  };
  const code =
    "async function post(){ const a = JSON.parse(await Server.Connector.CloudFlow.TriggerAsync('{77777777-7777-4777-8777-777777777750}', JSON.stringify({ Location: 'Invented' }))); const b = JSON.parse(await Server.Connector.CloudFlow.TriggerAsync('77777777-7777-4777-8777-777777777751')); return [a, b]; }";
  const siteUrl = 'http://127.0.0.1:12345/';
  const [answered, accepted] = await run(t, code, { siteUrl, services: { triggerFlow } });
  assert.deepEqual(
    [answered.StatusCode, answered.IsSuccessStatusCode, JSON.parse(answered.Body)],
    [200, true, { Echo: 'Invented' }],
  );
  assert.deepEqual([accepted.StatusCode, accepted.IsSuccessStatusCode, accepted.Body], [202, true, '']);
  assert.deepEqual(calls[0], {
    flowId: '77777777-7777-4777-8777-777777777750',
    // siteUrl is the site origin without a trailing slash (hosted session F8, request group).
    payload: { Location: 'Invented', siteId: SITE, siteUrl: 'http://127.0.0.1:12345', userId: CONTACT },
  });
  const refused = JSON.parse(
    await runExportedServerLogic({
      record: await logic(t, code),
      portal,
      store: { state: emptyState() },
      identity: { id: CONTACT, contactId: CONTACT, roleIds: [] },
      method: 'POST',
      operation: 'post',
      timeout: PLATFORM_DEFAULT_TIMEOUT_MS,
      services: { triggerFlow },
    }),
  )[0];
  assert.deepEqual([refused.StatusCode, refused.IsSuccessStatusCode], [403, false]);
});

test('a pending TriggerAsync that reaches the worker limit is a server logic timeout', async (t) => {
  // Keep the host guard frozen so this exercises the RPC deadline in the worker.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = Promise.withResolvers();
  const triggerFlow = t.mock.fn(() => pending.promise);
  const code =
    "async function post(){ return await Server.Connector.CloudFlow.TriggerAsync('77777777-7777-4777-8777-777777777750'); }";
  try {
    await assert.rejects(run(t, code, { timeout: 100, services: { triggerFlow } }), {
      code: 'ServerLogicTimeout',
      status: 500,
    });
    assert.equal(triggerFlow.mock.callCount(), 1);
  } finally {
    pending.resolve({ status: 200, body: {} });
  }
});

// @test-kind security: server code can reach only declared loopback hosts
test('HttpClient reaches a declared loopback rewrite and refuses any other host with the envelope; Logger writes with the operation id', async (t) => {
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests += 1;
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ path: req.url, method: req.method, body, client: req.headers.client_id ?? null }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(() => new Promise((resolve) => server.close(resolve)));
  const local = `http://127.0.0.1:${server.address().port}/`;
  const code =
    "async function post(){ Server.Logger.Error('invented failure', 7); const a = JSON.parse(await Server.Connector.HttpClient.PostAsync('https://api.example.test/objects', JSON.stringify({ n: 1 }), { client_id: 'c1' }, 'application/json')); const b = JSON.parse(await Server.Connector.HttpClient.GetAsync('https://other.example.test/x')); return [a, b]; }";
  // The refusal is Mirage's own limit in both response modes. Only its envelope differs.
  for (const [hosted, status, text] of [
    [false, 502, 'HTTP target is not a declared local service'],
    [
      true,
      0,
      "Error executing GET request to 'https://other.example.test/x': An error occurred while sending the request.",
    ],
  ]) {
    const logs = [],
      diagnostics = [];
    const [reached, refused] = await run(t, code, {
      hosted,
      services: {
        httpRewrites: { 'https://api.example.test/': local },
        log: (entry) => logs.push(entry),
        diagnostic: (entry) => diagnostics.push(entry),
      },
    });
    assert.deepEqual([reached.StatusCode, reached.IsSuccessStatusCode], [200, true]);
    assert.deepEqual(JSON.parse(reached.Body), { path: '/objects', method: 'POST', body: '{"n":1}', client: 'c1' });
    assert.deepEqual(
      [refused.StatusCode, refused.IsSuccessStatusCode, refused.ServerError, refused.ServerErrorMessage],
      [status, false, true, text],
    );
    assert.deepEqual(
      diagnostics.map((entry) => [entry.code, entry.host]),
      [['SERVER_LOGIC_HTTP_REFUSED', 'other.example.test']],
    );
    assert.deepEqual(
      logs.map((entry) => [entry.level, entry.message]),
      [['Error', 'invented failure 7']],
    );
    assert.equal(logs[0].operationId, diagnostics[0].operationId);
    assert.equal(requests, 1, 'only the declared service was called');
    requests = 0;
  }
});
