// @test-kind contract: the documented applyDataset() of a running simulator (docs/public-api.md), on invented tables: what it adds, replaces and refuses
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { generateDataset } from '../fixtures.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const id = (number) => `10000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const mapping = {
  entitySet: 'x_items',
  idColumn: 'x_itemid',
  fields: { x_name: { type: 'string' }, x_parent: { type: 'lookup' } },
};
const initial = () => ({
  version: 1,
  permissions: [],
  plugins: [],
  settings: { permissionMode: 'enforce' },
  mappings: { x_item: structuredClone(mapping) },
  tables: { x_item: [{ x_itemid: id(1), x_name: 'First' }] },
});
const pack = {
  id: 'invented-presets',
  name: 'Invented',
  description: 'Invented',
  matches: () => true,
  presets: () => ({ demo: { name: 'Demo', tables: { x_item: [{ x_itemid: id(9), x_name: 'From the preset' }] } } }),
};

async function start(t, kind) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-apply-dataset-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const common = { projectRoot: root, port: 0, watch: false, packs: [pack], initial: initial() };
  let options = { ...common, runtime: { kind }, dataverse: { enabled: true, tls: false, tds: { enabled: false } } };
  if (kind === 'power-pages') {
    await fs.writeFile(path.join(root, 'website.yml'), `adx_websiteid: ${id(500)}\nadx_name: Invented datasets\n`);
    options = { ...common, sourceDir: root };
  }
  const simulator = await createSimulator(options);
  ownedFixture(t).add(() => simulator.close());
  return simulator;
}
const names = (simulator) => simulator.store.state.tables.x_item.map((row) => row.x_name);

