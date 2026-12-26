// @test-kind contract: undo of record date moves (mirage/docs/time.md); a local feature without a hosted counterpart
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { copyState } from '../lib/state-copy.mjs';
import { assertSectionShapes } from '../lib/state-import.mjs';
import { date, guid, MAPPINGS, NOW, openDates, randomNumbers, requests, table } from './support/record-dates-store.mjs';

const due = (rows) => rows('x_request').map((row) => row.x_duedate);
const versionless = (tables) =>
  JSON.parse(JSON.stringify(tables), (key, value) => (key === 'versionnumber' ? undefined : value));
async function folder(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'record-dates-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('undo keeps what somebody changed since, and a deleted row stays deleted', async () => {
  const { store, apply, undo, rows } = await openDates({
    tables: { x_request: requests(3, () => ({ x_duedate: '2026-11-10', x_seen: '2026-11-01T00:00:00Z' })) },
  });
  await apply({ shift: '+1d' });
  await store.update('x_request', guid(1), { x_duedate: '2027-05-05' }, { admin: true });
  await store.remove('x_request', guid(3), { admin: true });
  const undone = await undo();
  assert.deepEqual([undone.kept, undone.gone], [1, 1]);
  assert.deepEqual(
    rows('x_request').map((row) => [row.x_duedate, row.x_seen]),
    [
      ['2027-05-05', '2026-11-01T00:00:00Z'],
      ['2026-11-10', '2026-11-01T00:00:00Z'],
    ],
  );
  assert.equal(store.state.recordDates, undefined);
});

test('moves of different dates undo in any order; one that a later move used is refused with the names of the later ones', async () => {
  const { apply, undo, rows, dates } = await openDates({
    tables: { x_request: requests(2, () => ({ x_duedate: '2026-11-10', x_seen: '2026-11-01T00:00:00Z' })) },
  });
  const move = (columns, shift) => apply({ tables: ['x_request'], columns, shift });
  await move(['x_duedate'], '+1d');
  await move(['x_seen'], '+1d');
  await move(['x_duedate'], '+1w');
  assert.deepEqual(
    dates.list().map(({ id, overlappedBy }) => [id, overlappedBy]),
    [
      ['m3', []],
      ['m2', []],
      ['m1', ['m3']],
    ],
  );
  await assert.rejects(undo({ id: 'm1' }), (error) => {
    assert.equal(error.code, 'MoveOverlapped');
    assert.equal(error.status, 409);
    assert.deepEqual(error.details, { id: 'm1', overlappedBy: ['m3'] });
    return true;
  });
  await undo({ id: 'm2' });
  assert.equal(rows('x_request')[0].x_seen, '2026-11-01T00:00:00Z');
  assert.deepEqual(due(rows), ['2026-11-18', '2026-11-18']);
  await undo({ id: 'm3' });
  await undo({ id: 'm1' });
  assert.deepEqual(due(rows), ['2026-11-10', '2026-11-10']);
  await assert.rejects(undo(), { code: 'NothingToUndo', status: 409 });
});

test('undo of some moves leaves the others, and refuses when another move lies on top', async () => {
  const { store, dates, rows, undo } = await openDates({
    tables: { x_request: requests(1, () => ({ x_duedate: '2026-11-10', x_seen: '2026-11-01T00:00:00Z' })) },
  });
  const apply = (columns, source) =>
    store.transact(
      () => dates.apply([{ tables: ['x_request'], columns, shift: '+1d', history: true }], { now: NOW, source }),
      {
        tracked: true,
        cloneResult: false,
      },
    );
  await apply(['x_duedate'], 'setting');
  await apply(['x_duedate', 'x_seen'], 'request');
  await assert.rejects(undo({ ids: ['m1'] }), { code: 'MoveOverlapped' });
  await undo({ ids: ['m2'] });
  assert.deepEqual(
    rows('x_request').map((row) => [row.x_duedate, row.x_seen]),
    [['2026-11-11', '2026-11-01T00:00:00Z']],
  );
  assert.deepEqual(
    dates.list().map(({ source }) => source),
    ['setting'],
  );
  await assert.rejects(undo({ ids: ['m2'] }), { code: 'NothingToUndo' });
  await assert.rejects(
    undo({ all: true, dryRun: false }).then(() => undo()),
    { code: 'NothingToUndo' },
  );
});

