// @test-kind contract: mirage inspect hints at plug-in assemblies that refer to an HTTP client type, on invented exports
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runMirageCommand } from '../cli-command.mjs';
import { inspectAssembly } from '../lib/clr-assembly-reader.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { buildAssembly } from './clr-assembly-fixture.mjs';

const IPLUGIN = 'Microsoft.Xrm.Sdk.IPlugin';
const guid = (number) => `d5200000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const image = (name, typeRefs) =>
  buildAssembly({
    name,
    typeRefs: [IPLUGIN, ...typeRefs],
    typeDefs: [{ full: `${name}.Notify`, interfaces: [IPLUGIN] }],
  });
const registration = (name, number) => `<PluginAssembly PluginAssemblyId="{${guid(number)}}">
<Name>${name}</Name><Version>1.0.0.0</Version><SourceType>0</SourceType><FileName>/PluginAssemblies/${name}/${name}.dll</FileName>
<PluginTypes><PluginType Name="${name}.Notify" PluginTypeId="{${guid(number + 10)}}"/></PluginTypes></PluginAssembly>`;

test('the reader names the HTTP client types that an assembly refers to, once and in order', () => {
  const facts = inspectAssembly(
    image('Contoso.Http', ['System.Net.WebClient', 'System.Net.Http.HttpClient', 'System.Net.Http.HttpClient']),
  );
  assert.deepEqual(facts.httpTypes, ['System.Net.Http.HttpClient', 'System.Net.WebClient']);
  assert.deepEqual(inspectAssembly(image('Contoso.Plain', ['System.Net.Cookie'])).httpTypes, []);
});

test('inspect lists one info hint for the calling assembly with its steps, and none for the other', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-http-hint-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const files = {
    'portal/website.yml': 'adx_websiteid: fixture\nadx_name: Orders\n',
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\n',
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>Orders</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    'solution/PluginAssemblies/Contoso.Http/Contoso.Http.xml': registration('Contoso.Http', 1),
    'solution/PluginAssemblies/Contoso.Http/Contoso.Http.dll': image('Contoso.Http', ['System.Net.Http.HttpClient']),
    'solution/PluginAssemblies/Contoso.Plain/Contoso.Plain.xml': registration('Contoso.Plain', 2),
    'solution/PluginAssemblies/Contoso.Plain/Contoso.Plain.dll': image('Contoso.Plain', []),
    'solution/SdkMessageProcessingSteps/notify.xml': `<SdkMessageProcessingStep Name="Notify" SdkMessageProcessingStepId="{${guid(30)}}">
<SdkMessageId>{9ebdbb1b-ea3e-db11-86a7-000a3a5473e8}</SdkMessageId><PluginTypeName>Contoso.Http.Notify, Contoso.Http</PluginTypeName>
<PluginTypeId>${guid(11)}</PluginTypeId><PrimaryEntity>x_order</PrimaryEntity><Mode>0</Mode><Rank>1</Rank><Stage>40</Stage></SdkMessageProcessingStep>`,
  };
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), body);
  }
  let printed = '';
  const code = await runMirageCommand(
    ['inspect', '--source', path.join(root, 'portal'), '--solution-root', path.join(root, 'solution'), '--json'],
    { stdout: { write: (text) => (printed += text) }, stderr: { write() {} }, cwd: root },
  );
  const report = JSON.parse(printed);
  assert.equal(code, 0, 'a hint does not fail the command');
  const hints = report.diagnostics.filter((item) => item.code === 'PLUGIN_ASSEMBLY_HTTP_REFERENCE');
  assert.equal(hints.length, 1);
  assert.equal(hints[0].severity, 'info');
  assert.equal(hints[0].assemblyId, guid(1));
  assert.deepEqual(hints[0].httpTypes, ['System.Net.Http.HttpClient']);
  assert.deepEqual(hints[0].stepIds, [guid(30)]);
  assert.match(hints[0].message, /may call a service over HTTP.*Contoso\.Http\.Notify.*a branch that never runs/);
});