for (const kind of ['power-pages', 'dataverse-api']) {
  test(`${kind}: a dataset adds what is missing, patches on request and replaces as a preset does`, async (t) => {
    const simulator = await start(t, kind);
    const dataset = {
      tables: {
        x_item: [
          { x_itemid: id(1), x_name: 'Changed' },
          { x_itemid: id(2), x_name: 'Second', x_parent: { id: id(1), logical_name: 'x_item' } },
        ],
      },
    };
    const given = structuredClone(dataset);
    const merged = await simulator.applyDataset(dataset);
    assert.deepEqual(merged, {
      applied: true,
      tables: { x_item: { added: 1, alreadyPresent: 1 } },
      plugins: 0,
      permissions: 0,
      memberships: 0,
    });
    assert.deepEqual(names(simulator), ['First', 'Second'], 'an existing row keeps its values');
    assert.deepEqual(dataset, given, 'the dataset stays as the caller made it');

    const patched = await simulator.applyDataset(dataset, { patchRows: true });
    assert.equal(patched.tables.x_item.patched, 2);
    assert.deepEqual(names(simulator), ['Changed', 'Second']);

    const based = await simulator.applyDataset({ base: 'demo' }, { id: 'with-demo' });
    assert.deepEqual(based.base, { x_item: { added: 1, alreadyPresent: 0 } });
    assert.equal((await simulator.applyDataset({ base: 'demo' }, { id: 'with-demo' })).applied, false);
    assert.deepEqual(names(simulator), ['Changed', 'Second', 'From the preset']);

    const replaced = await simulator.applyDataset(
      { tables: { x_item: [{ x_itemid: id(3), x_name: 'Only' }] } },
      { replace: true },
    );
    assert.deepEqual(replaced.tables, { x_item: { added: 1 } });
    assert.deepEqual(names(simulator), ['Only']);
    assert.equal(simulator.store.state.presets?.dataset, undefined, 'no preset is left behind');
  });

  test(`${kind}: a refused dataset changes nothing and names its reason`, async (t) => {
    const simulator = await start(t, kind);
    const before = simulator.store.revision;
    const row = { x_itemid: id(2), x_name: 'Second' };
    for (const [dataset, options, expected] of [
      [undefined, undefined, { name: 'TypeError', message: /requires a dataset object/ }],
      [{ tables: { x_item: [row] } }, { replaced: true }, { name: 'TypeError', message: /did you mean 'replace'/ }],
      [
        { tables: { x_item: [row] } },
        { replace: true, patchRows: true },
        { message: /patchRows would have no effect/ },
      ],
      [{ tables: { x_item: row } }, {}, { code: 'DATASET_INVALID' }],
      [{ tables: { x_item: [{ x_name: 'No key' }] } }, {}, { code: 'DATASET_KEY_MISSING' }],
      [
        { tables: { x_item: [{ ...row, x_parent: { id: id(77), logical_name: 'x_item' } }] } },
        {},
        { code: 'DATASET_LOOKUP_UNRESOLVED' },
      ],
      [{ base: 'missing' }, {}, { code: 'DATASET_INVALID', message: /'missing', which is unavailable/ }],
      [{ tables: { x_item: row } }, { replace: true }, { code: 'DATASET_INVALID' }],
      [{ tables: { x_item: [{ ...row, x_name: () => 1 }] } }, { replace: true }, { message: /tables\.x_item\[0\]/ }],
      [{ tables: { x_item: [row] } }, { replace: true, id: 'demo' }, { code: 'DATASET_SLICE_CONFLICT' }],
      [{ tables: { x_item: [row] } }, { additivePermissions: true }, { message: /requires a sliceId/ }],
    ])
      await assert.rejects(simulator.applyDataset(dataset, options), expected);
    assert.equal(simulator.store.revision, before);
    assert.deepEqual(names(simulator), ['First']);
  });

  test(`${kind}: definitions in a dataset are in force at once`, async (t) => {
    const simulator = await start(t, kind);
    const { store } = simulator;
    assert.equal(store.state.mappings.x_added, undefined);
    for (const replace of [false, true]) {
      const revision = store.definitionsRevision();
      await simulator.applyDataset(
        {
          mappings: {
            x_added: { entitySet: 'x_addeds', idColumn: 'x_addedid', fields: { x_name: { type: 'string' } } },
          },
          tables: {
            x_added: [{ x_addedid: id(1), x_name: 'New' }],
          },
        },
        { replace },
      );
      assert.notEqual(store.definitionsRevision(), revision, 'what follows from the definitions is derived again');
      assert.equal(store.state.mappings.x_added.entitySet, 'x_addeds');
      assert.equal(store.state.tables.x_added.length, 1);
    }
    // Only rows, of a table that holds definitions.
    const revision = store.definitionsRevision();
    await simulator.applyDataset({
      tables: { environmentvariabledefinition: [{ environmentvariabledefinitionid: id(4), schemaname: 'x_Setting' }] },
    });
    assert.notEqual(store.definitionsRevision(), revision);
    // The new table takes writes like every other one.
    const created = await store.create('x_added', { x_name: 'Created' }, { admin: true });
    assert.equal(created.x_name, 'Created');
  });
}

test('a generated dataset goes straight into the running simulator, and a closed one refuses it', async (t) => {
  const simulator = await start(t, 'power-pages');
  const { tables } = generateDataset({
    schema: {
      optionSets: {},
      targets: {},
      tables: {
        x_item: {
          primaryIdAttribute: 'x_itemid',
          attributes: {
            x_itemid: { name: 'x_itemid', type: 'primarykey' },
            x_name: { name: 'x_name', type: 'nvarchar', requiredLevel: 'required', maxLength: 40 },
          },
        },
      },
    },
    counts: { x_item: 3 },
    seed: 'invented',
  });
  assert.equal((await simulator.applyDataset({ tables })).tables.x_item.added, 3);
  assert.equal(simulator.store.state.tables.x_item.length, 4);
  await simulator.close();
  await assert.rejects(simulator.applyDataset({ tables }), { code: 'HostEnded' });
});
