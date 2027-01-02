// @test-kind contract: mergeDataset() with a slice ID records the same as a start, so its slice is refreshed like one of a start (mirage/docs/data-packs.md, "Additive dataset fragments")
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  applyStartupDatasets,
  datasetDrift,
  mergeDataset,
  mergeGivenDataset,
  refreshDataset,
} from '../lib/data-generation.mjs';
import { DataStore } from '../lib/data.mjs';
import { packStateFixture } from './fixtures/pack-state.mjs';
import { recordId } from './support/hosted-site.mjs';

const id = recordId(1);
const mappings = {
  x_place: { entitySet: 'x_places', idColumn: 'x_placeid', nameColumn: 'x_name' },
  x_road: { entitySet: 'x_roads', idColumn: 'x_roadid', nameColumn: 'x_name' },
};
const body = (columns, version) => ({
  mappings,
  tables: { x_place: [{ x_placeid: id, ...columns }], x_road: [{ x_roadid: id, x_name: 'Road' }] },
  ...(version ? { provenance: { version } } : {}),
});
const item = { id: 'places', profile: 'places', pack: 'contoso', counts: {} };
const sourcesOf = (fragment) => ({ packs: [{ id: 'contoso', datasets: { places: () => fragment } }], library: {} });

test('a slice of mergeDataset() is refreshed like one of a start', async (t) => {
  const store = new DataStore();
  t.after(() => store.close());
  const records = store.recordContext();
  const first = body({ x_name: 'Same', x_code: 'Dropped later' }, '1');
  const { state } = mergeDataset(emptyState(), first, { packId: 'contoso', sliceId: 'places' });
  const started = emptyState();
  await applyStartupDatasets(started, [item], { ...sourcesOf(first), records });
  // Only the profile of the pack is not known: the caller held the dataset.
  const { places } = started.provenance.datasetSliceDetails;
  started.provenance.datasetSliceDetails = { places: { ...places, options: {}, given: true } };
  assert.deepEqual(state.provenance, started.provenance, 'the receipt is the one of a start');

  await refreshDataset(state, item, { ...sourcesOf(body({ x_name: 'Same' }, '2')), records });
  const [{ versionnumber: _version, ...row }] = state.tables.x_place;
  assert.deepEqual(row, { x_placeid: recordId(1), x_name: 'Same' });
});

const emptyState = () => ({ mappings, tables: {}, permissions: [], plugins: [] });
const rowsIn = (state) =>
  Object.fromEntries(
    Object.entries(state.tables).map(([table, rows]) => [
      table,
      rows.map(({ versionnumber: _version, ...row }) => ({ ...row })),
    ]),
  );
