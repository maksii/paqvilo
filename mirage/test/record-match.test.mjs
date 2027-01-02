// @test-kind contract: how a record step of an acceptance flow finds rows (docs/public-api.md, record steps), on invented rows
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { waitForRecords } from '../acceptance-api.mjs';
import { matchesRecord } from '../lib/record-match.mjs';
import { validateAcceptanceFlows } from '../lib/acceptance-flows.mjs';

const PARENT = 'A0000000-0000-4000-8000-00000000000A';
const row = {
  x_itemid: 'a0000000-0000-4000-8000-000000000001',
  x_name: 'First item',
  x_note: null,
  x_text: '',
  x_count: 0,
  x_parent: { name: 'Parent', logical_name: 'x_group', id: PARENT.toLowerCase(), 'x@y.z': 1 },
  x_plain: PARENT,
  x_none: null,
};

test('a project can wait for an exact match count with the record step filters, including deletion', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const query = {
    entity: 'x_item',
    fields: { x_count: 0 },
    lookups: { x_parent: PARENT },
    contains: { x_name: 'First' },
    empty: ['x_note'],
    pollMs: 200,
  };
  const snapshots = [[], [row, row], [row, { ...row, x_note: 'other' }]];
  const waiting = waitForRecords(async (entity) => {
    assert.equal(entity, query.entity);
    return snapshots.shift();
  }, query);
  for (const remaining of [2, 1]) {
    await setImmediate();
    t.mock.timers.tick(199);
    await setImmediate();
    assert.equal(snapshots.length, remaining);
    t.mock.timers.tick(1);
  }
  assert.deepEqual(await waiting, [row]);
  assert.deepEqual(await waitForRecords(() => [], { ...query, count: 0 }), []);
});

test('a record wait stops at its deadline even during a read or a longer polling interval', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const query = { entity: 'x_item', timeoutMs: 20 };
  let reads = 0;
  const mismatch = assert.rejects(
    waitForRecords(() => {
      reads++;
      return [];
    }, query),
    /Expected 1 matching x_item records, observed 0/,
  );
  await setImmediate();
  t.mock.timers.tick(20);
  await mismatch;
  assert.equal(reads, 1);
  let signal;
  const stalled = assert.rejects(
    waitForRecords((_, current) => {
      signal = current;
      return new Promise(() => {});
    }, query),
    /Timed out reading x_item records after 20 ms/,
  );
  t.mock.timers.tick(20);
  await stalled;
  assert.equal(signal.aborted, true);

  reads = 0;
  const secondRead = assert.rejects(
    waitForRecords(() => (++reads === 1 ? [] : new Promise(() => {})), { ...query, pollMs: 5 }),
    /Timed out reading x_item records/,
  );
  await setImmediate();
  t.mock.timers.tick(5);
  await setImmediate();
  t.mock.timers.tick(15);
  await secondRead;
  assert.equal(reads, 2);

  const slow = {
    get name() {
      t.mock.timers.tick(21);
      return 'item';
    },
  };
  await assert.rejects(
    waitForRecords(() => [slow], { ...query, fields: { name: 'item' } }),
    /Timed out/,
  );
});

test('a record wait validates its inputs before reading and propagates reader errors', async () => {
  for (const invalid of [
    { entity: '' },
    { fields: [] },
    { lookups: { x_parent: {} } },
    { empty: [] },
    { contains: { note: '' } },
    { timeoutMs: 0 },
    { timeoutMs: Infinity },
    { pollMs: 2 ** 31 },
    { pollMs: -1 },
    { count: -1 },
    { variable: 'v' },
  ]) {
    await assert.rejects(
      waitForRecords(() => assert.fail('read invalid query'), { entity: 'x_item', ...invalid }),
      TypeError,
    );
  }
  const failure = new Error('read failed');
  await assert.rejects(
    waitForRecords(
      async () => {
        throw failure;
      },
      { entity: 'x_item' },
    ),
    (error) => error === failure,
  );
  for (const invalid of [{}, [null], ['row'], [[]], Array(1)]) {
    await assert.rejects(
      waitForRecords(() => invalid, { entity: 'x_item', count: 0 }),
      /array of records/,
    );
  }
});

test('empty matches a column that is null or absent, and no other value', () => {
  assert.ok(matchesRecord(row, { empty: ['x_note', 'x_never_written', 'x_none'] }));
  for (const name of ['x_text', 'x_count', 'x_name']) assert.equal(matchesRecord(row, { empty: [name] }), false, name);
  assert.equal(matchesRecord(row, { empty: ['x_note', 'x_name'] }), false, 'every named column has to be empty');
});

test('a lookup is compared by its ID, and by its table when one is given', () => {
  const matches = (value, name = 'x_parent') => matchesRecord(row, { lookups: { [name]: value } });
  assert.ok(matches(PARENT));
  assert.ok(matches(`{${PARENT}}`));
  assert.ok(matches({ id: PARENT }));
  assert.ok(matches({ logical_name: 'X_Group', id: PARENT }));
  assert.ok(matches(PARENT, 'x_plain'), 'a lookup stored as an ID alone');
  assert.ok(matches(null, 'x_none'));
  assert.ok(matches(null, 'x_never_written'));
  assert.equal(matches({ id: PARENT, logical_name: 'x_other' }), false);
  assert.equal(matches({ id: PARENT, logical_name: 'x_group' }, 'x_plain'), false, 'the stored value names no table');
  assert.equal(matches(row.x_itemid), false);
  assert.equal(matches(null), false);
  assert.equal(matches(PARENT, 'x_none'), false);
});

test('fields still compares whole values as written', () => {
  assert.ok(matchesRecord(row, { fields: { x_note: null, x_count: 0 }, contains: { x_name: 'item' } }));
  assert.equal(matchesRecord(row, { fields: { x_never_written: null } }), false);
  assert.equal(matchesRecord(row, { fields: { x_parent: { id: row.x_parent.id, logical_name: 'x_group' } } }), false);
  assert.ok(matchesRecord(row, {}));
});

test('a record step takes the new keys and refuses values they cannot compare', () => {
  const check = (keys) => () =>
    validateAcceptanceFlows([{ name: 'Items', steps: [{ action: 'waitRecord', entity: 'x_item', ...keys }] }]);
  check({ empty: ['x_note'], lookups: { x_parent: '{{parent}}', x_other: { id: PARENT, logical_name: 'x_group' } } })();
  check({ lookups: { x_parent: null } })();
  for (const keys of [{ empty: [] }, { empty: 'x_note' }, { empty: [''] }])
    assert.throws(check(keys), { name: 'TypeError', message: /takes an array of column names as 'empty'/ });
  for (const value of ['', 5, {}, { id: PARENT, table: 'x_group' }, { id: PARENT, logical_name: '' }])
    assert.throws(check({ lookups: { x_parent: value } }), { name: 'TypeError', message: /as 'lookups'/ });
});
