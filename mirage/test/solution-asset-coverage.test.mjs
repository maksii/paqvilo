// @test-kind contract: the guide's limit of 256 kept imports counts what the state still needs: a former import whose content the next one has is not kept
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { appendSolutionAssetLayer, readSolutionAssetEntries } from '../lib/dataverse-solution-assets.mjs';
import { zipOf } from '../lib/zip-writer.mjs';
import { dropCoveredAssetLayers } from '../lib/solution-asset-coverage.mjs';
import { IN_CONTOSO, SOLUTION, TABLE, id, organization, text, withSolution } from './support/solution-organization.mjs';

const SCRIPT = id('20');
const resource = (key, name, label) =>
  `<WebResource><WebResourceId>{${id(key)}}</WebResourceId><Name>${name}</Name><DisplayName>${label}</DisplayName><WebResourceType>3</WebResourceType><FileName>/WebResources/${name.replace('.', '')}${id(key)}</FileName></WebResource>`;
/** The files of version `version`: a script that says so, and the scripts `others`. */
const filesOf = (version, others = []) => {
  const names = [['20', 'xx_main.js'], ...others];
  return Object.entries({
    '[Content_Types].xml': '<Types />',
    'solution.xml': `<ImportExportXml><SolutionManifest><UniqueName>Tools</UniqueName><Version>1.0.0.${version}</Version><Managed>0</Managed><Publisher><UniqueName>contoso</UniqueName><CustomizationPrefix>xx</CustomizationPrefix></Publisher><RootComponents>${names.map(([, name]) => `<RootComponent type="61" schemaName="${name}" behavior="0" />`).join('')}</RootComponents></SolutionManifest></ImportExportXml>`,
    'customizations.xml': `<ImportExportXml><WebResources>${names.map(([key, name]) => resource(key, name, `Version ${version}`)).join('')}</WebResources></ImportExportXml>`,
    ...Object.fromEntries(
      names.map(([key, name]) => [`WebResources/${name.replace('.', '')}${id(key)}`, `// ${name} ${version}`]),
    ),
  }).map(([name, text]) => ({ name, data: Buffer.from(text) }));
};
const importZip = ({ call }, files) =>
  call('POST', 'ImportSolution', {
    ...{ CustomizationFile: zipOf(files).toString('base64'), ImportJobId: randomUUID() },
    ...{ OverwriteUnmanagedCustomizations: false, PublishWorkflows: false },
  });
const scriptOf = async ({ call }, key = SCRIPT) =>
  Buffer.from(
    (await call('GET', `webresourceset(${key})?$select=content`, undefined, 200)).content,
    'base64',
  ).toString();
const layersOf = ({ sim }) => sim.store.state.dataverse.solutionAssets.layers;

test('an organization that a former version filled with 256 imports takes the next one', async (t) => {
  const org = await organization(t, [], { stateFile: true });
  await importZip(org, filesOf(1));
  const [{ ownerSolutionId: owner }] = layersOf(org);
  await org.sim.store.transact(() => {
    for (let version = 2; version <= 256; version++)
      appendSolutionAssetLayer(org.sim.store.state, owner, filesOf(version), { uniqueName: 'Tools' });
  });
  await org.sim.close();
  const full = await organization(t, [], { dir: org.dir, stateFile: true });
  assert.equal(layersOf(full).length, 256);
  await importZip(full, filesOf(257));
  assert.equal(layersOf(full).length, 1);
  assert.equal(await scriptOf(full), '// xx_main.js 257');
  await full.sim.close();
  const restarted = await organization(t, [], { dir: org.dir, stateFile: true });
  assert.equal(await scriptOf(restarted), '// xx_main.js 257');
});

test('an import that leaves a component out keeps the former one for it', async (t) => {
  const org = await organization(t);
  await importZip(org, filesOf(1, [['21', 'xx_other.js']]));
  for (const version of [2, 3, 4]) await importZip(org, filesOf(version));
  assert.equal(layersOf(org).length, 2);
  assert.deepEqual([await scriptOf(org), await scriptOf(org, id('21'))], ['// xx_main.js 4', '// xx_other.js 1']);
  const answer = await org.call('POST', 'ExportSolution', { SolutionName: 'Tools', Managed: false }, 200);
  const again = await organization(t);
  await importZip(again, readSolutionAssetEntries(Buffer.from(answer.ExportSolutionFile, 'base64')));
  assert.deepEqual([await scriptOf(again), await scriptOf(again, id('21'))], ['// xx_main.js 4', '// xx_other.js 1']);
});

test('the exported versions of a Solution with a table take one place', async (t) => {
  const org = await withSolution(t);
  const add = (route, body) => org.call('POST', route, body, 204, IN_CONTOSO);
  await add('EntityDefinitions', TABLE);
  const logical = TABLE.SchemaName.toLowerCase();
  await add('savedqueries', {
    ...{ savedqueryid: id('30'), name: 'Mine', returnedtypecode: logical, querytype: 0 },
    fetchxml: `<fetch><entity name="${logical}"><attribute name="${logical}id" /></entity></fetch>`,
    layoutxml: '<grid name="resultset"><row name="result" /></grid>',
  });
  await add('webresourceset', { webresourceid: SCRIPT, name: 'xx_main.js', webresourcetype: 3, content: 'Ly8gMQ==' });
  const target = await organization(t);
  for (const version of [1, 2, 3]) {
    await add(`EntityDefinitions(LogicalName='${logical}')/Attributes`, text(`xx_Column${version}`));
    await org.call('PATCH', `savedqueries(${id('30')})`, { name: `Mine ${version}` });
    await org.call('PATCH', `webresourceset(${SCRIPT})`, { content: Buffer.from(`// ${version}`).toString('base64') });
    await org.call('PATCH', `solutions(${SOLUTION})`, { version: `1.0.0.${version}` });
    await org.call('POST', 'PublishAllXml', {});
    const answer = await org.call('POST', 'ExportSolution', { SolutionName: 'Contoso', Managed: true }, 200);
    await importZip(target, readSolutionAssetEntries(Buffer.from(answer.ExportSolutionFile, 'base64')));
    assert.equal(layersOf(target).length, 1, `version ${version}`);
  }
  assert.equal(await scriptOf(target), '// 3');
});

test('only a layer of the same Solution that says nothing more goes', () => {
  const [mine, other] = [id('1'), id('2')];
  const table = (columns) =>
    `<ImportExportXml><Entities><Entity><Name>xx_box</Name><EntityInfo><entity Name="xx_box"><attributes>${columns.map((name) => `<attribute PhysicalName="${name}"><LogicalName>${name}</LogicalName></attribute>`).join('')}</attributes></entity></EntityInfo></Entity></Entities></ImportExportXml>`;
  const files = (columns) => [{ name: 'customizations.xml', data: Buffer.from(table(columns)) }];
  const state = {};
  for (const [owner, columns] of [
    [mine, ['xx_a', 'xx_gone']],
    [mine, ['xx_a']],
    [other, ['xx_a']],
  ])
    appendSolutionAssetLayer(state, owner, files(columns));
  dropCoveredAssetLayers(state, mine, files(['xx_b', 'xx_a']));
  assert.deepEqual(
    state.dataverse.solutionAssets.layers.map((layer) => [layer.ownerSolutionId, layer.sequence]),
    [
      [mine, 1],
      [other, 3],
    ],
  );
});