const WAYS = {
  'a start': (state, { items, item, sources }) => applyStartupDatasets(state, [...items, item], sources),
  'mergeDataset()': (state, { fragment, options }) =>
    Object.assign(state, mergeDataset(state, fragment, { packId: 'contoso', sliceId: 'places', ...options }).state),
  'simulator.applyDataset()': (state, { fragment, options, sources }) =>
    mergeGivenDataset(state, fragment, { id: 'places', pack: 'contoso', ...options }, sources),
};
const BENEATH = {
  'an empty state': null,
  'the row of a dataset file': {},
  'the row of a dataset file with patchRows: false': { patchRows: false },
};
for (const [beneath, fileOptions] of Object.entries(BENEATH))
  for (const options of [{}, { patchRows: true }])
    test(`every way to apply a dataset over ${beneath} gives the same, and a refresh of it changes nothing: ${JSON.stringify(options)}`, async (t) => {
      const { root } = await packStateFixture(t);
      const store = new DataStore();
      t.after(() => store.close());
      const file = path.join(root, 'hosted.json');
      fs.writeFileSync(file, JSON.stringify({ mappings, tables: { x_place: [{ x_placeid: id, x_name: 'Hosted' }] } }));
      const items = fileOptions ? [{ id: 'hosted', profile: 'hosted', counts: {}, file, ...fileOptions }] : [];
      const fragment = { ...body({ x_name: 'Pack', x_code: '1' }), provenance: { version: '1' } };
      const item = { id: 'places', profile: 'places', pack: 'contoso', counts: {}, ...options };
      const sources = {
        packs: [{ id: 'contoso', datasets: { places: () => structuredClone(fragment) } }],
        library: {},
        records: store.recordContext(),
      };
      const seen = {};
      for (const [way, apply] of Object.entries(WAYS)) {
        const state = emptyState();
        await applyStartupDatasets(state, items, sources);
        await apply(state, { items, item, options, sources, fragment: structuredClone(fragment) });
        const applied = structuredClone({
          rows: rowsIn(state),
          added: state.provenance.datasetSliceDetails.places.added,
          lost: state.provenance.datasetLostColumns,
        });
        seen[way] = applied;
        assert.deepEqual(await datasetDrift(state, [item], sources), [], way);
        await refreshDataset(state, item, sources);
        assert.deepEqual(rowsIn(state), applied.rows, `${way}: rows after the refresh`);
        assert.deepEqual(state.provenance.datasetSliceDetails.places.added, applied.added, `${way}: record`);
      }
      for (const way of Object.keys(WAYS)) assert.deepEqual(seen[way], seen['a start'], way);
    });

test('what the basePreset option of mergeDataset() brings is not the slice, so a refresh leaves it', async (t) => {
  const store = new DataStore();
  t.after(() => store.close());
  const grant = (name) => ({ id: name, entity: 'x_place', scope: 'global', read: true, roles: ['Members'] });
  const catalog = (name) => ({ version: 1, groups: [{ id: name, label: name }], personas: [] });
  const basePreset = {
    mappings: { x_town: { entitySet: 'x_towns', idColumn: 'x_townid' } },
    tables: { x_place: [{ x_placeid: recordId(7), x_name: 'Base row' }], x_town: [{ x_townid: id, x_name: 'Town' }] },
    permissions: [grant('base-read')],
    personaCatalog: catalog('base'),
  };
  const fragment = {
    ...body({ x_name: 'One' }),
    permissions: [grant('slice-read')],
    personaCatalog: catalog('slice'),
  };
  const { state } = mergeDataset(emptyState(), fragment, { packId: 'contoso', sliceId: 'places', basePreset });
  const { added } = state.provenance.datasetSliceDetails.places;
  assert.deepEqual(Object.keys(added.supplied), ['x_place', 'x_road']);
  assert.ok(!JSON.stringify(added).includes(recordId(7)));
  assert.deepEqual([added.mappings, added.permissions, added.groups], [undefined, ['slice-read'], ['slice']]);

  let next = structuredClone(fragment);
  const sources = { packs: [{ id: 'contoso', datasets: { places: () => next } }], library: {} };
  const item = { id: 'places', profile: 'places', pack: 'contoso', counts: {} };
  const before = rowsIn(state);
  const report = await refreshDataset(state, item, sources);
  assert.deepEqual(
    [report.removed, report.added],
    [
      { x_place: 1, x_road: 1 },
      { x_place: 1, x_road: 1 },
    ],
  );
  assert.deepEqual(rowsIn(state), before);
  next = { mappings, tables: {} };
  await refreshDataset(state, item, sources);
  assert.deepEqual(rowsIn(state), {
    x_place: basePreset.tables.x_place,
    x_town: basePreset.tables.x_town,
    x_road: [],
  });
  assert.deepEqual(
    [state.permissions.map((rule) => rule.id), state.personaCatalog.groups.map((group) => group.id)],
    [['base-read'], ['base']],
  );
});

