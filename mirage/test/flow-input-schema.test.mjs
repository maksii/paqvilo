// @test-kind contract: Paqvilo's designed runtime input validation for flow triggers, on invented schemas and bodies.
import test from 'node:test';
import assert from 'node:assert/strict';
import { executeFlowDefinition, inspectFlowTrigger, validateFlowInput } from '../lib/flow-runtime.mjs';
import { parseExactJson } from '../lib/exact-numeric.mjs';

function rejected(value, schema) {
  assert.throws(
    () => validateFlowInput(value, schema),
    (error) => error.code === 'InvalidRequest',
  );
}
function unsupported(schema, value = null) {
  assert.throws(
    () => validateFlowInput(value, schema),
    (error) => error.code === 'LocalFlowUnsupported',
  );
}
const parse = (content, schema) =>
  executeFlowDefinition({
    definition: {
      triggers: { manual: { type: 'Request', kind: 'Button' } },
      actions: {
        Parse: { type: 'ParseJson', inputs: { content, schema } },
        Reply: {
          type: 'Response',
          runAfter: { Parse: ['Succeeded', 'Failed'] },
          inputs: {
            body: {
              status: "@actions('Parse')['status']",
              outputs: "@outputs('Parse')",
              error: "@actions('Parse')?['error']",
            },
          },
        },
      },
    },
    input: {},
  });

test('enum comparison charges wide early mismatches and distinguishes array length for local inputs', async () => {
  const wide = Object.fromEntries(Array.from({ length: 20000 }, (_, index) => [`field${index}`, index]));
  unsupported({ enum: [wide] }, {});
  unsupported({ enum: [{}] }, wide);
  rejected(Array(1), { type: 'array', enum: [[]] });
  rejected([], { type: 'array', enum: [Array(1)] });
  validateFlowInput([], { type: 'array', enum: [[]] });
  const result = await parse(Array(1), { type: 'array', enum: [[]] });
  assert.equal(result.body.status, 'Failed');
  assert.equal(result.body.error.code, 'ValidationFailed');
});

test('allOf checks every schema independently together with sibling constraints', () => {
  const schema = { type: 'object', allOf: [{ required: ['x_name'] }, { properties: { x_name: { type: 'string' } } }] };
  validateFlowInput({ x_name: 'local' }, schema);
  rejected({}, schema);
  rejected({ x_name: 1 }, schema);
  rejected('local', schema);
  rejected(
    { x_name: 'local' },
    {
      allOf: [{ type: 'object', additionalProperties: false }, { properties: { x_name: { type: 'string' } } }],
    },
  );
});

test('anyOf accepts one or several matches while oneOf requires exactly one', () => {
  const branches = [{ type: 'integer' }, { type: 'number' }];
  validateFlowInput(2, { anyOf: branches });
  validateFlowInput(2.5, { oneOf: branches });
  rejected(2, { oneOf: branches });
  rejected('2', { anyOf: branches });
  rejected('2', { oneOf: branches });
  validateFlowInput(null, { oneOf: [{ type: 'null' }, { type: 'string' }] });
});

test('composition uses exact numeric values without converting integers to double or coercing enum types', () => {
  const exact = parseExactJson('9007199254740993');
  validateFlowInput(exact, { oneOf: [{ type: 'integer', enum: [exact] }, { type: 'string' }] });
  rejected(exact, { oneOf: [{ type: 'integer' }, { type: 'number' }] });
  rejected(exact, { enum: ['9007199254740993'] });
  rejected(true, { enum: [1] });
  validateFlowInput(parseExactJson('1.50'), { enum: [1.5] });
});

test('boolean nested schemas and schema-valued additional properties cannot silently pass rejected values', () => {
  validateFlowInput('anything', true);
  rejected('anything', false);
  validateFlowInput('local', { oneOf: [false, { type: 'string' }] });
  rejected({ x_hidden: 1 }, { properties: { x_hidden: false } });
  rejected([1], { items: false });
  validateFlowInput({}, { properties: { x_hidden: false }, items: false });
  validateFlowInput({ x_name: 'local' }, { additionalProperties: { type: 'string' } });
  rejected({ x_name: 1 }, { additionalProperties: { type: 'string' } });
});

test('closed objects retain the undeclared-property diagnostic independently of false schemas', () => {
  assert.throws(
    () => validateFlowInput({ x_extra: true }, { type: 'object', additionalProperties: false }),
    (error) =>
      error.code === 'InvalidRequest' &&
      error.message === 'Cloud-flow input body contains undeclared property x_extra.',
  );
  assert.throws(
    () => validateFlowInput(true, false),
    (error) =>
      error.code === 'InvalidRequest' && error.message === 'Cloud-flow input body is rejected by a false schema.',
  );
});

