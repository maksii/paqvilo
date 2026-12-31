// @test-kind contract: Paqvilo's kept relationship tables (relationship-tables.mjs) answer what a fresh derivation over every mapping answers, in the same order, after each way a mapping or a relationship changes
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { EXTENSION as CASCADE } from '../lib/dataverse-cascade.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { relationshipTables } from '../lib/relationship-tables.mjs';
import { stateTrackingChecks, untrackedEntries } from '../lib/state-tracking.mjs';
import { contractModuleFixture } from './contract-module-fixture.mjs';
import { administrators, systemUserMapping } from './support/parent-child-tables.mjs';
import { label, startAdminApi, tableBody } from './support/web-api.mjs';

test.before(() => {
  stateTrackingChecks.verify = true;
});
test.after(() => {
  stateTrackingChecks.verify = false;
});

const text = { dataverseType: 'nvarchar' };
const KINDS = [
  { admin: true },
  { dataverse: true },
  { dataverse: true, dataverseWebApi: true },
  { dataverseWebApi: true },
];

// The derivation as it was before the tables were kept: one pass over every relationship of every table, per call.
function referenceEntry(tables, owner, rel, only) {
  if (!rel || rel.intersect || !rel.entity || !rel.from || !rel.to) return;
  const single = rel.many === false,
    logical = single ? rel.entity : owner;
  if (only !== undefined && logical !== only) return;
  const reference = single
    ? { entity: owner, column: rel.from, targetColumn: rel.to, cascade: rel.cascade, schemaName: rel.schemaName }
    : { entity: rel.entity, column: rel.to, targetColumn: rel.from, cascade: rel.cascade, schemaName: rel.schemaName };
  if (rel.polymorphic === true) reference.polymorphic = true;
  let found = tables.get(logical);
  if (!found) {
    found = new Map();
    tables.set(logical, found);
  }
  const key = `${reference.entity}\u0000${reference.column}`;
  const existing = found.get(key);
  if (!existing || (!existing.cascade && reference.cascade)) found.set(key, reference);
}
// relationshipsFor with nothing kept from an earlier read: the mappings as they are now, in an object made for the reads
// of one comparison, so neither the store nor its mappings object answers from what it kept (the standard navigations of
// a Dataverse caller are kept per mappings object, dataverse-standard.mjs).
function unkept(store) {
  const reader = { state: { mappings: Object.fromEntries(untrackedEntries(store.state.mappings ?? {})) } };
  return (mapping, identity) => DataStore.prototype.relationshipsFor.call(reader, mapping, identity);
}
function freshReferences(store, identity, only, relationshipsFor = unkept(store)) {
  const tables = new Map();
  for (const [owner, mapping] of untrackedEntries(store.state.mappings ?? {}))
    for (const rel of Object.values(relationshipsFor(mapping ?? {}, identity)))
      referenceEntry(tables, owner, rel, only);
  return [...tables].map(([logical, found]) => [logical, [...found.values()]]);
}
const freshIntersects = (store, identity, relationshipsFor = unkept(store)) =>
  untrackedEntries(store.state.mappings ?? {}).flatMap(([owner, mapping]) =>
    Object.values(relationshipsFor(mapping ?? {}, identity))
      .filter((rel) => rel?.intersect?.entity)
      .map((rel) => [owner, rel]),
  );

/** The kept tables answer what the fresh derivation answers, for every kind of caller: same entries, same order. */
function assertCurrent(store, message) {
  const read = unkept(store);
  for (const identity of KINDS) {
    const kind = `${message} (${JSON.stringify(identity)})`,
      fresh = freshReferences(store, identity, undefined, read);
    assert.deepEqual([...store.referencesByTable(identity)], fresh, `${kind}: every table`);
    for (const [logical] of [...fresh, ['x_absent']]) {
      assert.deepEqual(
        [...store.referencesByTable(identity, logical)],
        freshReferences(store, identity, logical, read),
        `${kind}: ${logical} alone`,
      );
      assert.deepEqual(
        store.referencesTo(logical, identity),
        freshReferences(store, identity, logical, read)[0]?.[1] ?? [],
        `${kind}: referencesTo ${logical}`,
      );
    }
    assert.deepEqual(
      relationshipTables(store, identity).intersects.map((pair) => [...pair]),
      freshIntersects(store, identity, read),
      `${kind}: many-to-many`,
    );
  }
}
function picture(store) {
  const read = unkept(store);
  return JSON.stringify(
    KINDS.map((identity) => [
      freshReferences(store, identity, undefined, read),
      freshIntersects(store, identity, read),
    ]),
    (key, value) => (value === undefined ? null : value),
  );
}

