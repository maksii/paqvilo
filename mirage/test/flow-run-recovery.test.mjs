// @test-kind contract: Paqvilo's own flow run store: what a restart does with open runs, repeated answers of a wait and the loop limits of a run that waited, on invented flows.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createScheduler, fixedClock, storeScheduler } from '../lib/runtime-clock.mjs';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { createHostFlowRuns } from '../lib/flow-runs.mjs';
import { createFlowTriggerRunner } from '../lib/flow-triggers.mjs';
import { createFlowRoutes } from '../lib/sim-flow-routes.mjs';
import { operationCatalogue } from '../lib/operation-catalogue.mjs';
import { runTrackedFlow } from '../lib/flow-runtime.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { serveFlowRoutes } from './support/flow-fixtures.mjs';

const FLOW = '77777777-7777-4777-8777-0000000000f1',
  CHILD = '77777777-7777-4777-8777-0000000000f2',
  WIDGET = '77777777-7777-4777-8777-0000000000a1',
  CSRF = 'invented-csrf',
  MINUTE = 60_000;
const manual = { manual: { type: 'Request', kind: 'Button', inputs: { schema: { type: 'object' } } } };
const after = (name, ...statuses) => ({ [name]: statuses.length ? statuses : ['Succeeded'] });
const pause = (count, runAfter = {}) => ({
  type: 'Wait',
  runAfter,
  inputs: { interval: { count, unit: 'Minute' } },
});
const reply = (runAfter, body = {}) => ({ type: 'Response', runAfter, inputs: { statusCode: 200, body } });
const note = (value, runAfter = {}) => ({
  type: 'OpenApiConnection',
  runAfter,
  inputs: {
    host: { apiId: '/providers/Microsoft.PowerApps/apis/x_notes', operationId: 'Note' },
    parameters: { value },
  },
});
const child = (rest = {}) => ({
  type: 'Workflow',
  runAfter: {},
  inputs: { host: { workflowReferenceName: CHILD }, body: {} },
  ...rest,
});
const approval = {
  type: 'OpenApiConnectionWebhook',
  runAfter: {},
  inputs: {
    host: {
      apiId: '/providers/Microsoft.PowerApps/apis/shared_approvals',
      operationId: 'StartAndWaitForAnApproval',
    },
    parameters: {
      approvalType: 'Basic',
      'WebhookApprovalCreationInput/title': 'Invented approval',
      'WebhookApprovalCreationInput/assignedTo': 'approver@example.test',
    },
  },
};

// One runtime over `state` (a new one, or the serialised state an earlier runtime left behind).
async function boot(t, flows, { state = emptyState(), at, onNote = () => {}, stateDirectory = null } = {}) {
  const clock = fixedClock(at),
    notes = [],
    noted = [];
  const store = await new DataStore({ state, clock }).init();
  const scheduler = createScheduler({ clock, manual: true });
  storeScheduler(store, scheduler);
  const pack = {
    id: 'x-notes',
    connectors: {
      x_notes: {
        operations: {
          Note: async ({ parameters }) => {
            noted.push(parameters.value);
            await onNote(parameters.value, store);
            return { statusCode: 200, body: {} };
          },
        },
      },
    },
  };
  const connectors = createConnectorRuntime({ store, scheduler, clock, packs: [pack] });
  const flowOf = (id) => (flows[id] ? { definition: flows[id], mode: 'exported', connectors } : null);
  const runs = createHostFlowRuns({
    store,
    clock,
    scheduler,
    diagnostic: (entry) => notes.push(entry),
    approvals: connectors.approvals,
    flowOf,
    stateDirectory,
  });
  const api = { store, providers: { connectors } };
  runs.attach(api);
  const close = () => {
    runs.close();
    scheduler.close();
  };
  ownedFixture(t).add(close);
  const start = (id = FLOW) =>
    runTrackedFlow({
      runs,
      flowOf,
      processId: id,
      trigger: 'Test',
      definition: flows[id],
      input: {},
      store,
      connectors,
      context: { background: true },
    });
  return { store, clock, scheduler, connectors, runs, api, notes, noted, start, close, saved: () => saved(store) };
}
const saved = (store) => JSON.parse(JSON.stringify(store.state));
const codes = (notes) => notes.map((entry) => entry.code).filter((code) => code.startsWith('FLOW_RUN_'));
const temporaryDirectory = async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'flow-run-recovery-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
};

