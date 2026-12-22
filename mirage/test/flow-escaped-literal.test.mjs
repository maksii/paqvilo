// @test-kind observation: a solution-imported manual cloud flow run twice with equal outputs, recorded 2026-12-22: Select in text and key/value form with one and two @ signs
import test from 'node:test';
import assert from 'node:assert/strict';
import { executeFlowDefinition } from '../lib/flow-runtime.mjs';

const ITEM = "item()?['new_code']";

async function selected(select) {
  // The recorded flow was started by hand. A scheduled trigger returns every action result here; a Select does not
  // depend on the trigger.
  const definition = {
    triggers: { daily: { type: 'Recurrence', recurrence: { frequency: 'Day', interval: 1 } } },
    actions: {
      Rows: { type: 'Compose', inputs: [{ new_code: 'A' }, { new_code: 'B' }], runAfter: {} },
      Out: { type: 'Select', inputs: { from: "@outputs('Rows')", select }, runAfter: { Rows: ['Succeeded'] } },
    },
  };
  const result = await executeFlowDefinition({ definition, input: {} });
  assert.equal(result.actions.Out.status, 'Succeeded');
  return result.actions.Out.outputs.body;
}

test('a Select value with one @ is evaluated for each row', async () => {
  assert.deepEqual(await selected(`@${ITEM}`), ['A', 'B']);
  assert.deepEqual(await selected({ code: `@${ITEM}` }), [{ code: 'A' }, { code: 'B' }]);
});

test('a Select value with two @ signs is written literally with one @ removed', async () => {
  assert.deepEqual(await selected(`@@${ITEM}`), [`@${ITEM}`, `@${ITEM}`]);
  assert.deepEqual(await selected({ code: `@@${ITEM}` }), [{ code: `@${ITEM}` }, { code: `@${ITEM}` }]);
});