test('an unknown move is refused, and a dry run of undo changes nothing', async () => {
  const { store, apply, undo, dates, rows } = await openDates({
    tables: { x_request: requests(1, () => ({ x_duedate: '2026-11-10' })) },
  });
  await apply({ shift: '+1d' });
  await assert.rejects(undo({ id: 'm9' }), { code: 'MoveNotFound', status: 404 });
  const revision = store.dataRevision();
  const dry = await dates.undo({ dryRun: true });
  assert.deepEqual(dry.tables[0].columns[0].newest, { before: '2026-11-11', after: '2026-11-10' });
  assert.equal(store.dataRevision(), revision);
  assert.deepEqual(due(rows), ['2026-11-11']);
});

test('a failed step leaves rows and moves as they were', async () => {
  const { store, dates, tables, rows } = await openDates({
    tables: { x_request: requests(2, () => ({ x_duedate: '2026-11-10', versionnumber: 5 })) },
  });
  const details = { [guid(41)]: { oldValue: { x_duedate: '2026-11-09' }, newValue: { x_duedate: '2026-11-10' } } };
  await store.transact(
    () => {
      store.state.tables.audit = [{ auditid: guid(41), objectid: { id: guid(1), logical_name: 'x_request' } }];
      store.state.dataverse = { auditDetails: structuredClone(details) };
    },
    { cloneResult: false },
  );
  const before = tables();
  const step = store.transact(
    async () => {
      await dates.apply([{ tables: null, shift: '+1d', history: true }], { now: NOW });
      assert.deepEqual(due(rows), ['2026-11-11', '2026-11-11']);
      assert.equal(store.state.dataverse.auditDetails[guid(41)].newValue.x_duedate, '2026-11-11');
      throw new Error('stop');
    },
    { tracked: true, cloneResult: false },
  );
  await assert.rejects(step, /stop/);
  assert.deepEqual(store.state.dataverse.auditDetails, details);
  assert.deepEqual(tables(), before);
  assert.equal(store.state.recordDates, undefined);
});

test('a move is undone after a restart and in a copy of the state', async (t) => {
  const directory = await folder(t);
  const file = path.join(directory, 'state.json');
  const first = await openDates({ file, tables: { x_request: requests(3, () => ({ x_duedate: '2026-11-10' })) } });
  await first.apply({ shift: '+1d' });
  await first.store.closeRecordStorage();
  const copied = path.join(directory, 'copy', 'state.json');
  await fs.mkdir(path.dirname(copied));
  await copyState(file, copied);
  for (const target of [file, copied]) {
    const { rows, undo, dates, store } = await openDates({ file: target });
    assert.deepEqual(due(rows), ['2026-11-11', '2026-11-11', '2026-11-11']);
    assert.equal(dates.list().length, 1);
    await undo();
    assert.deepEqual(due(rows), ['2026-11-10', '2026-11-10', '2026-11-10']);
    await store.closeRecordStorage();
  }
});

test('an export carries the moves, and a preset that replaces a table drops what the moves know about it', async () => {
  const { store, apply, dates } = await openDates({
    tables: {
      x_request: requests(1, () => ({ x_duedate: '2026-11-10' })),
      x_error: [{ x_errorid: guid(9), createdon: '2026-11-03T00:00:00Z' }],
    },
    presetLibrary: {
      fresh: { id: 'fresh', name: 'Fresh', tables: { x_request: requests(1, () => ({ x_duedate: '2026-01-01' })) } },
    },
  });
  await apply({ shift: '+1d' });
  let text = '';
  await store.exportState(async (chunks) => {
    for await (const chunk of chunks) text += chunk;
  });
  const exported = JSON.parse(text);
  assert.equal(exported.recordDates.moves.length, 1);
  assertSectionShapes(exported);
  assert.throws(() => assertSectionShapes({ ...exported, recordDates: 'oops' }), /recordDates/);
  assert.throws(() => assertSectionShapes({ ...exported, recordDates: { moves: {} } }), /recordDates\.moves/);
  await store.applyPreset('fresh');
  assert.deepEqual(
    dates.list().map((move) => move.tables),
    [['x_error']],
  );
});

