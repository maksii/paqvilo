// @test-kind observation: recorded on hosted flows, 2026-12-23, two runs: result() of a scope whose invented actions fail or are skipped in different ways
import test from 'node:test';
import assert from 'node:assert/strict';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { executeFlowDefinition } from '../lib/flow-runtime.mjs';

const compose = (inputs = 'ran', runAfter = {}) => ({ type: 'Compose', inputs, runAfter });
const HANDLED = ['Succeeded', 'Failed', 'Skipped', 'TimedOut'];
// The entries of result('S') by name, without the times and the run id. A call answers `answers[<action>]`.
async function results(actions, { runAfter = {}, before = {}, answers = {} } = {}) {
  const connectors = {
    ...createConnectorRuntime({}),
    supports: () => true,
    resolve: () => ({ connectorId: 'http', provider: 'http', settings: {} }),
    invoke: async ({ context }) => answers[context.actionPath.split('/').at(-1)],
  };
  const run = await executeFlowDefinition({
    definition: {
      triggers: { manual: { type: 'Request', kind: 'Button' } },
      actions: {
        ...before,
        S: { type: 'Scope', actions, runAfter },
        Read: compose("@result('S')", { S: HANDLED }),
        End: compose('end', { Read: ['Succeeded'] }),
      },
    },
    input: {},
    connectors,
    context: { background: true },
  });
  return Object.fromEntries(
    run.actions.Read.outputs.map(({ name, startTime, endTime, clientTrackingId, ...entry }) => [name, entry]),
  );
}
const single = async (action, options) => (await results({ X: action }, options)).X;
const failed = (code, error) => ({ status: 'Failed', code, error });

test('a call that answered an error status has the name of the status as its code and no error', async () => {
  const child = { type: 'Workflow', inputs: { host: { workflowReferenceName: 'x_child' }, body: {} } },
    http = { type: 'Http', inputs: { method: 'POST', uri: 'https://contoso.example/' } };
  for (const [action, statusCode, code] of [
    [http, 400, 'BadRequest'],
    [http, 401, 'Unauthorized'],
    [http, 403, 'Forbidden'],
    [http, 404, 'NotFound'],
    [http, 409, 'Conflict'],
    [http, 422, 'UnprocessableEntity'],
    [http, 429, '429'],
    [http, 500, 'InternalServerError'],
    [http, 502, 'BadGateway'],
    [http, 503, 'ServiceUnavailable'],
    [http, 504, 'GatewayTimeout'],
    [child, 400, 'BadRequest'],
    [child, 429, 'TooManyRequests'],
    [child, 500, 'InternalServerError'],
  ]) {
    const outputs = { statusCode, headers: { 'x-kind': 'invented' }, body: { x: 1 } };
    assert.deepEqual(await single(action, { answers: { X: outputs } }), { status: 'Failed', code, outputs });
  }
});

test('a ParseJson that does not match its schema has the errors in its outputs', async () => {
  const schema = { type: 'object', properties: { a: { type: 'integer' } } };
  assert.deepEqual(await single({ type: 'ParseJson', inputs: { content: { a: 'x' }, schema } }), {
    ...failed('ValidationFailed', { code: 'ValidationFailed', message: 'The schema validation failed.' }),
    outputs: {
      errors: [
        {
          message: 'Invalid type. Expected Integer but got String.',
          lineNumber: 0,
          linePosition: 0,
          path: 'a',
          value: 'x',
          schemaId: '#/properties/a',
          errorType: 'type',
          childErrors: [],
        },
      ],
    },
  });
});

