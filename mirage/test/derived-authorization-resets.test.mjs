// @test-kind contract: a preset and a reset replace data, not the security rows that a site and a Solution derive; Paqvilo's own administration
import test from 'node:test';
import assert from 'node:assert/strict';
import { signInHeaders } from '../testing.mjs';
import { admin, organization, solutionProject, SOLUTION_FILES } from './support/solution-project.mjs';

const SITE = '77777777-7777-4777-8777-777777777777',
  MEMBER = '77777777-7777-4777-8777-777777777701',
  CLERK = '33333333-3333-4333-8333-333333333301',
  ALEX = 'c0000000-0000-4000-8000-000000000001',
  PERMISSION = 'a0000000-0000-4000-8000-000000000001';

const FILES = {
  ...SOLUTION_FILES,
  'portal/website.yml': `adx_websiteid: ${SITE}\nadx_name: Contoso\nadx_enhancedauthorization: 3\n`,
  'portal/webrole.yml': `- adx_webroleid: ${MEMBER}\n  adx_name: Member\n  adx_authenticatedusersrole: true\n`,
  'solution/Entities/x_Item/Entity.xml': `<Entity><Name LocalizedName="Item" OriginalName="Item">x_Item</Name><EntityInfo><entity Name="x_Item"><OwnershipTypeMask>UserOwned</OwnershipTypeMask><EntitySetName>x_items</EntitySetName><attributes>
<attribute PhysicalName="x_ItemId"><Type>primarykey</Type><Name>x_itemid</Name><LogicalName>x_itemid</LogicalName></attribute>
<attribute PhysicalName="x_Name"><Type>nvarchar</Type><Name>x_name</Name><LogicalName>x_name</LogicalName><DisplayMask>PrimaryName</DisplayMask></attribute>
<attribute PhysicalName="x_ContactId"><Type>lookup</Type><Name>x_contactid</Name><LogicalName>x_contactid</LogicalName></attribute>
</attributes></entity></EntityInfo></Entity>`,
  'solution/Roles/Clerk.xml': `<Role id="{${CLERK}}" name="Contoso Clerk"><RolePrivileges><RolePrivilege name="prvReadx_Item" level="Global" /><RolePrivilege name="prvCreatex_Item" level="Global" /></RolePrivileges></Role>`,
};
const pack = {
  id: 'contoso-pack',
  name: 'Contoso',
  description: 'Invented rows',
  matches: () => true,
  presets: () => ({
    sample: {
      name: 'Sample',
      description: 'One row of Alex and one of nobody',
      load: () => ({
        tables: {
          contact: [{ contactid: ALEX, fullname: 'Alex Contoso', statecode: 0 }],
          x_item: [
            {
              x_itemid: 'd0000000-0000-4000-8000-000000000001',
              x_name: 'Own',
              x_contactid: { id: ALEX, logical_name: 'contact' },
            },
            { x_itemid: 'd0000000-0000-4000-8000-000000000002', x_name: 'Foreign' },
          ],
        },
        permissions: [
          {
            id: PERMISSION,
            websiteId: SITE,
            entity: 'x_item',
            operations: ['read'],
            roleIds: [MEMBER],
            scope: 'contact',
            field: 'x_contactid',
            relationship: { entity: 'contact', from: 'x_contactid', to: 'contactid' },
          },
        ],
      }),
    },
    // Replaces the security tables too, as a preset made from an exported state does.
    security: {
      name: 'Security',
      description: 'Invented role table',
      load: () => ({
        tables: { role: [], roleprivileges: [], recordfilter: [], powerpagesusermapping: [] },
      }),
    },
    // Without Alex.
    empty: { name: 'Empty', description: 'No contact', load: () => ({ tables: { contact: [] } }) },
  }),
};

const idOf = (value) => value?.id ?? value;
const rows = (sim, table) => sim.store.tableRows(table);

