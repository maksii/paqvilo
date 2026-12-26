// @test-kind contract: Paqvilo's designed flow run store behaviour, its run rows and their error fields, on invented flows and a fixed clock.
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createScheduler, fixedClock, MAX_TIMER_DELAY, sequentialIds } from '../lib/runtime-clock.mjs';
import { createFlowRunStore, describe } from '../lib/flow-runs.mjs';
import { executeFlowDefinition } from '../lib/flow-runtime.mjs';
import { sweepExpired } from '../lib/dataverse-elastic.mjs';
import { createOrganizationRuntime } from '../lib/dataverse-organization.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';

const FLOW = '77777777-7777-4777-8777-777777777777';

async function fixture(t, options = {}) {
  const clock = fixedClock();
  const store = await new DataStore({ state: emptyState(), clock, ids: sequentialIds() }).init();
  const scheduler = createScheduler({ clock, manual: true });
  ownedFixture(t).add(() => scheduler.close());
  const notes = [];
  const runs = createFlowRunStore({ store, scheduler, diagnostic: (note) => notes.push(note), ...options });
  return { store, clock, scheduler, runs, notes };
}

test('a run writes a flowrun row from Running to Succeeded with start, end and correlation', async (t) => {
  const { store, clock, runs } = await fixture(t);
  const run = await runs.start({
    processId: FLOW,
    trigger: 'Automated',
    input: { x: 1 },
    correlationId: 'corr-1',
    definitionHash: 'h1',
  });
  assert.equal(run.status, 'Running');
  const row = store.state.tables.flowrun.find((r) => r.flowrunid === run.id);
  assert.deepEqual(
    {
      workflowid: row.workflowid,
      status: row.status,
      triggertype: row.triggertype,
      correlationid: row.correlationid,
      endtime: row.endtime,
    },
    { workflowid: FLOW, status: 'Running', triggertype: 'Automated', correlationid: 'corr-1', endtime: null },
  );
  clock.advance(1500);
  const done = await runs.complete(run.id, { status: 'Succeeded' });
  assert.equal(done.status, 'Succeeded');
  assert.equal(store.state.tables.flowrun[0].duration, 1500);
  assert.equal(store.state.simulator.flowRuns[run.id].input, null, 'the trigger input is dropped once the run ends');
  assert.deepEqual(
    runs.list({ processId: FLOW.toUpperCase() }).map((r) => r.id),
    [run.id],
  );
  assert.deepEqual(runs.list({ status: 'Running' }), []);
  await assert.rejects(runs.complete(run.id, { status: 'Waiting' }), { code: 'InvalidRequest' });
});

// @test-kind contract: https://learn.microsoft.com/power-automate/dataverse/cloud-flow-run-metadata documents Scheduled and 28 days as the history default.
test('flowrun supplies history timestamps, workflow lookup and Scheduled while keeping the local trigger name', async (t) => {
  const { store, clock, runs } = await fixture(t);
  const run = await runs.start({ processId: FLOW, trigger: 'Recurrence' });
  assert.equal(run.triggertype, 'Recurrence');
  clock.advance(3000);
  const finished = await runs.complete(run.id);
  const [row] = store.tableRows('flowrun');
  assert.equal(row.triggertype, 'Scheduled');
  assert.equal(row.workflow, FLOW);
  assert.equal(row.createdon, run.starttime);
  assert.equal(row.modifiedon, finished.endtime);
  assert.equal(row.ttlinseconds, 2419200);
});

