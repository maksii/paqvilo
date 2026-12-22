// @test-kind contract: how often one Web API operation derives a table's column definitions, and how many stored rows a key upsert visits, does not grow with rows times targets
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000d8';
const SECRET = 'PAQVILO_DEFINITION_READS_TEST_SECRET';
const TYPE = 'Microsoft.Dynamics.CRM.x_item';
const ACTION = 'x_items/Microsoft.Dynamics.CRM.';
const id = (n) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PARENT = id(0);

// `rows` children of one parent row, each with a key, an amount and a date.
function fixtureState(rows) {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    userConfigured: true,
    alternateKeys: [{ name: 'x_item_code', attributes: ['x_code'] }],
    fields: {
      x_name: { dataverseType: 'nvarchar' },
      x_code: { dataverseType: 'nvarchar' },
      x_rank: { dataverseType: 'int' },
      x_price: { dataverseType: 'money' },
      x_due: { dataverseType: 'datetime' },
      x_parentid: { dataverseType: 'lookup' },
    },
    relationships: {
      x_parent: { entity: 'x_item', many: false, from: 'x_parentid', to: 'x_itemid' },
    },
  };
  state.tables.x_item = [
    { x_itemid: PARENT, x_name: 'parent', x_code: 'parent' },
    ...Array.from({ length: rows }, (_, i) => ({
      x_itemid: id(i + 1),
      x_name: `row ${i}`,
      x_code: `K${i}`,
      x_rank: i % 7,
      x_price: i,
      x_due: '2026-05-04T03:02:01Z',
      x_parentid: { id: PARENT, logical_name: 'x_item' },
    })),
  ];
  return state;
}

async function start(t, rows) {
  const { api, store, token } = await signedInDataverse(t, { app: APP, secret: SECRET, state: fixtureState(rows) });
  const send = jsonRequests({ api, token });
  await send('GET', 'x_items?$top=1');
  const { metadata } = api.organization;
  const recordFields = metadata.recordFields.bind(metadata);
  let reads = 0;
  metadata.recordFields = (...args) => {
    reads += 1;
    return recordFields(...args);
  };
  // The definition reads and visited rows of one successful request.
  const measured = async (...request) => {
    const from = [reads, store.work.rowsVisited];
    const answer = await send(...request);
    assert.ok(answer.status < 300, answer.text);
    return { answer, reads: reads - from[0], visited: store.work.rowsVisited - from[1] };
  };
  return { store, send, measured };
}
const targets = (count, body) => ({
  Targets: Array.from({ length: count }, (_, i) => ({ '@odata.type': TYPE, ...body(i) })),
});

const OPERATIONS = {
  'a delete that clears the lookup of every child': () => ['DELETE', `x_items(${PARENT})`],
  UpdateMultiple: (rows) => [
    'POST',
    `${ACTION}UpdateMultiple`,
    targets(rows, (i) => ({ x_itemid: id(i + 1), x_price: i + 1, x_due: '2027-05-04T03:02:01Z' })),
  ],
  CreateMultiple: (rows) => [
    'POST',
    `${ACTION}CreateMultiple`,
    targets(rows, (i) => ({ x_name: `new ${i}`, x_price: i, x_due: '2027-05-04T03:02:01Z' })),
  ],
  '$apply by a column': () => ['GET', 'x_items?$apply=groupby((x_rank),aggregate($count as n))'],
  '$apply with one group per row': () => ['GET', 'x_items?$apply=groupby((x_code),aggregate(x_price with max as top))'],
  '$apply through a lookup': () => ['GET', 'x_items?$apply=groupby((x_parent/x_name,x_code),aggregate($count as n))'],
};
// A bulk request still derives them to convert each record to and from its plug-in Target; its stamps add nothing to that.
const READS_PER_ROW = { UpdateMultiple: 4, CreateMultiple: 4 };
for (const [name, request] of Object.entries(OPERATIONS))
  test(`${name} derives the column definitions no more often per row for 80 rows than its conversions need`, async (t) => {
    const reads = [];
    for (const rows of [40, 80]) reads.push((await (await start(t, rows)).measured(...request(rows))).reads);
    const allowed = 40 * (READS_PER_ROW[name] ?? 0) + 5;
    assert.ok(reads[1] - reads[0] <= allowed, `${reads[0]} reads for 40 rows, ${reads[1]} for 80`);
  });

