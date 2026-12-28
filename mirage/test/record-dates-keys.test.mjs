// @test-kind contract: moves of record dates keep alternate keys unique (mirage/docs/time.md); a local feature without a hosted counterpart
import test from 'node:test';
import assert from 'node:assert/strict';
import { contactId, contoso, mappings, packStateFixture } from './fixtures/pack-state.mjs';
import { date, guid, MAPPINGS, openDates, requests, table } from './support/record-dates-store.mjs';

const keyed = (keys) => ({ ...MAPPINGS, x_request: { ...MAPPINGS.x_request, alternateKeys: keys } });
const DAY_KEY = [{ name: 'x_request_day', attributes: ['x_duedate'] }];
const monthEnd = () => ({ x_request: requests(3, (index) => ({ x_duedate: `2026-01-${29 + index}` })) });
const days = (rows) => rows('x_request').map((row) => row.x_duedate);
const refused = (ids) => (error) => {
  assert.deepEqual([error.status, error.code], [409, 'DuplicateKey']);
  assert.deepEqual(error.details, { table: 'x_request', key: 'x_request_day', ids });
  for (const part of ['x_request', 'x_request_day', 'x_duedate', ...ids]) assert.ok(error.message.includes(part), part);
  return true;
};

test('a move that puts records on one alternate key is refused as a whole, and a dry run says so', async () => {
  const { store, apply, plan, rows, tables, dates } = await openDates({ mappings: keyed(DAY_KEY), tables: monthEnd() });
  const before = tables();
  await assert.rejects(plan({ shift: '+1mo' }), refused([guid(1), guid(2)]));
  await assert.rejects(apply({ shift: '+1mo' }), refused([guid(1), guid(2)]));
  assert.deepEqual(tables(), before);
  assert.equal(dates.list().length, 0);
  // Onto a record that does not move itself.
  await assert.rejects(apply({ tables: ['x_request'], ids: [guid(1)], shift: '+1d' }), refused([guid(1), guid(2)]));

  // All of them by a day: each lands where another one was, and none is there any more.
  await apply({ shift: '+1d' });
  assert.deepEqual(days(rows), ['2026-01-30', '2026-01-31', '2026-02-01']);
  await store.update('x_request', guid(1), { x_name: 'Changed' }, { admin: true });
});

test('an undo onto the date of a record that somebody made since is refused; without that record it works', async () => {
  const { store, apply, undo, rows } = await openDates({ mappings: keyed(DAY_KEY), tables: monthEnd() });
  await apply({ shift: '+10d' });
  const mine = guid(9);
  await store.create('x_request', { x_requestid: mine, x_name: 'New', x_duedate: '2026-01-29' }, { admin: true });
  for (const options of [{ dryRun: true }, {}, { all: true }])
    await assert.rejects(undo(options), refused([guid(1), mine]));
  assert.deepEqual(days(rows), ['2026-02-08', '2026-02-09', '2026-02-10', '2026-01-29']);
  await store.remove('x_request', mine, { admin: true });
  await undo();
  assert.deepEqual(days(rows), ['2026-01-29', '2026-01-30', '2026-01-31']);
});

test('only what the step itself makes equal counts: other columns, empty values and older pairs do not', async () => {
  const both = [{ name: 'x_request_day_name', attributes: ['x_duedate', 'x_name'] }];
  const named = await openDates({ mappings: keyed(both), tables: monthEnd() });
  await named.apply({ shift: '+1mo' });
  assert.deepEqual(days(named.rows), ['2026-02-28', '2026-02-28', '2026-02-28'], 'the names differ');

  const older = await openDates({
    mappings: keyed(DAY_KEY),
    tables: { x_request: requests(4, (index) => ({ x_duedate: index < 2 ? '2026-01-05' : null })) },
  });
  await older.apply({ shift: '+1d' });
  assert.deepEqual(days(older.rows), ['2026-01-06', '2026-01-06', null, null]);

  const pending = await openDates({
    mappings: keyed([{ ...DAY_KEY[0], indexStatus: 'Failed' }]),
    tables: monthEnd(),
  });
  await pending.apply({ shift: '+1mo' });
  assert.equal(new Set(days(pending.rows)).size, 1, 'a key without an index is not enforced');
});

