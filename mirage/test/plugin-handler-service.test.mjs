// @test-kind contract: Paqvilo's trusted JavaScript plug-in handler organization service (service, organizationService) on the organization backend
// A pluginSteps handler writes through its organization service: on an asynchronous step after the triggering write has
// committed, as a durable System Job that a manual scheduler runs, as the step's user, with every other job semantics.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { createOrganizationRuntime } from '../lib/dataverse-organization.mjs';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { sourceOrganizationExtensions } from '../lib/source-organization-extensions.mjs';
import { pluginCatalogue } from '../lib/exported-plugins.mjs';
import { createScheduler, fixedClock } from '../lib/runtime-clock.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const ASYNC_STEP = '6a5e0000-0000-4000-8000-000000000001',
  SYNC_STEP = '6a5e0000-0000-4000-8000-000000000002',
  ADMIN_OID = '6a5e0000-0000-4000-8000-0000000000a1',
  NONE_OID = '6a5e0000-0000-4000-8000-0000000000a2';
const step = (id, over = {}) => ({
  id,
  name: `Invented step ${id.slice(-1)}`,
  entity: 'x_order',
  message: 'Create',
  enabled: true,
  stage: 40,
  rank: 1,
  mode: 1,
  typeName: 'Invented.Orders.Split',
  assemblyId: 'invented',
  supportedDeployment: 0,
  filteringAttributes: [],
  images: [],
  ...over,
});

function initialState() {
  const state = emptyState();
  state.mappings.x_order = {
    logicalName: 'x_order',
    entitySet: 'x_orders',
    idColumn: 'x_orderid',
    nameColumn: 'x_name',
    fields: { x_name: { type: 'string' }, x_items: { type: 'string' }, x_ready: { type: 'boolean' } },
  };
  state.mappings.x_task = {
    logicalName: 'x_task',
    entitySet: 'x_tasks',
    idColumn: 'x_taskid',
    nameColumn: 'x_name',
    fields: { x_name: { type: 'string' }, x_order: { type: 'lookup', target: 'x_order' } },
  };
  state.tables.x_order = [];
  state.tables.x_task = [];
  return state;
}

// The order's handler: one task per item, then the order is marked ready (the invented "copy settles later" sequence).
const split = ({ record, service }) => {
  for (const name of String(record.x_items ?? '')
    .split(',')
    .filter(Boolean))
    service.create('x_task', { x_name: name, x_order: { id: record.x_orderid, logical_name: 'x_order' } });
  service.update('x_order', record.x_orderid, { x_ready: true });
};

