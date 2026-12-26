// @test-kind contract+security: explicit pack binding for Logic Apps ApiConnection actions, using invented workflows only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import {
  executeFlowDefinition,
  inspectFlowDefinition,
  inspectFlowExpression,
  resolveFlowValue,
} from '../lib/flow-runtime.mjs';

const consumption = { name: "@parameters('$connections')['orders']['connectionId']" };
const standard = { referenceName: 'orders' };
function workflow(connection, inputs = {}) {
  return {
    triggers: { start: { type: 'Request', kind: 'Http', inputs: { method: 'POST' } } },
    actions: {
      send: {
        type: 'ApiConnection',
        inputs: {
          host: { connection },
          method: 'post',
          path: "/records/@{triggerBody()?['name']}",
          queries: { limit: '@add(1, 2)' },
          body: { count: "@triggerBody()?['count']" },
          ...inputs,
        },
      },
      reply: {
        type: 'Response',
        runAfter: { send: ['Succeeded', 'Failed'] },
        inputs: {
          body: {
            answer: "@body('send')",
            status: "@actions('send')?['status']",
            code: "@outputs('send')?['statusCode']",
          },
        },
      },
    },
  };
}

function fixture(handler, connections) {
  const pack = { id: 'local', connectors: { 'logicapps.orders': { operations: { POST: handler } } } };
  return createConnectorRuntime({ packs: [pack], connections });
}

const input = { name: 'sample', count: 2 };
test('Consumption and Standard actions use the named pack operation and resolve WDL without Azure connection data', async () => {
  const calls = [];
  const connectors = fixture((request) => {
    calls.push(request);
    return { statusCode: 201, body: { quantity: request.parameters.body.count } };
  });
  for (const connection of [consumption, standard]) {
    const definition = workflow(connection);
    const inspected = inspectFlowDefinition(definition, {}, { connectors });
    assert.deepEqual(inspected.errors, []);
    assert.equal(inspected.actions[0].operationId, 'POST');
    assert.equal(inspected.actions[0].connection.provider, 'pack:local');
    assert.equal(inspected.connections[0].connectorId, 'logicapps.orders');
    const journal = [];
    assert.deepEqual(
      await executeFlowDefinition({ definition, input, connectors, journal: (...entry) => journal.push(entry) }),
      {
        status: 200,
        body: { answer: { quantity: 2 }, status: 'Succeeded', code: 201 },
      },
    );
    assert.equal(journal.length, 1);
    assert.equal(journal[0][0], 'send');
    assert.deepEqual(calls.at(-1), {
      connectorId: 'logicapps.orders',
      operationId: 'POST',
      parameters: { path: '/records/sample', queries: { limit: 3 }, body: { count: 2 } },
    });
  }
  assert.equal(calls.length, 2);
});

test('failure output and status are available to runAfter', async () => {
  const connectors = fixture(() => ({ statusCode: 409, body: { duplicate: true } }));
  const result = await executeFlowDefinition({ definition: workflow(standard), input, connectors });
  assert.deepEqual(result.body, { answer: { duplicate: true }, status: 'Failed', code: 409 });
});

test('unmapped references, unsupported credentials and dynamic routing never dispatch or leak values', async () => {
  const connectors = fixture(() => assert.fail('unexpected invocation'));
  for (const [connection, inputs] of [
    [{ referenceName: 'missing' }],
    [{ referenceName: "@triggerBody()?['name']" }],
    [{ name: '/subscriptions/invented-private' }],
    [{ ...standard, ...consumption }],
    [standard, { method: 'GET' }],
    [standard, { method: "@triggerBody()?['method']" }],
    [standard, { authentication: { key: 'invented-private' } }],
    [standard, { headers: { Authorization: 'invented-private' } }],
    [standard, { path: 'https://invented-private.invalid/' }],
    [standard, { path: '//invented-private.invalid/' }],
  ]) {
    const definition = workflow(connection, inputs);
    const report = inspectFlowDefinition(definition, {}, { connectors });
    assert.equal(report.supported, false);
    assert.doesNotMatch(JSON.stringify(report), /invented-private/);
    await assert.rejects(async () => executeFlowDefinition({ definition, input, connectors }), {
      code: 'LocalFlowUnsupported',
    });
  }
});

test('an HTTP connection or mismatched binding cannot serve a managed action and an explicit mock still works', async () => {
  const definition = workflow(consumption);
  const connectors = fixture(() => assert.fail('unexpected invocation'), {
    'logicapps.orders': { connector: 'http', provider: 'http' },
  });
  assert.equal(inspectFlowDefinition(definition, {}, { connectors }).supported, false);
  assert.equal(inspectFlowDefinition(definition).supported, false);
  const result = await executeFlowDefinition({
    definition,
    input,
    connectors,
    steps: { send: { mode: 'mock', outputs: { statusCode: 200, body: 'fixture' } } },
  });
  assert.equal(result.body.answer, 'fixture');
});

test('resolved paths and queries fail before dispatch if the invocation is malformed', async () => {
  let count = 0;
  const connectors = fixture(() => {
    count++;
    return { statusCode: 200 };
  });
  for (const values of [{ path: "/@{triggerBody()?['name']}" }, { queries: "@triggerBody()?['count']" }]) {
    const result = await executeFlowDefinition({
      definition: workflow(standard, values),
      connectors,
      input: { name: '/other.test', count: 2 },
    });
    assert.equal(result.body.status, 'Failed');
  }
  assert.equal(count, 0);
});

