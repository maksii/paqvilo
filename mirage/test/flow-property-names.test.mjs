// @test-kind observation: hosted cloud flows recorded 2026-12-22 (215 expressions, two runs that agree): property names match without letter case, the exact spelling first, then the first key of the object
import test from 'node:test';
import assert from 'node:assert/strict';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { stringifyExactJson } from '../lib/exact-numeric.mjs';
import { evaluateFlowTriggerConditions, executeFlowDefinition, resolveFlowValue } from '../lib/flow-runtime.mjs';

const state = (input = {}) => ({ input, variables: {}, parameters: {}, results: {}, items: [] });
// The value as JSON text, so that the order and the spelling of the keys are compared too.
const text = (expression, input) => stringifyExactJson(resolveFlowValue('@' + expression, state(input)));
const table = (rows) => [rows.map(([expression]) => [expression, text(expression)]), rows];
const definition = (actions, trigger = {}) => ({
  triggers: { manual: { type: 'Request', kind: 'Button', ...trigger } },
  actions,
});
const compose = (inputs, after) => ({
  type: 'Compose',
  runAfter: after ? { [after]: ['Succeeded', 'Failed'] } : {},
  inputs,
});
const run = async (actions, options) =>
  (
    await executeFlowDefinition({
      definition: definition(actions),
      input: {},
      context: { background: true },
      ...options,
    })
  ).actions;
// The error of a failed action, on the action itself or in its outputs.
const errorOf = (action) => action.error ?? action.outputs.error;

test('an indexer and a dot read a property in any letter case, with and without "?"', () => {
  for (const optional of ['', '?'])
    assert.deepEqual(
      ...table([
        [`json('{"A":1}')${optional}['a']`, '1'],
        [`json('{"a":1}')${optional}['A']`, '1'],
        [`json('{"A":1}')${optional}.a`, '1'],
        [`json('{"body":{"Inner":{"key":1}}}')${optional}['Body']${optional}['inner']${optional}['KEY']`, '1'],
      ]),
    );
  assert.equal(text(`json('{"A":1}')?['b']`), 'null');
});

test('the exact spelling wins, else the first key of the object', () => {
  assert.deepEqual(
    ...table([
      [`json('{"a":1,"A":2}')['a']`, '1'],
      [`json('{"a":1,"A":2}')['A']`, '2'],
      [`json('{"A":2,"a":1}')['a']`, '1'],
      [`json('{"A":2,"a":1}')['A']`, '2'],
      [`json('{"ab":1,"AB":2}')['Ab']`, '1'],
      [`json('{"AB":2,"ab":1}')['Ab']`, '2'],
      [`json('{"a":1,"A":2}')`, '{"a":1,"A":2}'],
    ]),
  );
});

test('letters outside ASCII match without case, one character for one', () => {
  assert.deepEqual(
    ...table([
      [`json('{"É":1}')?['é']`, '1'],
      [`json('{"σ":1}')?['ς']`, '1'],
      [`json('{"\u212a":1}')?['K']`, '1'],
      [`json('{"\u212a":1}')?['k']`, '1'],
      [`json('{"ı":1}')?['I']`, 'null'],
      [`json('{"ß":1}')?['ss']`, 'null'],
    ]),
  );
});

test('contains, setProperty and removeProperty find a key like an indexer', () => {
  assert.deepEqual(
    ...table([
      [`contains(json('{"A":1}'), 'a')`, 'true'],
      [`contains(json('{"A":1}'), 'b')`, 'false'],
      // The key keeps its spelling and moves to the end, also when the name is exact.
      [`setProperty(json('{"A":1}'), 'a', 2)`, '{"A":2}'],
      [`setProperty(json('{"A":1,"b":5}'), 'a', 2)`, '{"b":5,"A":2}'],
      [`setProperty(json('{"A":1,"b":5}'), 'A', 2)`, '{"b":5,"A":2}'],
      [`setProperty(json('{"a":1,"A":2}'), 'a', 3)`, '{"A":2,"a":3}'],
      [`removeProperty(json('{"A":1}'), 'a')`, '{}'],
      [`removeProperty(json('{"ab":1,"AB":2}'), 'Ab')`, '{"AB":2}'],
    ]),
  );
});

