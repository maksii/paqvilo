// @test-kind unproven: the checks in this file exercise solution security import with local fixtures; no native capture establishes the behaviour they assert.
// Solution security roles and field security profiles become rows of the security tables; a managed import replaces a
// custom role's privileges.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { createPrincipals, ensureSecurityModel, importSolutionSecurity } from '../lib/dataverse-security.mjs';
import { readSolutionZip } from '../lib/solution-documents.mjs';
import { scanSolutionSources, buildSolutionSchema } from '../lib/solution-schema.mjs';
import { securityDefinitions, inventoryEntry } from '../lib/solution-inventory.mjs';
import { zipOf } from '../lib/zip-writer.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

// ImportSolution's non-nullable value parameters are required by the Web API parameter reader (live operations-actions
// ImportSolution.empty lists OverwriteUnmanagedCustomizations, PublishWorkflows, CustomizationFile and ImportJobId).
const importFlags = () => ({
  OverwriteUnmanagedCustomizations: false,
  PublishWorkflows: false,
  ImportJobId: randomUUID(),
});

const ROLE = '77777777-7777-4777-8777-777777777781';
const FSP = '77777777-7777-4777-8777-777777777782';
const USER_OID = '77777777-7777-4777-8777-777777777783';
const ORGANIZATION = '77777777-7777-4777-8777-777777777790';
const APP = '55555555-5555-4555-8555-555555555555';
const roleXml = (privileges) =>
  `<Role id="{${ROLE}}" name="Fx Clerk"><RolePrivileges>${privileges.map(([name, level]) => `<RolePrivilege name="${name}" level="${level}" />`).join('')}</RolePrivileges></Role>`;
const profileXml = `<FieldSecurityProfiles><FieldSecurityProfile fieldsecurityprofileid="{${FSP}}" name="Fx Secret Readers"><FieldPermissions><FieldPermission entityname="fx_item" attributelogicalname="fx_secret" canread="4" cancreate="0" canupdate="0" /></FieldPermissions></FieldSecurityProfile></FieldSecurityProfiles>`;
const entityXml =
  '<Entity><Name>fx_item</Name><EntityInfo><entity Name="fx_item"><EntitySetName>fx_items</EntitySetName><PrimaryIdAttribute>fx_itemid</PrimaryIdAttribute><PrimaryNameAttribute>fx_name</PrimaryNameAttribute><attributes><attribute PhysicalName="fx_itemid"><Name>fx_itemid</Name><Type>primarykey</Type></attribute><attribute PhysicalName="fx_name"><Name>fx_name</Name><Type>nvarchar</Type></attribute><attribute PhysicalName="fx_secret"><Name>fx_secret</Name><Type>nvarchar</Type><IsSecured>1</IsSecured></attribute></attributes></entity></EntityInfo></Entity>';

async function layer(root, name, files) {
  const dir = path.join(root, name);
  const all = {
    'Other/Solution.xml': `<ImportExportXml><SolutionManifest><UniqueName>${name}</UniqueName><Version>1.0.0.0</Version><Managed>0</Managed></SolutionManifest></ImportExportXml>`,
    ...files,
  };
  for (const [relative, content] of Object.entries(all)) {
    await fs.mkdir(path.dirname(path.join(dir, relative)), { recursive: true });
    await fs.writeFile(path.join(dir, relative), content);
  }
  return dir;
}

// The schema the organization seeds from: the Solution tables plus the security definitions of the inventory.
async function sourceSchema(t, layers) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'solution-security-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dirs = [];
  for (const [name, files] of layers) dirs.push(await layer(root, name, files));
  const scan = await scanSolutionSources(dirs, { order: 'explicit' });
  return { ...buildSolutionSchema(scan), ...securityDefinitions(scan.inventory) };
}

// Privilege names compare case-insensitively (the noun's case comes from the table's schema name).
const depths = (map) => new Map([...map].map(([name, depth]) => [name.toLowerCase(), depth]));

async function seeded(schema) {
  const store = await new DataStore({ state: emptyState() }).init();
  const settings = dataverseSettings({
    enabled: true,
    organizationId: ORGANIZATION,
    tenantId: '77777777-7777-4777-8777-777777777791',
    users: [{ domainname: 'clerk@example.test', objectId: USER_OID, fullname: 'Clerk', roles: ['Fx Clerk'] }],
  });
  await ensureSecurityModel(store, settings, { schema });
  const principals = createPrincipals(store, { organizationId: settings.organizationId, schema });
  return { store, user: principals.byObjectId(USER_OID), principals };
}

