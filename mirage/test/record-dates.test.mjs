// @test-kind contract: moves of record dates (mirage/docs/time.md); a local feature without a hosted counterpart
import test from 'node:test';
import assert from 'node:assert/strict';
import { date, guid, MAPPINGS, openDates, requests, table } from './support/record-dates-store.mjs';

const pick = (rows, ...names) => rows.map((row) => names.map((name) => row[name]));
const refusal = (code, message) => (error) => {
  assert.equal(error.code, code);
  assert.match(error.message, message);
  return true;
};

test('newest puts the newest value at the age asked for and keeps every distance', async () => {
  const { apply, rows, undo, tables } = await openDates({
    tables: {
      x_request: requests(3, (index) => ({
        createdon: `2026-11-0${index + 1}T08:00:00Z`,
        modifiedon: `2026-11-0${index + 1}T09:30:00Z`,
        x_duedate: `2026-11-1${index}`,
        birthdate: '1980-05-01',
      })),
    },
  });
  const before = tables();
  const done = await apply({ tables: ['x_request'], newest: { column: 'modifiedon', ago: '5m' } });
  assert.deepEqual(pick(rows('x_request'), 'createdon', 'modifiedon', 'x_duedate', 'birthdate'), [
    ['2026-12-08T10:25:00Z', '2026-12-08T11:55:00Z', '2026-12-17', '1980-05-01'],
    ['2026-12-09T10:25:00Z', '2026-12-09T11:55:00Z', '2026-12-18', '1980-05-01'],
    ['2026-12-10T10:25:00Z', '2026-12-10T11:55:00Z', '2026-12-19', '1980-05-01'],
  ]);
  assert.equal(done.id, 'm1');
  const undone = await undo();
  assert.deepEqual([undone.ids, undone.kept, undone.gone, undone.rows, undone.values], [['m1'], 0, 0, 3, 9]);
  assert.deepEqual(tables(), before);
});

test('newest measures several tables together', async () => {
  const { apply, rows } = await openDates({
    tables: {
      x_request: requests(1, () => ({ createdon: '2026-11-01T00:00:00Z' })),
      x_error: [{ x_errorid: guid(9), createdon: '2026-11-03T00:00:00Z' }],
    },
  });
  await apply({ tables: ['x_request', 'x_error'], newest: { column: 'createdon', ago: '1h' } });
  assert.equal(rows('x_error')[0].createdon, '2026-12-10T11:00:00Z');
  assert.equal(rows('x_request')[0].createdon, '2026-12-08T11:00:00Z');
});

test('at gives the chosen records one time, and keep moves their other dates along', async () => {
  const values = () => ({ createdon: '2026-11-01T08:00:00Z', x_duedate: '2026-11-10', x_seen: null });
  const { apply, rows, undo, tables } = await openDates({ tables: { x_request: requests(3, values) } });
  const before = tables();
  await apply({ tables: ['x_request'], ids: [guid(1)], at: { column: 'x_duedate', at: '-1d' } });
  await apply({ tables: ['x_request'], ids: [guid(2)], at: { column: 'createdon', ago: '1y', keep: true } });
  // A record without a value gets one.
  await apply({ tables: ['x_request'], ids: [guid(3)], at: { column: 'x_seen', ago: '10m' } });
  assert.deepEqual(pick(rows('x_request'), 'createdon', 'x_duedate', 'x_seen'), [
    ['2026-11-01T08:00:00Z', '2026-12-09', null],
    ['2025-12-10T12:00:00Z', '2025-12-19', null],
    ['2026-11-01T08:00:00Z', '2026-11-10', '2026-12-10T11:50:00Z'],
  ]);
  await undo({ all: true });
  assert.deepEqual(tables(), before);
});

