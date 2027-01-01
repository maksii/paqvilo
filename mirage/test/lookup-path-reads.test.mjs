// @test-kind contract: a list read that follows a lookup row by row (a $filter, $orderby or $expand over a navigation) reads each row the lookups name once, answers as a read of every row does, and reports the permission filter of each table it follows as one event (docs/design/tracing.md, decision 8), never one for each row of the list.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { createTraceStore } from '../lib/trace-store.mjs';

const gid = (group, n) => `${String(group).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const text = { dataverseType: 'nvarchar' };
const GROUPS = 5;
// Item i names group i % 5, in one of the spellings a lookup value has; every seventh item names none, and item 3 names a
// group that is not stored. The visitor's contact holds groups 0 to 2.
const groupOf = (index) => (index % 7 === 6 ? null : index === 3 ? 9 : index % GROUPS);
function state(items) {
  const lookup = (index) => {
    const group = groupOf(index);
    if (group == null) return null;
    const id = gid(2, group);
    return [{ id, logical_name: 'fx_group' }, id.toUpperCase(), `{${id}}`, id][index % 4];
  };
  return {
    mappings: {
      fx_item: {
        entitySet: 'fx_items',
        idColumn: 'fx_itemid',
        nameColumn: 'fx_name',
        fields: { fx_name: text, fx_group: { dataverseType: 'lookup', targets: ['fx_group'] } },
        relationships: { fx_group: { entity: 'fx_group', from: 'fx_group', to: 'fx_groupid', many: false } },
      },
      fx_group: {
        entitySet: 'fx_groups',
        idColumn: 'fx_groupid',
        nameColumn: 'fx_name',
        fields: { fx_name: text, fx_contact: text, fx_org: { dataverseType: 'lookup', targets: ['fx_org'] } },
        relationships: { fx_org: { entity: 'fx_org', from: 'fx_org', to: 'fx_orgid', many: false } },
      },
      fx_org: { entitySet: 'fx_orgs', idColumn: 'fx_orgid', nameColumn: 'fx_name', fields: { fx_name: text } },
    },
    tables: {
      fx_item: Array.from({ length: items }, (_, index) => ({
        fx_itemid: gid(1, index),
        fx_name: `Item ${String(index).padStart(5, '0')}`,
        fx_group: lookup(index),
      })),
      fx_group: Array.from({ length: GROUPS }, (_, index) => ({
        fx_groupid: gid(2, index),
        fx_name: `Group ${index}`,
        fx_contact: index < 3 ? 'c1' : 'c2',
        fx_org: { id: gid(3, index % 2), logical_name: 'fx_org' },
      })),
      fx_org: [0, 1].map((index) => ({ fx_orgid: gid(3, index), fx_name: `Org ${index}` })),
    },
    permissions: [
      { id: 'items', name: 'All items', entity: 'fx_item', operations: ['read'], scope: 'global' },
      {
        id: 'groups',
        name: 'Own groups',
        entity: 'fx_group',
        operations: ['read'],
        scope: 'contact',
        field: 'fx_contact',
      },
      { id: 'orgs', name: 'All organizations', entity: 'fx_org', operations: ['read'], scope: 'global' },
    ],
    settings: { permissionMode: 'enforce' },
  };
}
const visitor = { id: 'c1', contactId: 'c1' };
async function traced(items, Store = DataStore) {
  const store = await new Store({ state: state(items) }).init();
  store.traces = createTraceStore({ settings: { level: 'summary' } });
  return store;
}
/** The rows of a read and the permission events of its store span, as [table, result, rows, allowed]. */
async function readOf(store, params, identity = visitor) {
  const { traces } = store;
  traces.clear();
  const root = traces.start({ kind: 'http', name: 'GET /invented' });
  const answer = await traces.run(root, () => store.query('fx_item', params, identity));
  root.end();
  const [span] = traces.spans({ kind: 'store', traceId: root.traceId }).items;
  return {
    rows: answer.value,
    dropped: span.attributes.droppedEvents ?? 0,
    events: span.events
      .filter((event) => event.type === 'permission')
      .map(({ attributes }) => [attributes.table, attributes.result, attributes.rows, attributes.allowed]),
    permissions: span.events.filter((event) => event.type === 'permission').map(({ attributes }) => attributes),
  };
}
const itemsOf = (count, keeps) =>
  Array.from({ length: count }, (_, index) => index)
    .filter((index) => keeps(groupOf(index)))
    .map((index) => gid(1, index));
const ids = (rows) => rows.map((row) => row.fx_itemid);

test('a $filter over a lookup is one permission event for the table it follows, with the rows it read', async () => {
  const store = await traced(50);
  // Groups 0 to 4 are named and stored, group 9 is named and not stored: five rows read, three allowed.
  const expected = [
    ['fx_item', 'filtered', 50, 50],
    ['fx_group', 'filtered', 5, 3],
  ];
  const named = await readOf(store, { $select: 'fx_itemid', $filter: "fx_group/fx_name eq 'Group 1'" });
  assert.deepEqual(named.events, expected);
  assert.deepEqual(
    ids(named.rows),
    itemsOf(50, (group) => group === 1),
  );
  const keyed = await readOf(store, { $select: 'fx_itemid', $filter: `fx_group/fx_groupid eq ${gid(2, 2)}` });
  assert.deepEqual(keyed.events, expected);
  assert.deepEqual(
    ids(keyed.rows),
    itemsOf(50, (group) => group === 2),
  );
  // The event names the table's permissions like every filtering read.
  assert.deepEqual(
    named.permissions.map(({ table, operation, model, permissions }) => ({ table, operation, model, permissions })),
    [
      { table: 'fx_item', operation: 'read', model: 'standard', permissions: ['All items'] },
      { table: 'fx_group', operation: 'read', model: 'standard', permissions: ['Own groups'] },
    ],
  );
  // A group of another contact is not read through the lookup: its items do not match, whatever the filter names.
  const hidden = await readOf(store, { $select: 'fx_itemid', $filter: "fx_group/fx_name eq 'Group 4'" });
  assert.deepEqual([hidden.rows, hidden.events], [[], expected]);
  // A second lookup behind the first is a table of its own: the organizations of the groups the visitor reads.
  const deep = await readOf(store, { $select: 'fx_itemid', $filter: "fx_group/fx_org/fx_name eq 'Org 0'" });
  assert.deepEqual(deep.events, [...expected, ['fx_org', 'filtered', 2, 2]]);
  assert.deepEqual(
    ids(deep.rows),
    itemsOf(50, (group) => group === 0 || group === 2),
  );
});

test('the events do not grow with the list: 3,000 rows give the same two, and none is dropped', async () => {
  const store = await traced(3000);
  const read = await readOf(store, { $select: 'fx_itemid', $filter: "fx_group/fx_name eq 'Group 1'" });
  assert.deepEqual(read.events, [
    ['fx_item', 'filtered', 3000, 3000],
    ['fx_group', 'filtered', 5, 3],
  ]);
  assert.equal(read.dropped, 0);
  assert.deepEqual(
    ids(read.rows),
    itemsOf(3000, (group) => group === 1),
  );
});

test('an $expand and an $orderby over a lookup report the rows they read, each once', async () => {
  const store = await traced(50);
  // Items 0, 1 and 2 name groups 0, 1 and 2.
  const expanded = await readOf(store, { $select: 'fx_name', $expand: 'fx_group($select=fx_name)', $top: '3' });
  assert.deepEqual(
    expanded.rows.map((row) => row.fx_group?.fx_name),
    ['Group 0', 'Group 1', 'Group 2'],
  );
  assert.deepEqual(expanded.events, [
    ['fx_item', 'filtered', 50, 50],
    ['fx_group', 'filtered', 3, 3],
  ]);
  const both = await readOf(store, {
    $select: 'fx_itemid,fx_name',
    $filter: "fx_group/fx_name ne 'Group 0'",
    $expand: 'fx_group($select=fx_name)',
  });
  assert.deepEqual(both.events, [
    ['fx_item', 'filtered', 50, 50],
    ['fx_group', 'filtered', 5, 3],
  ]);
  assert.deepEqual(
    ids(both.rows),
    itemsOf(50, (group) => group === 1 || group === 2),
  );
  // An administrator's read is not filtered: no event, the same rows through the lookup.
  const admin = await readOf(
    store,
    { $select: 'fx_itemid', $filter: "fx_group/fx_name eq 'Group 4'" },
    { admin: true },
  );
  assert.deepEqual(admin.events, []);
  assert.deepEqual(
    ids(admin.rows),
    itemsOf(50, (group) => group === 4),
  );
});

test('a read outside a list read stays one event for each call', async () => {
  const store = await traced(20);
  const { traces } = store;
  const root = traces.start({ kind: 'http', name: 'GET /invented' });
  const groups = store.tableRows('fx_group');
  traces.run(root, () => {
    for (const index of [0, 0, 4]) store.rows('fx_group', visitor, [groups[index]]);
  });
  root.end();
  assert.deepEqual(
    traces
      .span(root.spanId)
      .events.filter((event) => event.type === 'permission')
      .map(({ attributes }) => [attributes.table, attributes.rows, attributes.allowed]),
    [
      ['fx_group', 1, 1],
      ['fx_group', 1, 1],
      ['fx_group', 1, 0],
    ],
  );
});

test('each row a lookup names is looked up once for the read, and the answer is that of reading it for every row', async () => {
  const filter = { $select: 'fx_itemid', $filter: "fx_group/fx_name eq 'Group 1' or fx_group/fx_name eq 'Group 2'" };
  const lookups = async (items) => {
    const store = await new DataStore({ state: state(items) }).init();
    // The first read builds the key indexes; the second one is counted.
    await store.query('fx_item', filter, visitor);
    const before = store.work;
    const answer = await store.query('fx_item', filter, visitor);
    assert.deepEqual(
      ids(answer.value),
      itemsOf(items, (group) => group === 1 || group === 2),
    );
    return store.work.indexLookups - before.indexLookups;
  };
  // Six keys are named (five groups and one that is not stored), by 40 rows as by 4,000.
  const [few, many] = [await lookups(40), await lookups(4000)];
  assert.equal(many, few, `${few} key lookups for 40 rows, ${many} for 4,000`);
  assert.ok(few <= 12, `${few} key lookups`);
});

test('a store that decides the permission itself is asked for every row, as before', async () => {
  const asked = [];
  class Deciding extends DataStore {
    allowed(entity, operation, row, ...rest) {
      if (entity === 'fx_group') asked.push(row.fx_name);
      // Its answer changes with the times it is asked: every second time a group is refused.
      return entity === 'fx_group' ? asked.length % 2 === 1 : super.allowed(entity, operation, row, ...rest);
    }
  }
  const store = await new Deciding({ state: state(30) }).init();
  const answer = await store.query('fx_item', { $select: 'fx_itemid', $filter: "fx_group/fx_name ne 'none'" }, visitor);
  // Every item that names a stored group asks once, in the order of the items.
  const naming = Array.from({ length: 30 }, (_, index) => index).filter((index) => ![null, 9].includes(groupOf(index)));
  assert.deepEqual(
    asked,
    naming.map((index) => `Group ${groupOf(index)}`),
  );
  assert.deepEqual(
    ids(answer.value),
    naming.filter((_, position) => position % 2 === 0).map((index) => gid(1, index)),
  );
});