test('role and profile files are read into privileges and permissions, and stay behaviour-level only when read', () => {
  const [role] = inventoryEntry('Roles/Fx Clerk.xml', {
    text: roleXml([
      ['prvReadfx_item', 'Global'],
      ['prvCreatefx_item', 'Basic'],
    ]),
    component: 'role',
    componentName: 'Fx Clerk',
  });
  assert.deepEqual(
    [role.level, role.reason, role.id, role.privileges],
    [
      'behaviour',
      null,
      ROLE,
      [
        { name: 'prvReadfx_item', depth: 'Global' },
        { name: 'prvCreatefx_item', depth: 'Basic' },
      ],
    ],
  );
  // A YAML role is read (security roles are stored as XML internally and converted to YAML); only an unreadable file
  // stays inventory.
  const [unread] = inventoryEntry('Roles/Fx Clerk.yml', {
    text: 'name: [unclosed',
    component: 'role',
    componentName: 'Fx Clerk',
  });
  assert.deepEqual([unread.level, unread.reason], ['inventory', 'ROLE_NOT_IMPORTED']);
});

test('a YAML role and field security profile import the same privileges and permissions as their XML form', () => {
  const roleYaml = `Role:\n  '@id': '{${ROLE}}'\n  '@name': Fx Clerk\n  RolePrivileges:\n    RolePrivilege:\n      - '@name': prvReadfx_item\n        '@level': Global\n      - '@name': prvCreatefx_item\n        '@level': Basic\n`;
  const profileYaml = `FieldSecurityProfile:\n  '@fieldsecurityprofileid': '{${FSP}}'\n  '@name': Fx Secret Readers\n  FieldPermissions:\n    FieldPermission:\n      - '@entityname': fx_item\n        '@attributelogicalname': fx_secret\n        '@canread': '4'\n        '@cancreate': '0'\n        '@canupdate': '0'\n`;
  const facts = (file, text, component, componentName) =>
    securityDefinitions(inventoryEntry(file, { text, component, componentName }));
  assert.deepEqual(
    facts('roles/Fx Clerk.yml', roleYaml, 'role', 'Fx Clerk'),
    facts(
      'Roles/Fx Clerk.xml',
      roleXml([
        ['prvReadfx_item', 'Global'],
        ['prvCreatefx_item', 'Basic'],
      ]),
      'role',
      'Fx Clerk',
    ),
  );
  const yamlProfile = facts(
    'fieldsecurityprofiles/Fx Secret Readers.yml',
    profileYaml,
    'fieldsecurityprofile',
    'Fx Secret Readers',
  );
  assert.deepEqual(
    yamlProfile,
    facts('FieldSecurityProfiles/Fx Secret Readers.xml', profileXml, 'fieldsecurityprofile', 'Fx Secret Readers'),
  );
  assert.equal(yamlProfile.fieldSecurityProfiles[0].permissions.length, 1);
});

test('a configured user holds a Solution role with its privileges and Solution id; the profile and its permissions are rows', async (t) => {
  const schema = await sourceSchema(t, [
    [
      'InventedSecurity',
      {
        'Entities/fx_item/Entity.xml': entityXml,
        'Roles/Fx Clerk.xml': roleXml([
          ['prvReadfx_item', 'Global'],
          ['prvCreatefx_item', 'Basic'],
          ['prvReadfx_missing', 'Global'],
        ]),
        'Other/Customizations.xml': `<ImportExportXml><Entities /><Roles />${profileXml}</ImportExportXml>`,
      },
    ],
  ]);
  const { store, user, principals } = await seeded(schema);
  assert.ok(store.state.tables.role.some((row) => row.roleid === ROLE && row.name === 'Fx Clerk'));
  assert.deepEqual(
    principals.roles(user).map((role) => role.name),
    ['Fx Clerk'],
  );
  const privileges = depths(principals.privileges(user));
  assert.equal(privileges.get('prvreadfx_item'), 8);
  assert.equal(privileges.get('prvcreatefx_item'), 1);
  assert.equal(privileges.has('prvwritefx_item'), false);
  // An unknown privilege name is reported and not granted.
  assert.deepEqual(
    store.state.dataverse.securityDiagnostics.map((d) => [d.code, d.privilege]),
    [['SOLUTION_ROLE_PRIVILEGE_UNKNOWN', 'prvReadfx_missing']],
  );
  assert.ok(
    store.state.tables.fieldsecurityprofile.some(
      (row) => row.fieldsecurityprofileid === FSP && row.name === 'Fx Secret Readers',
    ),
  );
  assert.deepEqual(
    store.state.tables.fieldpermission
      .filter((row) => row.fieldsecurityprofileid.id === FSP)
      .map((row) => [row.entityname, row.attributelogicalname, row.canread, row.canupdate]),
    [['fx_item', 'fx_secret', 4, 0]],
  );
});