// @test-kind compatibility: https://linnzawwin.blogspot.com/2026/12/aflow-run-history-within-record-revisited.html queries flowrun with a watermark, Scheduled exclusion and Workflow expansion.
test('List rows can find completed automated flows by creation time and expand Workflow', async (t) => {
  const { store, runs, clock } = await fixture(t);
  const org = await createOrganizationRuntime({ store, settings: dataverseSettings({ enabled: false }) });
  ownedFixture(t).add(() => org.close());
  store.state.tables.workflow.push({ workflowid: FLOW, name: 'Invented' });
  const complete = async (trigger) => {
    const run = await runs.start({ processId: FLOW, trigger });
    await runs.complete(run.id);
    return run.id;
  };
  await complete('Automated');
  const watermark = new Date(clock.now()).toISOString();
  clock.advance(5000);
  await complete('Recurrence');
  const automated = await complete('Automated');
  const principal = {
    userId: store.tableRows('systemuser')[0].systemuserid,
    evidence: 'Invented flow history reader',
    grants: ['flowrun', 'workflow'].map((entity) => ({ entity, operations: ['read'] })),
  };
  const connectors = createConnectorRuntime({ store });
  const { body } = await connectors.invoke({
    connectorId: 'shared_commondataserviceforapps',
    operationId: 'ListRecords',
    parameters: {
      entityName: 'flowruns',
      $filter: `createdon gt ${watermark} and triggertype ne 'Scheduled'`,
      $expand: 'Workflow($select=name)',
      $select: 'name,triggertype,createdon',
    },
    context: { principal },
  });
  assert.deepEqual(
    body.value.map((row) => [row.name, row.Workflow?.name]),
    [[automated, 'Invented']],
  );
});

test('run history hides expired flowruns immediately and the elastic sweep releases only their replay state', async (t) => {
  const { store, runs, clock } = await fixture(t);
  const org = await createOrganizationRuntime({ store, settings: dataverseSettings({ enabled: false }) });
  ownedFixture(t).add(() => org.close());
  const expired = await runs.start({ processId: FLOW });
  await runs.journal(expired.id, 'Read', { outputs: { body: 'expired' } });
  await runs.complete(expired.id);
  const waiting = await runs.start({ processId: FLOW });
  await runs.suspend(waiting.id, { actionPath: 'Approval', wait: { kind: 'approval', id: 'open' } });
  clock.advance(86400000);
  const fresh = await runs.start({ processId: FLOW });
  await runs.journal(fresh.id, 'Read', { outputs: { body: 'retained' } });
  await runs.complete(fresh.id);
  clock.advance(27 * 86400000 - 1);
  assert.equal(runs.get(expired.id).status, 'Succeeded');
  assert.deepEqual(
    runs.list().map((run) => run.id),
    [fresh.id, waiting.id, expired.id],
  );
  clock.advance(1);
  assert.deepEqual(
    store.tableRows('flowrun').map((row) => row.flowrunid),
    [waiting.id, fresh.id],
  );
  // A live row in another partition cannot stand in for the expired local run.
  store.state.tables.flowrun.push({ flowrunid: expired.id, partitionid: 'external' });
  assert.equal(runs.get(expired.id), null);
  assert.deepEqual(
    runs.list().map((run) => run.id),
    [fresh.id, waiting.id],
  );
  assert.deepEqual(
    runs.list({ status: 'Succeeded' }).map((run) => run.id),
    [fresh.id],
  );
  assert.ok(store.state.simulator.flowRuns[expired.id].journal);
  assert.equal(await sweepExpired({ store, clock: () => +clock.now() }), 1);
  assert.equal(Object.hasOwn(store.state.simulator.flowRuns, expired.id), false);
  assert.equal(runs.get(fresh.id).journal.Read.outputs.body, 'retained');
  assert.equal(runs.get(waiting.id).status, 'Waiting');
  // An unrelated partition can use the same row ID as a local run.
  store.state.tables.flowrun.push({
    flowrunid: fresh.id,
    partitionid: 'external',
    createdon: expired.starttime,
    ttlinseconds: 1,
  });
  assert.equal(await sweepExpired({ store, clock: () => +clock.now() }), 1);
  assert.equal(runs.get(fresh.id).journal.Read.outputs.body, 'retained');
});

