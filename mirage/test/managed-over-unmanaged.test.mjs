// @test-kind observation: recorded on a hosted environment (2026-12-24, two runs, OverwriteUnmanagedCustomizations false): a managed import takes over the unmanaged parts of the same name or id, and its uninstall deletes them, although an unmanaged solution holds them
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { readSolutionAssetEntries } from '../lib/dataverse-solution-assets.mjs';
import { solutionImportJob } from '../lib/dataverse-solutions.mjs';
import { zipOf } from '../lib/zip-writer.mjs';
import {
  IN_CONTOSO,
  TABLE,
  organization,
  id,
  label,
  metadata,
  text,
  withSolution,
} from './support/solution-organization.mjs';

const [SCRIPT, VIEW, VARIABLE, VALUE, PROFILE, PERMISSION] = ['20', '30', '33', '34', '40', '41'].map(id);
const COLOR = "EntityDefinitions(LogicalName='xx_box')/Attributes(LogicalName='xx_color')";
const STRING = `${COLOR}/Microsoft.Dynamics.CRM.StringAttributeMetadata`;
const CHOICE = "GlobalOptionSetDefinitions(Name='xx_size')";
const option = (Value, name) => ({ Value, Label: label(name) });
const content = (value) => Buffer.from(value).toString('base64');

/** An organization whose unmanaged Solution Contoso holds the parts, and the table xx_box as a shell. */
async function withUnmanaged(t) {
  const org = await withSolution(t);
  const add = (route, body) => org.call('POST', route, body, 204, IN_CONTOSO);
  const get = (route) => org.call('GET', route, undefined, 200);
  await org.call('POST', 'EntityDefinitions', TABLE);
  const { MetadataId: tableId } = await get("EntityDefinitions(LogicalName='xx_box')?$select=MetadataId");
  await org.call(
    'POST',
    'AddSolutionComponent',
    {
      ...{ ComponentId: tableId, ComponentType: 1, SolutionUniqueName: 'Contoso' },
      ...{ AddRequiredComponents: false, DoNotIncludeSubcomponents: true, IncludedComponentSettingsValues: null },
    },
    200,
  );
  await add("EntityDefinitions(LogicalName='xx_box')/Attributes", text('xx_color', { IsSecured: true }));
  await add('webresourceset', {
    ...{ webresourceid: SCRIPT, name: 'xx_/run.js', displayname: 'Run', webresourcetype: 3 },
    content: content('// managed'),
  });
  await add('savedqueries', {
    ...{ savedqueryid: VIEW, name: 'Boxes', returnedtypecode: 'xx_box', querytype: 0, description: 'managed' },
    fetchxml: '<fetch><entity name="xx_box"><attribute name="xx_name" /></entity></fetch>',
    layoutxml: '<grid name="resultset"><row name="result" /></grid>',
  });
  await add('GlobalOptionSetDefinitions', {
    ...metadata('OptionSetMetadata', { Name: 'xx_size', DisplayName: label('Size'), IsGlobal: true }),
    ...{ OptionSetType: 'Picklist', Options: [option(1, 'One')] },
  });
  await add('environmentvariabledefinitions', {
    ...{ environmentvariabledefinitionid: VARIABLE, schemaname: 'xx_Limit', displayname: 'managed' },
    ...{ type: 100000000, defaultvalue: '1' },
  });
  await add('environmentvariablevalues', {
    ...{ environmentvariablevalueid: VALUE, value: 'managed' },
    'EnvironmentVariableDefinitionId@odata.bind': `/environmentvariabledefinitions(${VARIABLE})`,
  });
  await add('fieldsecurityprofiles', { fieldsecurityprofileid: PROFILE, name: 'x Readers', description: 'managed' });
  await org.call('POST', 'fieldpermissions', {
    ...{ fieldpermissionid: PERMISSION, entityname: 'xx_box', attributelogicalname: 'xx_color' },
    ...{ canread: 4, canupdate: 0, cancreate: 0 },
    'fieldsecurityprofileid@odata.bind': `/fieldsecurityprofiles(${PROFILE})`,
  });
  return { ...org, get, tableId };
}