// The state that a start keeps, opened by the next start of the same sources.
async function restarted(store, schema) {
  const again = await new DataStore({ state: store.snapshot() }).init();
  await ensureSecurityModel(again, dataverseSettings({ enabled: true, organizationId: ORGANIZATION }), { schema });
  return again;
}
const clerkGrants = (store) =>
  store
    .tableRows('roleprivileges')
    .filter((row) => row.roleid.id === ROLE)
    .map((row) => [row.privilegeid.name.toLowerCase(), row.privilegedepthmask]);

// @test-kind contract: a role has one row of a privilege, whose id follows from both, so a start can open the state it wrote
test('a privilege that a role file lists twice is one row, and the next start opens the state', async (t) => {
  const privileges = [
    ['prvReadfx_item', 'Global'],
    ['prvCreatefx_item', 'Basic'],
    ['PRVREADFX_ITEM', 'Global'],
  ];
  const files = { 'Entities/fx_item/Entity.xml': entityXml, 'Roles/Fx Clerk.xml': roleXml(privileges) };
  const schema = await sourceSchema(t, [['base', files]]);
  const { store } = await seeded(schema);
  const expected = [
    ['prvreadfx_item', 8],
    ['prvcreatefx_item', 1],
  ];
  assert.deepEqual(clerkGrants(store), expected);
  assert.deepEqual(clerkGrants(await restarted(store, schema)), expected);
});

// @test-kind contract: what Dataverse does with such a file is not recorded, so Mirage refuses it and says what to correct
test('a role file that lists one privilege at two depths is refused with the role, the privilege and the depths', async (t) => {
  for (const levels of [
    ['Basic', 'Deep', 'Basic'],
    ['Deep', 'Basic'],
  ]) {
    const privileges = levels.map((level) => ['prvReadfx_item', level]);
    const files = { 'Entities/fx_item/Entity.xml': entityXml, 'Roles/Fx Clerk.xml': roleXml(privileges) };
    const schema = await sourceSchema(t, [['base', files]]);
    const depths = [...new Set(levels)].join(', ');
    await assert.rejects(seeded(schema), (error) => {
      assert.deepEqual([error.status, error.code], [409, 'SecuritySeedIdentityConflict']);
      assert.match(
        error.message,
        new RegExp(`^Role Fx Clerk has the privilege prvReadfx_item at different depths: ${depths}\\.`, 'i'),
      );
      assert.match(error.message, /Correct the role file/);
      return true;
    });
  }
});

// Imports the security of a schema into an organization that runs, as ImportSolution does.
const importedInto = (store, schema) =>
  store.transact(() => importSolutionSecurity(store, ORGANIZATION, schema, { solutionId: randomUUID() }));

// @test-kind contract: an import follows the rule of a start, also where the two lines spell the privilege differently
test('an import of a role with two spellings of one privilege at two depths is refused and leaves the role as it was', async (t) => {
  const roleSchema = (privileges) =>
    sourceSchema(t, [
      ['base', { 'Entities/fx_item/Entity.xml': entityXml, 'Roles/Fx Clerk.xml': roleXml(privileges) }],
    ]);
  const { store } = await seeded(await roleSchema([['prvCreatefx_item', 'Basic']]));
  const conflicting = await roleSchema([
    ['prvReadfx_item', 'Basic'],
    ['PRVREADFX_ITEM', 'Global'],
  ]);
  await assert.rejects(importedInto(store, conflicting), {
    status: 409,
    code: 'SecuritySeedIdentityConflict',
    message: /^Role Fx Clerk has the privilege prvReadfx_item at different depths: Basic, Global\./i,
  });
  assert.deepEqual(clerkGrants(store), [['prvcreatefx_item', 1]]);
});

const PERMISSION = '77777777-7777-4777-8777-777777777784';
const OTHER_PERMISSION = '77777777-7777-4777-8777-777777777786';
const permissionXml = (entity, attribute, canread, id = `{${PERMISSION}}`) =>
  `<FieldPermission ${id && `fieldpermissionid="${id}"`} entityname="${entity}" attributelogicalname="${attribute}" canread="${canread}" cancreate="0" canupdate="0" />`;
