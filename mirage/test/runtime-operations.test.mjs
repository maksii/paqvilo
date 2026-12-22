// @test-kind contract: docs/public-api.md (Connect to a running local runtime) and mirage/docs/operations.md (Change several operations at once): the testing client lists and changes operations and plug-in rules, and answers receipts.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createSimulator } from '../server.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { connectRuntime } from '../testing/runtime.mjs';
import { buildAssembly } from './clr-assembly-fixture.mjs';
import { disableSteps, pluginFixture, pluginId } from './plugin-fixture.mjs';
import { FLOW_KEY, startAdminHosts } from './support/admin-hosts.mjs';

const UPLOADED_TYPE = 'Invented.WidgetRules.Validate';
const PLAIN_TYPE = 'Invented.PlainRules.Check';
const step = (n) => `plugin-step:${pluginId(n)}`;
const modes = async (runtime) => Object.fromEntries((await runtime.operations()).map(({ key, mode }) => [key, mode]));

// An assembly image that declares the type stands in for compiled bytes: no step runs in these tests.
const assemblyXml = (id, type, { file } = {}) => {
  const name = type.slice(0, type.lastIndexOf('.'));
  const content = file ? `<FileName>/PluginAssemblies/${name}/${name}.dll</FileName>` : '';
  return `<PluginAssembly PluginAssemblyId="{${pluginId(id)}}"><Name>${name}</Name><Version>1.0.0.0</Version><IsolationMode>2</IsolationMode><SourceType>0</SourceType>${content}<PluginTypes><PluginType PluginTypeId="{${pluginId(id + 1)}}"><TypeName>${type}</TypeName></PluginType></PluginTypes></PluginAssembly>`;
};

// Steps 3 to 9 run the uploaded assembly and step 10 is disabled; step 11 belongs to an assembly without content.
async function uploadedSteps(t, options = {}) {
  const fixture = await pluginFixture(t);
  const initial = { ...fixture.app.store.snapshot(), ...options.state };
  await fixture.app.close();
  const write = async (type, id, dll) => {
    const name = type.slice(0, type.lastIndexOf('.'));
    const folder = path.join(fixture.solution, 'PluginAssemblies', name);
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, `${name}.xml`), assemblyXml(id, type, { file: dll }));
    if (dll) await fs.writeFile(path.join(folder, `${name}.dll`), dll);
  };
  await write(
    UPLOADED_TYPE,
    1,
    buildAssembly({
      name: 'Invented.WidgetRules',
      typeRefs: ['System.Object', 'Microsoft.Xrm.Sdk.IPlugin'],
      typeDefs: [{ full: UPLOADED_TYPE, base: 'System.Object', interfaces: ['Microsoft.Xrm.Sdk.IPlugin'] }],
    }),
  );
  await write(PLAIN_TYPE, 21);
  const plain = path.join(fixture.solution, 'SdkMessageProcessingSteps', `${pluginId(11)}.xml`);
  await fs.writeFile(plain, (await fs.readFile(plain, 'utf8')).replace(pluginId(2), pluginId(22)));
  await disableSteps(fixture.solution, 10, 10);
  const sim = await createSimulator({
    sourceDir: fixture.portal,
    solutionRoots: [fixture.solution],
    initial,
    watch: false,
    ...options.simulator,
  });
  ownedFixture(t).add(() => sim.close());
  return { sim, runtime: await connectRuntime({ origin: sim.url }) };
}

test('operations() lists the inventory and setOperation() changes and resets one on both hosts', async (t) => {
  const [portal, standalone] = await startAdminHosts(t);
  const hosted = await uploadedSteps(t);
  for (const [name, sim, key] of [
    ['standalone', standalone.sim, FLOW_KEY],
    ['power-pages', hosted.sim, step(11)],
  ]) {
    const runtime = await connectRuntime({ origin: sim.url });
    const before = (await runtime.operations()).find((item) => item.key === key);
    assert.ok(before, name);
    const other = { mode: 'disabled' };
    assert.deepEqual(
      await runtime.setOperation(key, other),
      { ok: true, applied: [{ key, mode: 'disabled' }], skipped: [] },
      name,
    );
    assert.equal((await modes(runtime))[key], 'disabled', name);
    assert.deepEqual(
      (await runtime.setOperation(key, { mode: 'placeholder' })).applied,
      [{ key, mode: 'placeholder' }],
      name,
    );
    assert.deepEqual(sim.store.state.simulator.operations, { [key]: { mode: 'placeholder' } }, name);
    assert.deepEqual((await runtime.setOperation(key, null)).applied, [{ key, mode: before.mode }], name);
    assert.deepEqual(sim.store.state.simulator.operations, {}, name);
  }
  assert.deepEqual(await (await connectRuntime({ origin: portal.sim.url })).operations(), []);
});