test('a run that a stopped process left Running ends Failed and is not run again', async (t) => {
  const flows = { [FLOW]: { triggers: manual, actions: { Tell: note('once'), Done: reply(after('Tell')) } } };
  let crashed = null;
  const first = await boot(t, flows, {
    onNote: (value, store) => {
      crashed = saved(store);
    },
  });
  await first.start();
  const runId = crashed.tables.flowrun[0].flowrunid;
  // The state at the moment the action ran: the run is open and nothing of the action is journalled.
  assert.equal(crashed.tables.flowrun[0].status, 'Running');
  first.close();

  const second = await boot(t, flows, { state: crashed });
  assert.equal(second.runs.get(runId).status, 'Running', 'recovery is scheduled work');
  await second.scheduler.advance(0);
  const run = second.runs.get(runId);
  assert.deepEqual([run.status, run.errorCode], ['Failed', 'FlowRunInterrupted']);
  assert.ok(run.endtime);
  assert.deepEqual(second.noted, []);
  assert.deepEqual(codes(second.notes), ['FLOW_RUN_INTERRUPTED']);
});

test('arming the waits again leaves the runs of this process alone', async (t) => {
  const flows = { [FLOW]: { triggers: manual, actions: { Tell: note('x'), Done: reply(after('Tell')) } } };
  let armed = null;
  const { runs, scheduler, notes, start } = await boot(t, flows, {
    onNote: async () => {
      armed = runs.rearm();
      await scheduler.advance(0);
    },
  });
  await start();
  assert.equal(armed, 0);
  assert.equal(runs.list()[0].status, 'Succeeded');
  assert.deepEqual(codes(notes), []);
});

test('an interrupted child run fails the action of the parent that waits on it', async (t) => {
  const flows = {
    [FLOW]: {
      triggers: manual,
      actions: { Call: child(), Handle: note("@actions('Call')['status']", after('Call', 'Failed')) },
    },
    [CHILD]: {
      triggers: manual,
      actions: { Pause: pause(1), Tell: note('child', after('Pause')), Done: reply(after('Tell')) },
    },
  };
  let crashed = null;
  const first = await boot(t, flows, {
    onNote: (value, store) => {
      if (value === 'child') crashed = saved(store);
    },
  });
  const { runId } = await first.start();
  await first.scheduler.advance(MINUTE);
  first.close();

  const second = await boot(t, flows, { state: crashed, at: first.clock.now() });
  await second.scheduler.advance(0);
  assert.deepEqual(second.noted, ['Failed']);
  assert.equal(second.runs.get(runId).status, 'Succeeded');
  assert.deepEqual(
    second.runs.list().map((run) => run.status),
    ['Failed', 'Succeeded'],
  );
});

for (const secure of [false, true])
  test(`a parent resumes with the ${secure ? 'secure ' : ''}answer of a child that ended before the restart`, async (t) => {
    const flows = {
      [FLOW]: {
        triggers: manual,
        actions: {
          Call: child(secure ? { runtimeConfiguration: { secureData: { properties: ['outputs'] } } } : {}),
          Tell: note("@body('Call')?['x_answer']", after('Call')),
        },
      },
      [CHILD]: {
        triggers: manual,
        actions: { Pause: pause(1), Done: reply(after('Pause'), { x_answer: 'invented-answer' }) },
      },
    };
    const stateDirectory = await temporaryDirectory(t);
    const first = await boot(t, flows, { stateDirectory });
    const { runId } = await first.start();
    // The process stops after the child's end is written and before the parent's resume.
    let stopped = null;
    first.runs.setResumeRun(async (id, outcome, options) => {
      if (id !== runId) return first.runs.resumeRun(id, outcome, options);
      stopped = first.saved();
      return null;
    });
    await first.scheduler.advance(MINUTE);
    first.close();
    assert.equal(stopped.tables.flowrun.find((row) => row.flowrunid === runId).status, 'Waiting');
    assert.equal(JSON.stringify(stopped.simulator.flowRuns[runId]).includes('invented-answer'), !secure);

    const second = await boot(t, flows, { state: stopped, at: first.clock.now(), stateDirectory });
    await second.scheduler.advance(0);
    assert.deepEqual(second.noted, ['invented-answer']);
    assert.equal(second.runs.get(runId).status, 'Succeeded');
    assert.equal(second.store.state.simulator.flowRuns[runId].answer, undefined);
  });

