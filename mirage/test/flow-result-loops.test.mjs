// @test-kind observation: recorded on hosted flows, 2026-12-23, two runs: result() of invented loops with and without items, with a failed turn, at the count limit and skipped
import test from 'node:test';
import assert from 'node:assert/strict';
import { executeFlowDefinition } from '../lib/flow-runtime.mjs';

const compose = (inputs, runAfter = {}) => ({ type: 'Compose', inputs, runAfter });
const loop = (foreach, actions) => ({ type: 'Foreach', foreach, actions });
const until = (expression, count) => ({
  type: 'Until',
  expression,
  limit: { count, timeout: 'PT1H' },
  actions: { Next: { type: 'IncrementVariable', inputs: { name: 'n', value: 1 } }, Value: compose('turn') },
});
// The loop X and result('X'), whose entries have no times and no run id here.
function run(X, { runAfter = ['Succeeded'] } = {}) {
  const { actions } = executeFlowDefinition({
    definition: {
      triggers: { manual: { type: 'Request', kind: 'Button' } },
      actions: {
        N: { type: 'InitializeVariable', inputs: { variables: [{ name: 'n', type: 'integer', value: 0 }] } },
        X: { ...X, runAfter: { N: runAfter } },
        Read: compose(["@result('X')", "@actions('X')"], { X: ['Succeeded', 'Failed', 'Skipped'] }),
        End: compose('end', { Read: ['Succeeded'] }),
      },
    },
    input: {},
    context: { background: true },
  });
  const plain = ({ startTime, endTime, clientTrackingId, ...entry }) => entry,
    [entries, action] = actions.Read.outputs;
  return {
    action,
    keys: entries.map((entry) => Object.keys(entry)),
    entries: entries.map((entry) =>
      plain({ ...entry, ...(Array.isArray(entry.outputs) ? { outputs: entry.outputs.map(plain) } : {}) }),
    ),
  };
}
const skipped = (name, code, reason) => ({
  name,
  code: 'ActionSkipped',
  status: 'Skipped',
  error: { code, message: `The execution of template action '${name}' ${reason}` },
});
const unmet = (dependency, actual, accepted = 'Succeeded') =>
  `is skipped: the 'runAfter' condition for action '${dependency}' is not satisfied. Expected status values '${accepted}' and actual value '${actual}'.`;

test('a Foreach without items succeeds, and its actions are skipped entries', () => {
  const { action, entries } = run(
    loop("@json('[]')", { B1: compose('@item()'), B2: compose('x', { B1: ['Succeeded'] }) }),
  );
  assert.equal(action.status, 'Succeeded');
  assert.deepEqual(entries, [
    skipped('B1', 'ActionConditionFailed', 'is skipped: there are no items to repeat.'),
    skipped('B2', 'ActionConditionFailed', unmet('B1', 'Skipped')),
  ]);
});

test('a Foreach answers a group of the turns of each action', () => {
  const { entries, keys } = run(loop([1, 2], { C1: compose('@item()'), C2: compose('x', { C1: ['Failed'] }) })),
    never = skipped('C2', 'ActionConditionFailed', unmet('C1', 'Succeeded', 'Failed'));
  assert.deepEqual(keys[0], [
    'name',
    'outputs',
    'startTime',
    'endTime',
    'clientTrackingId',
    'code',
    'status',
    'repetitionCount',
  ]);
  assert.deepEqual(entries, [
    {
      name: 'C1',
      outputs: [1, 2].map((outputs) => ({ name: 'C1', outputs, code: 'OK', status: 'Succeeded' })),
      code: 'NotSpecified',
      status: 'Succeeded',
      repetitionCount: 2,
    },
    { ...never, outputs: [never, never], repetitionCount: 2 },
  ]);
  const [turns] = run(loop(['1', 'x'], { D1: compose('@int(item())') })).entries;
  assert.deepEqual([turns.code, turns.status, turns.repetitionCount], ['NotSpecified', 'Failed', 2]);
  assert.deepEqual(
    turns.outputs.map(({ status, code }) => [status, code]),
    [
      ['Succeeded', 'OK'],
      ['Failed', 'BadRequest'],
    ],
  );
});

test('an Until answers its last turn with the number of turns, also at its count limit', () => {
  for (const [expression, count, turns] of [
    ['@equals(1,1)', 5, 1],
    ["@equals(variables('n'),3)", 5, 3],
    ['@equals(1,2)', 2, 2],
  ]) {
    const { action, entries, keys } = run(until(expression, count));
    assert.deepEqual([action.status, action.iterationCount], ['Succeeded', turns]);
    assert.deepEqual(entries[1], {
      name: 'Value',
      outputs: 'turn',
      code: 'OK',
      status: 'Succeeded',
      repetitionCount: turns,
    });
    assert.ok(!keys[1].includes('clientTrackingId'));
  }
});

test('a skipped loop answers its actions as a skipped scope does, and an empty scope none', () => {
  const reason = "is skipped: dependant action 'X' completed with status 'Skipped' and code 'ActionSkipped'.";
  for (const [action, name] of [
    [loop([1], { H1: compose('@item()') }), 'H1'],
    [{ ...until('@equals(1,1)', 2), actions: { H1: compose('x') } }, 'H1'],
  ])
    assert.deepEqual(run(action, { runAfter: ['Failed'] }).entries, [skipped(name, 'ActionDependencyFailed', reason)]);
  assert.deepEqual(run({ type: 'Scope', actions: {} }).entries, []);
});
