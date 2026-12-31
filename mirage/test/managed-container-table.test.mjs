// @test-kind observation: recorded on a hosted environment (2026-12-24, two runs): a table that is only a shell in a managed Solution stays unmanaged, with its rows, when that Solution is uninstalled. A table that is only named, in whatever way, is one too
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { readSolutionAssetEntries } from '../lib/dataverse-solution-assets.mjs';
import { solutionImportJob } from '../lib/dataverse-solutions.mjs';
import { zipOf } from '../lib/zip-writer.mjs';
import {
  IN_CONTOSO,
  TABLE,
  id,
  label,
  metadata,
  organization,
  text,
  withSiteMap,
  withSolution,
} from './support/solution-organization.mjs';

const [VIEW, FORM, APP] = ['30', '31', '32'].map(id);
const BOX = "EntityDefinitions(LogicalName='xx_box')";
const COLUMNS = `${BOX}/Attributes`;
const LINES = 'xx_box_xx_line';
const SHELVES = 'xx_box_xx_shelf';
const MANY = `RelationshipDefinitions(SchemaName='${SHELVES}')`;

const table = (SchemaName, name) => ({
  ...TABLE,
  SchemaName,
  DisplayName: label(name),
  DisplayCollectionName: label(name),
});
/** The own table xx_box of an organization with a column, a choice, a key, a lookup to it, a many-to-many relationship and rows. */
async function withOwnTable(org, headers = {}) {
  const add = (route, body) => org.call('POST', route, body, 204, headers);
  await add('EntityDefinitions', TABLE);
  await add('EntityDefinitions', table('xx_line', 'Line'));
  await add('EntityDefinitions', table('xx_shelf', 'Shelf'));
  await add(COLUMNS, text('xx_color'));
  await add('GlobalOptionSetDefinitions', {
    ...metadata('OptionSetMetadata', { Name: 'xx_sizes', DisplayName: label('Sizes'), IsGlobal: true }),
    ...{ OptionSetType: 'Picklist', Options: [{ Value: 1, Label: label('One') }] },
  });
  const choice = "GlobalOptionSetDefinitions(Name='xx_sizes')?$select=MetadataId";
  const { MetadataId } = await org.call('GET', choice, undefined, 200);
  await add(COLUMNS, {
    ...metadata('PicklistAttributeMetadata', { SchemaName: 'xx_size', DisplayName: label('Size') }),
    ...{ RequiredLevel: { Value: 'None' }, 'GlobalOptionSet@odata.bind': `/GlobalOptionSetDefinitions(${MetadataId})` },
  });
  await add(`${BOX}/Keys`, { SchemaName: 'xx_bycolor', DisplayName: label('By color'), KeyAttributes: ['xx_color'] });
  await add('RelationshipDefinitions', {
    ...metadata('OneToManyRelationshipMetadata', { SchemaName: LINES }),
    ...{ ReferencedEntity: 'xx_box', ReferencingEntity: 'xx_line', ReferencedAttribute: 'xx_boxid' },
    Lookup: metadata('LookupAttributeMetadata', { SchemaName: 'xx_Box', DisplayName: label('Box') }),
  });
  await add('RelationshipDefinitions', {
    ...metadata('ManyToManyRelationshipMetadata', { SchemaName: SHELVES, IntersectEntityName: SHELVES }),
    ...{ Entity1LogicalName: 'xx_box', Entity2LogicalName: 'xx_shelf' },
  });
}
async function withRows(org) {
  const [box, line, shelf] = ['60', '61', '62'].map(id);
  await org.call('POST', 'xx_boxes', { xx_boxid: box, xx_name: 'One', xx_color: 'red', xx_size: 1 });
  const bind = { 'xx_Box@odata.bind': `/xx_boxes(${box})` };
  await org.call('POST', 'xx_lines', { xx_lineid: line, xx_name: 'Line', ...bind });
  await org.call('POST', 'xx_shelfs', { xx_shelfid: shelf, xx_name: 'Shelf' });
  await org.call('POST', `xx_boxes(${box})/${SHELVES}/$ref`, {
    '@odata.id': `${org.sim.dataverse.origin}/api/data/v9.2/xx_shelfs(${shelf})`,
  });
}
/** The own table with its parts and rows, and whether each part is managed. */
async function ownParts({ call }) {
  const get = (route) => call('GET', route, undefined, 200);
  const flag = async (route) => (await get(`${route}?$select=IsManaged`)).IsManaged;
  const [box] = (await get(`xx_boxes?$expand=${SHELVES}($select=xx_name)`)).value;
  const [line] = (await get('xx_lines')).value;
  return {
    row: [box.xx_name, box.xx_color, box.xx_size, box[SHELVES].map((row) => row.xx_name), line._xx_box_value],
    managed: {
      table: await flag(BOX),
      column: await flag(`${COLUMNS}(LogicalName='xx_color')`),
      name: await flag(`${COLUMNS}(LogicalName='xx_name')`),
      key: (await get(`${BOX}/Keys`)).value.map((key) => [key.SchemaName, key.IsManaged]),
      lookup: await flag(`RelationshipDefinitions(SchemaName='${LINES}')`),
      many: await flag(MANY),
    },
    options: (await get("GlobalOptionSetDefinitions(Name='xx_sizes')")).Options.map((option) => option.Value),
  };
}
const UNTOUCHED = {
  row: ['One', 'red', 1, ['Shelf'], id('60')],
  managed: { table: false, column: false, name: false, key: [['xx_bycolor', false]], lookup: false, many: false },
  options: [1],
};

