// Flow run lifecycle (flow-runtime.mjs runTrackedFlow, flow-runs.mjs createHostFlowRuns): approval waits answered through
// /_sim/api/flow-waits on a standalone runtime, delay and timeout waits on a manual scheduler, restart re-arming from the state
// file, secure outputs, connector retry policies, child flows and CancelAllCloudFlowRuns.
// @test-kind unproven: local model of waits, retries and cancellation of a run, and of a child flow that waits; no recording of a live run backs these statuses. What a parent reads of a child flow is recorded, see the tests with their own tag.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createScheduler, fixedClock, sequentialIds } from '../lib/runtime-clock.mjs';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { createHostFlowRuns, flowRunsOf } from '../lib/flow-runs.mjs';
import { runTrackedFlow } from '../lib/flow-runtime.mjs';
import { workOf } from '../lib/work-counter.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { whenScheduled } from './support/scheduler-gates.mjs';

const FLOW = '77777777-7777-4777-8777-0000000000f1';
const CHILD = '77777777-7777-4777-8777-0000000000f2';
const CLIENT = '77777777-7777-4777-8777-0000000000f3';
const manual = { manual: { type: 'Request', kind: 'Button', inputs: { schema: { type: 'object' } } } };
const approvals = '/providers/Microsoft.PowerApps/apis/shared_approvals';
const approve = {
  type: 'OpenApiConnectionWebhook',
  inputs: {
    host: { apiId: approvals, operationId: 'StartAndWaitForAnApproval' },
    parameters: {
      approvalType: 'Basic',
      'WebhookApprovalCreationInput/title': 'Invented approval',
      'WebhookApprovalCreationInput/assignedTo': 'approver@example.test',
    },
  },
};
const reply = (after, body, statuses = ['Succeeded']) => ({
  type: 'Response',
  runAfter: { [after]: statuses },
  inputs: { statusCode: 200, body },
});

// A DataStore on a fixed clock and a manual scheduler with the host run store attached; flows maps process ids to definitions.
async function unit(t, flows = {}, { file = null, clock = fixedClock(), packs = [] } = {}) {
  const store = await new DataStore({ file, state: emptyState(), clock, ids: sequentialIds() }).init();
  const scheduler = createScheduler({ clock, manual: true });
  ownedFixture(t).add(() => scheduler.close());
  const connectors = createConnectorRuntime({ store, scheduler, clock, packs });
  const notes = [];
  const flowOf = (id) => (flows[id] ? { definition: flows[id], mode: 'exported', connectors } : null);
  const runs = createHostFlowRuns({
    store,
    clock,
    scheduler,
    diagnostic: (note) => notes.push(note),
    approvals: connectors.approvals,
    flowOf,
  });
  runs.attach({});
  ownedFixture(t).add(() => runs.close());
  const start = (id, input = {}, context = {}) =>
    runTrackedFlow({ runs, processId: id, trigger: 'Test', definition: flows[id], input, store, connectors, context });
  return { store, clock, scheduler, connectors, runs, notes, start };
}

test('a Wait delay suspends the run and the manual scheduler resumes it to Succeeded', async (t) => {
  const flows = {
    [FLOW]: {
      triggers: manual,
      actions: {
        pause: { type: 'Wait', inputs: { interval: { count: 5, unit: 'Minute' } } },
        done: reply('pause', { ok: true }),
      },
    },
  };
  const { runs, scheduler, clock, start } = await unit(t, flows);
  const waiting = await start(FLOW);
  assert.equal(waiting.status, 'Waiting');
  const run = runs.get(waiting.runId);
  assert.equal(run.status, 'Waiting');
  assert.deepEqual(
    [run.wait.kind, run.wait.actionPath, run.wait.until],
    ['delay', 'pause', new Date(clock.now() + 300000).toISOString()],
  );
  await scheduler.advance(299999);
  assert.equal(runs.get(waiting.runId).status, 'Waiting', 'not due yet');
  await scheduler.advance(1);
  assert.equal(runs.get(waiting.runId).status, 'Succeeded');
  assert.deepEqual(runs.get(waiting.runId).journal.pause, { status: 'Succeeded', outputs: null });
});

