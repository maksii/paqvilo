// @test-kind contract: Paqvilo's own loopback connector calls: how values become requests and answers become bodies, against invented loopback services.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { fixedClock, sequentialIds } from '../lib/runtime-clock.mjs';
import { connectionSettings, createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { createFlowRunStore } from '../lib/flow-runs.mjs';
import { createTraceStore } from '../lib/trace-store.mjs';
import { parseExactJson, stringifyExactJson } from '../lib/exact-numeric.mjs';
import { executeFlowDefinition, inspectFlowDefinition, runTrackedFlow } from '../lib/flow-runtime.mjs';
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

// Two parts, the second one twice under one name.
const MULTIPART = [
  '--x_boundary',
  'Content-Disposition: form-data; name="note"',
  'Content-Type: text/plain',
  '',
  'first',
  '--x_boundary',
  'Content-Disposition: form-data; name="file"; filename="a.bin"',
  'Content-Type: application/octet-stream',
  '',
  'second',
  '--x_boundary--',
  '',
].join('\r\n');
const wrapped = (type, text) => ({ '$content-type': type, $content: Buffer.from(text).toString('base64') });
const CONTENT = {
  xmlText: ['text/xml', '<a>1</a>'],
  html: ['text/html; charset=utf-8', '<p>1</p>'],
  json: ['application/json', '{"a":[1]}'],
  xml: ['application/xml; charset=utf-8', '<a><b>1</b></a>'],
  binary: ['application/octet-stream', 'bytes'],
  form: ['application/x-www-form-urlencoded', 'a=1&b=x+y%26&a=3'],
  multipart: ['multipart/form-data; boundary="x_boundary"', MULTIPART],
};
// results(t, inputs) runs a flow that reads every content type with an Http action of its name, then composes the inputs.
async function results(t, inputs) {
  const { origin } = await service(t, (url) => {
    const [type, body] = CONTENT[url.slice(1)];
    return { type, body };
  });
  const names = Object.keys(CONTENT),
    http = (name, index) => ({
      type: 'Http',
      runAfter: index ? { [names[index - 1]]: ['Succeeded'] } : {},
      inputs: { method: 'GET', uri: `${origin}/${name}` },
    }),
    compose = Object.fromEntries(
      Object.entries(inputs).map(([name, value]) => [
        'Use_' + name,
        { type: 'Compose', runAfter: { [names.at(-1)]: ['Succeeded'] }, inputs: value },
      ]),
    ),
    definition = {
      triggers: { manual: { type: 'Request', kind: 'Button' } },
      actions: { ...Object.fromEntries(names.map((name, index) => [name, http(name, index)])), ...compose },
    };
  const answer = await executeFlowDefinition({
    definition,
    input: {},
    connectors: createConnectorRuntime({}),
    context: { background: true },
  });
  return (name) => answer.actions['Use_' + name];
}

// @test-kind observation: recorded 2026-12-22, two runs of a cloud flow that calls an invented service with an Http action.
test('body() of an Http action is text, JSON or wrapped content by the type of the answer', async (t) => {
  const names = Object.keys(CONTENT),
    use = await results(t, Object.fromEntries(names.map((name) => [name, `@body('${name}')`])));
  const [disposition, file] = ['form-data; name="note"', 'form-data; name="file"; filename="a.bin"'];
  for (const [name, expected] of Object.entries({
    xmlText: CONTENT.xmlText[1],
    html: CONTENT.html[1],
    json: { a: [1] },
    xml: wrapped(...CONTENT.xml),
    binary: wrapped(...CONTENT.binary),
    form: {
      ...wrapped(...CONTENT.form),
      $formdata: [
        { key: 'a', value: '1' },
        { key: 'b', value: 'x y&' },
        { key: 'a', value: '3' },
      ],
    },
    multipart: {
      ...wrapped(...CONTENT.multipart),
      $multipart: [
        {
          headers: { 'Content-Disposition': disposition, 'Content-Type': 'text/plain', 'Content-Length': '5' },
          body: wrapped('text/plain', 'first'),
        },
        {
          headers: {
            'Content-Disposition': file,
            'Content-Type': 'application/octet-stream',
            'Content-Length': '6',
          },
          body: wrapped('application/octet-stream', 'second'),
        },
      ],
    },
  }))
    assert.deepEqual(use(name).outputs, expected, name);
});

// @test-kind observation: recorded 2026-12-22, two runs of a cloud flow that computes with the wrapped answers of an Http action.
test('string, concat, an interpolation, json, xpath and the form functions read wrapped content', async (t) => {
  const use = await results(t, {
    string: "@string(body('binary'))",
    concat: "@concat('<', body('form'), '>')",
    interpolated: "x @{body('xml')}",
    json: "@json(body('xml'))",
    xpath: "@xpath(xml(body('xml')), 'string(/a/b)')",
    values: "@formDataMultiValues('form', 'a')",
    single: "@formDataValue('form', 'b')",
    part: "@formDataValue('multipart', 'file')",
    parts: "@formDataMultiValues('multipart', 'note')",
  });
  for (const [name, expected] of Object.entries({
    string: 'bytes',
    concat: '<a=1&b=x+y%26&a=3>',
    interpolated: 'x <a><b>1</b></a>',
    json: { a: { b: '1' } },
    xpath: '1',
    values: ['1', '3'],
    single: 'x y&',
    part: wrapped('application/octet-stream', 'second'),
    parts: [wrapped('text/plain', 'first')],
  }))
    assert.deepEqual(use(name).outputs, expected, name);
});

// @test-kind observation: recorded 2026-12-22, two runs of a cloud flow: length() of a wrapped body fails with InvalidTemplate, and formDataValue() of a repeated field fails with the message asserted here.
test('length() of wrapped content and formDataValue() of a repeated field fail', async (t) => {
  for (const [expression, message] of [
    [
      "@length(body('xml'))",
      /'length' expects its parameter to be an array or a string\. The provided value is of type 'Object'\./,
    ],
    [
      "@formDataValue('form', 'a')",
      /^Unable to process .* 'The template language function 'formDataValue' .* There are more than one items matching the field name 'a'\.'\.$/,
    ],
  ]) {
    const { origin } = await service(t, (url) => {
      const [type, body] = CONTENT[url.slice(1)];
      return { type, body };
    });
    const get = (name) => ({ type: 'Http', runAfter: {}, inputs: { method: 'GET', uri: `${origin}/${name}` } });
    const answer = await executeFlowDefinition({
      definition: {
        triggers: { manual: { type: 'Request', kind: 'Button' } },
        actions: {
          xml: get('xml'),
          form: get('form'),
          Try: {
            type: 'Scope',
            runAfter: { xml: ['Succeeded'], form: ['Succeeded'] },
            actions: { Use: { type: 'Compose', runAfter: {}, inputs: expression } },
          },
          Catch: { type: 'Compose', runAfter: { Try: ['Failed'] }, inputs: "@result('Try')" },
        },
      },
      input: {},
      connectors: createConnectorRuntime({}),
      context: { background: true },
    });
    const [failed] = answer.actions.Catch.outputs;
    assert.deepEqual([failed.status, failed.error.code], ['Failed', 'InvalidTemplate']);
    assert.match(failed.error.message, message);
  }
});

// @test-kind contract: a code app reads XML and form data as text, and a flow gets every content type but text and JSON wrapped (Microsoft Learn, "Handle content types in Azure Logic Apps").
test('XML and form data stay text for a code app and are wrapped for a flow', async (t) => {
  const { origin } = await service(t, (url) =>
    url === '/atom' ? { type: 'application/atom+xml', body: '<a/>' } : { type: CONTENT.form[0], body: 'a=1' },
  );
  const read = async (path, caller) => (await send({ method: 'GET', uri: origin + path }, { caller })).body;
  assert.deepEqual([await read('/atom', 'code-app'), await read('/form', 'code-app')], ['<a/>', 'a=1']);
  assert.deepEqual(await read('/atom', 'flow'), wrapped('application/atom+xml', '<a/>'));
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

// @test-kind observation: a hosted Power Automate environment, recorded 2026-12-22 as the replay case flow-definition/upstream-property-case#child:http, kept the spelling Content-Type that the server sent in the headers of an Http answer. The lower-case names of the other callers are Mirage's own and not recorded.
test('the answer of an Http action keeps the header names as the server spelled them', async (t) => {
  const { origin } = await service(t, () => ({
    body: 'x',
    headers: { 'Content-Type': 'text/plain', 'X-Invented-ID': '7', 'x-lower': 'b', 'Set-Cookie': ['a=1', 'b=2'] },
  }));
  const pick = (headers) =>
    Object.keys(headers)
      .filter((name) => /^(content-type|x-|set-cookie)/i.test(name))
      .sort();
  const names = ['Content-Type', 'Set-Cookie', 'X-Invented-ID', 'x-lower'];
  // An address and a host name go through two transports.
  for (const uri of [origin, origin.replace('127.0.0.1', 'localhost')]) {
    const answers = await Promise.all([1, 2, 3].map((id) => send({ method: 'GET', uri: `${uri}/${id}` })));
    for (const { headers } of answers) {
      assert.deepEqual(pick(headers), names, uri);
      assert.equal(headers['X-Invented-ID'], '7');
    }
    const app = await send({ method: 'GET', uri }, { caller: 'code-app' });
    assert.deepEqual(pick(app.headers), names.map((name) => name.toLowerCase()).sort(), uri);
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
