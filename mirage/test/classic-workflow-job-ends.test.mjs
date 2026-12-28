// @test-kind observation: hosted background workflow jobs (two captures) that succeed, fail, stop and are canceled by hand, with and without the option to delete completed jobs; workflowlog.status 1 running, 2 finished, 3 failed, 4 canceled, 5 waiting
// How the job of a background classic workflow ends. Schemas, names and ids are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixedClock } from '../lib/runtime-clock.mjs';
import { createTraceStore } from '../lib/trace-store.mjs';
import { trackWork } from '../lib/work-counter.mjs';
import {
  note,
  organizationState,
  pluginStep,
  stopCanceled,
  waitForCount,
  workflow,
  workflowId,
  workflowOrganization,
} from './support/workflow-organization.mjs';

const onCreate = { triggeroncreate: true };
const autodelete = { ...onCreate, asyncautodelete: true };
const canceledByHand = { statecode: 3, statuscode: 32 };
const CANCEL_TEXT = 'This system job was canceled as a result of a user action.';
// A wait (Step_3) inside a condition that holds (Step_1).
const named = (steps, name) => steps.replace('DisplayName="ConditionSequence"', `DisplayName="${name}"`);
const waitInCondition = named(
  waitForCount(0, named(waitForCount(5, note('woken')), 'WaitStep3')).replace('>True<', '>False<'),
  'ConditionStep1',
);
const logsOf = (store, job) =>
  store
    .tableRows('workflowlog')
    .filter((row) => row.asyncoperationid?.id === job.asyncoperationid)
    .map((row) => [row.stepname, row.status]);
const ends = (job) => [job.statecode, job.statuscode, job.errorcode ?? null, job.friendlymessage ?? null];

test('the exception of a plug-in ends the job Failed, and what the steps before it wrote stays', async (t) => {
  const { store, create, settle, notes, jobs } = await workflowOrganization(t, {
    workflows: [workflow(1, note('A') + note('B') + note('C'), autodelete)],
    steps: [pluginStep(1, 'Invented.Refuses', 'x_note', { stage: 20 })],
    stepHandlers: {
      'Invented.Refuses': ({ target }) => {
        if (target.x_name === 'B') throw new Error('B is not allowed.');
      },
    },
  });
  store.traces = createTraceStore();
  await create({ x_name: 'row' });
  await settle();
  const [job] = jobs(1);
  assert.deepEqual(notes(), ['A']);
  assert.deepEqual(ends(job), [3, 31, -2147220891, 'B is not allowed.']);
  assert.ok(job.message.startsWith('Plugin Trace:'));
  assert.ok(
    job.message.endsWith('Error Message:\r\n\r\nMicrosoft.Xrm.Sdk.InvalidPluginExecutionException: B is not allowed.'),
  );
  assert.deepEqual([job.postponeuntil ?? null, job.retrycount, Boolean(job.completedon)], [null, 0, true]);
});

test('a step that the platform refuses leaves the job waiting with the error; it runs no more until it is canceled', async (t) => {
  const clock = fixedClock(Date.parse('2026-03-02T09:00:00.000Z'));
  const { store, create, send, settle, notes, jobs, scheduler } = await workflowOrganization(t, {
    clock,
    workflows: [workflow(1, note('A') + note('too long'), autodelete)],
  });
  store.state.mappings.x_note.fields.x_name.maxLength = 5;
  store.traces = createTraceStore();
  await create({ x_name: 'row' });
  // settle ends: the job is not pending work.
  await settle();
  const message =
    "A validation error occurred.  The length of the 'x_name' attribute of the 'x_note' entity exceeded the maximum allowed length of '5'.";
  const [job] = jobs(1);
  assert.deepEqual([notes(), ends(job)], [['A'], [1, 10, -2147204303, message]]);
  assert.deepEqual([job.postponeuntil, job.completedon ?? null, job.retrycount], ['9999-12-30T23:59:59Z', null, 0]);
  // The trace, which the console lists, shows the job and its workflow run as errors.
  const spans = store.traces.spans().items;
  for (const kind of ['job', 'workflow']) {
    const run = spans.filter((span) => span.kind === kind);
    assert.deepEqual(
      run.map((span) => [span.status, span.error?.message]),
      [['error', message]],
    );
  }
  const { startedon, message: text } = job;
  clock.advance(400 * 24 * 60 * 60_000);
  await settle();
  assert.equal(scheduler.status().pending, 0);
  assert.deepEqual([jobs(1)[0].startedon, notes()], [startedon, ['A']], 'it did not run again');
  await send('PATCH', `/asyncoperations(${job.asyncoperationid})`, canceledByHand);
  await settle();
  assert.deepEqual([ends(jobs(1)[0]), jobs(1)[0].message], [[3, 32, -2147204303, CANCEL_TEXT], text]);
});