const profileSchema = (t, permissions) => {
  const [before, after] = profileXml.split(/<FieldPermission .*\/>/);
  const files = {
    'Entities/fx_item/Entity.xml': entityXml,
    'Roles/Fx Clerk.xml': roleXml([]),
    'FieldSecurityProfiles/Fx Secret Readers.xml': before + permissions.join('') + after,
  };
  return sourceSchema(t, [['base', files]]);
};
const profilePermissions = (store) =>
  store
    .tableRows('fieldpermission')
    .filter((row) => row.fieldsecurityprofileid.id === FSP)
    .map((row) => [row.entityname, row.attributelogicalname, row.canread]);

// @test-kind contract: a column security profile follows the rule of a role file: the same permission again is one row
test('a permission that a profile file lists twice is one row, and the next start keeps it', async (t) => {
  for (const ids of [
    [`{${PERMISSION}}`, PERMISSION.toUpperCase()],
    ['', ''],
  ]) {
    const schema = await profileSchema(t, [
      permissionXml('fx_item', 'fx_secret', 4, ids[0]),
      permissionXml('fx_item', 'fx_name', 4, '{77777777-7777-4777-8777-777777777785}'),
      permissionXml('FX_ITEM', 'FX_SECRET', 4, ids[1]),
    ]);
    const { store } = await seeded(schema);
    const expected = [
      ['fx_item', 'fx_secret', 4],
      ['fx_item', 'fx_name', 4],
    ];
    assert.deepEqual(profilePermissions(store), expected);
    assert.deepEqual(profilePermissions(await restarted(store, schema)), expected);
  }
});

// @test-kind contract: a column security profile follows the rule of a role file: one identity with two contents is refused with what to correct
test('a profile file that lists one permission with two contents is refused with the profile, the permission and the columns', async (t) => {
  for (const [other, canread] of [
    ['fx_name', 4],
    ['fx_secret', 0],
  ]) {
    const schema = await profileSchema(t, [
      permissionXml('fx_item', 'fx_secret', 4),
      permissionXml('fx_item', other, canread),
    ]);
    await assert.rejects(seeded(schema), (error) => {
      assert.deepEqual([error.status, error.code], [409, 'SecuritySeedIdentityConflict']);
      assert.ok(
        error.message.startsWith(
          `Column security profile Fx Secret Readers lists the permission ${PERMISSION} more than once with different content: for fx_item.fx_secret and for fx_item.${other}.`,
        ),
        error.message,
      );
      assert.match(error.message, /Correct the profile file/);
      return true;
    });
  }
});

// @test-kind contract: access and the export go by the column, so two IDs with equal rights are one permission stated twice
test('two permission IDs for one column with equal rights are one row with the first ID, and the next start keeps it', async (t) => {
  const schema = await profileSchema(t, [
    permissionXml('fx_item', 'fx_secret', 4),
    permissionXml('FX_ITEM', 'FX_SECRET', 4, OTHER_PERMISSION),
    permissionXml('fx_item', 'fx_name', 4, ''),
  ]);
  const { store } = await seeded(schema);
  for (const opened of [store, await restarted(store, schema)]) {
    assert.deepEqual(profilePermissions(opened), [
      ['fx_item', 'fx_secret', 4],
      ['fx_item', 'fx_name', 4],
    ]);
    const [{ fieldpermissionid }] = opened.tableRows('fieldpermission');
    assert.equal(fieldpermissionid, PERMISSION);
  }
});

// @test-kind contract: a profile that gives one column two sets of rights contradicts itself, like a role with one privilege at two depths
test('two permission IDs for one column with different rights are refused with the profile, the column and both IDs', async (t) => {
  const conflicting = await profileSchema(t, [
    permissionXml('fx_item', 'fx_secret', 4),
    permissionXml('fx_item', 'fx_secret', 0, OTHER_PERMISSION),
  ]);
  const refusal = {
    status: 409,
    code: 'SecuritySeedIdentityConflict',
    message: `Column security profile Fx Secret Readers has two permissions with different rights for the column fx_item.fx_secret: ${PERMISSION} and ${OTHER_PERMISSION}. A profile has one permission for a column. Correct the profile file.`,
  };
  await assert.rejects(seeded(conflicting), refusal);
  const { store } = await seeded(await profileSchema(t, [permissionXml('fx_item', 'fx_name', 4)]));
  await assert.rejects(importedInto(store, conflicting), refusal);
  assert.deepEqual(profilePermissions(store), [['fx_item', 'fx_name', 4]]);
});

