// @test-kind contract: the Dataverse API serves the web roles of a standard site's table permissions from the export, and a Solution with a part of a site table keeps the columns the platform gives it. The names follow Microsoft's reference of the same relationship (mspp_entitypermission#BKMK_mspp_entitypermission_webrole).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { initialState } from '../lib/bootstrap.mjs';
import { importPortal } from '../lib/importer.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const guid = (n) => `5b000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [SITE, READERS, EDITORS, GUESTS, ABSENT, TWO, NONE, ACCOUNT] = [1, 10, 11, 12, 13, 20, 21, 30].map(guid);
const LINKS = 'adx_entitypermission_webrole';
const permission = (id, name, roles) =>
  `adx_entitypermissionid: ${id}\nadx_entityname: ${name}\nadx_entitylogicalname: account\nadx_scope: 756150000\nadx_read: true\n${roles}`;
const FILES = {
  'website.yml': `adx_websiteid: ${SITE}\nadx_name: Contoso\n`,
  'Home.webpage.yml': `adx_webpageid: ${guid(2)}\nadx_name: Home\nadx_partialurl: /\n`,
  'webrole.yml': [
    [READERS, 'Readers', false],
    [EDITORS, 'Editors', false],
    [GUESTS, 'Anonymous Users', true],
  ]
    .map(
      ([id, name, anonymous]) =>
        `- adx_webroleid: ${id}\n  adx_name: ${name}\n  adx_anonymoususersrole: ${anonymous}\n  adx_authenticatedusersrole: false\n`,
    )
    .join(''),
  // One role is named twice, and one is not in the export.
  'table-permissions/Two.tablepermission.yml': permission(
    TWO,
    'Two',
    `${LINKS}:\n- ${GUESTS}\n- ${EDITORS}\n- ${EDITORS.toUpperCase()}\n- ${ABSENT}\n`,
  ),
  'table-permissions/None.tablepermission.yml': permission(NONE, 'None', ''),
  'sitesetting.yml': `- adx_name: Webapi/account/enabled\n  adx_sitesettingid: ${guid(40)}\n  adx_value: true\n- adx_name: Webapi/account/fields\n  adx_sitesettingid: ${guid(41)}\n  adx_value: accountid,name\n`,
};
const partialTable = (name) =>
  `<Entity><Name>${name}</Name><EntityInfo><entity Name="${name}"><attributes><attribute PhysicalName="x_note"><Type>nvarchar</Type><Name>x_note</Name><LogicalName>x_note</LogicalName></attribute></attributes></entity></EntityInfo></Entity>`;
const SOLUTION = `<ImportExportXml><Entities>${partialTable('adx_webrole')}${partialTable('adx_entitypermission')}</Entities></ImportExportXml>`;

async function start(t, { solution, tables = {}, mappings = {} } = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-permission-roles-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(FILES)) {
    const file = path.join(root, 'site', name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
  const solutionFile = path.join(root, 'solution.xml');
  if (solution) await fs.writeFile(solutionFile, solution);
  const { permissions } = initialState(await importPortal(path.join(root, 'site')));
  const sim = await createSimulator({
    sourceDir: path.join(root, 'site'),
    projectRoot: root,
    simulation: { level: 'dry-run' },
    watch: false,
    ...(solution ? { solutionRoots: [solutionFile] } : {}),
    dataverse: { enabled: true, tls: false, port: 0, tds: { enabled: false } },
    initial: {
      permissions,
      mappings: { account: { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name' }, ...mappings },
      tables: { account: [{ accountid: ACCOUNT, name: 'Contoso', statecode: 0 }], ...tables },
    },
  });
  ownedFixture(t).add(() => sim.close());
  const { origin, tenantId } = sim.state().dataverse;
  const registered = await (
    await fetch(`${sim.url}/_sim/api/dataverse/applications`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': sim.csrf },
      body: JSON.stringify({ displayName: 'Invented client', roles: ['System Administrator'] }),
    })
  ).json();
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: registered.appId,
    client_secret: registered.secret,
    scope: `${origin}/.default`,
  });
  const { access_token: token } = await (
    await fetch(`${origin}/${tenantId}/oauth2/v2.0/token`, { method: 'POST', body })
  ).json();
  const read = async (query) => {
    const response = await fetch(`${origin}/api/data/v9.2/${query}`, { headers: { authorization: `Bearer ${token}` } });
    const text = await response.text();
    assert.equal(response.status, 200, `${query}: ${text}`);
    return JSON.parse(text);
  };
  return { sim, read };
}
const names = (rows) => rows.map((row) => row.adx_name).sort((a, b) => a.localeCompare(b));