test('flowrun retention applies to completed history, leaving pending work and unrelated organizations alone', async (t) => {
  const { store, clock, runs } = await fixture(t);
  store.state.mappings.flowrun = {
    logicalName: 'flowrun',
    idColumn: 'flowrunid',
    entitySet: 'flowruns',
    tableType: 'Elastic',
  };
  store.state.dataverse = { organizationId: '11111111-1111-4111-8111-111111111111' };
  store.state.tables.organization = [
    { organizationid: '22222222-2222-4222-8222-222222222222', flowruntimetoliveinseconds: 1 },
    { organizationid: store.state.dataverse.organizationId, flowruntimetoliveinseconds: 60 },
  ];
  const api = { store, clock: () => +clock.now() };
  const open = await runs.start({ processId: FLOW });
  await runs.suspend(open.id, { actionPath: 'Approval', wait: { kind: 'approval', id: 'draft' } });
  const completed = await runs.start({ processId: FLOW });
  clock.advance(120000);
  assert.equal(await sweepExpired(api), 0);
  await runs.complete(completed.id);
  clock.advance(59999);
  assert.equal(await sweepExpired(api), 0);
  clock.advance(1);
  assert.equal(await sweepExpired(api), 1);
  await runs.prune();
  assert.equal(runs.get(open.id).status, 'Waiting');
  await runs.resume(open.id, { status: 'Succeeded', outputs: { body: 'Approved' } });
  assert.equal(runs.get(open.id).status, 'Running');
  assert.equal(runs.get(completed.id), null);
  assert.equal(Object.hasOwn(store.state.simulator.flowRuns, completed.id), false);
  store.state.tables.organization[1].flowruntimetoliveinseconds = 0;
  assert.equal((await runs.complete(open.id)).status, 'Succeeded');
  assert.deepEqual(runs.list(), []);
  assert.deepEqual(store.state.simulator.flowRuns, {});
});

test('a child completing before its parent records the wait still answers when history retention is disabled', async (t) => {
  const resumeRun = t.mock.fn();
  const { store, runs } = await fixture(t, { resumeRun });
  store.state.tables.organization = [{ flowruntimetoliveinseconds: 0 }];
  const parent = await runs.start({ processId: FLOW });
  const child = await runs.start({ processId: '22222222-2222-4222-8222-222222222222', trigger: 'ChildFlow' });
  const outputs = { statusCode: 200, body: 'done' };
  await runs.complete(child.id, { outputs });
  assert.equal(runs.get(child.id), null);
  await runs.suspend(parent.id, { actionPath: 'Call', wait: { kind: 'child', id: child.id } });
  assert.equal(resumeRun.mock.callCount(), 1);
  assert.deepEqual(resumeRun.mock.calls[0].arguments, [parent.id, { status: 'Succeeded', outputs }]);
});

test('suspend and resume answer the steps mock map that replays journalled actions without re-running them', async (t) => {
  const { runs } = await fixture(t);
  const run = await runs.start({
    processId: FLOW,
    input: { name: 'Invented' },
    steps: { Compose_disabled: { mode: 'disabled' } },
  });
  await runs.journal(run.id, 'Create_row', {
    status: 'Succeeded',
    outputs: { statusCode: 201, body: { x_itemid: 'i1' } },
  });
  await runs.suspend(run.id, {
    actionPath: 'Wait_for_approval',
    wait: { kind: 'approval', id: 'appr-1', timeoutAt: '2026-01-02T00:00:00.000Z', assignedTo: ['a@example.test'] },
  });
  assert.equal(runs.get(run.id).status, 'Waiting');
  assert.deepEqual(
    runs.waits().map((w) => [w.runId, w.id, w.kind, w.actionPath]),
    [[run.id, 'appr-1', 'approval', 'Wait_for_approval']],
  );
  const replay = await runs.resume(run.id, {
    status: 'Succeeded',
    outputs: { statusCode: 200, body: { outcome: 'Approve' } },
  });
  assert.deepEqual(replay.input, { name: 'Invented' });
  assert.deepEqual(replay.steps, {
    Compose_disabled: { mode: 'disabled' },
    Create_row: { mode: 'mock', status: 'Succeeded', outputs: { statusCode: 201, body: { x_itemid: 'i1' } } },
    Wait_for_approval: {
      mode: 'mock',
      status: 'Succeeded',
      outputs: { statusCode: 200, body: { outcome: 'Approve' } },
    },
  });
  assert.equal(runs.get(run.id).status, 'Running');
  assert.deepEqual(runs.waits(), []);
  await assert.rejects(runs.resume(run.id, {}), { code: 'FlowRunNotWaiting' });

  // The map plugs into the interpreter unchanged: the mocked connector actions answer from the journal.
  const definition = {
    triggers: { manual: { type: 'Request', kind: 'powerpages', inputs: { schema: { type: 'object' } } } },
    actions: {
      Create_row: {
        type: 'OpenApiConnection',
        inputs: {
          host: {
            apiId: '/providers/Microsoft.PowerApps/apis/shared_x_widgets',
            operationId: 'Create',
            connectionName: 'x',
          },
        },
      },
      Wait_for_approval: {
        type: 'OpenApiConnection',
        runAfter: { Create_row: ['Succeeded'] },
        inputs: {
          host: {
            apiId: '/providers/Microsoft.PowerApps/apis/shared_approvals',
            operationId: 'WaitForAnApproval',
            connectionName: 'y',
          },
        },
      },
      Response: {
        type: 'Response',
        runAfter: { Wait_for_approval: ['Succeeded'] },
        inputs: {
          statusCode: 200,
          body: { id: "@body('Create_row')?['x_itemid']", outcome: "@body('Wait_for_approval')?['outcome']" },
        },
      },
    },
  };
  const { Compose_disabled, ...steps } = replay.steps;
  const answer = await executeFlowDefinition({ definition, input: replay.input, steps });
  assert.deepEqual(answer.body, { id: 'i1', outcome: 'Approve' });
});

