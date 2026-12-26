// @test-kind unproven: how a table with all its parts goes through a removal, an import and an uninstall follows from its one recorded row; Dataverse was not asked for these
// A table that a Solution holds with all its parts: one member stands for the columns, views and forms, in every read and write.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { descendants } from '../lib/solution-xml.mjs';
import { IN_CONTOSO, SOLUTION, TABLE, id, organization, text, withSolution } from './support/solution-organization.mjs';

const HEADER = 'MSCRM.SolutionUniqueName';
const PARTS = [
  { column: 'xx_colour', view: id('50'), form: id('60') },
  { column: 'xx_weight', view: id('51'), form: id('61') },
];
const viewOf = (savedqueryid) => ({
  ...{ savedqueryid, name: `View ${savedqueryid.slice(-2)}`, returnedtypecode: 'xx_box', querytype: 0 },
  fetchxml: '<fetch><entity name="xx_box"><attribute name="xx_name" /></entity></fetch>',
  layoutxml: '<grid name="resultset" object="1" jump="xx_name"><row name="result" id="xx_boxid" /></grid>',
});
const formOf = (formid) => ({
  ...{ formid, name: `Form ${formid.slice(-2)}`, objecttypecode: 'xx_box', type: 2 },
  formxml: '<form><tabs><tab name="general" /></tabs></form>',
});
async function addParts({ call }, { column, view, form }, solution = 'Contoso') {
  const headers = { [HEADER]: solution };
  await call('POST', 'systemforms', formOf(form), 204, headers);
  await call('POST', 'savedqueries', viewOf(view), 204, headers);
  await call('POST', "EntityDefinitions(LogicalName='xx_box')/Attributes", text(column), 204, headers);
}
const idOf = async ({ call }, column) => {
  const path = `EntityDefinitions(LogicalName='xx_box')${column ? `/Attributes(LogicalName='${column}')` : ''}`;
  return (await call('GET', `${path}?$select=MetadataId`, undefined, 200)).MetadataId;
};
/** The type and behaviour of each member. */
const membersOf = async ({ call }, solution = SOLUTION) =>
  (await call('GET', `solutioncomponents?$filter=_solutionid_value eq ${solution}`, undefined, 200)).value
    .map((row) => `${row.componenttype}/${row.rootcomponentbehavior}`)
    .toSorted((left, right) => left.localeCompare(right));
const addTable = async (org, solution = 'Contoso', status = 200) =>
  org.call(
    'POST',
    'AddSolutionComponent',
    {
      ...{ ComponentId: await idOf(org), ComponentType: 1, SolutionUniqueName: solution, AddRequiredComponents: false },
      DoNotIncludeSubcomponents: false,
    },
    status,
  );
const removeTable = async (org) =>
  org.call(
    'POST',
    'RemoveSolutionComponent',
    {
      SolutionComponent: {
        '@odata.type': 'Microsoft.Dynamics.CRM.solutioncomponent',
        solutioncomponentid: await idOf(org),
      },
      ...{ ComponentType: 1, SolutionUniqueName: 'Contoso' },
    },
    200,
  );
/** The root components and the parts of a table that an export holds. */
function contentOf({ xml }) {
  const root = xml('customizations.xml');
  const ids = (name) => descendants(root, name).map((node) => node.text.trim().replace(/[{}]/g, ''));
  return {
    roots: descendants(xml('solution.xml'), 'RootComponent').map(({ attrs }) => attrs),
    columns: descendants(root, 'attribute').map(({ attrs }) => attrs.PhysicalName),
    views: ids('savedqueryid').toSorted(),
    forms: ids('formid').toSorted(),
  };
}
const importOf = (zip, extra = {}) => ({
  ...{ OverwriteUnmanagedCustomizations: false, PublishWorkflows: false, ImportJobId: randomUUID() },
  ...{ CustomizationFile: Buffer.from(zip).toString('base64'), ...extra },
});
const solutionId = async ({ call }, name) =>
  (await call('GET', `solutions?$filter=uniquename eq '${name}'`, undefined, 200)).value[0]?.solutionid;

/** `Contoso` with the whole table xx_box and all its parts. */
async function wholeBox(t) {
  const org = await withSolution(t);
  await org.call('POST', 'EntityDefinitions', TABLE, 204, IN_CONTOSO);
  await addParts(org, PARTS[0]);
  return org;
}

// @test-kind observation: recorded 2026-12-24, two runs: a form, view and column created with the header are members beside their table (1/1, 2/0, 26/0, 60/null); the table added with all its parts takes the place of the three rows, later parts get none, and the export has one root component and every part
test('a table added with all its parts is the only member, and later parts of it get no row', async (t) => {
  const org = await withSolution(t);
  await org.call('POST', 'EntityDefinitions', TABLE);
  await addParts(org, PARTS[0]);
  assert.deepEqual(await membersOf(org), ['1/1', '2/0', '26/0', '60/null']);
  await addTable(org);
  assert.deepEqual(await membersOf(org), ['1/0']);
  await addParts(org, PARTS[1]);
  assert.deepEqual(await membersOf(org), ['1/0']);

  const content = contentOf(await org.exported());
  assert.deepEqual(content.roots, [{ type: '1', schemaName: 'xx_box', behavior: '0' }]);
  assert.deepEqual(content.views, [id('50'), id('51')]);
  assert.deepEqual(content.forms, [id('60'), id('61')]);
  for (const { column } of PARTS) assert.ok(content.columns.includes(column), column);
});

