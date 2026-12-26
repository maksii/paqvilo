// @test-kind observation: recorded on hosted flows, 2026-12-24, two runs: result() and actions() of conditions, switches and loops, of the branches they do not take, and the status of an action over the turns of a loop, with invented actions
import test from 'node:test';
import assert from 'node:assert/strict';
import { executeFlowDefinition } from '../lib/flow-runtime.mjs';

const compose = (inputs = 'ran', runAfter = {}) => ({ type: 'Compose', inputs, runAfter });
const bad = () => compose("@int('x')");
const ENDED = ['Succeeded', 'Failed', 'Skipped', 'TimedOut'];
const condition = (met, actions, otherwise = {}) => ({
  type: 'If',
  expression: `@equals(1,${met ? 1 : 2})`,
  actions,
  else: { actions: otherwise },
});
const select = (value, cases, otherwise = {}) => ({
  type: 'Switch',
  expression: value,
  cases: Object.fromEntries(Object.entries(cases).map(([name, actions]) => [name, { case: name, actions }])),
  default: { actions: otherwise },
});
const until = (actions) => ({ type: 'Until', expression: '@equals(1,1)', limit: { count: 5 }, actions });
// The values of `expressions` after the scope Outer with `actions` ended.
function read(actions, ...expressions) {
  const { actions: results } = executeFlowDefinition({
    definition: {
      triggers: { manual: { type: 'Request', kind: 'Button' } },
      actions: {
        Outer: { type: 'Scope', actions },
        Read: compose(expressions, { Outer: ENDED }),
        End: compose('end', { Read: ['Succeeded'] }),
      },
    },
    input: {},
    context: { background: true },
  });
  return results.Read.outputs;
}
const byName = (entries) =>
  Object.fromEntries(entries.map(({ name, startTime, endTime, clientTrackingId, ...entry }) => [name, entry]));
const results = (actions, group = 'Outer') => byName(read(actions, `@result('${group}')`)[0]);
const skipped = (code, message) => ({ status: 'Skipped', code: 'ActionSkipped', error: { code, message } });
const notTaken = (name) =>
  skipped(
    'ActionBranchingConditionNotSatisfied',
    `The execution of template action '${name}' skipped: the branching condition for this action is not satisfied.`,
  );
const inside = (name, parent) =>
  skipped(
    'ActionDependencyFailed',
    `The execution of template action '${name}' is skipped: dependant action '${parent}' completed with status 'Skipped' and code 'ActionSkipped'.`,
  );
const unmet = (name, dependency, actual, accepted = 'Succeeded') =>
  skipped(
    'ActionConditionFailed',
    `The execution of template action '${name}' is skipped: the 'runAfter' condition for action '${dependency}' is not satisfied. Expected status values '${accepted}' and actual value '${actual}'.`,
  );
const RAN = { status: 'Succeeded', code: 'OK', outputs: 'ran' };
const FAILED = { code: 'ActionFailed', message: 'An action failed. No dependent actions succeeded.' };

test('result() of a condition holds the actions of both branches, those not taken with their reason', () => {
  const branches = [{ T1: compose() }, { E1: compose(), E2: compose('x', { E1: ['Succeeded'] }) }],
    taken = results({ C: condition(true, ...branches) }, 'C'),
    other = results({ C: condition(false, ...branches) }, 'C');
  assert.deepEqual(Object.entries(taken), [
    ['T1', RAN],
    ['E1', notTaken('E1')],
    ['E2', unmet('E2', 'E1', 'Skipped')],
  ]);
  assert.deepEqual(Object.entries(other), [
    ['T1', notTaken('T1')],
    ['E1', RAN],
    ['E2', { ...RAN, outputs: 'x' }],
  ]);
  const [entry, outputs] = read({ C: condition(true, ...branches) }, "@actions('E1')", "@outputs('E1')");
  assert.deepEqual(entry, notTaken('E1'));
  assert.equal(outputs, null);
});

