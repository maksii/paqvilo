// @test-kind contract: the dates of packs that stay fresh, and $time (mirage/docs/data-packs.md); a local feature without a hosted counterpart
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyStartupDatasets, mergeDataset, refreshDataset } from '../lib/data-generation.mjs';
import { presetLibrary, validatePack } from '../lib/preset-registry.mjs';
import { withPackSituations } from '../lib/record-dates.mjs';
import { timeSettings } from '../lib/simulation-settings.mjs';
import { guid, MAPPINGS, openDates, randomNumbers, requests } from './support/record-dates-store.mjs';

const at = (text) => Date.parse(`${text}T12:00:00Z`);
const row = (number, values) => ({ x_requestid: guid(number), x_name: `Row ${number}`, ...values });
const TABLES = () => ({
  x_request: [
    row(1, {
      createdon: '2026-11-28T08:00:00Z',
      modifiedon: '2026-11-29T08:00:00Z',
      x_duedate: '2026-12-02',
      birthdate: '1980-05-01',
    }),
    row(2, { createdon: '2026-11-20T08:00:00Z', x_duedate: null }),
  ],
});
const packOf = (time, tables = TABLES, more = {}) =>
  validatePack({
    id: 'contoso',
    name: 'Contoso',
    description: 'Invented data',
    matches: () => true,
    ...(time ? { time } : {}),
    presets: () => ({ demo: { name: 'Demo', load: () => ({ tables: tables() }) } }),
    ...more,
  });

// A preset is applied at `now`, as a first start does it.
async function seeded(pack, now, options = {}) {
  let time = at(now);
  const clock = { now: () => time };
  const open = await openDates({
    packs: [pack],
    presetLibrary: presetLibrary({ packs: [pack] }),
    clock,
    tables: {},
    ...options,
  });
  await open.store.applyPreset('demo');
  return {
    ...open,
    async startOn(date) {
      time = at(date);
      return open.start(time);
    },
    dates_: (number) => {
      const found = open.rows('x_request').find((entry) => entry.x_requestid === guid(number));
      return found && [found.createdon, found.modifiedon, found.x_duedate, found.birthdate];
    },
  };
}
const day = (text) => ['T08:00:00Z', 'T08:00:00Z', ''].map((time, index) => text[index] + time);

test('the dates of a pack move by the days since they were written, at each start, and never add up', async () => {
  const open = await seeded(packOf({ asOf: '2026-11-30' }), '2026-12-10');
  // Ten days have passed since the pack was written.
  assert.deepEqual(open.dates_(1), [...day(['2026-12-08', '2026-12-09', '2026-12-12']), '1980-05-01']);
  assert.equal(await open.startOn('2026-12-10'), null, 'a second start on the same day changes nothing');
  for (const date of ['2026-12-11', '2026-12-20', '2027-01-31', '2027-01-31']) await open.startOn(date);
  assert.deepEqual(open.dates_(1), [...day(['2027-01-29', '2027-01-30', '2027-02-02']), '1980-05-01']);
  // Also back, when the server time is set earlier.
  await open.startOn('2026-11-30');
  assert.deepEqual(
    open.tables().x_request.map(({ versionnumber, ...rest }) => (void versionnumber, rest)),
    TABLES().x_request,
  );
  assert.deepEqual(open.dates.list(), [], 'keeping dates fresh is no move of the stack');
});

test('a row that somebody changed or created stays, for good', async () => {
  const open = await seeded(packOf({ asOf: '2026-11-30' }), '2026-12-10');
  await open.store.update('x_request', guid(2), { x_name: 'Mine' }, { admin: true });
  await open.store.create('x_request', row(3, { x_duedate: '2026-12-24' }), { admin: true });
  const [mine, created] = [open.dates_(2), open.dates_(3)];
  await open.startOn('2026-12-11');
  await open.startOn('2026-12-15');
  assert.deepEqual([open.dates_(2), open.dates_(3)], [mine, created]);
  assert.equal(open.dates_(1)[2], '2026-12-17');
});