test('union, intersection and equals compare key names with their case', () => {
  assert.deepEqual(
    ...table([
      [`union(json('{"A":1}'), json('{"a":2}'))`, '{"A":1,"a":2}'],
      [`union(json('{"x":{"A":1}}'), json('{"x":{"B":2}}'))`, '{"x":{"B":2}}'],
      [`intersection(json('{"A":1}'), json('{"a":1}'))`, '{}'],
      [`equals(json('{"A":1}'), json('{"a":1}'))`, 'false'],
      [`equals('A', 'a')`, 'false'],
    ]),
  );
});

test('trigger, action, variable and loop values are read in any letter case', async () => {
  const actions = await run(
    {
      Var: {
        type: 'InitializeVariable',
        inputs: { variables: [{ name: 'v', type: 'object', value: { A: 1 } }] },
      },
      Trigger: compose(
        ["@triggerBody()?['name']", "@triggerBody()['Name']", "@triggerOutputs()?['Body']?['NAME']"],
        'Var',
      ),
      Path: compose("@triggerOutputs()?['Body/name']", 'Trigger'),
      Variable: compose("@variables('v')['a']", 'Path'),
      Select: {
        type: 'Select',
        runAfter: { Variable: ['Succeeded'] },
        inputs: { from: [{ A: 1 }], select: { value: "@item()['a']" } },
      },
      Loop: {
        type: 'Foreach',
        runAfter: { Select: ['Succeeded'] },
        foreach: '@createArray(json(\'{"A":1}\'))',
        actions: { Each: compose("@items('Loop')['a']") },
      },
      Body: compose("@first(body('Select'))?['VALUE']", 'Loop'),
    },
    { input: { Name: 'Contoso' } },
  );
  const outputs = (name) => actions[name].outputs;
  assert.deepEqual(outputs('Trigger'), ['Contoso', 'Contoso', 'Contoso']);
  assert.equal(outputs('Path'), 'Contoso');
  assert.equal(outputs('Variable'), 1);
  assert.deepEqual(outputs('Select').body, [{ value: 1 }]);
  assert.equal(actions.Loop.status, 'Succeeded');
  assert.equal(outputs('Body'), 1);
});

test('conditions and trigger conditions read a property in any letter case', async () => {
  const actions = await run(
    {
      Check: {
        type: 'If',
        expression: {
          and: [{ equals: ["@triggerBody()?['KIND']", 'order'] }, { contains: ['@triggerBody()', 'KIND'] }],
        },
        actions: { Yes: compose('yes') },
        else: { actions: { No: compose('no') } },
      },
    },
    { input: { Kind: 'order' } },
  );
  assert.deepEqual([actions.Yes.status, actions.No.status], ['Succeeded', 'Skipped']);
  const conditional = definition(
    {},
    { conditions: [{ expression: "@equals(triggerOutputs()?['Body/KIND'], 'order')" }] },
  );
  assert.equal(evaluateFlowTriggerConditions(conditional, { input: { Kind: 'order' } }), true);
  assert.equal(evaluateFlowTriggerConditions(conditional, { input: { Kind: 'other' } }), false);
});

test('the answer of an ApiConnection action of a Logic Apps workflow is read in any letter case', async () => {
  const operations = { POST: () => ({ statusCode: 201, headers: { 'x-count': '1' }, body: { Quantity: 2 } }) };
  const actions = await run(
    {
      Send: {
        type: 'ApiConnection',
        inputs: { host: { connection: { referenceName: 'orders' } }, method: 'post', path: '/records', body: {} },
      },
      Read: compose(
        ["@outputs('Send')?['StatusCode']", "@outputs('Send')?['Headers']?['X-Count']", "@body('Send')?['quantity']"],
        'Send',
      ),
    },
    {
      connectors: createConnectorRuntime({
        packs: [{ id: 'local', connectors: { 'logicapps.orders': { operations } } }],
        connections: { orders: { connector: 'logicapps.orders', provider: 'pack:local' } },
      }),
    },
  );
  assert.deepEqual(actions.Read.outputs, [201, '1', 2]);
});

