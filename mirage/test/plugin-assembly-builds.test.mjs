// @test-kind contract: the pluginAssemblyBuilds setting is a local project contract: a trusted folder of locally built assemblies replaces exported Solution assembly bytes only on a registered identity match
// A Solution export whose committed .dll is older than its step registrations, and a folder of local builds of that
// assembly. Invented schema, assembly, identities and types only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { importSolutionMetadata } from '../lib/solution-metadata.mjs';
import { inspectAssembly } from '../lib/clr-assembly-reader.mjs';
import { parseSetting, resolveCatalogueSettings, runtimeOptions } from '../lib/config-keys.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { CLR_SKIP, clrSdk, compileClr } from './fixtures/clr-sdk.mjs';
import { buildAssembly, fakePublicKey } from './clr-assembly-fixture.mjs';
import { disableSteps, pluginFixture, pluginId } from './plugin-fixture.mjs';

const NAME = 'Invented.WidgetRules';
const FOLDER = `PluginAssemblies/${NAME}`;
const STEP = `plugin-step:${pluginId(3)}`;
const registration = ({ token, fileName = true } = {}) =>
  `<PluginAssembly PluginAssemblyId="{${pluginId(1)}}"><Name>${NAME}</Name>` +
  (token ? `<FullName>${NAME}, Version=1.0.0.0, Culture=neutral, PublicKeyToken=${token}</FullName>` : '') +
  `<Version>1.0.0.0</Version><IsolationMode>2</IsolationMode><SourceType>0</SourceType>` +
  (fileName ? `<FileName>/${FOLDER}/${NAME}.dll</FileName>` : '') +
  `<PluginTypes><PluginType PluginTypeId="{${pluginId(2)}}"><TypeName>${NAME}.Validate</TypeName></PluginType></PluginTypes></PluginAssembly>`;
const image = (types, options = {}) =>
  buildAssembly({
    name: NAME,
    typeRefs: ['System.Object', 'Microsoft.Xrm.Sdk.IPlugin'],
    typeDefs: types.map((full) => ({ full, base: 'System.Object', interfaces: ['Microsoft.Xrm.Sdk.IPlugin'] })),
    ...options,
  });
// The committed file predates the registered type; the local build defines it.
const stale = () => image([`${NAME}.Retired`]);
const current = (options) => image([`${NAME}.Validate`], options);

// Step 3 (Create, PreValidation, fx_widget) only. exported: bytes of the committed .dll or null; builds: { file: bytes }.
async function sources(t, { exported = stale(), builds = null, token, fileName } = {}) {
  const fixture = await pluginFixture(t, { simulator: false });
  await disableSteps(fixture.solution, 4, 11);
  const folder = path.join(fixture.solution, FOLDER);
  await fs.writeFile(path.join(folder, `${NAME}.xml`), registration({ token, fileName }));
  if (exported) await fs.writeFile(path.join(folder, `${NAME}.dll`), exported);
  const buildFolder = path.join(fixture.dir, 'builds');
  if (builds) {
    await fs.mkdir(buildFolder, { recursive: true });
    for (const [file, bytes] of Object.entries(builds)) await fs.writeFile(path.join(buildFolder, file), bytes);
  }
  const metadata = (pluginAssemblyBuilds) =>
    importSolutionMetadata([fixture.solution], { order: 'derived', pluginAssemblyBuilds });
  return { fixture, buildFolder, metadata };
}
const codes = (metadata) => metadata.plugins.diagnostics.map((note) => note.code);
const stepOf = (metadata) => metadata.plugins.steps.find((step) => step.id === pluginId(3));

test('without the setting a registered type the committed .dll lacks keeps its step unsupported', async (t) => {
  const { metadata } = await sources(t, { builds: { [`${NAME}.dll`]: current() } });
  const result = await metadata(null);
  assert.ok(codes(result).includes('PLUGIN_TYPE_NOT_IN_ASSEMBLY'));
  assert.match(stepOf(result).unsupported, /not defined in the exported assembly file/);
});

