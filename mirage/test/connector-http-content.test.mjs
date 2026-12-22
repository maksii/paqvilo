// @test-kind contract: Paqvilo's own loopback connector calls: how values become requests and answers become bodies, against invented loopback services.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { fixedClock, sequentialIds } from '../lib/runtime-clock.mjs';
import { connectionSettings, createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { createFlowRunStore } from '../lib/flow-runs.mjs';
import { createTraceStore } from '../lib/trace-store.mjs';
import { parseExactJson, stringifyExactJson } from '../lib/exact-numeric.mjs';
import { inspectFlowDefinition, runTrackedFlow } from '../lib/flow-runtime.mjs';
import { customConnectorsOf } from '../lib/custom-connector.mjs';
import { inventoryEntry, mergeInventory } from '../lib/solution-inventory.mjs';
import { serveHandler } from './support/route-server.mjs';

const FLOW = '77777777-7777-4777-8777-0000000000f1',
  BIG = '9007199254740993',
  FRACTION = '0.1000000000000000000000000001';
const daily = { daily: { type: 'Recurrence', recurrence: { frequency: 'Day', interval: 1 } } };
const exact = (text) => parseExactJson(text);
// Every byte value, so that a detour through text shows.
const FILE = Buffer.from(Array.from({ length: 256 }, (_, index) => index));

// A loopback service that records the requests; answer(url) gives { type, body, status } of a path.
async function service(t, answer = () => ({})) {
  const requests = [];
  const origin = await serveHandler(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, headers: req.headers, bytes: Buffer.concat(chunks) });
    const { type, body, status = 200, headers = {} } = answer(req.url);
    res.writeHead(status, { ...(type ? { 'content-type': type } : {}), ...headers });
    res.end(body);
  });
  return { origin, requests };
}
const send = (parameters, context = { caller: 'flow' }, connectors = createConnectorRuntime({})) =>
  connectors.invoke({ connectorId: 'http', operationId: 'Http', parameters, context });

test('an exact number keeps its digits in the uri query, a header and the body of an Http action', async (t) => {
  const { origin, requests } = await service(t);
  await send({
    method: 'POST',
    uri: origin + '/x',
    queries: { id: exact(BIG), name: 'x', list: [exact(BIG), null, 2] },
    headers: { 'x-count': exact(BIG), 'x-flag': true },
    body: { count: exact(BIG), rows: [exact(FRACTION), 1] },
  });
  const [{ url, headers, bytes }] = requests;
  assert.equal(url, `/x?id=${BIG}&name=x&list=${BIG}%2C%2C2`);
  assert.deepEqual([headers['x-count'], headers['x-flag'], headers['content-type']], [BIG, 'true', 'application/json']);
  assert.equal(bytes.toString(), `{"count":${BIG},"rows":[${FRACTION},1]}`);
});

test('a flow reads the exact numbers of a JSON answer; a code app reads plain JSON', async (t) => {
  const { origin } = await service(t, () => ({ type: 'application/json', body: `{"count":${BIG},"small":1.5}` }));
  const flow = await send({ method: 'GET', uri: origin });
  assert.equal(stringifyExactJson(flow.body), `{"count":${BIG},"small":1.5}`);
  const app = await send({ method: 'GET', uri: origin }, { caller: 'code-app' });
  assert.deepEqual(app.body, { count: Number(BIG), small: 1.5 });
});

test('an answer that is neither JSON nor text is a content object, and that object is sent as its bytes', async (t) => {
  const answers = {
    '/file': { type: 'application/pdf', body: FILE },
    '/image': { type: 'image/png', body: FILE },
    '/empty': { type: 'application/pdf', body: '' },
    '/plain': { type: 'text/plain; charset=utf-8', body: 'caf\u00e9' },
    '/xml': { type: 'application/atom+xml', body: '<a/>' },
    '/form': { type: 'application/x-www-form-urlencoded', body: 'a=1' },
    '/untyped': { body: 'text' },
    '/problem': { type: 'application/problem+json', body: '{"a":1}' },
  };
  const { origin, requests } = await service(t, (url) => answers[url] ?? {});
  const read = async (path) => (await send({ method: 'GET', uri: origin + path })).body;
  const file = await read('/file');
  assert.deepEqual(file, { '$content-type': 'application/pdf', $content: FILE.toString('base64') });
  assert.equal((await read('/image'))['$content-type'], 'image/png');
  for (const [path, body] of [
    ['/empty', null],
    ['/plain', 'caf\u00e9'],
    ['/xml', '<a/>'],
    ['/form', 'a=1'],
    ['/untyped', 'text'],
    ['/problem', { a: 1 }],
  ])
    assert.deepEqual(await read(path), body, path);

  requests.length = 0;
  await send({ method: 'POST', uri: origin + '/x', body: file });
  await send({ method: 'POST', uri: origin + '/x', body: file, headers: { 'Content-Type': 'application/x-invented' } });
  await send({ method: 'POST', uri: origin + '/x', body: { $content: 'eA==', other: 1 } });
  assert.deepEqual(
    requests.map(({ headers, bytes }) => [headers['content-type'], bytes.toString('base64')]),
    [
      ['application/pdf', FILE.toString('base64')],
      ['application/x-invented', FILE.toString('base64')],
      ['application/json', Buffer.from('{"$content":"eA==","other":1}').toString('base64')],
    ],
  );
  await assert.rejects(async () => send({ method: 'POST', uri: origin + '/x', body: { $content: 'not base64!' } }), {
    code: 'ProviderFailed',
    message: /not valid base64/,
  });
});

