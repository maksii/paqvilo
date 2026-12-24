// @test-kind contract: Learn "Create a solution" (Delete a solution): an unmanaged solution leaves its components when it is deleted, a managed one removes them
// The roles, column security profiles and masking rules of a Solution over its life: import, restart, patch and deletion.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { zipOf } from '../lib/dataverse-solutions.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import { restartableOrganization } from './support/restartable-organization.mjs';

const APP = '55555555-5555-4555-8555-555555555555';
const id = (tail) => `77777777-7777-4777-8777-0000000000${tail}`;
const [ROLE, PROFILE] = [id('b1'), id('b2')];
const column = (name, type, extra = '') =>
  `<attribute PhysicalName="${name}"><Name>${name}</Name><LogicalName>${name}</LogicalName><Type>${type}</Type>${extra}</attribute>`;
const TABLE = `<Entity><Name>xx_box</Name><EntityInfo><entity Name="xx_box"><EntitySetName>xx_boxes</EntitySetName><attributes>${[
  column('xx_boxid', 'primarykey'),
  column('xx_name', 'nvarchar'),
  column('xx_text', 'nvarchar', '<IsSecured>1</IsSecured>'),
].join('')}</attributes></entity></EntityInfo></Entity>`;
const manifest = (name, managed = 0, version = '1.0.0.0') =>
  `<ImportExportXml><SolutionManifest><UniqueName>${name}</UniqueName><Version>${version}</Version><Managed>${managed}</Managed><Publisher><UniqueName>invented</UniqueName><CustomizationPrefix>x</CustomizationPrefix></Publisher><RootComponents /><MissingDependencies /></SolutionManifest></ImportExportXml>`;
const MASKING = {
  'maskingrules/x_Digits/maskingrule.xml':
    '<maskingrule name="x_Digits"><maskedcharacter>*</maskedcharacter><regularexpression>[0-9]</regularexpression></maskingrule>',
  'maskingrules/x_Digits/attributemaskingrules/xx_box_text/attributemaskingrule.xml':
    '<attributemaskingrule uniquename="xx_box_text"><attributelogicalname>xx_text</attributelogicalname><entityname>xx_box</entityname></attributemaskingrule>',
};
/** A role with one privilege on xx_box for each entry of `levels`, such as { Read: 'Global' }. */
const roleXml = (levels, { id: roleid = ROLE, name = 'x Clerk', description } = {}) =>
  `<Role id="{${roleid}}" name="${name}">${description ? `<Description>${description}</Description>` : ''}<RolePrivileges>${Object.entries(
    levels,
  )
    .map(([right, level]) => `<RolePrivilege name="prv${right}xx_box" level="${level}" />`)
    .join('')}</RolePrivileges></Role>`;
const profileXml = (update) =>
  `<FieldSecurityProfiles><FieldSecurityProfile name="x Readers" fieldsecurityprofileid="{${PROFILE}}"><FieldPermissions><FieldPermission><EntityName>xx_box</EntityName><AttributeName>xx_text</AttributeName><CanRead>4</CanRead><CanUpdate>${update}</CanUpdate><CanCreate>0</CanCreate></FieldPermission></FieldPermissions></FieldSecurityProfile></FieldSecurityProfiles>`;
const zip = (name, { role = {}, update = 4, managed = 0, files = {} } = {}) =>
  zipOf(
    Object.entries({
      'solution.xml': manifest(name, managed),
      'customizations.xml': `<ImportExportXml><Roles>${typeof role === 'string' ? role : roleXml(role)}</Roles>${profileXml(update)}</ImportExportXml>`,
      ...files,
    }).map(([file, text]) => ({ name: file, data: Buffer.from(text) })),
  );
const FOLDER = { 'Entities/xx_box/Entity.xml': TABLE, 'Other/Customizations.xml': '<ImportExportXml />' };