// @test-kind observation: recorded 2026-12-24, two runs: a column and a view have no row in the Default solution, which lists their table
test('the Default solution lists the table and none of its columns, views and forms', async (t) => {
  const org = await wholeBox(t);
  assert.deepEqual(await membersOf(org, await solutionId(org, 'Default')), ['1/0']);
});

test('a part added by itself to a whole table stays without a row, and a removed table takes its parts along', async (t) => {
  const org = await wholeBox(t);
  const [table] = (await org.call('GET', `solutioncomponents?$filter=_solutionid_value eq ${SOLUTION}`, undefined, 200))
    .value;
  const column = { ComponentId: await idOf(org, 'xx_colour'), ComponentType: 2, SolutionUniqueName: 'Contoso' };
  const added = await org.call('POST', 'AddSolutionComponent', { ...column, AddRequiredComponents: false }, 200);
  assert.equal(added.id, table.solutioncomponentid);
  assert.deepEqual(await membersOf(org), ['1/0']);

  await removeTable(org);
  assert.deepEqual(await membersOf(org), []);
  assert.deepEqual(contentOf(await org.exported()), { roots: [], columns: [], views: [], forms: [] });
  // The table comes back with everything it has.
  await addTable(org);
  assert.deepEqual(contentOf(await org.exported()).forms, [id('60')]);
});

test('an import with the whole table lists the table only, and the next export holds its parts and later ones', async (t) => {
  const { zip } = await (await wholeBox(t)).exported();
  const org = await organization(t);
  await org.call('POST', 'ImportSolution', importOf(zip));
  const contoso = await solutionId(org, 'Contoso');
  assert.deepEqual(await membersOf(org, contoso), ['1/0']);
  await addParts(org, PARTS[1]);
  assert.deepEqual(await membersOf(org, contoso), ['1/0']);
  const { roots, columns, views, forms } = contentOf(await org.exported());
  assert.equal(roots.length, 1);
  assert.ok(columns.includes('xx_colour') && columns.includes('xx_weight'));
  assert.deepEqual([views, forms], [PARTS.map(({ view }) => view), PARTS.map(({ form }) => form)]);
});

test('an uninstall removes the parts a managed whole table brought, and an upgrade the ones it no longer has', async (t) => {
  const source = await wholeBox(t);
  const managed = async () =>
    Buffer.from(
      (await source.call('POST', 'ExportSolution', { SolutionName: 'Contoso', Managed: true }, 200)).ExportSolutionFile,
      'base64',
    );
  const first = await managed();
  const column = "EntityDefinitions(LogicalName='xx_box')/Attributes(LogicalName='xx_colour')";
  await source.call('DELETE', column);
  await source.call('PATCH', `solutions(${SOLUTION})`, { version: '1.3.0.0' });
  const second = await managed();

  const org = await organization(t);
  await org.call('POST', 'ImportSolution', importOf(first));
  const missing = "RetrieveDependenciesForUninstall(SolutionUniqueName='Contoso')";
  const dependents = (await org.call('GET', missing, undefined, 200)).value.map(
    (row) => row.dependentcomponentobjectid,
  );
  for (const part of [await idOf(org, 'xx_colour'), id('50'), id('60')]) assert.ok(!dependents.includes(part), part);
  await org.call('GET', column, undefined, 200);
  const { SolutionId } = await org.call('POST', 'StageAndUpgrade', importOf(second), 200);
  assert.deepEqual(await membersOf(org, SolutionId), ['1/0']);
  await org.call('GET', column, undefined, 404);
  await org.call('GET', `systemforms(${id('60')})`, undefined, 200);

  await org.call('DELETE', `solutions(${SolutionId})`);
  await org.call('GET', "EntityDefinitions(LogicalName='xx_box')", undefined, 404);
  await org.call('GET', `systemforms(${id('60')})`, undefined, 404);
});

test('a managed column of a whole table is no part of the unmanaged Solution, and leaves with its own', async (t) => {
  // `Contoso` of the source holds the table without its other parts, and one column of it.
  const source = await withSolution(t);
  await source.call('POST', 'EntityDefinitions', TABLE);
  await source.call('POST', "EntityDefinitions(LogicalName='xx_box')/Attributes", text('xx_colour'), 204, IN_CONTOSO);
  const file = (await source.call('POST', 'ExportSolution', { SolutionName: 'Contoso', Managed: true }, 200))
    .ExportSolutionFile;

  const org = await withSolution(t);
  await org.call('POST', 'solutions', {
    ...{ solutionid: id('20'), uniquename: 'Fabrikam', friendlyname: 'Fabrikam', version: '1.0.0.0' },
    'publisherid@odata.bind': `/publishers(${id('1')})`,
  });
  await org.call('POST', 'EntityDefinitions', TABLE, 204, { [HEADER]: 'Fabrikam' });
  await org.call('DELETE', `solutions(${SOLUTION})`);
  await org.call('POST', 'ImportSolution', importOf(Buffer.from(file, 'base64')));
  const column = "EntityDefinitions(LogicalName='xx_box')/Attributes(LogicalName='xx_colour')";
  await org.call('GET', column, undefined, 200);
  assert.ok(!contentOf(await org.exported('Fabrikam')).columns.includes('xx_colour'));
  await org.call('DELETE', `solutions(${await solutionId(org, 'Contoso')})`);
  await org.call('GET', column, undefined, 404);
  assert.deepEqual(await membersOf(org, id('20')), ['1/0']);
});