/** The ZIP of Contoso as the Solution `name`: a managed one with the table as a shell. */
async function managedZip({ call }, name, { managed = true, behavior = 2, customizations = (xml) => xml } = {}) {
  const answer = await call('POST', 'ExportSolution', { SolutionName: 'Contoso', Managed: managed }, 200);
  const edited = {
    'solution.xml': (xml) =>
      xml
        .replace('<UniqueName>Contoso<', `<UniqueName>${name}<`)
        .replace('schemaName="xx_box" behavior="1"', `schemaName="xx_box" behavior="${behavior}"`),
    'customizations.xml': customizations,
  };
  return zipOf(
    readSolutionAssetEntries(Buffer.from(answer.ExportSolutionFile, 'base64')).map(({ name: file, data }) => ({
      name: file,
      data: edited[file] ? Buffer.from(edited[file](data.toString('utf8'))) : data,
    })),
  );
}
const importZip = ({ call }, zip) =>
  call('POST', 'ImportSolution', {
    ...{ CustomizationFile: zip.toString('base64'), ImportJobId: randomUUID() },
    ...{ OverwriteUnmanagedCustomizations: false, PublishWorkflows: false },
  });
async function uninstall({ call, sim }, SolutionUniqueName) {
  const { AsyncOperationId } = await call('POST', 'UninstallSolutionAsync', { SolutionUniqueName }, 200);
  const job = await solutionImportJob({ store: sim.store }, AsyncOperationId);
  assert.equal(job.statuscode, 30, job.message);
  return job;
}

/** Changes every part by hand, so that none is as the ZIP has it. */
async function changeParts({ call, get }) {
  const [permission] = (await get(`fieldpermissions?$filter=_fieldsecurityprofileid_value eq ${PROFILE}`)).value;
  await call('PUT', COLOR, { ...text('xx_color', { MaxLength: 200 }), DisplayName: label('Color unmanaged') });
  await call('PATCH', `webresourceset(${SCRIPT})`, { content: content('// unmanaged') });
  await call('PATCH', `savedqueries(${VIEW})`, { description: 'unmanaged' });
  await call('POST', 'InsertOptionValue', { OptionSetName: 'xx_size', Value: 2, Label: label('Two') }, 200);
  await call('PATCH', `environmentvariabledefinitions(${VARIABLE})`, { displayname: 'unmanaged', defaultvalue: '2' });
  await call('PATCH', `environmentvariablevalues(${VALUE})`, { value: 'unmanaged' });
  await call('PATCH', `fieldsecurityprofiles(${PROFILE})`, { description: 'unmanaged' });
  await call('PATCH', `fieldpermissions(${permission.fieldpermissionid})`, { canupdate: 4 });
  await call('POST', 'PublishAllXml', {});
}

/** What the organization has of each part, with its `ismanaged`. */
async function partsOf({ get }) {
  const row = async (route, ...names) => {
    const found = await get(route);
    return [...names.map((name) => found[name]), found.ismanaged ?? found.IsManaged];
  };
  const choice = await get(CHOICE);
  const script = await row(`webresourceset(${SCRIPT})`, 'content');
  return {
    column: await row(STRING, 'MaxLength'),
    script: [Buffer.from(script[0], 'base64').toString(), script[1]],
    view: await row(`savedqueries(${VIEW})`, 'description'),
    choice: [choice.Options.map((item) => item.Value), choice.IsManaged],
    variable: await row(`environmentvariabledefinitions(${VARIABLE})`, 'displayname', 'defaultvalue'),
    value: await row(`environmentvariablevalues(${VALUE})`, 'value'),
    profile: await row(`fieldsecurityprofiles(${PROFILE})`, 'description'),
    permission: (await get(`fieldpermissions?$filter=_fieldsecurityprofileid_value eq ${PROFILE}`)).value.map(
      (item) => [item.canupdate, item.ismanaged],
    ),
    table: await row("EntityDefinitions(LogicalName='xx_box')"),
  };
}