test('spread fills a window evenly, to scale, or in an order that a seed repeats', async () => {
  const hours = [0, 1, 2, 10];
  const open = () =>
    openDates({
      tables: {
        x_request: requests(4, (index) => ({
          createdon: `2026-11-01T${String(hours[index]).padStart(2, '0')}:00:00Z`,
        })),
      },
    });
  const spread = async (settings) => {
    const { apply, rows } = await open();
    await apply({ tables: ['x_request'], spread: settings });
    return rows('x_request').map(({ createdon }) => createdon.slice(5, 16));
  };
  assert.deepEqual(await spread({ last: '3h' }), ['12-10T09:00', '12-10T10:00', '12-10T11:00', '12-10T12:00']);
  assert.deepEqual(await spread({ last: '10h', mode: 'scale' }), [
    '12-10T02:00',
    '12-10T03:00',
    '12-10T04:00',
    '12-10T12:00',
  ]);
  assert.deepEqual(await spread({ from: '2026-12-01T00:00:00Z', to: '2026-12-04T00:00:00Z' }), [
    '12-01T00:00',
    '12-02T00:00',
    '12-03T00:00',
    '12-04T00:00',
  ]);
  const seeded = await spread({ last: '3h', seed: 'week 1' });
  assert.deepEqual(await spread({ last: '3h', seed: 'week 1' }), seeded);
  assert.notDeepEqual(await spread({ last: '3h', seed: 'week 2' }), seeded);
  assert.deepEqual(seeded.toSorted(), await spread({ last: '3h' }));
});

test('a filter in OData or FetchXML chooses the records', async () => {
  const { apply, rows } = await openDates({
    tables: { x_request: requests(4, (index) => ({ statecode: index % 2, x_duedate: '2026-11-10' })) },
  });
  await apply({ tables: ['x_request'], filter: 'statecode eq 0', shift: '+1d' });
  await apply({
    tables: ['x_request'],
    filter: '<filter><condition attribute="statecode" operator="eq" value="1"/></filter>',
    shift: '-1d',
  });
  assert.deepEqual(
    rows('x_request').map((row) => row.x_duedate),
    ['2026-11-11', '2026-11-09', '2026-11-11', '2026-11-09'],
  );
  await assert.rejects(
    apply({ tables: ['x_request'], filter: 'nothing like it', shift: '+1d' }),
    refusal('InvalidMove', /filter "nothing like it" of x_request/),
  );
});

test('only named columns move, and life dates, excluded and calculated columns only when they are named', async () => {
  const mappings = {
    x_request: {
      ...MAPPINGS.x_request,
      fields: { ...MAPPINGS.x_request.fields, x_calculated: { ...date(), sourceType: 1, formulaDefinition: '' } },
    },
  };
  const values = () => ({
    createdon: '2026-11-01T08:00:00Z',
    x_duedate: '2026-11-10',
    birthdate: '1980-05-01',
    x_seen: '2026-11-02T00:00:00Z',
    x_calculated: '2026-11-02T00:00:00Z',
  });
  const { apply, rows } = await openDates({
    mappings,
    settings: { exclude: ['x_request.x_seen'] },
    tables: { x_request: requests(1, values) },
  });
  const now = () => pick(rows('x_request'), 'createdon', 'x_duedate', 'birthdate', 'x_seen', 'x_calculated')[0];
  await apply({ shift: '+1d' });
  assert.deepEqual(now(), [
    '2026-11-02T08:00:00Z',
    '2026-11-11',
    '1980-05-01',
    '2026-11-02T00:00:00Z',
    '2026-11-02T00:00:00Z',
  ]);
  await apply({ tables: ['x_request'], columns: ['x_duedate'], shift: '+1d' });
  assert.deepEqual(now().slice(0, 2), ['2026-11-02T08:00:00Z', '2026-11-12']);
  await apply({ tables: ['x_request'], columns: ['birthdate', 'x_request.x_seen'], shift: '+1d' });
  assert.deepEqual(now().slice(2, 4), ['1980-05-02', '2026-11-03T00:00:00Z']);
  const calculated = { tables: ['x_request'], columns: ['x_calculated'], shift: '+1d' };
  await assert.rejects(apply(calculated), refusal('InvalidMove', /calculated by the platform/));
});

test('platform tables stay unless they are named', async () => {
  const { apply, rows } = await openDates({
    mappings: { ...MAPPINGS, systemuser: { ...table('systemuser'), idColumn: 'systemuserid' } },
    tables: {
      systemuser: [{ systemuserid: guid(1), createdon: '2026-01-01T00:00:00Z' }],
      x_request: requests(1, () => ({ createdon: '2026-01-01T00:00:00Z' })),
    },
  });
  await apply({ shift: '+1d' });
  assert.equal(rows('systemuser')[0].createdon, '2026-01-01T00:00:00Z');
  assert.equal(rows('x_request')[0].createdon, '2026-01-02T00:00:00Z');
  await apply({ tables: ['systemuser'], shift: '+1d' });
  assert.equal(rows('systemuser')[0].createdon, '2026-01-02T00:00:00Z');
});