test('result() of a Switch holds the actions of all cases and the default, in definition order', () => {
  const cases = { b: { B1: compose() }, a: { A1: compose() } };
  assert.deepEqual(Object.entries(results({ S: select('a', cases, { D1: compose() }) }, 'S')), [
    ['B1', notTaken('B1')],
    ['A1', RAN],
    ['D1', notTaken('D1')],
  ]);
  // No case fits, and the default is empty.
  const none = { S: select('z', cases) };
  assert.deepEqual(results(none, 'S'), { B1: notTaken('B1'), A1: notTaken('A1') });
  assert.equal(results(none).S.status, 'Succeeded');
});

test('the actions of a group that was not taken or skipped name that group', () => {
  const actions = {
    C: condition(
      true,
      { T1: compose() },
      { Inner: condition(true, { I1: compose() }), Box: { type: 'Scope', actions: { B1: compose() } } },
    ),
  };
  assert.deepEqual(results(actions, 'C').Inner, notTaken('Inner'));
  assert.deepEqual(results(actions, 'Inner'), { I1: inside('I1', 'Inner') });
  assert.deepEqual(results(actions, 'Box'), { B1: inside('B1', 'Box') });
  const after = { First: compose(), C: { ...condition(true, { T1: compose() }), runAfter: { First: ['Failed'] } } };
  assert.deepEqual(results(after, 'C'), { T1: inside('T1', 'C') });
  assert.deepEqual(results(after).C, unmet('C', 'First', 'Succeeded', 'Failed'));
});

test('a condition, switch or loop with a failed action is ActionFailed, also in actions()', () => {
  for (const [group, more = {}] of [
    [condition(true, { X: bad() })],
    [condition(false, {}, { X: bad() })],
    [condition(true, { Nested: condition(true, { X: bad() }) })],
    [select('a', { a: { X: bad() } })],
    [select('z', { a: {} }, { X: bad() })],
    [{ type: 'Foreach', foreach: [1, 2], actions: { X: bad() } }],
    [until({ X: bad() }), { iterationCount: 1 }],
  ]) {
    const [entries, action] = read({ G: group }, "@result('Outer')", "@actions('G')");
    assert.deepEqual(byName(entries).G, { status: 'Failed', code: 'ActionFailed', ...more, error: FAILED });
    assert.deepEqual([action.status, action.error], ['Failed', FAILED]);
  }
});

test('a condition, switch or loop that handles its failed action succeeded, without a code', () => {
  const handled = { X: bad(), Handler: compose('handled', { X: ['Failed'] }) };
  for (const [group, more = {}] of [
    [condition(true, handled)],
    [condition(true, { X: compose() })],
    [select('a', { a: handled })],
    [{ type: 'Foreach', foreach: [1, 2], actions: handled }],
    [until(handled), { iterationCount: 1 }],
  ])
    assert.deepEqual(results({ G: group }).G, { status: 'Succeeded', ...more });
});

test('the status of an action over the turns of a Foreach', () => {
  const turns = (...items) =>
    byName(
      read(
        {
          L: {
            type: 'Foreach',
            foreach: items,
            actions: {
              L1: compose('@int(item())'),
              L2: compose('x', { L1: ['Succeeded'] }),
              L3: compose('x', { L1: ['Failed'] }),
            },
          },
        },
        "@result('L')",
      )[0],
    );
  const over = ({ status, code, error, repetitionCount }) => [status, code, error, repetitionCount],
    ran = ['Succeeded', 'NotSpecified', undefined];
  for (const items of [
    ['x', '1'],
    ['1', 'x'],
    ['1', 'x', '1'],
    ['x', '1', 'x'],
  ]) {
    const { L1, L2, L3 } = turns(...items),
      count = items.length;
    assert.deepEqual(over(L1), ['Failed', 'NotSpecified', undefined, count]);
    // A turn that the failure of L1 skipped decides; one that its success skipped does not.
    assert.deepEqual(over(L2), ['Skipped', 'ActionSkipped', unmet('L2', 'L1', 'Failed').error, count]);
    assert.deepEqual(over(L3), [...ran, count]);
  }
  const all = turns('1', '1');
  assert.deepEqual(over(all.L2), [...ran, 2]);
  assert.deepEqual(over(all.L3), ['Skipped', 'ActionSkipped', unmet('L3', 'L1', 'Succeeded', 'Failed').error, 2]);
});