const ROUTES = {
  column: COLOR,
  script: `webresourceset(${SCRIPT})`,
  view: `savedqueries(${VIEW})`,
  choice: CHOICE,
  variable: `environmentvariabledefinitions(${VARIABLE})`,
  value: `environmentvariablevalues(${VALUE})`,
  profile: `fieldsecurityprofiles(${PROFILE})`,
};

test('a managed import takes over the parts of an unmanaged solution, and its uninstall deletes them', async (t) => {
  const org = await withUnmanaged(t);
  await org.call('POST', 'xx_boxes', { xx_name: 'One', xx_color: 'red' });
  const [team] = (await org.get('teams?$select=teamid')).value;
  await org.call('POST', `fieldsecurityprofiles(${PROFILE})/teamprofiles_association/$ref`, {
    '@odata.id': `${org.sim.dataverse.origin}/api/data/v9.2/teams(${team.teamid})`,
  });
  const zip = await managedZip(org, 'Product');
  await importZip(org, await managedZip(org, 'Field', { managed: false })); // a second unmanaged solution, by import
  await changeParts(org);
  assert.deepEqual(await partsOf(org), {
    column: [200, false],
    script: ['// unmanaged', false],
    view: ['unmanaged', false],
    choice: [[1, 2], false],
    variable: ['unmanaged', '2', false],
    value: ['unmanaged', false],
    profile: ['unmanaged', false],
    permission: [[4, false]],
    table: [false],
  });
  await importZip(org, zip);
  assert.deepEqual(await partsOf(org), {
    column: [100, true],
    script: ['// managed', true],
    view: ['managed', true],
    choice: [[2, 1], true], // the option added by hand stays
    variable: ['managed', '1', true],
    value: ['managed', true],
    profile: ['managed', true],
    permission: [[0, true]],
    table: [false],
  });
  assert.equal(org.sim.store.tableRows('teamprofiles').length, 1);
  const job = await uninstall(org, 'Product');
  for (const [part, route] of Object.entries(ROUTES))
    await assert.rejects(org.get(route), { code: 'ERR_ASSERTION', actual: 404 }, part);
  for (const table of ['fieldpermission', 'teamprofiles']) assert.equal(org.sim.store.tableRows(table).length, 0);
  const [row] = org.sim.store.tableRows('xx_box');
  assert.deepEqual([row.xx_name, Object.hasOwn(row, 'xx_color')], ['One', false]);
  assert.deepEqual((await org.get("EntityDefinitions(LogicalName='xx_box')?$select=IsManaged")).IsManaged, false);
  // The unmanaged solution stays, with the shell of the table only.
  assert.deepEqual(await org.members(), [`1 ${org.tableId}`]);
  assert.equal(job.message, 'Components deleted: 7. Deleted with their data: columns xx_box.xx_color.');
});

const goneRows = async (org, routes) => {
  for (const [part, route] of Object.entries(routes))
    await assert.rejects(org.get(route), { code: 'ERR_ASSERTION', actual: 404 }, part);
};

