// @test-kind unproven: local model of row-triggered flow runs, their filters and activation; no recording of a hosted run is cited
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHostFlowRuns } from '../lib/flow-runs.mjs';
import { DataStore } from '../lib/data.mjs';
import { createFlowTriggerRunner } from '../lib/flow-triggers.mjs';
import { operationCatalogue } from '../lib/operation-catalogue.mjs';
const id = '10000000-0000-0000-0000-000000000001',
  user = '20000000-0000-0000-0000-000000000001';
const profile = {
  userId: user,
  evidence: 'Invented explicit flow owner',
  grants: [
    { entity: 'widget', operations: ['read'] },
    { entity: 'audit', operations: ['read', 'create'] },
  ],
};
const source = (message = 4, filter = "title eq 'Allowed'") => ({
  properties: {
    definition: {
      triggers: {
        row: {
          type: 'OpenApiConnectionWebhook',
          inputs: {
            host: { apiId: '/apis/shared_commondataserviceforapps', operationId: 'SubscribeWebhookTrigger' },
            parameters: {
              'subscriptionRequest/message': message,
              'subscriptionRequest/entityname': 'widget',
              'subscriptionRequest/scope': 4,
              'subscriptionRequest/filteringattributes': 'title',
              ...(filter ? { 'subscriptionRequest/filterexpression': filter } : {}),
            },
          },
        },
      },
      actions: {
        create: {
          type: 'OpenApiConnection',
          inputs: {
            host: { apiId: '/apis/shared_commondataserviceforapps', operationId: 'CreateRecord' },
            parameters: { entityName: 'audits', 'item/message': "@triggerOutputs()['body/SdkMessage']" },
          },
        },
      },
    },
  },
});
const data = () =>
  new DataStore({
    state: {
      version: 1,
      mappings: {
        widget: {
          entitySet: 'widgets',
          idColumn: 'widgetid',
          fields: { title: { type: 'string' }, parentid: { type: 'lookup' } },
        },
        audit: { entitySet: 'audits', idColumn: 'auditid' },
      },
      tables: { widget: [], audit: [] },
      permissions: [],
      plugins: [],
      settings: { permissionMode: 'enforce' },
    },
  });