test('a parent resumes with the status of a child whose row was edited to an end, without an answer', async (t) => {
  const flows = {
    [FLOW]: {
      triggers: manual,
      actions: { Call: child(), Tell: note("@outputs('Call')?['error']?['code']", after('Call', 'Failed')) },
    },
    [CHILD]: { triggers: manual, actions: { Pause: pause(1), Done: reply(after('Pause')) } },
  };
  const first = await boot(t, flows);
  const { runId } = await first.start();
  const [{ id: childId }] = first.runs.list({ processId: CHILD });
  await first.store.update('flowrun', childId, { status: 'Failed', errorcode: 'InventedEnd' }, { admin: true });
  first.close();
  assert.equal(first.store.state.simulator.flowRuns[runId].answer, undefined);

  const second = await boot(t, flows, { state: first.saved() });
  await second.scheduler.advance(0);
  assert.deepEqual([second.runs.get(runId).status, second.noted], ['Succeeded', ['InventedEnd']]);
});

test('a run resumes with the approval that was answered before the restart', async (t) => {
  const flows = {
    [FLOW]: {
      triggers: manual,
      actions: { Ask: approval, Tell: note("@body('Ask')?['outcome']", after('Ask', 'Succeeded', 'TimedOut')) },
    },
  };
  for (const [settle, expected, status] of [
    [(approvals, id) => approvals.respond(id, { outcome: 'Approve' }), ['Approve'], 'Succeeded'],
    [(approvals, id) => approvals.close(id, 'TimedOut'), [null], 'Succeeded'],
    [(approvals, id) => approvals.close(id, 'Cancelled'), [], 'Cancelled'],
  ]) {
    const first = await boot(t, flows);
    const { runId } = await first.start();
    await settle(first.connectors.approvals, first.runs.get(runId).wait.id);
    first.close();
    const second = await boot(t, flows, { state: first.saved() });
    await second.scheduler.advance(0);
    assert.deepEqual([second.runs.get(runId).status, second.noted], [status, expected]);
  }
});

test('a recorded answer wins over the timer of its wait', async (t) => {
  const flows = {
    [FLOW]: {
      triggers: manual,
      actions: { Ask: approval, Tell: note("@body('Ask')?['outcome']", after('Ask', 'Succeeded', 'TimedOut')) },
    },
    [CHILD]: {
      triggers: manual,
      actions: { Pause: pause(1), Tell: note("@outputs('Pause')?['x_answer']", after('Pause')) },
    },
  };
  const { runs, connectors, scheduler, noted, start } = await boot(t, flows);
  // Each answer is stored, and the timer of the wait fires before the resume the answer schedules.
  const paused = await start(CHILD);
  await runs.keepAnswer(paused.runId, runs.get(paused.runId).wait.id, {
    status: 'Succeeded',
    outputs: { x_answer: 'answered' },
  });
  await scheduler.advance(MINUTE);
  assert.deepEqual(noted, ['answered']);
  const asked = await start();
  await connectors.approvals.respond(runs.get(asked.runId).wait.id, { outcome: 'Approve' });
  await scheduler.advance(31 * 24 * 60 * MINUTE);
  assert.deepEqual(noted, ['answered', 'Approve']);
  assert.equal(runs.get(asked.runId).status, 'Succeeded');
});

test('a restart leaves an open approval waiting', async (t) => {
  const flows = { [FLOW]: { triggers: manual, actions: { Ask: approval } } };
  const first = await boot(t, flows);
  const { runId } = await first.start();
  first.close();
  const second = await boot(t, flows, { state: first.saved() });
  await second.scheduler.advance(0);
  assert.equal(second.runs.get(runId).status, 'Waiting');
  assert.deepEqual(
    second.scheduler.pending().map((task) => task.name),
    ['flow-run-wait'],
  );
});