function inventedState() {
  const state = emptyState();
  const table = (logical, relationships = {}, fields = {}) => ({
    logicalName: logical,
    entitySet: `${logical}s`,
    idColumn: `${logical}id`,
    nameColumn: 'x_name',
    fields: { x_name: text, ...fields },
    relationships,
  });
  state.mappings.x_group = table('x_group', {
    x_group_items: {
      entity: 'x_item',
      from: 'x_groupid',
      to: 'x_groupid',
      many: true,
      schemaName: 'x_group_item',
      cascade: { Delete: 'Cascade', Reparent: 'Cascade' },
    },
  });
  state.mappings.x_item = table(
    'x_item',
    {
      x_groupid: { entity: 'x_group', from: 'x_groupid', to: 'x_groupid', many: false, schemaName: 'x_group_item' },
      x_regarding: { entity: 'x_group', from: 'x_regardingid', to: 'x_groupid', many: false, polymorphic: true },
      x_second: { entity: 'x_group', from: 'x_secondid', to: 'x_groupid', many: false, schemaName: 'x_group_second' },
      x_item_tags: {
        entity: 'x_tag',
        from: 'x_itemid',
        to: 'x_tagid',
        many: true,
        schemaName: 'x_item_tag',
        intersect: { entity: 'x_item_tag', from: 'x_itemid', to: 'x_tagid' },
      },
    },
    { x_groupid: { dataverseType: 'lookup', targets: ['x_group'] } },
  );
  state.mappings.x_tag = table('x_tag', {
    x_itemid: { entity: 'x_item', from: 'x_itemid', to: 'x_itemid', many: false, schemaName: 'x_item_tagged' },
  });
  // A many-to-many relationship of a table with itself: a Web API caller also reads its projected inverse navigation.
  state.mappings.x_node = table('x_node', {
    x_node_links_one: {
      entity: 'x_node',
      from: 'x_nodeid',
      to: 'x_nodeid',
      many: true,
      schemaName: 'x_node_links',
      intersect: { entity: 'x_node_link', from: 'x_nodeidone', to: 'x_nodeidtwo' },
    },
  });
  // Standard tables: a Dataverse caller also reads the standard navigations between the ones the state maps.
  state.mappings.account = { logicalName: 'account', entitySet: 'accounts', idColumn: 'accountid', fields: {} };
  for (const logical of Object.keys(state.mappings)) state.tables[logical] = [];
  return state;
}

const contact = () => ({ logicalName: 'contact', entitySet: 'contacts', idColumn: 'contactid', fields: {} });