function setup(t, { message = 4, filter, active = true, overrides = {} } = {}) {
  const store = data(),
    workflow = {
      file: '/invented/flow.json',
      active,
      activation: { sourceValue: active ? 1 : 0 },
      definition: source(message, filter),
    },
    workflows = new Map([[id, workflow]]),
    identities = new Map([[id, profile]]),
    notes = [];
  const runner = createFlowTriggerRunner({
    store,
    workflows: () => workflows,
    identities: () => identities,
    items: () => operationCatalogue({ portal: {}, workflows, handlers: { flowIdentities: identities }, overrides }),
    diagnostic: (n) => notes.push(n),
  });
  t.after(() => runner.close());
  return { store, workflow, runner, notes };
}
test('Activated imported row trigger runs post-save on create and submitted unchanged update, with scalar source filters', async (t) => {
  const { store, runner, notes } = setup(t);
  const row = await store.create('widget', { title: 'Allowed' }, { admin: true });
  await runner.drain();
  assert.equal(store.snapshot().tables.audit[0].message, 'Create');
  await store.update('widget', row.widgetid, { description: 'Unrelated' }, { admin: true });
  await runner.drain();
  assert.equal(store.snapshot().tables.audit.length, 1);
  await store.update('widget', row.widgetid, { title: 'Allowed' }, { admin: true });
  await runner.drain();
  assert.equal(store.snapshot().tables.audit.length, 2);
  assert.equal(store.snapshot().tables.audit[1].message, 'Update');
  await store.update('widget', row.widgetid, { title: 'Filtered' }, { admin: true });
  await runner.drain();
  assert.equal(store.snapshot().tables.audit.length, 2);
  assert.ok(notes.some((n) => n.code === 'FLOW_TRIGGER_COMPLETED'));
  await runner.close();
  assert.deepEqual(runner.status(), { pending: 0, closed: true });
});
test('Rolled-back primary writes emit no flow; committed PreValidation SDK writes retain their events', async (t) => {
  const { store, runner } = setup(t, { filter: '' });
  store.setPluginPipeline(
    ({ entity, stage }) => {
      if (entity === 'widget' && stage === 20) throw Error('Rejected primary');
    },
    ({ entity }) => entity === 'widget',
  );
  await assert.rejects(store.create('widget', { title: 'Rejected' }, { admin: true }), /Rejected primary/);
  await runner.drain();
  assert.equal(store.snapshot().tables.audit.length, 0);
  store.setPluginPipeline(
    ({ entity, stage, target }) => {
      if (entity === 'audit' && stage === 10 && target.message === 'Rejected') {
        store.sdkMutation(() => store.createRecord('widget', { title: 'Independent' }, { admin: true }));
        throw Error('Later primary rejection');
      }
    },
    ({ entity }) => entity === 'audit',
  );
  await assert.rejects(store.create('audit', { message: 'Rejected' }, { admin: true }), /Later primary rejection/);
  await runner.drain();
  assert.equal(store.snapshot().tables.widget.length, 1);
  assert.equal(store.snapshot().tables.audit.length, 1);
});
test('Triggered action failure preserves earlier connector write and never rejects committed caller', async (t) => {
  const { store, workflow, runner, notes } = setup(t, { filter: '' });
  workflow.definition.properties.definition.actions.failure = {
    type: 'Terminate',
    runAfter: { create: ['Succeeded'] },
    inputs: { runStatus: 'Failed', runError: { message: 'Later flow failure' } },
  };
  const row = await store.create('widget', { title: 'Committed' }, { admin: true });
  await runner.drain();
  assert.equal(store.snapshot().tables.widget[0].widgetid, row.widgetid);
  assert.equal(store.snapshot().tables.audit.length, 1);
  assert.ok(notes.some((n) => n.code === 'FLOW_TRIGGER_FAILED'));
});
test('Draft sources never auto-enable and explicit source mock or disabled choice remains available', async (t) => {
  const { store, runner, notes } = setup(t, { active: false, filter: '' });
  await store.create('widget', { title: 'Draft source' }, { admin: true });
  await runner.drain();
  assert.equal(store.snapshot().tables.audit.length, 0);
  assert.ok(notes.some((n) => n.code === 'FLOW_TRIGGER_PLACEHOLDER'));
});
test('Combined deleted trigger uses retained local snapshot and ignores update-only select columns', async (t) => {
  const { store, runner } = setup(t, { message: 5, filter: '' });
  const row = await store.create('widget', { description: 'No selected title' }, { admin: true });
  await runner.drain();
  await store.remove('widget', row.widgetid, { admin: true });
  await runner.drain();
  assert.deepEqual(
    store.snapshot().tables.audit.map((r) => r.message),
    ['Create', 'Delete'],
  );
});
test('Explicit mock/disabled choices do not require original activation or backend connection; manual activation is traced', async (t) => {
  const key = 'cloud-flow:' + id,
    { store, runner, notes, workflow } = setup(t, {
      active: false,
      filter: '',
      overrides: { [key]: { mode: 'mock' } },
    });
  await store.create('widget', { title: 'Mocked draft' }, { admin: true });
  await runner.drain();
  assert.ok(notes.some((n) => n.code === 'FLOW_TRIGGER_MOCK' && n.sourceActivation === false));
  assert.equal(store.snapshot().tables.audit.length, 0);
  await runner.close();
  const manual = createFlowTriggerRunner({
    store,
    workflows: () => new Map([[id, workflow]]),
    identities: () => new Map([[id, profile]]),
    items: () =>
      operationCatalogue({
        portal: {},
        workflows: new Map([[id, workflow]]),
        handlers: { flowIdentities: new Map([[id, profile]]) },
        overrides: { [key]: { mode: 'exported', activation: 'local-enabled' } },
      }),
    diagnostic: (n) => notes.push(n),
  });
  ownedFixture(t).add(() => manual.close());
  await store.create('widget', { title: 'Explicit local activation' }, { admin: true });
  await manual.drain();
  assert.equal(store.snapshot().tables.audit.length, 1);
  assert.ok(notes.some((n) => n.code === 'FLOW_TRIGGER_ACTIVATION_OVERRIDE'));
  assert.equal(workflow.active, false);
});
test('Empty source select list means no filter, a cleared lookup counts as a written column, and an unknown column fails', async (t) => {
  const { store, runner, workflow, notes } = setup(t, { filter: '' }),
    parameters = workflow.definition.properties.definition.triggers.row.inputs.parameters;
  parameters['subscriptionRequest/filteringattributes'] = '';
  const row = await store.create('widget', { title: 'Initial' }, { admin: true });
  await runner.drain();
  await store.update('widget', row.widgetid, { description: 'No select filter' }, { admin: true });
  await runner.drain();
  assert.equal(store.snapshot().tables.audit.length, 2);
  // A lookup among the select columns counts, also when it is cleared (recorded on hosted flows, 2026-12-24, two runs).
  parameters['subscriptionRequest/filteringattributes'] = 'parentid';
  await store.update('widget', row.widgetid, { parentid: null }, { admin: true });
  await runner.drain();
  assert.equal(store.snapshot().tables.audit.length, 3);
  parameters['subscriptionRequest/filteringattributes'] = 'unknown';
  await store.update('widget', row.widgetid, { unknown: 'No metadata' }, { admin: true });
  await runner.drain();
  // The subscription of such a trigger fails (recorded 2027-01-01 in a hosted environment, two runs).
  assert.deepEqual(
    notes.filter((n) => n.code === 'FLOW_TRIGGER_SUBSCRIPTION_FAILED').map((n) => n.error),
    [{ code: '0x80040203', message: 'The following filtering attributes are not valid in entity widget: unknown' }],
  );
  assert.equal(store.snapshot().tables.audit.length, 3);
});