// @test-kind contract: a kept state is refused for the sources for which a new one is, also where a person's change keeps the definition from being applied
test('a contradiction that the sources get later is refused although a person changed the role or the profile', async (t) => {
  const securitySchema = (privileges, permissions) => {
    const [before, after] = profileXml.split(/<FieldPermission .*\/>/);
    const files = {
      'Entities/fx_item/Entity.xml': entityXml,
      'Roles/Fx Clerk.xml': roleXml(privileges),
      'FieldSecurityProfiles/Fx Secret Readers.xml': before + permissions.join('') + after,
    };
    return sourceSchema(t, [['base', files]]);
  };
  const grant = ['prvReadfx_item', 'Basic'];
  const permission = permissionXml('fx_item', 'fx_secret', 4);
  const { store } = await seeded(await securitySchema([grant], [permission]));
  await store.transact(() => {
    const { roleprivileges, fieldpermission } = store.state.tables;
    roleprivileges.splice(
      roleprivileges.findIndex((row) => row.roleid.id === ROLE),
      1,
    );
    for (const row of fieldpermission) row.canupdate = 4;
  });
  for (const conflicting of [
    await securitySchema([grant, ['prvReadfx_item', 'Global']], [permission]),
    await securitySchema([grant], [permission, permissionXml('fx_item', 'fx_secret', 0, OTHER_PERMISSION)]),
  ]) {
    const refusal = { status: 409, code: 'SecuritySeedIdentityConflict' };
    await assert.rejects(seeded(conflicting), refusal);
    await assert.rejects(restarted(store, conflicting), refusal);
  }
});

test('a later layer replaces the role privilege set', async (t) => {
  const schema = await sourceSchema(t, [
    [
      'InventedBase',
      {
        'Entities/fx_item/Entity.xml': entityXml,
        'Roles/Fx Clerk.xml': roleXml([
          ['prvReadfx_item', 'Global'],
          ['prvCreatefx_item', 'Basic'],
        ]),
      },
    ],
    ['InventedTop', { 'Roles/Fx Clerk.xml': roleXml([['prvReadfx_item', 'Local']]) }],
  ]);
  const { user, principals } = await seeded(schema);
  const privileges = depths(principals.privileges(user));
  assert.equal(privileges.get('prvreadfx_item'), 2);
  assert.equal(privileges.has('prvcreatefx_item'), false);
});