// Each way to change what the tables are derived from, written against the state it is given.
const CHANGES = {
  'a relationship is added to the relationships object': (state) => {
    state.mappings.x_tag.relationships.x_groupid = {
      entity: 'x_group',
      from: 'x_groupid',
      to: 'x_groupid',
      many: false,
    };
  },
  'a relationship is deleted from the relationships object': (state) => {
    delete state.mappings.x_item.relationships.x_second;
  },
  'the relationships object is replaced': (state) => {
    state.mappings.x_item.relationships = { x_groupid: state.mappings.x_item.relationships.x_regarding };
  },
  'the relationships object is removed': (state) => {
    delete state.mappings.x_group.relationships;
  },
  'a relationship is replaced by another object': (state) => {
    const rel = state.mappings.x_group.relationships.x_group_items;
    state.mappings.x_group.relationships.x_group_items = { ...rel, cascade: { Delete: 'Restrict' } };
  },
  'a cascade configuration is replaced in place, as a relationship update does': (state) => {
    state.mappings.x_group.relationships.x_group_items.cascade = { Delete: 'RemoveLink' };
  },
  'a cascade configuration is added where there was none': (state) => {
    state.mappings.x_item.relationships.x_second.cascade = { Delete: 'Restrict' };
  },
  'the related table of a relationship changes in place': (state) => {
    state.mappings.x_item.relationships.x_groupid.entity = 'x_tag';
  },
  'the columns of a relationship change in place': (state) => {
    Object.assign(state.mappings.x_item.relationships.x_groupid, { from: 'x_othergroupid', to: 'x_code' });
  },
  'a lookup becomes a collection in place': (state) => {
    state.mappings.x_item.relationships.x_groupid.many = true;
  },
  'a schema name changes in place': (state) => {
    state.mappings.x_group.relationships.x_group_items.schemaName = 'x_renamed';
  },
  'a lookup stops being multi-table in place': (state) => {
    state.mappings.x_item.relationships.x_regarding.polymorphic = false;
  },
  'a relationship becomes many-to-many in place': (state) => {
    state.mappings.x_item.relationships.x_groupid.intersect = {
      entity: 'x_item_group',
      from: 'x_itemid',
      to: 'x_groupid',
    };
  },
  'a relationship stops being many-to-many in place': (state) => {
    delete state.mappings.x_item.relationships.x_item_tags.intersect;
  },
  'an intersect table is renamed in place': (state) => {
    state.mappings.x_item.relationships.x_item_tags.intersect.entity = 'x_item_label';
  },
  'an intersect table loses its name in place': (state) => {
    state.mappings.x_item.relationships.x_item_tags.intersect.entity = '';
  },
  'relationships change their order': (state) => {
    const { x_regarding, ...rest } = state.mappings.x_item.relationships;
    state.mappings.x_item.relationships = { ...rest, x_regarding };
  },
  'a table is added': (state) => {
    state.mappings.x_part = {
      logicalName: 'x_part',
      idColumn: 'x_partid',
      relationships: { x_itemid: { entity: 'x_item', from: 'x_itemid', to: 'x_itemid', many: false } },
    };
  },
  'a table is deleted': (state) => {
    delete state.mappings.x_item;
  },
  'a table is replaced by a copy with another relationship': (state) => {
    const copy = structuredClone(state.mappings.x_item);
    copy.relationships.x_second.schemaName = 'x_copied';
    state.mappings.x_item = copy;
  },
  'tables change their order': (state) => {
    const { x_tag, ...rest } = state.mappings;
    for (const name of Object.keys(state.mappings)) delete state.mappings[name];
    Object.assign(state.mappings, { x_tag, ...rest });
  },
  'a logical name changes in place': (state) => {
    state.mappings.x_node.logicalName = 'x_renamed';
  },
  'a standard table is added, with the standard navigations it shares with another': (state) => {
    state.mappings.contact = contact();
  },
  'a column takes the name of a projected inverse navigation': (state) => {
    state.mappings.x_node.fields.x_node_links = text;
  },
  // The intersect columns of the relationship of x_node with itself are compared for a Web API caller alone
  // (projectionStamp): its projected inverse is a copy that holds them the other way round.
  'the first intersect column of a projected relationship changes in place': (state) => {
    state.mappings.x_node.relationships.x_node_links_one.intersect.from = 'x_nodeidzero';
  },
  'the second intersect column of a projected relationship changes in place': (state) => {
    state.mappings.x_node.relationships.x_node_links_one.intersect.to = 'x_nodeidthree';
  },
  'the mappings are replaced by another object': (state) => {
    const { x_tag, ...rest } = state.mappings;
    state.mappings = { ...rest, x_tag: { ...x_tag, relationships: { ...state.mappings.x_item.relationships } } };
  },
};

