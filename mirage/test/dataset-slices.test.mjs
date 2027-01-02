// @test-kind contract: additive slices preserve state, validate declarative rules and update only opted-in metadata.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { ownedClose } from '../testing/owned-fixture.mjs';
import { adminJsonCaller, environmentVariableFixture } from './fixtures/source-site.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { mergeDataset, applyStartupDatasets } from '../lib/data-generation.mjs';
import { resolvePersonaCatalog } from '../lib/persona-catalog.mjs';
import { renderPersonaPicker } from '../lib/persona-picker-view.mjs';

const id = 'abcdef12-3456-4789-abcd-123456789abc';
const packId = 'sample';
const rule = (name, value = true) => ({ id: name, entity: 'item', operations: ['create'], set: { [name]: value } });
const group = (label, hint) => ({
  version: 1,
  groups: [
    { id: 'review', label, hint, subgroups: [{ id: 'team', label: label + ' team', hint: 'Members of ' + hint }] },
  ],
  personas: [{ key: 'one', group: 'review', subgroup: 'team', label, contactId: id }],
});
function initial() {
  const state = emptyState();
  state.mappings.item = { idColumn: 'key', entitySet: 'items' };
  state.tables.item = [{ key: '{' + id.toUpperCase() + '}', title: 'Local', note: 'Original' }];
  state.plugins = [rule('base', false)];
  state.provenance = { dataPacks: { sample: { origin: 'base' } } };
  return state;
}
const part = (name) => ({
  plugins: [rule('base'), rule(name), rule(name, false)],
  provenance: { origin: name },
  tables: { item: [{ key: id, [name]: true }] },
});
test('two slices register executable rules once and retain each receipt and base provenance', async (t) => {
  const base = initial();
  const first = mergeDataset(base, part('first'), { packId, sliceId: 'one' });
  assert.equal(first.report.addedPlugins, 1);
  const second = mergeDataset(first.state, part('second'), { packId, sliceId: 'two' });
  assert.deepEqual(
    second.state.plugins.map((entry) => entry.id),
    ['base', 'first', 'second'],
  );
  // Both slices only name a row that the state has, so they supply no row. All their rules are recorded.
  const added = (name) => ({
    patches: false,
    supplied: {},
    sources: {},
    access: JSON.stringify({ rules: part(name).plugins }),
  });
  assert.deepEqual(second.state.provenance, {
    dataPacks: base.provenance.dataPacks,
    datasetSlices: ['one', 'two'],
    datasetSliceDetails: {
      one: {
        packId,
        provenance: { origin: 'first' },
        pluginIds: ['first'],
        options: {},
        given: true,
        added: added('first'),
      },
      two: {
        packId,
        provenance: { origin: 'second' },
        pluginIds: ['second'],
        options: {},
        given: true,
        added: added('second'),
      },
    },
  });
  const store = new DataStore({ state: second.state });
  t.after(() => store.close());
  await store.create('item', { key: 'new' }, { admin: true });
  const created = store.tableRows('item').find((row) => row.key === 'new');
  assert.deepEqual([created.base, created.first, created.second], [false, true, true]);
  assert.deepEqual(base, initial());
});

test('only a merge without a slice ID writes the pack-level provenance', () => {
  const base = initial();
  delete base.provenance;
  const first = mergeDataset(base, part('first'), { packId, sliceId: 'one' }).state;
  const second = mergeDataset(first, part('second'), { packId, sliceId: 'two' }).state;
  assert.equal(second.provenance.dataPacks, undefined, 'the entry would show one slice as the pack');
  const updated = mergeDataset(second, part('offline'), { packId }).state;
  assert.deepEqual(updated.provenance.dataPacks[packId], { origin: 'offline' });
  assert.deepEqual(updated.provenance.datasetSliceDetails, second.provenance.datasetSliceDetails);
});

function slicePack() {
  const core = {
    name: 'Core',
    mappings: { item: { idColumn: 'itemid', entitySet: 'items' } },
    tables: { item: [{ itemid: 'base' }] },
    permissions: [],
  };
  const slice = (team) => ({
    tables: { item: [{ itemid: team }] },
    plugins: [rule('activeTeam', team), rule(team)],
  });
  return {
    id: 'sample',
    name: 'Sample',
    description: 'Invented rules',
    matches: () => true,
    presets: () => ({ core }),
    datasets: { first: slice('first'), second: slice('second') },
  };
}

async function startTeam(t, portal, stateFile, team) {
  return ownedClose(
    t,
    await createSimulator({
      sourceDir: portal,
      stateFile,
      watch: false,
      port: 0,
      packs: [slicePack()],
      preset: 'core',
      presetMode: 'always',
      startupProfile: { name: team, datasets: [team] },
    }),
  );
}