test('seed moves once, never moves nothing, and the setting wins over the pack', async () => {
  const once = await seeded(packOf({ asOf: { date: '2026-11-30', apply: 'seed' } }), '2026-12-10');
  assert.equal(once.dates_(1)[2], '2026-12-12');
  assert.equal(await once.startOn('2026-12-20'), null);
  assert.equal(once.dates_(1)[2], '2026-12-12');
  assert.equal(once.store.state.recordDates, undefined);

  const never = await seeded(packOf({ asOf: { date: '2026-11-30', apply: 'never' } }), '2026-12-10');
  assert.equal(never.dates_(1)[2], '2026-12-02');
  const none = await seeded(packOf(null), '2026-12-10');
  assert.equal(none.dates_(1)[2], '2026-12-02');

  const setting = await seeded(packOf({ asOf: '2026-11-30' }), '2026-12-10', { settings: { asOf: '2026-12-09' } });
  assert.equal(setting.dates_(1)[2], '2026-12-03');
});

test('excluded columns stay', async () => {
  const pack = packOf({ asOf: '2026-11-30', exclude: ['x_request.x_duedate'] });
  const open = await seeded(pack, '2026-12-10');
  assert.deepEqual(open.dates_(1).slice(0, 3), ['2026-12-08T08:00:00Z', '2026-12-09T08:00:00Z', '2026-12-02']);
  await open.startOn('2026-12-11');
  assert.equal(open.dates_(1)[2], '2026-12-02');
});

test('days are days of the zone', async () => {
  const tables = () => ({ x_request: [row(1, { createdon: '2026-03-27T08:00:00Z' })] });
  const open = await seeded(packOf({ asOf: '2026-03-27' }, tables), '2026-03-28', { zone: 'Europe/Berlin' });
  assert.equal(open.dates_(1)[0], '2026-03-28T08:00:00Z');
  // 09:00 in Berlin stays 09:00 over the change of the clocks.
  await open.startOn('2026-03-30');
  assert.equal(open.dates_(1)[0], '2026-03-30T07:00:00Z');
});

test('a date that stands for never, such as 9999-12-31, stays', async () => {
  const tables = () => ({ x_request: [row(1, { x_duedate: '9999-12-31', createdon: '2026-11-28T08:00:00Z' })] });
  const open = await seeded(packOf({ asOf: '2026-11-30' }, tables), '2026-12-10');
  assert.deepEqual([open.dates_(1)[0], open.dates_(1)[2]], ['2026-12-08T08:00:00Z', '9999-12-31']);
  await open.startOn('2026-12-20');
  assert.deepEqual([open.dates_(1)[0], open.dates_(1)[2]], ['2026-12-18T08:00:00Z', '9999-12-31']);
});

test('$time becomes a date when the row is stored, and moves on with asOf from there', async () => {
  const tables = () => ({
    x_request: [
      row(1, {
        createdon: { $time: '-1h' },
        x_duedate: { $time: '-3bd' },
        x_visit: { $time: 'startOfDay+9h' },
        modifiedon: '2026-11-29T08:00:00Z',
      }),
    ],
  });
  const plain = await seeded(packOf(null, tables), '2026-12-10');
  const stored = () => plain.rows('x_request')[0];
  assert.deepEqual(
    [stored().createdon, stored().x_duedate, stored().x_visit],
    ['2026-12-10T11:00:00Z', '2026-12-07', '2026-12-10T09:00:00Z'],
  );
  await plain.startOn('2026-12-12');
  assert.equal(stored().createdon, '2026-12-10T11:00:00Z', 'without asOf it stays what it was');

  const fresh = await seeded(packOf({ asOf: '2026-11-30' }, tables), '2026-12-10');
  assert.deepEqual(fresh.dates_(1).slice(0, 3), ['2026-12-10T11:00:00Z', '2026-12-09T08:00:00Z', '2026-12-07']);
  await fresh.startOn('2026-12-12');
  assert.deepEqual(fresh.dates_(1).slice(0, 3), ['2026-12-12T11:00:00Z', '2026-12-11T08:00:00Z', '2026-12-09']);
});

test('mergeDataset solves $time with the real time', () => {
  const state = { mappings: MAPPINGS, tables: {}, permissions: [], plugins: [] };
  const fragment = { tables: { x_request: [row(1, { createdon: { $time: '-1h' }, x_duedate: { $time: 'now' } })] } };
  const [stored] = mergeDataset(state, fragment).state.tables.x_request;
  assert.ok(Math.abs(Date.parse(stored.createdon) - (Date.now() - 3_600_000)) < 60_000, stored.createdon);
  assert.match(stored.x_duedate, /^\d{4}-\d\d-\d\d$/);
});

