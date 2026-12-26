// @test-kind observation: recorded on hosted flows, 2026-12-24, two runs: actionBody() and actionOutputs(), the functions that the inputs of an action do not take, and iterationIndexes(), with invented actions
import test from 'node:test';
import assert from 'node:assert/strict';
import { executeFlowDefinition, inspectFlowDefinition } from '../lib/flow-runtime.mjs';

const ENDED = ['Succeeded', 'Failed', 'Skipped', 'TimedOut'];
const compose = (inputs, runAfter = {}) => ({ type: 'Compose', inputs, runAfter });
const flow = (actions) => ({ triggers: { manual: { type: 'Request', kind: 'Button' } }, actions });
const run = (actions) =>
  executeFlowDefinition({ definition: flow(actions), input: {}, context: { background: true } }).actions;
const SOURCES = {
  Source: { type: 'Select', inputs: { from: [1, 2], select: { v: '@item()' } } },
  Plain: compose('text'),
  Group: { type: 'Scope', actions: { Inner: compose('x') } },
  Never: compose('x', { Plain: ['Failed'] }),
};
const read = (expression) =>
  run({
    ...SOURCES,
    X: compose('@' + expression, { Source: ENDED, Group: ENDED, Never: ENDED }),
    End: compose('end', { X: ENDED }),
  }).X;
const failed = (reason) => ({
  status: 'Failed',
  code: 'BadRequest',
  error: {
    code: 'InvalidTemplate',
    message: `Unable to process template language expressions in action 'X' inputs at line '0' and column '0': '${reason}'.`,
  },
});

test('actionBody() and actionOutputs() read what body() and outputs() read', () => {
  const rows = [{ v: 1 }, { v: 2 }];
  for (const [expression, value] of [
    ["actionBody('Source')", rows],
    ["ACTIONBODY('Source')", rows],
    ["body('Source')", rows],
    ["actionOutputs('Source')", { body: rows }],
    ["outputs('Source')", { body: rows }],
    ["actionBody('Source')[0]?['v']", 1],
    ["actionOutputs('Plain')", 'text'],
    ...['Plain', 'Group'].flatMap((name) => [
      [`actionBody('${name}')`, null],
      [`body('${name}')`, null],
    ]),
    ["actionOutputs('Group')", null],
    ...['actionBody', 'body', 'actionOutputs', 'outputs'].map((name) => [`${name}('Never')`, null]),
  ])
    assert.deepEqual(read(expression), { status: 'Succeeded', code: 'OK', outputs: value }, expression);
});

test('a second parameter fails the action, and no action name refuses the flow', () => {
  assert.deepEqual(
    read("actionBody('Source','x')"),
    failed("The template language function 'actionBody' must have only one parameter."),
  );
  for (const name of ['actionBody', 'actionOutputs', 'body']) {
    const { supported, errors } = inspectFlowDefinition(flow({ X: compose(`@${name}()`) }));
    assert.equal(supported, false);
    assert.match(
      errors.join(),
      new RegExp(`The template language function '${name}' must have at least one parameter\\.`),
    );
  }
});

test('action(), appsetting() and listCallbackUrl() fail the action that has them in its inputs', () => {
  for (const [expression, name] of [
    ['action()', 'action'],
    ["appsetting('x')", 'appsetting'],
    ['listCallbackUrl()', 'listCallbackUrl'],
  ]) {
    assert.deepEqual(read(expression), failed(`The template function '${name}' is not expected at this location.`));
    const { supported, warnings } = inspectFlowDefinition(flow({ X: compose('@' + expression) }));
    assert.equal(supported, true);
    assert.deepEqual(
      warnings.map(({ code, actions }) => [code, actions]),
      [['FLOW_FUNCTION_UNKNOWN', ['X']]],
    );
  }
});

// An Until loop of `count` turns.
const until = (count, actions) => ({ type: 'Until', expression: '@equals(1,2)', limit: { count }, actions });
const note = (value) => ({ type: 'AppendToArrayVariable', inputs: { name: 'seen', value } });
const seen = (loop) =>
  run({
    Seen: { type: 'InitializeVariable', inputs: { variables: [{ name: 'seen', type: 'array', value: [] }] } },
    Loop: { ...loop, runAfter: { Seen: ['Succeeded'] } },
    Read: compose("@variables('seen')", { Loop: ENDED }),
  }).Read.outputs;

test('iterationIndexes() counts the turns of an Until from 0, also in a loop inside it', () => {
  const index = "@iterationIndexes('Loop')",
    both = "@concat(iterationIndexes('Loop'),iterationIndexes('Inner'))";
  assert.deepEqual(seen(until(3, { Note: note(index) })), [0, 1, 2]);
  assert.deepEqual(seen(until(2, { Each: { type: 'Foreach', foreach: [1], actions: { Note: note(index) } } })), [0, 1]);
  assert.deepEqual(seen(until(2, { Inner: until(2, { Note: note(both) }) })), ['00', '01', '10', '11']);
});

test('iterationIndexes() knows no Foreach, no loop that ended, no other name and not the loop of its own condition', () => {
  const scope = (name) =>
    `Template language expression cannot be evaluated: the template action '${name}' is not defined at current scope.`;
  assert.deepEqual(read("iterationIndexes('Group')"), failed(scope('Group')));
  assert.deepEqual(read("iterationIndexes('Nowhere')"), failed(scope('Nowhere')));
  assert.deepEqual(
    read('iterationIndexes()'),
    failed("The template language function 'iterationIndexes' must have only one parameter."),
  );
  const { X } = run({
    Each: { type: 'Foreach', foreach: [1], actions: { X: compose("@iterationIndexes('Each')") } },
    End: compose('end', { Each: ENDED }),
  });
  assert.deepEqual(X, failed(scope('Each')));
  const { C, Turn } = run({
    C: {
      type: 'Until',
      expression: "@greaterOrEquals(iterationIndexes('C'),2)",
      limit: { count: 5 },
      actions: { Turn: compose('ran') },
    },
    End: compose('end', { C: ENDED }),
  });
  assert.equal(Turn.status, 'Succeeded');
  // The column of the service depends on the stored definition.
  assert.deepEqual(C, {
    status: 'Failed',
    code: 'BadRequest',
    error: {
      code: 'InvalidTemplate',
      message: `Unable to process template language expressions for action 'C' at line '1' and column '0': '${scope('C')}'.`,
    },
  });
});
