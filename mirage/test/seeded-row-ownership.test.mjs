// @test-kind compatibility: OwnerId is a SystemRequired column of a user-owned table and CreatedBy/ModifiedBy are set by the platform on create (Microsoft Learn table/column references, e.g. the contact table's OwnerId, OwningBusinessUnit, CreatedBy); seeded rows get what an internal create records
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { createOrganizationRuntime } from '../lib/dataverse-organization.mjs';
import { uuidV5 } from '../lib/dataverse-security.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const id = (n) => `00400000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const OWNER = id(99);
const ref = (row) => (row == null ? row : { id: String(row.id).toLowerCase(), logical_name: row.logical_name });

/** SYSTEM and the root business unit of the organization the runtime seeded. */
function organizationPrincipals(state) {
  const org = String(state.tables.organization[0].organizationid).toLowerCase();
  const root = state.tables.businessunit.find((row) => row.parentbusinessunitid == null);
  return {
    system: { id: uuidV5(org, 'systemuser:SYSTEM'), logical_name: 'systemuser' },
    unit: { id: String(root.businessunitid).toLowerCase(), logical_name: 'businessunit' },
  };
}

const owned = (state) => {
  const { system, unit } = organizationPrincipals(state);
  return {
    ownerid: system,
    owninguser: system,
    owningbusinessunit: unit,
    createdby: system,
    modifiedby: system,
  };
};
const columns = (row) =>
  Object.fromEntries(
    ['ownerid', 'owninguser', 'owningbusinessunit', 'createdby', 'modifiedby'].map((name) => [name, ref(row[name])]),
  );

test('rows seeded before the organization exists get its SYSTEM owner and creator; given values stay', async (t) => {
  const state = emptyState();
  state.mappings = {
    pqx_item: {
      idColumn: 'pqx_itemid',
      ownership: 'UserOwned',
      fields: { ownerid: {}, owninguser: {}, owningbusinessunit: {}, createdby: {}, modifiedby: {} },
    },
    pqx_setting: { idColumn: 'pqx_settingid', ownership: 'OrganizationOwned', fields: { createdby: {}, pqx_name: {} } },
    pqx_note: { idColumn: 'pqx_noteid', ownership: 'OrganizationOwned' },
  };
  state.tables = {
    pqx_item: [
      { pqx_itemid: id(1), pqx_name: 'seeded' },
      { pqx_itemid: id(2), ownerid: { id: OWNER, logical_name: 'team' }, createdby: { id: OWNER, logical_name: 'x' } },
    ],
    pqx_setting: [{ pqx_settingid: id(3) }],
    pqx_note: [{ pqx_noteid: id(4) }],
  };
  const store = await new DataStore({ state }).init();
  const organization = await createOrganizationRuntime({
    store,
    settings: dataverseSettings({ enabled: true, port: 0, tds: { enabled: false } }),
  });
  t.after(() => organization.close());
  const tables = store.state.tables;
  assert.deepEqual(columns(tables.pqx_item[0]), owned(store.state));
  // A row that names its owner and creator keeps them; the creator it lacks is filled.
  assert.deepEqual(columns(tables.pqx_item[1]), {
    ownerid: { id: OWNER, logical_name: 'team' },
    owninguser: undefined,
    owningbusinessunit: undefined,
    createdby: { id: OWNER, logical_name: 'x' },
    modifiedby: owned(store.state).modifiedby,
  });
  // An organization-owned table has no owner; only the columns a table declares are stamped.
  assert.deepEqual(columns(tables.pqx_setting[0]), {
    ownerid: undefined,
    owninguser: undefined,
    owningbusinessunit: undefined,
    createdby: owned(store.state).createdby,
    modifiedby: undefined,
  });
  assert.deepEqual(columns(tables.pqx_note[0]), columns({}));
  // Idempotent.
  assert.equal(await organization.stampSeededRows(), 0);
});

test("a preset applied to a running site gets owner, creator and the Solution's column defaults", async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'seeded-row-ownership-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const files = {
    'portal/website.yml': 'adx_websiteid: invented-site\nadx_name: Invented ownership',
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'solution/Entities/pqx_item/Entity.xml': `<Entity><Name>pqx_item</Name><EntityInfo><entity Name="pqx_item"><EntitySetName>pqx_items</EntitySetName><OwnershipTypeMask>UserOwned</OwnershipTypeMask><attributes><attribute PhysicalName="pqx_itemId"><Type>primarykey</Type><LogicalName>pqx_itemid</LogicalName></attribute><attribute PhysicalName="pqx_name"><Type>nvarchar</Type><LogicalName>pqx_name</LogicalName></attribute><attribute PhysicalName="pqx_flag"><Type>bit</Type><LogicalName>pqx_flag</LogicalName><AppDefaultValue>0</AppDefaultValue></attribute><attribute PhysicalName="OwnerId"><Type>owner</Type><LogicalName>ownerid</LogicalName></attribute><attribute PhysicalName="OwningUser"><Type>lookup</Type><LogicalName>owninguser</LogicalName></attribute><attribute PhysicalName="OwningBusinessUnit"><Type>lookup</Type><LogicalName>owningbusinessunit</LogicalName></attribute><attribute PhysicalName="CreatedBy"><Type>lookup</Type><LogicalName>createdby</LogicalName></attribute><attribute PhysicalName="ModifiedBy"><Type>lookup</Type><LogicalName>modifiedby</LogicalName></attribute></attributes></entity></EntityInfo></Entity>`,
  };
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), body);
  }
  const pack = {
    id: 'invented-ownership',
    name: 'Invented ownership',
    description: 'Seeded rows on a user-owned table',
    matches: () => true,
    presets: () => ({
      items: { name: 'Items', tables: { pqx_item: [{ pqx_itemid: id(10), pqx_name: 'Seeded without owner' }] } },
    }),
  };
  const sim = await createSimulator({
    sourceDir: path.join(root, 'portal'),
    solutionRoots: [path.join(root, 'solution')],
    stateFile: path.join(root, 'state.json'),
    watch: false,
    port: 0,
    packs: [pack],
  });
  ownedFixture(t).add(() => sim.close());
  await sim.applyPreset('items');
  const state = sim.store.snapshot({ tables: ['pqx_item', 'organization', 'businessunit'] });
  const [row] = state.tables.pqx_item;
  assert.deepEqual(columns(row), owned(state));
  assert.equal(row.pqx_flag, false);
});