test('ImportSolution imports a managed role and profile; a role changed after import keeps its unmanaged layer on re-import', async (t) => {
  const variable = `PAQ_SECURITY_SECRET_${process.pid}`;
  process.env[variable] = 'invented-secret';
  t.after(() => {
    delete process.env[variable];
  });
  const start = async () => {
    const store = await new DataStore({ state: emptyState() }).init();
    const settings = dataverseSettings({
      enabled: true,
      tds: { enabled: false },
      applications: [
        { appId: APP, displayName: 'Invented', secretEnvironmentVariable: variable, roles: ['System Administrator'] },
      ],
    });
    const api = await startDataverseApi({ store, settings, log: () => {} });
    ownedFixture(t).add(() => api.close());
    const token = (
      await (
        await fetch(`${api.origin}/${api.tenantId}/oauth2/v2.0/token`, {
          method: 'POST',
          body: new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: APP,
            client_secret: 'invented-secret',
            scope: `${api.origin}/.default`,
          }),
        })
      ).json()
    ).access_token;
    const request = async (method, url, body, headers = {}) => {
      const response = await fetch(`${api.origin}/api/data/v9.2${url}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
        body: body && JSON.stringify(body),
      });
      const text = await response.text();
      return { status: response.status, json: text ? JSON.parse(text) : null };
    };
    return { store, request };
  };
  const label = (text) => ({ LocalizedLabels: [{ Label: text, LanguageCode: 1033 }] });
  const src = await start();
  await src.request('POST', '/publishers', {
    uniquename: 'fx_pub',
    friendlyname: 'Fx',
    customizationprefix: 'fx',
    customizationoptionvalueprefix: 10000,
  });
  const pub = (await src.request('GET', "/publishers?$select=publisherid&$filter=uniquename eq 'fx_pub'")).json.value[0]
    .publisherid;
  await src.request('POST', '/solutions', {
    uniquename: 'fx_sec',
    friendlyname: 'fx_sec',
    version: '1.0.0.0',
    'publisherid@odata.bind': `/publishers(${pub})`,
  });

  assert.equal(
    (
      await src.request(
        'POST',
        '/EntityDefinitions',
        {
          '@odata.type': '#Microsoft.Dynamics.CRM.EntityMetadata',
          SchemaName: 'fx_Item',
          DisplayName: label('Item'),
          DisplayCollectionName: label('Items'),
          OwnershipType: 'UserOwned',
          IsActivity: false,
          HasActivities: false,
          HasNotes: false,
          Attributes: [
            {
              '@odata.type': '#Microsoft.Dynamics.CRM.StringAttributeMetadata',
              SchemaName: 'fx_Name',
              DisplayName: label('Name'),
              IsPrimaryName: true,
              MaxLength: 100,
            },
          ],
        },
        { 'MSCRM.SolutionUniqueName': 'fx_sec' },
      )
    ).status,
    204,
  );
  const exported = Buffer.from(
    (await src.request('POST', '/ExportSolution', { SolutionName: 'fx_sec', Managed: true })).json.ExportSolutionFile,
    'base64',
  );
  const withSecurity = (privileges) =>
    zipOf([
      ...readSolutionZip(exported).map((entry) => ({
        name: entry.name,
        data: Buffer.from(
          entry.xml != null
            ? entry.xml.replace(/<\/ImportExportXml>\s*$/, (end) =>
                /customizations\.xml$/i.test(entry.name) ? `${profileXml}${end}` : end,
              )
            : entry.read(),
        ),
      })),
      { name: 'Roles/Fx Clerk.xml', data: Buffer.from(roleXml(privileges)) },
    ]);
  const dst = await start();
  const imported = await dst.request('POST', '/ImportSolution', {
    ...importFlags(),
    CustomizationFile: withSecurity([['prvReadfx_Item', 'Global']]).toString('base64'),
  });
  assert.equal(imported.status, 204, JSON.stringify(imported.json));
  const role = dst.store.state.tables.role.find((row) => row.roleid === ROLE);
  assert.deepEqual([role?.name, role?.ismanaged], ['Fx Clerk', true]);
  assert.ok(dst.store.state.tables.fieldpermission.some((row) => row.attributelogicalname === 'fx_secret'));
  const privilegesOf = async () =>
    (await dst.request('GET', `/RetrieveRolePrivilegesRole(RoleId=${ROLE})`)).json.RolePrivileges.map((p) => [
      p.PrivilegeName,
      p.Depth,
    ]);
  // Each import puts the four privileges for SharePoint into the role (recorded 2026-12-24, two runs).
  const four = [
    ['prvCreateSharePointData', 'Global'],
    ['prvReadSharePointData', 'Global'],
    ['prvWriteSharePointData', 'Global'],
    ['prvReadSharePointDocument', 'Global'],
  ];
  assert.deepEqual(await privilegesOf(), [['prvReadfx_item', 'Global'], ...four]);
  // A re-import replaces the managed privilege set.
  const reimported = await dst.request('POST', '/ImportSolution', {
    ...importFlags(),
    CustomizationFile: withSecurity([['prvReadfx_Item', 'Basic']]).toString('base64'),
  });
  assert.equal(reimported.status, 204, JSON.stringify(reimported.json));
  assert.deepEqual(await privilegesOf(), [['prvReadfx_item', 'Basic'], ...four]);
  // A customization on top (AddPrivilegesRole) survives the next managed import.
  const write = dst.store.state.tables.privilege.find(
    (row) => row.name.toLowerCase() === 'prvwritefx_item',
  ).privilegeid;
  assert.equal(
    (
      await dst.request('POST', `/roles(${ROLE})/Microsoft.Dynamics.CRM.AddPrivilegesRole`, {
        Privileges: [{ PrivilegeId: write, Depth: 'Global' }],
      })
    ).status,
    204,
  );
  // The import itself succeeds; an unchanged result must come from the layering, not from a refused import.
  const layered = await dst.request('POST', '/ImportSolution', {
    ...importFlags(),
    CustomizationFile: withSecurity([['prvReadfx_Item', 'Local']]).toString('base64'),
  });
  assert.equal(layered.status, 204, JSON.stringify(layered.json));
  assert.deepEqual(
    (await privilegesOf()).sort(),
    [['prvReadfx_item', 'Basic'], ['prvWritefx_item', 'Global'], ...four].sort(),
  );
});