const exportedZip = async ({ call }) => {
  const answer = await call('POST', 'ExportSolution', { SolutionName: 'Contoso', Managed: true }, 200);
  return Buffer.from(answer.ExportSolutionFile, 'base64');
};
const withManifest = (zip, edit) =>
  zipOf(
    readSolutionAssetEntries(zip).map(({ name, data }) => ({
      name,
      data: name === 'solution.xml' ? Buffer.from(edit(data.toString('utf8'))) : data,
    })),
  );
const importZip = ({ call }, zip, OverwriteUnmanagedCustomizations = false) =>
  call('POST', 'ImportSolution', {
    ...{ CustomizationFile: zip.toString('base64'), ImportJobId: randomUUID() },
    ...{ OverwriteUnmanagedCustomizations, PublishWorkflows: false },
  });
async function uninstall({ call, sim }) {
  const { AsyncOperationId } = await call(
    ...['POST', 'UninstallSolutionAsync', { SolutionUniqueName: 'Contoso' }, 200],
  );
  const job = await solutionImportJob({ store: sim.store }, AsyncOperationId);
  assert.equal(job.statuscode, 30, job.message);
  return job.message;
}

/** The parts that the Solution of a case has, made in an organization that has the table for itself. */
const PARTS = {
  view: [
    'savedqueries',
    {
      ...{ savedqueryid: VIEW, name: 'Boxes', returnedtypecode: 'xx_box', querytype: 0 },
      fetchxml: '<fetch><entity name="xx_box"><attribute name="xx_name" /></entity></fetch>',
      layoutxml: '<grid name="resultset"><row name="result" /></grid>',
    },
  ],
  form: [
    'systemforms',
    { formid: FORM, name: 'Box', objecttypecode: 'xx_box', type: 2, formxml: '<form><tabs /></form>' },
  ],
  app: ['appmodules', { appmoduleid: APP, name: 'Boxes', uniquename: 'xx_boxes', clienttype: 4 }],
  column: [COLUMNS, text('xx_extra')],
};
/** An organization that has the table for itself, and a function that adds parts to its Solution and answers the ZIP. */
async function solutionMaker(t) {
  const org = await withSolution(t);
  await withOwnTable(org);
  return async (names) => {
    for (const name of names) await org.call('POST', ...PARTS[name], 204, IN_CONTOSO);
    if (names.includes('app')) await withSiteMap(org, APP, IN_CONTOSO);
    await org.call('POST', 'PublishAllXml', {});
    return exportedZip(org);
  };
}
const present = async ({ call, sim }) =>
  [
    ...['savedquery', 'systemform', 'appmodule'].filter((name) =>
      sim.store
        .tableRows(name)
        .some((row) => [VIEW, FORM, APP].includes(row.savedqueryid ?? row.formid ?? row.appmoduleid)),
    ),
    ...(await call('GET', `${COLUMNS}?$select=LogicalName`, undefined, 200)).value
      .map((column) => column.LogicalName)
      .filter((name) => name === 'xx_extra'),
  ].toSorted();
const withTableRoot = (zip, behavior) =>
  withManifest(zip, (xml) => {
    const root = behavior === null ? '' : `<RootComponent type="1" schemaName="xx_box" behavior="${behavior}" />`;
    return xml.replace(/<RootComponent type="1"[^>]*>/g, '').replace('<RootComponents>', `<RootComponents>${root}`);
  });

