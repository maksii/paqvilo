// @test-kind contract: Paqvilo's designed local model of two designer-saved shapes (mirage/docs/operations.md), on invented flows: an Initialize variable action without `value` (an empty Value box) starts as its type's initial value, and a connector action's `authentication` input (the connection key, for example a child flow's X-MS-APIM-Tokens header) is not evaluated because the local connection supplies identity.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createScheduler, fixedClock, sequentialIds } from '../lib/runtime-clock.mjs';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { createHostFlowRuns } from '../lib/flow-runs.mjs';
import { executeFlowDefinition, runTrackedFlow } from '../lib/flow-runtime.mjs';

const button = (actions) => ({ triggers: { manual: { type: 'Request', kind: 'Button' } }, actions });

// @test-kind observation: three runs of a connection-less probe flow in one hosted Power Automate environment, compared by hand: variables initialized without a value read 0 (integer), 0 (float), false (boolean), '' (string), [] with length 0 (array) and null (object). The append to the array is this test's own setup.
test('Initialize variable without a value starts as the empty value of its type, an object as null', async () => {
  const store = await new DataStore({ state: emptyState() }).init();
  const types = ['integer', 'float', 'boolean', 'string', 'array', 'object'];
  const run = executeFlowDefinition({
    definition: button({
      Init: { type: 'InitializeVariable', inputs: { variables: types.map((type) => ({ name: `v_${type}`, type })) } },
      Append: {
        type: 'AppendToArrayVariable',
        runAfter: { Init: ['Succeeded'] },
        inputs: { name: 'v_array', value: 'x' },
      },
      Out: {
        type: 'Compose',
        runAfter: { Append: ['Succeeded'] },
        inputs: Object.fromEntries([
          ...types.map((type) => [type, `@variables('v_${type}')`]),
          ['length', "@length(variables('v_array'))"],
        ]),
      },
    }),
    input: {},
    store,
    context: { background: true },
  });
  assert.equal(run.status, 'Succeeded');
  assert.deepEqual(run.actions.Out.outputs, {
    integer: 0,
    float: 0,
    boolean: false,
    string: '',
    array: ['x'],
    object: null,
    length: 1,
  });
});

test('Initialize variable with a value of another type still fails', async () => {
  const store = await new DataStore({ state: emptyState() }).init();
  assert.throws(
    () =>
      executeFlowDefinition({
        definition: button({
          Init: { type: 'InitializeVariable', inputs: { variables: [{ name: 'n', type: 'object', value: 'text' }] } },
        }),
        input: {},
        store,
        context: { background: true },
      }),
    /has an invalid type/,
  );
});

test("a connector action's raw authentication input naming an absent trigger header does not fail the action", async (t) => {
  const clock = fixedClock(Date.parse('2026-01-01T00:00:00.000Z'));
  const store = await new DataStore({ state: emptyState(), clock, ids: sequentialIds() }).init();
  const scheduler = createScheduler({ clock, manual: true });
  ownedFixture(t).add(() => scheduler.close());
  const pack = {
    id: 'auth-pack',
    connectors: { 'shared_auth-5fapi': { operations: { Op: async () => ({ statusCode: 200, body: { ok: true } }) } } },
  };
  const connectors = createConnectorRuntime({ store, scheduler, clock, packs: [pack] });
  const definition = button({
    Call: {
      type: 'OpenApiConnection',
      inputs: {
        host: { apiId: '/providers/Microsoft.PowerApps/apis/shared_auth-5fapi', operationId: 'Op' },
        parameters: {},
        authentication: {
          type: 'Raw',
          value: "@json(decodeBase64(triggerOutputs().headers['X-MS-APIM-Tokens']))['$ConnectionKey']",
        },
      },
    },
    Reply: { type: 'Response', runAfter: { Call: ['Succeeded'] }, inputs: { statusCode: 200, body: "@body('Call')" } },
  });
  const flow = { definition, mode: 'exported', connectors };
  const runs = createHostFlowRuns({ store, clock, scheduler, approvals: connectors.approvals, flowOf: () => flow });
  runs.attach({});
  ownedFixture(t).add(() => runs.close());
  const answer = await runTrackedFlow({
    runs,
    processId: '{AAAAAAAA-1111-4222-8333-000000000002}',
    name: 'Invented child',
    trigger: 'Test',
    definition,
    input: {},
    store,
    connectors,
  });
  assert.deepEqual(answer, { status: 200, body: { ok: true } });
});