test('$time in a column without dates, or a text that is no time, is refused with its place', async () => {
  const refused = (values, message) =>
    assert.rejects(
      seeded(
        packOf(null, () => ({ x_request: [row(1, values)] })),
        '2026-12-10',
      ),
      message,
    );
  await refused({ x_name: { $time: '-1h' } }, /x_request\.x_name \(row 0\): the column holds no dates/);
  await refused({ x_duedate: { $time: 'soon' } }, /x_request\.x_duedate \(row 0\): .*soon/);
  await refused({ x_duedate: { $time: '-1h', other: 1 } }, /\$time stands alone, without other/);
});

test('moves on fresh rows go along with the days, and undo gives back what asOf says that day', async () => {
  const open = await seeded(packOf({ asOf: '2026-11-30' }), '2026-12-10');
  await open.apply({ tables: ['x_request'], columns: ['x_duedate'], shift: '-5d' }, at('2026-12-10'));
  assert.equal(open.dates_(1)[2], '2026-12-07');
  await open.startOn('2026-12-13');
  assert.equal(open.dates_(1)[2], '2026-12-10');
  // Again on top of it, on a later day.
  await open.apply({ tables: ['x_request'], columns: ['x_duedate'], shift: '+1mo' }, at('2026-12-13'));
  await open.startOn('2026-12-14');
  assert.equal(open.dates_(1)[2], '2027-01-11');
  await open.undo();
  assert.equal(open.dates_(1)[2], '2026-12-11');
  await open.undo();
  assert.deepEqual(open.dates_(1).slice(0, 3), day(['2026-12-12', '2026-12-13', '2026-12-16']));
  await open.startOn('2026-11-30');
  assert.equal(open.dates_(1)[2], '2026-12-02');
});

test('a fresh row that was moved and then changed keeps the change, and undo still works', async () => {
  const open = await seeded(packOf({ asOf: '2026-11-30' }), '2026-12-10');
  await open.apply(
    { tables: ['x_request'], columns: ['x_duedate', 'createdon'], history: false, shift: '-5d' },
    at('2026-12-10'),
  );
  await open.store.update('x_request', guid(1), { x_name: 'Mine' }, { admin: true });
  await open.startOn('2026-12-13');
  assert.equal(open.dates_(1)[2], '2026-12-07');
  const undone = await open.undo();
  assert.equal(undone.kept, 0);
  assert.equal(open.dates_(1)[2], '2026-12-12');
  await open.startOn('2026-12-20');
  assert.equal(open.dates_(1)[2], '2026-12-12');
});

test('fresh rows stay known over restarts from a file', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'record-dates-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'state.json');
  const pack = packOf({ asOf: '2026-11-30' });
  const first = await seeded(pack, '2026-12-10', { file });
  await first.store.closeRecordStorage();
  for (const [date, due] of [
    ['2026-12-11', '2026-12-13'],
    ['2026-12-31', '2027-01-02'],
  ]) {
    const open = await openDates({ file, packs: [pack] });
    await open.start(at(date));
    assert.equal(open.rows('x_request')[0].x_duedate, due);
    await open.store.closeRecordStorage();
  }
  // An exclusion that comes later gives the column its written value back; without `asOf` everything stays from then on.
  const excluded = await openDates({ file, packs: [packOf({ asOf: '2026-11-30', exclude: ['x_duedate'] })] });
  await excluded.start(at('2027-01-01'));
  assert.deepEqual(
    [excluded.rows('x_request')[0].x_duedate, excluded.rows('x_request')[0].createdon],
    ['2026-12-02', '2026-12-30T08:00:00Z'],
  );
  await excluded.store.closeRecordStorage();
  const silent = await openDates({ file, packs: [packOf(null)] });
  await silent.start(at('2027-06-01'));
  assert.equal(silent.rows('x_request')[0].createdon, '2026-12-30T08:00:00Z');
  await silent.store.closeRecordStorage();
});

