// @test-kind contract: Paqvilo's own replay of loops that wait, its state limit and its condition operands, on invented flows.
// Until loops (status per iteration, limits across a wait), Wait times, null and exact numbers in conditions, concat() of
// null and the cost of the run state limit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createScheduler, fixedClock, sequentialIds } from '../lib/runtime-clock.mjs';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { createHostFlowRuns } from '../lib/flow-runs.mjs';
import { parseExactJson } from '../lib/exact-numeric.mjs';
import {
  evaluateFlowTriggerConditions,
  executeFlowDefinition,
  inspectFlowDefinition,
  runTrackedFlow,
} from '../lib/flow-runtime.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';

const FLOW = '77777777-7777-4777-8777-0000000000f1',
  CHILD = '77777777-7777-4777-8777-0000000000f2',
  MINUTE = 60_000,
  HOUR = 60 * MINUTE;
const daily = { daily: { type: 'Recurrence', recurrence: { frequency: 'Day', interval: 1 } } };
const manual = { manual: { type: 'Request', kind: 'Button', inputs: { schema: { type: 'object' } } } };
const flow = (actions) => ({ triggers: daily, actions });
const after = (name, ...statuses) => ({ [name]: statuses.length ? statuses : ['Succeeded'] });
const wait = (inputs, runAfter = {}) => ({ type: 'Wait', runAfter, inputs });
const minutes = (count, runAfter) => wait({ interval: { count, unit: 'Minute' } }, runAfter);
const counter = (name = 'n') => ({
  type: 'InitializeVariable',
  runAfter: {},
  inputs: { variables: [{ name, type: 'integer', value: 0 }] },
});
const increment = (runAfter = {}, name = 'n') => ({
  type: 'IncrementVariable',
  runAfter,
  inputs: { name, value: 1 },
});
const note = (value, runAfter) => ({
  type: 'OpenApiConnection',
  runAfter,
  inputs: {
    host: { apiId: '/providers/Microsoft.PowerApps/apis/x_notes', operationId: 'Note' },
    parameters: { value },
  },
});

async function unit(t, flows, { start = '2026-01-01T00:00:00.000Z' } = {}) {
  const clock = fixedClock(Date.parse(start)),
    noted = [],
    store = await new DataStore({ state: emptyState(), clock, ids: sequentialIds() }).init();
  const scheduler = createScheduler({ clock, manual: true });
  ownedFixture(t).add(() => scheduler.close());
  const pack = {
    id: 'x-notes',
    connectors: {
      x_notes: {
        operations: {
          Note: async ({ parameters }) => {
            noted.push(parameters.value);
            return { statusCode: 200, body: {} };
          },
        },
      },
    },
  };
  const connectors = createConnectorRuntime({ store, scheduler, clock, packs: [pack] });
  const flowOf = (id) => (flows[id] ? { definition: flows[id], mode: 'exported', connectors } : null);
  const runs = createHostFlowRuns({ store, clock, scheduler, approvals: connectors.approvals, flowOf });
  runs.attach({});
  ownedFixture(t).add(() => runs.close());
  const begin = () =>
    runTrackedFlow({
      runs,
      flowOf,
      processId: FLOW,
      trigger: 'Test',
      definition: flows[FLOW],
      input: {},
      store,
      connectors,
    });
  return { runs, clock, scheduler, connectors, noted, store, begin };
}
const execute = async (actions, options = {}) => {
  const store = await new DataStore({ state: emptyState(), clock: fixedClock(), ids: sequentialIds() }).init();
  return executeFlowDefinition({ definition: flow(actions), input: {}, store, ...options });
};

const summary = { status: "@actions('Loop')['status']", n: "@variables('n')" };
const until = (actions, limit, expression = "@equals(variables('n'), 99)") => ({
  type: 'Until',
  runAfter: after('Init'),
  expression,
  limit,
  actions,
});
const bodies = [
  ['a wait that ends the iteration', { Step: increment(), Pause: minutes(20, after('Step')) }],
  ['a wait that starts the iteration', { Pause: minutes(20), Step: increment(after('Pause')) }],
];
for (const [where, actions] of bodies)
  test(`an Until timeout counts the time of ${where}`, async (t) => {
    const { runs, scheduler, noted, begin } = await unit(t, {
      [FLOW]: flow({
        Init: counter(),
        Loop: until(actions, { count: 60, timeout: 'PT1H' }),
        Tell: note(summary, after('Loop', 'Succeeded', 'Failed', 'TimedOut')),
      }),
    });
    const { runId } = await begin();
    for (let step = 0; step < 5; step++) await scheduler.advance(20 * MINUTE);
    // Three waits of 20 minutes use up the hour.
    assert.equal(runs.get(runId).status, 'Succeeded', runs.get(runId).errorMessage);
    assert.deepEqual(noted, [{ status: 'Succeeded', n: 3 }]);
  });