const twoWaits = {
  [FLOW]: {
    triggers: manual,
    actions: {
      First: pause(10),
      One: note('one', after('First')),
      Second: pause(10, after('One')),
      Two: note('two', after('Second')),
    },
  },
};
async function served(t, options) {
  const unit = await boot(t, twoWaits, options);
  const origin = await serveFlowRoutes(t, createFlowRoutes({ api: unit.api, csrf: () => CSRF }));
  const answer = async (waitId, body = {}) => {
    const response = await fetch(`${origin}/_sim/api/flow-waits/${waitId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': CSRF },
      body: JSON.stringify(body),
    });
    return response.status;
  };
  return { ...unit, answer };
}

test('a repeated answer of a wait does not end the next wait of the run', async (t) => {
  const { runs, scheduler, noted, notes, start, answer } = await served(t);
  const { runId } = await start();
  const waitId = runs.get(runId).wait.id;
  assert.deepEqual([await answer(waitId), await answer(waitId)], [202, 202]);
  await scheduler.advance(0);
  assert.deepEqual(noted, ['one']);
  assert.equal(runs.get(runId).status, 'Waiting');
  assert.notEqual(runs.get(runId).wait.id, waitId);
  assert.deepEqual(codes(notes), ['FLOW_RUN_RESUME_IGNORED']);
  assert.equal(await answer(waitId), 404);
  await scheduler.advance(10 * MINUTE);
  assert.deepEqual(noted, ['one', 'two']);
  assert.equal(runs.get(runId).status, 'Succeeded');
});

test('an answer at the moment the timer of its wait fires resumes the run once', async (t) => {
  const { runs, scheduler, noted, start, answer } = await served(t);
  const { runId } = await start();
  const waitId = runs.get(runId).wait.id;
  await scheduler.advance(10 * MINUTE - 1);
  assert.equal(await answer(waitId), 202);
  await scheduler.advance(1);
  assert.deepEqual(noted, ['one']);
  assert.equal(runs.get(runId).status, 'Waiting');
  await scheduler.advance(10 * MINUTE);
  assert.deepEqual(noted, ['one', 'two']);
});

test('an answer accepted before a restart resumes the run after it', async (t) => {
  const first = await served(t);
  const { runId } = await first.start();
  assert.equal(await first.answer(first.runs.get(runId).wait.id), 202);
  first.close();
  const second = await boot(t, twoWaits, { state: first.saved() });
  await second.scheduler.advance(0);
  assert.deepEqual(second.noted, ['one']);
  assert.equal(second.runs.get(runId).status, 'Waiting');
});

test('a repeated answer keeps the request that waits for the Response; a failed resume ends it', async (t) => {
  const flows = {
    [FLOW]: { triggers: manual, actions: { First: pause(1), Done: reply(after('First'), { ok: true }) } },
  };
  const { runs, scheduler, start } = await boot(t, flows);
  const { runId } = await start(),
    waitId = runs.get(runId).wait.id;
  const held = runs.awaitResponse(runId, 60 * MINUTE);
  assert.equal(await runs.resumeRun(runId, { status: 'Succeeded' }, { waitId: 'another-wait' }), null);
  await scheduler.advance(MINUTE);
  assert.deepEqual((await held).body, { ok: true });
  assert.equal(await runs.resumeRun(runId, { status: 'Succeeded' }, { waitId }), null);

  const changed = await start(),
    refused = runs.awaitResponse(changed.runId, 60 * MINUTE);
  flows[FLOW] = { triggers: manual, actions: { First: pause(2) } };
  await scheduler.advance(MINUTE);
  assert.deepEqual(await refused, { status: 'Failed' });
  assert.equal(runs.get(changed.runId).errorCode, 'NotResumable');
});

test('a child flow that waits and calls itself stops at the nesting limit', async (t) => {
  const flows = {
    [CHILD]: { triggers: manual, actions: { Pause: pause(1), Again: child({ runAfter: after('Pause') }) } },
  };
  const { runs, scheduler, start } = await boot(t, flows);
  await start(CHILD);
  for (let minute = 0; minute < 25; minute++) await scheduler.advance(MINUTE);
  const all = runs.list();
  assert.ok(
    all.every((run) => run.status === 'Failed'),
    `${all.length} runs, ${all.filter((run) => run.status === 'Waiting').length} still waiting`,
  );
  assert.equal(all.length, 17);
});

// A row trigger flow that waits and then updates its own row.
const REMINDER = {
  triggers: {
    row: {
      type: 'OpenApiConnectionWebhook',
      inputs: {
        host: { apiId: '/apis/shared_commondataserviceforapps', operationId: 'SubscribeWebhookTrigger' },
        parameters: {
          'subscriptionRequest/message': 3,
          'subscriptionRequest/entityname': 'widget',
          'subscriptionRequest/scope': 4,
        },
      },
    },
  },
  actions: {
    Pause: pause(1),
    Touch: {
      type: 'OpenApiConnection',
      runAfter: after('Pause'),
      inputs: {
        host: { apiId: '/apis/shared_commondataserviceforapps', operationId: 'UpdateRecord' },
        parameters: { entityName: 'widgets', recordId: "@triggerBody()?['widgetid']", 'item/title': 'Reminded' },
      },
    },
  },
};
async function reminders(t, { state, at, limits } = {}) {
  const clock = fixedClock(at),
    notes = [],
    profile = {
      userId: '20000000-0000-4000-8000-000000000001',
      evidence: 'Invented explicit flow owner',
      grants: [{ entity: 'widget', operations: ['read', 'update'] }],
    };
  state ??= {
    ...emptyState(),
    mappings: { widget: { entitySet: 'widgets', idColumn: 'widgetid', fields: { title: { type: 'string' } } } },
    tables: { widget: [{ widgetid: WIDGET, title: 'Invented' }] },
  };
  const store = await new DataStore({ state, clock }).init();
  const scheduler = createScheduler({ clock, manual: true });
  storeScheduler(store, scheduler);
  const workflows = new Map([
      [FLOW, { file: '/invented/flow.json', active: true, definition: { properties: { definition: REMINDER } } }],
    ]),
    identities = new Map([[FLOW, profile]]),
    connectors = createConnectorRuntime({ store, scheduler, clock });
  const runs = createHostFlowRuns({
    store,
    clock,
    scheduler,
    flowOf: (id) =>
      id === FLOW ? { definition: REMINDER, mode: 'exported', connectors, serviceProfile: profile } : null,
  });
  runs.attach({ store });
  const runner = createFlowTriggerRunner({
    store,
    connectors,
    workflows: () => workflows,
    identities: () => identities,
    items: () => operationCatalogue({ portal: {}, workflows, handlers: { flowIdentities: identities }, connectors }),
    diagnostic: (entry) => notes.push(entry),
    limits,
  });
  const close = async () => {
    await runner.close();
    runs.close();
    scheduler.close();
  };
  ownedFixture(t).add(close);
  // Committed jobs start on the scheduler.
  const settled = async () => {
    await scheduler.advance(0);
    await runner.drain();
  };
  const elapse = async (count) => {
    for (let minute = 0; minute < count; minute++) {
      await scheduler.advance(MINUTE);
      await settled();
    }
  };
  const touch = async () => {
    await store.update('widget', WIDGET, { title: 'Changed' }, { admin: true });
    await settled();
  };
  return { store, clock, runs, notes, elapse, touch, close };
}

test('a row trigger flow that waits and updates its own row stops at the trigger depth', async (t) => {
  const { runs, notes, elapse, touch } = await reminders(t);
  await touch();
  await elapse(40);
  assert.ok(notes.some((entry) => entry.code === 'FLOW_TRIGGER_LIMIT'));
  assert.deepEqual([...new Set(runs.list().map((run) => run.status))], ['Succeeded']);
  // A hosted flow started itself 13 times in a row (recorded 2026-12-24, two runs), so the local limit is 32 and no longer 8.
  assert.equal(runs.list().length, 32);
  // The next change of the row is a new chain.
  await touch();
  assert.equal(runs.list().length, 33);
});

test('the runs of a trigger chain count across a restart', async (t) => {
  const limits = { maxChainRuns: 3 };
  const first = await reminders(t, { limits });
  await first.touch();
  await first.elapse(1);
  assert.equal(first.runs.list().length, 2);
  await first.close();
  const second = await reminders(t, { state: saved(first.store), at: first.clock.now(), limits });
  await second.elapse(5);
  assert.equal(second.runs.list().length, 3);
  assert.ok(second.notes.some((entry) => entry.code === 'FLOW_TRIGGER_LIMIT'));
});
