// @test-kind contract: the run history of Mirage names the action that failed a run (mirage/docs/operations.md, "Flow runs, waits and approvals"); the invented flows assert the local report, no hosted answer
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { createFlowRunStore } from '../lib/flow-runs.mjs';
import { runTrackedFlow } from '../lib/flow-runtime.mjs';

const FLOW = '77777777-7777-4777-8777-0000000000d1';
const manual = { manual: { type: 'Request', kind: 'Button', inputs: { schema: { type: 'object' } } } };
const call = (fail, runAfter = {}) => ({
  type: 'OpenApiConnection',
  runAfter,
  inputs: { host: { apiId: '/apis/x_api', operationId: 'Op' }, parameters: { fail } },
});
const compose = (inputs, runAfter = {}) => ({ type: 'Compose', runAfter, inputs });
const REFUSED = { type: 'OpenApiConnection', status: 'Failed', code: 'ActionFailed', statusCode: 409 };
const refused = (action, rest = {}) => ({
  action,
  ...REFUSED,
  message: 'The action answered status 409.',
  ...rest,
});

/** Runs the actions once and answers the run as the history reports it, with what the caller got. */
async function runOf(actions, { steps = {}, triggers = manual, context = { background: true } } = {}) {
  const store = await new DataStore({ state: emptyState() }).init();
  const Op = ({ parameters: { fail } }) => {
    const answer = { statusCode: fail === true ? 409 : 200, body: {} };
    return fail === 'later' ? new Promise((resolve) => setImmediate(resolve, answer)) : answer;
  };
  const connectors = createConnectorRuntime({
    store,
    packs: [{ id: 'invented', connectors: { x_api: { operations: { Op } } } }],
  });
  const runs = createFlowRunStore({ store });
  const answer = await runTrackedFlow({
    runs,
    processId: FLOW,
    definition: { triggers, actions },
    input: {},
    steps,
    store,
    connectors,
    context,
  }).catch((error) => ({ error }));
  const [listed] = runs.list();
  const { journal, ...read } = runs.get(listed.id);
  assert.deepEqual(read, listed, 'the list and the single read report the same failure');
  return { ...listed, answer };
}

test('a failed run names its failed action and keeps the recorded error code and message', async () => {
  const run = await runOf({ First: compose('fine'), Call: call(true, { First: ['Succeeded'] }) });
  assert.deepEqual(
    [run.status, run.errorCode, run.errorMessage],
    ['Failed', 'ActionFailed', 'An action failed. No dependent actions succeeded.'],
  );
  assert.deepEqual(run.failedAction, refused('Call'));
  assert.deepEqual(run.answer.error.failedAction, run.failedAction);
});

test('the failed action has its path through scopes, branches and the turn of a loop', async () => {
  const branch = (expression) => ({
    type: 'If',
    expression,
    actions: { Yes: call(true) },
    else: { actions: { No: call(true) } },
  });
  const nested = await runOf({ Try: { type: 'Scope', actions: { Check: branch('@equals(1, 2)') } } });
  assert.deepEqual(nested.failedAction, refused('Try/Check/else/No'));
  const choice = await runOf({
    Pick: { type: 'Switch', expression: 'b', cases: { Second: { case: 'b', actions: { Call: call(true) } } } },
  });
  assert.deepEqual(choice.failedAction, refused('Pick/case:Second/Call'));
  const loop = await runOf({
    Each: { type: 'Foreach', foreach: '@createArray(1, 2, 3)', actions: { Call: call('@equals(item(), 2)') } },
  });
  assert.deepEqual(loop.failedAction, refused('Each/Call', { iteration: 'Each/Call#2' }));
});

test('an action that timed out or whose expression failed is named with its error code', async () => {
  const late = await runOf(
    { Call: call(false), Next: compose('never', { Call: ['Succeeded'] }) },
    {
      steps: {
        Call: {
          mode: 'mock',
          status: 'TimedOut',
          outputs: { error: { code: 'ActionTimedOut', message: 'The action timed out.' } },
        },
      },
    },
  );
  assert.deepEqual([late.failedAction.action, late.failedAction.status], ['Call', 'TimedOut']);
  const expression = await runOf({ Sum: compose("@add('x', 1)") });
  assert.deepEqual([expression.failedAction.action, expression.failedAction.code], ['Sum', 'InvalidTemplate']);
  assert.match(expression.failedAction.message, /add/);
});

test('a failure that an error handler resolved is not the failed action of the run', async () => {
  const handled = {
    Try: { type: 'Scope', actions: { Call: call(true) } },
    Catch: compose('handled', { Try: ['Failed'] }),
  };
  assert.equal((await runOf(handled)).failedAction, null);
  // The handled failure ends after the one that fails the run.
  const both = await runOf({
    Broken: call(true),
    Later: compose('x'),
    Try: { type: 'Scope', runAfter: { Later: ['Succeeded'] }, actions: { Call: call(true) } },
    Catch: compose('handled', { Try: ['Failed'] }),
  });
  assert.deepEqual([both.status, both.failedAction], ['Failed', refused('Broken')]);
});

test('a scope that ends after a parallel branch failed does not hide the failed actions', async () => {
  const run = await runOf({
    Try: { type: 'Scope', actions: { Call: call(true), Slow: call('later') } },
    Other: call(true),
  });
  // Other is the last action that failed; the scope, which ends after it, failed through Call and is not named for it.
  assert.deepEqual([run.status, run.failedAction], ['Failed', refused('Other')]);
});

test('Terminate, a failure after the Response and a run without its Response name the action too', async () => {
  const stopped = await runOf({
    Stop: { type: 'Terminate', inputs: { runStatus: 'Failed', runError: { code: 'X', message: 'Invented stop.' } } },
  });
  assert.deepEqual(
    [stopped.errorCode, stopped.errorMessage, stopped.failedAction.action, stopped.failedAction.message],
    ['LocalFlowTerminated', 'Invented stop.', 'Stop', 'Invented stop.'],
  );
  const triggers = { manual: { type: 'Request', kind: 'Http', inputs: { schema: { type: 'object' } } } };
  const respond = (runAfter) => ({ type: 'Response', runAfter, inputs: { statusCode: 200, body: 'ok' } });
  const after = await runOf({ Answer: respond({}), Call: call(true, { Answer: ['Succeeded'] }) }, { triggers });
  assert.deepEqual([after.answer.status, after.status, after.failedAction], [200, 'Failed', refused('Call')]);
  const powerPages = { manual: { type: 'Request', kind: 'powerpages', inputs: { schema: { type: 'object' } } } };
  const none = await runOf(
    { Call: call(true), Answer: respond({ Call: ['Succeeded'] }) },
    { triggers: powerPages, context: {} },
  );
  assert.deepEqual([none.errorCode, none.failedAction], ['LocalFlowFailed', refused('Call')]);
});

// @test-kind security: the error text of a run with secured data never enters its history entry
test('a run with secured data names the failed action without its message', async () => {
  const secured = { ...call(false), runtimeConfiguration: { secureData: { properties: ['outputs'] } } };
  const run = await runOf({ Secured: secured, Hidden: compose("@int('invented-secret')", { Secured: ['Succeeded'] }) });
  assert.deepEqual([run.failedAction.action, run.failedAction.message], ['Hidden', null]);
  assert.doesNotMatch(JSON.stringify(run.failedAction), /invented-secret/);
});