test('setOperations() changes uploaded-assembly steps in bulk and leaves every other operation', async (t) => {
  const { sim, runtime } = await uploadedSteps(t);
  const uploaded = [3, 4, 5, 6, 7, 8, 9].map(step);
  const before = await modes(runtime);
  assert.deepEqual([...new Set(uploaded.map((key) => before[key]))], ['clr']);
  await runtime.setOperation(step(11), { mode: 'disabled' });

  const receipt = await runtime.setOperations(null, { uploadedAssemblies: 'placeholder' });
  assert.deepEqual(receipt.applied.map(({ key }) => key).sort(), uploaded);
  assert.ok(receipt.applied.every(({ mode }) => mode === 'placeholder'));
  assert.deepEqual(
    receipt.skipped.map(({ key }) => key),
    [step(10)],
  );
  assert.match(receipt.skipped[0].reason, /disabled in the export/);
  const after = await modes(runtime);
  assert.equal(after[step(11)], 'disabled', 'a step without an uploaded assembly keeps its override');
  assert.ok(uploaded.every((key) => after[key] === 'placeholder'));

  const mixed = await runtime.setOperations({ [step(3)]: { mode: 'disabled' } }, { uploadedAssemblies: 'default' });
  assert.equal(mixed.applied.find(({ key }) => key === step(3)).mode, 'disabled', 'a named operation wins');
  assert.deepEqual(sim.store.state.simulator.operations, {
    [step(11)]: { mode: 'disabled' },
    [step(3)]: { mode: 'disabled' },
  });
  const several = await runtime.setOperations({ [step(3)]: null, [step(11)]: { mode: 'placeholder' } });
  assert.deepEqual(several.applied.map(({ key }) => key).sort(), [step(3), step(11)]);
  assert.deepEqual(sim.store.state.simulator.operations, { [step(11)]: { mode: 'placeholder' } });
});

test('one refused operation refuses the whole bulk change', async (t) => {
  const { sim, runtime } = await uploadedSteps(t);
  const valid = { [step(3)]: { mode: 'placeholder' } };
  for (const [name, map, options, status] of [
    ['unknown key', { ...valid, 'cloud-flow:missing': { mode: 'placeholder' } }, {}, 404],
    ['invalid mode', { ...valid, [step(4)]: { mode: 'invented' } }, {}, 400],
    ['unavailable mode', { ...valid, [step(11)]: { mode: 'clr' } }, {}, 409],
    ['disabled step', { ...valid, [step(10)]: { mode: 'placeholder' } }, {}, 409],
    ['empty map', {}, {}, 400],
    ['nothing', null, {}, 400],
    ['unknown choice', valid, { uploadedAssemblies: 'invented' }, 400],
  ])
    await assert.rejects(runtime.setOperations(map, options), (error) => {
      assert.equal(error.status, status, `${name}: ${error.message}`);
      return true;
    });
  assert.deepEqual(sim.store.state.simulator.operations ?? {}, {});
  const refused = await fetch(`${sim.url}/_sim/api/operations`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ operations: valid }),
  });
  assert.equal(refused.status, 403, 'a bulk change needs the administration token');
  assert.deepEqual(sim.store.state.simulator.operations ?? {}, {});
});

test('plugins() lists the rules and setPluginRules() switches several with one receipt', async (t) => {
  const rule = (id) => ({ id, entity: 'fx_widget', operation: 'create', actions: [] });
  const { sim, runtime } = await uploadedSteps(t, { state: { plugins: [rule('ruleA'), rule('ruleB')] } });
  assert.deepEqual(
    (await runtime.plugins()).map(({ id }) => id),
    ['ruleA', 'ruleB'],
  );
  const receipt = await runtime.setPluginRules({ ruleA: false });
  assert.equal(typeof receipt.batchId, 'string');
  const enabled = () => Object.fromEntries(sim.store.state.plugins.map(({ id, enabled }) => [id, enabled]));
  assert.deepEqual(enabled(), { ruleA: false, ruleB: undefined });
  await assert.rejects(runtime.setPluginRules({ ruleB: false, missing: false }), { status: 404 });
  assert.deepEqual(enabled(), { ruleA: false, ruleB: undefined });
});

test('plugins() and setPluginRules() work on a standalone runtime, whose next write follows the switch', async (t) => {
  const rule = {
    id: 'number',
    entity: 'x_widget',
    operations: ['create'],
    enabled: true,
    set: { x_name: 'numbered' },
  };
  const [, { sim, call }] = await startAdminHosts(t, {
    standalone: {
      initial: {
        version: 1,
        permissions: [],
        plugins: [rule, { ...rule, id: 'other', entity: 'x_other' }],
        tables: { x_widget: [] },
        mappings: {
          x_widget: { entitySet: 'x_widgets', idColumn: 'x_widgetid', fields: { x_name: { type: 'string' } } },
        },
      },
    },
  });
  const runtime = await connectRuntime({ origin: sim.url });
  const create = (n) =>
    sim.store.createRecord('x_widget', { x_widgetid: pluginId(n), x_name: 'typed' }, { admin: true }).x_name;
  assert.deepEqual(
    (await runtime.plugins()).map(({ id }) => id),
    ['number', 'other'],
  );
  assert.equal(create(101), 'numbered');
  const { batchId } = await runtime.setPluginRules({ number: false });
  assert.equal((await runtime.plugins())[0].enabled, false);
  assert.equal(create(102), 'typed');
  await assert.rejects(runtime.setPluginRules({ other: false, missing: false }), { status: 404 });
  assert.equal((await call('GET', '/api/plugins/other')).body.enabled, true, 'a refused change switches nothing');
  assert.equal((await call('PATCH', '/api/plugins', { body: { rules: { other: false } }, token: false })).status, 403);
  assert.deepEqual((await call('PATCH', '/api/plugins', { body: { undo: batchId } })).body, { undone: batchId });
  assert.equal(create(103), 'numbered');
  assert.equal((await call('PATCH', '/api/plugins/number', { body: { enabled: false } })).status, 405);
});