test('any mix of starts, moves, undo and changes: untouched rows end at the values of the pack, changed ones stay', async () => {
  for (let seed = 1; seed <= 15; seed++) {
    const random = randomNumbers(seed);
    const one = (values) => values[random(values.length)];
    const stamp = () => new Date(at('2025-01-15') + random(700) * 86_400_000 + random(86_400) * 1000).toISOString();
    const written = Array.from({ length: 12 }, (_, index) =>
      row(index + 1, {
        createdon: stamp(),
        ...(random(2) ? { modifiedon: stamp() } : {}),
        x_duedate: random(3) ? stamp().slice(0, 10) : null,
        ...(random(2) ? { scheduledstart: '2026-01-31T08:00:00Z', scheduledend: '2026-01-31T09:00:00Z' } : {}),
      }),
    );
    const pack = packOf({ asOf: '2026-11-30' }, () => ({ x_request: structuredClone(written) }));
    const open = await seeded(pack, '2026-12-10', { zone: one([null, 'Europe/Berlin', 330]) });
    const changed = new Map();
    let today = '2026-12-10';
    for (let step = 0; step < 16; step++) {
      const action = random(5);
      if (action === 0) {
        today = new Date(at('2026-11-30') + random(500) * 86_400_000).toISOString().slice(0, 10);
        await open.startOn(today);
      } else if (action === 1) {
        const number = 1 + random(12);
        await open.store.update('x_request', guid(number), { x_duedate: '2030-05-05' }, { admin: true });
        changed.set(number, true);
      } else if (action === 2 && open.dates.list().length) {
        const free = open.dates.list().filter(({ overlappedBy }) => !overlappedBy.length);
        await open.undo({ id: one(free).id });
      } else {
        const move = one([
          { shift: one(['+1mo', '-5d', '+36h', '+1y']) },
          { tables: ['x_request'], ids: [guid(1 + random(12))], at: { column: 'createdon', ago: '3d', keep: true } },
          { tables: ['x_request'], newest: { column: 'createdon', ago: '1h' } },
          { tables: ['x_request'], columns: ['createdon'], spread: { last: '10d', seed: String(seed) } },
        ]);
        await open.apply(move, at(today));
      }
    }
    if (open.dates.list().length) await open.undo({ all: true });
    await open.startOn('2026-11-30');
    const rows = open.rows('x_request');
    for (const [index, original] of written.entries()) {
      const { versionnumber, ...now } = rows[index];
      void versionnumber;
      if (changed.has(index + 1)) assert.equal(now.x_name, original.x_name);
      else assert.deepEqual(now, original, `seed ${seed}, row ${index + 1}`);
    }
  }
});

test('applying the preset again starts from the values of the pack, and drops the moves on its tables', async () => {
  const open = await seeded(packOf({ asOf: '2026-11-30' }), '2026-12-10');
  await open.apply({ shift: '+3d' }, at('2026-12-10'));
  await open.startOn('2026-12-12');
  await open.store.applyPreset('demo');
  assert.deepEqual(open.dates.list(), []);
  assert.deepEqual(open.dates_(1).slice(0, 3), day(['2026-12-10', '2026-12-11', '2026-12-14']));
  await open.startOn('2026-12-13');
  assert.equal(open.dates_(1)[2], '2026-12-15');
});

test('datasets: only the rows that a dataset added are fresh, and a refresh starts them again', async () => {
  let version = '1';
  let rows = () => [row(1, { x_duedate: '2026-12-02' }), row(5, { x_duedate: '2026-12-05' })];
  const pack = packOf({ asOf: '2026-11-30' }, TABLES, {
    presets: () => ({}),
    datasets: { items: () => ({ provenance: { version }, mappings: MAPPINGS, tables: { x_request: rows() } }) },
  });
  let time = at('2026-12-10');
  const open = await openDates({
    packs: [pack],
    clock: { now: () => time },
    tables: { x_request: requests(1, () => ({ x_duedate: '2026-06-01' })) },
  });
  const { store } = open;
  const item = { id: 'items', profile: 'items', pack: 'contoso' };
  const sources = () => ({
    packs: [pack],
    library: presetLibrary({ packs: [pack] }),
    records: store.recordContext(),
    portal: {},
    metadata: {},
  });
  const step = (run) => store.transact(() => run(store.state), { cloneResult: false });
  const due = () => open.rows('x_request').map((entry) => entry.x_duedate);
  await step((state) => applyStartupDatasets(state, [item], sources()));
  // The first row was there before the dataset.
  assert.deepEqual(due(), ['2026-06-01', '2026-12-15']);
  time = at('2026-12-11');
  await open.start(time);
  assert.deepEqual(due(), ['2026-06-01', '2026-12-16']);
  version = '2';
  rows = () => [row(5, { x_duedate: '2026-12-01' }), row(6, { x_duedate: '2026-12-06' })];
  await step((state) => refreshDataset(state, item, sources()));
  assert.deepEqual(due(), ['2026-06-01', '2026-12-12', '2026-12-17']);
  time = at('2026-12-12');
  await open.start(time);
  assert.deepEqual(due(), ['2026-06-01', '2026-12-13', '2026-12-18']);
});

