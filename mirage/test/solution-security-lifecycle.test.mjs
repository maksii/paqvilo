// @test-kind contract: Learn "Create a solution" (Delete a solution): an unmanaged solution leaves its components when it is deleted, a managed one removes them
// The roles, column security profiles and masking rules of a Solution over its life: import, restart, patch and deletion.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { solutionImportJob } from '../lib/dataverse-solutions.mjs';
import { zipOf } from '../lib/zip-writer.mjs';
import { DataStore } from '../lib/data.mjs';
import { importSolutionSecurity, uuidV5 } from '../lib/dataverse-security.mjs';
import { writePresentSecurity } from '../lib/solution-security-export.mjs';
import { inventoryRecord, securityDefinitions } from '../lib/solution-inventory.mjs';
import { readSolutionAssetEntries } from '../lib/dataverse-solution-assets.mjs';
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

/** An organization over Solution folders, `{ name: files }`, below a portal where `portal` is set. */
async function organization(t, sources = { Contoso: FOLDER }, { portal = false } = {}) {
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
  if (portal) await write('portal', { 'website.yml': `adx_name: Contoso\nadx_websiteid: ${id('f1')}\n` });
  const sourceDir = portal ? path.join(directory, 'portal') : null;
  const solutionRoots = Object.keys(sources).map((name) => path.join(directory, name));
  const { sim, ...running } = await restartableOrganization(t, { directory, solutionRoots, appId: APP, sourceDir });
  const { call } = running;
  const list = async (route) => (await call('GET', route)).value;
  const solutionId = async (name) => (await list(`solutions?$filter=uniquename eq '${name}'`))[0].solutionid;
  return {
    ...running,
    ...{ sim, list, solutionId, write },
    api: () => `${sim().dataverse.origin}/api/data/v9.2`,
    rows: (table) => sim().store.tableRows(table),
    /** The unique names of the solutions that hold a component. */
    holders: async (objectid) => {
      const solutions = new Map((await list('solutions')).map((row) => [row.solutionid, row.uniquename]));
      const rows = await list(`solutioncomponents?$filter=objectid eq ${objectid}`);
      return rows.map((row) => solutions.get(row._solutionid_value)).sort((a, b) => a.localeCompare(b));
    },
    deleteSolution: async (name) => call('DELETE', `solutions(${await solutionId(name)})`, undefined, 204),
    /** The privileges of the role `x Clerk` on xx_box by name, and the update right that the profile gives. */
    access: async () => {
      const { RolePrivileges } = await call('GET', `RetrieveRolePrivilegesRole(RoleId=${ROLE})`);
      const [permission] = await list(`fieldpermissions?$filter=_fieldsecurityprofileid_value eq ${PROFILE}`);
      return {
        role: Object.fromEntries(
          RolePrivileges.filter(({ PrivilegeName }) => /xx_box$/i.test(PrivilegeName)).map((item) => [
            item.PrivilegeName.slice(3, -6),
            item.Depth,
          ]),
        ),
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

// @test-kind observation: recorded on a hosted environment (2026-12-24, two runs): deleting an imported unmanaged solution leaves the role, the profile, the masking rule and column and their assignments; only the component rows of that solution go
test('an unmanaged solution leaves its roles, profiles and masking rules when it is deleted', async (t) => {
  const org = await organization(t);
  await org.importZip(zip('Tools', { role: { Read: 'Global', Write: 'Basic' }, files: MASKING }));
  await assign(org);
  const before = counts(org);
  assert.deepEqual(
    SECURITY_TABLES.map((table) => before[table] > 0),
    [true, true, true, true],
  );
  assert.deepEqual(await org.holders(ROLE), ['Default', 'Tools']);
  await org.deleteSolution('Tools');
  assert.deepEqual(counts(org), before);
  assert.deepEqual([await org.holders(ROLE), await org.holders(PROFILE)], [['Default'], ['Default']]);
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

// One role in a managed and in an unmanaged ZIP.
const MANAGED = { levels: { Read: 'Basic', Create: 'Local', Write: 'Deep' }, description: 'Managed text' };
const UNMANAGED = { levels: { Read: 'Global', Create: 'Local', Append: 'Local' }, description: 'Unmanaged text' };
const roleZip = (name, { levels, description }, managed = 0) =>
  zip(name, { role: roleXml(levels, { description }), managed });
const roleState = async ({ call, access }) => {
  const { ismanaged, description } = await call('GET', `roles(${ROLE})`);
  return { ismanaged: ismanaged?.Value ?? ismanaged, description, levels: (await access()).role };
};

// @test-kind observation: recorded on a hosted environment (2026-12-24, two runs, OverwriteUnmanagedCustomizations false): the last import of a role wins in both orders, ismanaged becomes and stays true, and deleting the managed solution takes the role and all its component rows, also out of the unmanaged solution, which stays
test('a role in a managed and an unmanaged solution follows the last import and leaves with the managed one', async (t) => {
  const org = await organization(t);
  const { call, list, holders } = org;
  const leave = async () => {
    const { value } = await call('GET', "RetrieveDependenciesForUninstall(SolutionUniqueName='Managed')");
    assert.deepEqual([value, await holders(ROLE)], [[], ['Default', 'Managed', 'Unmanaged']]);
    await assign(org);
    await org.deleteSolution('Managed');
    await call('GET', `roles(${ROLE})`, undefined, 404);
    assert.deepEqual([await holders(ROLE), await holders(PROFILE)], [[], []]);
    assert.equal((await list("solutions?$filter=uniquename eq 'Unmanaged'")).length, 1);
    assert.deepEqual(rootsOf(await exportOf(org, 'Unmanaged')), []);
  };
  await org.importZip(roleZip('Unmanaged', { levels: { Read: 'Local' }, description: 'First' }));
  // The role is changed after its import, as the recorded one was.
  await call('PATCH', `roles(${ROLE})`, { description: 'Changed' }, 204);
  await org.importZip(roleZip('Managed', MANAGED, 1));
  assert.deepEqual(await roleState(org), { ismanaged: true, ...MANAGED });
  await org.restart();
  assert.deepEqual(await roleState(org), { ismanaged: true, ...MANAGED });
  await leave();

  await org.importZip(roleZip('Managed', MANAGED, 1));
  assert.deepEqual(await holders(ROLE), ['Default', 'Managed']);
  assert.deepEqual(rootsOf(await exportOf(org, 'Unmanaged')), [], 'the unmanaged solution does not get the role back');
  await org.importZip(roleZip('Unmanaged', UNMANAGED));
  assert.deepEqual(await roleState(org), { ismanaged: true, ...UNMANAGED });
  await leave();
});

// @test-kind contract: a solution component names a row that exists: a deleted role, profile, masking rule, masking column or web resource is in no solution
test('a deleted component leaves every solution, and a role of a source comes back with its rows', async (t) => {
  const customizations = `<ImportExportXml><Roles>${roleXml({ Read: 'Global' })}</Roles>${profileXml(4)}</ImportExportXml>`;
  const org = await organization(t, { Contoso: { ...FOLDER, 'Other/Customizations.xml': customizations } });
  const { call, list, holders } = org;
  await org.importZip(zip('Tools', { role: { Read: 'Global' } }));
  const headers = { 'MSCRM.SolutionUniqueName': 'Tools' };
  const rule = { maskingruleid: id('c1'), name: 'x_Letters', regularexpression: '[A-Z]', maskedcharacter: '*' };
  await call('POST', 'maskingrules', rule, 204, headers);
  const link = { attributemaskingruleid: id('c2'), uniquename: 'x_letters', entityname: 'xx_box' };
  const ofRule = { attributelogicalname: 'xx_text', 'MaskingRuleId@odata.bind': `/maskingrules(${id('c1')})` };
  await call('POST', 'attributemaskingrules', { ...link, ...ofRule }, 204, headers);
  const script = { webresourceid: id('c3'), name: 'x_/a.js', webresourcetype: 3, content: 'YQ==' };
  await call('POST', 'webresourceset', script, 204, headers);
  for (const tail of ['c1', 'c2', 'c3']) assert.deepEqual(await holders(id(tail)), ['Default', 'Tools']);
  for (const [table, objectid] of [
    ['roles', ROLE],
    ['fieldsecurityprofiles', PROFILE],
  ]) {
    assert.deepEqual(await holders(objectid), ['Contoso', 'Default', 'Tools']);
    await call('DELETE', `${table}(${objectid})`, undefined, 204);
    assert.deepEqual(await holders(objectid), []);
  }
  await call('DELETE', `maskingrules(${id('c1')})`, undefined, 204); // takes its masking column along
  await call('DELETE', `webresourceset(${id('c3')})`, undefined, 204);
  for (const tail of ['c1', 'c2', 'c3']) assert.deepEqual(await holders(id(tail)), []);
  await org.restart();
  assert.equal((await list(`roles?$filter=roleid eq ${ROLE}`)).length, 1);
  assert.deepEqual(
    [await holders(ROLE), await holders(PROFILE)],
    [
      ['Contoso', 'Default'],
      ['Contoso', 'Default'],
    ],
  );
});

const zipFrom = async ({ call }, name) => {
  const { ExportSolutionFile } = await call('POST', 'ExportSolution', { SolutionName: name, Managed: false });
  return Buffer.from(ExportSolutionFile, 'base64');
};
const textsOf = (file) =>
  Object.fromEntries(readSolutionAssetEntries(file).map(({ name, data }) => [name, data.toString('utf8')]));
const exportOf = async (org, name) => textsOf(await zipFrom(org, name));
const rootsOf = (files) => [...files['solution.xml'].matchAll(/<RootComponent type="(\d+)"/g)].map(([, type]) => type);

// @test-kind observation: recorded on a hosted environment (2026-12-24, two runs): a patch takes a role and is exported by its own name, its solution.xml names the parent, and the parent is refused while the patch exists
test('a patch takes components and is exported by its own name, and its parent stays locked', async (t) => {
  const org = await organization(t);
  const { call, list, sim } = org;
  await org.importZip(zip('Tools', { role: { Read: 'Global' } }));
  await call('POST', 'CloneAsPatch', {
    ...{ ParentSolutionUniqueName: 'Tools', DisplayName: 'Patch', VersionNumber: '1.0.1.0' },
  });
  const [{ uniquename, solutionid }] = await list("solutions?$filter=friendlyname eq 'Patch'");
  assert.equal(uniquename, `Tools_Patch_${solutionid.slice(0, 8)}`);
  const add = (SolutionUniqueName, status) =>
    call(
      'POST',
      'AddSolutionComponent',
      { ComponentId: ROLE, ComponentType: 20, SolutionUniqueName, AddRequiredComponents: false },
      status,
    );
  const remove = (SolutionUniqueName, status) =>
    call(
      'POST',
      'RemoveSolutionComponent',
      {
        SolutionComponent: { '@odata.type': 'Microsoft.Dynamics.CRM.solutioncomponent', solutioncomponentid: ROLE },
        ...{ ComponentType: 20, SolutionUniqueName },
      },
      status,
    );
  const members = async () =>
    (await list(`solutioncomponents?$filter=_solutionid_value eq ${solutionid}`)).map((row) => row.objectid);
  assert.deepEqual(await members(), []);
  await add(uniquename.toUpperCase());
  assert.deepEqual(await members(), [ROLE]);
  const files = await exportOf(org, uniquename);
  const manifestText = files['solution.xml'].replaceAll(/>\s+</g, '><');
  assert.ok(manifestText.includes(`<UniqueName>${uniquename}</UniqueName>`), manifestText);
  assert.ok(
    manifestText.includes(
      '<Descriptions><Description description="Patch for Tools" languagecode="1033" /></Descriptions><ParentUniqueName>Tools</ParentUniqueName><Version>1.0.1.0</Version>',
    ),
    manifestText,
  );
  assert.deepEqual(rootsOf(files), ['20']);
  assert.match(files['customizations.xml'], /<Role id="\{77777777-7777-4777-8777-0000000000b1\}" name="x Clerk">/);
  assert.doesNotMatch(files['customizations.xml'], /x Readers/);
  const { AsyncOperationId, ExportJobId } = await call('POST', 'ExportSolutionAsync', {
    ...{ SolutionName: uniquename, Managed: false },
  });
  assert.equal((await solutionImportJob({ store: sim().store }, AsyncOperationId)).statuscode, 30);
  const { ExportSolutionFile } = await call('POST', 'DownloadSolutionExportData', { ExportJobId });
  assert.ok(ExportSolutionFile);

  // The parent has a patch.
  const exported = (route) => call('POST', route, { SolutionName: 'Tools', Managed: false }, 400);
  const message = `Cannot modify solution because it has the following patches: ${solutionid}.`;
  for (const refused of [add('Tools', 400), remove('Tools', 400), exported('ExportSolution')]) {
    const { error } = await refused;
    assert.deepEqual([error.code, error.message], ['0x80048538', message]);
  }
  assert.equal((await exported('ExportSolutionAsync')).error.code, '0x80048538');
  await remove(uniquename);
  assert.deepEqual([await members(), rootsOf(await exportOf(org, uniquename))], [[], []]);
});

const ruleOf = async ({ list }) => (await list("maskingrules?$filter=name eq 'x_Digits'"))[0];
/** Exports Tools, imports the ZIP into a new organization and exports it again. */
async function roundTrip(t, org) {
  const other = await organization(t, { Fabrikam: FOLDER });
  await other.importZip(await zipFrom(org, 'Tools'));
  return { other, again: await zipFrom(other, 'Tools') };
}
const RULE_FILE = 'maskingrules/x_Digits/maskingrule.xml';

// @test-kind observation: recorded on a hosted environment (2026-12-24, two runs): an import gives a masking rule and a masking column new ids, a role and a profile keep theirs, and the column is bound to the rule; a second rule of the name is refused (one run)
test('an import gives a masking rule and its column new ids, and the name of a rule is taken once', async (t) => {
  const org = await organization(t);
  const { call, list } = org;
  const file = zip('Tools', { files: MASKING });
  await org.importZip(file);
  const ids = async () => {
    const [link] = await list("attributemaskingrules?$filter=uniquename eq 'xx_box_text'");
    const { maskingruleid } = await ruleOf(org);
    assert.equal(link._maskingruleid_value, maskingruleid);
    return [maskingruleid, link.attributemaskingruleid];
  };
  const first = await ids();
  await org.importZip(file);
  assert.deepEqual(await ids(), first, 'a rule that is there is updated');
  await call('DELETE', `maskingrules(${first[0]})`, undefined, 204);
  await org.importZip(file);
  const second = await ids();
  assert.ok(!second.some((item) => first.includes(item)), String(second));
  await org.restart();
  assert.deepEqual(await ids(), second);
  assert.equal((await list(`roles?$filter=roleid eq ${ROLE}`)).length, 1);

  const rule = { name: 'x_Digits', regularexpression: '[0-9]', maskedcharacter: '*' };
  const { error } = await call('POST', 'maskingrules', rule, 400);
  assert.deepEqual(
    [error.code, error.message],
    [
      '0x80072013',
      'Cannot complete the creation of MaskingRule because it violates a database constraint. The violation happens on the key name: x_Digits. Please delete the existing record or use update.',
    ],
  );
  // The managed solution that brought the rule takes the new row along.
  await call('DELETE', `maskingrules(${second[0]})`, undefined, 204);
  const managed = zip('Managed', { managed: 1, files: MASKING });
  await org.importZip(managed);
  await call('DELETE', `maskingrules(${(await ruleOf(org)).maskingruleid})`, undefined, 204);
  await org.importZip(managed);
  await org.deleteSolution('Managed');
  assert.equal(await ruleOf(org), undefined);
});

// @test-kind observation: recorded on a hosted environment (2026-12-24, two runs): the spaces around the description of a role stay in the row, in the export, after the import of that ZIP and in the next export
test('the spaces around the description of a role stay through an export and an import', async (t) => {
  const org = await organization(t);
  await org.importZip(zip('Tools', { role: { Read: 'Global' } }));
  const description = '  Text of two words  ';
  await org.call('PATCH', `roles(${ROLE})`, { description }, 204);
  const { other, again } = await roundTrip(t, org);
  assert.equal((await other.call('GET', `roles(${ROLE})`)).description, description);
  assert.ok(textsOf(again)['customizations.xml'].includes(`<Description>${description}</Description>`));
  // One that loses its spaces is changed.
  await other.call('PATCH', `roles(${ROLE})`, { description: description.trim() }, 204);
  const { other: third } = await roundTrip(t, other);
  assert.equal((await third.call('GET', `roles(${ROLE})`)).description, description.trim());
});

// @test-kind unproven: recorded for the description of a role only; the texts of a profile and of a masking rule are read by the same rule
test('the spaces of a masking rule and of the description of a profile stay through an export and an import', async (t) => {
  for (const [regularexpression, maskedcharacter] of [
    ['[0-9]', ' '],
    [' ?[A-Z]', '#'],
    ['4 ', '#'],
    [' ', '#'],
  ]) {
    const org = await organization(t);
    await org.importZip(zip('Tools', { files: MASKING }));
    const { maskingruleid } = await ruleOf(org);
    const description = ' Reads ';
    await org.call('PATCH', `maskingrules(${maskingruleid})`, { regularexpression, maskedcharacter }, 204);
    await org.call('PATCH', `fieldsecurityprofiles(${PROFILE})`, { description }, 204);
    const { other, again } = await roundTrip(t, org);
    const rule = await ruleOf(other);
    assert.deepEqual([rule.regularexpression, rule.maskedcharacter], [regularexpression, maskedcharacter]);
    assert.equal((await other.call('GET', `fieldsecurityprofiles(${PROFILE})`)).description, description);
    assert.ok(textsOf(again)[RULE_FILE].includes(`<regularexpression>${regularexpression}</regularexpression>`));
    // Without its spaces it is another expression.
    const changed = {
      regularexpression: `${regularexpression.trim()}x`,
      maskedcharacter: maskedcharacter.trim() || '*',
    };
    await other.call('PATCH', `maskingrules(${rule.maskingruleid})`, changed, 204);
    const third = await ruleOf((await roundTrip(t, other)).other);
    assert.deepEqual(
      [third.regularexpression, third.maskedcharacter],
      [changed.regularexpression, changed.maskedcharacter],
    );
  }
});

// @test-kind unproven: how Dataverse reads an empty label of a masking rule is not recorded; the import gives what the export wrote
test('an emptied display name of a masking rule stays empty, and one that the file does not have is its name', async (t) => {
  const org = await organization(t);
  await org.importZip(zip('Tools', { files: MASKING }));
  const { maskingruleid, displayname } = await ruleOf(org);
  assert.equal(displayname, 'x_Digits');
  const emptied = { displayname: null, description: null };
  await org.call('PATCH', `maskingrules(${maskingruleid})`, emptied, 204);
  const { other, again } = await roundTrip(t, org);
  const rule = await ruleOf(other);
  assert.deepEqual([rule.displayname, rule.description], [null, null]);
  assert.match(textsOf(again)[RULE_FILE], /<displayname default="">/);
});

// @test-kind contract: the guide's rule of a start (Solution roles and profiles): a start takes from a source only the parts that the source changed since the last start. Dataverse has no sources
test('what an import wrote over a source stays at a start, until the source changes that part', async (t) => {
  const customizations = ({ levels = { Read: 'Global' }, description, update = 4 } = {}) => ({
    'Other/Customizations.xml': `<ImportExportXml><Roles>${roleXml(levels, { description })}</Roles>${profileXml(update)}</ImportExportXml>`,
  });
  const expression = (text, character = '*') => ({
    [RULE_FILE]: MASKING[RULE_FILE].replace('[0-9]', text).replace('>*<', `>${character}<`),
  });
  const org = await organization(t, { Contoso: { ...FOLDER, ...MASKING, ...customizations() } });
  const { call, importZip, restart, write } = org;
  const state = async () => {
    const { regularexpression, maskedcharacter } = await ruleOf(org);
    const { description } = await call('GET', `roles(${ROLE})`);
    return { ...(await org.access()), description, rule: [regularexpression, maskedcharacter] };
  };
  const source = { role: { Read: 'Global' }, update: 4, description: null, rule: ['[0-9]', '*'] };
  assert.deepEqual(await state(), source);
  const role = roleXml({ Read: 'Basic', Write: 'Basic' }, { description: 'Imported' });
  await importZip(zip('Tools', { role, update: 0, files: { ...MASKING, ...expression('[A-Z]', '#') } }));
  const imported = {
    ...{ role: { Read: 'Basic', Write: 'Basic' }, update: 0 },
    ...{ description: 'Imported', rule: ['[A-Z]', '#'] },
  };
  assert.deepEqual(await state(), imported);
  for (let start = 0; start < 2; start++) {
    await restart();
    assert.deepEqual(await state(), imported);
  }
  // One part of each.
  await write('Contoso', { ...customizations({ description: 'Source' }), ...expression('[0-9]', '-') });
  await restart();
  const changed = { ...imported, description: 'Source', rule: ['[A-Z]', '-'] };
  assert.deepEqual(await state(), changed);
  const all = { levels: { Read: 'Deep' }, description: 'Source', update: 4 };
  await write('Contoso', { ...customizations(all), ...expression('[a-z]', '-') });
  await restart();
  assert.deepEqual(await state(), { ...changed, role: { Read: 'Deep' }, rule: ['[a-z]', '-'] });
  // The permissions of the profile come back once the source changes them.
  await write('Contoso', customizations({ ...all, update: 0 }));
  await restart();
  await write('Contoso', customizations(all));
  await restart();
  assert.equal((await state()).update, 4);
});

// @test-kind contract: Paqvilo's own cost of an import: the privilege rows of the organization are read a fixed number of times, however many roles the Solution has. Counted, never timed.
test('an import and an export of many roles read the privileges of the organization a fixed number of times', async (t) => {
  const org = id('c0');
  const reads = async (roles) => {
    const store = await new DataStore().init();
    t.after(() => store.close());
    const { tables } = store.state;
    store.state.dataverse ??= {};
    tables.businessunit = [{ businessunitid: uuidV5(org, 'businessunit:root'), name: 'Contoso' }];
    tables.privilege = ['Read', 'Write'].map((name) => ({ privilegeid: uuidV5(org, name), name: `prv${name}xx_box` }));
    const names = Array.from({ length: roles }, (_, index) => `x Clerk ${index}`);
    const definition = (depth) => ({
      securityRoles: names.map((name) => ({
        ...{ id: uuidV5(org, name), name },
        privileges: tables.privilege.map((privilege) => ({ name: privilege.name, depth })),
      })),
    });
    importSolutionSecurity(store, org, definition('Basic'));
    // Rows of another role, which no import changes.
    let count = 0;
    const roleid = { id: id('c9'), logical_name: 'role', name: 'x Other' };
    for (const [index, { privilegeid }] of tables.privilege.entries())
      tables.roleprivileges.push(
        Object.defineProperty(
          { roleprivilegeid: id(`d${index}`), privilegeid: { id: privilegeid }, privilegedepthmask: 1 },
          'roleid',
          { enumerable: true, get: () => (count++, roleid) },
        ),
      );
    importSolutionSecurity(store, org, definition('Global'), { solutionId: org });
    tables.solutioncomponent = tables.role.map((role) => ({
      ...{ solutionid: org, componenttype: 20, objectid: role.roleid },
    }));
    const root = { name: 'ImportExportXml', attrs: {}, children: [], text: '' };
    writePresentSecurity(root, store.state, org);
    const [list] = root.children;
    assert.equal(list.children.length, roles);
    assert.equal(tables.roleprivileges.length, 2 * roles + 2);
    return count;
  };
  assert.equal(await reads(12), await reads(3));
});

// @test-kind contract: a role or profile is its id (the import keeps it), so two of one name with ids that differ are two components
test('two roles of one name with different ids stay two and are reported', async (t) => {
  const other = id('b3');
  const levels = { Contoso: { Read: 'Global' }, Fabrikam: { Write: 'Basic' } };
  const file = (name, roleid) => ({
    ...FOLDER,
    'Other/Customizations.xml': `<ImportExportXml><Roles>${roleXml(levels[name], { id: roleid })}</Roles></ImportExportXml>`,
  });
  const org = await organization(t, { Contoso: file('Contoso', ROLE), Fabrikam: file('Fabrikam', other) });
  const privileges = async (roleid) => {
    const { RolePrivileges } = await org.call('GET', `RetrieveRolePrivilegesRole(RoleId=${roleid})`);
    return RolePrivileges.map((item) => `${item.PrivilegeName.slice(3, -6)} ${item.Depth}`);
  };
  const conflicts = () =>
    org
      .sim()
      .store.state.dataverse.securityDiagnostics.filter(({ code }) => code === 'SOLUTION_SECURITY_NAME_CONFLICT')
      .map(({ role, profile, ids }) => [role ?? profile, [...ids].sort()]);
  assert.deepEqual([await privileges(ROLE), await privileges(other)], [['Read Global'], ['Write Basic']]);
  assert.deepEqual(
    [await org.holders(ROLE), await org.holders(other)],
    [
      ['Contoso', 'Default'],
      ['Default', 'Fabrikam'],
    ],
  );
  assert.deepEqual(conflicts(), [['x Clerk', [ROLE, other]]]);
  // An import adds a third one and names all; one with a name of its own is no conflict.
  await org.importZip(zip('Tools', { role: roleXml({ Read: 'Local' }, { id: id('b4') }) }));
  assert.deepEqual(conflicts(), [['x Clerk', [ROLE, other, id('b4')]]]);
  await org.importZip(zip('Tools', { role: roleXml({ Read: 'Local' }, { id: id('b5'), name: 'x Officer' }) }));
  assert.deepEqual(conflicts(), []);
});

// @test-kind contract: a definition without an id is the one of its name, as in files of earlier versions
test('definitions match by id where both have one, and else by name', () => {
  const role = (layer, name, roleid) =>
    inventoryRecord({ component: 'role', id: roleid, name, solution: `S${layer}`, layer, privileges: [] });
  const roles = (...records) =>
    securityDefinitions(records).securityRoles.map(({ id: roleid, name, solution, solutions = [solution] }) => [
      ...[roleid, name, solutions.join()],
    ]);
  assert.deepEqual(roles(role(0, 'x Clerk', ROLE), role(1, 'X clerk', PROFILE)), [
    [ROLE, 'x Clerk', 'S0'],
    [PROFILE, 'X clerk', 'S1'],
  ]);
  assert.deepEqual(roles(role(0, 'x Clerk', ROLE), role(1, 'x Clerk', PROFILE), role(2, 'x Chief', ROLE)), [
    [PROFILE, 'x Clerk', 'S1'],
    [ROLE, 'x Chief', 'S0,S2'],
  ]);
  assert.deepEqual(roles(role(0, 'x Clerk', null), role(1, 'x Clerk', ROLE)), [[ROLE, 'x Clerk', 'S0,S1']]);
  assert.deepEqual(roles(role(0, 'x Clerk', ROLE), role(1, 'x Clerk', PROFILE), role(2, 'x Clerk', null)), [
    [PROFILE, 'x Clerk', 'S1'],
    [ROLE, 'x Clerk', 'S0,S2'],
  ]);
});

const definitions = ({ role = roleXml({ Read: 'Global' }), update = 4 } = {}) => ({
  'Other/Customizations.xml': `<ImportExportXml><Roles>${role}</Roles>${profileXml(update)}</ImportExportXml>`,
});
const digitsRule = (expression) => ({ [RULE_FILE]: MASKING[RULE_FILE].replace('[0-9]', expression) });
/** What a role, a profile and a masking rule give now. */
const given = async (org) => ({ ...(await org.access()), rule: (await ruleOf(org)).regularexpression });

// @test-kind contract: the guide's rule of a start (Solution roles and profiles): a role, profile or rule that is not changed takes what the source changed. Dataverse has no sources
test('a role, profile or rule whose change is taken back gets what the source said meanwhile', async (t) => {
  const wide = { Read: 'Global', Write: 'Global' };
  const org = await organization(t, {
    Contoso: { ...FOLDER, ...MASKING, ...definitions({ role: roleXml(wide) }) },
  });
  const { call, restart, write, list } = org;
  const { maskingruleid } = await ruleOf(org);
  const [permission] = await list('fieldpermissions?$select=fieldpermissionid');
  const [read, writes] = await Promise.all(
    ['Read', 'Write'].map(
      async (right) => (await list(`privileges?$filter=name eq 'prv${right}xx_box'`))[0].privilegeid,
    ),
  );
  const change = async ({ levels, update, expression }) => {
    const Privileges = Object.entries(levels).map(([right, Depth]) => ({
      ...{ Depth, PrivilegeId: right === 'Read' ? read : writes },
      BusinessUnitId: '00000000-0000-0000-0000-000000000000',
    }));
    await call('POST', `roles(${ROLE})/Microsoft.Dynamics.CRM.ReplacePrivilegesRole`, { Privileges }, 204);
    await call('PATCH', `fieldpermissions(${permission.fieldpermissionid})`, { canupdate: update }, 204);
    await call('PATCH', `maskingrules(${maskingruleid})`, { regularexpression: expression }, 204);
  };
  await change({ levels: { Read: 'Basic' }, update: 0, expression: '7' });
  await write('Contoso', { ...definitions({ update: 0 }), ...digitsRule('[0-9A-Z]') });
  await restart();
  assert.deepEqual(await given(org), { role: { Read: 'Basic' }, update: 0, rule: '7' }, 'the change stays');
  await change({ levels: wide, update: 4, expression: '[0-9]' });
  await restart();
  assert.deepEqual(await given(org), { role: { Read: 'Global' }, update: 0, rule: '[0-9A-Z]' });
});

// @test-kind contract: Paqvilo's own reset (docs/state-storage.md) makes the state of a new start, so nothing of an import is left in it
test('a reset forgets the layers of the imports it removes', async (t) => {
  const source = { ...FOLDER, ...MASKING, ...definitions({ role: roleXml({ Read: 'Basic' }), update: 0 }) };
  const view = (name) =>
    `<ImportExportXml><Entities>${TABLE.replace(
      '</EntityInfo>',
      `</EntityInfo><SavedQueries><savedqueries><savedquery><savedqueryid>{${id('d1')}}</savedqueryid><querytype>0</querytype><fetchxml><fetch><entity name="xx_box"><attribute name="xx_name" /></entity></fetch></fetchxml><layoutxml><grid name="resultset"><row name="result" id="xx_boxid"><cell name="xx_name" width="100" /></row></grid></layoutxml><LocalizedNames><LocalizedName description="${name}" languagecode="1033" /></LocalizedNames></savedquery></savedqueries></SavedQueries>`,
    )}</Entities></ImportExportXml>`;
  const views = { 'Other/Solution.xml': manifest('Views'), 'Other/Customizations.xml': view('Source') };
  const org = await organization(t, { Contoso: source, Views: views }, { portal: true });
  const { call, importZip, restart, sim } = org;
  const viewName = async () => (await call('GET', `savedqueries(${id('d1')})?$select=name`)).name;
  const privileges = async () => {
    const { RolePrivileges } = await call('GET', `RetrieveRolePrivilegesRole(RoleId=${ROLE})`);
    return RolePrivileges.map(({ PrivilegeName }) => PrivilegeName).sort();
  };
  const started = { role: { Read: 'Basic' }, update: 0, rule: '[0-9]' };
  assert.deepEqual([await given(org), await viewName(), await privileges()], [started, 'Source', ['prvReadxx_box']]);
  const wide = { role: { Read: 'Global', Write: 'Global' }, managed: 1, files: { ...MASKING, ...digitsRule('7') } };
  await importZip(zip('Top', wide));
  const viewZip = zipOf(
    Object.entries({ 'solution.xml': manifest('Boxes'), 'customizations.xml': view('Imported') }).map(
      ([name, text]) => ({ name, data: Buffer.from(text) }),
    ),
  );
  await importZip(viewZip, true);
  assert.deepEqual([(await org.access()).role, await viewName()], [wide.role, 'Imported']);

  const { url, csrf } = sim();
  const reset = await fetch(`${url}/_sim/api/reset`, { method: 'POST', headers: { 'x-sim-csrf': csrf } });
  assert.equal(reset.status, 200, await reset.text());
  const isStarted = async () =>
    assert.deepEqual([await given(org), await viewName(), await privileges()], [started, 'Source', ['prvReadxx_box']]);
  await isStarted();
  // The uninstall of a later import does not bring back what the reset removed.
  await importZip(zip('Other', { role: { Read: 'Local' }, managed: 1 }));
  await org.deleteSolution('Other');
  await restart();
  await isStarted();
});

// @test-kind contract: the guide (Solution roles and profiles): uninstalling the last solution that carries a role, profile or masking rule removes it with what it gives. Dataverse has no sources
test('the uninstall of a managed Solution source takes its roles, profiles and masking rules along', async (t) => {
  const managed = (name, levels, update) => ({
    ...MASKING,
    ...definitions({ role: roleXml(levels), update }),
    'Other/Solution.xml': manifest(name, 1),
  });
  for (const remove of ['uninstall', 'deleteSolution']) {
    const org = await organization(t, { Contoso: FOLDER, Secured: managed('Secured', { Read: 'Global' }, 4) });
    await assign(org);
    await org[remove]('Secured');
    const left = async () => {
      await org.call('GET', `roles(${ROLE})`, undefined, 404);
      await org.call('GET', `fieldsecurityprofiles(${PROFILE})`, undefined, 404);
      const { maskingrule, attributemaskingrule, fieldpermission, systemuserprofiles } = counts(org);
      const held = org.rows('systemuserroles').filter((row) => (row.roleid?.id ?? row.roleid) === ROLE);
      assert.deepEqual(
        [maskingrule, attributemaskingrule, fieldpermission, systemuserprofiles, held.length],
        [0, 0, 0, 0, 0],
        remove,
      );
    };
    await left();
    await org.restart();
    await left();
  }
  // The layer of another source below it takes effect again.
  const both = await organization(t, {
    Contoso: FOLDER,
    Base: managed('Base', { Read: 'Basic' }, 0),
    Secured: managed('Secured', { Read: 'Global' }, 4),
  });
  await both.uninstall('Secured');
  const base = { role: { Read: 'Basic' }, update: 0, rule: '[0-9]' };
  assert.deepEqual(await given(both), base);
  await both.restart();
  assert.deepEqual(await given(both), base);
});

// @test-kind contract: the guide's rule of a start (Solution roles and profiles) holds for a reload too. Dataverse has no sources
test('a reload applies the changed roles, profiles and masking rules of a source', async (t) => {
  for (const portal of [true, false]) {
    const source = { ...FOLDER, ...MASKING, ...definitions({ role: roleXml({ Read: 'Global', Write: 'Global' }) }) };
    const org = await organization(t, { Contoso: source }, { portal });
    const { call, write, sim, list } = org;
    // A privilege that a person took from a built-in role stays out until a start.
    const [basic] = await list("roles?$filter=name eq 'Basic User'&$select=roleid");
    const [{ privilegeid }] = await list("privileges?$filter=name eq 'prvReadxx_box'");
    const taken = { Privilege: { privilegeid } };
    await call('POST', `roles(${basic.roleid})/Microsoft.Dynamics.CRM.RemovePrivilegeRole`, taken, 204);
    const VAN = TABLE.replaceAll('xx_box', 'xx_van').replaceAll('xx_vanes', 'xx_vans');
    const added = `<Role id="{${id('b7')}}" name="x Driver"><RolePrivileges><RolePrivilege name="prvReadxx_van" level="Local" /></RolePrivileges></Role>`;
    await write('Contoso', {
      ...definitions({ role: roleXml({ Read: 'Basic' }) + added, update: 0 }),
      ...digitsRule('[0-9A-Z]'),
      'Entities/xx_van/Entity.xml': VAN,
    });
    await sim().reload();
    assert.deepEqual(await given(org), { role: { Read: 'Basic' }, update: 0, rule: '[0-9A-Z]' });
    const granted = async (roleid) =>
      (await call('GET', `RetrieveRolePrivilegesRole(RoleId=${roleid})`)).RolePrivileges;
    assert.deepEqual(
      (await granted(id('b7'))).map(({ PrivilegeName, Depth }) => [PrivilegeName, Depth]),
      [['prvReadxx_van', 'Local']],
    );
    assert.ok(!(await granted(basic.roleid)).some((item) => item.PrivilegeId === privilegeid));
    // A change of a person stays, as at a start.
    await call('PATCH', `roles(${ROLE})`, { description: 'Changed' }, 204);
    await write('Contoso', definitions({ role: roleXml({ Read: 'Deep' }), update: 4 }));
    await sim().reload();
    assert.deepEqual((await org.access()).role, { Read: 'Basic' });
    assert.equal((await org.access()).update, 4);
  }
});

// @test-kind contract: an export and its import into another organization give the same masking rules, whatever characters their names have
test('a masking rule whose name cannot be a folder stays through two exports', async (t) => {
  const org = await organization(t);
  await org.importZip(zip('Tools', { role: { Read: 'Global' } }));
  const IN_TOOLS = { 'MSCRM.SolutionUniqueName': 'Tools' };
  const rule = { maskingruleid: id('e1'), name: 'x_Card/IBAN: old', regularexpression: '[0-9]', maskedcharacter: '#' };
  await org.call('POST', 'maskingrules', rule, 204, IN_TOOLS);
  const link = { uniquename: 'xx_box_text', entityname: 'xx_box', attributelogicalname: 'xx_text' };
  const bind = { 'MaskingRuleId@odata.bind': `/maskingrules(${id('e1')})` };
  await org.call('POST', 'attributemaskingrules', { ...link, ...bind }, 204, IN_TOOLS);
  const maskingFiles = (archive) =>
    Object.keys(textsOf(archive))
      .filter((name) => name.startsWith('maskingrules/'))
      .sort();
  let archive = await zipFrom(org, 'Tools');
  assert.equal(maskingFiles(archive).length, 2);
  for (let round = 0; round < 2; round++) {
    const other = await organization(t);
    await other.importZip(archive);
    const [imported] = await other.list('maskingrules');
    assert.deepEqual([imported.name, imported.regularexpression], [rule.name, '[0-9]']);
    const [column] = await other.list('attributemaskingrules');
    assert.equal(column._maskingruleid_value, imported.maskingruleid, 'the column names the rule');
    archive = await zipFrom(other, 'Tools');
    assert.deepEqual(maskingFiles(archive), [
      'maskingrules/x_Card_IBAN_ old/attributemaskingrules/xx_box_text/attributemaskingrule.xml',
      'maskingrules/x_Card_IBAN_ old/maskingrule.xml',
    ]);
  }
});