test('the data operations name what they cannot read', async () => {
  const text = 'abc',
    NOT_INTEGER =
      "The template language function 'int' was invoked with a parameter that is not valid. The value cannot be converted to the target type.";
  const badRequest = (message) => failed('BadRequest', { code: 'BadRequest', message });
  for (const [action, expected] of [
    [
      { type: 'Select', inputs: { from: text, select: '@item()' } },
      badRequest(
        "The 'from' property value in the 'select' action inputs is of type 'String'. The value must be an array.",
      ),
    ],
    [
      { type: 'Table', inputs: { from: text, format: 'CSV' } },
      badRequest(
        "The 'from' property value in the 'table' action inputs is of type 'String'. The value must be of type 'Array'.",
      ),
    ],
    [
      { type: 'Join', inputs: { from: text, joinWith: ';' } },
      failed('BadRequest', {
        code: 'InvalidTemplate',
        message:
          "Unable to process template language expressions in action 'X' inputs at line '0' and column '0': 'Deserialized JSON type 'Newtonsoft.Json.Linq.JValue' is not compatible with expected type 'Newtonsoft.Json.Linq.JArray'. Path 'from'.'.",
      }),
    ],
    [
      { type: 'Query', inputs: { from: [1], where: "@equals(int('x'),1)" } },
      failed('InvalidTemplate', {
        code: 'InvalidTemplate',
        message: `The execution of template action 'X' failed: The evaluation of 'query' action 'where' expression '@equals(int('x'),1)' failed: '${NOT_INTEGER}'.`,
      }),
    ],
  ])
    assert.deepEqual(await single(action), expected, action.type);
});

test('a Scope with a failed action is ActionFailed, and an Until over its time limit succeeded without a code', async () => {
  assert.deepEqual(
    await single({ type: 'Scope', actions: { Bad: compose("@int('x')") } }),
    failed('ActionFailed', { code: 'ActionFailed', message: 'An action failed. No dependent actions succeeded.' }),
  );
  const limit = { count: 50, timeout: 'PT0S' };
  assert.deepEqual(await single({ type: 'Until', expression: '@equals(1,2)', limit, actions: { Turn: compose() } }), {
    status: 'Succeeded',
    iterationCount: 1,
  });
});

test('a skipped action names the condition or the skipped scope that skipped it', async () => {
  const skipped = (code, message) => ({ status: 'Skipped', code: 'ActionSkipped', error: { code, message } });
  const { Three } = await results({ X: compose(), Three: compose('x', { X: ['TimedOut', 'Skipped', 'Failed'] }) });
  assert.deepEqual(
    Three,
    skipped(
      'ActionConditionFailed',
      "The execution of template action 'Three' is skipped: the 'runAfter' condition for action 'X' is not satisfied. Expected status values 'TimedOut, Skipped, Failed' and actual value 'Succeeded'.",
    ),
  );
  assert.deepEqual(
    await results(
      { P: compose(), Q: compose('x', { P: ['Succeeded'] }) },
      { before: { Before: compose() }, runAfter: { Before: ['Failed'] } },
    ),
    {
      P: skipped(
        'ActionDependencyFailed',
        "The execution of template action 'P' is skipped: dependant action 'S' completed with status 'Skipped' and code 'ActionSkipped'.",
      ),
      Q: skipped(
        'ActionConditionFailed',
        "The execution of template action 'Q' is skipped: the 'runAfter' condition for action 'P' is not satisfied. Expected status values 'Succeeded' and actual value 'Skipped'.",
      ),
    },
  );
});

// The recorded condition that fails gives its actions this error; they were read with actions().
test('the actions of a failed condition name its status and code', async () => {
  for (const [expression, code] of [
    ["@equals(int('x'),1)", 'BadRequest'],
    ["@string('abc')", 'ExpressionEvaluationFailed'],
  ]) {
    const { actions } = await executeFlowDefinition({
      definition: {
        triggers: { manual: { type: 'Request', kind: 'Button' } },
        actions: {
          C: { type: 'If', expression, actions: { A: compose() } },
          Read: compose("@actions('A')", { C: ['Failed'] }),
        },
      },
      input: {},
      context: { background: true },
    });
    assert.deepEqual(actions.Read.outputs, {
      status: 'Skipped',
      code: 'ActionSkipped',
      error: {
        code: 'ActionDependencyFailed',
        message: `The execution of template action 'A' is skipped: dependant action 'C' completed with status 'Failed' and code '${code}'.`,
      },
    });
  }
});