test('a kept file reports a change between patchRows: false and the file default in both directions', async (t) => {
  const { root } = await packStateFixture(t);
  const file = path.join(root, 'hosted.json');
  fs.writeFileSync(file, JSON.stringify(body({ x_name: 'Hosted' })));
  const hosted = { id: 'hosted', profile: 'hosted', file };
  const additive = { ...hosted, patchRows: false };
  const sources = { packs: [] };
  const state = { ...emptyState(), tables: { x_place: [{ x_placeid: id, x_name: 'Local' }] } };
  await applyStartupDatasets(state, [additive], sources);
  assert.equal(state.provenance.datasetSliceDetails.hosted.options.patchRows, false);
  for (const [before, after, patches] of [
    [additive, hosted, true],
    [hosted, additive, false],
  ]) {
    // Earlier receipts omitted both the default and an explicit false from options.
    const receipt = state.provenance.datasetSliceDetails.hosted;
    delete receipt.options.patchRows;
    assert.deepEqual(await datasetDrift(state, [before], sources), []);
    assert.deepEqual(await datasetDrift(state, [{ ...before, patchRows: !patches }], sources), []);
    const [finding] = await datasetDrift(state, [after], sources);
    assert.equal(finding?.code, 'DATASET_DRIFT');
    assert.deepEqual(finding.changes, ['options']);
    assert.equal(finding.storedOptions.patchRows, !patches);
    assert.equal(finding.currentOptions.patchRows, patches);
    assert.equal(state.tables.x_place[0].x_name, patches ? 'Local' : 'Hosted');
    await refreshDataset(state, after, sources);
    assert.equal(state.tables.x_place[0].x_name, patches ? 'Hosted' : 'Local');
    assert.deepEqual(await datasetDrift(state, [after], sources), []);
  }
});

test('a file can set its own patchRows unless the profile overrides it', async (t) => {
  const { root } = await packStateFixture(t);
  const file = path.join(root, 'hosted.json');
  fs.writeFileSync(file, JSON.stringify({ ...body({ x_name: 'Hosted' }), patchRows: false }));
  const hosted = { id: 'hosted', profile: 'hosted', file };
  const sources = { packs: [] };
  const state = emptyState();
  await applyStartupDatasets(state, [hosted], sources);
  assert.deepEqual(await datasetDrift(state, [hosted], sources), []);
  assert.deepEqual(await datasetDrift(state, [{ ...hosted, patchRows: false }], sources), []);
  const [finding] = await datasetDrift(state, [{ ...hosted, patchRows: true }], sources);
  assert.deepEqual(finding.changes, ['options']);
  assert.equal(finding.storedOptions.patchRows, false);
  assert.equal(finding.currentOptions.patchRows, true);
});

test('the options that made a given dataset are not known, so only the others can have changed', async () => {
  const merged = (options) =>
    mergeDataset(emptyState(), body({}), { packId: 'contoso', sliceId: 'places', ...options }).state;
  const item = { id: 'places', profile: 'small', seed: 5, counts: { places: 2 }, pack: 'contoso' };
  assert.deepEqual(await datasetDrift(merged(), [item], { packs: [] }), []);
  const [drift] = await datasetDrift(merged({ patchRows: true }), [item], { packs: [] });
  assert.deepEqual([drift.code, drift.changes], ['DATASET_DRIFT', ['options']]);
});

test('a Date object is refused as what it is, not with the text that is asked for', () => {
  const dated = { x_place: { ...mappings.x_place, fields: { x_opened: { dataverseType: 'datetime' } } } };
  const merge = (value) =>
    mergeDataset(emptyState(), { mappings: dated, tables: { x_place: [{ x_placeid: id, x_opened: value }] } });
  const { tables } = merge(new Date(0).toISOString()).state;
  assert.equal(tables.x_place[0].x_opened, '1970-01-01T00:00:00.000Z');
  assert.throws(() => merge(new Date(0)), {
    code: 'DATASET_SCHEMA_VIOLATION',
    message: /x_place\.x_opened: value of a JavaScript Date object \(give the text of its toISOString\(\) instead\)/,
  });
});