const basic = (user, password) => 'Basic ' + Buffer.from(`${user}:${password}`, 'utf8').toString('base64');
test('an Http action sends its Basic and Raw authentication', async (t) => {
  const { origin, requests } = await service(t);
  const sent = async (authentication, headers) => {
    await send({ method: 'GET', uri: origin, authentication, headers });
    return requests.at(-1).headers.authorization;
  };
  assert.equal(await sent({ type: 'Basic', username: 'x_user', password: 'p\u00e4ss' }), basic('x_user', 'p\u00e4ss'));
  assert.equal(await sent({ type: 'basic', username: 'x_user' }), basic('x_user', ''));
  assert.equal(await sent({ type: 'Raw', value: 'Invented abc' }), 'Invented abc');
  assert.equal(await sent({ type: 'Raw', value: 'Invented abc' }, { authorization: 'Own' }), 'Own');
  assert.equal(await sent({ type: 'ManagedServiceIdentity' }), undefined);
  assert.equal(await sent(undefined), undefined);
});

// @test-kind contract+security: the credentials of an Http action go to its own request only.
test('the authentication of an Http action does not reach the status URL of an asynchronous answer', async (t) => {
  const { origin, requests } = await service(t, (url) =>
    url === '/start' ? { status: 202, headers: { location: '/status', 'retry-after': '0' } } : { status: 200 },
  );
  await send({ method: 'GET', uri: origin + '/start', authentication: { type: 'Raw', value: 'Invented abc' } });
  assert.deepEqual(
    requests.map(({ url, headers }) => [url, headers.authorization]),
    [
      ['/start', 'Invented abc'],
      ['/status', undefined],
    ],
  );
});

test('every page of an Http action on its own origin carries the authentication', async (t) => {
  const page = (value, next) => ({
    type: 'application/json',
    body: JSON.stringify({ value: [value], ...(next ? { '@odata.nextLink': next } : {}) }),
  });
  let origin = null;
  const local = await service(t, (url) => (url === '/rows' ? page(1, origin + '/rows?page=2') : page(2)));
  origin = local.origin;
  const answer = await createConnectorRuntime({}).invoke({
    connectorId: 'http',
    operationId: 'Http',
    parameters: { method: 'GET', uri: origin + '/rows', authentication: { type: 'Raw', value: 'Invented abc' } },
    pagination: { minimumItemCount: 2 },
    context: { caller: 'flow' },
  });
  assert.deepEqual(answer.body.value, [1, 2]);
  assert.deepEqual(
    local.requests.map(({ url, headers }) => [url, headers.authorization]),
    [
      ['/rows', 'Invented abc'],
      ['/rows?page=2', 'Invented abc'],
    ],
  );
});

// @test-kind contract+security: credentials of an Http action are in no trace, diagnostic, journal or state.
test('the authentication of an Http action is sent and recorded nowhere', async (t) => {
  const { origin, requests } = await service(t, () => ({ type: 'application/json', body: '{"ok":true}' }));
  const clock = fixedClock(),
    store = await new DataStore({ state: emptyState(), clock, ids: sequentialIds() }).init(),
    notes = [],
    diagnostic = (entry) => notes.push(entry);
  store.traces = createTraceStore({ settings: { level: 'full' } });
  const connectors = createConnectorRuntime({ store, clock, diagnostic });
  const runs = createFlowRunStore({ store, clock, diagnostic });
  t.after(() => runs.close());
  const http = (authentication, runAfter = {}) => ({
    type: 'Http',
    runAfter,
    inputs: { method: 'GET', uri: origin, authentication },
  });
  await runTrackedFlow({
    runs,
    processId: FLOW,
    trigger: 'Test',
    definition: {
      triggers: daily,
      actions: {
        One: http({ type: 'Basic', username: 'x_user', password: 'invented-password' }),
        Two: http({ type: 'Raw', value: 'Invented raw-credential' }, { One: ['Succeeded'] }),
      },
    },
    input: {},
    store,
    connectors,
    diagnostic,
  });
  assert.deepEqual(
    requests.map(({ headers }) => headers.authorization),
    [basic('x_user', 'invented-password'), 'Invented raw-credential'],
  );
  const encoded = basic('x_user', 'invented-password').slice(6);
  for (const [where, value] of Object.entries({
    traces: store.traces.spans({}).items,
    diagnostics: notes,
    state: store.state,
  })) {
    const text = JSON.stringify(value);
    assert.ok(text.length > 2, where);
    assert.ok(!/invented-password|raw-credential/.test(text) && !text.includes(encoded), where);
  }
});

