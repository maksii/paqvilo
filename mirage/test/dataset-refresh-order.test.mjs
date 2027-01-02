// @test-kind contract: a refresh of one dataset gives the rows that a new state of the same datasets has, for each pair of a file and a pack dataset, in both orders (mirage/docs/hosted-data.md, "Rows that a later dataset has too")
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { applyStartupDatasets, refreshDataset } from '../lib/data-generation.mjs';
import { DataStore } from '../lib/data.mjs';
import { packStateFixture } from './fixtures/pack-state.mjs';
import { recordId } from './support/hosted-site.mjs';

const mappings = { x_place: { entitySet: 'x_places', idColumn: 'x_placeid', nameColumn: 'x_name' } };
const KINDS = {
  file: { file: true },
  'file with patchRows: false': { file: true, patchRows: false },
  'temporary file': { file: true, temporary: true },
  'pack dataset': {},
  'pack dataset with patchRows: true': { patchRows: true },
  'temporary pack dataset': { temporary: true },
};
const shared = recordId(1);
/** What each dataset has: the row that both have, and one of its own. */
const contents = (name) => {
  const mine = name === 'first' ? { x_code: 'first code' } : { x_kind: 'second kind' };
  const own = { x_placeid: recordId(name === 'first' ? 2 : 3), x_name: `Only ${name}` };
  const row = { x_placeid: shared, x_name: name, ...mine };
  return {
    same: [row, own],
    'without a shared column': [{ x_placeid: shared, ...mine }, own],
    'without its own column': [{ x_placeid: shared, x_name: name }, own],
    'with more columns': [{ ...row, x_code: `${name} code`, x_kind: `${name} kind`, x_size: `${name} size` }, own],
    'without the row': [own],
  };
};

async function places(t) {
  const { root } = await packStateFixture(t);
  const store = new DataStore();
  t.after(() => store.close());
  const rows = {};
  const pack = { id: 'contoso', datasets: {} };
  const library = {};
  for (const id of ['first', 'second'])
    pack.datasets[id] = () => ({ mappings, tables: { x_place: structuredClone(rows[id]) } });
  const itemOf = (id, { file, ...options }) => ({
    id,
    profile: id,
    counts: {},
    ...(file ? { file: path.join(root, `${id}.json`) } : { pack: 'contoso' }),
    ...options,
  });
  const write = (id, list) => {
    rows[id] = list;
    fs.writeFileSync(path.join(root, `${id}.json`), JSON.stringify({ mappings, tables: { x_place: list } }));
  };
  const sources = () => ({ packs: [pack], library, records: store.recordContext() });
  return {
    itemOf,
    write,
    pack,
    library,
    async start(items, preset) {
      const state = {
        mappings: structuredClone(mappings),
        tables: { x_place: structuredClone(preset) },
        permissions: [],
        plugins: [],
      };
      await applyStartupDatasets(state, items, sources());
      return state;
    },
    refresh: (state, item) => refreshDataset(state, item, sources()),
  };
}
const shown = ({ tables }) =>
  Object.fromEntries(tables.x_place.map(({ x_placeid: id, versionnumber: _version, ...row }) => [id, { ...row }]));

const PRESETS = {
  'no preset row': [],
  'a preset row': [{ x_placeid: shared, x_name: 'Preset', x_size: 'Preset size' }],
};

for (const [firstKind, first] of Object.entries(KINDS))
  for (const [secondKind, second] of Object.entries(KINDS))
    test(`a ${firstKind}, then a ${secondKind}: a refresh of one gives what a new state has`, async (t) => {
      const { itemOf, write, start, refresh } = await places(t);
      const items = { first: itemOf('first', first), second: itemOf('second', second) };
      const list = Object.values(items);
      for (const [presetName, preset] of Object.entries(PRESETS))
        for (const id of ['first', 'second'])
          for (const [change, rows] of Object.entries(contents(id))) {
            for (const name of ['first', 'second']) write(name, contents(name).same);
            const state = await start(list, preset);
            const label = `${presetName}, ${id} ${change}`;
            write(id, rows);
            await refresh(state, items[id]);
            const fresh = shown(await start(list, preset));
            assert.deepEqual(shown(state), fresh, label);
            // And back, so that no record of the values went wrong on the way.
            write(id, contents(id).same);
            await refresh(state, items[id]);
            const before = shown(await start(list, preset));
            assert.deepEqual(shown(state), before, `${label}, and back`);
            for (const name of ['first', 'second']) await refresh(state, items[name]);
            assert.deepEqual(shown(state), before, `${label}, and both again`);
          }
    });

test('a pack dataset with patchRows: true and a base preset keeps one record of both', async (t) => {
  const { itemOf, write, pack, library, start, refresh } = await places(t);
  const row = (fields) => ({ x_placeid: shared, ...fields });
  library.wide = {
    name: 'Wide',
    mappings,
    tables: { x_place: [row({ x_name: 'Base', x_code: 'Base code', x_kind: 'Base kind' })] },
  };
  write('first', [row({ x_name: 'Hosted' })]);
  pack.datasets.second = () => ({ base: 'wide', mappings, tables: { x_place: [row({ x_kind: 'Patched' })] } });
  const items = [itemOf('first', { file: true }), itemOf('second', { patchRows: true })];
  const state = await start(items, []);
  const expected = { [shared]: { x_name: 'Hosted', x_code: 'Base code', x_kind: 'Patched' } };
  assert.deepEqual(shown(state), expected);
  for (const item of [...items, items[0]]) {
    await refresh(state, item);
    assert.deepEqual(shown(state), expected, item.id);
  }
  // The record names the column of the patch, so the value under it is there when the patch ends.
  pack.datasets.second = () => ({ base: 'wide', mappings, tables: { x_place: [] } });
  await refresh(state, items[1]);
  assert.deepEqual(shown(state), shown(await start(items, [])));
});
