// @test-kind compatibility: a lookup's name column (<lookup>name) is a readable column of the table (Microsoft Learn contact table reference lists ParentCustomerIdName and OwnerIdName as read-only columns), so FetchXML filters, orders and returns it as the referenced row's primary name
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';

const id = (n) => `00300000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const [first, second, missing] = [id(1), id(2), id(3)];

/** pqx_menu.pqx_role → pqx_group, declared as a lookup field, as a relationship or both; rows store only the reference. */
async function store(declaration) {
  return new DataStore({
    state: {
      mappings: {
        pqx_group: { idColumn: 'pqx_groupid', nameColumn: 'pqx_title' },
        pqx_menu: { idColumn: 'pqx_menuid', ...declaration },
      },
      tables: {
        pqx_group: [
          { pqx_groupid: first, pqx_title: 'Group Alpha' },
          { pqx_groupid: second, pqx_title: 'Group Beta' },
        ],
        pqx_menu: [
          { pqx_menuid: id(11), pqx_text: 'one', pqx_role: { id: first, logical_name: 'pqx_group' } },
          { pqx_menuid: id(12), pqx_text: 'two', pqx_role: { id: second, logical_name: 'pqx_group', name: 'Stale' } },
          { pqx_menuid: id(13), pqx_text: 'three', pqx_role: { id: first, logical_name: 'pqx_group' } },
          { pqx_menuid: id(14), pqx_text: 'none', pqx_role: null },
          {
            pqx_menuid: id(15),
            pqx_text: 'dangling',
            pqx_role: { id: missing, logical_name: 'pqx_group', name: 'Gone' },
          },
        ],
      },
      settings: { permissionMode: 'permissive' },
    },
  }).init();
}

const relationship = { pqx_role: { from: 'pqx_role', entity: 'pqx_group', to: 'pqx_groupid', many: false } };
const declarations = {
  'a lookup field': { fields: { pqx_role: { dataverseType: 'lookup', targets: ['pqx_group'] } } },
  'a relationship': { relationships: relationship },
  'a complete schema': {
    schemaComplete: true,
    fields: { pqx_role: { dataverseType: 'lookup' }, pqx_text: { dataverseType: 'nvarchar' } },
    relationships: relationship,
  },
};

for (const [name, declaration] of Object.entries(declarations))
  test(`FetchXML conditions, orders and attributes on <lookup>name read the referenced primary name (${name})`, async () => {
    const data = await store(declaration);
    const query = (filter, order = '') =>
      data
        .fetchXml(
          `<fetch><entity name="pqx_menu"><attribute name="pqx_text"/><attribute name="pqx_rolename"/>${order}<filter>${filter}</filter></entity></fetch>`,
        )
        .entities.map((row) => [row.pqx_text, row.pqx_rolename ?? null]);
    const sorted = (rows) => rows.sort(([a], [b]) => a.localeCompare(b));
    assert.deepEqual(sorted(query('<condition attribute="pqx_rolename" operator="eq" value="Group Alpha"/>')), [
      ['one', 'Group Alpha'],
      ['three', 'Group Alpha'],
    ]);
    // The current name, not the name a stored reference carries.
    assert.deepEqual(query('<condition attribute="pqx_rolename" operator="eq" value="Stale"/>'), []);
    assert.deepEqual(query('<condition attribute="pqx_rolename" operator="like" value="%Beta"/>'), [
      ['two', 'Group Beta'],
    ]);
    assert.deepEqual(sorted(query('<condition attribute="pqx_rolename" operator="ne" value="Group Alpha"/>')), [
      ['two', 'Group Beta'],
    ]);
    // No reference, and a reference to a row that does not exist, have no name.
    assert.deepEqual(sorted(query('<condition attribute="pqx_rolename" operator="null"/>')), [
      ['dangling', null],
      ['none', null],
    ]);
    assert.deepEqual(
      query(
        '<condition attribute="pqx_rolename" operator="not-null"/>',
        '<order attribute="pqx_rolename" descending="true"/><order attribute="pqx_text"/>',
      ),
      [
        ['two', 'Group Beta'],
        ['one', 'Group Alpha'],
        ['three', 'Group Alpha'],
      ],
    );
  });