test('the flow contract warns about an authentication that is not sent', () => {
  const connectors = createConnectorRuntime({});
  const inspect = (authentication, steps) =>
    inspectFlowDefinition(
      {
        triggers: daily,
        actions: { Call: { type: 'Http', inputs: { method: 'GET', uri: 'http://127.0.0.1/', authentication } } },
      },
      steps,
      { connectors },
    );
  for (const authentication of [
    { type: 'ManagedServiceIdentity' },
    { type: 'ActiveDirectoryOAuth', tenant: 'x', secret: 'invented-secret' },
    { type: 'ClientCertificate' },
    { type: "@parameters('x_type')" },
    "@parameters('x_authentication')",
  ]) {
    const contract = inspect(authentication);
    assert.equal(contract.supported, true, contract.errors.join('\n'));
    const [warning, ...rest] = contract.warnings;
    assert.deepEqual([warning.code, warning.actions, rest], ['HTTP_AUTHENTICATION_NOT_SENT', ['Call'], []]);
    assert.ok(!JSON.stringify(warning).includes('invented-secret'));
  }
  for (const authentication of [undefined, { type: 'Basic', username: 'x' }, { type: 'Raw', value: 'x' }])
    assert.deepEqual(inspect(authentication).warnings ?? [], []);
  for (const mode of ['mock', 'disabled'])
    assert.deepEqual(inspect({ type: 'ManagedServiceIdentity' }, { Call: { mode } }).warnings ?? [], []);
});

const NAME = 'x_5ffxcontent';
const parameter = (name, where, rest = {}) => ({ name, in: where, type: 'integer', ...rest });
const OPENAPI = {
  swagger: '2.0',
  info: { title: 'Invented content' },
  host: 'api.example.test',
  basePath: '/v1',
  schemes: ['https'],
  paths: {
    '/items/{id}': {
      post: {
        operationId: 'Send',
        consumes: ['application/json'],
        parameters: [
          parameter('id', 'path', { required: true }),
          parameter('count', 'query'),
          parameter('x-count', 'header'),
          { name: 'body', in: 'body', schema: { type: 'object' } },
        ],
        responses: { 200: { description: 'ok' } },
      },
    },
  },
};
test('a custom connector sends exact numbers and files as an Http action does', async (t) => {
  const { origin, requests } = await service(t, () => ({ type: 'application/octet-stream', body: FILE }));
  // A policy that sets a body property applies to JSON; a file has no properties.
  const template = (name, value) => ['x-ms-apimTemplateParameter.' + name, value];
  const policies = ['Request', 'Response'].map((section) => ({
    templateId: 'setproperty',
    parameters: {
      ...Object.fromEntries([
        template('newPropertyParentPathTemplate', '@body()'),
        template('newPropertySubPathTemplate', 'tag'),
        template('propertyValuePathTemplate', 'x'),
      ]),
      'x-ms-apimTemplate-policySection': section,
    },
  }));
  const compiled = customConnectorsOf(
    mergeInventory(
      Object.entries({ openapidefinition: OPENAPI, policytemplateinstances: policies }).map(
        ([file, value]) =>
          inventoryEntry(`Connectors/${NAME}/${NAME}_${file}.json`, {
            size: 100,
            text: JSON.stringify(value),
            component: 'connector',
            componentName: NAME,
          })[0],
      ),
    ),
  );
  const connectors = createConnectorRuntime({
    customConnectors: () => compiled,
    connections: connectionSettings({
      [NAME]: {
        connector: NAME,
        provider: `custom-connector:${NAME}`,
        settings: { rewrites: { 'https://api.example.test/': origin + '/' } },
      },
    }),
  });
  const invoke = (parameters) =>
    connectors.invoke({ connectorId: NAME, operationId: 'Send', parameters, context: { caller: 'flow' } });
  const answer = await invoke({
    id: exact(BIG),
    count: exact(BIG),
    'x-count': exact(BIG),
    body: { count: exact(BIG) },
  });
  assert.deepEqual(answer.body, { '$content-type': 'application/octet-stream', $content: FILE.toString('base64') });
  assert.equal(requests[0].url, `/v1/items/${BIG}?count=${BIG}`);
  assert.equal(requests[0].headers['x-count'], BIG);
  assert.equal(requests[0].bytes.toString(), `{"count":${BIG},"tag":"x"}`);
  await invoke({ id: 1, body: { '$content-type': 'image/png', $content: FILE.toString('base64') } });
  assert.equal(requests[1].headers['content-type'], 'image/png');
  assert.deepEqual(requests[1].bytes, FILE);
});
