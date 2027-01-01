// @test-kind contract: Solution key activation is identical on preset and additive profile startup.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { workspace } from './mirage-stop-workspace.mjs';
import { createSimulator } from '../mirage/api.mjs';
import { applyStartupDatasets, mergeDataset } from '../mirage/lib/data-generation.mjs';
import { createMetadataService } from '../mirage/lib/dataverse-metadata.mjs';
import { failDuplicateSeededKeys } from '../mirage/lib/dataverse-metadata-tables.mjs';
import { importSolutionData } from '../mirage/lib/solution-data.mjs';
import { readStateFile } from '../mirage/lib/state-storage.mjs';
import { sourceFixture } from '../mirage/test/fixtures/source-site.mjs';
import { ownedClose } from '../mirage/testing/owned-fixture.mjs';

const entity = `<Entity><Name>sample_item</Name><EntityInfo><entity Name="sample_item">
  <attributes>
    <attribute PhysicalName="sample_itemid"><Type>primarykey</Type><LogicalName>sample_itemid</LogicalName></attribute>
    <attribute PhysicalName="sample_code"><Type>nvarchar</Type><LogicalName>sample_code</LogicalName></attribute>
  </attributes><EntitySetName>sample_items</EntitySetName>
  <EntityKeys><EntityKey><Name>sample_CodeKey</Name><LogicalName>sample_codekey</LogicalName>
    <EntityKeyAttributes><AttributeName>sample_code</AttributeName></EntityKeyAttributes>
  </EntityKey></EntityKeys>
</entity></EntityInfo></Entity>`;

const pack = `
const row = (n, sample_code) => ({sample_itemid:'10000000-0000-4000-8000-00000000000'+n, sample_code});
export default {
  id:'sample', name:'Sample', description:'Seeded alternate keys', matches:()=>true,
  presets:()=>({core:{
    name:'Core', permissions:[], tables:{sample_item:[row(1,'old'),row(2,'OLD')]},
  }}),
  dataset:({profile})=>({tables:{sample_item:[row(3,profile)]}}),
};`;

test('a profile preserves a Failed Solution key over duplicate seeds but cannot add another duplicate', async (t) => {
  const { directory, defaults, start, run } = await workspace(t);
  const config = path.join(directory, 'keys.json');
  const target = ['--config', config, '--site', 'portal'];
  const profile = (id) => ({ preset: 'core', datasets: [{ id, pack: 'sample' }] });
  const mirage = {
    port: 0,
    solutionRoots: ['./solution'],
    dataPacks: ['./pack.mjs'],
    profiles: { good: profile('new'), bad: profile('old') },
  };
  await fs.writeFile(
    config,
    JSON.stringify({
      sourceRoot: defaults,
      sites: { portal: { source: 'portal', environments: { dev: 'https://test.invalid' }, mirage } },
    }),
  );
  const folder = path.join(defaults, 'solution', 'Entities', 'sample_item');
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, 'Entity.xml'), entity);
  await fs.writeFile(path.join(directory, 'pack.mjs'), pack);
  for (const [mode, args] of [
    ['base', ['--preset', 'core']],
    ['profile', ['--profile', 'good']],
  ]) {
    const stateFile = path.join(directory, mode + '.json');
    await start([...target, ...args, '--state', stateFile]);
    const stopped = await run(['mirage', 'stop', ...target, '--state', stateFile, '--json']);
    assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
    const state = await readStateFile(stateFile);
    const key = state.mappings.sample_item.alternateKeys.find((entry) => entry.name === 'sample_codekey');
    assert.equal(key.indexStatus, 'Failed');
    assert.deepEqual(
      state.tables.sample_item.map((row) => row.sample_code),
      mode === 'base' ? ['old', 'OLD'] : ['old', 'OLD', 'new'],
    );
    if (mode === 'profile') assert.deepEqual(state.provenance.datasetSlices, ['new']);
  }
  const refused = await run(['mirage', 'start', ...target, '--profile', 'bad', '--json']);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stdout + refused.stderr, /sample_codekey requires.*unique values/);
});