test('applying a base preset brings the slice of the running profile back as it was applied and keeps local plugins', async (t) => {
  const { portal } = await environmentVariableFixture(t, 'slice-reset-');
  const app = await startTeam(t, portal, null, 'first');
  const call = adminJsonCaller(app);
  const store = app.store;
  const before = store.tableRows('item').map((row) => row.itemid);
  assert.equal(before.length, 2);
  const versions = () => store.tableRows('item').map((row) => row.versionnumber);
  const started = versions();
  assert.ok(started.every((version) => Number.isSafeInteger(version) && version > 0));
  assert.equal(new Set(started).size, 2);
  await store.create('item', { itemid: 'created' }, { admin: true });
  assert.equal(store.tableRows('item').at(-1).activeTeam, 'first');
  assert.equal((await call('/_sim/api/plugins', 'POST', rule('local'))).status, 201);
  const batch = await call('/_sim/api/plugins', 'PATCH', { rules: { first: false } });
  assert.equal(batch.status, 200);
  assert.equal(store.state.pluginBatchUndo.id, batch.json.batchId);
  await app.applyPreset('core');
  assert.ok(versions().every((version) => version > Math.max(...started)));
  assert.equal(new Set(versions()).size, 2);
  assert.deepEqual(
    store.tableRows('item').map((row) => row.itemid),
    before,
  );
  assert.deepEqual(store.state.provenance.datasetSlices, ['first']);
  assert.equal(store.state.pluginBatchUndo, undefined);
  await store.create('item', { itemid: 'after' }, { admin: true });
  const last = store.tableRows('item').at(-1);
  assert.equal(last.local, true);
  assert.equal(last.activeTeam, 'first');
  // The switched-off rule was the slice's own: the slice is new again.
  assert.equal(last.first, true);
});

test('a local replacement of a deleted slice rule keeps its ID across data reset', async (t) => {
  const { portal } = await environmentVariableFixture(t, 'slice-local-');
  const app = await startTeam(t, portal, null, 'first');
  const call = adminJsonCaller(app);
  assert.equal((await call('/_sim/api/plugins/first', 'DELETE')).status, 200);
  assert.equal((await call('/_sim/api/plugins', 'POST', rule('first', 'local'))).status, 201);
  await app.applyPreset('core');
  assert.deepEqual(app.store.state.plugins, [rule('first', 'local'), rule('activeTeam', 'first')]);
});

test('preset mode always switches teams without old slice rules shadowing a reused ID', async (t) => {
  const { portal, dir } = await environmentVariableFixture(t, 'slice-switch-');
  const file = path.join(dir, 'state.json');
  const first = await startTeam(t, portal, file, 'first');
  await first.close();
  const second = await startTeam(t, portal, file, 'second');
  const store = second.store;
  assert.deepEqual(store.state.provenance.datasetSlices, ['second']);
  await store.create('item', { itemid: 'new' }, { admin: true });
  const row = store.tableRows('item').at(-1);
  assert.equal(row.activeTeam, 'second');
  assert.equal(row.second, true);
  assert.equal(row.first, undefined);
});

test('DataStore preset reset retains pre-existing rules shadowed by a dataset declaration', async (t) => {
  const merged = mergeDataset(initial(), part('first'), { sliceId: 'one', packId });
  const store = new DataStore({ state: merged.state });
  t.after(() => store.close());
  await store.applyPreset('core', { generatedPresets: { core: { tables: { item: [] } } } });
  assert.deepEqual(store.state.plugins, [rule('base', false)]);
});

test('an explicit rules preset replaces slice rules and transfers ownership of repeated IDs', async (t) => {
  const merged = mergeDataset(initial(), part('first'), { sliceId: 'one', packId });
  const store = new DataStore({ state: merged.state });
  t.after(() => store.close());
  const generatedPresets = { rules: { plugins: [rule('first', 'preset')] }, core: { tables: { item: [] } } };
  await store.applyPreset('rules', { generatedPresets });
  await store.applyPreset('core', { generatedPresets });
  assert.deepEqual(store.state.plugins, [rule('first', 'preset')]);
});

test('patch opt-in enriches existing rows by normalized key and inserts missing rows, without replaying a slice', () => {
  const base = initial();
  const fragment = {
    patchRows: true,
    tables: {
      item: [
        { key: id, note: null, level: 2 },
        { key: 'new', title: 'New' },
      ],
    },
  };
  const keep = mergeDataset(base, fragment, { patchRows: false });
  assert.deepEqual(keep.state.tables.item[0], base.tables.item[0]);
  const result = mergeDataset(base, fragment, { packId, sliceId: 'one' });
  assert.deepEqual(result.state.tables.item, [
    { ...base.tables.item[0], note: null, level: 2 },
    fragment.tables.item[1],
  ]);
  assert.equal(result.report.generated.item.patched, 1);
  result.state.tables.item[0].level = 4;
  assert.deepEqual(mergeDataset(result.state, fragment, { packId, sliceId: 'one' }).state, result.state);
  assert.deepEqual(base, initial());
});