/** A site whose visitor Alex made one request, which maps them to a Dataverse user. */
async function mappedSite(t) {
  const project = await solutionProject(t, FILES);
  const sim = await project.start({ packs: [pack], preset: 'sample' });
  const visit = () => fetch(`${sim.url}/_api/x_items`, { headers: signInHeaders(sim, ALEX) });
  await visit();
  const mapping = rows(sim, 'powerpagesusermapping').find((row) => idOf(row.contact) === ALEX);
  const asAlex = async () => {
    const headers = { MSCRMCallerID: idOf(mapping.systemuser) };
    const { status, json } = await organization(sim, 'GET', 'x_items?$select=x_name', undefined, headers);
    return status === 200 ? json.value.map((row) => row.x_name) : json.error.message;
  };
  const clerkGrants = () =>
    rows(sim, 'roleprivileges')
      .filter((row) => idOf(row.roleid) === CLERK)
      .map((row) => idOf(row.privilegeid))
      .sort();
  return { sim, visit, asAlex, clerkGrants };
}

test('a mapped visitor reads the same rows through the Web API after a preset and after a reset', async (t) => {
  const { sim, asAlex, clerkGrants } = await mappedSite(t);
  assert.deepEqual(await asAlex(), ['Own']);
  const grants = clerkGrants();
  assert.ok(grants.length >= 2, 'the role of the Solution has its privileges');
  for (const [method, route] of [
    ['POST', '/presets/sample/apply'],
    ['POST', '/reset'],
    ['POST', '/presets/sample/apply'],
  ]) {
    await admin(sim, method, route, {});
    assert.deepEqual(await asAlex(), ['Own'], route);
    assert.deepEqual(clerkGrants(), grants, route);
  }
});

test('a preset with security tables of its own replaces the other rows of them only', async (t) => {
  const { sim, clerkGrants } = await mappedSite(t);
  const derived = () => {
    const [{ roleid }] = rows(sim, 'role').filter((row) => row.name === 'Member');
    const grants = rows(sim, 'roleprivileges').filter((row) => idOf(row.roleid) === idOf(roleid));
    return [grants, rows(sim, 'recordfilter'), rows(sim, 'powerpagesusermapping')].map((list) => list.length);
  };
  const before = derived();
  assert.ok(before.every((length) => length > 0));
  await admin(sim, 'POST', '/presets/security/apply', {});
  assert.deepEqual(derived(), before);
  assert.deepEqual(clerkGrants(), []);
});

test('a preset adds each derived row once', async (t) => {
  const { sim } = await mappedSite(t);
  const count = () =>
    ['role', 'roleprivileges', 'recordfilter', 'powerpagesusermapping'].map((table) => rows(sim, table).length);
  const before = count();
  for (let round = 0; round < 2; round++) await admin(sim, 'POST', '/presets/sample/apply', {});
  assert.deepEqual(count(), before);
});

// @test-kind security: what a reset keeps never widens what the reset table permissions grant
test('the first request after a reset derives the roles from the table permissions of the reset state', async (t) => {
  const { sim, visit, asAlex } = await mappedSite(t);
  await admin(sim, 'PATCH', `/permissions/${PERMISSION}`, { operations: ['create'] });
  await visit();
  assert.match(await asAlex(), /is missing prvReadx_Item privilege/);
  await admin(sim, 'POST', '/reset');
  await visit();
  assert.deepEqual(await asAlex(), ['Own']);
  // A privilege that an administrator took from the derived role comes back too.
  const [{ roleid }] = rows(sim, 'role').filter((row) => row.name === 'Member');
  await sim.store.transact(() => {
    const kept = rows(sim, 'roleprivileges').filter((row) => idOf(row.roleid) !== idOf(roleid));
    sim.store.state.tables.roleprivileges = kept;
  });
  await visit();
  assert.match(await asAlex(), /is missing prvReadx_Item privilege/);
  await admin(sim, 'POST', '/reset');
  await visit();
  assert.deepEqual(await asAlex(), ['Own']);
});

// @test-kind security: a kept mapping gives no access without its contact
test('a mapped user reads nothing once a preset removed the contact', async (t) => {
  const { sim, asAlex } = await mappedSite(t);
  await admin(sim, 'POST', '/presets/empty/apply', {});
  assert.deepEqual(await asAlex(), []);
});