// Secure outputs are redacted in state; the clear answer lives in this process only.
test('a secure output is never written to state: a resume in the same process replays it, one after a restart is NotResumable', async (t) => {
  const { store, runs, scheduler } = await fixture(t);
  const run = await runs.start({ processId: FLOW });
  await runs.journal(run.id, 'Get_secret', {
    status: 'Succeeded',
    outputs: { body: { value: 'invented-secret' } },
    secure: true,
  });
  assert.ok(!JSON.stringify(store.state).includes('invented-secret'));
  assert.deepEqual(runs.get(run.id).journal, { Get_secret: { status: 'Succeeded', secure: true } });
  await runs.suspend(run.id, { actionPath: 'Approve', wait: { kind: 'approval', id: 'a1', secure: true } });
  const replay = await runs.resume(run.id, {
    status: 'Succeeded',
    outputs: { body: { outcome: 'invented-secret-answer' } },
  });
  assert.deepEqual(replay.journal.Get_secret.outputs, { body: { value: 'invented-secret' } });
  assert.deepEqual(replay.journal.Approve.outputs, { body: { outcome: 'invented-secret-answer' } });
  assert.deepEqual(runs.get(run.id).journal.Approve, { status: 'Succeeded', secure: true });
  assert.ok(!JSON.stringify(store.state).includes('invented-secret'), 'neither secure answer is in state');

  await runs.suspend(run.id, { actionPath: 'Delay', wait: { kind: 'delay', id: 'd1' } });
  const restarted = createFlowRunStore({ store, scheduler });
  await assert.rejects(restarted.resume(run.id, {}), {
    code: 'NotResumable',
    status: 409,
    message: /SecureOutputs \(action Get_secret\)/,
  });
  assert.equal(runs.get(run.id).status, 'Failed');
  assert.equal(store.state.tables.flowrun[0].errorcode, 'NotResumable');
});

test('a connector action journalled twice (a loop) cannot resume', async (t) => {
  const { runs } = await fixture(t);
  const run = await runs.start({ processId: FLOW });
  await runs.journal(run.id, 'Each/Send', { outputs: { n: 1 } });
  await runs.journal(run.id, 'Each/Send', { outputs: { n: 2 } });
  assert.equal(runs.get(run.id).notResumable, 'RepeatedAction');
});

test('a wait timeout on the manual scheduler resumes the run with a TimedOut outcome', async (t) => {
  const resumed = [];
  const { runs, scheduler } = await fixture(t, {
    resumeRun: (id, outcome) => {
      resumed.push([id, outcome.status]);
    },
  });
  const run = await runs.start({ processId: FLOW });
  await runs.suspend(run.id, {
    actionPath: 'Approve',
    wait: { kind: 'approval', id: 'appr-2', timeoutAt: Date.parse('2026-01-01T01:00:00.000Z') },
  });
  await scheduler.advance(59 * 60 * 1000);
  assert.deepEqual(resumed, []);
  await scheduler.advance(60 * 1000);
  assert.deepEqual(resumed, [[run.id, 'TimedOut']]);
  assert.deepEqual(
    runs.waits({ state: 'overdue' }).map((w) => w.id),
    ['appr-2'],
  );
  const replay = await runs.resume(run.id, { status: 'TimedOut', outputs: { error: { code: 'ActionTimedOut' } } });
  assert.equal(replay.steps.Approve.status, 'TimedOut');
});