test('an Until timeout inside a Foreach starts again for each item', async (t) => {
  const { runs, scheduler, noted, begin } = await unit(t, {
    [FLOW]: flow({
      Init: counter(),
      Each: {
        type: 'Foreach',
        runAfter: after('Init'),
        foreach: ['a', 'b'],
        operationOptions: 'Sequential',
        actions: {
          Loop: {
            ...until({ Step: increment(), Pause: minutes(20, after('Step')) }, { count: 60, timeout: 'PT30M' }),
            runAfter: {},
          },
          Tell: note({ item: '@item()', ...summary }, after('Loop', 'Succeeded', 'TimedOut')),
        },
      },
    }),
  });
  const { runId } = await begin();
  for (let step = 0; step < 6; step++) await scheduler.advance(20 * MINUTE);
  assert.equal(runs.get(runId).status, 'Succeeded', runs.get(runId).errorMessage);
  assert.deepEqual(noted, [
    { item: 'a', status: 'Succeeded', n: 2 },
    { item: 'b', status: 'Succeeded', n: 4 },
  ]);
});

test('an Until that waits on a child flow counts the time of the child', async (t) => {
  const { runs, scheduler, noted, begin } = await unit(t, {
    [FLOW]: flow({
      Init: counter(),
      Loop: until(
        {
          Step: increment(),
          Call: {
            type: 'Workflow',
            runAfter: after('Step'),
            inputs: { host: { workflowReferenceName: CHILD }, body: {} },
          },
        },
        { count: 60, timeout: 'PT1H' },
      ),
      Tell: note(summary, after('Loop', 'Succeeded', 'Failed', 'TimedOut')),
    }),
    [CHILD]: {
      triggers: manual,
      actions: {
        Pause: minutes(40),
        Reply: { type: 'Response', runAfter: after('Pause'), inputs: { statusCode: 200 } },
      },
    },
  });
  const { runId } = await begin();
  for (let step = 0; step < 3; step++) await scheduler.advance(40 * MINUTE);
  assert.equal(runs.get(runId).status, 'Succeeded', runs.get(runId).errorMessage);
  assert.deepEqual(noted, [{ status: 'Succeeded', n: 2 }]);
});

// Fails while n is below `fails`, in each iteration of the loop.
const attempt = (fails) => ({
  Step: increment(),
  Try: {
    type: 'If',
    runAfter: after('Step'),
    expression: { lessOrEquals: ["@variables('n')", fails] },
    actions: { Break: { type: 'Compose', runAfter: {}, inputs: "@int('none')" } },
  },
});
test('an Until takes the status of its last iteration', async () => {
  const run = (loop, rest = {}) =>
    execute({
      Init: counter(),
      Loop: loop,
      Tell: { type: 'Compose', runAfter: after('Loop', 'Succeeded', 'Failed', 'TimedOut'), inputs: summary },
      ...rest,
    });
  const told = async (loop) => {
    const { status, n } = (await run(loop)).actions.Tell.outputs;
    return [status, Number(n)];
  };
  assert.deepEqual(await told(until(attempt(2), { count: 5 }, "@equals(variables('n'), 3)")), ['Succeeded', 3]);
  assert.deepEqual(await told(until(attempt(2), { count: 4 })), ['Succeeded', 4]);
  assert.deepEqual(await told(until(attempt(9), { count: 5 }, "@equals(variables('n'), 3)")), ['Failed', 3]);
  assert.deepEqual(await told(until(attempt(9), { count: 2 })), ['Failed', 2]);
});