// One organization over a state file, composed as the hosts compose it (organization runtime, then backend).
async function runtime(
  t,
  { file, steps, handler = split, scheduler = null, clock, fresh = false, overrides = {}, asyncStartDelayMs },
) {
  const store = await new DataStore({ file, clock, state: fresh ? initialState() : undefined }).init();
  const core = await createOrganizationRuntime({
    store,
    scheduler,
    settings: dataverseSettings({
      enabled: false,
      users: [
        { objectId: ADMIN_OID, domainname: 'admin@example.test', fullname: 'Admin', roles: ['System Administrator'] },
        { objectId: NONE_OID, domainname: 'none@example.test', fullname: 'None', roles: [] },
      ],
    }),
    extensions: await sourceOrganizationExtensions(),
  });
  const principals = store.recordPipeline.organizationApi.principals;
  const userOf = (oid) => principals.byObjectId(oid);
  // steps may be a function of userOf, for a registration that names a seeded user.
  const registered = typeof steps === 'function' ? steps(userOf) : steps;
  const handlers = new Map(registered.map((item) => [item.id, (context) => handler(context)]));
  const notes = [];
  const backend = await createOrganizationBackend({
    store,
    scheduler,
    handlers,
    diagnostic: (note) => notes.push(note),
    ...(asyncStartDelayMs === undefined ? {} : { asyncStartDelayMs: () => asyncStartDelayMs }),
    items: () =>
      pluginCatalogue({ plugins: { steps: registered }, handlers, overrides, uploadedAssemblies: 'placeholder' }),
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await backend.close();
    await core.close();
  };
  ownedFixture(t).add(close);
  const as = (oid) => {
    const user = userOf(oid);
    return { admin: true, id: user.systemuserid, systemUserId: user.systemuserid };
  };
  return { store, backend, notes, close, userOf, as, handlers };
}

async function stateFile(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'handler-service-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  return path.join(root, 'state.json');
}

const manual = () => createScheduler({ clock: fixedClock(), manual: true });
const pluginJobs = (store) => store.tableRows('asyncoperation').filter((row) => row.operationtype === 1);
const order = (store) => store.tableRows('x_order')[0];

// @test-kind compatibility: Microsoft Learn "Asynchronous service" and "Register a plug-in" (an asynchronous step runs from a System Job after the main operation completes)
test('an asynchronous handler writes after the triggering Create has committed, when the scheduler runs its job', async (t) => {
  const scheduler = manual();
  const { store, backend, as, userOf } = await runtime(t, {
    file: await stateFile(t),
    steps: [step(ASYNC_STEP)],
    scheduler,
    fresh: true,
  });
  await store.create('x_order', { x_name: 'Invented order', x_items: 'a,b', x_ready: false }, as(ADMIN_OID));
  await backend.settle();
  // The Create has answered: the order is uncopied and the job is Ready.
  assert.equal(order(store).x_ready, false);
  assert.equal(store.tableRows('x_task').length, 0);
  assert.deepEqual(
    pluginJobs(store).map((row) => [row.statecode, row.statuscode]),
    [[0, 0]],
  );
  await scheduler.runDue();
  await backend.settle();
  assert.deepEqual(
    store
      .tableRows('x_task')
      .map((row) => row.x_name)
      .sort(),
    ['a', 'b'],
  );
  assert.ok(store.tableRows('x_task').every((row) => row.x_order?.id === order(store).x_orderid));
  assert.equal(order(store).x_ready, true);
  const [job] = pluginJobs(store);
  assert.deepEqual([job.statecode, job.statuscode], [3, 30]);
  // The writes ran as the step's user (the triggering user here): the record pipeline stamped it.
  const admin = userOf(ADMIN_OID).systemuserid;
  assert.ok(store.tableRows('x_task').every((row) => row.createdby?.id === admin));
});

// @test-kind compatibility: Microsoft Learn "Handle exceptions in plug-ins" and "Scalable Customization Design: Database transactions" (an asynchronous plug-in's failure is written to its System Job; it is outside the triggering transaction and each of its requests stands alone)
test('a failing asynchronous handler fails its job; the triggering row and the requests it completed stay', async (t) => {
  const scheduler = manual();
  const { store, backend, as, notes } = await runtime(t, {
    file: await stateFile(t),
    steps: [step(ASYNC_STEP)],
    scheduler,
    fresh: true,
    handler: ({ record, service }) => {
      service.create('x_task', { x_name: 'first', x_order: { id: record.x_orderid, logical_name: 'x_order' } });
      throw new Error('Invented copy service failure');
    },
  });
  await store.create('x_order', { x_name: 'Invented order', x_ready: false }, as(ADMIN_OID));
  await backend.settle();
  await scheduler.runDue();
  await backend.settle();
  assert.equal(store.tableRows('x_order').length, 1);
  assert.deepEqual(
    store.tableRows('x_task').map((row) => row.x_name),
    ['first'],
  );
  const [job] = pluginJobs(store);
  assert.deepEqual([job.statecode, job.statuscode], [3, 31]);
  assert.match(job.friendlymessage, /Invented copy service failure/);
  assert.ok(notes.some((note) => note.code === 'PLUGIN_ASYNC_FAILED'));
});

// @test-kind compatibility: Microsoft Learn "Write a plug-in" IOrganizationServiceFactory.CreateOrganizationService (a step's impersonating user runs the service and its security roles authorize each request; null is SYSTEM)
test("the service runs as the step's impersonating user and that user's roles authorize it; organizationService(null) is SYSTEM", async (t) => {
  const scheduler = manual();
  const seen = [];
  const { store, backend, as } = await runtime(t, {
    file: await stateFile(t),
    steps: (user) => [step(ASYNC_STEP, { impersonatingUserId: user(NONE_OID).systemuserid })],
    scheduler,
    fresh: true,
    handler: ({ record, service, organizationService }) => {
      try {
        service.create('x_task', { x_name: 'denied' });
      } catch (error) {
        seen.push(error.details?.innerCode ?? error.code);
      }
      // A failed request of an asynchronous step stands alone; SYSTEM is not checked.
      organizationService(null).create('x_task', {
        x_name: 'as system',
        x_order: { id: record.x_orderid, logical_name: 'x_order' },
      });
    },
  });
  await store.create('x_order', { x_name: 'Invented order' }, as(ADMIN_OID));
  await backend.settle();
  await scheduler.runDue();
  await backend.settle();
  // The roleless impersonated user lacks the create privilege (0x80040220).
  assert.deepEqual(seen, ['0x80040220']);
  const tasks = store.tableRows('x_task');
  assert.deepEqual(
    tasks.map((row) => row.x_name),
    ['as system'],
  );
  const system = store.tableRows('systemuser').find((row) => row.fullname === 'SYSTEM');
  assert.equal(tasks[0].createdby?.id, system.systemuserid);
  assert.deepEqual(
    pluginJobs(store).map((row) => [row.statecode, row.statuscode]),
    [[3, 30]],
  );
});

// @test-kind compatibility: Microsoft Learn "Asynchronous service" (system jobs are stored in the AsyncOperation table and run as resources become available)
test('a Ready job of a handler survives a restart from the state file and writes exactly once', async (t) => {
  const file = await stateFile(t);
  const calls = [];
  const counted = (context) => {
    calls.push(context.record.x_name);
    split(context);
  };
  const first = await runtime(t, {
    file,
    steps: [step(ASYNC_STEP)],
    scheduler: manual(),
    fresh: true,
    handler: counted,
  });
  await first.store.create('x_order', { x_name: 'Saved before restart', x_items: 'a' }, first.as(ADMIN_OID));
  await first.backend.settle();
  await first.close();
  assert.deepEqual(calls, []);

  const second = await runtime(t, { file, steps: [step(ASYNC_STEP)], handler: counted });
  await second.backend.settle();
  assert.deepEqual(calls, ['Saved before restart']);
  assert.equal(second.store.tableRows('x_task').length, 1);
  assert.equal(order(second.store).x_ready, true);
  await second.close();

  const third = await runtime(t, { file, steps: [step(ASYNC_STEP)], handler: counted });
  await third.backend.settle();
  assert.equal(calls.length, 1, 'a completed job does not run again');
  assert.equal(third.store.tableRows('x_task').length, 1);
});

test('the organization start delay holds the job until the scheduler clock reaches it', async (t) => {
  const clock = fixedClock();
  const scheduler = createScheduler({ clock, manual: true });
  const { store, backend, as } = await runtime(t, {
    file: await stateFile(t),
    steps: [step(ASYNC_STEP)],
    scheduler,
    clock,
    fresh: true,
    asyncStartDelayMs: 60000,
  });
  await store.create('x_order', { x_name: 'Invented order', x_items: 'a' }, as(ADMIN_OID));
  await backend.settle();
  await scheduler.runDue();
  await backend.settle();
  assert.equal(store.tableRows('x_task').length, 0);
  await scheduler.advance(59999);
  await backend.settle();
  assert.equal(store.tableRows('x_task').length, 0);
  await scheduler.advance(1);
  await backend.settle();
  assert.equal(store.tableRows('x_task').length, 1);
  assert.equal(order(store).x_ready, true);
});

test('each step runs one implementation: a handler runs once, also over placeholder uploaded assemblies, and a placeholder choice runs nothing', async (t) => {
  let calls = 0;
  const counted = (context) => {
    calls++;
    split(context);
  };
  // An uploaded assembly kept a placeholder by the project setting: the pack handler still owns the step.
  const uploaded = [step(ASYNC_STEP, { uploadedAssemblyId: '6a5e0000-0000-4000-8000-0000000000b1' })];
  const first = await runtime(t, { file: await stateFile(t), steps: uploaded, fresh: true, handler: counted });
  await first.store.create('x_order', { x_name: 'Handled', x_items: 'a' }, first.as(ADMIN_OID));
  await first.backend.settle();
  assert.equal(calls, 1);
  assert.equal(first.store.tableRows('x_task').length, 1);
  assert.equal(pluginJobs(first.store).length, 1);

  // A /_sim/ placeholder choice replaces the handler: the job ends Canceled and nothing is written.
  const second = await runtime(t, {
    file: await stateFile(t),
    steps: uploaded,
    fresh: true,
    handler: counted,
    overrides: { [`plugin-step:${ASYNC_STEP}`]: { mode: 'placeholder' } },
  });
  await second.store.create('x_order', { x_name: 'Placeholder', x_items: 'a' }, second.as(ADMIN_OID));
  await second.backend.settle();
  assert.equal(calls, 1);
  assert.equal(second.store.tableRows('x_task').length, 0);
  assert.deepEqual(
    pluginJobs(second.store).map((row) => [row.statecode, row.statuscode]),
    [[3, 32]],
  );
});

test("a handler's writes run the record pipeline: another asynchronous step on the written table runs at the next depth", async (t) => {
  const seen = [];
  const taskStep = step(SYNC_STEP, { entity: 'x_task', typeName: 'Invented.Tasks.Audit' });
  const { store, backend, as } = await runtime(t, {
    file: await stateFile(t),
    steps: [step(ASYNC_STEP), taskStep],
    fresh: true,
    handler: (context) => {
      if (context.entity === 'x_task') seen.push(context.record.x_name);
      else split(context);
    },
  });
  await store.create('x_order', { x_name: 'Invented order', x_items: 'a,b' }, as(ADMIN_OID));
  await backend.settle();
  assert.deepEqual(seen.sort(), ['a', 'b']);
  const depths = pluginJobs(store)
    .map((row) => [row.regardingobjecttypecode, row.depth, row.statuscode])
    .sort();
  assert.deepEqual(depths, [
    ['x_order', 1, 30],
    ['x_task', 2, 30],
    ['x_task', 2, 30],
  ]);
});

test('a synchronous handler writes inside the triggering transaction and its fault rolls both back', async (t) => {
  const { store, backend, as } = await runtime(t, {
    file: await stateFile(t),
    steps: [step(SYNC_STEP, { mode: 0 })],
    fresh: true,
    handler: ({ record, service }) => {
      service.create('x_task', {
        x_name: 'in transaction',
        x_order: { id: record.x_orderid, logical_name: 'x_order' },
      });
      if (record.x_name === 'Rejected') throw new Error('Invented rejection');
    },
  });
  await store.create('x_order', { x_name: 'Accepted' }, as(ADMIN_OID));
  // The task exists in the Create's own answer, before any job runs.
  assert.equal(store.tableRows('x_task').length, 1);
  await assert.rejects(store.create('x_order', { x_name: 'Rejected' }, as(ADMIN_OID)), /Invented rejection/);
  await backend.settle();
  assert.deepEqual(
    store.tableRows('x_order').map((row) => row.x_name),
    ['Accepted'],
  );
  assert.equal(store.tableRows('x_task').length, 1);
});

test('the service refuses calls after its handler has returned', async (t) => {
  let kept = null;
  const { store, backend, as } = await runtime(t, {
    file: await stateFile(t),
    steps: [step(SYNC_STEP, { mode: 0 })],
    fresh: true,
    handler: ({ service }) => {
      kept = service;
    },
  });
  await store.create('x_order', { x_name: 'Invented order' }, as(ADMIN_OID));
  await backend.settle();
  assert.throws(() => kept.create('x_task', { x_name: 'late' }), { code: 'LocalPluginExecutionExpired' });
  assert.equal(store.tableRows('x_task').length, 0);
});

test('the service reads its own writes with retrieve and fetch, and removes rows', async (t) => {
  const seen = {};
  const { store, backend, as } = await runtime(t, {
    file: await stateFile(t),
    steps: [step(ASYNC_STEP)],
    fresh: true,
    handler: ({ record, service }) => {
      const keep = service.create('x_task', { x_name: 'keep' });
      const drop = service.create('x_task', { x_name: 'drop' });
      seen.retrieved = service.retrieve('x_task', keep).x_name;
      service.remove('x_task', drop);
      seen.fetched = service
        .fetch('<fetch><entity name="x_task"><attribute name="x_name" /></entity></fetch>')
        .map((row) => row.x_name);
      seen.order = service.retrieve('x_order', record.x_orderid).x_name;
    },
  });
  await store.create('x_order', { x_name: 'Invented order' }, as(ADMIN_OID));
  await backend.settle();
  assert.deepEqual(seen, { retrieved: 'keep', fetched: ['keep'], order: 'Invented order' });
  assert.deepEqual(
    store.tableRows('x_task').map((row) => row.x_name),
    ['keep'],
  );
});

test("a portal call's asynchronous job runs as the caller its operation recorded (the host application user), not the visitor", async (t) => {
  const contactId = '6a5e0000-0000-4000-8000-0000000000c1';
  const { store, backend, userOf } = await runtime(t, {
    file: await stateFile(t),
    steps: [step(ASYNC_STEP)],
    fresh: true,
  });
  const host = userOf(ADMIN_OID).systemuserid;
  await store.create(
    'x_order',
    { x_name: 'Portal order', x_items: 'a' },
    { admin: true, id: contactId, contactId },
    { inheritedPortalCall: { contactId, callerUserId: host } },
  );
  await backend.settle();
  assert.deepEqual(
    pluginJobs(store).map((row) => [row.statecode, row.statuscode, row.friendlymessage ?? null]),
    [[3, 30, null]],
  );
  assert.equal(store.tableRows('x_task')[0]?.createdby?.id, host);
});

test('a run-as user that is not a system user of the organization fails the request with an actionable message', async (t) => {
  const contactId = '6a5e0000-0000-4000-8000-0000000000c2';
  const { store, backend } = await runtime(t, { file: await stateFile(t), steps: [step(ASYNC_STEP)], fresh: true });
  await store.create('x_order', { x_name: 'Visitor order', x_items: 'a' }, { admin: true, id: contactId, contactId });
  await backend.settle();
  const [job] = pluginJobs(store);
  assert.deepEqual([job.statecode, job.statuscode], [3, 31]);
  assert.match(job.friendlymessage, /is not a system user of this organization.*organizationService\(null\)/);
  assert.equal(store.tableRows('x_task').length, 0);
});

// The invented "external service" sequence: the step starts the work now and a deferred follow-up finishes it later.
const startThenFinish = ({ record, service, defer, deferred }) => {
  if (!deferred) {
    service.create('x_task', { x_name: 'started', x_order: { id: record.x_orderid, logical_name: 'x_order' } });
    defer(60000, { finish: record.x_orderid });
    return;
  }
  if (record.x_name === 'Failing follow-up') throw new Error('Invented follow-up failure');
  service.update('x_order', deferred.data.finish, { x_ready: true });
};

test('a handler defers a follow-up job that runs the same handler later, on the store clock', async (t) => {
  const clock = fixedClock();
  const scheduler = createScheduler({ clock, manual: true });
  const { store, backend, as } = await runtime(t, {
    file: await stateFile(t),
    steps: [step(ASYNC_STEP)],
    scheduler,
    clock,
    fresh: true,
    asyncStartDelayMs: 0,
    handler: startThenFinish,
  });
  await store.create('x_order', { x_name: 'Invented order', x_ready: false }, as(ADMIN_OID));
  await backend.settle();
  await scheduler.runDue();
  await backend.settle();
  assert.equal(store.tableRows('x_task').length, 1);
  assert.equal(order(store).x_ready, false);
  assert.deepEqual(
    pluginJobs(store).map((row) => [row.statecode, row.statuscode]),
    [
      [3, 30],
      [0, 0],
    ],
  );
  await scheduler.advance(59999);
  await backend.settle();
  assert.equal(order(store).x_ready, false);
  await scheduler.advance(1);
  await backend.settle();
  assert.equal(order(store).x_ready, true);
  assert.equal(store.tableRows('x_task').length, 1, 'the follow-up does not repeat the first run');
  assert.deepEqual(
    pluginJobs(store).map((row) => [row.statecode, row.statuscode]),
    [
      [3, 30],
      [3, 30],
    ],
  );
});

test('a deferred follow-up survives a restart and runs once', async (t) => {
  const file = await stateFile(t);
  const clock = fixedClock();
  const firstScheduler = createScheduler({ clock, manual: true });
  const first = await runtime(t, {
    file,
    steps: [step(ASYNC_STEP)],
    scheduler: firstScheduler,
    clock,
    fresh: true,
    asyncStartDelayMs: 0,
    handler: startThenFinish,
  });
  await first.store.create('x_order', { x_name: 'Invented order', x_ready: false }, first.as(ADMIN_OID));
  await first.backend.settle();
  await firstScheduler.runDue();
  await first.backend.settle();
  // The first run is done; its follow-up is Ready when the runtime stops.
  assert.deepEqual(
    pluginJobs(first.store).map((row) => [row.statecode, row.statuscode]),
    [
      [3, 30],
      [0, 0],
    ],
  );
  await first.close();

  const secondClock = fixedClock();
  const secondScheduler = createScheduler({ clock: secondClock, manual: true });
  const second = await runtime(t, {
    file,
    steps: [step(ASYNC_STEP)],
    scheduler: secondScheduler,
    clock: secondClock,
    handler: startThenFinish,
  });
  await second.backend.settle();
  assert.equal(order(second.store).x_ready, false);
  await secondScheduler.advance(60000);
  await second.backend.settle();
  assert.equal(order(second.store).x_ready, true);
  assert.equal(second.store.tableRows('x_task').length, 1);
  await second.close();
  const thirdClock = fixedClock();
  const thirdScheduler = createScheduler({ clock: thirdClock, manual: true });
  const third = await runtime(t, {
    file,
    steps: [step(ASYNC_STEP)],
    scheduler: thirdScheduler,
    clock: thirdClock,
    handler: startThenFinish,
  });
  await thirdScheduler.advance(120000);
  await third.backend.settle();
  assert.equal(third.store.tableRows('x_task').length, 1);
  assert.deepEqual(
    pluginJobs(third.store).map((row) => [row.statecode, row.statuscode]),
    [
      [3, 30],
      [3, 30],
    ],
  );
});

test('a failed run stages no follow-up, a failed follow-up fails only its own job, and defer() checks its delay', async (t) => {
  const clock = fixedClock();
  const scheduler = createScheduler({ clock, manual: true });
  const { store, backend, as } = await runtime(t, {
    file: await stateFile(t),
    steps: [step(ASYNC_STEP)],
    scheduler,
    clock,
    fresh: true,
    asyncStartDelayMs: 0,
    handler: (context) => {
      if (context.record.x_name === 'Failing run') {
        context.defer(0, null);
        throw new Error('Invented run failure');
      }
      if (context.record.x_name === 'Bad delay') return context.defer(600001);
      return startThenFinish(context);
    },
  });
  const settled = async () => {
    await backend.settle();
    await scheduler.runDue();
    await backend.settle();
  };
  await store.create('x_order', { x_name: 'Failing run' }, as(ADMIN_OID));
  await settled();
  assert.deepEqual(
    pluginJobs(store).map((row) => [row.statecode, row.statuscode]),
    [[3, 31]],
  );
  await store.create('x_order', { x_name: 'Bad delay' }, as(ADMIN_OID));
  await settled();
  assert.match(pluginJobs(store)[1].friendlymessage, /defer\(delayMs\) takes whole milliseconds from 0 to 600000/);
  await store.create('x_order', { x_name: 'Failing follow-up', x_ready: false }, as(ADMIN_OID));
  await settled();
  assert.deepEqual(
    pluginJobs(store)
      .slice(2)
      .map((row) => [row.statecode, row.statuscode]),
    [
      [3, 30],
      [0, 0],
    ],
  );
  await scheduler.advance(60000);
  await backend.settle();
  const [, , started, followUp] = pluginJobs(store);
  assert.deepEqual([started.statecode, started.statuscode], [3, 30]);
  assert.deepEqual([followUp.statecode, followUp.statuscode], [3, 31]);
  assert.match(followUp.friendlymessage, /Invented follow-up failure/);
  // The first run's task stays; the order is not finished.
  assert.equal(store.tableRows('x_task').length, 1);
  assert.equal(store.tableRows('x_order').find((row) => row.x_name === 'Failing follow-up').x_ready, false);
});

test('closing on the wall clock leaves a deferred follow-up for the next start instead of waiting for it', async (t) => {
  const { store, backend, as, close } = await runtime(t, {
    file: await stateFile(t),
    steps: [step(ASYNC_STEP)],
    fresh: true,
    asyncStartDelayMs: 0,
    handler: startThenFinish,
  });
  await store.create('x_order', { x_name: 'Invented order', x_ready: false }, as(ADMIN_OID));
  await backend.settle();
  assert.equal(store.tableRows('x_task').length, 1);
  await close();
  // The 60 s follow-up had not come: the close neither ran it nor waited for it.
  assert.equal(order(store).x_ready, false);
  assert.deepEqual(
    pluginJobs(store).map((row) => [row.statecode, row.statuscode]),
    [
      [3, 30],
      [0, 0],
    ],
  );
});