test('the rows a cascade and a bulk request write keep their currency and time zone stamps', async (t) => {
  const { send, store } = await start(t, 3);
  assert.ok((await send('DELETE', `x_items(${PARENT})`)).status < 300);
  const created = await send('POST', `${ACTION}CreateMultiple`, {
    Targets: [
      { '@odata.type': TYPE, x_name: 'both', x_price: 1, x_due: '2027-05-04T03:02:01Z' },
      { '@odata.type': TYPE, x_name: 'neither' },
    ],
  });
  assert.equal(created.status, 200, created.text);
  const stamps = Object.fromEntries(
    store.state.tables.x_item.map((row) => [
      row.x_name,
      [row.transactioncurrencyid != null, row.timezoneruleversionnumber ?? null],
    ]),
  );
  assert.deepEqual(stamps, {
    'row 0': [true, 4],
    'row 1': [true, 4],
    'row 2': [true, 4],
    both: [true, 4],
    neither: [false, null],
  });
});

test('a write after a column was added stamps by the new definitions', async (t) => {
  const { send, store } = await start(t, 1);
  const column = {
    '@odata.type': 'Microsoft.Dynamics.CRM.MoneyAttributeMetadata',
    SchemaName: 'new_Fee',
    DisplayName: { LocalizedLabels: [{ Label: 'Fee', LanguageCode: 1033 }] },
    RequiredLevel: { Value: 'None' },
  };
  assert.equal((await send('POST', 'x_items', { x_name: 'before' })).status, 204);
  const added = await send('POST', "EntityDefinitions(LogicalName='x_item')/Attributes", column);
  assert.equal(added.status, 204, added.text);
  assert.equal((await send('POST', 'x_items', { x_name: 'after', new_fee: 3 })).status, 204);
  const held = (name) => store.state.tables.x_item.find((row) => row.x_name === name).transactioncurrencyid != null;
  assert.deepEqual([held('before'), held('after')], [false, true]);
});

// What an organization usually holds beside the rows of the upsert: none of it makes the lookups scan.
const STORES = {
  'an organization': () => {},
  'an organization with site tables': (store) => {
    const site = { tables: {}, relationships: {} };
    store.setSiteTables(() => site);
  },
  'a table kept in record pages': (store) => {
    const { tables } = store.state;
    tables.x_item = store.ensureRecordSession().from(tables.x_item, { primaryKey: 'x_itemid' });
  },
  'a table with a row without a key': (store) => {
    store.state.tables.x_item[2].x_code = null;
    delete store.state.tables.x_item[3].x_code;
  },
};
for (const [name, prepare] of Object.entries(STORES))
  test(`UpsertMultiple by alternate key visits the rows of ${name} a fixed number of times`, async (t) => {
    const rows = 300;
    const sim = await start(t, rows);
    prepare(sim.store);
    const count = 64;
    // Even targets name a stored key, in another case, and odd ones a new one.
    const key = (i) => (i % 2 ? `N${i}` : `k${i + 10}`);
    const { visited } = await sim.measured(
      'POST',
      `${ACTION}UpsertMultiple`,
      targets(count, (i) => ({ '@odata.id': `x_items(x_code='${key(i)}')`, x_name: `upserted ${i}` })),
    );
    assert.ok(visited < 8 * (rows + count), `${visited} rows visited`);
    const stored = sim.store.state.tables.x_item;
    assert.equal(stored.length, rows + 1 + count / 2);
    for (let i = 0; i < count; i += 1) {
      const row = stored.find((item) => item.x_name === `upserted ${i}`);
      assert.equal(row.x_code, i % 2 ? `N${i}` : `K${i + 10}`);
    }
  });