test('the log rows of a wait and of the condition around it are open until the run continues or is canceled', async (t) => {
  const { store, create, send, settle, notes, jobs } = await workflowOrganization(t, {
    workflows: [workflow(1, waitInCondition, onCreate)],
  });
  const ids = [await create({ x_name: 'woken', x_count: 0 }), await create({ x_name: 'canceled', x_count: 0 })];
  await settle();
  const open = [
    ['Step_1', 1],
    ['Step_3', 5],
  ];
  const states = () => jobs(1).map((job) => [job.statuscode, logsOf(store, job)]);
  assert.deepEqual(states(), [
    [10, open],
    [10, open],
  ]);
  // Still false: the rows stay open, and no second pair appears.
  await send('PATCH', `/x_widgets(${ids[0]})`, { x_count: 3 });
  await settle();
  assert.deepEqual(states()[0], [10, open]);

  await send('PATCH', `/x_widgets(${ids[0]})`, { x_count: 5 });
  await send('PATCH', `/asyncoperations(${jobs(1)[1].asyncoperationid})`, canceledByHand);
  await settle();
  const all = (status) => open.map(([step]) => [step, status]);
  const [woken, canceled] = jobs(1);
  assert.deepEqual(notes(), ['woken']);
  assert.deepEqual([ends(woken), logsOf(store, woken).slice(0, 2)], [[3, 30, null, null], all(2)]);
  assert.deepEqual([ends(canceled), canceled.message ?? null], [[3, 32, null, CANCEL_TEXT], null]);
  assert.deepEqual(logsOf(store, canceled), all(4));
});

test('only a succeeded job is deleted with its logs; the text of Stop workflow is in no job', async (t) => {
  const stopSucceeded = stopCanceled.replace('OperationStatus.Canceled', 'OperationStatus.Succeeded');
  const workflows = [note('done'), waitInCondition, stopSucceeded, stopCanceled].flatMap((steps, index) => [
    workflow(2 * index + 1, steps, autodelete),
    workflow(2 * index + 2, steps, onCreate),
  ]);
  const { store, create, send, request, settle, jobs } = await workflowOrganization(t, { workflows });
  const id = await create({ x_name: 'row', x_count: 0 });
  await settle();
  const { asyncoperationid } = jobs(3)[0];
  await send('PATCH', `/x_widgets(${id})`, { x_count: 5 });
  await settle();
  const left = (n) => jobs(n).map((job) => [...ends(job), job.message ?? null, logsOf(store, job).length > 0]);
  for (const n of [1, 3, 5]) assert.deepEqual(left(n), [], `workflow ${n}`);
  for (const n of [2, 4, 6]) assert.deepEqual(left(n), [[3, 30, null, null, null, true]], `workflow ${n}`);
  for (const n of [7, 8]) assert.deepEqual(left(n), [[3, 32, null, null, null, true]], `workflow ${n}`);
  assert.ok(store.tableRows('workflowlog').every((row) => row.asyncoperationid?.id !== asyncoperationid));
  const gone = await request('GET', `/asyncoperations(${asyncoperationid})`);
  assert.deepEqual(
    [gone.status, gone.json.error.code, gone.json.error.message],
    [404, '0x80040217', `Entity 'asyncoperation' With Id = ${asyncoperationid} Does Not Exist`],
  );
});

// @test-kind unproven: not recorded for a run that a user starts; it ends as a triggered one
test('the exception of a plug-in ends an on-demand job Failed too', async (t) => {
  const { create, send, settle, jobs } = await workflowOrganization(t, {
    workflows: [workflow(1, note('A'), { ondemand: true })],
    steps: [pluginStep(1, 'Invented.Refuses', 'x_note', { stage: 20 })],
    stepHandlers: {
      'Invented.Refuses': () => {
        throw new Error('Not allowed.');
      },
    },
  });
  const EntityId = await create({ x_name: 'row' });
  await send('POST', `/workflows(${workflowId(1)})/Microsoft.Dynamics.CRM.ExecuteWorkflow`, { EntityId });
  await settle();
  const [job] = jobs(1);
  assert.deepEqual(ends(job), [3, 31, -2147220891, 'Not allowed.']);
  assert.ok(job.message.endsWith('InvalidPluginExecutionException: Not allowed.'));
});

// @test-kind contract: Paqvilo's own cost and rollback of the log row of a refused real-time workflow, not hosted behaviour
test('the log row of a refused write backs up only what it writes, and is taken back when it cannot be saved', async (t) => {
  const state = organizationState();
  state.tables.x_parent = Array.from({ length: 500 }, (_, n) => ({ x_parentid: `parent-${n}`, x_name: `Parent ${n}` }));
  const steps = workflow(1, stopCanceled, { ...onCreate, mode: 1, syncworkflowlogonfailure: true });
  const { store, request, diagnostics } = await workflowOrganization(t, { state, workflows: [steps] });
  const refuse = async () => {
    assert.equal((await request('POST', '/x_widgets', { x_name: 'refused' })).status, 400);
    while (store.transactionPending()) await store.queue;
  };
  const sessions = () => store.tableRows('processsession').length;
  await refuse();
  trackWork(store);
  await refuse();
  assert.equal(sessions(), 2);
  assert.equal(store.work.stateCopies, 0);
  assert.ok(store.work.backupRows < 100, `${store.work.backupRows} rows copied into the backup`);

  const { save } = store;
  store.save = async () => {
    throw Object.assign(new Error('invented full disk'), { persistenceFailure: true });
  };
  await refuse();
  store.save = save;
  assert.equal(sessions(), 2, 'the row that was not saved is gone again');
  assert.equal(diagnostics.at(-1).code, 'WORKFLOW_LOG_FAILED');
  await refuse();
  assert.equal(sessions(), 3);
});