test('an approval wait timeout resumes with TimedOut and the runAfter TimedOut branch runs', async (t) => {
  const flows = {
    [FLOW]: {
      triggers: manual,
      actions: {
        approve,
        late: { type: 'Compose', runAfter: { approve: ['TimedOut'] }, inputs: 'expired' },
        done: reply('late', "@outputs('late')"),
      },
    },
  };
  const { runs, scheduler, connectors, start } = await unit(t, flows);
  const waiting = await start(FLOW, {}, { waitTimeoutMs: 60000 });
  assert.equal(waiting.suspended.wait.kind, 'approval');
  await scheduler.advance(60000);
  const run = runs.get(waiting.runId);
  assert.equal(run.status, 'Succeeded');
  assert.equal(run.journal.approve.status, 'TimedOut');
  assert.equal(connectors.approvals.get(waiting.suspended.wait.id).status, 'TimedOut');
});

test('after a restart rearm() schedules the recorded wait again and the replay runs from the state file', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'flow-run-lifecycle-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'state.json');
  const flows = {
    [FLOW]: {
      triggers: manual,
      actions: {
        note: { type: 'Compose', inputs: "@triggerBody()?['name']" },
        pause: { type: 'Wait', runAfter: { note: ['Succeeded'] }, inputs: { interval: { count: 1, unit: 'Hour' } } },
        done: reply('pause', "@outputs('note')"),
      },
    },
  };
  const first = await unit(t, flows, { file });
  const waiting = await first.start(FLOW, { name: 'Invented' });
  first.runs.close();
  first.scheduler.close();
  const second = await unit(t, flows, { file, clock: fixedClock(first.clock.now()) });
  assert.equal(second.runs.get(waiting.runId).status, 'Waiting', 'the run and its wait come back from the state file');
  assert.equal(
    second.scheduler.pending().filter((task) => task.name === 'flow-run-wait').length,
    1,
    'attach re-armed the wait timer',
  );
  await second.scheduler.advance(3600000);
  assert.equal(second.runs.get(waiting.runId).status, 'Succeeded');
});

test('a secure output is never written to state and the run resumes from process memory when its wait ends', async (t) => {
  const pack = {
    id: 'invented',
    connectors: {
      shared_x_invented: {
        operations: { Issue: () => ({ statusCode: 200, body: { token: 'invented-secret-token' } }) },
      },
    },
  };
  const flows = {
    [FLOW]: {
      triggers: manual,
      actions: {
        issue: {
          type: 'OpenApiConnection',
          runtimeConfiguration: { secureData: { properties: ['outputs'] } },
          inputs: { host: { apiId: '/providers/Microsoft.PowerApps/apis/shared_x_invented', operationId: 'Issue' } },
        },
        pause: { type: 'Wait', runAfter: { issue: ['Succeeded'] }, inputs: { interval: { count: 1, unit: 'Minute' } } },
        done: reply('pause', "@body('issue')"),
      },
    },
  };
  const { runs, scheduler, store, start } = await unit(t, flows, { packs: [pack] });
  const waiting = await start(FLOW);
  assert.deepEqual(runs.get(waiting.runId).journal.issue, { status: 'Succeeded', secure: true });
  assert.ok(!JSON.stringify(store.state).includes('invented-secret-token'), 'the secure output is not in state');
  await scheduler.advance(60000);
  assert.equal(runs.get(waiting.runId).status, 'Succeeded');
  assert.ok(!JSON.stringify(store.state).includes('invented-secret-token'), 'still not in state after the resume');
});

// A secure Workflow action waiting on its child never stores the child's answer.
test('a secure child flow answer is never written to state while the parent waits or after it resumes', async (t) => {
  const flows = {
    [FLOW]: {
      triggers: manual,
      actions: {
        child: {
          type: 'Workflow',
          runtimeConfiguration: { secureData: { properties: ['outputs'] } },
          inputs: { host: { workflowReferenceName: CHILD }, body: {} },
        },
        done: reply('child', {}),
      },
    },
    [CHILD]: {
      triggers: manual,
      actions: {
        pause: { type: 'Wait', inputs: { interval: { count: 1, unit: 'Minute' } } },
        done: reply('pause', { token: 'invented-child-token' }),
      },
    },
  };
  const { runs, scheduler, store, start } = await unit(t, flows);
  const answer = await start(FLOW);
  assert.equal(runs.get(answer.runId).wait.secure, true);
  await scheduler.advance(60000);
  assert.equal(runs.get(answer.runId).status, 'Succeeded');
  assert.deepEqual(runs.get(answer.runId).journal.child, { status: 'Succeeded', secure: true });
  assert.ok(!JSON.stringify(store.state).includes('invented-child-token'));
});