test('committed Dataverse trigger conditions filter before flow history or connector effects without rolling back the source row', async (t) => {
  const { store, workflow, runner, notes } = setup(t, { filter: '' });
  const runs = createHostFlowRuns({ store });
  runs.attach({ store });
  t.after(() => runs.close());
  workflow.definition.properties.definition.triggers.row.conditions = [
    { expression: "@equals(triggerBody()?['title'],'Allowed')" },
  ];
  await store.create('widget', { title: 'Filtered by condition' }, { admin: true });
  await runner.drain();
  assert.equal(store.state.tables.widget.length, 1);
  assert.equal(store.state.tables.audit.length, 0);
  assert.equal(runs.list().length, 0);
  assert.ok(notes.some((note) => note.code === 'FLOW_TRIGGER_SKIPPED'));
  await store.create('widget', { title: 'Allowed' }, { admin: true });
  await runner.drain();
  assert.equal(store.state.tables.widget.length, 2);
  assert.equal(store.state.tables.audit.length, 1);
  assert.equal(runs.list().length, 1);
  workflow.definition.properties.definition.triggers.row.conditions = [{ expression: "@triggerBody()['absent']" }];
  await store.create('widget', { title: 'Committed despite condition error' }, { admin: true });
  await runner.drain();
  assert.equal(store.state.tables.widget.length, 3);
  assert.equal(store.state.tables.audit.length, 1);
  assert.equal(runs.list().length, 1);
  assert.ok(notes.some((note) => note.code === 'FLOW_TRIGGER_FAILED' && note.error.code === 'LocalFlowExpression'));
});
// @test-kind contract: a job whose start is not committed stays Ready and runs again (lib/committed-work.mjs)
test('A run whose start cannot be committed runs once when its job is tried again', async (t) => {
  const { store, runner, notes } = setup(t);
  const runs = createHostFlowRuns({ store, flowOf: () => null });
  runs.attach({ store });
  t.after(() => runs.close());
  const transact = store.transact.bind(store);
  let failures = 0;
  store.transact = (fn, options) =>
    transact(async () => {
      const result = await fn();
      if (!options?.nested && !failures && runs.list({}).some((run) => run.status === 'Running')) {
        failures++;
        throw new Error('Invented commit failure');
      }
      return result;
    }, options);
  await store.create('widget', { title: 'Allowed' }, { admin: true });
  await runner.drain();
  assert.equal(failures, 1);
  assert.deepEqual(
    notes.filter((n) => n.code === 'FLOW_TRIGGER_QUEUE_FAILED').map((n) => n.error.message),
    ['Invented commit failure'],
  );
  assert.equal(store.state.tables.audit.length, 1);
  assert.deepEqual(
    runs.list({}).map((run) => run.status),
    ['Succeeded'],
  );
  assert.equal(store.tableRows('asyncoperation').filter((job) => job.statecode === 0).length, 0);
});

/**
 * A store with the tables `tables` and a runner of one row-trigger flow per entry of `flows`, `[table, message]`. The
 * catalogue and the workflows stay the same objects until `replace()`, as a host keeps them between changes of definitions.
 */
