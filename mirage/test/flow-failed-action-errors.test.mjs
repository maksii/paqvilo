// @test-kind contract: where a failed action of an invented flow holds its error, and what the error says beside the recorded texts (mirage/docs/operations.md, "Failed actions and expressions").
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { executeFlowDefinition } from '../lib/flow-runtime.mjs';

const run = (actions, { input = {}, ...options } = {}) =>
  executeFlowDefinition({
    definition: { triggers: { manual: { type: 'Request', kind: 'Button' } }, actions },
    input,
    context: { background: true },
    ...options,
  });
// The result of the action X, whose failure the flow handles.
const failed = (action, options) =>
  run({ X: action, Handled: { type: 'Compose', runAfter: { X: ['Failed'] }, inputs: 'handled' } }, options).actions.X;
const compose = (inputs, options) => failed({ type: 'Compose', inputs }, options);
const inX = (reason) =>
  `Unable to process template language expressions in action 'X' inputs at line '0' and column '0': '${reason}'.`;

// @test-kind observation: recorded on hosted flows, 2026-12-22, two runs: a Compose whose expression fails has the error on the action and no outputs, a property of a text fails also behind ?, and the text names the whole expression
test('an expression that fails in the inputs of an action is its error, without outputs', () => {
  assert.deepEqual(compose("@base64ToString(triggerBody()?['x_note']?['$content'])", { input: { x_note: 'text' } }), {
    status: 'Failed',
    code: 'BadRequest',
    error: {
      code: 'InvalidTemplate',
      message: inX(
        "The template language expression 'base64ToString(triggerBody()?['x_note']?['$content'])' cannot be evaluated because property '$content' cannot be selected. Property selection is not supported on values of type 'String'. Please see https://aka.ms/logicexpressions for usage details.",
      ),
    },
  });
});

test('a property of a text, a number or a yes/no value fails, one of null or of an object without it is null', () => {
  for (const [x_value, type] of [
    ['', 'String'],
    [5, 'Integer'],
    [1.5, 'Float'],
    [true, 'Boolean'],
  ])
    for (const access of ["?['length']", "['length']", '.length'])
      assert.match(
        compose(`@triggerBody()['x_value']${access}`, { input: { x_value } }).error.message,
        new RegExp(`property 'length' cannot be selected\\. .* values of type '${type}'`),
      );
  const read = (input) => run({ X: { type: 'Compose', inputs: "@triggerBody()?['x_value']?['x']" } }, { input });
  for (const input of [{}, { x_value: null }, { x_value: { y: 1 } }]) assert.equal(read(input).actions.X.outputs, null);
});

test('a reason that is not recorded keeps its local text inside the recorded message', () => {
  assert.deepEqual(compose('@div(1, 0)').error, { code: 'InvalidTemplate', message: inX('Division by zero.') });
});

test('a large text that json() cannot read fails its action, not the run', () => {
  const x_page = '<html>' + 'x'.repeat(2.5 * 1024 * 1024),
    { error } = compose("@json(triggerBody()['x_page'])", { input: { x_page } });
  assert.equal(error.code, 'InvalidTemplate');
  assert.match(error.message, /The provided value '<html>x+\.\.\. \(2621446 characters\)' cannot be parsed/);
  assert.ok(error.message.length < 11_000);
});

test('outputs(), body() and actions() of a failed action read null, null and its error', () => {
  const { actions } = run({
    X: { type: 'Compose', inputs: '@div(1, 0)' },
    Read: {
      type: 'Compose',
      runAfter: { X: ['Failed'] },
      inputs: ["@outputs('X')", "@body('X')", "@actions('X')?['error']?['code']", "@actions('X')?['outputs']"],
    },
  });
  assert.deepEqual(actions.Read.outputs, [null, null, 'InvalidTemplate', null]);
});

test('an expression of a condition or a loop fails its action with a local reason inside the recorded message', () => {
  for (const [action, line] of [
    [{ type: 'If', expression: '@equals(div(1, 0), 1)', actions: {} }, 0],
    [{ type: 'Switch', expression: '@div(1, 0)', cases: {} }, 0],
    [{ type: 'Foreach', foreach: '@div(1, 0)', actions: {} }, 0],
    [{ type: 'Until', expression: '@equals(div(1, 0), 1)', actions: {} }, 1],
  ])
    assert.deepEqual(
      failed(action),
      {
        status: 'Failed',
        code: 'BadRequest',
        error: {
          code: 'InvalidTemplate',
          message: `Unable to process template language expressions for action 'X' at line '${line}' and column '0': 'Division by zero.'.`,
        },
      },
      action.type,
    );
});