test('the fixture reads standard and projected navigations, so the kinds of caller differ', async () => {
  const state = inventedState();
  state.mappings.contact = contact();
  const store = await new DataStore({ state }).init();
  const [portal, dataverse, webApi] = KINDS.map((identity) => [
    freshReferences(store, identity),
    freshIntersects(store, identity),
  ]);
  assert.notDeepEqual(
    portal[0],
    dataverse[0],
    'a Dataverse caller reads the standard references of account and contact',
  );
  assert.equal(webApi[1].length, dataverse[1].length + 1, 'a Web API caller reads the projected inverse of x_node');
  assertCurrent(store, 'at the start');
});

for (const [name, change] of Object.entries(CHANGES)) {
  test(`kept relationship tables follow a state changed outside a transaction: ${name}`, async () => {
    const store = await new DataStore({ state: inventedState() }).init();
    assertCurrent(store, 'before');
    const before = picture(store);
    change(store.state);
    assert.notEqual(picture(store), before, 'the change is one the derivation reads');
    assertCurrent(store, 'after');
  });

  for (const options of [{}, { tracked: true }, { incremental: true }, { isolated: true }]) {
    const how = JSON.stringify(options);
    test(`kept relationship tables follow a transaction ${how} and its rollback: ${name}`, async () => {
      const store = await new DataStore({ state: inventedState() }).init();
      assertCurrent(store, 'before');
      const before = picture(store);
      await assert.rejects(
        store.transact(() => {
          assertCurrent(store, 'inside, before the change');
          change(store.state);
          assertCurrent(store, 'inside, after the change');
          throw new Error('rolled back');
        }, options),
        /rolled back/,
      );
      assert.equal(picture(store), before, 'the rollback restored the relationships');
      assertCurrent(store, 'after the rollback');
      await store.transact(() => {
        assertCurrent(store, 'inside the committed one, before the change');
        change(store.state);
        assertCurrent(store, 'inside the committed one, after the change');
      }, options);
      assert.notEqual(picture(store), before);
      assertCurrent(store, 'after the commit');
    });
  }
}

test('role and roletemplate navigations of a Dataverse caller follow the id columns of both tables', async () => {
  const state = inventedState();
  state.mappings.role = { logicalName: 'role', entitySet: 'roles', idColumn: 'roleid', fields: {} };
  state.mappings.roletemplate = { logicalName: 'roletemplate', idColumn: 'roletemplateid', fields: {} };
  const store = await new DataStore({ state }).init();
  assertCurrent(store, 'with both id columns');
  const before = picture(store);
  store.state.mappings.roletemplate.idColumn = 'x_templateid';
  assert.notEqual(picture(store), before);
  assertCurrent(store, 'after the id column of roletemplate changed in place');
  store.state.mappings.roletemplate.idColumn = 'roletemplateid';
  assert.equal(picture(store), before);
  assertCurrent(store, 'after it changed back');
});

// The standard navigations a Dataverse caller reads lead only to mapped tables. When one table goes and another comes
// between two reads, as many tables are mapped as before.
const DATAVERSE = { dataverse: true };
const bare = (logical) => ({ logicalName: logical, entitySet: `${logical}s`, idColumn: `${logical}id`, fields: {} });
async function bareStore(...names) {
  const state = emptyState();
  for (const logical of names) {
    state.mappings[logical] = bare(logical);
    state.tables[logical] = [];
  }
  return new DataStore({ state }).init();
}
function swapTable(state, dropped, added) {
  delete state.mappings[dropped];
  delete state.tables[dropped];
  state.mappings[added] = bare(added);
  state.tables[added] = [];
}
const readEveryKind = (store) => KINDS.map((identity) => store.referencesByTable(identity));
const referencingTables = (store, logical) => [
  ...new Set(store.referencesTo(logical, DATAVERSE).map((reference) => reference.entity)),
];