test('a valid local build replaces the exported bytes, supports the step and joins the fingerprint', async (t) => {
  const build = current();
  const { buildFolder, metadata } = await sources(t, { builds: { [`${NAME}.dll`]: build } });
  const before = await metadata(null);
  const result = await metadata(buildFolder);
  assert.ok(!codes(result).includes('PLUGIN_TYPE_NOT_IN_ASSEMBLY'), JSON.stringify(result.plugins.diagnostics));
  assert.equal(stepOf(result).unsupported, null);
  const note = result.plugins.diagnostics.find((item) => item.code === 'PLUGIN_ASSEMBLY_CONTENT_LOCAL_BUILD');
  assert.deepEqual(
    { file: note.file, typesAdded: note.typesAdded, exportedProblem: note.exportedProblem, severity: note.severity },
    { file: path.join(buildFolder, `${NAME}.dll`), typesAdded: 1, exportedProblem: null, severity: 'info' },
  );
  assert.match(note.sha256, /^[0-9a-f]{64}$/);
  const assembly = result.plugins.assemblies.find((item) => item.id === pluginId(1));
  assert.equal(assembly.content, build.toString('base64'));
  assert.notEqual(result.plugins.fingerprint, before.plugins.fingerprint);
  // A rebuilt file (other bytes, same identity) is another fingerprint, so a new runtime is prepared.
  await fs.writeFile(path.join(buildFolder, `${NAME}.dll`), image([`${NAME}.Validate`, `${NAME}.Helper`]));
  assert.notEqual((await metadata(buildFolder)).plugins.fingerprint, result.plugins.fingerprint);
});

test('a valid local build satisfies a registration whose export has no .dll', async (t) => {
  const { buildFolder, metadata } = await sources(t, { exported: null, builds: { [`${NAME}.dll`]: current() } });
  assert.ok((await metadata(null)).plugins.diagnostics.some((n) => n.code === 'PLUGIN_ASSEMBLY_CONTENT_MISSING'));
  const result = await metadata(buildFolder);
  assert.ok(!codes(result).includes('PLUGIN_ASSEMBLY_CONTENT_MISSING'));
  const note = result.plugins.diagnostics.find((item) => item.code === 'PLUGIN_ASSEMBLY_CONTENT_LOCAL_BUILD');
  assert.equal(note.exportedProblem, 'PLUGIN_ASSEMBLY_CONTENT_MISSING');
  assert.equal(note.typesAdded, 1);
  assert.ok(result.plugins.assemblies.find((item) => item.id === pluginId(1)).content);
});

test('a mismatched or unreadable build is reported and the exported bytes are kept', async (t) => {
  const token = inspectAssembly(current({ publicKey: fakePublicKey })).publicKeyToken;
  const cases = [
    [
      'name',
      { [`${NAME}.dll`]: image([`${NAME}.Validate`], { name: 'Invented.OtherRules' }) },
      {},
      /name Invented\.OtherRules/,
    ],
    ['version', { [`${NAME}.dll`]: current({ version: '1.0.0.1' }) }, {}, /version 1\.0\.0\.1/],
    ['token', { [`${NAME}.dll`]: current() }, { token }, /public key token null/],
    [
      'token',
      { [`${NAME}.dll`]: current({ publicKey: fakePublicKey }) },
      { token: 'null' },
      /public key token [0-9a-f]{16}/,
    ],
    ['image', { [`${NAME}.dll`]: Buffer.from('not an assembly') }, {}, /is not a \.NET assembly/],
  ];
  for (const [label, builds, options, reason] of cases) {
    const { buildFolder, metadata } = await sources(t, { builds, ...options });
    const result = await metadata(buildFolder);
    const note = result.plugins.diagnostics.find((item) => item.code === 'PLUGIN_ASSEMBLY_BUILD_INVALID');
    assert.ok(note, `${label}: ${JSON.stringify(result.plugins.diagnostics)}`);
    assert.match(note.message, reason, label);
    assert.equal(note.severity, 'warning');
    assert.ok(!codes(result).includes('PLUGIN_ASSEMBLY_CONTENT_LOCAL_BUILD'), label);
    assert.ok(codes(result).includes('PLUGIN_TYPE_NOT_IN_ASSEMBLY'), label);
    const assembly = result.plugins.assemblies.find((item) => item.id === pluginId(1));
    assert.equal(assembly.content, stale().toString('base64'), label);
  }
  // A registration's token that the build carries is a match.
  const { buildFolder, metadata } = await sources(t, {
    builds: { [`${NAME}.dll`]: current({ publicKey: fakePublicKey }) },
    token,
  });
  assert.ok(codes(await metadata(buildFolder)).includes('PLUGIN_ASSEMBLY_CONTENT_LOCAL_BUILD'));
});

test('an absent builds folder or build file leaves the exported behaviour unchanged', async (t) => {
  const { fixture, buildFolder, metadata } = await sources(t, { builds: { 'Invented.Unrelated.dll': current() } });
  const without = await metadata(null);
  for (const folder of [buildFolder, path.join(fixture.dir, 'no-such-folder')]) {
    const result = await metadata(folder);
    assert.deepEqual(codes(result), codes(without));
    assert.equal(result.plugins.fingerprint, without.plugins.fingerprint);
    assert.match(stepOf(result).unsupported, /not defined in the exported assembly file/);
  }
});

