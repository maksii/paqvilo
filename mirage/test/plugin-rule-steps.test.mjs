// @test-kind contract: Paqvilo declarative rule pluginSteps: a rule that models registered plug-in steps stands aside while one of them runs its own implementation
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { disableSteps, pluginFixture, pluginId } from './plugin-fixture.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';

// Fixture step 6: Create of fx_widget, PostOperation, enabled. The pack handler and the rule both add one fx_log row.
const STEP = pluginId(6);
const rule = (pluginSteps = [STEP]) => ({
  id: 'widget-log',
  entity: 'fx_widget',
  operations: ['create'],
  pluginSteps,
  secondary: [{ entity: 'fx_log', operation: 'create', set: { fx_name: 'from rule' } }],
});

async function fixture(t) {
  const first = await pluginFixture(t),
    initial = first.app.store.snapshot();
  await first.app.close();
  await disableSteps(first.solution, 3, 5);
  await disableSteps(first.solution, 7, 11);
  initial.mappings.fx_log = {
    entitySet: 'fx_logs',
    idColumn: 'fx_logid',
    fields: { fx_name: { type: 'string' } },
  };
  initial.tables.fx_log = [];
  initial.plugins = [rule()];
  initial.presets = {
    ...initial.presets,
    'widget-rules': { name: 'Widget rules', plugins: [rule()] },
    'widget-rules-invalid': { name: 'Invalid widget rules', plugins: [rule(['not-a-step-id'])] },
  };
  const pack = path.join(first.dir, 'rule-steps-pack.mjs');
  await fs.writeFile(
    pack,
    'export default {id:"invented-rule-steps",name:"Invented rule steps",description:"Step handler fixture",matches:()=>true,presets:()=>({}),pluginSteps:{' +
      JSON.stringify(STEP) +
      ':({organizationService})=>{organizationService(null).create("fx_log",{fx_name:"from step"})}}};',
  );
  const app = await createSimulator({
    sourceDir: first.portal,
    solutionRoots: [first.solution],
    initial,
    watch: false,
    dataPacks: [{ id: 'invented-rule-steps', module: pack }],
  });
  ownedFixture(t).add(() => app.close());
  const evaluations = [];
  const observer = app.store.onRuleEvaluated;
  app.store.onRuleEvaluated = (evaluation, span) => {
    evaluations.push(evaluation);
    observer?.(evaluation, span);
  };
  const choose = (mode) =>
    fetch(app.url + '/__sim/api/operations/' + encodeURIComponent('plugin-step:' + STEP), {
      method: mode ? 'PATCH' : 'DELETE',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
      ...(mode ? { body: JSON.stringify({ mode }) } : {}),
    });
  // One Create; answers the fx_log names it added and the rule's evaluation.
  const write = async (title) => {
    const before = app.store.tableRows('fx_log').length;
    evaluations.length = 0;
    await app.store.create('fx_widget', { fx_title: title }, { admin: true });
    return {
      added: app.store
        .tableRows('fx_log')
        .slice(before)
        .map((row) => row.fx_name),
      evaluation: evaluations.find((item) => item.rule === 'widget-log'),
    };
  };
  return { app, choose, write };
}

test('a rule naming an executing plug-in step is skipped with the reason, and applies while the step is a placeholder', async (t) => {
  const { app, choose, write } = await fixture(t);
  assert.equal(app.store.snapshot().plugins[0].pluginSteps[0], STEP);
  // The registered handler runs the step: only its row, and the rule says why it stood aside.
  const executing = await write('Handled');
  assert.deepEqual(executing.added, ['from step']);
  assert.equal(executing.evaluation.result, 'skipped');
  assert.equal(executing.evaluation.reason, 'pluginStepsExecuting');
  assert.deepEqual(executing.evaluation.pluginSteps, [STEP]);
  assert.equal(executing.evaluation.secondaryEffects, 0);
  // Switched to placeholder at runtime, without re-applying a preset: the rule models the step again.
  assert.equal((await choose('placeholder')).status, 200);
  const placeholder = await write('Placeholder');
  assert.deepEqual(placeholder.added, ['from rule']);
  assert.equal(placeholder.evaluation.result, 'applied');
  assert.equal(placeholder.evaluation.reason, undefined);
  // A disabled step runs nothing either, so the rule applies.
  assert.equal((await choose('disabled')).status, 200);
  assert.deepEqual((await write('Disabled')).added, ['from rule']);
  // Back to the source default (the handler): skipped again.
  assert.equal((await choose(null)).status, 200);
  assert.deepEqual((await write('Handled again')).added, ['from step']);
});

test('re-applying a preset keeps a rule skipped while its step executes; an invalid pluginSteps value is refused', async (t) => {
  const { app, write } = await fixture(t);
  await app.store.applyPreset('widget-rules');
  assert.deepEqual(app.store.snapshot().plugins[0].pluginSteps, [STEP]);
  const reapplied = await write('After preset');
  assert.deepEqual(reapplied.added, ['from step']);
  assert.equal(reapplied.evaluation.reason, 'pluginStepsExecuting');
  const plugins = app.store.snapshot().plugins;
  await assert.rejects(app.store.applyPreset('widget-rules-invalid'), /pluginSteps/);
  assert.deepEqual(app.store.snapshot().plugins, plugins);
  for (const value of ['not-an-array', [], [42], ['{' + STEP + '}']])
    await assert.rejects(
      app.store.replaceState({ ...app.store.snapshot(), plugins: [rule(value)] }),
      /pluginSteps/,
      JSON.stringify(value),
    );
});
