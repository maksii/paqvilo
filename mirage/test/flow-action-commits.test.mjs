// @test-kind contract: what the commit of each flow action means for a change set, a caller's transaction, a reset, a restart and the simulation levels (mirage/docs/operations.md, Services that call back)
import test from 'node:test';
import assert from 'node:assert/strict';
import { flowRunsOf } from '../lib/flow-runs.mjs';
import { runTrackedFlow } from '../lib/flow-runtime.mjs';
import { CASE, CONNECTOR, callbackHost, dataverse, post, reply, request } from './support/flow-callback-host.mjs';

const id = (n) => `77777777-7777-4777-8777-0000000000${n}`;
const STEPS = id('b1'),
  SET = id('b3'),
  CALLS = id('b4'),
  PARENT = id('b5'),
  CHILD = id('b6'),
  WORKS = id('b7'),
  STARTS = id('b8');
const NEW = id('b9'),
  NONE = id('ba'),
  OWN = id('bb');
const after = (name) => ({ [name]: ['Succeeded'] });
const get = (recordId, runAfter) => dataverse('GetItem', { entityName: 'x_cases', recordId }, runAfter);
const update = (recordId, runAfter) =>
  dataverse('UpdateOnlyRecord', { entityName: 'x_cases', recordId, 'item/x_number': 'flow-b2' }, runAfter);
const create = (item, runAfter) => dataverse('CreateRecord', { entityName: 'x_cases', ...item }, runAfter);
const flows = (origin) => ({
  // The recorded flow; the call stands where the recorded one had a delay.
  [STEPS]: {
    triggers: request,
    actions: {
      Add: create({ 'item/x_caseid': NEW, 'item/x_name': 'flow-a1', 'item/x_number': 'flow-b1' }),
      Call: post(`${origin}/outside`, after('Add')),
      Get_1: get(NEW, after('Call')),
      Update: update(NEW, after('Get_1')),
      Get_2: get(NEW, after('Update')),
      List: dataverse('ListRecords', { entityName: 'x_cases' }, after('Get_2')),
      Last: get(NONE, after('List')),
    },
  },
  [SET]: {
    triggers: request,
    actions: {
      Set: dataverse('ExecuteChangeset', {
        requests: [
          { operationId: 'CreateRecord', parameters: { entityName: 'x_cases', 'item/x_name': 'half of the set' } },
          {
            operationId: 'UpdateOnlyRecord',
            parameters: { entityName: 'x_cases', recordId: NEW, 'item/x_name': 'no such row' },
          },
        ],
      }),
      Reply: reply('Set'),
    },
  },
  [CALLS]: {
    triggers: request,
    actions: {
      Own: dataverse('UpdateOnlyRecord', { entityName: 'x_cases', recordId: CASE, 'item/x_name': 'of the run' }),
      Call: post(`${origin}/called`, after('Own')),
      Late: create({ 'item/x_name': 'late' }, after('Call')),
      Reply: reply('Late'),
    },
  },
  [PARENT]: {
    triggers: request,
    actions: {
      Own: create({ 'item/x_caseid': OWN, 'item/x_name': 'of the parent', 'item/x_number': 'flow-b1' }),
      Child: {
        type: 'Workflow',
        runAfter: after('Own'),
        inputs: { host: { workflowReferenceName: CHILD }, body: {} },
      },
      Call: post(`${origin}/outside`, after('Child')),
      Update: update(OWN, after('Call')),
      Update_child: update(NEW, after('Update')),
      Last: get("@triggerBody()?['last']", after('Update_child')),
      Reply: reply('Last'),
    },
  },
  [CHILD]: {
    triggers: { manual: { type: 'Request', kind: 'Button', inputs: { schema: {} } } },
    actions: {
      Row: create({ 'item/x_caseid': NEW, 'item/x_name': 'of the child', 'item/x_number': 'flow-b1' }),
      Reply: reply('Row'),
    },
  },
});
const connectorCall = {
  type: 'OpenApiConnection',
  runAfter: after('Own'),
  inputs: { host: { apiId: `/providers/Microsoft.PowerApps/apis/${CONNECTOR}`, operationId: 'Work' }, parameters: {} },
};
const ownUpdate = dataverse('UpdateOnlyRecord', {
  entityName: 'x_cases',
  recordId: CASE,
  'item/x_name': 'of the run',
});
/** Flows whose service is called by a custom connector, and by a child flow. */
const joined = () => ({
  [WORKS]: { triggers: request, actions: { Own: ownUpdate, Call: connectorCall, Reply: reply('Call') } },
  [STARTS]: {
    triggers: request,
    actions: {
      Child: {
        type: 'Workflow',
        runAfter: {},
        inputs: { host: { workflowReferenceName: WORKS }, body: {} },
      },
      Reply: reply('Child'),
    },
  },
});
const LIMIT = { timeout: 60_000 };
const only =
  (...ids) =>
  (origin) =>
    Object.fromEntries(ids.map((name) => [name, flows(origin)[name]]));