test('the running host and offline preflight agree on a step the local build supports', async (t) => {
  const { fixture, buildFolder } = await sources(t, { builds: { [`${NAME}.dll`]: current() } });
  const { preflight } = await import('../lib/capability-report.mjs');
  const requirement = async (settings) =>
    (await preflight({ sourceDir: fixture.portal, solutionRoots: [fixture.solution], ...settings })).requirements.find(
      (item) => item.id === STEP,
    );
  const operation = async (settings) => {
    const app = await createSimulator({
      sourceDir: fixture.portal,
      solutionRoots: [fixture.solution],
      stateFile: path.join(fixture.dir, `state-${settings.pluginAssemblyBuilds ? 'build' : 'export'}.json`),
      watch: false,
      ...settings,
    });
    ownedFixture(t).add(() => app.close());
    const { items } = await (
      await fetch(app.url + '/__sim/api/operations', { headers: { 'x-sim-csrf': app.csrf } })
    ).json();
    const { diagnostics } = await (await fetch(app.url + '/__sim/api/diagnostics')).json();
    await app.close();
    return { item: items.find((entry) => entry.key === STEP), diagnostics };
  };
  const exportedOnly = await operation({});
  assert.match(exportedOnly.item.unsupported, /not defined in the exported assembly file/);
  assert.match(JSON.stringify(await requirement({})), /not defined in the exported assembly file/);
  const built = await operation({ pluginAssemblyBuilds: buildFolder });
  assert.ok(!built.item.unsupported, JSON.stringify(built.item));
  assert.equal(built.item.defaultMode, 'clr');
  assert.ok(built.diagnostics.some((note) => note.code === 'PLUGIN_ASSEMBLY_CONTENT_LOCAL_BUILD'));
  const offline = await requirement({ pluginAssemblyBuilds: buildFolder });
  assert.doesNotMatch(JSON.stringify(offline), /not defined in the/);
  assert.equal(offline.resolution.mode, 'clr');
});

test('pluginAssemblyBuilds resolves against the catalogue or project folder', () => {
  const configDir = path.resolve('/invented/catalogue');
  const catalogue = resolveCatalogueSettings({ pluginAssemblyBuilds: 'build/plugins' }, { configDir });
  assert.equal(runtimeOptions({ catalogue }).pluginAssemblyBuilds, path.join(configDir, 'build/plugins'));
  const project = path.resolve('/invented/project');
  assert.equal(parseSetting('pluginAssemblyBuilds', './out', { base: project }), path.join(project, 'out'));
  assert.throws(() => parseSetting('pluginAssemblyBuilds', ''), /pluginAssemblyBuilds/);
  assert.throws(() => parseSetting('pluginAssemblyBuilds', ['a']), /pluginAssemblyBuilds/);
});

const code = (note) => `using System; using Microsoft.Xrm.Sdk;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace Invented.WidgetRules {
  public sealed class ${note === 'local build ran' ? 'Validate' : 'Retired'} : IPlugin {
    public void Execute(IServiceProvider services) {
      var context = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
      ((Entity)context.InputParameters["Target"])["fx_note"] = "${note}";
    }
  }
}`;

test('in clr mode a step whose type only the local build defines runs the build', { skip: CLR_SKIP }, async (t) => {
  const fixture = await pluginFixture(t),
    initial = fixture.app.store.snapshot();
  await fixture.app.close();
  await disableSteps(fixture.solution, 4, 11);
  const folder = path.join(fixture.solution, FOLDER),
    builds = path.join(fixture.dir, 'builds');
  await fs.mkdir(builds);
  await fs.writeFile(path.join(folder, `${NAME}.xml`), registration());
  const compile = async (note, out) => {
    const file = path.join(fixture.dir, `${path.basename(path.dirname(out))}.cs`);
    await fs.writeFile(file, code(note));
    compileClr(file, out, { references: [clrSdk(), 'System.Runtime.Serialization.dll'] });
  };
  await compile('exported bytes ran', path.join(folder, `${NAME}.dll`));
  await compile('local build ran', path.join(builds, `${NAME}.dll`));
  const app = await createSimulator({
    sourceDir: fixture.portal,
    solutionRoots: [fixture.solution],
    initial,
    watch: false,
    pluginAssemblyBuilds: builds,
  });
  ownedFixture(t).add(() => app.close());
  const response = await fetch(app.url + '/_api/fx_widgets', {
    method: 'POST',
    headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
    body: JSON.stringify({ fx_title: 'Built' }),
  });
  assert.equal(response.status, 204, await response.clone().text());
  assert.equal(app.store.snapshot().tables.fx_widget.at(-1).fx_note, 'local build ran');
});