test('the rows of a pack that only another site loads wait for it', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'record-dates-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'state.json');
  const pack = packOf({ asOf: '2026-11-30', exclude: ['x_duedate'] });
  const first = await seeded(pack, '2026-12-10', { file });
  await first.store.closeRecordStorage();
  const open = await openDates({ file, packs: [] });
  assert.equal(await open.start(at('2026-12-12')), null);
  open.dates.addPacks([pack]);
  await open.start(at('2026-12-12'));
  const [stored] = open.rows('x_request');
  assert.deepEqual([stored.createdon, stored.x_duedate], ['2026-12-10T08:00:00Z', '2026-12-02']);
  await open.store.closeRecordStorage();
});

test('what one pack excludes holds for its own rows only, also when its rows join later', async () => {
  const values = { createdon: '2026-11-28T08:00:00Z', x_seen: '2026-11-28T08:00:00Z' };
  const first = packOf({ asOf: '2026-11-30' }, () => ({ x_request: [row(1, values)] }));
  const second = validatePack({
    ...packOf({ asOf: '2026-11-30', exclude: ['x_seen'] }, TABLES, {
      datasets: { more: () => ({ tables: { x_request: [row(2, { ...values, x_duedate: '2026-12-01' })] } }) },
    }),
    id: 'fabrikam',
  });
  const open = await seeded(first, '2026-12-01', { packs: [first, second] });
  const sources = { packs: [second], library: {}, records: open.store.recordContext(), portal: {}, metadata: {} };
  await open.store.transact(
    () => applyStartupDatasets(open.store.state, [{ id: 'more', profile: 'more', pack: 'fabrikam' }], sources),
    { cloneResult: false },
  );
  await open.startOn('2026-12-10');
  assert.deepEqual(
    open.rows('x_request').map((entry) => [entry.createdon, entry.x_seen]),
    [
      ['2026-12-08T08:00:00Z', '2026-12-08T08:00:00Z'],
      ['2026-12-08T08:00:00Z', '2026-11-28T08:00:00Z'],
    ],
  );
});

test('a pack declares its time in one place, and what does not belong there is refused by name', () => {
  assert.throws(() => packOf({ asOf: 'yesterday' }), /contoso.*asOf/s);
  assert.throws(() => packOf({ server: 'now' }), /time\.server is not known/);
  assert.throws(() => packOf({ situations: { late: { records: [{ shift: '3d' }] } } }), /needs a direction/);
  const pack = packOf({
    situations: { late: { records: [{ shift: '-3d' }] }, end: { server: '2026-12-31T16:00:00Z' } },
  });
  assert.equal(withPackSituations(null, [packOf(null)]), null);
  assert.deepEqual(Object.keys(withPackSituations(null, [pack]).situations), ['late', 'end']);
  const own = timeSettings({ situations: { end: { server: 'now' } } });
  assert.equal(withPackSituations(own, [pack]).situations.end.server.at, 'now');
});

test('dates that a dataset filled into the row of a file stay fresh, and those of the file stay', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mirage-as-of-file-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'rows.json');
  const hosted = { x_requestid: guid(1), createdon: '2026-01-05T08:00:00Z' };
  await fs.writeFile(file, JSON.stringify({ tables: { x_request: [hosted] } }));
  const pack = packOf({ asOf: '2026-11-30' }, TABLES, { datasets: { dated: () => ({ tables: TABLES() }) } });
  let now = at('2026-12-10');
  const open = await openDates({ packs: [pack], clock: { now: () => now }, tables: {} });
  const state = open.store.snapshot(undefined, { forkTables: true });
  const items = [
    { id: 'rows', file },
    { id: 'dated', pack: 'contoso', profile: 'dated' },
  ];
  const sources = { packs: [pack], records: open.store.recordContext() };
  await applyStartupDatasets(state, items, sources);
  await open.store.transact(() => void (open.store.state = state));
  const dates = () => {
    const found = open.rows('x_request').find((entry) => entry.x_requestid === guid(1));
    return [found.createdon, found.modifiedon, found.x_duedate];
  };
  assert.deepEqual(dates(), [hosted.createdon, '2026-12-09T08:00:00Z', '2026-12-12']);
  await open.start((now = at('2026-12-20')));
  assert.deepEqual(dates(), [hosted.createdon, '2026-12-19T08:00:00Z', '2026-12-22']);
});