const RUN_FAILED = ['Failed', 'ActionFailed', 'An action failed. No dependent actions succeeded.'];
const ends = ({ store }) =>
  store.state.tables.flowrun.map(({ status, errorcode, errormessage }) => [status, errorcode, errormessage]);

// @test-kind observation: hosted cloud flow with the Dataverse connector, recorded 2026-12-23 in two agreeing runs (Add, a delay with outside Web API requests, Get, Update, Get, List, a Get of a missing row)
test('each action commits by itself: others see and change the row while the run goes on', LIMIT, async (t) => {
  const { sim, service, api, admin, write: add, run } = await callbackHost(t, only(STEPS));
  const seen = {};
  const read = async () => {
    const answer = await api('GET', `x_cases(${NEW})`);
    const { x_name: a, x_number: b } = await answer.json();
    return [answer.status, a, b];
  };
  const patch = async (body) => (await api('PATCH', `x_cases(${NEW})`, body)).status;
  service.outside = async () => {
    seen.get = await read();
    seen.patch = [await patch({ x_name: 'outside' }), await patch({ x_number: 'outside' })];
    seen.post = await add('added outside');
  };
  assert.ok((await run(STEPS)).status >= 400);
  assert.deepEqual(seen, { get: [200, 'flow-a1', 'flow-b1'], patch: [204, 204], post: 204 });
  assert.deepEqual(ends(sim), [RUN_FAILED]);
  // The Update writes its own column only and wins, and the failing last action takes nothing back.
  assert.deepEqual(await read(), [200, 'outside', 'flow-b2']);

  const { journal } = (await admin(`/flow-runs/${sim.store.state.tables.flowrun[0].flowrunid}`)).body;
  const row = (name) => {
    const { statusCode, body } = journal[name].outputs;
    return [statusCode, body.x_name, body.x_number];
  };
  assert.deepEqual(row('Add'), [201, 'flow-a1', 'flow-b1']);
  assert.deepEqual(row('Get_1'), [200, 'outside', 'outside']);
  assert.deepEqual(row('Update'), [200, 'outside', 'flow-b2']);
  assert.deepEqual(row('Get_2'), [200, 'outside', 'flow-b2']);
  assert.equal(journal.List.outputs.statusCode, 200);
  assert.deepEqual(journal.List.outputs.body.value.map((item) => item.x_name).sort(), [
    'added outside',
    'before',
    'outside',
  ]);
  const versions = ['Add', 'Get_1', 'Update'].map((name) => Number(journal[name].outputs.body.versionnumber));
  assert.ok(versions[0] < versions[1] && versions[1] < versions[2], 'each action moves the version');
  const message = `Entity 'x_case' With Id = ${NONE} Does Not Exist`;
  assert.equal(journal.Last.status, 'Failed');
  assert.deepEqual(journal.Last.outputs, {
    statusCode: 404,
    body: { error: { code: '0x80040217', message } },
  });
});

test('a change set of a run is all or nothing', LIMIT, async (t) => {
  const { run, runs, names } = await callbackHost(t, only(SET));
  assert.ok((await run(SET)).status >= 400);
  assert.deepEqual(await names(), ['before']);
  assert.deepEqual(runs(), ['Failed']);
});