test('kept relationship tables follow a table dropped and another added between two reads', async () => {
  const store = await bareStore('account', 'contact');
  assertCurrent(store, 'before');
  assert.deepEqual(referencingTables(store, 'account'), ['account', 'contact']);
  swapTable(store.state, 'contact', 'x_other');
  assert.deepEqual(referencingTables(store, 'account'), ['account'], 'no reference from a table that is gone');
  assertCurrent(store, 'after contact went and x_other came');
  // The other way: the standard table comes, and the references are in the order a fresh derivation gives them.
  swapTable(store.state, 'x_other', 'contact');
  assert.deepEqual(referencingTables(store, 'account').sort(), ['account', 'contact']);
  assertCurrent(store, 'after x_other went and contact came');
});

test('kept relationship tables follow several tables dropped and added between two reads', async () => {
  const store = await bareStore('account', 'contact', 'x_one', 'x_two');
  assertCurrent(store, 'before');
  swapTable(store.state, 'contact', 'systemuser');
  swapTable(store.state, 'x_one', 'team');
  swapTable(store.state, 'x_two', 'x_three');
  assert.ok(!referencingTables(store, 'account').includes('contact'));
  assert.ok(referencingTables(store, 'systemuser').includes('team'));
  assertCurrent(store, 'after three tables changed');
  swapTable(store.state, 'team', 'contact');
  swapTable(store.state, 'account', 'businessunit');
  swapTable(store.state, 'x_three', 'account');
  assert.ok(referencingTables(store, 'account').includes('contact'));
  assert.ok(!referencingTables(store, 'systemuser').includes('team'));
  assertCurrent(store, 'after three more changed');
});

test('kept relationship tables follow a mapping that is replaced by nothing', async () => {
  const store = await bareStore('account', 'x_one');
  // A mapping without a logical name still makes its table a mapped one; no mapping does not.
  store.state.mappings.contact = {};
  assert.ok(referencingTables(store, 'account').includes('contact'));
  assertCurrent(store, 'with a mapping');
  store.state.mappings.contact = null;
  assert.deepEqual(referencingTables(store, 'account'), ['account']);
  assertCurrent(store, 'with nothing in its place');
  store.state.mappings.contact = {};
  assert.ok(referencingTables(store, 'account').includes('contact'));
  assertCurrent(store, 'with a mapping again');
});

// Each way a store gets another mappings object that holds the mappings of the one before.
const rolledBack = (options) => (store) =>
  assert.rejects(
    store.transact(() => {
      throw new Error('rolled back');
    }, options),
    /rolled back/,
  );
const MAPPINGS_REPLACED = {
  'a transaction is rolled back': rolledBack(undefined),
  'a tracked transaction is rolled back': rolledBack({ tracked: true }),
  'an isolated transaction commits a row': (store, table) =>
    store.transact(
      () => {
        store.state.tables[table].push({ [`${table}id`]: '55555555-5555-4555-8555-555555555511' });
      },
      { isolated: true },
    ),
  'the mappings object is replaced by a copy': (store) => {
    store.state.mappings = { ...store.state.mappings };
  },
};
for (const [how, replace] of Object.entries(MAPPINGS_REPLACED))
  // Where the standard table comes, the references of systemuser change their order as well.
  for (const [kept, dropped, added] of [
    ['account', 'contact', 'x_other'],
    ['systemuser', 'x_other', 'contact'],
  ])
    test(`kept relationship tables do not outlive the mappings object: ${dropped} goes, ${added} comes, then ${how}`, async () => {
      const store = await bareStore(kept, dropped);
      readEveryKind(store);
      swapTable(store.state, dropped, added);
      // A read between the change and the new mappings object: what it kept is not what the later reads answer.
      readEveryKind(store);
      const mappings = store.state.mappings;
      await replace(store, kept);
      assert.notEqual(store.state.mappings, mappings, 'the store has another mappings object');
      assert.deepEqual(
        referencingTables(store, kept).sort(),
        added === 'contact' ? ['contact', 'systemuser'] : ['account'],
      );
      assertCurrent(store, `after ${how}`);
      assert.throws(() => store.resolveMapping(dropped), /No mapping or local table/);
    });

