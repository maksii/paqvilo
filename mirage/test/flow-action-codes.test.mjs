// @test-kind observation: recorded on hosted flows, 2026-12-23 and 2026-12-24, two runs each: actions() holds the code that result() reports for a succeeded, a skipped, a failed and a timed out action, and none for a succeeded condition, switch, loop or scope
import test from 'node:test';
import assert from 'node:assert/strict';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { executeFlowDefinition } from '../lib/flow-runtime.mjs';

const compose = (inputs = 'ran', runAfter = {}) => ({ type: 'Compose', inputs, runAfter });
const ENDED = ['Succeeded', 'Failed', 'Skipped', 'TimedOut'];
const child = { type: 'Workflow', inputs: { host: { workflowReferenceName: 'x_child' }, body: {} } };
const http = { type: 'Http', inputs: { method: 'POST', uri: 'https://contoso.example/' } };
const connector = {
  type: 'OpenApiConnection',
  inputs: { host: { apiId: '/apis/shared_contoso', operationId: 'Get' }, parameters: {} },
};
// [status, code of actions('X'), code of the entry of X in result('S')] for an action X; a call in it answers `answer`.
async function codes(action, { answer, before = {} } = {}) {
  const run = await executeFlowDefinition({
    definition: {
      triggers: { manual: { type: 'Request', kind: 'Button' } },
      actions: {
        S: { type: 'Scope', actions: { ...before, X: action } },
        Read: compose(
          [
            "@actions('X')?['status']",
            "@actions('X')?['code']",
            "@first(body('Entry'))?['code']",
            "@contains(actions('X'),'code')",
          ],
          { Entry: ['Succeeded'] },
        ),
        Entry: {
          type: 'Query',
          inputs: { from: "@result('S')", where: "@equals(item()?['name'],'X')" },
          runAfter: { S: ENDED },
        },
      },
    },
    input: {},
    connectors: {
      ...createConnectorRuntime({}),
      supports: () => true,
      resolve: () => ({ connectorId: 'http', provider: 'http', settings: {} }),
      invoke: async () => answer,
    },
    context: { background: true },
  });
  const [status, code, reported, present] = run.actions.Read.outputs;
  return { status, code: present ? code : 'none', reported };
}
const same = (status, code) => ({ status, code, reported: code });

test('a succeeded call has the code OK, a child flow that of its answer', async () => {
  for (const action of [compose(), connector, http, child])
    assert.deepEqual(await codes(action, { answer: { statusCode: 200, body: 'ran' } }), same('Succeeded', 'OK'));
  for (const [statusCode, code] of [
    [201, 'Created'],
    [202, 'Accepted'],
  ])
    assert.deepEqual(await codes(child, { answer: { statusCode, body: 'ran' } }), same('Succeeded', code));
});

test('a skipped action has the code ActionSkipped', async () => {
  const before = { Before: compose() };
  const runAfter = { Before: ['Failed'] };
  assert.deepEqual(await codes(compose('x', runAfter), { before }), same('Skipped', 'ActionSkipped'));
  const condition = { type: 'If', expression: { equals: [1, 1] }, runAfter, actions: { Inner: compose() } };
  assert.deepEqual(await codes(condition, { before }), same('Skipped', 'ActionSkipped'));
});

test('a failed action has the code of its answer or of its error', async () => {
  for (const [action, statusCode, code] of [
    [http, 404, 'NotFound'],
    [http, 429, '429'],
    [child, 429, 'TooManyRequests'],
    [child, 500, 'InternalServerError'],
  ])
    assert.deepEqual(await codes(action, { answer: { statusCode, body: {} } }), same('Failed', code));
  const schema = { type: 'object', properties: { a: { type: 'integer' } } };
  for (const [action, code] of [
    [compose("@int('x')"), 'BadRequest'],
    [{ type: 'Query', inputs: { from: [1], where: "@equals(int('x'),1)" } }, 'InvalidTemplate'],
    [{ type: 'Select', inputs: { from: 'abc', select: '@item()' } }, 'BadRequest'],
    [{ type: 'ParseJson', inputs: { content: { a: 'x' }, schema } }, 'ValidationFailed'],
    [{ type: 'If', expression: "@string('abc')", actions: {} }, 'ExpressionEvaluationFailed'],
    [{ type: 'If', expression: "@equals(int('x'),1)", actions: {} }, 'BadRequest'],
  ])
    assert.deepEqual(await codes(action), same('Failed', code), JSON.stringify(action));
});

test('a condition, switch, loop or scope has a code only when it failed', async () => {
  const groups = (inner) => [
    { type: 'Scope', actions: { Inner: inner } },
    { type: 'If', expression: { equals: [1, 1] }, actions: { Inner: inner } },
    { type: 'Switch', expression: 'a', cases: { A: { case: 'a', actions: { Inner: inner } } } },
    { type: 'Foreach', foreach: [1], actions: { Inner: inner } },
    { type: 'Until', expression: '@equals(1,1)', limit: { count: 2 }, actions: { Inner: inner } },
  ];
  for (const group of groups(compose())) {
    const { status, code } = await codes(group);
    assert.deepEqual([status, code], ['Succeeded', 'none'], group.type);
  }
  for (const group of groups(compose("@int('x')")))
    assert.deepEqual(await codes(group), same('Failed', 'ActionFailed'), group.type);
});