test('enum structural equality preserves member order independence and exact nested numeric semantics', () => {
  const expected = parseExactJson('{"x_rows":[9007199254740993,1.50],"x_flag":true}');
  validateFlowInput(parseExactJson('{"x_flag":true,"x_rows":[9007199254740993,1.5]}'), { enum: [expected] });
  rejected(parseExactJson('{"x_flag":1,"x_rows":[9007199254740993,1.5]}'), { enum: [expected] });
  rejected(parseExactJson('{"x_flag":true,"x_rows":["9007199254740993",1.5]}'), { enum: [expected] });
});

test('enum comparisons share depth and work limits rather than overflowing or bypassing alternatives', () => {
  let value = 0,
    expected = 0;
  for (let index = 0; index < 12000; index++) {
    value = { x_child: value };
    expected = { x_child: expected };
  }
  assert.throws(
    () => validateFlowInput(value, { anyOf: [true, { enum: [expected] }] }),
    (error) => error.code === 'LocalFlowUnsupported' && /nesting limit/.test(error.message),
  );
  const wide = Array(10010).fill(1);
  assert.throws(
    () => validateFlowInput([...wide], { enum: [wide] }),
    (error) => error.code === 'LocalFlowUnsupported' && /validation work limit/.test(error.message),
  );
});

test('malformed composition declarations are explicit capability errors', () => {
  for (const keyword of ['allOf', 'anyOf', 'oneOf'])
    for (const branches of [[], {}, null, [{ type: 'string' }, 7]]) unsupported({ [keyword]: branches });
  for (const schema of [
    { type: [] },
    { type: [['string']] },
    { type: 'unknown' },
    { enum: [] },
    { required: 'x_name' },
    { properties: [] },
    { items: [] },
  ])
    unsupported(schema);
});

test('unsupported assertions and references cannot be swallowed by a matching anyOf branch', () => {
  for (const branch of [
    { $ref: 'https://example.invalid/schema.json' },
    { $ref: '#/$defs/local' },
    { type: 'number', minimum: 0 },
    { type: 'string', pattern: '^x' },
    { not: { type: 'string' } },
  ])
    unsupported({ anyOf: [true, branch] }, 'local');
});

test('schema depth and evaluation work limits remain errors across alternatives', () => {
  let schema = { type: 'string' };
  for (let index = 0; index < 33; index++) schema = { anyOf: [schema] };
  unsupported(schema, 'local');
  assert.throws(
    () =>
      validateFlowInput(Array(3500).fill(1), {
        type: 'array',
        items: { anyOf: [{ type: 'integer' }, { type: 'number' }] },
      }),
    /validation work limit/,
  );
});

test('flat schema assertions and repeated object scans share the bounded validation work', async () => {
  const names = Array.from({ length: 10001 }, (_, index) => 'x_' + index),
    value = Object.fromEntries(names.map((name) => [name, 1]));
  for (const schema of [{ required: names }, { type: Array(10001).fill('object') }])
    assert.throws(
      () => validateFlowInput(value, schema),
      (error) => error.code === 'LocalFlowUnsupported' && /work limit/.test(error.message),
    );
  assert.throws(
    () => validateFlowInput(value, {}),
    (error) => error.code === 'LocalFlowUnsupported' && /work limit/.test(error.message),
  );
  const smaller = Object.fromEntries(names.slice(0, 200).map((name) => [name, 1]));
  assert.throws(
    () => validateFlowInput(smaller, { anyOf: Array(60).fill({ required: Object.keys(smaller).slice(0, 100) }) }),
    (error) => error.code === 'LocalFlowUnsupported' && /work limit/.test(error.message),
  );
  const answer = await parse(value, { required: names });
  assert.equal(answer.body.status, 'Failed');
  assert.equal(answer.body.error.code, 'LocalFlowUnsupported');
  validateFlowInput(smaller, { required: Object.keys(smaller) });
});

test('ParseJson composition failures use its actual failure branch and successful bodies remain typed', async () => {
  const schema = {
    type: 'object',
    properties: { x_code: { oneOf: [{ type: 'string' }, { type: 'boolean' }] } },
    required: ['x_code'],
  };
  const failed = await parse({ x_code: 5 }, schema);
  assert.equal(failed.body.status, 'Failed');
  assert.equal(failed.body.error.code, 'ValidationFailed');
  for (const content of [{ x_code: 'local' }, { x_code: false }]) {
    const answer = await parse(content, schema);
    assert.deepEqual(answer.body, { status: 'Succeeded', outputs: { body: content }, error: null });
  }
  const overlapping = await parse(2, { oneOf: [{ type: 'integer' }, { type: 'number' }] });
  assert.equal(overlapping.body.error.code, 'ValidationFailed');
  const matching = await parse('2', { anyOf: [{ type: 'integer' }, { type: 'number' }] });
  assert.equal(matching.body.status, 'Succeeded');
});