async function host(t, definition, options) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'logic-apps-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const id = '99999999-8888-4777-8666-555555555555';
  const files = {
    'website.yml': 'adx_websiteid: site\nadx_name: Invented',
    'Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>InventedManaged</UniqueName><Version>1.0</Version></SolutionManifest></ImportExportXml>',
    'Workflows/invented.json': JSON.stringify({ properties: { definition } }),
    'Workflows/invented.json.data.xml':
      '<Workflow WorkflowId="' +
      id +
      '" Name="Invented managed action"><Category>5</Category><StateCode>1</StateCode></Workflow>',
  };
  for (const [file, body] of Object.entries(files)) {
    const target = path.join(root, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, body);
  }
  const sim = await createSimulator({
    sourceDir: root,
    projectRoot: root,
    solutionRoots: [root],
    port: 0,
    watch: false,
    ...options,
  });
  ownedFixture(t).add(() => sim.close());
  const request = (method, route, payload) =>
    fetch(sim.url + '/_sim/api/' + route, {
      method,
      headers: { 'x-sim-csrf': sim.csrf, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  const activated = await request('PATCH', 'operations/' + encodeURIComponent('cloud-flow:' + id), {
    mode: 'exported',
  });
  assert.equal(activated.status, 200, await activated.text());
  return (payload) => request('POST', 'flow-triggers/' + id, payload);
}

test('an imported HTTP-triggered workflow runs its managed action via the local host and pack', async (t) => {
  const pack = {
    id: 'local',
    name: 'Invented',
    description: 'Local test',
    matches: () => true,
    presets: () => ({}),
    connectors: {
      'logicapps.orders': { operations: { POST: ({ parameters }) => ({ statusCode: 201, body: parameters.path }) } },
    },
  };
  const run = await host(t, workflow(consumption), { packs: [pack] });
  const result = await run(input);
  const body = await result.json();
  assert.equal(result.status, 200, JSON.stringify(body));
  assert.deepEqual(body, { answer: '/records/sample', code: 201, status: 'Succeeded' });
});

test('a managed action can build the entire path from encoded Unicode segments', async () => {
  const connectors = fixture(({ parameters }) => ({ statusCode: 200, body: parameters.path }));
  const definition = workflow(standard, {
    path: "@concat('/files/',encodeURIComponent(uriComponent(triggerBody()?['name'])))",
  });
  const result = await executeFlowDefinition({ definition, connectors, input: { name: 'A/π +.txt' } });
  assert.equal(result.body.answer, '/files/A%252F%25CF%2580%2520%252B.txt');
  assert.equal(inspectFlowExpression("@uriComponentToString('abc','extra')").supported, false);
  for (const name of ['uriComponent', 'encodeUriComponent', 'uriComponentToString']) {
    assert.throws(() => resolveFlowValue('@' + name + '(2)', {}), { code: 'LocalFlowExpression' });
  }
});

test('an imported HTTP workflow writes a local Azure Blob, reads metadata by path and returns the bytes by ID', async (t) => {
  const apiId = '/providers/Microsoft.PowerApps/apis/shared_azureblob';
  const blob = (operationId, parameters, after) => ({
    type: 'OpenApiConnection',
    inputs: { host: { apiId, operationId }, parameters: { dataset: 'AccountNameFromSettings', ...parameters } },
    ...(after ? { runAfter: { [after]: ['Succeeded'] } } : {}),
  });
  const definition = {
    triggers: { request: { type: 'Request', kind: 'Http', inputs: { method: 'POST' } } },
    actions: {
      upload: blob('CreateFile_V2', {
        folderPath: '/incoming',
        name: "@triggerBody()?['name']",
        body: "@triggerBody()?['data']",
      }),
      metadata: blob('GetFileMetadataByPath_V2', { path: "@body('upload')?['Path']" }, 'upload'),
      download: blob('GetFileContent_V2', { id: "@body('metadata')?['Id']" }, 'metadata'),
      reply: {
        type: 'Response',
        inputs: {
          statusCode: 201,
          body: {
            name: "@uriComponentToString(uriComponent(body('metadata')?['Name']))",
            size: "@body('metadata')?['Size']",
            data: "@body('download')",
          },
        },
        runAfter: { download: ['Succeeded'] },
      },
      error: {
        type: 'Response',
        inputs: { statusCode: 400, body: { status: "@actions('upload')?['status']" } },
        runAfter: { upload: ['Failed'] },
      },
    },
  };
  const run = await host(t, definition, {
    connections: {
      shared_azureblob: {
        provider: 'azure-blob',
        connector: 'shared_azureblob',
        settings: { parameters: { account: 'fixturefiles', container: 'incoming', storage: 'local' } },
      },
    },
  });
  const file = { name: 'A + π.png', data: { '$content-type': 'image/png', $content: 'AP+A' } };
  const good = await run(file);
  const answer = await good.json();
  assert.equal(good.status, 201, JSON.stringify(answer));
  assert.deepEqual(answer, { ...file, size: 3 });
  const bad = await run({ ...file, name: 'outside/file.png' });
  assert.equal(bad.status, 400);
  assert.deepEqual(await bad.json(), { status: 'Failed' });
});
