// @test-kind contract+security: local diagnostic projection, source selection and redaction on invented loopback data.
// Microsoft Learn monitor-server-diagnostics-application-insights (preview). No hosted parity claim.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { appInsightsAttributes, appInsightsTables } from '../lib/app-insights.mjs';
import { createSimulator } from '../api.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { createLocalDiskStorage } from '../lib/storage-local-disk.mjs';
import { endedTree } from './support/trace-scenario.mjs';

const contactId = '50000000-0000-4000-8000-000000000001';
const key = '50000000-0000-4000-8000-000000000002';
const connection = 'InstrumentationKey=' + key + ';IngestionEndpoint=https://ingest.invalid/';
const role = '50000000-0000-4000-8000-000000000003';

async function fixture(t, categories = 'All', connectionString = connection, serverLogic) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'sim-app-insights-'));
  const cleanup = ownedFixture(t);
  cleanup.remove(() => fs.rm(dir, { recursive: true, force: true }));
  const files = {
    'website.yml': 'adx_websiteid: site\nadx_name: Invented',
    'missing.webfile.yml':
      'adx_webfileid: missing\nadx_name: Missing\nadx_partialurl: missing.png\nadx_parentpageid: home\nadx_cloudblobaddress: images/missing.png',
    'poster.webfile.yml':
      'adx_webfileid: poster\nadx_name: Poster\nadx_partialurl: poster.png\nadx_parentpageid: home\nadx_cloudblobaddress: images/poster.png',
    'sitesetting.yml': [
      '- adx_sitesettingid: storage\n  adx_name: WebFiles/StorageLocation\n  adx_value: AzureBlobStorage',
      '- adx_sitesettingid: one\n  adx_name: AppInsights/ConnectionString\n  adx_value: "' + connectionString + '"',
      '- adx_sitesettingid: two\n  adx_name: AppInsights/EnabledTelemetryTypes\n  adx_value: "' + categories + '"',
    ].join('\n'),
    'Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_isroot: true\nadx_partialurl: /\nadx_pagetemplateid: main',
    'Main.pagetemplate.yml': 'adx_pagetemplateid: main\nadx_name: Main\nadx_webtemplateid: main',
    'Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'Main.webtemplate.source.html': [
      "{% log message:'one' %}{% assign lvl = 'Warning' %}{% log message:'two' level:lvl %}",
      "{% log message:'InstrumentationKey=" + key + "' level:'Error' %}",
      '{% fetchxml contacts %}<fetch><entity name="contact"><attribute name="contactid"/></entity></fetch>{% endfetchxml %}',
      // A query runs when the page reads its results.
      '{% assign read = contacts.results.entities.size %}',
      '<main>Local page</main>',
    ].join(''),
    'Reader.webrole.yml': 'adx_webroleid: ' + role + '\nadx_name: Reader\nadx_anonymoususersrole: true',
    'sample.serverlogic.yml': 'adx_serverlogicid: sample\nadx_name: sample\nadx_serverlogic_adx_webrole:\n- ' + role,
    'pack.mjs':
      "export default { id:'test-insights', name:'Invented', description:'Synthetic', matches:()=>true, presets:()=>({}), serverLogics:{sample:({runExportedServerLogic})=>runExportedServerLogic()} };",
    'sample.js':
      serverLogic ??
      'function get(){ Server.Logger.Warn("sample"); Server.Logger.Log("' +
        connection +
        '"); Server.Logger.Error("Bearer private-value"); throw new Error("test exception\\nnext line\\n    at hidden.js:1"); }',
  };
  for (const [name, value] of Object.entries(files)) await fs.writeFile(path.join(dir, name), value);
  const sim = await createSimulator({
    providers: { storage: { cloud: { kind: 'local-disk', root: 'cloud' } }, routes: { portalWebFiles: 'cloud' } },
    dataPacks: [{ module: path.join(dir, 'pack.mjs') }],
    sourceDir: dir,
    stateFile: path.join(dir, 'state.json'),
    port: 0,
    watch: false,
    trace: { level: 'full' },
    initial: {
      version: 1,
      mappings: { contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' } },
      tables: {
        contact: [{ contactid: contactId, fullname: 'Example', statecode: 0 }],
        sharepointsite: [
          {
            sharepointsiteid: '50000000-0000-4000-8000-000000000004',
            name: 'Local',
            absoluteurl: 'https://local.invalid/site',
            isdefault: true,
            statecode: 0,
            statuscode: 1,
          },
        ],
      },
      permissions: [],
      settings: { permissionMode: 'permissive' },
      simulator: { mode: 'local', pageMode: 'local', endpoints: [] },
    },
  });
  cleanup.add(() => sim.close());
  return { ...sim, dir };
}