test('a retried Until iteration leaves the failure of another action as the failure of the run', async () => {
  const retried = until(attempt(1), { count: 5 }, "@equals(variables('n'), 2)");
  const recovered = await execute({ Init: counter(), Loop: retried });
  assert.equal(recovered.status, 'Succeeded');
  await assert.rejects(
    execute({
      Init: counter(),
      Other: { type: 'Compose', runAfter: after('Init'), inputs: "@int('other')" },
      Loop: { ...retried, runAfter: after('Other', 'Failed') },
      Last: { type: 'Compose', runAfter: after('Loop'), inputs: 'done' },
      Side: { type: 'Compose', runAfter: after('Other'), inputs: 'needs Other' },
    }),
    (error) => error.failedAction?.action === 'Other',
  );
  await assert.rejects(
    execute({ Init: counter(), Loop: until(attempt(9), { count: 2 }) }),
    (error) => error.failedAction?.action === 'Loop/Try/Break',
  );
});

const NOT_UTC =
  "The 'timestamp' value of the 'Wait' action 'until' inputs must be specified in UTC using the round-trip date/time pattern " +
  "(for example, '2015-10-22T10:00:00Z'). For details please review the Standard Date and Time Format Strings of the .Net " +
  'framework.';
// @test-kind observation: recorded 2026-12-22, two runs of a cloud flow with Delay until: only a time that ends in Z is taken; the action of any other text fails at run time, also for a past time.
test('a Wait until a time takes only a time in UTC that ends in Z', async (t) => {
  const begin = async (timestamp) => {
    const { runs, begin } = await unit(t, { [FLOW]: flow({ D: wait({ until: { timestamp } }) }) });
    const { runId } = await begin();
    return runs.get(runId);
  };
  assert.equal((await begin('2026-07-01T08:00:00Z')).wait.until, '2026-07-01T08:00:00.000Z');
  for (const timestamp of ['2026-07-01T08:00:00', '2026-07-01T08:00:00+02:00', '2026-07-01', '2020-07-01T08:00:00'])
    await assert.rejects(
      begin(timestamp),
      ({ message, failedAction }) => message.endsWith(NOT_UTC) && failedAction.code === 'BadRequest',
      timestamp,
    );
  await assert.rejects(
    begin('tomorrow'),
    ({ message, failedAction }) =>
      failedAction.code === 'InvalidTemplate' &&
      message.endsWith(
        "Unable to process template language expressions in action 'D' inputs at line '0' and column '0': 'The string " +
          "'tomorrow' was not recognized as a valid DateTime. There is an unknown word starting at index '0'.'.",
      ),
  );
});

// @test-kind observation: recorded 2026-12-22, two runs of a cloud flow with Delay until: a time without a zone or with an offset is refused.
test('a Wait until a time reads its timestamp the same in every zone of the machine', () => {
  // The zone of the process is read once, so each zone runs in a process of its own.
  const lib = (file) => JSON.stringify(new URL('../lib/' + file, import.meta.url).href);
  const script = `
    import { DataStore, emptyState } from ${lib('data.mjs')};
    import { createScheduler, fixedClock } from ${lib('runtime-clock.mjs')};
    import { createFlowRunStore } from ${lib('flow-runs.mjs')};
    import { runTrackedFlow } from ${lib('flow-runtime.mjs')};
    const clock = fixedClock(), scheduler = createScheduler({ clock, manual: true });
    const store = await new DataStore({ state: emptyState(), clock }).init();
    const runs = createFlowRunStore({ store, clock, scheduler }), due = [];
    for (const timestamp of ['2026-07-01T08:00:00', '2026-07-01T08:00:00Z', '2026-07-01T08:00:00+02:00']) {
      const definition = {
        triggers: { daily: { type: 'Recurrence', recurrence: { frequency: 'Day', interval: 1 } } },
        actions: { Pause: { type: 'Wait', runAfter: {}, inputs: { until: { timestamp } } } },
      };
      try {
        const { runId } = await runTrackedFlow({ runs, processId: '${FLOW}', definition, input: {}, store });
        due.push(runs.get(runId).wait.until);
      } catch (error) {
        due.push(error.failedAction.code);
      }
    }
    runs.close();
    scheduler.close();
    console.log(JSON.stringify(due));
  `;
  for (const TZ of ['America/New_York', 'Asia/Tokyo']) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: fileURLToPath(new URL('.', import.meta.url)),
      env: { ...process.env, TZ },
      encoding: 'utf8',
    });
    assert.deepEqual(
      JSON.parse(child.stdout || 'null'),
      ['BadRequest', '2026-07-01T08:00:00.000Z', 'BadRequest'],
      TZ + ' ' + child.stderr,
    );
  }
});