test('each web role of a table permission is read once, from both sides, the intersect and FetchXML', async (t) => {
  const { read } = await start(t);
  const { value: permissions } = await read(`adx_entitypermissions?$expand=${LINKS}($select=adx_name)`);
  const rolesOf = (id) => permissions.find((row) => row.adx_entitypermissionid === id)[LINKS];
  assert.deepEqual(names(rolesOf(TWO)), ['Anonymous Users', 'Editors']);
  assert.deepEqual(rolesOf(NONE), []);
  assert.deepEqual(names((await read(`adx_entitypermissions(${TWO})/${LINKS}?$select=adx_name`)).value), [
    'Anonymous Users',
    'Editors',
  ]);
  assert.deepEqual((await read(`adx_entitypermissions(${NONE})/${LINKS}?$select=adx_name`)).value, []);

  const { value: roles } = await read(`adx_webroles?$select=adx_name&$expand=${LINKS}`);
  assert.deepEqual(
    Object.fromEntries(roles.map((role) => [role.adx_name, role[LINKS].map((row) => row.adx_entitypermissionid)])),
    { Readers: [], Editors: [TWO], 'Anonymous Users': [TWO] },
  );
  // The ids that the export writes on the permission are no column of the table.
  for (const role of roles) for (const row of role[LINKS]) assert.equal(Object.hasOwn(row, LINKS), false);
  assert.equal(Object.hasOwn(await read(`adx_entitypermissions(${TWO})`), LINKS), false);

  const { value: links } = await read(`${LINKS}set`);
  assert.deepEqual(
    links.map((row) => [row.adx_entitypermissionid, row.adx_webroleid]).sort((a, b) => a[1].localeCompare(b[1])),
    [
      [TWO, EDITORS],
      [TWO, GUESTS],
    ],
  );
  const fetchXml = `<fetch><entity name="adx_entitypermission"><attribute name="adx_entitypermissionid"/><link-entity name="${LINKS}" from="adx_entitypermissionid" to="adx_entitypermissionid" intersect="true"><link-entity name="adx_webrole" from="adx_webroleid" to="adx_webroleid" alias="r"><attribute name="adx_name"/></link-entity></link-entity></entity></fetch>`;
  const { value: joined } = await read(`adx_entitypermissions?fetchXml=${encodeURIComponent(fetchXml)}`);
  assert.deepEqual(joined.map((row) => [row.adx_entitypermissionid, row['r.adx_name']]).sort(), [
    [TWO, 'Anonymous Users'],
    [TWO, 'Editors'],
  ]);
  const whole = '<fetch><entity name="adx_entitypermission"><all-attributes/></entity></fetch>';
  const { value: rows } = await read(`adx_entitypermissions?fetchXml=${encodeURIComponent(whole)}`);
  assert.equal(rows.length, 2);
  for (const row of rows) assert.equal(Object.hasOwn(row, LINKS), false);
});

test('the metadata names the relationship, its intersect and both navigation properties', async (t) => {
  const { read } = await start(t);
  for (const table of ['adx_entitypermission', 'adx_webrole']) {
    const { value } = await read(`EntityDefinitions(LogicalName='${table}')/ManyToManyRelationships`);
    const found = value.filter((item) => item.SchemaName === LINKS);
    assert.equal(found.length, 1, table);
    assert.partialDeepStrictEqual(found[0], {
      IntersectEntityName: LINKS,
      Entity1LogicalName: 'adx_entitypermission',
      Entity1IntersectAttribute: 'adx_entitypermissionid',
      Entity1NavigationPropertyName: LINKS,
      Entity2LogicalName: 'adx_webrole',
      Entity2IntersectAttribute: 'adx_webroleid',
      Entity2NavigationPropertyName: LINKS,
    });
  }
  const { value: columns } = await read(
    "EntityDefinitions(LogicalName='adx_entitypermission')/Attributes?$select=LogicalName",
  );
  assert.ok(columns.some((column) => column.LogicalName === 'adx_scope'));
  assert.equal(
    columns.some((column) => column.LogicalName === LINKS),
    false,
  );
});

test('a Solution with a part of the site tables keeps the columns of the platform beside its own', async (t) => {
  const { read } = await start(t, { solution: SOLUTION });
  const { value: roles } = await read(
    'adx_webroles?$select=adx_name,adx_anonymoususersrole,adx_authenticatedusersrole,x_note',
  );
  assert.deepEqual(
    Object.fromEntries(roles.map((role) => [role.adx_name, [role.adx_anonymoususersrole, role.x_note]])),
    { Readers: [false, null], Editors: [false, null], 'Anonymous Users': [true, null] },
  );
  const columnsOf = async (table) =>
    (await read(`EntityDefinitions(LogicalName='${table}')/Attributes?$select=LogicalName`)).value.map(
      (column) => column.LogicalName,
    );
  const roleColumns = await columnsOf('adx_webrole');
  for (const name of ['adx_name', 'adx_description', 'adx_anonymoususersrole', 'adx_authenticatedusersrole', 'x_note'])
    assert.equal(roleColumns.filter((column) => column === name).length, 1, name);
  const permissionColumns = await columnsOf('adx_entitypermission');
  for (const name of ['adx_scope', 'adx_read', 'x_note']) assert.ok(permissionColumns.includes(name), name);
  assert.equal(permissionColumns.includes(LINKS), false);
  const { value } = await read(`adx_entitypermissions(${TWO})/${LINKS}?$select=adx_name`);
  assert.deepEqual(names(value), ['Anonymous Users', 'Editors']);
});

test('the portal applies the permissions as before, and link rows of the project replace the derived ones', async (t) => {
  const { sim, read } = await start(t, {
    mappings: {
      [LINKS]: {
        entitySet: `${LINKS}set`,
        idColumn: `${LINKS}id`,
        intersect: true,
        fields: {
          adx_entitypermissionid: { dataverseType: 'uniqueidentifier' },
          adx_webroleid: { dataverseType: 'uniqueidentifier' },
        },
      },
    },
    tables: { [LINKS]: [{ [`${LINKS}id`]: guid(50), adx_entitypermissionid: NONE, adx_webroleid: READERS }] },
  });
  assert.deepEqual(
    (await read(`${LINKS}set`)).value.map((row) => [row.adx_entitypermissionid, row.adx_webroleid]),
    [[NONE, READERS]],
  );
  // The permission of the export names Anonymous Users: the project's link rows change what the API lists, not the portal.
  const response = await fetch(`${sim.url}/_api/accounts?$select=name`);
  assert.equal(response.status, 200);
  assert.deepEqual(
    (await response.json()).value.map((row) => row.name),
    ['Contoso'],
  );
});