for (const [name, preset] of [
  ['that a dataset filled', false],
  ['of a preset', true],
])
  test(`a file that takes over one date of a row ${name} leaves the others moving`, async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mirage-as-of-over-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'rows.json');
    const write = (fields) =>
      fs.writeFile(file, JSON.stringify({ tables: { x_request: [{ x_requestid: guid(1), ...fields }] } }));
    await write({ x_name: 'Hosted' });
    const pack = packOf({ asOf: '2026-11-30' }, TABLES, { datasets: { dated: () => ({ tables: TABLES() }) } });
    let now = at('2026-12-10');
    const open = await openDates({
      packs: [pack],
      presetLibrary: presetLibrary({ packs: [pack] }),
      clock: { now: () => now },
      tables: {},
    });
    if (preset) await open.store.applyPreset('demo');
    const rows = { id: 'rows', file };
    const dated = { id: 'dated', pack: 'contoso', profile: 'dated' };
    const items = preset ? [rows] : [rows, dated];
    const edit = async (run) => {
      const state = open.store.snapshot(undefined, { forkTables: true });
      await run(state, { packs: [pack], records: open.store.recordContext() });
      await open.store.transact(() => void (open.store.state = state));
    };
    const dates = () => {
      const found = open.rows('x_request').find((entry) => entry.x_requestid === guid(1));
      return [found.createdon, found.modifiedon, found.x_duedate];
    };
    await edit((state, sources) => applyStartupDatasets(state, items, sources));
    assert.deepEqual(dates(), day(['2026-12-08', '2026-12-09', '2026-12-12']));

    await write({ x_name: 'Hosted', x_duedate: '2027-03-01' });
    await edit((state, sources) => refreshDataset(state, rows, sources));
    await open.start((now = at('2026-12-20')));
    assert.deepEqual(dates(), day(['2026-12-18', '2026-12-19', '2027-03-01']));
    if (preset) return;
    // A refresh of the other dataset leaves the date of the file where it is, and the rest moves on.
    await edit((state, sources) => refreshDataset(state, dated, sources));
    await open.start((now = at('2026-12-21')));
    assert.deepEqual(dates(), day(['2026-12-19', '2026-12-20', '2027-03-01']));

    // The date that returns when the file drops it moves again with the others.
    await write({ x_name: 'Hosted' });
    await edit((state, sources) => refreshDataset(state, rows, sources));
    assert.equal(dates()[2], '2026-12-23');
    await open.start((now = at('2026-12-22')));
    assert.deepEqual(dates(), day(['2026-12-20', '2026-12-21', '2026-12-24']));
    await edit((state, sources) => refreshDataset(state, dated, sources));
    await open.start((now = at('2026-12-23')));
    assert.deepEqual(dates(), day(['2026-12-21', '2026-12-22', '2026-12-25']));
  });

test('the dates of a pack dataset keep moving when it is refreshed under a file', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mirage-as-of-under-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'rows.json');
  await fs.writeFile(
    file,
    JSON.stringify({ tables: { x_request: [{ x_requestid: guid(1), x_duedate: '2027-03-01' }] } }),
  );
  for (const patchRows of [false, true]) {
    const pack = packOf({ asOf: '2026-11-30' }, TABLES, { datasets: { dated: () => ({ tables: TABLES() }) } });
    let now = at('2026-12-10');
    const open = await openDates({ packs: [pack], clock: { now: () => now }, tables: {} });
    const dated = { id: 'dated', pack: 'contoso', profile: 'dated', patchRows };
    const state = open.store.snapshot(undefined, { forkTables: true });
    const sources = { packs: [pack], records: open.store.recordContext() };
    await applyStartupDatasets(state, [dated, { id: 'rows', file }], sources);
    await refreshDataset(state, dated, sources);
    await open.store.transact(() => void (open.store.state = state));
    await open.start((now = at('2026-12-20')));
    const found = open.rows('x_request').find((entry) => entry.x_requestid === guid(1));
    assert.deepEqual(
      [found.createdon, found.modifiedon, found.x_duedate],
      day(['2026-12-18', '2026-12-19', '2027-03-01']),
      `patchRows: ${patchRows}`,
    );
  }
});
