// @test-kind contract: how Mirage applies the recorded name rules (mirage/test/parity/cases/flow-definition/name-letter-case.json) inside scopes, branches and its own checks
import test from 'node:test';
import assert from 'node:assert/strict';
import { executeFlowDefinition, inspectFlowDefinition } from '../lib/flow-runtime.mjs';

const compose = (inputs, after) => ({
  type: 'Compose',
  inputs,
  runAfter: after ? { [after]: ['Succeeded'] } : {},
});
const flow = (actions) => ({ triggers: { manual: { type: 'Request', kind: 'Button' } }, actions });
const run = (actions) => executeFlowDefinition({ definition: flow(actions), input: {}, context: { background: true } });

test('a runAfter key in another letter case orders the actions of a scope and of a branch', async () => {
  const branch = { Second: compose("@outputs('first')", 'FIRST'), First: compose('one') };
  const definition = {
    Group: { type: 'Scope', actions: branch, runAfter: {} },
    Check: {
      type: 'If',
      expression: { equals: [1, 1] },
      actions: {},
      else: { actions: branch },
      runAfter: { group: ['Succeeded'] },
    },
    Choice: {
      type: 'Switch',
      expression: 'a',
      cases: { A: { case: 'a', actions: branch } },
      default: { actions: branch },
      runAfter: { CHECK: ['Succeeded'] },
    },
  };
  const source = structuredClone(definition);
  const { actions } = await run(definition);
  assert.deepEqual([actions.Second.outputs, actions.Choice.status], ['one', 'Succeeded']);
  assert.deepEqual(definition, source, 'the definition itself is unchanged');
});

test('a runAfter key that names no action, or one action twice, and a cycle stay refused', () => {
  const errors = (actions) => inspectFlowDefinition(flow(actions)).errors;
  assert.deepEqual(errors({ One: compose(1), Two: compose(2, 'other') }), ['Invalid runAfter dependency Two/other']);
  const twice = { ...compose(2), runAfter: { One: ['Succeeded'], one: ['Failed'] } };
  assert.deepEqual(errors({ One: compose(1), Two: twice }), ['Invalid runAfter dependency Two/one']);
  assert.ok(errors({ One: compose(1, 'two'), Two: compose(2, 'one') }).some((error) => error.includes('cycle')));
});

test('a mocked action may read what the flow does not have', () => {
  const actions = { Reads: compose("@outputs('Absent')") };
  assert.equal(inspectFlowDefinition(flow(actions)).supported, false);
  assert.equal(inspectFlowDefinition(flow(actions), { Reads: { mode: 'mock', outputs: 1 } }).supported, true);
  const nested = {
    Each: { type: 'Foreach', foreach: [1], actions: { Inner: compose('in') }, runAfter: {} },
    Reads: compose("@outputs('inner')", 'Each'),
  };
  assert.equal(inspectFlowDefinition(flow(nested)).supported, true);
});