const ASSIGNED = '55555555-5555-4555-8555-555555555521';
const FIRST_OWNER = '66666666-6666-4666-8666-666666666621';
const SECOND_OWNER = '66666666-6666-4666-8666-666666666622';
for (const [how, replace] of [
  ['with the mappings object it had', () => {}],
  ['after a tracked transaction is rolled back', MAPPINGS_REPLACED['a tracked transaction is rolled back']],
])
  test(`an Assign cascade reaches no table that was dropped between two reads, ${how}`, async (t) => {
    const { request, json, store } = await contractModuleFixture(t, {
      mappings: {
        systemuser: systemUserMapping(),
        // No relationships of its own: a Dataverse caller reads the standard ones, contact_customer_accounts among them.
        account: {
          ...bare('account'),
          nameColumn: 'name',
          fields: { name: text, ownerid: { dataverseType: 'owner' } },
        },
      },
      tables: {
        systemuser: [
          { systemuserid: FIRST_OWNER, fullname: 'Invented one', statecode: 0 },
          { systemuserid: SECOND_OWNER, fullname: 'Invented two', statecode: 0 },
        ],
        account: [{ accountid: ASSIGNED, name: 'Invented', ownerid: { id: FIRST_OWNER, logical_name: 'systemuser' } }],
      },
      extension: CASCADE,
    });
    administrators(store, [FIRST_OWNER, SECOND_OWNER]);
    assert.ok(store.state.mappings.contact, 'the organization maps the standard contact table');
    assert.ok(referencingTables(store, 'account').includes('contact'));
    readEveryKind(store);
    swapTable(store.state, 'contact', 'x_other');
    readEveryKind(store);
    await replace(store);
    assert.ok(!referencingTables(store, 'account').includes('contact'));
    const assigned = await json(
      await request('PATCH', `/accounts(${ASSIGNED})`, { 'ownerid@odata.bind': `/systemusers(${SECOND_OWNER})` }),
      200,
    );
    assert.equal(assigned._ownerid_value, SECOND_OWNER);
  });

test('an unchanged state is answered without deriving the tables again, and its answers are read-only', async () => {
  const store = await new DataStore({ state: inventedState() }).init();
  let derived = 0;
  const relationshipsFor = store.relationshipsFor.bind(store);
  store.relationshipsFor = (...args) => (derived++, relationshipsFor(...args));
  const first = store.referencesByTable({ admin: true }),
    kept = relationshipTables(store, { admin: true });
  assert.ok(derived > 0);
  derived = 0;
  for (let n = 0; n < 5; n++) {
    assert.deepEqual([...store.referencesByTable({ admin: true })], [...first]);
    store.referencesTo('x_group', { admin: true });
  }
  assert.equal(derived, 0, 'reads derive nothing again');
  // Row writes, with the Reparent and Delete cascades that ask for the references, keep the derived tables too.
  const group = await store.create('x_group', { x_name: 'Group' }, { admin: true });
  const created = await store.create('x_item', { x_name: 'One', x_groupid: group.x_groupid }, { admin: true });
  await store.update('x_item', created.x_itemid, { x_name: 'Two' }, { admin: true });
  await store.remove('x_group', group.x_groupid, { admin: true });
  assert.deepEqual(store.tableRows('x_item'), [], 'the delete cascaded');
  assert.equal(relationshipTables(store, { admin: true }), kept, 'row writes derive nothing again');
  derived = 0;
  // The maps and the arrays a store hands out are the caller's own; the references in them are shared and frozen.
  const mine = store.referencesByTable({ admin: true });
  mine.delete('x_group');
  assert.ok(store.referencesByTable({ admin: true }).has('x_group'));
  const references = store.referencesTo('x_group', { admin: true });
  assert.throws(() => {
    references[0].column = 'x_other';
  }, TypeError);
  // The kept tables themselves stay read-only.
  assert.throws(() => kept.references.get('x_group').push({}), TypeError);
  assert.throws(() => kept.intersects.push([]), TypeError);
  // A cascade configuration stays the mapping's own object: a change inside it is read without deriving anything.
  store.state.mappings.x_group.relationships.x_group_items.cascade.Delete = 'Restrict';
  assert.equal(
    store.referencesTo('x_group', { admin: true }).find((reference) => reference.entity === 'x_item').cascade.Delete,
    'Restrict',
  );
  assert.equal(derived, 0);
});