/** An organization over Solution folders, `{ name: files }`. */
async function organization(t, sources = { Contoso: FOLDER }) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'security-lifecycle-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(directory));
  const write = async (name, files) => {
    for (const [file, text] of Object.entries(files)) {
      const target = path.join(directory, name, file);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, text);
    }
  };
  for (const [name, files] of Object.entries(sources))
    await write(name, { 'Other/Solution.xml': manifest(name), ...files });
  const solutionRoots = Object.keys(sources).map((name) => path.join(directory, name));
  const { sim, ...running } = await restartableOrganization(t, { directory, solutionRoots, appId: APP });
  const { call } = running;
  const list = async (route) => (await call('GET', route)).value;
  const solutionId = async (name) => (await list(`solutions?$filter=uniquename eq '${name}'`))[0].solutionid;
  return {
    ...running,
    ...{ list, solutionId, write },
    api: () => `${sim().dataverse.origin}/api/data/v9.2`,
    rows: (table) => sim().store.tableRows(table),
    deleteSolution: async (name) => call('DELETE', `solutions(${await solutionId(name)})`, undefined, 204),
    /** The privileges of the role `x Clerk` by name, and the update right that the profile gives. */
    access: async () => {
      const { RolePrivileges } = await call('GET', `RetrieveRolePrivilegesRole(RoleId=${ROLE})`);
      const [permission] = await list(`fieldpermissions?$filter=_fieldsecurityprofileid_value eq ${PROFILE}`);
      return {
        role: Object.fromEntries(RolePrivileges.map((item) => [item.PrivilegeName.slice(3, -6), item.Depth])),
        update: permission.canupdate,
      };
    },
  };
}

/** What the Solution Tools brings, with the user who holds the role and the profile. */
const SECURITY_TABLES = ['role', 'fieldsecurityprofile', 'maskingrule', 'attributemaskingrule'];
const GIVEN_TABLES = ['roleprivileges', 'fieldpermission', 'systemuserroles', 'systemuserprofiles'];
const counts = ({ rows }) =>
  Object.fromEntries([...SECURITY_TABLES, ...GIVEN_TABLES].map((table) => [table, rows(table).length]));
async function assign({ api, call, list }) {
  const [user] = await list('systemusers?$select=systemuserid&$filter=applicationid ne null');
  const link = (route, target) =>
    call('POST', `systemusers(${user.systemuserid})/${route}/$ref`, { '@odata.id': `${api()}/${target}` }, 204);
  await link('systemuserroles_association', `roles(${ROLE})`);
  await link('systemuserprofiles_association', `fieldsecurityprofiles(${PROFILE})`);
}

test('an unmanaged solution leaves its roles, profiles and masking rules when it is deleted', async (t) => {
  const org = await organization(t);
  await org.importZip(zip('Tools', { role: { Read: 'Global', Write: 'Basic' }, files: MASKING }));
  await assign(org);
  const before = counts(org);
  assert.deepEqual(
    SECURITY_TABLES.map((table) => before[table] > 0),
    [true, true, true, true],
  );
  const solutionid = await org.solutionId('Tools');
  await org.deleteSolution('Tools');
  assert.deepEqual(counts(org), before);
  assert.deepEqual(await org.list(`solutioncomponents?$filter=_solutionid_value eq ${solutionid}`), []);
  const access = { role: { Read: 'Global', Write: 'Basic' }, update: 4 };
  assert.deepEqual(await org.access(), access);
  await org.restart();
  assert.deepEqual([counts(org), await org.access()], [before, access]);
});

test('a solution that an earlier version stored on its rows leaves them too', async (t) => {
  const org = await organization(t);
  await org.importZip(zip('Tools', { role: { Read: 'Global' }, files: MASKING }));
  await assign(org);
  const before = counts(org);
  const solutionid = await org.solutionId('Tools');
  await org.restart(({ tables }) => {
    for (const table of SECURITY_TABLES)
      for (const row of tables[table]) if (row.ismanaged === false) row.solutionid = solutionid;
  });
  await org.deleteSolution('Tools');
  assert.deepEqual(counts(org), before);
});

test('a managed solution takes its roles, profiles and masking rules along, and keeps the ones of a lower layer', async (t) => {
  const org = await organization(t);
  const empty = counts(org);
  await org.importZip(zip('Base', { role: { Read: 'Basic' }, update: 0, managed: 1, files: MASKING }));
  await assign(org);
  const base = counts(org);
  await org.importZip(zip('Top', { role: { Read: 'Global' }, managed: 1 }));
  assert.deepEqual(await org.access(), { role: { Read: 'Global' }, update: 4 });
  await org.deleteSolution('Top');
  assert.deepEqual(await org.access(), { role: { Read: 'Basic' }, update: 0 });
  assert.deepEqual(counts(org), base);
  await org.deleteSolution('Base');
  assert.deepEqual(counts(org), empty);
});