test('a failure of the action itself is its error too, and a failed call keeps its answer in the outputs', async (t) => {
  const parse = failed({ type: 'ParseJson', inputs: { content: '{', schema: {} } });
  assert.deepEqual([parse.error.code, 'outputs' in parse], ['InvalidJSON', false]);
  const server = http.createServer((_, response) =>
    response.writeHead(404, { 'content-type': 'text/plain' }).end('gone'),
  );
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const uri = `http://127.0.0.1:${server.address().port}/`;
  const call = await run(
    {
      X: { type: 'Http', inputs: { method: 'GET', uri } },
      Handled: { type: 'Compose', runAfter: { X: ['Failed'] }, inputs: 'handled' },
    },
    { connectors: createConnectorRuntime({}) },
  );
  const { error, outputs } = call.actions.X;
  assert.deepEqual([error.code, outputs.statusCode, outputs.body], ['ActionFailed', 404, 'gone']);
});

test('a failed call keeps its error when a resume replays it, and a mock of it has the same', async () => {
  const definition = {
    triggers: { manual: { type: 'Request', kind: 'Button' } },
    actions: {
      X: { type: 'Http', inputs: { method: 'GET', uri: 'https://contoso.example/' } },
      Read: { type: 'Compose', runAfter: { X: ['Failed'] }, inputs: "@actions('X')?['error']" },
    },
  };
  // Without an answer the error keeps its own code (recorded on hosted flows, 2026-12-23, two runs).
  for (const [code, answer] of [
    ['ActionFailed', () => ({ statusCode: 404, headers: {}, body: 'gone' })],
    [
      'ProviderFailed',
      () => {
        throw Object.assign(new Error('The service is down.'), { status: 502, code: 'ProviderFailed' });
      },
    ],
  ]) {
    const journal = [],
      connectors = { ...createConnectorRuntime({}), invoke: async () => answer() },
      execute = (options) =>
        executeFlowDefinition({ definition, input: {}, connectors, context: { background: true }, ...options });
    const { X, Read } = (await execute({ journal: (path, entry) => journal.push([path, entry]) })).actions;
    assert.equal(X.error.code, code);
    assert.equal('outputs' in X, code === 'ActionFailed');
    assert.deepEqual(Read.outputs, X.error);
    const [[path, { status, outputs }]] = journal,
      context = { background: true, replay: [path], journal: { [path]: { status, outputs } } };
    for (const again of [{ context }, { steps: { X: { mode: 'mock', status, outputs } } }])
      assert.deepEqual((await execute(again)).actions.Read.outputs, X.error);
  }
});

// @test-kind security: the text that json() cannot read is part of the recorded message; a run with secure data keeps it out of its error and its diagnostics
test('a run with secure data does not name the text that json() could not read', () => {
  const plain = compose("@json(triggerBody()?['x_note'])", { input: { x_note: 'private words' } });
  assert.match(plain.error.message, /The provided value 'private words' cannot be parsed/);
  const notes = [],
    { actions } = run(
      {
        Secret: {
          type: 'Http',
          inputs: { method: 'GET', uri: 'https://contoso.example/' },
          runtimeConfiguration: { secureData: { properties: ['outputs'] } },
        },
        X: { type: 'Compose', runAfter: { Secret: ['Succeeded'] }, inputs: "@json(body('Secret'))" },
        Handled: { type: 'Compose', runAfter: { X: ['Failed'] }, inputs: 'handled' },
      },
      {
        steps: { Secret: { mode: 'mock', outputs: { body: 'private words' } } },
        diagnostic: (note) => notes.push(note),
      },
    );
  assert.equal(actions.X.error.code, 'InvalidTemplate');
  assert.match(actions.X.error.message, /The provided value \(hidden\) cannot be parsed/);
  assert.ok(notes.some((note) => note.error));
  assert.doesNotMatch(JSON.stringify([actions.X, notes]), /private|value: p/);
});