const MISSING =
  "The template language expression 'json('{\"A\":1}')['b']' cannot be evaluated because property 'b' doesn't exist, available properties are 'A'. Please see https://aka.ms/logicexpressions for usage details.";
test('a missing property without "?" and addProperty of a known one fail with the recorded reasons', async () => {
  const actions = await run({
    Read: compose(`@json('{"A":1}')['b']`),
    Add: compose(`@addProperty(json('{"A":1}'), 'a', 2)`, 'Read'),
    Done: compose('done', 'Add'),
  });
  assert.deepEqual([actions.Read.status, actions.Add.status], ['Failed', 'Failed']);
  assert.ok(errorOf(actions.Read).message.includes(MISSING), errorOf(actions.Read).message);
  assert.ok(
    errorOf(actions.Add).message.includes(
      `The template language function 'addProperty' expects the property to not exist in the object. Unable to add property 'a' to '{\r\n  "A": 1\r\n}' as it already exists.`,
    ),
    errorOf(actions.Add).message,
  );
});

test('a missing property in a Select fails with the map of the Select', async () => {
  const actions = await run({
    Try: {
      type: 'Scope',
      actions: { Map: { type: 'Select', inputs: { from: [{ A: 1 }], select: { value: "@item()['b']" } } } },
    },
    Result: compose("@first(result('Try'))", 'Try'),
  });
  const message =
    "The execution of template action 'Map' failed: The evaluation of 'query' action 'where' expression '{\r\n  \"value\": \"@item()['b']\"\r\n}' failed: 'The template language expression 'item()['b']' cannot be evaluated because property 'b' doesn't exist, available properties are 'A'. Please see https://aka.ms/logicexpressions for usage details.'.";
  assert.deepEqual(errorOf(actions.Map), { code: 'InvalidTemplate', message });
  assert.deepEqual(
    [actions.Result.outputs.code, actions.Result.outputs.error],
    ['InvalidTemplate', { code: 'InvalidTemplate', message }],
  );
});

// @test-kind security: the error of a run with secure values names the property and never quotes the object
test('the error of a Select in a sealed run leaves the object out', async () => {
  const select = { value: "@addProperty(item(), 'a', 2)" };
  const map = async (sealed) => {
    const actions = await run(
      {
        Map: { type: 'Select', inputs: { from: [{ A: 'invented-secret' }], select } },
        Done: compose('done', 'Map'),
      },
      { sealed },
    );
    return errorOf(actions.Map).message;
  };
  assert.match(await map(false), /property 'a' to '\{\r\n {2}"A": "invented-secret"\r\n\}' as it already exists/);
  const sealed = await map(true);
  assert.match(sealed, /property 'a' to '\(hidden\)' as it already exists/);
  assert.doesNotMatch(sealed, /invented-secret/);
});

// @test-kind contract: names of the object model stay refused in any spelling, and a text or a list has no properties by name
test('unsafe names and the members of a text or a list are not matched', () => {
  const expression = (name) => resolveFlowValue(`@triggerBody()?['${name}']`, state(JSON.parse('{"constructor":1}')));
  for (const name of ['constructor', 'Constructor', '__proto__'])
    assert.throws(() => expression(name), { message: 'Unsafe flow property.' });
  assert.throws(() => text(`setProperty(json('{"constructor":1}'), 'Constructor', 2)`), {
    message: 'Unsafe flow property.',
  });
  assert.equal(text(`createArray(1)?['Length']`), 'null');
});