test('paged and elastic tables move and undo as others do', async () => {
  const elastic = table(
    'x_reading',
    { x_at: date(), partitionid: { dataverseType: 'nvarchar' } },
    { tableType: 'Elastic' },
  );
  const { store, apply, undo, rows, tables } = await openDates({
    mappings: { ...MAPPINGS, x_reading: elastic },
    tables: {},
  });
  await store.transact(
    () => {
      const session = store.ensureRecordSession();
      store.state.tables.x_request = session.from(
        requests(3000, (index) => ({ x_duedate: '2026-11-10', versionnumber: index + 1 })),
        { primaryKey: 'x_requestid' },
      );
      // One ID in two partitions is two rows.
      store.state.tables.x_reading = ['a', 'b'].map((partitionid, index) => ({
        x_readingid: guid(1),
        partitionid,
        x_at: `2026-11-0${index + 1}T00:00:00Z`,
      }));
    },
    { cloneResult: false },
  );
  const before = versionless(tables());
  await apply({ tables: ['x_request', 'x_reading'], shift: '+1d' });
  assert.ok(due(rows).every((value) => value === '2026-11-11'));
  assert.equal((await store.get('x_request', guid(2999), { admin: true })).x_duedate, '2026-11-11');
  assert.deepEqual(
    rows('x_reading').map((row) => row.x_at),
    ['2026-11-02T00:00:00Z', '2026-11-03T00:00:00Z'],
  );
  await apply({ tables: ['x_reading'], filter: "partitionid eq 'b'", shift: '+1d' });
  assert.deepEqual(
    rows('x_reading').map((row) => row.x_at),
    ['2026-11-02T00:00:00Z', '2026-11-04T00:00:00Z'],
  );
  await undo({ all: true });
  assert.deepEqual(versionless(tables()), before);
});

test('any mix of moves, undone in any order that is allowed and over restarts, ends at the first state', async (t) => {
  const directory = await folder(t);
  for (let seed = 1; seed <= 12; seed++) {
    const random = randomNumbers(seed);
    const one = (values) => values[random(values.length)];
    const stamp = () =>
      new Date(Date.parse('2024-01-01T00:00:00Z') + random(1100) * 86_400_000 + random(86_400) * 1000).toISOString();
    const file = path.join(directory, `${seed}.json`);
    const zone = one([null, 'Europe/Berlin', 'America/New_York', 330]);
    const row = () => ({
      createdon: stamp().replace('.000', ''),
      ...(random(3) ? { modifiedon: stamp() } : {}),
      x_duedate: random(4) ? stamp().slice(0, 10) : null,
      ...(random(2) ? { x_visit: stamp().slice(0, 19) } : {}),
      ...(random(2) ? { scheduledstart: '2026-01-31T08:00:00Z', scheduledend: '2026-02-01T07:00:00Z' } : {}),
      statecode: random(2),
      versionnumber: random(1000),
    });
    let open = await openDates({
      file,
      zone,
      tables: {
        x_request: requests(20, row),
        x_error: Array.from({ length: 10 }, (_, index) => ({ x_errorid: guid(500 + index), ...row() })),
        annotation: Array.from({ length: 10 }, (_, index) => ({
          annotationid: guid(700 + index),
          objectid: { id: guid(1 + index), logical_name: 'x_request' },
          createdon: stamp(),
        })),
      },
    });
    const before = versionless(open.tables());
    const kinds = [
      () => ({ shift: one(['+1d', '-3d', '+1mo', '-1y', '+90m', '+1d12h', '+3bd']) }),
      () => ({ tables: ['x_request', 'x_error'], newest: { column: 'createdon', ago: '5m' } }),
      () => ({
        tables: ['x_request'],
        filter: 'statecode eq 1',
        spread: { last: '30d', seed: String(seed), mode: one(['even', 'scale']) },
      }),
      () => ({ tables: ['x_request'], ids: [guid(1 + random(20))], at: { column: 'x_duedate', at: '+1d' } }),
      () => ({ tables: ['x_error'], columns: ['x_duedate'], shift: '+2w' }),
      () => ({
        tables: ['x_request'],
        ids: [guid(1 + random(20))],
        at: { column: 'createdon', ago: '1y', keep: true },
      }),
    ];
    for (let step = 0; step < 14; step++) {
      const active = open.dates.list();
      if (active.length && !random(3)) {
        const free = active.filter(({ overlappedBy }) => !overlappedBy.length);
        await open.undo({ id: one(free).id });
      } else if (!random(5)) {
        await open.store.closeRecordStorage();
        open = await openDates({ file, zone });
      } else {
        try {
          await open.apply(one(kinds)());
        } catch (error) {
          // A random filter may choose nothing that has the column.
          if (error.code !== 'InvalidMove') throw error;
        }
      }
    }
    while (open.dates.list().length) {
      const free = open.dates.list().filter(({ overlappedBy }) => !overlappedBy.length);
      const undone = await open.undo({ id: one(free).id });
      assert.deepEqual([undone.kept, undone.gone], [0, 0], `seed ${seed}`);
    }
    assert.equal(JSON.stringify(versionless(open.tables())), JSON.stringify(before), `seed ${seed}`);
    assert.equal(open.store.state.recordDates, undefined);
    await open.store.closeRecordStorage();
  }
});
