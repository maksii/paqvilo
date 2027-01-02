// @test-kind contract: the documented read of flow runs, simulator.flowRuns() and the testing client's flowRuns() (docs/public-api.md), on invented flows
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { connectRuntime } from '../testing.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const GOOD = '77777777-7777-4777-8777-0000000000c1',
  BAD = '77777777-7777-4777-8777-0000000000c2',
  ON_DEMAND = '77777777-7777-4777-8777-0000000000c4';
const SECRET = 'invented-trigger-text';
const rowTrigger = {
  row: {
    type: 'OpenApiConnectionWebhook',
    inputs: {
      host: { apiId: '/apis/shared_commondataserviceforapps', operationId: 'SubscribeWebhookTrigger' },
      parameters: {
        'subscriptionRequest/message': 1,
        'subscriptionRequest/entityname': 'x_item',
        'subscriptionRequest/scope': 4,
      },
    },
  },
};
const flow = (id, name, actions, triggers = rowTrigger) => ({
  [`Workflows/${name}.json`]: JSON.stringify({ properties: { definition: { triggers, actions } } }),
  [`Workflows/${name}.json.data.xml`]: `<Workflow WorkflowId="${id}" Name="${name}"><StateCode>1</StateCode></Workflow>`,
});
const files = {
  'website.yml': 'adx_websiteid: site\nadx_name: Invented flow runs\n',
  'Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>InventedRuns</UniqueName><Version>1.0</Version></SolutionManifest></ImportExportXml>',
  ...flow(GOOD, 'Good', { keep: { type: 'Compose', inputs: "@triggerBody()?['x_name']" } }),
  ...flow(BAD, 'Bad', {
    stop: {
      type: 'Terminate',
      inputs: { runStatus: 'Failed', runError: { code: 'Refused', message: 'The item was refused.' } },
    },
  }),
  ...flow(
    ON_DEMAND,
    'OnDemand',
    { Try: { type: 'Scope', actions: { Sum: { type: 'Compose', inputs: "@add('x', 1)" } } } },
    { manual: { type: 'Request', kind: 'Button', inputs: { schema: { type: 'object' } } } },
  ),
};
const profile = {
  userId: '77777777-7777-4777-8777-0000000000c3',
  evidence: 'Invented flow owner',
  grants: [{ entity: 'x_item', operations: ['read'] }],
};

async function start(t, kind) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-flow-runs-read-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), body);
  }
  const simulator = await createSimulator({
    ...(kind === 'power-pages' ? { sourceDir: root } : { runtime: { kind }, projectRoot: root }),
    solutionRoots: [root],
    port: 0,
    watch: false,
    packs: [
      {
        id: 'invented-flow-owners',
        name: 'Invented',
        description: 'Invented',
        matches: () => true,
        presets: () => ({}),
        operationDefaults: { [`cloud-flow:${ON_DEMAND}`]: { mode: 'exported' } },
        flowIdentities: { [GOOD]: profile, [BAD]: profile, [ON_DEMAND]: profile },
      },
    ],
    initial: {
      version: 1,
      permissions: [],
      plugins: [],
      settings: { permissionMode: 'enforce' },
      mappings: { x_item: { entitySet: 'x_items', idColumn: 'x_itemid', fields: { x_name: { type: 'string' } } } },
      tables: { x_item: [] },
    },
  });
  ownedFixture(t).add(() => simulator.close());
  return simulator;
}

for (const kind of ['power-pages', 'dataverse-api'])
  test(`${kind}: the runs that a row started are read in process and through the client`, async (t) => {
    const simulator = await start(t, kind);
    assert.deepEqual(simulator.flowRuns(), []);
    const row = await simulator.store.create('x_item', { x_name: SECRET }, { admin: true });
    await simulator.settle();
    const runs = simulator.flowRuns();
    assert.equal(runs.length, 2);
    for (const run of runs) {
      assert.equal(run.triggertype, 'Automated');
      assert.deepEqual(run.triggerRow, { table: 'x_item', id: row.x_itemid });
      assert.ok(Date.parse(run.endtime) >= Date.parse(run.starttime));
    }
    const [failed, ...others] = simulator.flowRuns({ status: 'Failed' });
    assert.deepEqual(others, []);
    assert.deepEqual([failed.processId, failed.errorCode], [BAD, 'LocalFlowTerminated']);
    assert.equal(typeof failed.errorMessage, 'string');
    assert.deepEqual(failed.failedAction, {
      action: 'stop',
      type: 'Terminate',
      status: 'Failed',
      code: 'LocalFlowTerminated',
      message: 'The item was refused.',
    });
    assert.equal(simulator.flowRuns({ processId: GOOD })[0].failedAction, null);
    const read = await (await fetch(`${simulator.url}/_sim/api/flow-runs/${failed.id}`)).json();
    assert.deepEqual(read.failedAction, failed.failedAction);
    const { diagnostics } = await (await fetch(`${simulator.url}/_sim/api/diagnostics`)).json();
    const note = diagnostics.find(({ code }) => code === 'FLOW_TRIGGER_FAILED');
    assert.deepEqual(note?.failedAction, failed.failedAction);
    assert.deepEqual(
      simulator.flowRuns({ processId: GOOD.toUpperCase() }).map(({ status }) => status),
      ['Succeeded'],
    );
    assert.doesNotMatch(JSON.stringify(runs), new RegExp(SECRET), 'no run carries the values of its row');

    const client = await connectRuntime({ origin: simulator.url });
    assert.deepEqual(await client.flowRuns(), runs);
    assert.deepEqual(await client.flowRuns({ processId: BAD, status: 'Failed' }), [failed]);
    for (const [filters, message] of [
      [{ state: 'Failed' }, /does not know the option 'state'/],
      [{ status: 'failed' }, /status must be one of Running, Waiting, Succeeded/],
      [{ processId: '' }, /processId must be the ID of a cloud flow/],
    ]) {
      assert.throws(() => simulator.flowRuns(filters), { name: 'TypeError', message });
      await assert.rejects(client.flowRuns(filters), { name: 'TypeError', message });
    }
  });

test('the answer of a run started on demand names the action that failed it', async (t) => {
  const simulator = await start(t, 'dataverse-api');
  const response = await fetch(`${simulator.url}/_sim/api/flow-runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': simulator.csrf },
    body: JSON.stringify({ processId: ON_DEMAND, input: {} }),
  });
  const answer = await response.json();
  assert.equal(response.status, 400);
  assert.equal(answer.error.code, 'LocalFlowFailed');
  assert.deepEqual([answer.failedAction.action, answer.failedAction.code], ['Try/Sum', 'InvalidTemplate']);
  const [run] = simulator.flowRuns({ processId: ON_DEMAND });
  assert.equal(run.id, answer.runId);
  assert.deepEqual(run.failedAction, answer.failedAction);
});