test('ParseJson preserves unsupported schema errors instead of claiming an ordinary validation mismatch', async () => {
  const answer = await parse({}, { anyOf: [true, { $ref: 'https://example.invalid/schema.json' }] });
  assert.equal(answer.body.status, 'Failed');
  assert.equal(answer.body.error.code, 'LocalFlowUnsupported');
});

test('a failing composed Request schema prevents every action from executing', () => {
  const definition = {
    triggers: {
      manual: {
        type: 'Request',
        kind: 'Button',
        inputs: { schema: { oneOf: [{ type: 'array' }, { type: 'string' }] } },
      },
    },
    actions: { Reply: { type: 'Response', inputs: { body: 'must not run' } } },
  };
  assert.throws(
    () => executeFlowDefinition({ definition, input: 1 }),
    (error) => error.code === 'InvalidRequest',
  );
});

// @test-kind compatibility: Microsoft Learn, "Add a request trigger" (connectors-native-reqres): the body is checked against the schema only when Schema Validation is set to On, and only then a mismatch answers HTTP 400.
test('an Http request trigger checks its body against the schema only with EnableSchemaValidation', async () => {
  const schema = { type: 'object', properties: { n: { type: 'string' } } };
  const flow = (trigger) => ({
    triggers: { manual: trigger },
    actions: { Echo: { type: 'Compose', inputs: "@triggerBody()?['n']", runAfter: {} } },
  });
  const http = (extra = {}) => flow({ type: 'Request', kind: 'Http', inputs: { schema }, ...extra });
  const enabled = { operationOptions: 'EnableSchemaValidation' };
  const run = (definition) => executeFlowDefinition({ definition, input: { n: 5 }, context: { background: true } });

  assert.equal((await run(http())).status, 'Succeeded');
  assert.equal(inspectFlowTrigger(http(enabled)).supported, true);
  assert.equal(inspectFlowTrigger(http({ operationOptions: 'Sequential' })).supported, false);
  await assert.rejects(
    async () => run(http(enabled)),
    (error) => error.status === 400 && error.code === 'InvalidRequest',
  );
  await assert.rejects(
    async () => run(flow({ type: 'Request', kind: 'Button', inputs: { schema } })),
    (error) => error.code === 'InvalidRequest',
  );
});

test('the evaluation limit grows with the rows of a value and names itself', () => {
  const row = { type: 'object', required: ['x_name'], properties: { x_name: { type: 'string' } } };
  for (let index = 0; index < 20; index++) row.properties['x_' + index] = { type: ['integer', 'null'] };
  const schema = { type: 'array', items: row },
    value = Array.from({ length: 2000 }, (_, index) => ({
      x_name: 'row ' + index,
      ...Object.fromEntries(
        Array.from({ length: 20 }, (_unused, column) => ['x_' + column, column % 3 ? column : null]),
      ),
    }));
  validateFlowInput(value, schema);
  // A wrong value in the last row is a mismatch, not a limit.
  value.at(-1).x_3 = 'text';
  assert.throws(() => validateFlowInput(value, schema), { code: 'InvalidRequest', message: /\[1999\]\.x_3/ });
  assert.throws(() => validateFlowInput(Array(10_001).fill(1), { items: true }), {
    code: 'LocalFlowUnsupported',
    message: /validation work limit of 10000 evaluation checks/,
  });
  // The limit has an end: a schema whose branches multiply the work of many rows is refused.
  value.at(-1).x_3 = 3;
  const heavy = { items: { allOf: Array(40).fill({ properties: row.properties }) } };
  assert.throws(() => validateFlowInput(value, heavy), {
    code: 'LocalFlowUnsupported',
    message: /validation work limit of 1000000 evaluation checks/,
  });
});

test('the schema traversal keeps its limit whatever the value holds', () => {
  const value = Array.from({ length: 100 }, () => ({ x_name: 'x' }));
  assert.throws(() => validateFlowInput(value, { items: { required: Array(10_001).fill('x_name') } }), {
    code: 'LocalFlowUnsupported',
    message: /validation work limit of 10000 schema traversal checks/,
  });
});