test('the picker shows escaped group and subgroup metadata while local persona fields, order and sibling groups survive', () => {
  const base = initial();
  base.personaCatalog = group('Original', 'Base');
  base.personaCatalog.groups[0].order = 3;
  base.personaCatalog.groups[0].subgroups.push({ id: 'extra', label: 'Extra' });
  const fragment = { personaCatalog: group('Refined', 'Review <all>') };
  const existing = mergeDataset(base, fragment).state.personaCatalog;
  assert.deepEqual(existing, base.personaCatalog);
  const { state } = mergeDataset(base, fragment, { groupMetadata: 'slice' });
  assert.equal(state.personaCatalog.groups[0].order, 3);
  assert.equal(state.personaCatalog.groups[0].subgroups.length, 2);
  assert.deepEqual(state.personaCatalog.personas, base.personaCatalog.personas);
  const report = resolvePersonaCatalog({
    catalogs: [{ catalog: state.personaCatalog, state: true, source: 'state' }],
    contacts: [{ contactId: id }],
  });
  const html = renderPersonaPicker(report);
  assert.match(html, />Refined</);
  assert.match(html, />Refined team</);
  assert.match(html, />Review &lt;all&gt;</);
  assert.match(html, />Members of Review &lt;all&gt;</);
  assert.doesNotMatch(html, /<all>/);
});

test('a startup batch reads unrelated versions once and still advances past later imports', async () => {
  const state = initial();
  let reads = 0;
  let version = 20;
  state.tables.other = [
    {
      otherid: 'existing',
      get versionnumber() {
        reads++;
        return version;
      },
    },
  ];
  const datasets = {
    empty: {},
    first: { tables: { item: [{ key: 'a' }] } },
    second: { tables: { item: [{ key: 'b' }, { key: 'imported', versionnumber: 50 }] } },
    third: { tables: { item: [{ key: 'c' }] } },
    later: { tables: { item: [{ key: 'd' }] } },
  };
  const sources = { packs: [{ id: packId, datasets }], records: {} };
  const slice = (id) => ({ id, profile: id, pack: packId });
  await applyStartupDatasets(state, ['empty', 'first', 'second', 'third'].map(slice), sources);
  assert.deepEqual(
    state.tables.item.slice(1).map((row) => row.versionnumber),
    [21, 51, 50, 52],
  );
  assert.equal(reads, 1);
  version = 70;
  await applyStartupDatasets(state, [slice('third'), slice('later')], sources);
  assert.equal(state.tables.item.at(-1).versionnumber, 71);
  assert.equal(reads, 2);
});

test('startup generates each unrecorded slice once and keeps patches on paged rows', async (t) => {
  const store = new DataStore();
  t.after(() => store.close());
  const state = initial();
  state.tables.item = store.ensureRecordSession().from(state.tables.item, { primaryKey: 'key' });
  const calls = [];
  const packs = [
    {
      id: packId,
      dataset: ({ profile }) => {
        calls.push(profile);
        return part(profile);
      },
    },
  ];
  const datasets = ['first', 'second'].map((id) => ({ id, pack: packId, profile: id, patchRows: true }));
  await applyStartupDatasets(state, datasets, { packs });
  await applyStartupDatasets(state, datasets, { packs });
  assert.deepEqual(calls, ['first', 'second']);
  assert.deepEqual(state.provenance.datasetSlices, calls);
  assert.deepEqual(Object.keys(state.provenance.datasetSliceDetails), calls);
  assert.equal(state.tables.item.length, 1);
  assert.deepEqual({ ...state.tables.item[0] }, { ...initial().tables.item[0], first: true, second: true });
});
test('invalid options, metadata and malformed or shadowed plugin rules fail before changing caller state', () => {
  const base = initial();
  for (const [fragment, options, message] of [
    [{ plugins: {} }, {}, /plugins/],
    [{ plugins: [null] }, {}, /plugins/],
    [{ plugins: [{ entity: 'item' }] }, {}, /id/],
    [{ plugins: [{ ...rule('base'), operations: ['unknown'] }] }, {}, /Unknown plugin operation/],
    [{ plugins: [{ ...rule('base'), enabled: 'yes' }] }, {}, /enabled/],
    [{ plugins: [{ id: 'unknown' }] }, {}, /entity/],
    [{ patchRows: 'true' }, {}, /patchRows/],
    [{}, { patchRows: 1 }, /patchRows/],
    [{ groupMetadata: 'unknown' }, {}, /groupMetadata/],
    [{}, { groupMetadata: null }, /groupMetadata/],
    [{ personaCatalog: group('Label', 'x'.repeat(161)) }, {}, /hint/],
  ])
    assert.throws(() => mergeDataset(base, fragment, options), message);
  assert.deepEqual(base, initial());
});
