// @test-kind contract: Paqvilo's own inspection of concurrent branches and loops before a run, on invented definitions.
// inspectFlowDefinition compares every pair of actions of a map: its cost, its answer against a plain reference
// implementation, and which nested actions of a concurrent Foreach count as writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { executeFlowDefinition, inspectFlowDefinition } from '../lib/flow-runtime.mjs';

const daily = { daily: { type: 'Recurrence', recurrence: { frequency: 'Day', interval: 1 } } };
const inspect = (actions, steps) => inspectFlowDefinition({ triggers: daily, actions }, steps);

// Two actions run together unless one follows the other or two different actions of their lineages accept no common status
// of the same predecessor.
function parallelPairs(actions) {
  const dependencies = (name) => Object.keys(actions[name].runAfter ?? {}).filter((dep) => Object.hasOwn(actions, dep));
  const lineage = (name, seen = new Set()) => {
    if (!seen.has(name)) {
      seen.add(name);
      for (const dep of dependencies(name)) lineage(dep, seen);
    }
    return seen;
  };
  const opposed = (x, y) =>
    x !== y &&
    Object.entries(actions[x].runAfter ?? {}).some(([dep, statuses]) => {
      const other = actions[y].runAfter?.[dep];
      return other !== undefined && !statuses.some((status) => other.includes(status));
    });
  const names = Object.keys(actions),
    pairs = [];
  for (const [index, a] of names.entries())
    for (const b of names.slice(index + 1)) {
      const [first, second] = [[...lineage(a)], [...lineage(b)]];
      if (first.includes(b) || second.includes(a)) continue;
      if (!first.some((x) => second.some((y) => opposed(x, y)))) pairs.push([a, b]);
    }
  return pairs;
}

test('a map of 250 actions reads each runAfter a bounded number of times', () => {
  let reads = 0;
  const actions = {};
  for (let index = 0; index < 250; index++) {
    const runAfter = index < 2 ? {} : { ['A' + (index - 2)]: ['Succeeded'], ['A' + (index - 1)]: ['Succeeded'] };
    actions['A' + index] = {
      type: 'Compose',
      inputs: 'x',
      get runAfter() {
        reads++;
        return runAfter;
      },
    };
  }
  const contract = inspect(actions);
  assert.equal(contract.supported, true, contract.errors.join('\n'));
  assert.ok(reads <= 250 * 20, `runAfter was read ${reads} times`);
});

test('the concurrent branches of generated maps match a plain pairwise reading', () => {
  // A fixed linear congruential sequence, so a failure repeats.
  let seed = 20260101;
  const next = (limit) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * limit);
  };
  const statuses = [['Succeeded'], ['Failed'], ['Failed', 'TimedOut'], ['Succeeded', 'Skipped'], ['TimedOut']];
  let exclusive = 0;
  for (let round = 0; round < 150; round++) {
    const actions = {},
      size = 3 + next(9);
    for (let index = 0; index < size; index++) {
      const runAfter = {};
      for (let edge = 0; index && edge < next(4); edge++) runAfter['A' + next(index)] = statuses[next(statuses.length)];
      // Every action writes one variable, so the contract names each concurrent pair in its order.
      actions['A' + index] = { type: 'SetVariable', runAfter, inputs: { name: 'x_total', value: index } };
    }
    const expected = parallelPairs(actions),
      contract = inspect(actions),
      named = contract.errors.flatMap((error) => {
        const pair = /explicit workflow mock: (A\d+) \/ (A\d+)$/.exec(error);
        return pair ? [pair.slice(1)] : [];
      });
    assert.deepEqual(named, expected, JSON.stringify(actions));
    assert.equal(contract.parallel ?? 0, expected.length);
    exclusive += (size * (size - 1)) / 2 - expected.length;
  }
  assert.ok(exclusive > 100, 'the generated maps hold ordered and exclusive pairs too');
});

test('a diamond of skipped actions ends a run without walking every path', async () => {
  let reads = 0;
  const actions = { Start: { type: 'Compose', runAfter: {}, inputs: 'x' } };
  for (let level = 0; level < 20; level++)
    for (const side of ['L', 'R']) {
      const runAfter = level
        ? { ['L' + (level - 1)]: ['Failed'], ['R' + (level - 1)]: ['Failed'] }
        : { Start: ['Failed'] };
      actions[side + level] = {
        type: 'Compose',
        inputs: 'x',
        get runAfter() {
          reads++;
          return runAfter;
        },
      };
    }
  const result = await executeFlowDefinition({ definition: { triggers: daily, actions }, input: {} });
  assert.equal(result.status, 'Succeeded');
  assert.ok(reads < 5000, `runAfter was read ${reads} times`);
});

const write = { type: 'SetVariable', inputs: { name: 'x_total', value: 1 } };
const loop = (actions) => ({
  Init: {
    type: 'InitializeVariable',
    runAfter: {},
    inputs: { variables: [{ name: 'x_total', type: 'integer', value: 0 }] },
  },
  Each: {
    type: 'Foreach',
    runAfter: { Init: ['Succeeded'] },
    foreach: [1, 2],
    runtimeConfiguration: { concurrency: { repetitions: 2 } },
    actions,
  },
});
const containers = [
  ['directly', { Write: write }, 'Each/Write'],
  ['in a Scope', { Box: { type: 'Scope', actions: { Write: write } } }, 'Each/Box/Write'],
  [
    'in an else branch',
    { Box: { type: 'If', expression: '@equals(1, 2)', actions: {}, else: { actions: { Write: write } } } },
    'Each/Box/else/Write',
  ],
  [
    'in a Switch case',
    { Box: { type: 'Switch', expression: '@item()', cases: { One: { case: 1, actions: { Write: write } } } } },
    'Each/Box/case:One/Write',
  ],
  [
    'in a Switch default',
    { Box: { type: 'Switch', expression: '@item()', cases: {}, default: { actions: { Write: write } } } },
    'Each/Box/default/Write',
  ],
];
for (const [where, actions, path] of containers)
  test(`a concurrent Foreach that writes a variable ${where} accepts a mock or disabled choice of that action`, () => {
    const refused = inspect(loop(actions));
    assert.equal(refused.supported, false);
    assert.match(
      refused.errors.join('\n'),
      /Foreach Each runs its iterations concurrently and writes the variable x_total;/,
    );
    for (const mode of ['mock', 'disabled']) {
      const accepted = inspect(loop(actions), { [path]: { mode } });
      assert.equal(accepted.supported, true, `${mode}: ${accepted.errors.join('\n')}`);
    }
  });