test('without resumeRun a timeout completes the run TimedOut; a delay end runs resumeRun; rearm restores timers', async (t) => {
  const { runs, scheduler, notes } = await fixture(t);
  const run = await runs.start({ processId: FLOW });
  await runs.suspend(run.id, {
    actionPath: 'Approve',
    wait: { kind: 'approval', id: 'appr-3', timeoutAt: Date.parse('2026-01-01T00:10:00.000Z') },
  });
  await scheduler.advance(10 * 60 * 1000);
  assert.equal(runs.get(run.id).status, 'TimedOut');

  const delayed = await runs.start({ processId: FLOW });
  await runs.suspend(delayed.id, {
    actionPath: 'Delay',
    wait: {
      kind: 'delay',
      id: 'd2',
      until: Date.parse('2026-01-01T00:20:00.000Z'),
      timeoutAt: Date.parse('2026-01-02T00:00:00.000Z'),
    },
  });
  runs.close(); // a restart loses in-memory timers
  assert.equal(scheduler.pending().length, 0);
  const resumed = [];
  runs.setResumeRun((id, outcome) => {
    resumed.push([id, outcome.status]);
  });
  assert.equal(runs.rearm(), 1);
  await scheduler.advance(10 * 60 * 1000);
  assert.deepEqual(resumed, [[delayed.id, 'Succeeded']]);
  assert.ok(!notes.some((n) => n.code === 'FLOW_RESUME_NOT_WIRED'));
});

test('cancel ends open runs, stops their timers and leaves finished runs alone', async (t) => {
  const closed = [];
  const { runs, scheduler } = await fixture(t, {
    approvals: {
      close: async (id, status) => {
        closed.push([id, status]);
      },
    },
  });
  const waiting = await runs.start({ processId: FLOW });
  await runs.suspend(waiting.id, {
    actionPath: 'Approve',
    wait: { kind: 'approval', id: 'appr-4', timeoutAt: Date.parse('2026-01-01T00:05:00.000Z') },
  });
  const running = await runs.start({ processId: FLOW });
  const done = await runs.start({ processId: FLOW });
  await runs.complete(done.id);
  assert.equal(await runs.cancelAll(FLOW), 2);
  assert.deepEqual(closed, [['appr-4', 'Cancelled']]);
  assert.deepEqual(
    [waiting, running, done].map((r) => runs.get(r.id).status),
    ['Cancelled', 'Cancelled', 'Succeeded'],
  );
  assert.equal(scheduler.pending().length, 0);
  assert.equal(await runs.cancel(done.id), false);
  await runs.complete(running.id, { status: 'Succeeded' });
  assert.equal(
    runs.get(running.id).status,
    'Cancelled',
    'a cancelled run keeps its status when the interpreter finishes',
  );
});

// @test-kind security: only owned run entries participate in retention and replay.
test('a row without its own run entry cannot displace a tracked journal', async (t) => {
  const { store, runs } = await fixture(t, { limits: { keepJournals: 1 } });
  const run = await runs.start({ processId: FLOW });
  await runs.complete(run.id);
  const rows = store.state.tables.flowrun;
  rows.push({ ...rows[0], flowrunid: 'toString' });
  assert.equal((await runs.prune()).journals, 0);
  assert.equal(runs.get(run.id).journalPruned, false);
  assert.equal(runs.get('toString'), null);
  assert.deepEqual(
    runs.list().map((entry) => entry.id),
    [run.id],
  );
});

