// @test-kind contract: counting the children of every row in a page reads the hierarchy table once per query, not once per row
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseIdentity } from '../lib/dataverse-security.mjs';
import { APPS, startSecuredOrganization } from './support/secured-reads.mjs';

const id = (n) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const parentOf = (n) => ({ id: id(n), logical_name: 'x_node' });
const table = (name, relationships) => ({
  logicalName: name,
  entitySet: `${name}s`,
  idColumn: `${name}id`,
  nameColumn: 'x_name',
  relationships,
  fields: { x_name: { dataverseType: 'nvarchar' }, x_parentid: { dataverseType: 'lookup', targets: [name] } },
});
const FLAT = 40;

let harness;
before(async () => {
  harness = await startSecuredOrganization({
    envPrefix: 'PAQ_CHILD_COUNT',
    apps: { admin: APPS.admin },
    mappings: {
      x_node: table('x_node', {
        x_parentid: { entity: 'x_node', from: 'x_parentid', to: 'x_nodeid', many: false, hierarchical: true },
      }),
      x_plain: table('x_plain', {
        x_parentid: { entity: 'x_plain', from: 'x_parentid', to: 'x_plainid', many: false },
      }),
    },
  });
  await harness.store.transact(() => {
    harness.store.state.tables.x_node = [
      { x_nodeid: id(1), x_name: 'root' },
      { x_nodeid: id(2), x_name: 'branch', x_parentid: parentOf(1) },
      { x_nodeid: id(3), x_name: 'leaf', x_parentid: parentOf(2) },
      // Two rows that name each other as the parent.
      { x_nodeid: id(4), x_name: 'loop a', x_parentid: parentOf(5) },
      { x_nodeid: id(5), x_name: 'loop b', x_parentid: parentOf(4) },
      ...Array.from({ length: FLAT }, (_, n) => ({
        x_nodeid: id(100 + n),
        x_name: `flat ${n}`,
        x_parentid: parentOf(3),
      })),
    ];
    harness.store.state.tables.x_plain = [{ x_plainid: id(1), x_name: 'plain' }];
  });
});
after(() => harness?.close());

const query = async (name, extra = '', count = ' rowaggregate="CountChildren"') => {
  const xml = `<fetch><entity name="${name}"><attribute name="x_name"/><attribute name="${name}id" alias="k"${count}/>${extra}</entity></fetch>`;
  const answer = await harness.call('admin', 'GET', `${name}s?fetchXml=${encodeURIComponent(xml)}`);
  assert.equal(answer.status, 200, answer.text);
  return Object.fromEntries(answer.body.value.map((row) => [row.x_name, row.k ?? null]));
};

// The reads of one table while `run` answers.
async function reads(name, run) {
  const { store } = harness;
  const original = store.tableRows;
  let count = 0;
  store.tableRows = function tableRows(table, ...rest) {
    if (table === name) count += 1;
    return original.call(this, table, ...rest);
  };
  try {
    await run();
  } finally {
    delete store.tableRows;
    if (store.tableRows !== original) store.tableRows = original;
  }
  return count;
}

test('every row gets the number of rows below it, at any level and around a loop', async () => {
  const counts = await query('x_node');
  assert.deepEqual(
    ['root', 'branch', 'leaf', 'loop a', 'loop b', 'flat 0'].map((name) => counts[name]),
    [FLAT + 2, FLAT + 1, FLAT, 1, 1, 0],
  );
  assert.deepEqual(await query('x_plain'), { plain: null }, 'a table without a hierarchy has no count');
});

test('the reads that counting adds do not grow with the rows of the page', async () => {
  const added = async (filter) =>
    (await reads('x_node', () => query('x_node', filter))) - (await reads('x_node', () => query('x_node', filter, '')));
  const one = await added('<filter><condition attribute="x_name" operator="eq" value="root"/></filter>');
  assert.ok(one > 0);
  assert.equal(await added(''), one);
});

test('the walk of an organization without a hierarchy module reads the table once per query and stops at 100 levels', async () => {
  const state = emptyState();
  state.mappings.x_node = structuredClone(harness.store.state.mappings.x_node);
  state.tables.x_node = Array.from({ length: 150 }, (_, n) => ({
    x_nodeid: id(n),
    x_name: `level ${n}`,
    x_parentid: n ? parentOf(n - 1) : null,
  }));
  const store = await new DataStore({ state }).init();
  const { hierarchy } = dataverseIdentity(store, { systemuserid: id(999) });
  let count = 0;
  const { tableRows } = store;
  store.tableRows = function countedRows(...args) {
    count += 1;
    return tableRows.apply(this, args);
  };
  const trees = new Map();
  const walk = (row, mode, shared) => hierarchy('x_node', 'x_nodeid', id(row), mode, shared).size;
  assert.deepEqual(
    [walk(0, 'under', trees), walk(100, 'under', trees), walk(149, 'above', trees), walk(5, 'eq-or-above', trees)],
    [100, 49, 100, 6],
  );
  const shared = count;
  assert.deepEqual([walk(0, 'under'), walk(100, 'under')], [100, 49]);
  assert.ok(shared <= count - shared, 'four walks that share the tree read no more than two that do not');
});

test('a later query sees the rows changed in between', async () => {
  const before = (await query('x_node')).leaf;
  const added = await harness.call('admin', 'POST', 'x_nodes', {
    x_name: 'late',
    'x_parentid@odata.bind': `/x_nodes(${id(3)})`,
  });
  assert.ok(added.status < 300, added.text);
  assert.equal((await query('x_node')).leaf, before + 1);
});