test('the history that moves with a record is checked too', async () => {
  const history = {
    ...MAPPINGS,
    annotation: {
      ...table('annotation', { createdon: date() }),
      idColumn: 'annotationid',
      alternateKeys: [{ name: 'x_note_time', attributes: ['createdon'] }],
    },
  };
  const { apply } = await openDates({
    mappings: history,
    tables: {
      x_request: requests(1, () => ({ createdon: '2026-01-29T08:00:00Z' })),
      annotation: [
        {
          annotationid: guid(21),
          objectid: { id: guid(1), logical_name: 'x_request' },
          createdon: '2026-01-29T09:00:00Z',
        },
        { annotationid: guid(22), createdon: '2026-01-30T09:00:00Z' },
      ],
    },
  });
  await assert.rejects(
    apply({ tables: ['x_request'], shift: '+1d' }),
    (error) => error.details?.table === 'annotation',
  );
});

test('a start that cannot take back the moves of an earlier situation goes on, and says why', async (t) => {
  const { start } = await packStateFixture(t);
  const written = contoso({
    presets: () => ({
      base: {
        name: 'Base',
        description: 'Rows',
        mappings: {
          ...mappings,
          contact: {
            ...mappings.contact,
            fields: { x_day: date('DateOnly') },
            alternateKeys: [{ name: 'x_contact_day', attributes: ['x_day'] }],
          },
        },
        tables: { contact: [{ contactid: contactId(1), fullname: 'Contact 1', x_day: '2026-11-28' }] },
      },
    }),
  });
  const situations = { near: { records: [{ tables: ['contact'], shift: '+5d' }] } };
  const first = await start(written, { time: { situations, situation: 'near' } });
  await first.store.create('contact', { contactid: contactId(9), x_day: '2026-11-28' }, { admin: true });
  await first.close();
  const second = await start(written, { time: { situations } });
  assert.deepEqual(
    second.store.tableRows('contact').map((row) => row.x_day),
    ['2026-12-03', '2026-11-28'],
  );
  assert.equal(second.time.status().records.active, 1);
  assert.ok(second.state().diagnostics.some(({ code }) => code === 'RECORD_DATES_NOT_MOVED'));
});

test('a start whose daily move would break a key goes on with the dates as they are, and says why', async (t) => {
  const { start } = await packStateFixture(t);
  const contact = (number, day) => ({ contactid: contactId(number), fullname: `Contact ${number}`, x_day: day });
  const keyedContacts = {
    ...mappings,
    contact: {
      ...mappings.contact,
      fields: { x_day: date('DateOnly') },
      alternateKeys: [{ name: 'x_contact_day', attributes: ['x_day'] }],
    },
  };
  const written = contoso({
    time: { asOf: '2026-11-30' },
    presets: () => ({
      base: {
        name: 'Base',
        description: 'Rows',
        mappings: keyedContacts,
        tables: { contact: [contact(1, '2026-11-28')] },
      },
    }),
  });
  const at = (day) => ({ server: { at: `${day}T12:00:00Z`, frozen: true } });
  const dayOf = (app) => app.store.tableRows('contact').map((row) => row.x_day);
  const findings = (app) => app.state().diagnostics.filter(({ code }) => code === 'RECORD_DATES_NOT_MOVED');

  const first = await start(written, { time: at('2026-12-10') });
  assert.deepEqual(dayOf(first), ['2026-12-08']);
  await first.store.create('contact', contact(9, '2026-12-09'), { admin: true });
  await first.close();
  const second = await start(written, { time: at('2026-12-11') });
  assert.deepEqual(dayOf(second), ['2026-12-08', '2026-12-09']);
  assert.match(findings(second)[0].message, /x_contact_day/);
  await second.close();
  // The next day there is room again, and the days that were left out are made up for.
  const third = await start(written, { time: at('2026-12-12') });
  assert.deepEqual(dayOf(third), ['2026-12-10', '2026-12-09']);
  assert.deepEqual(findings(third), []);
});
