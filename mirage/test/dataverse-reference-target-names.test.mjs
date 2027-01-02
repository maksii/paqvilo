// The recorded answers themselves are replay cases (dataverse-soap/upstream-reference-names and
// upstream-reference-name-messages); these tests cover the shape of the export around them. Invented tables.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { writtenReferenceTable } from '../lib/reference-target.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';

const lookup = (from, entity) => ({ entity, from, to: `${entity}id`, many: false });
function openStore(t) {
  const table = (name, fields = {}, relationships = {}) => ({
    logicalName: name,
    entitySet: `${name}s`,
    idColumn: `${name}id`,
    fields,
    relationships,
  });
  const store = new DataStore({
    state: {
      version: 1,
      mappings: {
        x_case: table('x_case'),
        x_request: table('x_request'),
        x_other: table('x_other'),
        x_child: table(
          'x_child',
          { x_customerid: { dataverseType: 'customer' }, x_aboutid: { dataverseType: 'lookup' } },
          {
            x_parentid: lookup('x_parentid', 'x_case'),
            // No definition lists the targets: the relationships do.
            x_aboutid_case: lookup('x_aboutid', 'x_case'),
            x_aboutid_request: lookup('x_aboutid', 'x_request'),
            regardingobjectid_case: lookup('regardingobjectid', 'x_case'),
            regardingobjectid_request: lookup('regardingobjectid', 'x_request'),
          },
        ),
      },
      tables: {},
      plugins: [],
      permissions: [],
    },
  });
  ownedFixture(t).add(() => store.close());
  return { store, child: store.resolveMapping('x_child') };
}
const named = (store, mapping, column, name, operation) =>
  writtenReferenceTable(store, mapping, column, { name }, { operation });
const invalidParent = (column) => ({
  message: `Creating Entity with an invalid parent. Entity: x_child, ReferencingAttribute:${column}`,
  details: { innerCode: '0x80040205' },
});

// @test-kind observation: online-behaviour-parity list-bm-lookupname (2026-12-31, two runs, 75 cases): a custom lookup to several tables refuses a table outside its targets with 0x80040205, here with the targets named by relationships only
test('a custom lookup to several tables refuses a table outside its targets', (t) => {
  const { store, child } = openStore(t);
  for (const table of ['x_case', 'x_request']) assert.equal(named(store, child, 'x_aboutid', table, 'create'), table);
  assert.throws(() => named(store, child, 'x_aboutid', 'x_other', 'create'), invalidParent('x_aboutid'));
  // The export has neither account nor contact; both are tables of every organization.
  for (const table of ['account', 'contact']) assert.equal(named(store, child, 'x_customerid', table, 'update'), table);
  assert.throws(() => named(store, child, 'x_customerid', 'x_case', 'update'), invalidParent('x_customerid'));
});

// @test-kind observation: online-behaviour-parity list-bm-lookupname (2026-12-31, two runs, 75 cases): an empty name in a lookup to one table is looked up in that table
test('an empty name in a lookup to one table stands for that table', (t) => {
  const { store, child } = openStore(t);
  for (const operation of ['create', 'update', 'upsert', 'bulk'])
    assert.equal(named(store, child, 'x_parentid', '', operation), 'x_case');
});

// @test-kind observation: online-behaviour-parity list-bm-lookupname round2 (2026-12-31, two runs, 188 cases): an empty name in a custom lookup to several tables is refused by its first relationship, here one whose export states no schema name
test('an empty name in a custom lookup to several tables is refused by its first relationship', (t) => {
  const { store, child } = openStore(t);
  assert.throws(() => named(store, child, 'x_aboutid', '', 'create'), {
    message:
      "Relationship x_child_x_aboutid_case, referencingEntity x_child: Attribute 'x_aboutididtype' must not be NULL if attribute 'x_aboutid' is not NULL",
    details: { innerCode: '0x80040203' },
  });
});

// @test-kind contract: a shared platform column, a name in another letter case, an owner or a customer in an Upsert or a bulk message and an empty name there have no recorded refusal, so none is claimed
test('a shape without a recorded refusal is left to the write', (t) => {
  const { store, child } = openStore(t);
  assert.equal(named(store, child, 'regardingobjectid', 'x_other', 'create'), 'x_other');
  assert.equal(named(store, child, 'regardingobjectid', '', 'create'), '');
  assert.equal(named(store, child, 'x_aboutid', 'X_Other', 'create'), 'X_Other');
  for (const operation of ['upsert', 'bulk']) {
    assert.equal(named(store, child, 'x_aboutid', '', operation), '');
    for (const column of ['ownerid', 'x_customerid'])
      assert.equal(named(store, child, column, 'x_other', operation), 'x_other');
  }
});
