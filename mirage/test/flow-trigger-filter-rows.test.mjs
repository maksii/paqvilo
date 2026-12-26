// @test-kind observation: recorded on hosted flows, 2026-12-23: Dataverse evaluated the filter rows of a trigger for five invented rows (Alpha, alpha, Beta, Zlph and one without a name)
// The filter rows of a Dataverse trigger. They are no $filter: a text function compared with false counts, letter case
// matters, and a row without the value meets neither a text function nor its negation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { createFlowTriggerRunner } from '../lib/flow-triggers.mjs';
import { operationCatalogue } from '../lib/operation-catalogue.mjs';

const FLOW = '10000000-0000-4000-8000-000000000001',
  OWNER = '20000000-0000-4000-8000-000000000001',
  DATAVERSE = '/apis/shared_commondataserviceforapps',
  NAMES = ['Alpha', 'alpha', 'Beta', 'Zlph', null];

// The names of the created rows that start a flow with this filter.
async function started(t, filterexpression) {
  const profile = {
    userId: OWNER,
    evidence: 'Invented flow owner',
    grants: [
      { entity: 'x_order', operations: ['read'] },
      { entity: 'x_note', operations: ['read', 'create'] },
    ],
  };
  const store = new DataStore({
    state: {
      version: 1,
      mappings: {
        x_order: { entitySet: 'x_orders', idColumn: 'x_orderid', fields: { x_name: { type: 'string' } } },
        x_note: { entitySet: 'x_notes', idColumn: 'x_noteid' },
      },
      tables: { x_order: [], x_note: [] },
      permissions: [],
      plugins: [],
      settings: { permissionMode: 'enforce' },
    },
  });
  const definition = {
    triggers: {
      row: {
        type: 'OpenApiConnectionWebhook',
        inputs: {
          host: { apiId: DATAVERSE, operationId: 'SubscribeWebhookTrigger' },
          parameters: {
            'subscriptionRequest/message': 1,
            'subscriptionRequest/entityname': 'x_order',
            'subscriptionRequest/scope': 4,
            'subscriptionRequest/filterexpression': filterexpression,
          },
        },
      },
    },
    actions: {
      Note: {
        type: 'OpenApiConnection',
        inputs: {
          host: { apiId: DATAVERSE, operationId: 'CreateRecord' },
          parameters: { entityName: 'x_notes', 'item/x_name': "@triggerOutputs()?['body/x_name']" },
        },
      },
    },
  };
  const workflows = new Map([
      [FLOW, { file: '/invented/flow.json', active: true, definition: { properties: { definition } } }],
    ]),
    identities = new Map([[FLOW, profile]]),
    notes = [];
  const runner = createFlowTriggerRunner({
    store,
    workflows: () => workflows,
    identities: () => identities,
    items: () => operationCatalogue({ portal: {}, workflows, handlers: { flowIdentities: identities } }),
    diagnostic: (note) => notes.push(note),
  });
  t.after(() => runner.close());
  for (const x_name of NAMES) await store.create('x_order', { x_name }, { admin: true });
  await runner.drain();
  assert.deepEqual(
    notes.filter((note) => note.code === 'FLOW_TRIGGER_FAILED'),
    [],
  );
  return store.snapshot().tables.x_note.map((row) => row.x_name ?? null);
}
const answers = async (t, rows) => {
  const found = [];
  for (const [filter] of rows) found.push([filter, await started(t, filter)]);
  return found;
};

// @test-kind observation: recorded on hosted flows, 2026-12-23, two runs with new rows
test('a text function of the filter rows counts what it is compared with and keeps letter case', async (t) => {
  const rows = [
    ["startswith(x_name,'A')", ['Alpha']],
    ["startswith(x_name,'A') eq true", ['Alpha']],
    ["startswith(x_name,'A') eq false", ['alpha', 'Beta', 'Zlph']],
    ["startswith(x_name,'A') ne true", ['alpha', 'Beta', 'Zlph']],
    ["not startswith(x_name,'A')", ['alpha', 'Beta', 'Zlph']],
    ["contains(x_name,'lph') eq false", ['Beta']],
    ["endswith(x_name,'a') eq false", ['Zlph']],
  ];
  assert.deepEqual(await answers(t, rows), rows);
});

// @test-kind observation: recorded on hosted flows, 2026-12-23, one run, and 2026-12-24, two more runs with the same answers
test('a column of the filter rows compares with letter case, and ne takes the row without a value', async (t) => {
  const rows = [
    ["false eq startswith(x_name,'A')", ['alpha', 'Beta', 'Zlph']],
    ['x_name eq null', [null]],
    ["x_name eq 'ALPHA'", []],
    ["x_name ne 'Alpha'", ['alpha', 'Beta', 'Zlph', null]],
  ];
  assert.deepEqual(await answers(t, rows), rows);
});
