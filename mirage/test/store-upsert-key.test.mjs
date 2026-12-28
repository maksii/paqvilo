// @test-kind contract: store.upsert takes the key text of the Web API and a new row's uniqueidentifier primary key is a GUID
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';

const ADMIN = { admin: true };
const KEPT = '00000000-0000-4000-8000-000000000001';
const NAMED = '00000000-0000-4000-8000-0000000000aa';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function items(options = {}) {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    fields: {
      x_itemid: { dataverseType: 'uniqueidentifier' },
      x_name: { dataverseType: 'nvarchar' },
      x_code: { dataverseType: 'nvarchar' },
    },
    alternateKeys: [{ name: 'x_item_code', attributes: ['x_code'] }],
    ...options,
  };
  state.tables.x_item = [{ x_itemid: KEPT, x_name: 'Old', x_code: 'K1' }];
  return new DataStore({ state }).init();
}
const rows = (store) => store.tableRows('x_item').map((row) => [row.x_itemid, row.x_code, row.x_name]);

test('an upsert by an alternate key updates the row that holds it', async () => {
  const store = await items();
  const result = await store.upsert('x_item', "x_code='K1'", { x_name: 'New' }, ADMIN);
  assert.equal(result.created, false);
  assert.deepEqual(rows(store), [[KEPT, 'K1', 'New']]);
});

test('an upsert by an alternate key creates a row with the key columns and a new primary key', async () => {
  const store = await items();
  const result = await store.upsert('x_item', "x_code='K2'", { x_name: 'New' }, ADMIN);
  assert.equal(result.created, true);
  assert.match(result.row.x_itemid, GUID);
  assert.deepEqual(rows(store)[1], [result.row.x_itemid, 'K2', 'New']);
  // A value of the key in the data is kept, as the Web API keeps it in a row that it creates.
  const own = await store.upsert('x_item', "x_code='K3'", { x_code: 'K4' }, ADMIN);
  assert.equal(own.row.x_code, 'K4');
});

test('an upsert by the text of the primary key addresses that row', async () => {
  const store = await items();
  assert.equal((await store.upsert('x_item', `x_itemid=${KEPT}`, { x_name: 'New' }, ADMIN)).created, false);
  const made = await store.upsert('x_item', `x_itemid=${NAMED}`, { x_name: 'Named' }, ADMIN);
  assert.equal(made.row.x_itemid, NAMED);
  const braced = await store.upsert('x_item', `{${KEPT.replace(/1$/, '2')}}`, { x_name: 'Braced' }, ADMIN);
  assert.equal(braced.row.x_itemid, KEPT.replace(/1$/, '2'));
});

test('an upsert whose key names no new row is refused and writes nothing', async () => {
  const store = await items();
  for (const [key, data, expected, options] of [
    ["x_nope='1'", {}, { status: 400, code: 'InvalidKey' }],
    ["x_code='K1", {}, { status: 400, code: 'InvalidKey' }],
    ['not-a-guid', {}, { status: 400, code: 'InvalidQuery', message: 'The key not-a-guid is not a valid GUID.' }],
    ['x_itemid=not-a-guid', {}, { status: 400, code: 'InvalidQuery' }],
    ['', {}, { status: 400, code: 'InvalidQuery' }],
    ["x_code='K9'", { x_itemid: 'not-a-guid' }, { status: 400, code: 'InvalidValue' }],
    ["x_code='K9'", {}, { status: 404, code: 'NotFound' }, { ifMatch: '*' }],
  ])
    await assert.rejects(store.upsert('x_item', key, { x_name: 'Refused', ...data }, ADMIN, options), expected, key);
  assert.deepEqual(rows(store), [[KEPT, 'K1', 'Old']]);
});

test('a create refuses a primary key that is not a GUID where the column is a uniqueidentifier', async () => {
  const store = await items();
  for (const value of ['not-a-guid', "x_code='K1'", '', 5])
    await assert.rejects(store.create('x_item', { x_itemid: value }, ADMIN), {
      status: 400,
      code: 'InvalidValue',
      message: `Cannot convert the literal '${value}' to the expected type 'Edm.Guid'.`,
    });
  assert.deepEqual(rows(store), [[KEPT, 'K1', 'Old']]);
  assert.equal((await store.create('x_item', { x_itemid: `{${NAMED}}` }, ADMIN)).x_itemid, NAMED);
});

test('a primary key of another type, or of no declared type, is kept', async () => {
  for (const fields of [{ x_itemid: { dataverseType: 'nvarchar' } }, {}]) {
    const store = await items({ fields });
    await store.create('x_item', { x_itemid: 'one' }, ADMIN);
    await store.upsert('x_item', 'two', { x_name: 'Two' }, ADMIN);
    assert.deepEqual(
      rows(store).map(([id]) => id),
      [KEPT, 'one', 'two'],
    );
  }
});

test('an elastic upsert takes the partition and the alternate key from the key text', async () => {
  const store = await items({ tableType: 'Elastic' });
  store.state.tables.x_item = [];
  const placed = await store.upsert('x_item', `x_itemid=${NAMED},partitionid='p'`, { x_name: 'Placed' }, ADMIN);
  assert.deepEqual([placed.created, placed.row.x_itemid, placed.row.partitionid], [true, NAMED, 'p']);
  const made = await store.upsert('x_item', "x_code='E1'", { x_name: 'One' }, ADMIN);
  // An elastic upsert replaces the row: the value of the key that names it stays.
  const replaced = await store.upsert('x_item', "x_code='E1'", { x_name: 'Two' }, ADMIN);
  assert.deepEqual([made.created, replaced.created], [true, false]);
  assert.match(made.row.x_itemid, GUID);
  assert.deepEqual(rows(store), [
    [NAMED, undefined, 'Placed'],
    [made.row.x_itemid, 'E1', 'Two'],
  ]);
  for (const [key, data, options] of [
    [`x_itemid=${KEPT},partitionid='p'`, { partitionid: 'q' }],
    ['not-a-guid', {}],
    [KEPT, {}, { ifMatch: '*' }],
  ])
    await assert.rejects(store.upsert('x_item', key, data, ADMIN, options), (error) => error.status < 500, key);
  assert.equal(rows(store).length, 2);
});