// @test-kind observation: hosted parent and child cloud flow, recorded 2026-12-23 in two agreeing runs (outside requests while the parent waits after the child, then the updates of the parent; one run succeeds, one fails at its last action)
for (const [title, last, status, end] of [
  ['the later update of a run wins over a change from outside, and the run succeeds', CASE, 200, ['Succeeded']],
  ['a run that fails later keeps all that it and its child flow wrote', NONE, 400, RUN_FAILED],
])
  test(title, LIMIT, async (t) => {
    const { sim, service, api, run } = await callbackHost(t, only(PARENT, CHILD));
    const read = async (row) => {
      const answer = await (await api('GET', `x_cases(${row})`)).json();
      return [answer.x_name, answer.x_number];
    };
    const both = async () => [await read(OWN), await read(NEW)];
    const seen = {};
    service.outside = async () => {
      seen.rows = await both();
      seen.patch = [];
      for (const row of [OWN, NEW])
        seen.patch.push((await api('PATCH', `x_cases(${row})`, { x_number: 'outside' })).status);
      seen.changed = await both();
    };
    const answer = await run(PARENT, { last });
    assert.equal(answer.status, status, JSON.stringify(answer.body));
    const rows = (number) => [
      ['of the parent', number],
      ['of the child', number],
    ];
    assert.deepEqual(seen, { rows: rows('flow-b1'), patch: [204, 204], changed: rows('outside') });
    assert.deepEqual(await both(), rows('flow-b2'));
    const [parent, child] = ends(sim);
    assert.deepEqual(parent.filter(Boolean), end);
    assert.deepEqual(child.filter(Boolean), ['Succeeded']);
  });

test('a run inside the transaction of its caller commits nothing of it', LIMIT, async (t) => {
  const { sim, service, api, write: add, names } = await callbackHost(t, only(CALLS));
  const { store } = sim,
    runs = flowRunsOf(store);
  const inside = (then) =>
    store.transact(async () => {
      store.state.tables.x_note.push({ x_noteid: NEW });
      const { definition, serviceProfile, connectors, connectionReferences } = runs.flowOf(CALLS);
      const answer = await runTrackedFlow({
        runs,
        processId: CALLS,
        trigger: 'Automated',
        input: {},
        store,
        ...{ definition, serviceProfile, connectors, connectionReferences },
      });
      assert.equal(answer.status, 200);
      await then?.();
    });
  const notes = () => store.state.tables.x_note.length;

  // The service sees nothing of the caller or the run, its own row stays, and the caller takes the rest back.
  let visible;
  service.called = async () => {
    visible = [await names(), notes()];
    assert.equal(await add('of the service'), 204);
  };
  await assert.rejects(
    inside(() => {
      throw new Error('the caller fails');
    }),
    /the caller fails/,
  );
  assert.deepEqual(visible, [['before'], 1]);
  assert.deepEqual([await names(), notes()], [['before', 'of the service'], 1]);

  // Both hold work on one row that is not committed: the change of the service stays and the caller ends with the conflict.
  service.called = async () => {
    assert.equal((await api('PATCH', `x_cases(${CASE})`, { x_name: 'by the service' })).status, 204);
  };
  await assert.rejects(inside(), (error) => {
    assert.deepEqual([error.status, error.code], [409, 'StateConflict']);
    assert.match(error.message, /changed data in use by the waiting plug-in or flow run/);
    return true;
  });
  assert.deepEqual([await names(), notes()], [['by the service', 'of the service'], 1]);
});

for (const [caller, flow] of [
  ['a custom connector', WORKS],
  ['a child flow', STARTS],
])
  test(
    `a service that ${caller} of a joined run calls changes its row without waiting for the caller`,
    LIMIT,
    async (t) => {
      const { sim, service, api, names } = await callbackHost(t, joined);
      const { store } = sim,
        runs = flowRunsOf(store),
        statuses = [];
      service.connector = async () => {
        statuses.push((await api('PATCH', `x_cases(${CASE})`, { x_name: 'by the service' })).status);
      };
      const { definition, serviceProfile, connectors, connectionReferences } = runs.flowOf(flow);
      const run = store.transact(() =>
        runTrackedFlow({
          runs,
          processId: flow,
          trigger: 'Automated',
          input: {},
          store,
          ...{ definition, serviceProfile, connectors, connectionReferences },
        }),
      );
      await assert.rejects(run, { status: 409, code: 'StateConflict' });
      assert.deepEqual(statuses, [204]);
      assert.deepEqual(await names(), ['by the service']);
    },
  );