test('only unchanged seeded Solution tuples are deferred across inserts and patches at startup', async () => {
  const key = { name: 'item_code', source: 'Entity.xml', attributes: ['code'] };
  const seeded = (extra = {}) => ({
    mappings: { item: { idColumn: 'id', alternateKeys: [{ ...key, ...extra }] } },
    tables: {
      item: [
        { id: 'one', code: 'café' },
        { id: 'two', code: 'CAFE' },
        { id: 'three', code: 'unique' },
      ],
    },
    permissions: [],
  });
  const apply = (state, rows) =>
    applyStartupDatasets(state, [{ id: 'extra', pack: 'sample', profile: 'extra', patchRows: true }], {
      packs: [{ id: 'sample', datasets: { extra: { tables: { item: rows } } } }],
    });
  const duplicate = { status: 412, code: 'DuplicateRecord' };
  const unchanged = seeded();
  await apply(unchanged, [{ id: 'two', label: 'Patched' }]);
  assert.equal(unchanged.tables.item[1].label, 'Patched');
  assert.equal(unchanged.mappings.item.alternateKeys[0].indexStatus, undefined);
  assert.throws(() => mergeDataset(seeded(), { tables: { item: [] } }), duplicate);
  for (const extra of [{ indexStatus: 'Active' }, { builtIn: true }, { source: undefined }])
    await assert.rejects(apply(seeded(extra), []), duplicate);
  for (const rows of [
    [{ id: 'four', code: 'cafe' }],
    [{ id: 'three', code: 'cafe' }],
    [
      { id: 'one', code: 'other' },
      { id: 'two', code: 'other' },
    ],
    [
      { id: 'one', code: 'other' },
      { id: 'three', code: 'cafe' },
    ],
    [{ id: 'four', code: 'UNIQUE' }],
  ])
    await assert.rejects(apply(seeded(), rows), duplicate);
});

test('a base preset named by the fragment is seeded before the slice is validated', async () => {
  const rows = [
    { id: 'one', code: 'duplicate' },
    { id: 'two', code: 'DUPLICATE' },
  ];
  const apply = async (code, indexStatus) => {
    const key = { name: 'item_code', source: 'Entity.xml', attributes: ['code'], indexStatus };
    const state = {
      mappings: { item: { idColumn: 'id', alternateKeys: [key] } },
      tables: { item: [] },
      permissions: [],
    };
    const extra = { base: 'core', tables: { item: [{ id: 'three', code }] } };
    await applyStartupDatasets(state, [{ id: 'extra', pack: 'sample', profile: 'extra' }], {
      packs: [{ id: 'sample', datasets: { extra } }],
      library: { core: { tables: { item: rows } } },
    });
    failDuplicateSeededKeys({ store: { state } });
    return state;
  };
  const state = await apply('unique');
  assert.deepEqual(state.tables.item, [...rows, { id: 'three', code: 'unique' }]);
  assert.equal(state.mappings.item.alternateKeys[0].indexStatus, 'Failed');
  assert.deepEqual(state.provenance.datasetSlices, ['extra']);
  const duplicate = { status: 412, code: 'DuplicateRecord' };
  await assert.rejects(apply('duplicate'), duplicate);
  await assert.rejects(apply('unique', 'Active'), duplicate);
});

for (const [first, second] of [['seeded'], ['seeded', 'plain'], ['plain', 'seeded']])
  test(`seeded Solution key failure survives startup and reload (${first}, ${second ?? 'single portal'})`, async (t) => {
    const { root } = await sourceFixture(t, {
      prefix: 'paqvilo-shared-keys-',
      files: {
        'seeded/website.yml': 'adx_websiteid: seeded\nadx_name: Seeded',
        'plain/website.yml': 'adx_websiteid: plain\nadx_name: Plain',
        'solution/Entities/sample_item/Entity.xml': entity,
      },
    });
    const row = (n, sample_code) => ({ sample_itemid: '10000000-0000-4000-8000-00000000000' + n, sample_code });
    const core = { name: 'Core', tables: { sample_item: [row(1, 'duplicate'), row(2, 'DUPLICATE')] } };
    const extra = { base: 'core', tables: { sample_item: [row(3, 'unique')] } };
    const site = (name) => ({
      sourceDir: path.join(root, name),
      startupProfile: { name: 'review', datasets: name === 'seeded' ? ['extra'] : [] },
    });
    const solutionRoots = [path.join(root, 'solution')];
    const app = ownedClose(
      t,
      await createSimulator({
        ...site(first),
        projectRoot: root,
        additionalPortals: second ? [site(second)] : [],
        watch: false,
        port: 0,
        solutionRoots,
        packs: [
          {
            id: 'sample',
            name: 'Sample',
            description: 'Shared alternate keys',
            matches: () => true,
            presets: () => ({ core }),
            datasets: { extra },
          },
        ],
      }),
    );
    const seeded = first === 'seeded' ? app : app.additionalPortals[0];
    const check = () => {
      const state = app.store.state;
      assert.deepEqual(
        state.tables.sample_item.map((record) => record.sample_code),
        ['duplicate', 'DUPLICATE', 'unique'],
      );
      assert.equal(state.mappings.sample_item.alternateKeys[0].indexStatus, 'Failed');
      const warnings = seeded.state().diagnostics.filter(({ code }) => code === 'ALTERNATE_KEY_DUPLICATES');
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].key, 'sample_codekey');
      assert.deepEqual(warnings[0].duplicates, [['duplicate']]);
    };
    check();
    await seeded.reload();
    check();
    const { schema } = await importSolutionData(solutionRoots);
    const metadata = createMetadataService({
      organizationId: '10000000-0000-4000-8000-000000000001',
      schema,
      mappings: app.store.state.mappings,
    });
    assert.equal(metadata.keys('sample_item', { http: true })[0].EntityKeyIndexStatus, 'Failed');
  });