// @test-kind observation: recorded 2026-12-22, two runs of a cloud flow with Delay until: a past time that ends in Z succeeds at once.
test('a Wait until a past time that ends in Z succeeds at once', async (t) => {
  const { runs, scheduler, begin } = await unit(t, {
    [FLOW]: flow({ D: wait({ until: { timestamp: '2020-07-01T08:00:00Z' } }) }),
  });
  const { runId } = await begin();
  await scheduler.advance(0);
  assert.equal(runs.get(runId).status, 'Succeeded');
});

const months = (count) => wait({ interval: { count, unit: 'Month' } });
test('a Wait of months ends on the same day of a later month, or the last day of a short one', async (t) => {
  for (const [start, count, until] of [
    ['2026-01-31T10:30:00.000Z', 1, '2026-02-28T10:30:00.000Z'],
    ['2026-01-15T00:00:00.000Z', 3, '2026-04-15T00:00:00.000Z'],
    ['2026-01-15T00:00:00.000Z', '2', '2026-03-15T00:00:00.000Z'],
    ['2026-01-15T00:00:00.000Z', 0, '2026-01-15T00:00:00.000Z'],
  ]) {
    const { runs, begin } = await unit(t, { [FLOW]: flow({ Pause: months(count) }) }, { start });
    const { runId } = await begin();
    assert.equal(runs.get(runId).wait.until, until);
  }
});

test('a Wait of months resumes on its day and an invalid one names the units', async (t) => {
  const { runs, scheduler, begin } = await unit(t, { [FLOW]: flow({ Pause: months(1) }) });
  const { runId } = await begin();
  await scheduler.advance(30 * 24 * HOUR);
  assert.equal(runs.get(runId).status, 'Waiting');
  await scheduler.advance(24 * HOUR);
  assert.equal(runs.get(runId).status, 'Succeeded');
  for (const inputs of [
    { interval: { count: 1.5, unit: 'Month' } },
    { interval: { count: -1, unit: 'Month' } },
    { interval: { count: 1e12, unit: 'Day' } },
    { interval: { count: 1, unit: 'Year' } },
    { until: { timestamp: 5 } },
  ]) {
    const failing = await unit(t, { [FLOW]: flow({ Pause: wait(inputs) }) });
    await assert.rejects(failing.begin(), /Second\|Minute\|Hour\|Day\|Week\|Month/, JSON.stringify(inputs));
  }
  const timeOnly = await unit(t, { [FLOW]: flow({ Pause: wait({ until: { timestamp: '08:00' } }) }) });
  await assert.rejects(timeOnly.begin(), /must be specified in UTC/);
  const late = await unit(t, { [FLOW]: flow({ Pause: months(1e12) }) });
  await assert.rejects(late.begin(), /outside the supported date range/);
});

const branch = async (expression, actions = {}) => {
  const answer = await execute({
    ...actions,
    Check: {
      type: 'If',
      runAfter: Object.keys(actions).length ? after(Object.keys(actions).at(-1)) : {},
      expression,
      actions: { Yes: { type: 'Compose', runAfter: {}, inputs: 'yes' } },
      else: { actions: { No: { type: 'Compose', runAfter: {}, inputs: 'no' } } },
    },
  });
  return answer.actions.Yes.status === 'Succeeded';
};
test('a condition object compares with null and with an exact number', async () => {
  const value = { Value: { type: 'Compose', runAfter: {}, inputs: { empty: null, name: 'x', big: '@int(5)' } } };
  const at = (name) => `@outputs('Value')?['${name}']`;
  const large = parseExactJson('9007199254740993');
  for (const [expression, expected] of [
    [{ equals: [at('empty'), null] }, true],
    [{ equals: [null, at('empty')] }, true],
    [{ equals: [at('name'), null] }, false],
    [{ not: { equals: [at('name'), null] } }, true],
    [{ and: [{ not: { equals: [at('name'), null] } }, { equals: [at('missing'), null] }] }, true],
    [{ or: [{ equals: [at('name'), null] }, { equals: [null, null] }] }, true],
    [{ equals: [large, parseExactJson('9007199254740993')] }, true],
    [{ equals: [large, 9007199254740992] }, false],
    [{ greater: [large, at('big')] }, true],
  ]) {
    assert.equal(await branch(expression, value), expected, JSON.stringify(expression));
    assert.deepEqual(inspectFlowDefinition(flow({ Check: { type: 'If', expression, actions: {} } })).errors, []);
  }
});

