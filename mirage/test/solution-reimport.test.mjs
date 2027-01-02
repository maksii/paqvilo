// @test-kind contract: Learn "Import solutions": an exported solution can be imported, and an unmanaged import overwrites the existing customizations of a component
// An exported Solution goes into another organization and out of it again, and an import over a table that is there.
import test from 'node:test';
import assert from 'node:assert/strict';
import { childText, descendants } from '../lib/solution-xml.mjs';
import { IN_CONTOSO, TABLE, id, label, organization, text, withSolution } from './support/solution-organization.mjs';

const importInto = (org, zip, extra = {}) =>
  org.call('POST', 'ImportSolution', {
    ...{ CustomizationFile: zip.toString('base64'), OverwriteUnmanagedCustomizations: false, PublishWorkflows: false },
    ...{ ImportJobId: id('90'), ...extra },
  });
const labels = (value) => Object.fromEntries(value.LocalizedLabels.map((item) => [item.LanguageCode, item.Label]));
const namesOf = async (org, table) => {
  const read = await org.call('GET', `EntityDefinitions(LogicalName='${table}')`, undefined, 200);
  return [read.DisplayName, read.DisplayCollectionName, read.Description].map((value) => labels(value)[1033]);
};

test('a standard table goes through an export and an import twice, its platform columns stated as no custom ones', async (t) => {
  const source = await withSolution(t);
  const account = "EntityDefinitions(LogicalName='account')";
  const { MetadataId } = await source.call('GET', `${account}?$select=MetadataId`, undefined, 200);
  const whole = { ComponentId: MetadataId, ComponentType: 1, DoNotIncludeSubcomponents: false };
  await source.call(
    'POST',
    'AddSolutionComponent',
    { ...whole, SolutionUniqueName: 'Contoso', AddRequiredComponents: false },
    200,
  );
  await source.call('POST', `${account}/Attributes`, text('xx_extra'), 204, IN_CONTOSO);

  let { zip } = await source.exported();
  for (let round = 0; round < 2; round += 1) {
    const org = await organization(t);
    await importInto(org, zip);
    const extra = await org.call('GET', `${account}/Attributes(LogicalName='xx_extra')`, undefined, 200);
    assert.equal(extra.IsCustomAttribute, true);
    const next = await org.exported();
    assert.deepEqual(
      descendants(next.xml('customizations.xml'), 'attribute').map((column) => [
        column.attrs.PhysicalName,
        childText(column, 'IsCustomField'),
      ]),
      [
        ['name', '0'],
        ['xx_extra', '1'],
      ],
    );
    zip = next.zip;
  }
});

test('an unmanaged import gives an existing table the names of the archive, and keeps what the archive leaves out', async (t) => {
  const source = await withSolution(t);
  await source.call('POST', 'EntityDefinitions', TABLE, 204, IN_CONTOSO);
  const { zip } = await source.exported();
  const target = await organization(t);
  await target.call('POST', 'EntityDefinitions', {
    ...{ ...TABLE, DisplayName: label('Crate'), DisplayCollectionName: label('Crates') },
    Description: label('Kept'),
  });
  await importInto(target, zip);
  assert.deepEqual(await namesOf(target, 'xx_box'), ['Box', 'Boxes', 'Kept']);
});

test('the connections flag of a table is set by an update and goes through an export and an import', async (t) => {
  const source = await withSolution(t);
  const box = "EntityDefinitions(LogicalName='xx_box')";
  const enabled = async (org) => (await org.call('GET', box, undefined, 200)).IsConnectionsEnabled.Value;
  await source.call('POST', 'EntityDefinitions', TABLE, 204, IN_CONTOSO);
  assert.equal(await enabled(source), false);
  await source.call('PUT', box, { IsConnectionsEnabled: { Value: true, CanBeChanged: true } }, 204, IN_CONTOSO);
  assert.equal(await enabled(source), true);
  const { zip } = await source.exported();
  const target = await organization(t);
  await importInto(target, zip);
  assert.equal(await enabled(target), true);
});

test('an unmanaged import gives a standard table the names of the archive', async (t) => {
  const source = await withSolution(t);
  const names = { DisplayName: label('Client'), DisplayCollectionName: label('Clients'), Description: label('Buys') };
  await source.call('PUT', "EntityDefinitions(LogicalName='account')", names, 204, IN_CONTOSO);
  const { zip } = await source.exported();
  const target = await organization(t);
  await importInto(target, zip);
  assert.deepEqual(await namesOf(target, 'account'), ['Client', 'Clients', 'Buys']);
});
