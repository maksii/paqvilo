// @test-kind contract: `$time` in presets whose rows are kept in paged storage (mirage/docs/data-packs.md, dates that stay fresh)
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { DataStore } from '../lib/data.mjs';
import { defineLazyPreset } from '../lib/preset-registry.mjs';
import { appendStoredRecord, pagedRecordsOf } from '../lib/record-tables.mjs';
import { fixedClock } from '../lib/runtime-clock.mjs';
import { createSeedTime } from '../lib/record-date-seeds.mjs';
import { recordSources } from '../lib/record-sources.mjs';
import { createTimeCalendar } from '../lib/time-calendar.mjs';
import { ownedFixture, makeTemporaryDirectory, removeFixtureDirectory } from '../testing/owned-fixture.mjs';

const NOW = Date.parse('2026-06-15T12:00:00Z');
const AN_HOUR_AGO = '2026-06-15T11:00:00Z';
const WRITTEN = '2026-06-01T08:00:00Z';
const field = (dataverseType) => ({ dataverseType });
const mappings = {
  item: {
    idColumn: 'itemid',
    entitySet: 'items',
    nameColumn: 'name',
    fields: { name: field('nvarchar'), duedate: field('datetime') },
  },
};
const rows = (count, duedate = WRITTEN) =>
  Array.from({ length: count }, (_, index) => ({ itemid: `row-${index}`, name: `Item ${index}`, duedate }));

/** A store over one state file; `open()` starts it again, and `counted()` tells the reads and writes of stored rows. */
async function storage(t, presetLibrary = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'invented-paged-dates-'));
  const owner = ownedFixture(t);
  owner.remove(() => removeFixtureDirectory(root));
  let store = null;
  owner.add(() => store?.closeRecordStorage());
  const open = async () => {
    await store?.close?.();
    store?.closeRecordStorage();
    store = new DataStore({ file: path.join(root, 'state.json'), presetLibrary, clock: fixedClock(NOW) });
    await store.init();
    return store;
  };
  const counted = async (work) => {
    const session = store.ensureRecordSession();
    const { readRow, put } = session;
    const counts = { reads: 0, writes: 0 };
    session.readRow = (...args) => (counts.reads++, readRow.apply(session, args));
    session.put = (...args) => (counts.writes++, put.apply(session, args));
    await work();
    Object.assign(session, { readRow, put });
    return counts;
  };
  const apply = (name) => store.applyPreset(name, { returnSnapshot: false });
  const due = (index) => store.state.tables.item[index].duedate;
  return { open, counted, apply, due, store: () => store };
}
const streamed = (duedate, count = 2000) => {
  const library = {};
  const createOwned = ({ records }) => ({
    mappings,
    tables: { item: records.table(rows(count, duedate).values(), { primaryKey: 'itemid' }) },
  });
  defineLazyPreset(library, 'pack', { name: 'Pack', createOwned }, {});
  return library;
};
/** Saves the rows of the state as a preset, as paged storage shares them. */
const saveAs = (store, name) => {
  store.state.presets[name] = {
    name,
    userConfigured: true,
    mappings,
    tables: { item: pagedRecordsOf(store.state.tables.item).fork() },
  };
};

test('the streamed rows of a pack are written once and never read back, with and without $time', async (t) => {
  for (const [duedate, expected] of [
    [WRITTEN, WRITTEN],
    [{ $time: '-1h' }, AN_HOUR_AGO],
  ]) {
    const { open, counted, apply, due } = await storage(t, streamed(duedate));
    await open();
    assert.deepEqual(await counted(() => apply('pack')), { reads: 0, writes: 2000 });
    assert.deepEqual([due(0), due(1999)], [expected, expected]);
  }
});

test('the date of a pack moves streamed rows in the pass that stores them', async (t) => {
  const { open } = await storage(t);
  const store = await open();
  const calendar = createTimeCalendar({ zone: null });
  const context = {
    store,
    calendar,
    asOf: () => ({ date: '2026-06-05', apply: 'start' }),
    isPlatformTable: () => false,
  };
  const session = store.ensureRecordSession();
  let read = 0;
  const source = function* () {
    for (const row of rows(500)) {
      read++;
      yield row;
    }
  };
  const item = recordSources(session).table(source(), { primaryKey: 'itemid' });
  const { tables } = createSeedTime(context, NOW).prepare({ mappings, tables: { item } }, { pack: 'contoso' });
  assert.equal(read, 500);
  assert.equal(tables.item.length, 500);
  assert.equal(tables.item[499].duedate, '2026-06-11T08:00:00Z');
});

test('a saved preset is applied without a read of its rows, also after a restart', async (t) => {
  const { open, counted, apply, due, store } = await storage(t, streamed({ $time: '-1h' }));
  await open();
  await apply('pack');
  saveAs(store(), 'saved');
  await store().save();
  for (const restart of [false, true]) {
    if (restart) await open();
    assert.deepEqual(await counted(() => apply('saved')), { reads: 0, writes: 0 }, `restart: ${restart}`);
    assert.equal(due(7), AN_HOUR_AGO);
  }
});

test('a $time written into a row of a saved preset counts, also after a save, a compaction and a restart', async (t) => {
  const { open, apply, due, store } = await storage(t, streamed(WRITTEN));
  await open();
  await apply('pack');
  const edits = {
    column: (item) => (item[3].duedate = { $time: '-1h' }),
    row: (item) => (item[3] = { ...item[3], duedate: { $time: '-1h' } }),
    added: (item) => item.splice(3, 1, { itemid: 'row-3', name: 'Item 3', duedate: { $time: '-1h' } }),
  };
  for (const [name, edit] of Object.entries(edits)) {
    saveAs(store(), name);
    edit(store().state.presets[name].tables.item);
  }
  const check = async (when) => {
    for (const name of Object.keys(edits)) {
      await apply(name);
      assert.deepEqual([due(2), due(3)], [WRITTEN, AN_HOUR_AGO], `${name}, ${when}`);
      assert.deepEqual(store().state.presets[name].tables.item[3].duedate, { $time: '-1h' }, 'the preset keeps it');
    }
  };
  await check('at once');
  await store().save();
  await open();
  await check('after a restart');
  await store().compact();
  await check('after a compaction');
  await open();
  await check('after both');
});

test('a $time in the presets of an imported state counts, also after a save and a restart', async (t) => {
  const { open, apply, due, store } = await storage(t);
  await open();
  const imported = { name: 'Imported', userConfigured: true, mappings, tables: { item: rows(5, { $time: '-1h' }) } };
  await store().replaceState({ ...store().snapshot(), presets: { imported } });
  await apply('imported');
  assert.equal(due(4), AN_HOUR_AGO);
  await store().save();
  await open();
  await apply('imported');
  assert.equal(due(4), AN_HOUR_AGO);
  assert.deepEqual(store().state.presets.imported.tables.item[4].duedate, { $time: '-1h' });
});

test('a table that takes stored rows of another one takes its $time along', async (t) => {
  const { open } = await storage(t);
  const session = (await open()).ensureRecordSession();
  const source = session.from(rows(2, { $time: '-1h' }), { primaryKey: 'itemid' });
  const target = session.from(rows(0), { primaryKey: 'itemid' });
  assert.equal(pagedRecordsOf(target).timeValues, false);
  appendStoredRecord(target, source, 1);
  assert.equal(pagedRecordsOf(target).timeValues, true);
});