test('an Until loop condition compares with null', async () => {
  const answer = await execute({
    Init: counter(),
    Loop: until({ Step: increment() }, { count: 3 }, { not: { equals: ["@variables('n')", null] } }),
  });
  assert.equal(answer.actions.Loop.outputs.conditionMet, true);
  assert.equal(answer.actions.Loop.status, 'Succeeded');
});

test('null or a number in place of a condition stays refused', () => {
  for (const expression of [
    { and: [null] },
    { or: [{ equals: [1, 1] }, null] },
    { not: null },
    { and: [parseExactJson('9007199254740993')] },
    null,
  ])
    assert.equal(
      inspectFlowDefinition(flow({ Check: { type: 'If', expression, actions: {} } })).supported,
      false,
      JSON.stringify(expression),
    );
});

// @test-kind observation: recorded 2026-12-22, two runs of a cloud flow: concat('a', null, 'b') = 'ab', concat(null) = '' and concat('a', 5, 'b') = 'a5b'.
test('concat reads null as empty text at the top level only', async () => {
  const answer = await execute({
    Join: {
      type: 'Compose',
      runAfter: {},
      inputs: {
        plain: "@concat('a', null, 'b')",
        only: '@concat(null)',
        mixed: "@concat('a', 5, 'b')",
        missing: "@concat('Hello ', json('{}')?['x_name'])",
        nested: `@concat('v=', json('{"x":null}'))`,
        number: "@concat(1, '-', 2)",
      },
    },
  });
  assert.deepEqual(answer.actions.Join.outputs, {
    plain: 'ab',
    only: '',
    mixed: 'a5b',
    missing: 'Hello ',
    nested: 'v={"x":null}',
    number: '1-2',
  });
});

test('the run state limit measures the trigger input once, however many actions run', async () => {
  let reads = 0;
  const input = {
    toJSON() {
      reads++;
      return { rows: 'x'.repeat(1000) };
    },
  };
  const actions = {};
  for (let index = 0; index < 100; index++)
    actions['A' + index] = { type: 'Compose', runAfter: index ? after('A' + (index - 1)) : {}, inputs: 'x' };
  await execute(actions, { input });
  assert.ok(reads < 10, `the input was serialised ${reads} times`);
});

test('the run state limit counts what the state holds now', async () => {
  const text = 'x'.repeat(1024 * 1024),
    set = (runAfter, value) => ({ type: 'SetVariable', runAfter, inputs: { name: 's', value } }),
    init = {
      type: 'InitializeVariable',
      runAfter: {},
      inputs: { variables: [{ name: 's', type: 'string', value: '' }] },
    };
  // A replaced value no longer counts: ten writes of 1 MiB keep one variable of that size.
  const actions = { Init: init };
  let last = 'Init';
  for (let index = 0; index < 10; index++) {
    actions['Set' + index] = set(after(last), text);
    last = 'Set' + index;
  }
  assert.equal((await execute(actions)).status, 'Succeeded');
  // Results stay, so five of 1 MiB do not fit.
  const kept = {};
  for (let index = 0; index < 5; index++)
    kept['Keep' + index] = { type: 'Compose', runAfter: index ? after('Keep' + (index - 1)) : {}, inputs: text };
  await assert.rejects(execute(kept), { code: 'LocalFlowLimit', status: 413 });
});

test('a trigger condition compares with null', () => {
  const conditions = [{ expression: "@equals(triggerBody()?['x_name'], null)" }];
  const definition = { triggers: { daily: { ...daily.daily, conditions } }, actions: {} };
  assert.equal(evaluateFlowTriggerConditions(definition, { input: {} }), true);
});
