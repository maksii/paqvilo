// @test-kind contract: Learn "Import solutions": an exported solution can be imported, and an unmanaged import overwrites the existing customizations of a component
// An exported Solution goes into another organization and out of it again, and an import over a table that is there.
import test from 'node:test';
import assert from 'node:assert/strict';
import { childText, descendants } from '../lib/solution-xml.mjs';
import { IN_CONTOSO, id, organization, text, withSolution } from './support/solution-organization.mjs';

const importInto = (org, zip, extra = {}) =>
  org.call('POST', 'ImportSolution', {
    ...{ CustomizationFile: zip.toString('base64'), OverwriteUnmanagedCustomizations: false, PublishWorkflows: false },
    ...{ ImportJobId: id('90'), ...extra },
  });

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