test('a reset during a call ends the run, which writes nothing into the new state', LIMIT, async (t) => {
  const { sim, service, admin, run } = await callbackHost(t, only(CALLS), { portal: true });
  let reset;
  service.called = async () => void (reset = (await admin('/reset', { method: 'POST', body: {} })).status);
  await run(CALLS);
  assert.equal(reset, 200);
  await sim.store.queue;
  assert.deepEqual(
    sim.store.state.tables.x_case.map((row) => row.x_name),
    ['before'],
  );
  assert.equal(sim.store.state.tables.flowrun?.length ?? 0, 0);
});

test('a host that restarts during a call has the finished actions and an interrupted run', LIMIT, async (t) => {
  const { service, run, restarted } = await callbackHost(t, only(CALLS), { level: 'simulation' });
  let next;
  service.called = async () => void (next = await restarted());
  await run(CALLS); // the first host stands for the process that crashed: how its run ends does not count
  const interrupted = () => next.store.state.tables.flowrun.every((row) => row.status !== 'Running');
  for (const end = Date.now() + 20_000; !interrupted() && Date.now() < end;)
    await new Promise((resolve) => setTimeout(resolve, 20));
  const { x_case: cases, flowrun } = next.store.state.tables;
  assert.deepEqual(
    cases.map((row) => row.x_name),
    ['of the run'],
  );
  assert.deepEqual(
    flowrun.map((row) => [row.status, row.errorcode]),
    [['Failed', 'FlowRunInterrupted']],
  );
});

for (const [level, schemaPath] of [
  ['dry-run', false],
  ['simulation', false],
  ['deep', false],
  ['deep', true],
])
  test(
    `${level}${schemaPath ? ' with a schema path' : ''} saves what it promises while a service writes back`,
    LIMIT,
    async (t) => {
      const host = await callbackHost(t, only(CALLS), { level, schemaPath });
      let during;
      host.service.called = async () => {
        assert.equal(await host.write('of the service'), 204);
        during = await host.saved();
      };
      const answer = await host.run(CALLS);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      assert.deepEqual(await host.names(), ['late', 'of the run', 'of the service']);
      // A dry run leaves the project's file alone; the others save each commit, and none writes a schema for this.
      const file = (...names) => ({ names: level === 'dry-run' ? ['before'] : names, schema: {} });
      assert.deepEqual(during, file('of the run', 'of the service'));
      assert.deepEqual(await host.saved(), file('late', 'of the run', 'of the service'));
    },
  );

// A button flow and a flow that waits an hour before its Response.
const PRESSED = id('b7'),
  HELD = id('b8');
const removable = (origin) => ({
  [PRESSED]: {
    triggers: { manual: { type: 'Request', kind: 'Button', inputs: { schema: {} } } },
    actions: { Call: post(`${origin}/pressed`) },
  },
  [HELD]: {
    triggers: request,
    actions: {
      Hold: { type: 'Wait', runAfter: {}, inputs: { interval: { count: 1, unit: 'Hour' } } },
      Reply: reply('Hold'),
    },
  },
});

test('a started run that a reset removes is answered as removed, else with its status', LIMIT, async (t) => {
  const { service, admin } = await callbackHost(t, removable, { portal: true });
  const start = () => admin('/flow-runs', { method: 'POST', body: { processId: PRESSED } });
  const ended = await start();
  assert.deepEqual([ended.status, ended.body.status], [201, 'Succeeded']);
  service.pressed = async () => void (await admin('/reset', { method: 'POST', body: {} }));
  const removed = await start();
  assert.deepEqual([removed.status, removed.body.error.code], [404, 'FlowRunNotFound']);
  assert.equal((await admin(`/flow-runs/${removed.body.runId}`)).status, 404);
});

test('a request held for a waiting run is answered when a reset removes the run', LIMIT, async (t) => {
  const { sim, admin, run } = await callbackHost(t, removable, { portal: true });
  const held = run(HELD);
  while (sim.store.state.tables.flowrun?.[0]?.status !== 'Waiting')
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal((await admin('/reset', { method: 'POST', body: {} })).status, 200);
  const answer = await held;
  assert.deepEqual([answer.status, answer.body.error.code], [409, 'FlowRunCancelled']);
});