test('days keep the wall time over a clock change, hours are exact, and dates without a zone follow the wall', async () => {
  const { apply, rows, undo } = await openDates({
    zone: 'Europe/Berlin',
    tables: {
      x_request: requests(1, () => ({
        // 09:00 in Berlin, the day before the clock goes forward.
        x_seen: '2026-03-28T08:00:00Z',
        x_visit: '2026-03-28T09:00:00Z',
        x_duedate: '2026-03-28',
      })),
    },
  });
  const now = () => pick(rows('x_request'), 'x_seen', 'x_visit', 'x_duedate')[0];
  await apply({ shift: '+1d' });
  assert.deepEqual(now(), ['2026-03-29T07:00:00Z', '2026-03-29T09:00:00Z', '2026-03-29']);
  await undo();
  await apply({ shift: '+24h' });
  assert.deepEqual(now(), ['2026-03-29T08:00:00Z', '2026-03-29T09:00:00Z', '2026-03-29']);
  await undo();
  // A date takes the whole days of a duration.
  await apply({ shift: '+36h' });
  assert.deepEqual(now(), ['2026-03-29T20:00:00Z', '2026-03-29T21:00:00Z', '2026-03-29']);
  await undo();
  assert.deepEqual(now(), ['2026-03-28T08:00:00Z', '2026-03-28T09:00:00Z', '2026-03-28']);
});

test('a month end and a leap day become the last day of a shorter month, and undo gives the first date back', async () => {
  const { apply, rows, undo } = await openDates({
    tables: { x_request: requests(2, (index) => ({ x_duedate: ['2027-01-31', '2028-02-29'][index] })) },
  });
  const due = () => rows('x_request').map((row) => row.x_duedate);
  await apply({ shift: '+1mo' });
  assert.deepEqual(due(), ['2027-02-28', '2028-03-29']);
  await undo();
  await apply({ shift: '+1y' });
  assert.deepEqual(due(), ['2028-01-31', '2029-02-28']);
  await undo();
  assert.deepEqual(due(), ['2027-01-31', '2028-02-29']);
});

test('a start stays before its end', async () => {
  const { apply, rows, undo } = await openDates({
    tables: {
      x_request: requests(1, () => ({ scheduledstart: '2027-01-30T10:00:00Z', scheduledend: '2027-01-31T09:00:00Z' })),
    },
  });
  const both = () => pick(rows('x_request'), 'scheduledstart', 'scheduledend')[0];
  // Both days become 28 February: the end keeps its 23 hours.
  await apply({ shift: '+1mo' });
  assert.deepEqual(both(), ['2027-02-28T10:00:00Z', '2027-03-01T09:00:00Z']);
  await undo();
  // Only the end is asked for, and it would fall before the start.
  const overdue = { tables: ['x_request'], at: { column: 'scheduledend', at: '-1d' } };
  await apply(overdue);
  assert.deepEqual(both(), ['2026-12-08T13:00:00Z', '2026-12-09T12:00:00Z']);
  await undo();
  await assert.rejects(
    apply({ ...overdue, exclude: ['scheduledstart'] }),
    refusal('InvalidMove', /start after its end/),
  );
  assert.deepEqual(both(), ['2027-01-30T10:00:00Z', '2027-01-31T09:00:00Z']);
});

test('a date outside the platform range refuses the whole move and names the row', async () => {
  const { apply, tables } = await openDates({
    tables: { x_request: requests(2, (index) => ({ x_duedate: ['2026-01-01', '9999-12-30'][index] })) },
  });
  const before = tables();
  await assert.rejects(
    apply({ shift: '+2d' }),
    (error) =>
      refusal('DateOutOfRange', /x_request\(00000000-0000-4000-8000-000000000002\)\.x_duedate is 9999-12-30/)(error) &&
      error.status === 422,
  );
  await assert.rejects(apply({ shift: '-300y' }), refusal('DateOutOfRange', /1753-01-01/));
  assert.deepEqual(tables(), before);
});

