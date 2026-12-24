// @test-kind observation: recorded on hosted flows, 2026-12-23, two runs: conditions and loops of an invented flow whose own expression fails or gives a value of the wrong type; the recording names the code of the action beside the code of its error
import test from 'node:test';
import assert from 'node:assert/strict';
import { executeFlowDefinition, inspectFlowDefinition } from '../lib/flow-runtime.mjs';

const compose = { type: 'Compose', inputs: 'ran' };
// The results of an action X, whose failure the flow handles, and of the actions inside it.
const run = (action) =>
  executeFlowDefinition({
    definition: {
      triggers: { manual: { type: 'Request', kind: 'Button' } },
      actions: { X: action, Handled: { type: 'Compose', runAfter: { X: ['Failed'] }, inputs: 'handled' } },
    },
    input: {},
    context: { background: true },
  }).actions;
const inX = (reason, line = 0) =>
  `Unable to process template language expressions for action 'X' at line '${line}' and column '0': '${reason}'.`;
const NOT_INTEGER =
    "The template language function 'int' was invoked with a parameter that is not valid. The value cannot be converted to the target type.",
  NULL_COMPARED =
    "The template language function 'greater' expects all of its parameters to be either integer or decimal numbers. Found invalid parameter types: 'Null'.",
  NULL_START =
    "The template language function 'startsWith' expects its first parameter to be of type string. The provided value is of type 'Null'. Please see https://aka.ms/logicexpressions#startswith for usage details.";
const condition = (expression) => ({
    type: 'If',
    expression,
    actions: { Yes: compose },
    else: { actions: { No: compose } },
  }),
  choice = (expression) => ({
    type: 'Switch',
    expression,
    cases: { Case: { case: 'a', actions: { Yes: compose } } },
    default: { actions: { No: compose } },
  }),
  loop = (foreach) => ({ type: 'Foreach', foreach, actions: { Yes: compose } });

test('an expression of a condition, a Switch or a loop that fails names its action, and the actions inside are skipped', () => {
  for (const [action, reason] of [
    [condition({ equals: ["@int('x')", 1] }), NOT_INTEGER],
    [condition("@int('x')"), NOT_INTEGER],
    [condition({ and: [{ equals: [1, 1] }, { greater: ["@json('null')", 1] }] }), NULL_COMPARED],
    [condition({ greater: ["@json('null')", 1] }), NULL_COMPARED],
    [condition({ startsWith: ["@json('null')", 'a'] }), NULL_START],
    [choice("@int('x')"), NOT_INTEGER],
    [loop("@int('x')"), NOT_INTEGER],
  ]) {
    const { X, Yes, No } = run(action);
    assert.deepEqual(X, {
      status: 'Failed',
      code: 'BadRequest',
      error: { code: 'InvalidTemplate', message: inX(reason) },
    });
    assert.deepEqual([Yes.status, No?.status ?? 'Skipped'], ['Skipped', 'Skipped']);
  }
});

test('a condition, a Switch or a loop with a value of another type names the expression and the type', () => {
  const wrongIf = `The execution of template action 'X' failed: The result of the evaluation of 'if' action expression '@string('abc')' is not a valid. It is of type 'String' but a boolean value is expected.`,
    wrongSwitch = (expression, type) =>
      `The execution of template action 'X' failed: The result of the evaluation of 'scope' action expression '${expression}' is not valid. It is of type '${type}' but is expected to be a value of type 'String, Integer'.`,
    wrongLoop = (expression, type) =>
      `The execution of template action 'X' failed: the result of the evaluation of 'foreach' expression '${expression}' is of type '${type}'. The result must be a valid array.`,
    code = 'ExpressionEvaluationFailed',
    text = "@string('abc')",
    nothing = "@json('null')",
    object = `@json('{"a":1}')`;
  for (const [action, message] of [
    [condition(text), wrongIf],
    [choice(object), wrongSwitch(object, 'Object')],
    [choice(nothing), wrongSwitch(nothing, 'Null')],
    [loop(text), wrongLoop(text, 'String')],
    [loop(nothing), wrongLoop(nothing, 'Null')],
    [loop(object), wrongLoop(object, 'Object')],
  ]) {
    const { X, Yes, No } = run(action);
    assert.deepEqual(X, { status: 'Failed', code, error: { code, message } });
    assert.deepEqual([Yes.status, No?.status ?? 'Skipped'], ['Skipped', 'Skipped']);
  }
});

// The recorded column depends on the stored definition; Mirage writes 0.
test('the condition of an Until fails after a turn', () => {
  const until = (expression) =>
    run({ type: 'Until', expression, limit: { count: 2, timeout: 'PT1H' }, actions: { Turn: compose } });
  const failed = until("@equals(int('x'),1)");
  assert.deepEqual(failed.X, {
    status: 'Failed',
    code: 'BadRequest',
    error: { code: 'InvalidTemplate', message: inX(NOT_INTEGER, 1) },
  });
  assert.equal(failed.Turn.status, 'Succeeded');
  assert.deepEqual(until("@string('abc')").X, {
    status: 'Failed',
    code: 'ActionUntilConditionFailed',
    error: {
      code: 'ActionUntilConditionFailed',
      message:
        "The execution of template action 'X' failed. The 'Until' condition expression '@string('abc')' result is not valid. It is of type 'String' but a boolean value is expected.",
    },
  });
});

test('a function that the language does not have fails the condition or the loop when it runs', () => {
  const unknown = `property(json('{"a":1}'),'a')`,
    NOT_DEFINED = "The template function 'property' is not defined or not valid.",
    turns = { type: 'Until', limit: { count: 2, timeout: 'PT1H' }, actions: { Yes: compose } };
  for (const [action, line] of [
    [condition({ equals: ['@' + unknown, 1] }), 0],
    [condition(`@equals(${unknown},1)`), 0],
    [choice('@' + unknown), 0],
    [loop('@' + unknown), 0],
    [{ ...turns, expression: `@equals(${unknown},1)` }, 1],
  ]) {
    const { X, Yes } = run(action);
    assert.deepEqual(X, {
      status: 'Failed',
      code: 'BadRequest',
      error: { code: 'InvalidTemplate', message: inX(NOT_DEFINED, line) },
    });
    assert.equal(Yes.status, line ? 'Succeeded' : 'Skipped');
  }
});

// @test-kind contract: the warning that Mirage's own preflight gives for the recorded failure
test('a warning names the unknown functions of conditions, loops and trigger conditions, an unknown operator refuses', () => {
  const inspect = (X, conditions = []) =>
    inspectFlowDefinition({ triggers: { manual: { type: 'Request', kind: 'Http', conditions } }, actions: { X } });
  const found = inspect(condition({ equals: ['@invented()', 1] }), [{ expression: '@missing()' }]);
  assert.deepEqual([found.supported, found.errors], [true, []]);
  assert.deepEqual(
    found.warnings.map(({ code, actions }) => [code, actions]),
    [
      ['FLOW_FUNCTION_UNKNOWN', ['X']],
      ['FLOW_FUNCTION_UNKNOWN', []],
    ],
  );
  assert.match(found.warnings[1].message, /missing \(trigger condition\)/);
  assert.equal(inspect(condition({ invented: [1, 1] })).supported, false);
});