test('the own table of a view, form, app or column stays with its rows when their managed Solution goes', async (t) => {
  const org = await organization(t);
  await withOwnTable(org);
  await withRows(org);
  assert.deepEqual(await ownParts(org), UNTOUCHED);
  const zipWith = await solutionMaker(t);
  const brought = [];
  // Each round adds a part to the Solution. The export names the form itself as a root component, and the table for the others.
  for (const [name, part] of [
    ['form', 'systemform'],
    ['app', 'appmodule'],
    ['view', 'savedquery'],
    ['column', 'xx_extra'],
  ]) {
    brought.push(part);
    await importZip(org, await zipWith([name]));
    assert.deepEqual([await present(org), await ownParts(org)], [brought.toSorted(), UNTOUCHED], `import with ${name}`);
    await uninstall(org);
    assert.deepEqual([await present(org), await ownParts(org)], [[], UNTOUCHED], `uninstall with ${name}`);
  }
});

// @test-kind unproven: how Dataverse reads such a file is not recorded; Mirage keeps what no root component claims
test('a table without a root component of its own, or with behavior 1 or 2, stays', async (t) => {
  const org = await organization(t);
  await withOwnTable(org);
  await withRows(org);
  const zip = await (await solutionMaker(t))(['view', 'form', 'column']);
  for (const behavior of [null, 1, 2])
    for (const overwrite of [false, true]) {
      await importZip(org, withTableRoot(zip, behavior), overwrite);
      const message = `behavior ${behavior}, overwrite ${overwrite}`;
      assert.deepEqual(await ownParts(org), UNTOUCHED, message);
      await uninstall(org);
      assert.deepEqual([await present(org), await ownParts(org)], [[], UNTOUCHED], message);
    }
});

// @test-kind unproven: the same rule for what such a file lists beside the parts that it brings
test('columns, keys, relationships and choices that no root component claims stay with their data', async (t) => {
  const maker = await withSolution(t);
  await withOwnTable(maker, IN_CONTOSO);
  const zip = withManifest(await exportedZip(maker), (xml) =>
    xml.replace(/<RootComponents>.*<\/RootComponents>/s, '<RootComponents />'),
  );
  const org = await organization(t);
  await withOwnTable(org);
  await withRows(org);
  for (const overwrite of [false, true]) {
    await importZip(org, zip, overwrite);
    assert.deepEqual(await ownParts(org), UNTOUCHED);
    assert.match(await uninstall(org), /^Components deleted: 0\.$/);
    assert.deepEqual(await ownParts(org), UNTOUCHED);
  }
  // Where the organization has none of it, the Solution brings it all, and takes it along.
  const empty = await organization(t);
  await importZip(empty, zip);
  assert.match(await uninstall(empty), /tables xx_box, xx_line, xx_shelf/);
});

// @test-kind unproven: Dataverse has no sources; the own table stays there by the same rule as over an import
test('the own table stays with its rows when a managed Solution source that names it goes', async (t) => {
  const maker = await withSolution(t);
  await maker.call('POST', 'EntityDefinitions', TABLE, 204, IN_CONTOSO);
  await maker.call('POST', COLUMNS, text('xx_color'), 204, IN_CONTOSO);
  const zip = await exportedZip(maker);
  // The file lists the columns, the primary name among them, but not the key of the table: the table itself is not there.
  for (const [behavior, color] of [
    [0, undefined],
    [1, undefined],
    [null, 'red'],
  ]) {
    const before = await organization(t, [], { stateFile: true });
    await before.call('POST', 'EntityDefinitions', TABLE);
    await before.call('POST', COLUMNS, text('xx_color'));
    await before.call('POST', 'xx_boxes', { xx_name: 'One', xx_color: 'red' });
    await before.sim.close();
    const org = await organization(t, [withTableRoot(zip, behavior)], { dir: before.dir, stateFile: true });
    const rows = async () =>
      (await org.call('GET', 'xx_boxes', undefined, 200)).value.map((row) => [row.xx_name, row.xx_color]);
    assert.deepEqual(await rows(), [['One', 'red']]);
    const message = await uninstall(org);
    assert.deepEqual(await rows(), [['One', color]], `behavior ${behavior}: ${message}`);
  }
});