// @test-kind unproven: a whole table was not recorded; it follows the rule recorded for a column. That a part of the platform stays is Mirage's own safeguard
test('a whole table goes with the managed solution that took it over, and a standard table and its columns stay', async (t) => {
  const org = await withUnmanaged(t);
  await org.call('POST', 'xx_boxes', { xx_name: 'One', xx_color: 'red' });
  await org.call('POST', 'accounts', { name: 'Fabrikam' });
  await org.call('POST', "EntityDefinitions(LogicalName='account')/Attributes", text('xx_note'), 204, IN_CONTOSO);
  const name =
    '<attribute PhysicalName="Name"><Type>nvarchar</Type><Name>name</Name><LogicalName>name</LogicalName><IsCustomField>0</IsCustomField><MaxLength>160</MaxLength></attribute>';
  const zip = await managedZip(org, 'Product', {
    behavior: 0,
    customizations: (xml) => xml.replace(/(<entity Name="account"><attributes>)/i, `$1${name}`),
  });
  const { MetadataId } = await org.get("EntityDefinitions(LogicalName='account')?$select=MetadataId");
  await importZip(org, zip);
  assert.equal((await org.get("EntityDefinitions(LogicalName='xx_box')?$select=IsManaged")).IsManaged, true);
  const { message } = await uninstall(org, 'Product');
  assert.match(message, /Deleted with their data: tables xx_box; columns account\.xx_note\.$/);
  await goneRows(org, { table: "EntityDefinitions(LogicalName='xx_box')", rows: 'xx_boxes' });
  assert.deepEqual(
    (await org.get('accounts?$select=name')).value.map((row) => row.name),
    ['Fabrikam'],
  );
  const account = await org.get("EntityDefinitions(LogicalName='account')?$select=MetadataId,IsManaged");
  assert.equal(account.MetadataId, MetadataId);
  assert.ok((await org.members()).every((member) => member === `1 ${MetadataId}`));
});

// @test-kind unproven: recorded for a role only; the rows of other kinds follow it
test('an unmanaged import over a managed part does not keep it from the uninstall', async (t) => {
  const org = await withUnmanaged(t);
  const [managed, unmanaged] = [await managedZip(org, 'Product'), await managedZip(org, 'Field', { managed: false })];
  await importZip(org, managed);
  await importZip(org, unmanaged);
  const { script, view, value } = await partsOf(org);
  assert.deepEqual([script[1], view[1], value[1]], [true, true, true]);
  await uninstall(org, 'Product');
  await goneRows(org, ROUTES);
});

// @test-kind contract: the guide's rule of a source (Uninstall): its files still define the part, so the definition comes back, without the data of the column. Dataverse has no sources
test('a part that a Solution source defines gets the definition of the source back, and its column loses the data', async (t) => {
  const maker = await withUnmanaged(t);
  const product = await managedZip(maker, 'Product');
  await maker.call('PUT', COLOR, text('xx_color', { MaxLength: 200, IsSecured: true }));
  await maker.call('PATCH', `savedqueries(${VIEW})`, { description: 'source' });
  await maker.call('PATCH', `environmentvariabledefinitions(${VARIABLE})`, { displayname: 'source' });
  await maker.call('POST', 'PublishAllXml', {});
  await maker.call(
    'POST',
    'AddSolutionComponent',
    {
      ...{ ComponentId: maker.tableId, ComponentType: 1, SolutionUniqueName: 'Contoso' },
      ...{ AddRequiredComponents: false, DoNotIncludeSubcomponents: false },
    },
    200,
  );
  const org = await organization(t, [await managedZip(maker, 'Field', { managed: false })]);
  const get = (route) => org.call('GET', route, undefined, 200);
  const parts = async () => {
    const [variable] = (await get("environmentvariabledefinitions?$filter=schemaname eq 'xx_Limit'")).value;
    return [
      (await get(STRING)).MaxLength,
      (await get(`savedqueries(${VIEW})`)).description,
      variable.displayname,
      (await get('xx_boxes?$select=xx_name,xx_color')).value.map((row) => [row.xx_name, row.xx_color]),
    ];
  };
  await org.call('POST', 'xx_boxes', { xx_name: 'One', xx_color: 'red' });
  assert.deepEqual(await parts(), [200, 'source', 'source', [['One', 'red']]]);
  await importZip(org, product);
  assert.deepEqual(await parts(), [100, 'managed', 'managed', [['One', 'red']]]);
  await uninstall(org, 'Product');
  assert.deepEqual(await parts(), [200, 'source', 'source', [['One', null]]]);
});