test('prune keeps the newest runs and journals within the limits and reports what it dropped', async (t) => {
  const { store, clock, runs, notes } = await fixture(t, { limits: { keepRuns: 3, keepJournals: 1 } });
  const ids = [];
  for (let i = 0; i < 5; i++) {
    clock.advance(1000);
    const run = await runs.start({ processId: FLOW, input: { i } });
    await runs.journal(run.id, 'Act', { outputs: { i } });
    await runs.complete(run.id);
    ids.push(run.id);
  }
  assert.deepEqual(store.state.tables.flowrun.map((r) => r.flowrunid).sort(), ids.slice(2).sort());
  assert.deepEqual(Object.keys(store.state.simulator.flowRuns).sort(), ids.slice(2).sort());
  assert.deepEqual(
    ids.slice(2).map((id) => runs.get(id).journalPruned),
    [true, true, false],
  );
  assert.ok(notes.some((n) => n.code === 'FLOW_RUN_JOURNAL_PRUNED'));
});

// A wall clock stepped back between two starts (lab night medium-20261119 saw ~1 s steps on WSL) stamps the later run older,
// and two starts in one tick tie: the later started run still lists first, and pruning drops the oldest run.
test('a wall clock stepped back or a tied starttime keeps the later started run newest in list and prune', async (t) => {
  const { clock, runs } = await fixture(t, { limits: { keepRuns: 2, keepJournals: 2 } });
  const first = await runs.start({ processId: FLOW });
  await runs.complete(first.id);
  clock.advance(-1000);
  const second = await runs.start({ processId: FLOW });
  const third = await runs.start({ processId: FLOW });
  assert.deepEqual(
    runs.list().map((run) => run.id),
    [third.id, second.id, first.id],
  );
  await runs.complete(second.id);
  await runs.complete(third.id);
  assert.deepEqual(
    runs.list().map((run) => run.id),
    [third.id, second.id],
    'pruning beyond keepRuns drops the oldest run, never the newest',
  );
});

test('two resumes of one wait: exactly one answers, the other is FlowRunNotWaiting', async (t) => {
  const { runs } = await fixture(t);
  const run = await runs.start({ processId: FLOW });
  await runs.suspend(run.id, {
    actionPath: 'Delay',
    wait: { kind: 'delay', id: 'delay-1', until: '2026-01-02T00:00:00.000Z' },
  });
  const [first, second] = await Promise.allSettled([runs.resume(run.id, {}), runs.resume(run.id, {})]);
  assert.deepEqual([first.status, second.status].sort(), ['fulfilled', 'rejected']);
  const rejected = first.status === 'rejected' ? first : second;
  assert.equal(rejected.reason.code, 'FlowRunNotWaiting');
  assert.equal(rejected.reason.status, 409);
  assert.equal(runs.get(run.id).status, 'Running');
});

test('prune drops finished approvals beyond keepRuns and keeps every pending one', async (t) => {
  const { store, runs, notes } = await fixture(t, { limits: { keepRuns: 50 } });
  const approvals = ((store.state.simulator ??= {}).approvals ??= {});
  for (let i = 0; i < 300; i++) {
    const at = new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString();
    approvals[`appr-${i}`] = {
      id: `appr-${i}`,
      status: 'Approved',
      completionDate: at,
      requestDate: at,
      responses: [],
    };
  }
  for (let i = 0; i < 3; i++)
    approvals[`pending-${i}`] = {
      id: `pending-${i}`,
      status: 'Pending',
      completionDate: null,
      requestDate: '2026-01-01T00:00:00.000Z',
      responses: [],
    };
  const result = await runs.prune();
  assert.equal(result.approvals, 250);
  const kept = Object.keys(approvals);
  assert.deepEqual(
    kept.filter((id) => id.startsWith('appr-')).sort(),
    Array.from({ length: 50 }, (_, i) => `appr-${i + 250}`).sort(),
    'the newest finished approvals stay',
  );
  assert.deepEqual(kept.filter((id) => id.startsWith('pending-')).sort(), ['pending-0', 'pending-1', 'pending-2']);
  assert.equal(notes.find((n) => n.code === 'FLOW_RUN_JOURNAL_PRUNED').approvals, 250);
});

