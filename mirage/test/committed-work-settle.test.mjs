// @test-kind contract: Paqvilo's manual scheduler and settle contract: a job that advance() started is terminal once advance() and settle resolve, while a timer it armed for later work (a flow run's Wait) stays pending until it is due
// Invented flow, job kinds and schema; manual scheduler on a fixed clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createScheduler, fixedClock, sequentialIds, storeScheduler } from '../lib/runtime-clock.mjs';
import { committedJobs, liveJob, settleCommittedWork } from '../lib/committed-work.mjs';
import { createHostFlowRuns } from '../lib/flow-runs.mjs';
import { runTrackedFlow } from '../lib/flow-runtime.mjs';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';

const FLOW = '77777777-7777-4777-8777-0000000000f1';
const WAIT_MS = 300000;
const flows = {
  [FLOW]: {
    triggers: { manual: { type: 'Request', kind: 'Button', inputs: { schema: { type: 'object' } } } },
    actions: {
      pause: { type: 'Wait', inputs: { interval: { count: 5, unit: 'Minute' } } },
      done: { type: 'Response', runAfter: { pause: ['Succeeded'] }, inputs: { statusCode: 200, body: { ok: true } } },
    },
  },
};
// Turns of the event loop without scheduler or I/O activity: a long commit or a synchronous host call between awaits.
const quietTurns = async (count) => {
  for (let turn = 0; turn < count; turn++) await new Promise((resolve) => setImmediate(resolve));
};

test('settle waits for a started job after an earlier job of the same tick armed a later flow wait', async (t) => {
  const clock = fixedClock();
  const store = await new DataStore({ state: emptyState(), clock, ids: sequentialIds() }).init();
  // The store's one scheduler runs the committed jobs and the flow run's wake-up timer.
  const scheduler = storeScheduler(store, createScheduler({ clock, manual: true }));
  ownedFixture(t).add(() => scheduler.close());
  const connectors = createConnectorRuntime({ store, scheduler, clock });
  const runs = createHostFlowRuns({
    store,
    clock,
    scheduler,
    diagnostic: () => {},
    approvals: connectors.approvals,
    flowOf: (id) => (flows[id] ? { definition: flows[id], mode: 'exported', connectors } : null),
  });
  runs.attach({});
  ownedFixture(t).add(() => runs.close());
  const jobs = committedJobs(store);
  const finish = (id) =>
    store.transact(
      () => {
        const { rows, index } = liveJob(store, id);
        Object.assign(rows[index], { statecode: 3, statuscode: 30 });
      },
      { tracked: true },
    );
  let waiting = null;
  // The first job starts a flow run that suspends on its Wait: the run's wake-up timer is armed during this job's run.
  jobs.register('invented-flow', async ({ id }) => {
    waiting = await runTrackedFlow({
      runs,
      processId: FLOW,
      trigger: 'Test',
      definition: flows[FLOW],
      input: {},
      store,
      connectors,
    });
    await finish(id);
  });
  // The second job spans several quiet turns before it completes.
  jobs.register('invented-work', async ({ id }) => {
    await quietTurns(8);
    await finish(id);
  });
  let start;
  await store.transact(() => {
    start = jobs.stage([
      { kind: 'invented-flow', event: {} },
      { kind: 'invented-work', event: {} },
    ]);
  });
  start();
  const runner = {
    drain: () => jobs.drain(),
    status: () => ({ pending: jobs.pending() }),
    beginClose() {},
    close() {},
  };
  const statuses = () => store.tableRows('asyncoperation').map((row) => row.statuscode);
  await scheduler.advance(0);
  await settleCommittedWork(store, [runner]);
  assert.deepEqual(statuses(), [30, 30], 'both started jobs are terminal once advance() and settle resolved');
  // The flow run's wait is later work: it stays pending until the clock reaches it.
  assert.equal(runs.get(waiting.runId).status, 'Waiting');
  assert.ok(scheduler.pending().some((task) => task.name === 'flow-run-wait'));
  await scheduler.advance(WAIT_MS - 1);
  assert.equal(runs.get(waiting.runId).status, 'Waiting');
  await scheduler.advance(1);
  assert.equal(runs.get(waiting.runId).status, 'Succeeded');
  store.close();
});
