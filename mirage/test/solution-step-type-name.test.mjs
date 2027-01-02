// @test-kind contract: a Solution step whose plug-in type id is not exported finds its type by name, qualified or not, and never guesses between two
import test from 'node:test';
import assert from 'node:assert/strict';
import { importSolutionPlugins } from '../lib/solution-plugin-metadata.mjs';
import { parseSchemaDocument } from '../lib/solution-schema.mjs';
import { pluginId } from './plugin-fixture.mjs';

const SHORT = 'Contoso.Plugins.OrderCreate';
const qualified = (assembly, version = '1.0.0.0') =>
  `${SHORT}, ${assembly}, Version=${version}, Culture=neutral, PublicKeyToken=0123456789abcdef`;
const assemblyXml = (index, name, typeName, version = '1.0.0.0') =>
  `<PluginAssembly FullName="${name}, Version=${version}, Culture=neutral, PublicKeyToken=0123456789abcdef" PluginAssemblyId="${pluginId(index)}"><PluginTypes><PluginType Name="${typeName}" PluginTypeId="${pluginId(index + 10)}"/></PluginTypes></PluginAssembly>`;
const imported = (assemblies, typeName, typeId = pluginId(99)) => {
  const xml = `<ImportExportXml>${assemblies.join('')}<SdkMessageProcessingStep Name="Order" SdkMessageProcessingStepId="${pluginId(3)}"><SdkMessageName>Create</SdkMessageName><PluginTypeId>${typeId}</PluginTypeId><PluginTypeName>${typeName}</PluginTypeName><EventHandlerTypeCode>4602</EventHandlerTypeCode><PrimaryEntity>x_order</PrimaryEntity><Stage>40</Stage><Rank>1</Rank><Mode>0</Mode><SupportedDeployment>0</SupportedDeployment></SdkMessageProcessingStep></ImportExportXml>`;
  const facts = parseSchemaDocument(xml, { kind: 'customizations' });
  const { steps, diagnostics } = importSolutionPlugins([
    { documents: [{ file: '/invented/customizations.xml', facts }] },
  ]);
  return { step: steps[0], ambiguous: diagnostics.filter(({ code }) => code === 'PLUGIN_STEP_TYPE_AMBIGUOUS') };
};

test('the assembly-qualified name and the short name find the same plug-in type, on either side', () => {
  for (const [registered, named] of [
    [SHORT, qualified('Contoso.Plugins')],
    [qualified('Contoso.Plugins'), SHORT],
    [SHORT, SHORT],
    // A step keeps the version of its first registration.
    [SHORT, qualified('contoso.plugins', '0.9.0.0')],
  ]) {
    const { step, ambiguous } = imported([assemblyXml(1, 'Contoso.Plugins', registered)], named);
    assert.equal(step.typeId, pluginId(11), `${registered} <- ${named}`);
    assert.deepEqual([step.typeName, step.assemblyName], [SHORT, 'Contoso.Plugins']);
    assert.ok(!step.unsupported, String(step.unsupported));
    assert.deepEqual(ambiguous, []);
  }
});

test('the assembly in the name separates two types of one short name, and a short name stays ambiguous', () => {
  const two = [assemblyXml(1, 'Contoso.Plugins', SHORT), assemblyXml(2, 'Contoso.Legacy', SHORT)];
  assert.equal(imported(two, qualified('Contoso.Legacy')).step.typeId, pluginId(12));
  const { step, ambiguous } = imported(two, SHORT);
  assert.equal(step.typeId, pluginId(99), 'no type is selected');
  assert.equal(step.assemblyId, null);
  assert.ok(step.unsupported);
  assert.equal(ambiguous.length, 1);
  assert.match(ambiguous[0].message, /Contoso\.Plugins 1\.0\.0\.0.*Contoso\.Legacy 1\.0\.0\.0/);
  // The id of the step still decides alone.
  const byId = imported(two, SHORT, pluginId(12));
  assert.deepEqual([byId.step.typeId, byId.ambiguous], [pluginId(12), []]);
});

test('two versions of one assembly are separated by version only, and another assembly never matches', () => {
  const versions = [assemblyXml(1, 'Contoso.Plugins', SHORT), assemblyXml(2, 'Contoso.Plugins', SHORT, '2.0.0.0')];
  assert.equal(imported(versions, qualified('Contoso.Plugins', '2.0.0.0')).step.typeId, pluginId(12));
  assert.equal(imported(versions, qualified('Contoso.Plugins', '3.0.0.0')).ambiguous.length, 1);
  const other = imported([assemblyXml(1, 'Contoso.Plugins', SHORT)], qualified('Contoso.Other'));
  assert.equal(other.step.typeId, pluginId(99));
  assert.ok(other.step.unsupported);
});
