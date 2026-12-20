// @test-kind contract: mirage/docs/data-packs.md lets a preset's mapping entries declare a table's columns ("Solution attributes or mapping fields"); a Solution reload keeps a pack-declared column on a Solution table, and the Solution's own attribute wins on a name both declare
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { importSolutionData, applySolutionData } from '../lib/solution-data.mjs';
import { DataStore } from '../lib/data.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

// A complete table definition: the primary key, the primary name and the standard system columns.
const attribute = (name, type) =>
  `<attribute PhysicalName="${name}"><Type>${type}</Type><LogicalName>${name}</LogicalName></attribute>`;
const ENTITY = `<ImportExportXml><Entities><Entity><Name>sample_app</Name><EntityInfo><entity Name="sample_app"><attributes>${attribute('sample_appid', 'primarykey')}<attribute PhysicalName="sample_name"><Type>nvarchar</Type><LogicalName>sample_name</LogicalName><DisplayMask>PrimaryName|ValidForForm</DisplayMask></attribute>${[
  ['createdon', 'datetime'],
  ['createdby', 'lookup'],
  ['modifiedon', 'datetime'],
  ['modifiedby', 'lookup'],
  ['statecode', 'state'],
  ['statuscode', 'status'],
]
  .map(([name, type]) => attribute(name, type))
  .join(
    '',
  )}</attributes><EntitySetName>sample_apps</EntitySetName></entity></EntityInfo></Entity></Entities></ImportExportXml>`;

test('a pack-declared column on a Solution table survives a Solution reload; Solution attributes win', async (t) => {
  const root = await makeTemporaryDirectory(join(tmpdir(), 'pp-solution-pack-columns-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = join(root, 'customizations.xml');
  await fs.writeFile(file, ENTITY);
  const metadata = await importSolutionData([file]);
  const options = { webApiTables: new Set(['sample_app']) };
  const imported = applySolutionData({ mappings: {}, tables: {} }, metadata, options);
  assert.equal(imported.mappings.sample_app.schemaComplete, true);
  // A pack preset applied over the imported table keeps the Solution mapping and adds its own fields (presets.mjs
  // applyExistingMappings): the mapping is still the Solution's, with the pack's column declarations.
  imported.mappings.sample_app = {
    entitySet: 'sample_apps',
    idColumn: 'sample_appid',
    odataPropertyOrder: ['sample_name', 'sample_appid', 'sample_other'],
    fields: { sample_flag: { type: 'boolean' }, sample_name: { type: 'integer' } },
    ...imported.mappings.sample_app,
  };
  // The next start imports the same Solution again.
  const reloaded = applySolutionData(imported, metadata, options);
  assert.deepEqual(reloaded.mappings.sample_app.odataPropertyOrder, ['sample_name', 'sample_appid', 'sample_other']);
  assert.deepEqual(reloaded.mappings.sample_app.fields, { sample_flag: { type: 'boolean' } });
  assert.ok(Array.isArray(reloaded.mappings.sample_app.metadataSources), 'the mapping stays the Solution mapping');
  const store = new DataStore({ state: reloaded });
  t.after(() => store.close());
  assert.equal(store.columnStatus('sample_app', 'sample_flag'), 'known');
  assert.equal(store.columnStatus('sample_app', 'sample_name'), 'known');
  assert.equal(store.fieldDefinitions('sample_app').sample_name.dataverseType, 'nvarchar', 'the Solution type wins');
  assert.equal(store.columnStatus('sample_app', 'sample_other'), 'unknown', 'a column neither declares');
});