function manyFlows(t, tables, flows, overrides = {}) {
  const store = new DataStore({
    state: {
      version: 1,
      mappings: Object.fromEntries(
        tables.map((name) => [name, { entitySet: name + 's', idColumn: name + 'id', fields: {} }]),
      ),
      tables: Object.fromEntries(tables.map((name) => [name, []])),
      permissions: [],
      plugins: [],
      settings: { permissionMode: 'enforce' },
    },
  });
  const key = (index) => `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
  const grants = tables.map((entity) => ({ entity, operations: ['read'] }));
  let workflows, items, identities;
  const replace = (next, choices = {}) => {
    workflows = new Map(
      next.map(([table, message], index) => {
        const definition = source(message, '');
        const { triggers } = definition.properties.definition;
        triggers.row.inputs.parameters['subscriptionRequest/entityname'] = table;
        triggers.row.inputs.parameters['subscriptionRequest/filteringattributes'] = '';
        definition.properties.definition.actions = { Note: { type: 'Compose', inputs: 1 } };
        return [key(index), { active: true, definition }];
      }),
    );
    identities = new Map([...workflows.keys()].map((flow) => [flow, { ...profile, grants }]));
    const named = Object.fromEntries(Object.entries(choices).map(([index, one]) => ['cloud-flow:' + key(index), one]));
    items = operationCatalogue({ portal: {}, workflows, handlers: { flowIdentities: identities }, overrides: named });
  };
  replace(flows, overrides);
  const notes = [];
  const asked = { mappings: 0 };
  const resolveMapping = store.resolveMapping.bind(store);
  const addCommitStager = store.addCommitStager.bind(store);
  let staging = false;
  store.resolveMapping = (...args) => {
    if (staging) asked.mappings++;
    return resolveMapping(...args);
  };
  store.addCommitStager = (stage) =>
    addCommitStager((...args) => {
      staging = true;
      try {
        return stage(...args);
      } finally {
        staging = false;
      }
    });
  const runner = createFlowTriggerRunner({
    store,
    workflows: () => workflows,
    identities: () => identities,
    items: () => items,
    diagnostic: (note) => note.code.startsWith('FLOW_TRIGGER_') && notes.push(note),
  });
  t.after(() => runner.close());
  /** What the flows did after `write`, as [code without its prefix, index of the flow], in order. */
  const after = async (write) => {
    notes.length = 0;
    await write();
    await runner.drain();
    return notes.map((note) => [
      note.code.replace('FLOW_TRIGGER_', ''),
      [...workflows.keys()].indexOf(note.operationKey.replace('cloud-flow:', '')),
    ]);
  };
  const create = (table) => after(() => store.create(table, { title: 'Invented' }, { admin: true }));
  return { store, runner, asked, after, create, replace };
}
// @test-kind contract: a write asks only the flows that its table and operation can start, however many others there are
test('flows on other tables and operations cost a write nothing', async (t) => {
  const others = Array.from({ length: 20 }, (_, index) => `x_other${index}`);
  const counts = [];
  for (const unrelated of [[], others.map((table) => [table, 7]), others.map(() => ['x_main', 2])]) {
    const { asked, create } = manyFlows(t, ['x_main', ...others], [['x_main', 1], ...unrelated]);
    for (let write = 0; write < 11; write++) assert.deepEqual(await create('x_main'), [['COMPLETED', 0]]);
    counts.push(asked.mappings);
  }
  assert.deepEqual(counts, [11, 11, 11]);
});
// @test-kind contract: the flows of a write keep the order of the catalogue, whichever name their trigger has for the table
test('flows start in catalogue order, and a trigger without a known table is reported in its place', async (t) => {
  const disabled = { 0: { mode: 'disabled' }, 2: { mode: 'disabled' }, 5: { mode: 'disabled' } };
  const flows = [
    ['x_mains', 1],
    ['x_lost', 2],
    ['x_main', 4],
    ['x_other', 1],
    ['x_main', 3],
    ['x_mains', 7],
  ];
  const { create, after, store } = manyFlows(t, ['x_main', 'x_other'], flows, disabled);
  const expected = [
    ['DISABLED', 0],
    ['UNSUPPORTED', 1],
    ['DISABLED', 2],
    ['DISABLED', 5],
  ];
  assert.deepEqual(await create('x_main'), expected);
  const { x_mainid } = store.snapshot().tables.x_main[0];
  const removed = await after(() => store.remove('x_main', x_mainid, { admin: true }));
  assert.deepEqual(removed, [
    ['UNSUPPORTED', 1],
    ['DISABLED', 5],
  ]);
});
// @test-kind contract: a changed catalogue, flow choice or table counts from the next write on
test('a new flow, another choice for a flow and a table that is registered later count at once', async (t) => {
  const { store, create, replace } = manyFlows(t, ['x_main'], [['x_late', 1]]);
  assert.deepEqual(await create('x_main'), [['UNSUPPORTED', 0]]);
  await store.transact(() => {
    store.state.mappings.x_late = { entitySet: 'x_lates', idColumn: 'x_lateid', fields: {} };
    store.state.tables.x_late = [];
  });
  assert.deepEqual(await create('x_main'), []);
  replace(
    [
      ['x_late', 2],
      ['x_main', 1],
    ],
    { 1: { mode: 'mock' } },
  );
  assert.deepEqual(await create('x_main'), [['MOCK', 1]]);
  replace([['x_main', 1]]);
  assert.deepEqual(await create('x_main'), [['COMPLETED', 0]]);
  replace([]);
  assert.deepEqual(await create('x_main'), []);
});
// @test-kind contract: a stopping runner names every flow that a later write does not start any more, as before
test('a write after the stop boundary is reported for every row-trigger flow', async (t) => {
  const { runner, create } = manyFlows(
    t,
    ['x_main', 'x_other'],
    [
      ['x_other', 1],
      ['x_main', 2],
    ],
  );
  runner.beginClose();
  assert.deepEqual(await create('x_main'), [
    ['STOPPED', 0],
    ['STOPPED', 1],
  ]);
});