async function read(sim, response) {
  await response.text();
  const id = response.headers.get('x-trace-id');
  assert.ok(id, response.url);
  const tree = await endedTree(sim.trace, id);
  return { tree, ...(await projectionFor(sim, id)) };
}

async function projectionFor(sim, id) {
  const projection = await fetch(sim.url + '/_sim/api/trace/id/' + id + '?format=appinsights');
  assert.equal(projection.status, 200);
  const data = await projection.json();
  assert.equal(data.localOnly, true);
  return data;
}

test('service boundaries exclude calls internal to flows, connectors, non-portal requests and background work', async (t) => {
  const sim = await fixture(t);
  const traces = sim.store.traces;
  const root = traces.start({
    kind: 'http',
    name: 'GET /',
    operation: null,
    origin: { host: 'power-pages' },
    attributes: { appInsightsTypes: 'Dependencies', requestPath: '/', statusCode: 200 },
  });
  const nested = () => traces.start({ kind: 'dataverse', operation: 'nested', entity: 'internal' }).end();
  traces.run(root, () => {
    traces.wrap({ kind: 'flow-run', name: 'Test flow' }, nested);
    traces.wrap({ kind: 'connector', attributes: { operationId: 'GetItem' } }, nested);
    traces.wrap({ kind: 'http', name: 'GET /', origin: { host: 'identity-provider' } }, nested);
    traces.wrap({ kind: 'job', async: true }, nested);
    traces
      .start({
        kind: 'http-out',
        attributes: { client: 'HttpClient', method: 'GET', url: 'https://example.invalid/?code=never', status: 403 },
      })
      .end({ status: 'denied' });
  });
  root.end();
  const { tables } = await projectionFor(sim, root.traceId);
  assert.equal(tables.dependencies[0].customDimensions.Method, 'UNKNOWN');
  assert.deepEqual(
    tables.dependencies.map(({ type, name, success }) => [type, name, success]),
    [
      ['Power Automate', 'Test flow', true],
      ['Connector', 'GetItem', true],
      ['HTTP', 'GET', false],
    ],
  );
  assert.doesNotMatch(JSON.stringify(tables), /never|example\.invalid|internal/);
});

test('document dependencies start after admission and omit folder names and request data', async (t) => {
  const sim = await fixture(t);
  const folder = async (token) => {
    const response = await fetch(sim.url + '/_services/sharepoint-addfolder/site', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-requested-with': 'XMLHttpRequest',
        __RequestVerificationToken: token,
      },
      body: JSON.stringify({ regarding: { Id: contactId, LogicalName: 'contact' }, name: 'private-folder' }),
    });
    const { tables } = await read(sim, response);
    assert.doesNotMatch(JSON.stringify(tables), /private-folder|__RequestVerificationToken|Example/);
    return tables.dependencies.filter((row) => row.type === 'SharePoint').map((row) => [row.name, row.success]);
  };
  assert.deepEqual(await folder('invalid'), []);
  assert.deepEqual(await folder(sim.csrf), [
    ['ensurelocation', true],
    ['createfolder', true],
  ]);
  assert.deepEqual(await folder(sim.csrf), [['createfolder', false]]);
});

test('cloud web file reads report success and failure without disclosing object addresses or content', async (t) => {
  const sim = await fixture(t, 'Dependencies');
  const cloud = createLocalDiskStorage({ root: path.join(sim.dir, 'cloud') });
  await cloud.put(
    'webfiles/by-address/images/' + Buffer.from('poster.png').toString('hex'),
    Buffer.from('poster contents'),
  );
  await cloud.close();
  const get = async (file) => (await read(sim, await fetch(sim.url + file))).tables;
  const missing = await get('/missing.png');
  assert.deepEqual(
    missing.dependencies.map(({ type, success }) => [type, success]),
    [['Azure Blob', false]],
  );
  assert.deepEqual(missing.requests, []);
  const served = await get('/poster.png');
  assert.deepEqual(
    served.dependencies.map(({ type, success }) => [type, success]),
    [['Azure Blob', true]],
  );
  assert.doesNotMatch(JSON.stringify(served), /images|webfiles|poster contents/);
});