test('a failed run exposes the stored errorCode and errorMessage in its summary and detail', async (t) => {
  const { store, runs } = await fixture(t);
  const failed = await runs.start({ processId: FLOW });
  await runs.complete(failed.id, {
    status: 'Failed',
    error: { code: 'LocalFlowFailed', message: 'Invented failure text.' },
  });
  const detail = runs.get(failed.id);
  assert.equal(detail.errorCode, 'LocalFlowFailed');
  assert.equal(detail.errorMessage, 'Invented failure text.');
  assert.equal(store.state.tables.flowrun[0].errormessage, 'Invented failure text.');
  const summary = runs.list({ processId: FLOW }).find((row) => row.id === failed.id);
  assert.equal(summary.errorCode, 'LocalFlowFailed');
  assert.equal(summary.errorMessage, 'Invented failure text.');

  const done = await runs.start({ processId: FLOW });
  await runs.complete(done.id, { status: 'Succeeded' });
  assert.equal(runs.get(done.id).errorCode, null);
  assert.equal(runs.get(done.id).errorMessage, null);
});

test('describe() reports behaviour mechanics and contract parity with its requirements', () => {
  const record = describe();
  assert.equal(record.level, 'behaviour');
  assert.deepEqual(record.requires, ['table:flowrun', 'scheduler']);
  assert.deepEqual(
    record.operations.filter((op) => op.level === 'contract').map((op) => op.name),
    ['approvalOutcomeShape', 'runHistoryApiParity'],
  );
});

// A provider that records the context of each call and answers after several turns of the event loop.
function timedProvider() {
  const contexts = [];
  return {
    contexts,
    resolve: () => ({ referenceLogicalName: null, bound: true, provider: 'invented', connectionId: null }),
    supports: () => true,
    invoke: async ({ context }) => {
      contexts.push(context);
      for (let turn = 0; turn < 3; turn++) await new Promise((resolve) => setImmediate(resolve));
      return { status: 200, body: { invented: true }, headers: {} };
    },
  };
}

test('a run timeout above the timer limit, or not a number, reaches the provider as a usable delay', async () => {
  const definition = {
    triggers: { manual: { type: 'Request', kind: 'Button' } },
    actions: { Call: { type: 'Http', runAfter: {}, inputs: { method: 'GET', uri: 'https://invented.test/' } } },
  };
  for (const [timeoutMs, expected] of [
    [3e9, MAX_TIMER_DELAY],
    [Number.NaN, undefined],
  ]) {
    const store = await new DataStore({ state: emptyState(), clock: fixedClock(), ids: sequentialIds() }).init();
    const provider = timedProvider();
    await executeFlowDefinition({
      definition,
      input: {},
      store,
      connectors: provider,
      limits: { timeoutMs },
      context: { background: true },
    });
    assert.equal(provider.contexts.length, 1);
    assert.equal(provider.contexts[0].timeoutMs, expected, `limits.timeoutMs ${timeoutMs}`);
  }
});

test('an Until limit follows the run clock, not the wall clock', async () => {
  let ms = Date.parse('2026-01-01T00:00:00Z');
  const clock = { now: () => (ms += 30 * 60 * 1000) };
  const store = await new DataStore({ state: emptyState(), clock, ids: sequentialIds() }).init();
  const definition = {
    triggers: { manual: { type: 'Request', kind: 'Button' } },
    actions: {
      Init: { type: 'InitializeVariable', inputs: { variables: [{ name: 'n', type: 'integer', value: 0 }] } },
      Loop: {
        type: 'Until',
        runAfter: { Init: ['Succeeded'] },
        expression: "@equals(variables('n'), 99)",
        limit: { count: 60, timeout: 'PT1H' },
        actions: { Step: { type: 'IncrementVariable', inputs: { name: 'n', value: 1 } } },
      },
      Reply: {
        type: 'Response',
        runAfter: { Loop: ['Succeeded', 'Failed', 'TimedOut'] },
        inputs: { statusCode: 200, body: { status: "@actions('Loop')['status']", n: "@variables('n')" } },
      },
    },
  };
  const result = await executeFlowDefinition({ definition, input: {}, store });
  const iterations = Number(String(result.body.n.value ?? result.body.n));
  assert.equal(result.body.status, 'Succeeded');
  assert.ok(iterations < 60, `the injected clock ended the loop after ${iterations} iterations`);
});