test('a caller may sort and extend the references a store hands out: no later answer changes', async () => {
  const store = await new DataStore({ state: inventedState() }).init();
  for (const identity of KINDS) {
    const kind = JSON.stringify(identity),
      answer = [...relationshipTables(store, identity).references.get('x_group')];
    assert.ok(answer.length > 1, 'more than one reference to put in another order');
    // referencesTo, as an extension or a test of a project reads it from the store it was given.
    const direct = store.referencesTo('x_group', identity);
    assert.deepEqual(direct, answer);
    direct.sort((a, b) => b.column.localeCompare(a.column));
    direct.push({ entity: 'x_added', column: 'x_addedid' });
    direct.length = 1;
    assert.deepEqual(store.referencesTo('x_group', identity), answer, `${kind}: referencesTo`);
    // referencesByTable, of every table and of one.
    for (const only of [undefined, 'x_group']) {
      const listed = store.referencesByTable(identity, only).get('x_group');
      listed.reverse();
      listed.splice(0, 1);
      assert.deepEqual(store.referencesByTable(identity, only).get('x_group'), answer, `${kind}: ${only ?? 'every'}`);
    }
    assert.deepEqual(relationshipTables(store, identity).references.get('x_group'), answer, `${kind}: kept`);
    assertCurrent(store, `after a caller changed its own arrays (${kind})`);
  }
  // A delete walks the references of its own scope: the same array for the whole operation.
  const scope = new Set();
  assert.equal(store.referencesTo('x_group', { admin: true }, scope), store.referencesTo('x_group', {}, scope));
});

test('kept relationship tables follow a replaced state and an applied preset', async () => {
  const state = inventedState();
  state.presets = {
    'x-related': {
      label: 'Related',
      mappings: {
        x_part: {
          logicalName: 'x_part',
          idColumn: 'x_partid',
          relationships: { x_itemid: { entity: 'x_item', from: 'x_itemid', to: 'x_itemid', many: false } },
        },
      },
      tables: { x_part: [] },
    },
  };
  const store = await new DataStore({ state }).init();
  assertCurrent(store, 'before');
  await store.applyPreset('x-related');
  assert.ok(store.referencesTo('x_item', { admin: true }).some((reference) => reference.entity === 'x_part'));
  assertCurrent(store, 'after the preset');
  const next = store.snapshot();
  delete next.mappings.x_item.relationships.x_groupid;
  next.mappings.x_tag.relationships = {
    x_groupid: { entity: 'x_group', from: 'x_groupid', to: 'x_groupid', many: false },
  };
  await store.replaceState(next);
  assert.deepEqual(
    store.referencesTo('x_group', { admin: true }).map((reference) => `${reference.entity}.${reference.column}`),
    ['x_item.x_groupid', 'x_item.x_regardingid', 'x_item.x_secondid', 'x_tag.x_groupid'],
  );
  assertCurrent(store, 'after the state was replaced');
});

const SOLUTION = 'new_relatedsolution';
const SOLUTION_HEADER = { 'MSCRM.SolutionUniqueName': SOLUTION };
const cascade = (overrides = {}) => ({
  Assign: 'NoCascade',
  Delete: 'RemoveLink',
  Merge: 'NoCascade',
  Reparent: 'NoCascade',
  Share: 'NoCascade',
  Unshare: 'NoCascade',
  RollupView: 'NoCascade',
  Archive: 'NoCascade',
  ...overrides,
});
const oneToMany = () => ({
  '@odata.type': '#Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata',
  SchemaName: 'new_category_widget',
  ReferencedEntity: 'new_category',
  ReferencedAttribute: 'new_categoryid',
  ReferencingEntity: 'new_widget',
  ReferencedEntityNavigationPropertyName: 'new_category_widget_ref',
  ReferencingEntityNavigationPropertyName: 'new_category',
  CascadeConfiguration: cascade(),
  Lookup: {
    '@odata.type': '#Microsoft.Dynamics.CRM.LookupAttributeMetadata',
    SchemaName: 'new_CategoryId',
    DisplayName: label('Category'),
    Description: label(''),
  },
});
const newTable = (schema) => ({
  ...tableBody(schema),
  Attributes: [{ ...tableBody(schema).Attributes[0], SchemaName: 'new_Name' }],
});
const referencing = (store, logical) =>
  store.referencesTo(logical, { admin: true }).map((reference) => reference.entity);