test('a portal request correlates its Liquid messages and read without including query names, bodies or instrumentation keys', async (t) => {
  const sim = await fixture(t);
  const response = await fetch(sim.url + '/?inventedQuery=hiddenValue');
  assert.equal(response.status, 200);
  const { tree, tables } = await read(sim, response);
  assert.ok(!JSON.stringify(tree).includes(key));
  assert.doesNotMatch(JSON.stringify(tables), /inventedQuery|hiddenValue|ingest\.invalid|Example/);
  const [request] = tables.requests;
  assert.equal(request.name, 'GET /');
  assert.equal(request.success, true);
  assert.equal(request.resultCode, '200');
  assert.equal(tables.dependencies.find((item) => item.type === 'Dataverse').resultCode, '0');
  assert.equal(request.customDimensions.PortalId, 'site');
  assert.notEqual(request.customDimensions.CorrelationId, request.operation_Id);
  assert.deepEqual(
    tables.traces.map((row) => [row.customDimensions.Source, row.severityLevel, row.message]),
    [
      ['Liquid', 1, 'one'],
      ['Liquid', 2, 'two'],
      ['Liquid', 3, 'InstrumentationKey=[redacted]'],
    ],
  );
  assert.ok(
    tables.dependencies.some((row) => row.type === 'Dataverse' && row.customDimensions.EntityLogicalName === 'contact'),
  );
  for (const row of Object.values(tables).flat()) {
    assert.equal(row.customDimensions.CorrelationId, tree.root.attributes.auditId);
    assert.equal(row.cloud_RoleInstance, 'PowerPages Data Export');
    assert.equal(row.cloud_RoleName, 'PowerPages Data Export');
    assert.equal(row.operation_Name, request.name);
    assert.equal(row.operation_Id, request.operation_Id);
  }
});

test('missing settings, bare instrumentation keys and unknown categories do not enable the projection', async (t) => {
  for (const [value, types] of [
    [connection, ''],
    [key, 'All'],
    ['', 'Requests'],
    [connection, 'other'],
  ]) {
    assert.deepEqual(
      appInsightsAttributes({
        settings: {
          'AppInsights/ConnectionString': value,
          'AppInsights/EnabledTelemetryTypes': types,
        },
      }),
      {},
    );
  }
  const sim = await fixture(t, '');
  const { tree, tables } = await read(sim, await fetch(sim.url + '/'));
  assert.ok(tree.spans.length > 1);
  assert.deepEqual(Object.values(tables).flat(), []);
});

test('requests sharing one trace retain their own request context and operation parent without exposing credential paths', async (t) => {
  const sim = await fixture(t);
  const first = await fetch(sim.url + '/');
  const { tree } = await read(sim, first);
  const second = await fetch(sim.url + '/reset-token/hidden-path', {
    headers: { 'x-sim-parent-trace': tree.root.attributes.auditId },
    redirect: 'manual',
  });
  const { tables } = await read(sim, second);
  const [page, reset] = tables.requests;
  assert.equal(page.operation_Id, reset.operation_Id);
  assert.equal(page.customDimensions.CorrelationId, reset.customDimensions.CorrelationId);
  assert.notEqual(page.id, reset.id);
  assert.ok(tables.traces.every((row) => row.operation_ParentId === page.id));
  assert.doesNotMatch(JSON.stringify(tables), /hidden-path/);
});

test('site setting selection suppresses other tables without disabling local tracing', async (t) => {
  const sim = await fixture(t, 'Requests, Exceptions');
  const { tree, tables } = await read(sim, await fetch(sim.url + '/'));
  assert.equal(tables.requests.length, 1);
  assert.equal(tables.traces.length, 0);
  assert.equal(tables.dependencies.length, 0);
  const asset = await read(sim, await fetch(sim.url + '/missing.png'));
  assert.equal(asset.tables.requests[0].resultCode, '503');
  assert.deepEqual(asset.tables.dependencies, []);
  assert.ok(tree.spans.some((span) => span.events.some((event) => event.type === 'trace')));
});

test('only completed portal sign-in and sign-out emit authentication events and redirects count as success', async (t) => {
  const sim = await fixture(t);
  const signIn = await fetch(sim.url + '/SignIn', {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'same-origin' },
    body: new URLSearchParams({ contactId, ReturnUrl: '/', __RequestVerificationToken: sim.csrf }),
  });
  const { tables } = await read(sim, signIn);
  assert.equal(tables.requests[0].success, true);
  assert.equal(tables.customEvents[0].name, 'PortalAuthenticationEvent');
  assert.equal(tables.customEvents.length, 1);
  assert.equal(tables.customEvents[0].customDimensions.Action, 'logIn');
  assert.equal(tables.customEvents[0].operation_Id, tables.requests[0].operation_Id);
  assert.equal(
    tables.customEvents[0].customDimensions.CorrelationId,
    tables.requests[0].customDimensions.CorrelationId,
  );
  const cookie = signIn.headers.getSetCookie()[0].split(';')[0];
  const signOut = async (headers) =>
    (await read(sim, await fetch(sim.url + '/Account/Login/LogOff', { headers, redirect: 'manual' }))).tables;
  assert.equal((await signOut({ cookie })).customEvents[0].customDimensions.Action, 'logOut');
  assert.deepEqual((await signOut({})).customEvents, []);
});