test('a 9999-12-31 stands for never: it stays in every move, the answer counts it, and undo gives back the rest', async () => {
  const never = '9999-12-31T23:59:59Z';
  const { apply, rows, undo, tables } = await openDates({
    tables: {
      x_request: requests(3, (index) => ({
        createdon: `2026-11-0${index + 1}T08:00:00Z`,
        x_duedate: ['2026-11-10', '9999-12-31', '2026-11-12'][index],
        x_seen: [null, '2026-11-02T10:00:00Z', never][index],
      })),
    },
  });
  const before = tables();
  const values = () => pick(rows('x_request'), 'createdon', 'x_duedate', 'x_seen');
  const forward = await apply({ shift: '+3d' });
  assert.deepEqual([forward.rows, forward.values, forward.never], [3, 6, 2]);
  assert.deepEqual(values(), [
    ['2026-11-04T08:00:00Z', '2026-11-13', null],
    ['2026-11-05T08:00:00Z', '9999-12-31', '2026-11-05T10:00:00Z'],
    ['2026-11-06T08:00:00Z', '2026-11-15', never],
  ]);
  await undo();
  assert.deepEqual(tables(), before);
  // Backwards too, where the result would be a date that the platform stores.
  assert.equal((await apply({ shift: '-1d' })).never, 2);
  assert.deepEqual([values()[1][1], values()[2][2]], ['9999-12-31', never]);
  await undo();
  // Nothing is counted from it.
  const newest = await apply({
    tables: ['x_request'],
    columns: ['x_duedate'],
    newest: { column: 'x_duedate', at: '2026-12-01' },
  });
  assert.equal(newest.never, 1);
  assert.deepEqual(
    values().map((row) => row[1]),
    ['2026-11-29', '9999-12-31', '2026-12-01'],
  );
  await undo();
  const spread = { column: 'x_seen', from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' };
  await apply({ tables: ['x_request'], spread });
  assert.deepEqual(
    values().map((row) => row[2]),
    [null, '2026-12-02T00:00:00Z', never],
  );
  await undo();
  // A date that is asked for replaces it, and the other dates of the record have nothing to follow.
  await apply({ tables: ['x_request'], ids: [guid(3)], at: { column: 'x_seen', ago: '10m', keep: true } });
  assert.deepEqual(values()[2], ['2026-11-03T08:00:00Z', '2026-11-12', '2026-12-10T11:50:00Z']);
  await undo();
  assert.deepEqual(tables(), before);
  // A move that finds nothing else changes nothing.
  const none = await apply({ tables: ['x_request'], ids: [guid(2)], columns: ['x_duedate'], shift: '+1d' });
  assert.deepEqual([none.id, none.rows, none.never], [null, 0, 1]);
});

test('the count of 9999-12-31 takes only dates that the move left', async () => {
  const { apply, rows, undo } = await openDates({
    tables: {
      x_request: requests(2, (index) => ({
        x_name: '9999-12-31 is the last day',
        createdon: ['2026-11-01T00:00:00Z', '9999-12-31T00:00:00Z'][index],
        x_duedate: ['9999-12-31', '2026-11-05'][index],
      })),
    },
  });
  const one = { tables: ['x_request'], ids: [guid(1)] };
  // A text is no date, and a date that a later step replaces was not left.
  const due = { ...one, at: { column: 'x_duedate', at: '2026-12-24' } };
  assert.equal((await apply([{ ...one, shift: '+1d' }, due])).never, undefined);
  assert.deepEqual(pick(rows('x_request'), 'createdon', 'x_duedate')[0], ['2026-11-02T00:00:00Z', '2026-12-24']);
  await undo();
  // The record that spread cannot place.
  const spread = { column: 'createdon', last: '24h' };
  assert.equal((await apply({ tables: ['x_request'], columns: ['createdon'], spread })).never, 1);
  await undo();
  // The same date again changes nothing.
  const same = await apply({ ...one, at: { column: 'x_duedate', at: '9999-12-31' } });
  assert.deepEqual([same.id, same.rows, same.never], [null, 0, 1]);
  await assert.rejects(
    apply({ tables: ['x_request'], ids: [guid(2)], newest: { column: 'createdon', ago: '1d' } }),
    refusal(
      'InvalidMove',
      /No chosen record has a date to move in createdon\. A 9999-12-31 stands for "never" and stays\./,
    ),
  );
});

test('a date set where none was does not put a start after its end', async () => {
  for (const scheduledend of ['9999-12-31T00:00:00Z', null]) {
    const { apply, rows } = await openDates({
      tables: { x_request: requests(1, () => ({ scheduledstart: '2026-12-01T00:00:00Z', scheduledend })) },
    });
    const end = (at) => apply({ tables: ['x_request'], at: { column: 'scheduledend', at } });
    await assert.rejects(
      end('2026-11-01T00:00:00Z'),
      refusal('InvalidMove', /scheduledstart of .* after its scheduledend/),
    );
    assert.equal(rows('x_request')[0].scheduledend, scheduledend);
    // What counts is the state after the last step.
    const step = (column, at) => ({ tables: ['x_request'], at: { column, at } });
    await apply([step('scheduledend', '2026-11-02T00:00:00Z'), step('scheduledstart', '2026-11-01T00:00:00Z')]);
    assert.deepEqual(pick(rows('x_request'), 'scheduledstart', 'scheduledend'), [
      ['2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z'],
    ]);
  }
});

test('9999-12-31 is the day in the zone too', async () => {
  const { apply, rows } = await openDates({
    zone: 'Europe/Berlin',
    tables: { x_request: requests(1, () => ({ x_seen: '2026-11-01T00:00:00Z', createdon: '2026-11-01T00:00:00Z' })) },
  });
  await apply({ tables: ['x_request'], at: { column: 'x_seen', at: '9999-12-31' } });
  assert.equal(rows('x_request')[0].x_seen, '9999-12-30T23:00:00Z');
  for (const shift of ['+3d', '-1d']) assert.equal((await apply({ shift })).never, 1, shift);
  assert.equal(rows('x_request')[0].x_seen, '9999-12-30T23:00:00Z');
});

test('a value keeps the form it was written in', async () => {
  const forms = [
    ['2026-11-01T08:00:00.123Z', '2026-11-02T08:00:00.123Z'],
    ['2026-11-01T08:00:00.1234567Z', '2026-11-02T08:00:00.1234567Z'],
    ['2026-11-01T08:00:00.5Z', '2026-11-02T08:00:00.5Z'],
    ['2026-11-01T08:00:00+02:00', '2026-11-02T08:00:00+02:00'],
    ['2026-11-01 08:00', '2026-11-02 08:00'],
    ['2026-11-01', '2026-11-02'],
  ];
  const { apply, rows, undo } = await openDates({
    tables: { x_request: requests(forms.length, (index) => ({ x_seen: forms[index][0] })) },
  });
  await apply({ shift: '+1d' });
  assert.deepEqual(
    rows('x_request').map((row) => row.x_seen),
    forms.map(([, after]) => after),
  );
  await undo();
  assert.deepEqual(
    rows('x_request').map((row) => row.x_seen),
    forms.map(([before]) => before),
  );
});

const history = () => ({
  x_request: requests(2, () => ({ createdon: '2026-11-01T08:00:00Z', x_duedate: '2026-11-10' })),
  task: [
    {
      activityid: guid(21),
      regardingobjectid: { id: guid(1), logical_name: 'x_request' },
      createdon: '2026-11-02T00:00:00Z',
    },
    {
      activityid: guid(22),
      regardingobjectid: { id: guid(2), logical_name: 'x_request' },
      createdon: '2026-11-02T00:00:00Z',
    },
  ],
  annotation: [
    // A note of the task about the first request.
    { annotationid: guid(31), objectid: { id: guid(21), logical_name: 'task' }, createdon: '2026-11-03T00:00:00Z' },
  ],
  audit: [
    {
      auditid: guid(41),
      objectid: { id: guid(1), logical_name: 'x_request' },
      objecttypecode: 'x_request',
      createdon: '2026-11-04T00:00:00Z',
    },
  ],
});
const HISTORY_MAPPINGS = { ...MAPPINGS, audit: { ...table('audit'), idColumn: 'auditid' } };

test('the history of a record moves with it: activities, their notes, audit rows and the dates they tell', async () => {
  const { store, apply, rows, undo, tables } = await openDates({ mappings: HISTORY_MAPPINGS, tables: history() });
  const details = {
    oldValue: { x_duedate: '2026-11-09', x_name: 'A' },
    newValue: { x_duedate: '2026-11-10', x_name: 'B' },
  };
  await store.transact(() => {
    store.state.dataverse = { auditDetails: { [guid(41)]: structuredClone(details) } };
  });
  const before = tables();
  const move = { tables: ['x_request'], ids: [guid(1)], shift: '+1d' };
  const done = await apply(move);
  const created = (name) => rows(name).map((row) => row.createdon.slice(0, 10));
  assert.deepEqual(['x_request', 'task', 'annotation', 'audit'].map(created), [
    ['2026-11-02', '2026-11-01'],
    ['2026-11-03', '2026-11-02'],
    ['2026-11-04'],
    ['2026-11-05'],
  ]);
  assert.deepEqual(store.state.dataverse.auditDetails[guid(41)], {
    oldValue: { x_duedate: '2026-11-10', x_name: 'A' },
    newValue: { x_duedate: '2026-11-11', x_name: 'B' },
  });
  assert.deepEqual(
    done.tables.map((entry) => [entry.table, entry.history ?? false]),
    [
      ['x_request', false],
      ['task', true],
      ['annotation', true],
      ['audit', true],
      ['audit details', true],
    ],
  );
  await undo();
  assert.deepEqual(tables(), before);
  assert.deepEqual(store.state.dataverse.auditDetails[guid(41)], details);

  await apply({ ...move, history: false });
  assert.deepEqual(created('task'), ['2026-11-02', '2026-11-02']);
  await undo();
  await apply({ ...move, history: ['task'] });
  assert.deepEqual([created('task'), created('audit')], [['2026-11-03', '2026-11-02'], ['2026-11-04']]);
  await undo();
  // A due date is no part of the life of the record.
  await apply({ ...move, columns: ['x_duedate'] });
  assert.deepEqual(created('task'), ['2026-11-02', '2026-11-02']);
});

test('a dry run tells what a move would change and changes nothing', async () => {
  const { store, plan, tables } = await openDates({
    tables: { x_request: requests(3, (index) => ({ x_duedate: `2026-11-1${index}` })) },
  });
  const before = tables();
  const revision = store.dataRevision();
  assert.deepEqual(await plan({ shift: '+1w' }), {
    tables: [
      {
        table: 'x_request',
        rows: 3,
        columns: [
          {
            name: 'x_duedate',
            values: 3,
            oldest: { before: '2026-11-10', after: '2026-11-17' },
            newest: { before: '2026-11-12', after: '2026-11-19' },
          },
        ],
      },
    ],
    rows: 3,
    values: 3,
  });
  assert.deepEqual(tables(), before);
  assert.equal(store.dataRevision(), revision);
  assert.equal(store.state.recordDates, undefined);
});

test('several moves of one step work on each other and undo as one', async () => {
  const { apply, rows, undo, dates, tables } = await openDates({
    tables: { x_request: requests(1, () => ({ x_duedate: '2026-11-10' })) },
  });
  const before = tables();
  await apply([{ shift: '+1d' }, { tables: ['x_request'], columns: ['x_duedate'], shift: '+1mo' }]);
  assert.equal(rows('x_request')[0].x_duedate, '2026-12-11');
  assert.deepEqual(
    dates.list().map(({ id, tables: names, rows: count, values }) => [id, names, count, values]),
    [['m1', ['x_request'], 1, 1]],
  );
  await undo();
  assert.deepEqual(tables(), before);
});

test('names that do not exist are refused', async () => {
  const { apply } = await openDates({ tables: { x_request: requests(1, () => ({ x_duedate: '2026-11-10' })) } });
  await assert.rejects(apply({ tables: ['x_nothing'], shift: '+1d' }), refusal('TableNotFound', /x_nothing/));
  await assert.rejects(
    apply({ tables: ['x_request'], columns: ['x_no'], shift: '+1d' }),
    refusal('ColumnNotFound', /x_no/),
  );
  await assert.rejects(
    apply({ tables: ['x_request'], columns: ['x_name'], shift: '+1d' }),
    refusal('InvalidMove', /holds no dates/),
  );
  await assert.rejects(
    apply({ tables: ['x_request'], ids: [guid(77)], shift: '+1d' }),
    refusal('RecordNotFound', /000000000077/),
  );
});

test('a move takes new row versions, no modifiedon and no plug-in or committed event', async () => {
  const { store, apply, rows } = await openDates({
    tables: {
      x_request: requests(2, (index) => ({
        x_duedate: '2026-11-10',
        modifiedon: '2026-11-01T00:00:00Z',
        versionnumber: 100 + index,
      })),
    },
  });
  const events = [];
  store.addCommittedEvents((entries) => events.push(...entries));
  const etag = store.etag(rows('x_request')[0]);
  await apply({ tables: ['x_request'], columns: ['x_duedate'], shift: '+1d' });
  const moved = rows('x_request');
  assert.deepEqual(
    moved.map((row) => row.modifiedon),
    ['2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z'],
  );
  assert.ok(
    moved.every((row, index) => row.versionnumber > 100 + index) && moved[0].versionnumber !== moved[1].versionnumber,
  );
  assert.notEqual(store.etag(moved[0]), etag);
  await store.flushCommittedEvents?.();
  assert.deepEqual(events, []);
});