const done = (answer, status = 204) => assert.equal(answer.status, status, JSON.stringify(answer.json));

test('kept relationship tables follow metadata writes of the Web API and a solution import', async (t) => {
  const source = await new DataStore({ state: emptyState() }).init(),
    { request } = await startAdminApi(t, source, { extensions: EXTENSIONS });
  const publisher = await request('POST', '/publishers', {
    uniquename: 'new_relatedpublisher',
    friendlyname: 'Related',
    customizationprefix: 'new',
    customizationoptionvalueprefix: 10000,
  });
  done(publisher);
  const publisherId = (
    await request('GET', "/publishers?$select=publisherid&$filter=uniquename eq 'new_relatedpublisher'")
  ).json.value[0].publisherid;
  done(
    await request('POST', '/solutions', {
      uniquename: SOLUTION,
      friendlyname: 'Related',
      version: '1.0.0.0',
      'publisherid@odata.bind': `/publishers(${publisherId})`,
    }),
  );
  assertCurrent(source, 'before any table');

  // Tables.
  done(await request('POST', '/EntityDefinitions', newTable('new_Category'), SOLUTION_HEADER));
  assertCurrent(source, 'after the first table');
  done(await request('POST', '/EntityDefinitions', newTable('new_Widget'), SOLUTION_HEADER));
  assertCurrent(source, 'after the second table');
  assert.deepEqual(referencing(source, 'new_category'), []);

  // A relationship, its cascade configuration and its removal.
  done(await request('POST', '/RelationshipDefinitions', oneToMany(), SOLUTION_HEADER));
  assert.deepEqual(referencing(source, 'new_category'), ['new_widget']);
  assertCurrent(source, 'after the relationship');
  const reparents = () =>
    source.referencesTo('new_category', { admin: true }).map((reference) => reference.cascade?.Reparent);
  assert.deepEqual(reparents(), ['NoCascade']);
  const { MetadataId } = (
    await request('GET', "/RelationshipDefinitions(SchemaName='new_category_widget')?$select=MetadataId")
  ).json;
  done(
    await request(
      'PUT',
      `/RelationshipDefinitions(${MetadataId})`,
      { CascadeConfiguration: cascade({ Reparent: 'Cascade' }) },
      { 'MSCRM.MergeLabels': 'true' },
    ),
  );
  assert.deepEqual(reparents(), ['Cascade']);
  assertCurrent(source, 'after the cascade configuration changed');

  // The same solution imported into another organization.
  const exported = await request('POST', '/ExportSolution', { SolutionName: SOLUTION, Managed: false });
  done(exported, 200);
  const target = await new DataStore({ state: emptyState() }).init(),
    other = await startAdminApi(t, target, { extensions: EXTENSIONS });
  assertCurrent(target, 'before the import');
  assert.deepEqual(referencing(target, 'new_category'), []);
  done(
    await other.request('POST', '/ImportSolution', {
      OverwriteUnmanagedCustomizations: false,
      PublishWorkflows: false,
      ImportJobId: '77777777-0000-4000-8000-000000000001',
      CustomizationFile: exported.json.ExportSolutionFile,
    }),
  );
  assert.deepEqual(referencing(target, 'new_category'), ['new_widget']);
  assertCurrent(target, 'after the import');

  done(await request('DELETE', `/RelationshipDefinitions(${MetadataId})`));
  assert.deepEqual(referencing(source, 'new_category'), []);
  assertCurrent(source, 'after the relationship was deleted');
  done(await request('DELETE', "/EntityDefinitions(LogicalName='new_widget')"));
  assertCurrent(source, 'after a table was deleted');
});