test('a server logic collection read reports one correlated Web API dependency without query data', async (t) => {
  const sim = await fixture(
    t,
    'All',
    connection,
    `function get() {
    Server.Logger.Log('before');
    const response = JSON.parse(Server.Connector.Dataverse.RetrieveMultipleRecords('contacts', '$select=contactid&$top=1'));
    Server.Logger.Log('after');
    return { rows: JSON.parse(response.Body).value.length };
  }`,
  );
  const response = await fetch(sim.url + '/_api/serverlogics/sample?probe=private-value', {
    headers: { __RequestVerificationToken: sim.csrf },
  });
  assert.equal(response.status, 200);
  const { tables, tree } = await read(sim, response);
  const store = tree.spans.find((span) => span.kind === 'store' && span.operation === 'retrievemultiple');
  assert.equal(store?.attributes.rowCount, 1);
  assert.equal(tables.dependencies.length, 1);
  const [api] = tables.dependencies;
  assert.equal(api.operation_Id, tables.requests[0].operation_Id);
  assert.equal(api.operation_ParentId, tables.requests[0].id);
  assert.equal(api.type, 'PowerPagesWebApi');
  assert.equal(api.target, 'PowerPagesWebApi');
  assert.equal(api.name, 'PowerPagesWebApi GET');
  assert.equal(api.resultCode, '200');
  assert.equal(api.customDimensions.Operation, api.name);
  assert.equal(api.customDimensions.ResourceType, api.type);
  assert.equal(api.customDimensions.ResourceName, 'GET');
  assert.equal(api.customDimensions.RequestName, 'GET /_api/serverlogics/sample');
  assert.equal(api.customDimensions.EntityLogicalName, undefined);
  assert.equal(api.timestamp, store.startedAt);
  assert.equal(api.duration, store.durationMs);
  assert.deepEqual(
    tables.traces.map((item) => item.message),
    ['before', 'after'],
  );
  assert.doesNotMatch(JSON.stringify(tables), /private-value|contactid|contacts/);
});

test('server logic keeps the request estimate for keyed reads, writes and ambiguous store calls', () => {
  const request = {
    kind: 'http',
    spanId: 'request',
    operation: 'get',
    origin: { host: 'power-pages' },
    attributes: { appInsightsTypes: 'Dependencies', requestPath: '/_api/serverlogics/sample', statusCode: 200 },
    startedAt: '2026-01-01T00:00:00.000Z',
    durationMs: 100,
  };
  const logic = { kind: 'server-logic', spanId: 'logic', parentSpanId: request.spanId };
  for (const operations of [
    ['retrieve'],
    ['update'],
    ['retrievemultiple', 'retrievemultiple'],
    ['create', 'retrievemultiple'],
  ]) {
    const calls = operations.map((operation, index) => ({
      kind: 'store',
      module: 'dataverse',
      spanId: String(index),
      parentSpanId: logic.spanId,
      operation,
      startedAt: '2026-01-01T00:00:00.010Z',
      durationMs: 20,
    }));
    const { tables } = appInsightsTables([request, logic, ...calls], (id) => id);
    assert.equal(tables.dependencies.length, 1);
    assert.equal(tables.dependencies[0].timestamp, request.startedAt);
    assert.equal(tables.dependencies[0].duration, request.durationMs);
  }
});

test('server logic traces and runtime failures remain distinct from failed request status', async (t) => {
  const sim = await fixture(t);
  const { tables } = await read(
    sim,
    await fetch(sim.url + '/_api/serverlogics/sample', { headers: { __RequestVerificationToken: sim.csrf } }),
  );
  assert.equal(tables.requests[0].success, false);
  assert.deepEqual(
    tables.traces.map((row) => [row.customDimensions.Source, row.severityLevel, row.message]),
    [
      ['ServerLogic', 2, 'sample'],
      ['ServerLogic', 1, '[redacted]'],
      ['ServerLogic', 3, 'Bearer [redacted]'],
    ],
  );
  const api = tables.dependencies.find((item) => item.type === 'PowerPagesWebApi');
  assert.equal(api.name, 'PowerPagesWebApi GET');
  assert.equal(api.customDimensions.RequestName, 'GET /_api/serverlogics/sample');
  assert.equal(api.resultCode, tables.requests[0].resultCode);
  assert.equal(api.success, false);
  assert.equal(api.timestamp, tables.requests[0].timestamp);
  assert.equal(api.duration, tables.requests[0].duration);
  assert.equal(tables.traces[0].customDimensions.Method, 'GET');
  assert.equal(tables.traces[0].customDimensions.Message, 'sample');
  assert.match(tables.exceptions[0].outerMessage, /test exception next line/);
  assert.doesNotMatch(JSON.stringify(tables), /ingest\.invalid|private-value|hidden\.js/);
  assert.doesNotMatch(JSON.stringify(tables.exceptions), /\bat .*\.js|stack/i);
});