test('a retry policy retries an http provider answering 503 twice and journals the three attempts', async (t) => {
  let calls = 0;
  const server = http.createServer((req, res) => {
    calls++;
    res.writeHead(calls < 3 ? 503 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ calls }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(() => new Promise((resolve) => server.close(resolve)));
  const uri = `http://127.0.0.1:${server.address().port}/invented`;
  const flows = {
    [FLOW]: {
      triggers: manual,
      actions: {
        call: {
          type: 'Http',
          inputs: { method: 'GET', uri, retryPolicy: { type: 'fixed', count: 3, interval: 'PT10S' } },
        },
        done: reply('call', "@body('call')"),
      },
    },
  };
  const { runs, scheduler, start } = await unit(t, flows);
  let retry = whenScheduled(scheduler, 'connector-retry');
  const pending = start(FLOW);
  // Each 503 queues a PT10S retry pause on the manual scheduler (never a real sleep): advance once it is queued.
  for (let i = 0; i < 2; i++) {
    await retry;
    retry = whenScheduled(scheduler, 'connector-retry');
    await scheduler.advance(10000);
  }
  const answer = await pending;
  assert.deepEqual(answer.body, { calls: 3 });
  const [run] = runs.list({ processId: FLOW });
  assert.equal(run.status, 'Succeeded');
  assert.deepEqual(runs.get(run.id).journal.call.attempts, [
    { attempt: 1, statusCode: 503 },
    { attempt: 2, statusCode: 503 },
    { attempt: 3, statusCode: 200 },
  ]);
});

test('a retry policy on a built-in action is a 400 InvalidRequest and an invalid policy is refused', async (t) => {
  const flows = {
    [FLOW]: {
      triggers: manual,
      actions: {
        make: { type: 'Compose', inputs: { retryPolicy: { type: 'fixed', count: 1, interval: 'PT1S' } } },
        done: reply('make', {}),
      },
    },
    [CHILD]: {
      triggers: manual,
      actions: {
        call: {
          type: 'Http',
          inputs: {
            method: 'GET',
            uri: 'http://127.0.0.1:9/',
            retryPolicy: { type: 'fixed', count: 9, interval: 'PT1S' },
          },
        },
        done: reply('call', {}),
      },
    },
  };
  const { start } = await unit(t, flows);
  await assert.rejects(start(FLOW), {
    status: 400,
    code: 'InvalidRequest',
    message: /not allowed on built-in action make/,
  });
  await assert.rejects(start(CHILD), {
    status: 400,
    code: 'InvalidRequest',
    message: /count must be an integer from 1 to 4/,
  });
});

test('a Workflow action runs the child flow as its own run and a recursive child stops at depth 16', async (t) => {
  const child = {
    type: 'Workflow',
    inputs: { host: { workflowReferenceName: CHILD }, body: { name: "@triggerBody()?['name']" } },
  };
  const flows = {
    [FLOW]: { triggers: manual, actions: { child, done: reply('child', "@body('child')") } },
    [CHILD]: {
      triggers: manual,
      actions: {
        done: { type: 'Response', inputs: { statusCode: 200, body: { greeting: "Hello @{triggerBody()?['name']}" } } },
      },
    },
  };
  const { runs, start } = await unit(t, flows);
  const answer = await start(FLOW, { name: 'Invented' });
  assert.deepEqual(answer.body, { greeting: 'Hello Invented' });
  assert.deepEqual(
    runs
      .list()
      .map((run) => [run.processId, run.triggertype, run.status])
      .sort(),
    [
      [FLOW, 'Test', 'Succeeded'],
      [CHILD, 'ChildFlow', 'Succeeded'],
    ].sort(),
  );

  const recursive = {
    [FLOW]: {
      triggers: manual,
      actions: {
        child: { type: 'Workflow', inputs: { host: { workflowReferenceName: FLOW }, body: {} } },
        done: reply('child', "@outputs('child')", ['Succeeded', 'Failed']),
      },
    },
  };
  const deep = await unit(t, recursive);
  const result = await deep.start(FLOW);
  assert.match(JSON.stringify(result.body), /ChildFlowDepthExceeded/);
  assert.equal(deep.runs.list().length, 17, 'the top run and sixteen nested child runs');
});

// The parent waits on its waiting child (wait kind child, ownership recorded) and the child's completion resumes it.
test('a child flow that waits suspends its parent, is never cancelled, and its completion resumes the parent', async (t) => {
  const flows = {
    [FLOW]: {
      triggers: manual,
      actions: {
        child: { type: 'Workflow', inputs: { host: { workflowReferenceName: CHILD }, body: {} } },
        done: reply('child', "@body('child')"),
      },
    },
    [CHILD]: {
      triggers: manual,
      actions: {
        pause: { type: 'Wait', inputs: { interval: { count: 1, unit: 'Minute' } } },
        done: reply('pause', { from: 'child' }),
      },
    },
  };
  const { runs, scheduler, store, start } = await unit(t, flows);
  const answer = await start(FLOW);
  assert.equal(answer.status, 'Waiting');
  const [child] = runs.list({ processId: CHILD });
  assert.equal(child.status, 'Waiting', 'the child is not cancelled');
  assert.deepEqual(
    [runs.get(answer.runId).wait.kind, runs.get(answer.runId).wait.id, runs.get(answer.runId).wait.actionPath],
    ['child', child.id, 'child'],
  );
  assert.deepEqual(store.state.simulator.flowRuns[child.id].parent, { runId: answer.runId, actionPath: 'child' });
  await scheduler.advance(60000);
  assert.equal(runs.get(child.id).status, 'Succeeded');
  assert.equal(runs.get(answer.runId).status, 'Succeeded');
  assert.deepEqual(runs.get(answer.runId).journal.child, {
    status: 'Succeeded',
    outputs: {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: { from: 'child' },
    },
  });
});

const asks = { http: { type: 'Request', kind: 'Http', inputs: { schema: {} } } };
const callChild = (done) => ({
  triggers: manual,
  actions: {
    child: { type: 'Workflow', inputs: { host: { workflowReferenceName: CHILD }, body: { from: 'parent' } } },
    done: reply('child', done, ['Succeeded', 'Failed']),
  },
});

// @test-kind observation: a hosted Power Automate environment, recorded 2026-12-22 as the replay case flow-definition/upstream-property-case#child:workflow, ran a child flow with an HTTP request trigger and gave its parent the header Content-Type 'text/plain; charset=utf-8' for a text body. The types of the other bodies are the recorded ones of a Response to an HTTP caller; the answers around a wait and of a child with a Button trigger follow the same rule. None of these is recorded for a child.
test('a child flow names the content type of its HTTP Response', async (t) => {
  const pause = { type: 'Wait', inputs: { interval: { count: 1, unit: 'Minute' } } },
    answers = (body, headers) => ({
      ...reply('start', body),
      inputs: { statusCode: 200, body, ...(headers ? { headers } : {}) },
    }),
    start = { type: 'Compose', inputs: 1 };
  const child = async (actions, triggers = asks) => {
    const {
      scheduler,
      runs,
      start: run,
    } = await unit(t, {
      [FLOW]: callChild("@outputs('child')"),
      [CHILD]: { triggers, actions },
    });
    const answer = await run(FLOW);
    if (answer.status !== 'Waiting') return answer.body;
    await scheduler.advance(60000);
    return runs.get(answer.runId).journal.child.outputs;
  };
  const text = { statusCode: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'ran' };
  assert.deepEqual(await child({ start, done: answers('ran') }), text, 'at once');
  assert.deepEqual(
    await child({ start, done: answers('ran'), pause: { ...pause, runAfter: { done: ['Succeeded'] } } }),
    text,
  );
  assert.deepEqual(await child({ start: pause, done: answers('ran') }), text, 'after a wait');
  const json = await child({ start, done: answers('@triggerBody()') });
  assert.deepEqual(json.headers, { 'Content-Type': 'application/json; charset=utf-8' });
  assert.deepEqual(json.body, { from: 'parent' });
  assert.deepEqual((await child({ start, done: answers('a,b', { 'content-type': 'text/csv' }) })).headers, {
    'content-type': 'text/csv',
  });
  // With a Button trigger the kind of the Response decides, also inside a condition.
  const http = { ...answers('ran'), kind: 'Http' };
  assert.deepEqual(await child({ start, done: http }, manual), text, 'an HTTP Response after a Button trigger');
  const branch = { done: { ...http, runAfter: {} } },
    condition = { type: 'If', expression: { equals: [1, 1] }, runAfter: { start: ['Succeeded'] }, actions: {} };
  assert.deepEqual(await child({ start, choice: { ...condition, actions: branch } }, manual), text, 'in a condition');
});

// @test-kind observation: parent and child flows in a hosted Power Automate environment, recorded 2026-12-24, two runs: "Respond to a Power App or flow" answers the parent as a Response of the kind Http does, and an empty body leaves no body. The Content-Length and x-ms-* headers that the parent also got are not simulated.
test('a parent reads the same answer from a Power App Response as from an HTTP one', async (t) => {
  const answered = async (inputs, kind) => {
    const { start } = await unit(t, {
      [FLOW]: callChild("@outputs('child')"),
      [CHILD]: {
        triggers: manual,
        actions: { done: { type: 'Response', kind, inputs: { statusCode: 200, ...inputs } } },
      },
    });
    return (await start(FLOW)).body;
  };
  const json = { 'Content-Type': 'application/json; charset=utf-8' },
    text = { 'Content-Type': 'text/plain; charset=utf-8' },
    image = { '$content-type': 'image/png', $content: 'iVBORw0KGgo=' };
  for (const kind of ['PowerApp', 'Http']) {
    for (const [inputs, headers] of [
      [{ body: { a: 1 } }, json],
      [{ body: {} }, json],
      [{ body: 5 }, json],
      [{ body: false }, json],
      [{ body: [] }, json],
      [{ body: 'ran' }, text],
      [{ body: image }, { 'Content-Type': 'image/png' }],
    ])
      assert.deepEqual(await answered(inputs, kind), { statusCode: 200, headers, body: inputs.body });
    assert.deepEqual(await answered({ body: '' }, kind), { statusCode: 200, headers: text });
    for (const inputs of [{}, { body: null }])
      assert.deepEqual(await answered(inputs, kind), { statusCode: 200, headers: {} });
    // The flow's own headers come first and keep their letter case.
    const own = await answered({ body: 'ran', headers: { 'x-Invented': '1' } }, kind);
    assert.deepEqual(Object.entries(own.headers), [['x-Invented', '1'], ...Object.entries(text)]);
    const typed = { 'content-type': 'text/invented' };
    assert.deepEqual((await answered({ body: 'ran', headers: typed }, kind)).headers, typed);
  }
});

// @test-kind contract: a child flow starts with a Button or an HTTP request trigger; Mirage refuses every other trigger, which no recording shows as a child.
test('a child flow with a trigger of another kind does not run', async (t) => {
  const { start, runs } = await unit(t, {
    [FLOW]: callChild("@actions('child')"),
    [CHILD]: {
      triggers: { daily: { type: 'Recurrence', recurrence: { frequency: 'Day', interval: 1 } } },
      actions: { done: { type: 'Response', inputs: { statusCode: 200, body: 'ran' } } },
    },
  });
  const { body } = await start(FLOW);
  assert.deepEqual([body.status, body.outputs.error.code], ['Failed', 'ChildFlowTriggerUnsupported']);
  assert.equal(runs.list({ processId: CHILD }).length, 0);
});

// @test-kind observation+security: child flows in a hosted Power Automate environment whose HTTP trigger names its callers (Tenant, User with the caller's own id, User with another id), recorded 2026-12-24, two runs: the parent's call succeeds in all three. The restriction is for calls of the trigger URL, and the call of a parent is none; flow-http-trigger-callers.test.mjs holds the refusals of the URL.
test('a trigger that names its callers does not refuse the call of a parent flow', async (t) => {
  for (const callers of [
    { triggerAuthenticationType: 'Tenant' },
    { triggerAuthenticationType: 'User', triggerAllowedUsers: CLIENT },
    { triggerAuthenticationType: 'User', triggerAllowedUsers: '11111111-2222-4333-8444-555555555555' },
  ]) {
    const { start } = await unit(t, {
      [FLOW]: callChild("@actions('child')"),
      [CHILD]: {
        triggers: { http: { ...asks.http, inputs: { schema: {}, ...callers } } },
        actions: { done: { type: 'Response', inputs: { statusCode: 200, body: 'ran' } } },
      },
    });
    const { body } = await start(FLOW);
    assert.deepEqual([body.status, body.outputs.statusCode, body.outputs.body], ['Succeeded', 200, 'ran']);
  }
});

// @test-kind observation: child flows that end without a Response, in a hosted Power Automate environment, called by an action with the retry policy none, recorded 2026-12-24, two runs: the Response is not taken, or an action before it fails, at once or after a wait. A child that Terminate ends follows them.
test('a child flow that ends without a Response answers its parent 502 NoResponse', async (t) => {
  const pause = { type: 'Wait', inputs: { interval: { count: 1, unit: 'Minute' } } },
    never = { type: 'Response', inputs: { statusCode: 200, body: 'never' } },
    bad = { type: 'Compose', inputs: "@int('x')" },
    after = (action, name) => ({ ...action, runAfter: { [name]: ['Succeeded'] } }),
    choice = { type: 'If', expression: { equals: [1, 2] }, actions: { never } };
  const once = callChild("@actions('child')");
  once.actions.child.inputs.retryPolicy = { type: 'none' };
  for (const [name, actions] of Object.entries({
    'not taken': { choice },
    'failed before': { bad, never: after(never, 'bad') },
    'not taken after a wait': { pause, choice: after(choice, 'pause') },
    'failed after a wait': { pause, bad: after(bad, 'pause'), never: after(never, 'bad') },
    terminated: { stop: { type: 'Terminate', inputs: { runStatus: 'Failed' } }, never: after(never, 'stop') },
  })) {
    const { scheduler, start, runs } = await unit(t, { [FLOW]: once, [CHILD]: { triggers: asks, actions } });
    const { runId, status, body } = await start(FLOW);
    await scheduler.advance(60000);
    const [child] = runs.list({ processId: CHILD }),
      outputs = status === 'Waiting' ? runs.get(runId).journal.child.outputs : body.outputs;
    assert.equal(child.status, 'Failed', name);
    assert.equal(status === 'Waiting' ? runs.get(runId).journal.child.status : body.status, 'Failed', name);
    if (status !== 'Waiting') assert.equal(body.code, 'BadGateway', name);
    assert.deepEqual(
      [outputs.statusCode, outputs.body],
      [
        502,
        {
          error: {
            code: 'NoResponse',
            message: `The server did not receive a response from an upstream server. Request tracking id '${child.id}'.`,
          },
        },
      ],
      name,
    );
  }
  // A failure after the Response stays in the run of the child.
  const { start, runs } = await unit(t, {
    [FLOW]: once,
    [CHILD]: {
      triggers: asks,
      actions: { sent: { ...never, inputs: { statusCode: 200, body: 'sent' } }, bad: after(bad, 'sent') },
    },
  });
  const { body } = await start(FLOW);
  assert.deepEqual([body.status, body.outputs.statusCode, body.outputs.body], ['Succeeded', 200, 'sent']);
  assert.equal(runs.list({ processId: CHILD })[0].status, 'Failed');
});

// A cancelled parent is left alone when its child completes.
test('a parent cancelled while its child waits is not resumed by the child', async (t) => {
  const flows = {
    [FLOW]: {
      triggers: manual,
      actions: {
        child: { type: 'Workflow', inputs: { host: { workflowReferenceName: CHILD }, body: {} } },
        done: reply('child', {}),
      },
    },
    [CHILD]: {
      triggers: manual,
      actions: {
        pause: { type: 'Wait', inputs: { interval: { count: 1, unit: 'Minute' } } },
        done: reply('pause', {}),
      },
    },
  };
  const { runs, scheduler, notes, start } = await unit(t, flows);
  const answer = await start(FLOW);
  assert.equal(await runs.cancel(answer.runId), true);
  await scheduler.advance(60000);
  assert.deepEqual(
    [runs.get(answer.runId).status, runs.list({ processId: CHILD })[0].status],
    ['Cancelled', 'Succeeded'],
  );
  assert.ok(
    !notes.some((note) => note.code === 'FLOW_RUN_RESUME_FAILED'),
    JSON.stringify(notes.filter((n) => n.code === 'FLOW_RUN_RESUME_FAILED')),
  );
});

// An on-demand run keeps context.background across its resume.
test('an on-demand Button run with a Wait and no Response succeeds after the wait', async (t) => {
  const flows = {
    [FLOW]: {
      triggers: manual,
      actions: {
        pause: { type: 'Wait', inputs: { interval: { count: 1, unit: 'Minute' } } },
        note: { type: 'Compose', runAfter: { pause: ['Succeeded'] }, inputs: 'done' },
      },
    },
  };
  const { runs, scheduler, start } = await unit(t, flows);
  const answer = await start(FLOW, {}, { background: true });
  assert.equal(answer.status, 'Waiting');
  await scheduler.advance(60000);
  assert.equal(runs.get(answer.runId).status, 'Succeeded');
});

// A wait inside a loop suspends with the iteration's journal key; the child's completion resumes the parent there.
test('a child flow that waits inside a parent loop suspends the parent at that iteration and its completion resumes it', async (t) => {
  const flows = {
    [FLOW]: {
      triggers: manual,
      actions: {
        each: {
          type: 'Foreach',
          foreach: [1],
          actions: { child: { type: 'Workflow', inputs: { host: { workflowReferenceName: CHILD }, body: {} } } },
        },
        done: reply('each', "@outputs('child')", ['Succeeded', 'Failed']),
      },
    },
    [CHILD]: {
      triggers: manual,
      actions: {
        pause: { type: 'Wait', inputs: { interval: { count: 1, unit: 'Minute' } } },
        done: reply('pause', {}),
      },
    },
  };
  const { runs, scheduler, start } = await unit(t, flows);
  const answer = await start(FLOW);
  assert.equal(answer.status, 'Waiting');
  assert.equal(answer.suspended.actionPath, 'each/child');
  await scheduler.advance(60000);
  assert.equal(runs.list({ processId: CHILD })[0].status, 'Succeeded');
  assert.equal(runs.get(answer.runId).status, 'Succeeded');
});

test('without a run store a waiting action keeps answering 501 FlowSuspendNotWired', async (_t) => {
  const store = await new DataStore({ state: emptyState() }).init();
  const connectors = createConnectorRuntime({ store });
  assert.equal(flowRunsOf(store), null);
  const definition = {
    triggers: manual,
    actions: { approve, done: reply('approve', "@outputs('approve')", ['Failed']) },
  };
  const answer = await runTrackedFlow({ runs: null, processId: FLOW, definition, input: {}, store, connectors });
  assert.equal(answer.body.error.code, 'FlowSuspendNotWired');
  assert.deepEqual(store.state.simulator?.approvals ?? {}, {}, 'no approval was recorded');
});

// ---- Standalone runtime: ExecuteWorkflow -> Waiting -> /_sim/api/flow-waits -> Succeeded; CancelAllCloudFlowRuns

async function standalone(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'flow-run-lifecycle-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const solution = path.join(root, 'solution');
  const definition = {
    properties: {
      definition: {
        triggers: {
          row: {
            type: 'OpenApiConnectionWebhook',
            inputs: {
              host: { apiId: '/apis/shared_commondataserviceforapps', operationId: 'SubscribeWebhookTrigger' },
              parameters: {
                'subscriptionRequest/message': 3,
                'subscriptionRequest/entityname': 'x_item',
                'subscriptionRequest/scope': 4,
              },
            },
          },
        },
        actions: {
          approve,
          outcome: { type: 'Compose', runAfter: { approve: ['Succeeded'] }, inputs: "@body('approve')?['outcome']" },
        },
      },
    },
  };
  const files = {
    'Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>InventedFlowRuns</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    'Entities/x_item/Entity.xml':
      '<Entity><Name>x_item</Name><EntityInfo><entity Name="x_item"><EntitySetName>x_items</EntitySetName><PrimaryIdAttribute>x_itemid</PrimaryIdAttribute><PrimaryNameAttribute>x_name</PrimaryNameAttribute><attributes><attribute PhysicalName="x_itemid"><Name>x_itemid</Name><Type>primarykey</Type></attribute><attribute PhysicalName="x_name"><Name>x_name</Name><Type>nvarchar</Type><displaynames><displayname description="Name" languagecode="1033"/></displaynames></attribute></attributes></entity></EntityInfo></Entity>',
    'Workflows/approval.json': JSON.stringify(definition),
    'Workflows/approval.json.data.xml': `<Workflow WorkflowId="${FLOW}" Name="Invented approval flow"><OnDemand>1</OnDemand><PrimaryEntity>x_item</PrimaryEntity><StateCode>1</StateCode></Workflow>`,
  };
  for (const [relative, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(solution, relative)), { recursive: true });
    await fs.writeFile(path.join(solution, relative), content);
  }
  const profile = {
    userId: '77777777-7777-4777-8777-0000000000f4',
    evidence: 'Invented flow owner',
    grants: [{ entity: 'x_item', operations: ['read'] }],
  };
  const pack = {
    id: 'invented-flow-runs',
    name: 'Invented',
    description: 'Invented flow identity',
    matches: () => true,
    presets: () => ({}),
    flowIdentities: { [FLOW]: profile },
  };
  const sim = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    solutionRoots: [solution],
    projectRoot: root,
    packs: [pack],
    port: 0,
    watch: false,
    simulation: { level: 'dry-run' },
    dataverse: { enabled: true, tls: false, tds: { enabled: false } },
  });
  ownedFixture(t).add(() => sim.close());
  const json = async (response, status) => {
    const text = await response.text();
    assert.equal(response.status, status, text);
    return text ? JSON.parse(text) : null;
  };
  const registration = await json(
    await fetch(sim.url + '/_sim/api/dataverse/applications', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': sim.csrf },
      body: JSON.stringify({ appId: CLIENT, displayName: 'Invented client', roles: ['System Administrator'] }),
    }),
    201,
  );
  const token = await json(
    await fetch(sim.dataverse.authority + '/oauth2/v2.0/token', {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: CLIENT,
        client_secret: registration.secret,
        scope: sim.dataverse.origin + '/.default',
      }),
    }),
    200,
  );
  const api = (method, suffix, body) =>
    fetch(sim.dataverse.origin + '/api/data/v9.2' + suffix, {
      method,
      headers: {
        authorization: `Bearer ${token.access_token}`,
        ...(body ? { 'content-type': 'application/json', prefer: 'return=representation' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const simApi = (method, suffix, body) =>
    fetch(sim.url + '/_sim/api' + suffix, {
      method,
      headers: { 'x-sim-csrf': sim.csrf, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const item = await json(await api('POST', '/x_items', { x_name: 'Invented item' }), 201);
  await sim.settle();
  const copies = workOf(sim.store).stateCopies;
  await json(
    await api('POST', `/workflows(${FLOW})/Microsoft.Dynamics.CRM.ExecuteWorkflow`, { EntityId: item.x_itemid }),
    200,
  );
  // The ExecuteWorkflow job runs on the runtime scheduler: settle() returns once it ran and its run suspended.
  await sim.settle();
  const waits = await json(await simApi('GET', '/flow-waits'), 200);
  assert.equal(waits.length, 1, JSON.stringify(waits));
  return { sim, json, api, simApi, wait: waits[0], startCopies: workOf(sim.store).stateCopies - copies };
}

test('standalone: ExecuteWorkflow waits for an approval, the flow-waits answer resumes it and the run succeeds', async (t) => {
  const { sim, json, simApi, wait } = await standalone(t);
  assert.equal(wait.kind, 'approval');
  assert.equal((await json(await simApi('GET', `/flow-runs/${wait.runId}`), 200)).status, 'Waiting');
  const answered = await json(
    await simApi('POST', `/flow-waits/${wait.id}`, {
      outcome: 'Approve',
      responder: 'approver@example.test',
      comments: 'Invented',
    }),
    202,
  );
  assert.equal(answered.outcome, 'Approve');
  // The answer resumes the run on the runtime scheduler (202 Accepted): settle() returns once it finished.
  await sim.settle();
  const run = await json(await simApi('GET', `/flow-runs/${wait.runId}`), 200);
  assert.equal(run.status, 'Succeeded', JSON.stringify(run));
  assert.equal(run.journal.approve.outputs.body.outcome, 'Approve');
  assert.equal(run.journal.approve.outputs.body.responses[0].comments, 'Invented');
});

// @test-kind contract: Paqvilo's own cost of a flow run: it does not grow with the rows it does not touch. Counted, never timed.
test('standalone: a run that ExecuteWorkflow starts, its approval and its resume copy no state', async (t) => {
  const { sim, json, simApi, wait, startCopies } = await standalone(t);
  assert.equal(startCopies, 0, 'ExecuteWorkflow and the run up to its wait');
  const before = workOf(sim.store).stateCopies;
  await json(
    await simApi('POST', `/flow-waits/${wait.id}`, { outcome: 'Approve', responder: 'approver@example.test' }),
    202,
  );
  await sim.settle();
  assert.equal((await json(await simApi('GET', `/flow-runs/${wait.runId}`), 200)).status, 'Succeeded');
  assert.equal(workOf(sim.store).stateCopies, before, 'the answer and the resumed run');
});

test('standalone: CancelAllCloudFlowRuns cancels the waiting run and removes its wait', async (t) => {
  const { json, api, simApi, wait } = await standalone(t);
  const cancelled = await api('POST', `/workflows(${FLOW})/Microsoft.Dynamics.CRM.CancelAllCloudFlowRuns`, {});
  assert.equal(cancelled.status, 204, await cancelled.clone().text());
  assert.equal((await json(await simApi('GET', `/flow-runs/${wait.runId}`), 200)).status, 'Cancelled');
  assert.deepEqual(await json(await simApi('GET', '/flow-waits'), 200), []);
  const late = await simApi('POST', `/flow-waits/${wait.id}`, { outcome: 'Approve' });
  assert.equal(late.status, 404, 'a cancelled run has no wait to answer');
});

test('a child flow filtered by its trigger condition creates no child history or fabricated Response', async (t) => {
  const flows = {
    [FLOW]: {
      triggers: manual,
      actions: {
        Child: { type: 'Workflow', inputs: { host: { workflowReferenceName: CHILD }, body: {} } },
        Rejected: {
          type: 'Response',
          runAfter: { Child: ['Failed'] },
          inputs: { statusCode: 409, body: "@outputs('Child')" },
        },
      },
    },
    [CHILD]: {
      triggers: { manual: { type: 'Request', kind: 'Button', conditions: [{ expression: '@false' }] } },
      actions: { Reply: { type: 'Response', inputs: { body: 'must not answer' } } },
    },
  };
  const { runs, start } = await unit(t, flows);
  const result = await start(FLOW);
  assert.equal(result.status, 409);
  assert.equal(result.body.error.code, 'ChildFlowNotStarted');
  assert.equal(runs.list({ processId: CHILD }).length, 0);
});
