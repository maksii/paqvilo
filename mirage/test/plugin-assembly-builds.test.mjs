// @test-kind contract: the pluginAssemblyBuilds setting is a local project contract: a trusted folder of locally built assemblies replaces exported Solution assembly bytes only on a registered identity match
// A Solution export whose committed .dll is older than its step registrations, and a folder of local builds of that
// assembly. Invented schema, assembly, identities and types only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { loadProjectConfig } from '../lib/project-config.mjs';
import { importSolutionMetadata } from '../lib/solution-metadata.mjs';
import { inspectAssembly } from '../lib/clr-assembly-reader.mjs';
import { parseSetting, resolveCatalogueSettings, runtimeOptions } from '../lib/config-keys.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { sourceWorktreeFixture } from '../../test/helpers/source-worktree.mjs';
import { boundedCommand } from '../../test/helpers/bounded-command.mjs';
import { withoutToolkitEnvironment } from '../../test/fixture.mjs';
import { bootstrapReport, formatReport, resolveReportInputs } from '../bootstrap-report.mjs';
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
    assert.deepEqual(
      codes(result).filter((code) => code !== 'PLUGIN_ASSEMBLY_BUILD_MISSING'),
      codes(without),
    );
    assert.equal(result.plugins.fingerprint, without.plugins.fingerprint);
    assert.match(stepOf(result).unsupported, /not defined in the exported assembly file/);
  }
});

// The exported registrations of two assemblies, one signed; only the first has a local build.
async function twoAssemblies(t) {
  const { fixture, buildFolder, metadata } = await sources(t, { builds: { [`${NAME}.dll`]: current() } });
  const other = 'Invented.GadgetRules';
  const folder = path.join(fixture.solution, 'PluginAssemblies', other);
  const file = path.join(folder, `${other}.xml`);
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(
    file,
    `<PluginAssembly PluginAssemblyId="{${pluginId(40)}}" FullName="${other}, Version=2.1.0.0, Culture=neutral, PublicKeyToken=0123456789ABCDEF">` +
      `<IsolationMode>2</IsolationMode><SourceType>0</SourceType><FileName>/PluginAssemblies/${other}/${other}.dll</FileName></PluginAssembly>`,
  );
  await fs.writeFile(path.join(folder, `${other}.dll`), current({ name: other, version: '2.1.0.0' }));
  return { fixture, buildFolder, metadata, other, file };
}

test('a registered assembly without a local build is reported by name when builds are configured', async (t) => {
  const { fixture, buildFolder, metadata, other } = await twoAssemblies(t);
  const missing = (result) =>
    result.plugins.diagnostics
      .filter(({ code }) => code === 'PLUGIN_ASSEMBLY_BUILD_MISSING')
      .map(({ severity, assemblyId, file }) => ({ severity, assemblyId, file }));
  const result = await metadata(buildFolder);
  const file = path.join(buildFolder, `${other}.dll`);
  assert.deepEqual(missing(result), [{ severity: 'warning', assemblyId: pluginId(40), file }]);
  assert.match(
    result.plugins.diagnostics.find(({ code }) => code === 'PLUGIN_ASSEMBLY_BUILD_MISSING').message,
    /assembly Invented\.GadgetRules has no local build/,
  );
  assert.ok(result.plugins.assemblies.find(({ id }) => id === pluginId(40)).content, 'the exported file still runs');
  assert.deepEqual(missing(await metadata(null)), [], 'without the setting nothing is missing');
  const app = await createSimulator({
    sourceDir: fixture.portal,
    solutionRoots: [fixture.solution],
    pluginAssemblyBuilds: buildFolder,
    watch: false,
  });
  ownedFixture(t).add(() => app.close());
  const { diagnostics } = await (await fetch(app.url + '/_sim/api/diagnostics')).json();
  assert.deepEqual(
    diagnostics.filter(({ code }) => code === 'PLUGIN_ASSEMBLY_BUILD_MISSING').map((note) => note.file),
    [file],
  );
  await fs.writeFile(file, current({ name: other, version: '2.1.0.0', publicKey: fakePublicKey }));
  assert.deepEqual(missing(await metadata(buildFolder)), [], 'an unusable build is reported as invalid instead');
});

test('readSolutionPluginAssemblies lists the registered assemblies with their identity and Solution files', async (t) => {
  const { fixture, other, file } = await twoAssemblies(t);
  const { readSolutionPluginAssemblies } = await import('../api.mjs');
  const expected = [
    {
      id: pluginId(40),
      name: other,
      version: '2.1.0.0',
      publicKeyToken: '0123456789abcdef',
      sourceFile: file,
      binaryPath: `/PluginAssemblies/${other}/${other}.dll`,
    },
    {
      id: pluginId(1),
      name: NAME,
      version: '1.0.0.0',
      publicKeyToken: null,
      sourceFile: path.join(fixture.solution, FOLDER, `${NAME}.xml`),
      binaryPath: `/${FOLDER}/${NAME}.dll`,
    },
  ];
  assert.deepEqual(await readSolutionPluginAssemblies([fixture.solution]), expected);
  assert.deepEqual(await readSolutionPluginAssemblies(fixture.solution), expected);
  assert.deepEqual(await readSolutionPluginAssemblies([]), []);
});

test('an explicit plug-in source cannot silently use a valid exported DLL for a missing or incompatible build', async (t) => {
  const { fixture, buildFolder } = await sources(t, { exported: current() });
  const roots = [fixture.solution];
  const options = { pluginAssemblyBuilds: buildFolder, selectedPluginRoot: fixture.dir };
  const file = path.join(buildFolder, `${NAME}.dll`);
  const read = () => importSolutionMetadata(roots, options);
  await assert.rejects(read(), /Invented\.WidgetRules\.dll.*missing/);
  await fs.mkdir(buildFolder);
  for (const [bytes, reason] of [
    [Buffer.from('invalid'), /not a \.NET assembly/],
    [current({ version: '2.0.0.0' }), /version 2\.0\.0\.0/],
    [stale(), /Invented\.WidgetRules\.Validate/],
    [current({ typeDefs: [{ full: `${NAME}.Validate`, base: 'System.Object' }] }), /Invented\.WidgetRules\.Validate/],
    [
      current({
        typeRefs: ['System.Activities.CodeActivity'],
        typeDefs: [{ full: `${NAME}.Validate`, base: 'System.Activities.CodeActivity' }],
      }),
      /Invented\.WidgetRules\.Validate.*IPlugin/,
    ],
  ]) {
    await fs.writeFile(file, bytes);
    await assert.rejects(read(), reason);
  }
  const build = current();
  await fs.writeFile(file, build);
  const { validateSelectedPluginBuilds } = await import('../lib/solution-metadata.mjs');
  const provenance = await validateSelectedPluginBuilds(roots, buildFolder, { root: fixture.dir });
  assert.deepEqual(provenance, [
    {
      assemblyId: pluginId(1),
      name: NAME,
      version: '1.0.0.0',
      file,
      sha256: createHash('sha256').update(build).digest('hex'),
    },
  ]);
  const metadata = await read();
  assert.equal(metadata.plugins.assemblies[0].content, build.toString('base64'));
  assert.equal(
    metadata.plugins.diagnostics.find((note) => note.code === 'PLUGIN_ASSEMBLY_CONTENT_LOCAL_BUILD').sha256,
    provenance[0].sha256,
  );
  await assert.rejects(
    validateSelectedPluginBuilds([], buildFolder, { root: fixture.dir }),
    /no registered plug-in assemblies/i,
  );
});

// @test-kind security: a selected worktree cannot redirect its trusted build directory to a sibling.
test('an explicit plug-in source rejects a linked build directory outside the selected root', async (t) => {
  const { fixture, buildFolder } = await sources(t, { builds: { [`${NAME}.dll`]: current() } });
  const selectedPluginRoot = path.join(fixture.dir, 'selected');
  const pluginAssemblyBuilds = path.join(selectedPluginRoot, 'build');
  await fs.mkdir(selectedPluginRoot);
  await fs.symlink(buildFolder, pluginAssemblyBuilds, 'junction');
  await assert.rejects(
    importSolutionMetadata([fixture.solution], { selectedPluginRoot, pluginAssemblyBuilds }),
    /outside the selected plug-in worktree/,
  );
});

test('explicit plug-in selection fails in both preflight and startup if the checked build disappears', async (t) => {
  const { fixture, buildFolder } = await sources(t, { exported: current(), builds: { [`${NAME}.dll`]: current() } });
  const { preflight } = await import('../lib/capability-report.mjs');
  const options = {
    solutionRoots: [fixture.solution],
    sourceDir: fixture.portal,
    pluginAssemblyBuilds: buildFolder,
    selectedPluginRoot: fixture.dir,
    stateFile: path.join(fixture.dir, 'state.json'),
    watch: false,
  };
  await preflight(options);
  await fs.rename(buildFolder, path.join(fixture.dir, 'previous-build'));
  await assert.rejects(preflight(options), /Invented\.WidgetRules\.dll.*missing/);
  await assert.rejects(createSimulator(options), /Invented\.WidgetRules\.dll.*missing/);
});

// @test-kind security: report generation cannot overwrite a selected trusted DLL, even in a separate checkout.
test('bootstrap report reads only the selected build checkout and keeps the original Solution registration', async (t) => {
  withoutToolkitEnvironment(t);
  const { fixture } = await sources(t);
  await fs.mkdir(path.join(fixture.portal, 'web-pages'));
  const { configDir, repo, dev } = sourceWorktreeFixture(t);
  const config = path.join(configDir, 'paqvilo.config.yml');
  const site = {
    source: fixture.portal,
    environments: { local: 'https://portal.example.test' },
    mirage: { solutionRoots: [fixture.solution], pluginAssemblyBuilds: path.join(repo, 'build') },
    sourceProfiles: { preview: { plugins: { repo, branch: 'feature/dev' } } },
  };
  await fs.writeFile(config, JSON.stringify({ sites: { widget: site } }));
  const selected = path.join(dev, 'build');
  await fs.mkdir(selected);
  const file = path.join(selected, `${NAME}.dll`);
  const bytes = current();
  await fs.writeFile(file, bytes);
  const options = { config, site: 'widget', env: 'local' };
  const inputs = await resolveReportInputs({ ...options, 'source-profile': 'preview' });
  assert.notEqual(inputs.cacheFile, (await resolveReportInputs(options)).cacheFile);
  const report = await bootstrapReport(inputs, { noCache: true });
  assert.equal(report.inputs.sourceSelection.plugins.branch, 'feature/dev');
  assert.deepEqual(report.inputs.solutionRoots, [fixture.solution]);
  assert.equal(report.inputs.pluginBuilds[0].file, await fs.realpath(file));
  assert.equal(report.inputs.pluginBuilds[0].sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.ok(formatReport(report).includes(report.inputs.pluginBuilds[0].sha256));
  const result = await boundedCommand(t, process.execPath, [
    path.join(import.meta.dirname, '../bootstrap-report.mjs'),
    '--config',
    config,
    '--site',
    'widget',
    '--env',
    'local',
    '--source-profile',
    'preview',
    '--no-cache',
    '--output',
    file,
  ]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Report output must be outside/);
  assert.deepEqual(await fs.readFile(file), bytes);
  await assert.rejects(resolveReportInputs({ config, source: fixture.portal, 'source-profile': 'preview' }), /--site/);
  const project = path.join(configDir, 'mirage.project.yml');
  await fs.writeFile(project, JSON.stringify({ version: 1, portals: [fixture.portal], solutions: [fixture.solution] }));
  assert.equal((await resolveReportInputs({ project, 'source-profile': 'default' })).sourceDir, fixture.portal);
  await assert.rejects(resolveReportInputs({ project, 'source-profile': 'preview' }), /--source-profile.*--project/);
});

test('portal and standalone report imported DLL bytes across edits, rejected reloads and successful reloads', async (t) => {
  const build = current();
  const changed = current({ publicKey: fakePublicKey });
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const { fixture, buildFolder } = await sources(t, { builds: { [`${NAME}.dll`]: build } });
  const file = path.join(buildFolder, `${NAME}.dll`);
  for (const runtime of [{ sourceDir: fixture.portal }, { runtime: { kind: 'model-driven' } }]) {
    await fs.writeFile(file, build);
    const app = await createSimulator({
      ...runtime,
      solutionRoots: [fixture.solution],
      pluginAssemblyBuilds: buildFolder,
      selectedPluginRoot: fixture.dir,
      projectRoot: fixture.dir,
      watch: false,
    });
    try {
      const selected = () => app.selectedPluginBuilds()[0];
      assert.equal(selected().file, file);
      assert.equal(selected().sha256, digest(build));
      await fs.writeFile(file, stale());
      await assert.rejects(app.reload(), /Invented\.WidgetRules\.Validate/);
      assert.equal(selected().sha256, digest(build));
      await fs.writeFile(file, changed);
      assert.equal(selected().sha256, digest(build));
      await app.reload();
      assert.equal(selected().sha256, digest(changed));
    } finally {
      await app.close();
    }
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
  for (const selectedPluginRoot of [undefined, fixture.dir]) {
    const app = await createSimulator({
      sourceDir: fixture.portal,
      solutionRoots: [fixture.solution],
      initial: structuredClone(initial),
      watch: false,
      pluginAssemblyBuilds: builds,
      selectedPluginRoot,
    });
    ownedFixture(t).add(() => app.close());
    const response = await fetch(app.url + '/_api/fx_widgets', {
      method: 'POST',
      headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
      body: JSON.stringify({ fx_title: 'Built' }),
    });
    assert.equal(response.status, 204, await response.clone().text());
    assert.equal(app.store.snapshot().tables.fx_widget.at(-1).fx_note, 'local build ran');
    await app.close();
  }
});

test('pluginAssemblySources warns about newer C# files without loading or compiling them', async (t) => {
  const { fixture, buildFolder } = await sources(t, { builds: { [NAME + '.dll']: current() } });
  const root = path.join(fixture.dir, 'src');
  const nested = path.join(root, 'rules');
  await fs.mkdir(nested, { recursive: true });
  await fs.mkdir(path.join(root, 'obj'));
  await fs.writeFile(path.join(root, 'obj', 'generated.cs'), 'ignored');
  const file = path.join(nested, 'Rule.cs');
  await fs.writeFile(file, 'not a real program');
  const settings = { pluginAssemblyBuilds: buildFolder, pluginAssemblySources: root };
  const scan = () => importSolutionMetadata([fixture.solution], settings);
  const then = new Date(2020, 0, 1);
  const later = new Date(2020, 0, 2);
  await fs.utimes(path.join(buildFolder, NAME + '.dll'), then, then);
  await fs.utimes(file, later, later);
  const result = await scan();
  const stale = result.plugins.diagnostics.find(({ code }) => code === 'PLUGIN_ASSEMBLY_BUILD_STALE');
  assert.equal(stale?.severity, 'warning');
  assert.equal(stale.sourceFile, file);
  assert.equal(stale.file, path.join(buildFolder, NAME + '.dll'));
  assert.ok(codes(result).includes('PLUGIN_ASSEMBLY_CONTENT_LOCAL_BUILD'));
  await fs.utimes(file, then, then);
  assert.ok(!codes(await scan()).includes('PLUGIN_ASSEMBLY_BUILD_STALE'));
  assert.equal(parseSetting('pluginAssemblySources', 'src', { base: fixture.dir }), root);
  const catalogue = resolveCatalogueSettings({ pluginAssemblySources: 'src' }, { configDir: fixture.dir });
  assert.equal(runtimeOptions({ catalogue }).pluginAssemblySources, root);
});

test('pluginAssemblySources validates every source path and resolves each against its declaring file', () => {
  const base = path.resolve('project/config');
  const relative = ['../RepoA/Plugins', '../RepoB/Plugins', '../RepoC/Plugins'];
  const expected = relative.map((name) => path.resolve(base, name));
  assert.deepEqual(parseSetting('pluginAssemblySources', relative, { base }), expected);
  const catalogue = resolveCatalogueSettings({ pluginAssemblySources: relative }, { configDir: base });
  assert.deepEqual(runtimeOptions({ catalogue }).pluginAssemblySources, expected);
  for (const invalid of [[], ['src', ''], [null], ['src', 1], ['src', 'bad\npath'], [['nested']]])
    assert.throws(() => parseSetting('pluginAssemblySources', invalid), /pluginAssemblySources/);
});

test('pluginAssemblySources accepts mixed anchors and rejects malformed or rooted sourceRoot paths', () => {
  const configDir = path.resolve('project/config');
  const sourceRoot = path.resolve('project/checkout/Portals');
  const relative = { sourceRoot: '../SolutionA/src' };
  const resolve = (value) =>
    resolveCatalogueSettings({ pluginAssemblySources: value }, { configDir, sourceRoot }).pluginAssemblySources;
  assert.deepEqual(resolve(['shared', relative]), [
    path.resolve(configDir, 'shared'),
    path.resolve(sourceRoot, relative.sourceRoot),
  ]);
  assert.equal(resolve(relative), path.resolve(sourceRoot, relative.sourceRoot));
  assert.deepEqual(parseSetting('pluginAssemblySources', [relative], { base: configDir }), [
    path.resolve(configDir, relative.sourceRoot),
  ]);
  for (const invalid of [
    {},
    { source: 'src' },
    { ...relative, extra: 'src' },
    ...['', false, null, [], 'bad\npath', '/root', 'C:/root', 'C:root', '\\\\server\\share'].map((sourceRoot) => ({
      sourceRoot,
    })),
  ]) {
    assert.throws(() => parseSetting('pluginAssemblySources', ['src', invalid]), /pluginAssemblySources\[1\]/);
    assert.throws(() => resolve(invalid), /pluginAssemblySources/);
  }
});

async function writeSource(folder, day) {
  await fs.mkdir(folder, { recursive: true });
  const file = path.join(folder, 'Rule.cs');
  await fs.writeFile(file, '// Invented source');
  const date = new Date(2020, 0, day);
  await fs.utimes(file, date, date);
  return file;
}

test('sourceRoot C# folders follow personal checkouts and selected portal worktree siblings in reports', async (t) => {
  withoutToolkitEnvironment(t);
  const { fixture, buildFolder } = await sources(t, { builds: { [NAME + '.dll']: current() } });
  const { configDir, repo, git } = sourceWorktreeFixture(t);
  const config = path.join(configDir, 'paqvilo.config.yml');
  const preview = path.join(configDir, 'preview', 'Portals');
  git('worktree', 'add', '-qb', 'preview', preview);
  await fs.mkdir(path.join(fixture.portal, 'web-pages'));
  for (const root of [repo, preview]) await fs.cp(fixture.portal, path.join(root, 'site'), { recursive: true });
  const pathFromRoot = '../SolutionA/src';
  const shared = path.join(configDir, 'shared');
  const mainFile = await writeSource(path.resolve(repo, pathFromRoot), 5);
  const previewFile = await writeSource(path.resolve(preview, pathFromRoot), 4);
  await writeSource(shared, 1);
  const build = path.join(buildFolder, NAME + '.dll');
  const date = new Date(2020, 0, 3);
  await fs.utimes(build, date, date);
  const mirage = {
    solutionRoots: [fixture.solution],
    pluginAssemblyBuilds: buildFolder,
    pluginAssemblySources: ['shared', { sourceRoot: pathFromRoot }],
  };
  const site = {
    source: 'site',
    environments: { local: 'https://widget.example.invalid' },
    sourceProfiles: { preview: { portal: { branch: 'preview' } } },
  };
  await fs.writeFile(config, JSON.stringify({ sourceRoot: 'wrong', defaults: { mirage }, sites: { widget: site } }));
  await fs.writeFile(path.join(configDir, '.env'), 'PAQVILO_SOURCE_ROOT=main\n');
  for (const [profile, file] of [
    ['default', mainFile],
    ['preview', previewFile],
  ]) {
    const inputs = await resolveReportInputs({ config, site: 'widget', 'source-profile': profile });
    assert.deepEqual(inputs.pluginAssemblySources, [shared, path.dirname(file)]);
    const { diagnostics } = await bootstrapReport(inputs, { noCache: true });
    assert.deepEqual(
      diagnostics.filter((note) => note.code === 'PLUGIN_ASSEMBLY_BUILD_STALE').map((note) => note.sourceFile),
      [file],
    );
    assert.ok(!diagnostics.some((note) => note.code === 'PLUGIN_ASSEMBLY_SOURCES_UNAVAILABLE'));
  }
  const projectFile = path.join(configDir, 'nested', 'project.yml');
  await fs.mkdir(path.dirname(projectFile));
  await fs.writeFile(projectFile, 'version: 2\nextends: ../paqvilo.config.yml\nruntime: {kind: model-driven}\n');
  assert.deepEqual((await loadProjectConfig(projectFile)).pluginAssemblySources, [shared, path.dirname(mainFile)]);
});

test('a sibling plug-in repository moves explicit sourceRoot entries with trusted builds only', async (t) => {
  withoutToolkitEnvironment(t);
  const { fixture } = await sources(t);
  await fs.mkdir(path.join(fixture.portal, 'web-pages'));
  const { configDir, repo, dev } = sourceWorktreeFixture(t);
  const config = path.join(configDir, 'paqvilo.config.yml');
  const file = await writeSource(path.join(dev, 'src'), 4);
  await writeSource(path.join(repo, 'src'), 6);
  const selected = path.join(dev, 'builds');
  await fs.mkdir(selected);
  const build = path.join(selected, NAME + '.dll');
  await fs.writeFile(build, current());
  const date = new Date(2020, 0, 3);
  await fs.utimes(build, date, date);
  const mirage = {
    solutionRoots: [fixture.solution],
    pluginAssemblyBuilds: 'main/builds',
    pluginAssemblySources: [{ sourceRoot: '../main/src' }],
  };
  const site = {
    source: fixture.portal,
    environments: { local: 'https://widget.example.invalid' },
    mirage,
    sourceProfiles: { preview: { plugins: { repo: 'main', branch: 'feature/dev' } } },
  };
  await fs.writeFile(config, JSON.stringify({ sourceRoot: 'Portals', sites: { widget: site } }));
  const result = await boundedCommand(t, process.execPath, [
    path.join(import.meta.dirname, '../bootstrap-report.mjs'),
    '--config',
    config,
    '--site',
    'widget',
    '--source-profile',
    'preview',
    '--no-cache',
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(file), result.stdout);
  assert.ok(result.stdout.includes(build));
});

test('portal, CLI and standalone report the latest source across repositories, including on reload', async (t) => {
  withoutToolkitEnvironment(t);
  const { fixture, buildFolder } = await sources(t, { builds: { [NAME + '.dll']: current() } });
  await fs.mkdir(path.join(fixture.portal, 'web-pages'));
  const config = path.join(fixture.dir, 'paqvilo.config.yml');
  const relative = ['RepoA/Plugins', 'RepoB/Plugins', 'RepoC/Plugins'];
  const roots = relative.map((dir) => path.join(fixture.dir, dir));
  const files = roots.map((dir) => path.join(dir, 'Rules.cs'));
  const build = path.join(buildFolder, NAME + '.dll');
  const setDay = (file, day) => fs.utimes(file, new Date(2020, 0, day), new Date(2020, 0, day));
  await setDay(build, 3);
  for (const file of files) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '// Invented rule');
    await setDay(file, 1);
  }
  await fs.writeFile(
    config,
    JSON.stringify({
      sites: {
        widget: {
          source: 'portal',
          environments: { dev: 'https://widget.example.invalid' },
          mirage: { solutionRoots: ['solution'], pluginAssemblyBuilds: 'builds', pluginAssemblySources: relative },
        },
      },
    }),
  );
  const inputs = await resolveReportInputs({ config, site: 'widget' });
  assert.deepEqual(inputs.pluginAssemblySources, roots);
  const staleSources = (report) => report.diagnostics.filter(({ code }) => code === 'PLUGIN_ASSEMBLY_BUILD_STALE');
  assert.deepEqual(staleSources(await bootstrapReport(inputs, { noCache: true })), []);
  const projectFile = path.join(fixture.dir, 'config/standalone.yml');
  await fs.mkdir(path.dirname(projectFile));
  await fs.writeFile(projectFile, 'version: 2\nextends: ../paqvilo.config.yml\nruntime: {kind: model-driven}\n');
  const project = await loadProjectConfig(projectFile);
  assert.deepEqual(project.pluginAssemblySources, roots);
  const simulator = await createSimulator({
    ...runtimeOptions({ project }),
    runtime: project.runtime,
    solutionRoots: project.solutionRoots,
    watch: false,
  });
  let portal;
  try {
    portal = await createSimulator({
      sourceDir: inputs.sourceDir,
      solutionRoots: inputs.solutionRoots,
      pluginAssemblyBuilds: inputs.pluginAssemblyBuilds,
      pluginAssemblySources: inputs.pluginAssemblySources,
      watch: false,
    });
    const portalDiagnostics = async () => (await fetch(portal.url + '/_sim/api/diagnostics')).json();
    assert.deepEqual(staleSources(simulator.state()), []);
    assert.deepEqual(staleSources(await portalDiagnostics()), []);
    for (const index of [1, 2]) {
      await fs.appendFile(files[index], '\n// Edited rule');
      await setDay(files[index], index + 3);
      await Promise.all([simulator.reload(), portal.reload()]);
      const report = await bootstrapReport(inputs, { noCache: true });
      for (const result of [report, simulator.state(), await portalDiagnostics()]) {
        const warnings = staleSources(result);
        assert.equal(warnings.length, 1);
        assert.equal(warnings[0].sourceRoot, roots[index]);
        assert.equal(warnings[0].sourceFile, files[index]);
        assert.equal(warnings[0].file, build);
        assert.ok(warnings[0].message.includes(files[index]));
      }
    }
    const result = await boundedCommand(t, process.execPath, [
      path.join(import.meta.dirname, '../bootstrap-report.mjs'),
      '--config',
      config,
      '--site',
      'widget',
      '--no-cache',
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(files[2]));
    assert.ok(result.stdout.includes(build));
    await setDay(build, 6);
    await Promise.all([simulator.reload(), portal.reload()]);
    assert.deepEqual(staleSources(simulator.state()), []);
    assert.deepEqual(staleSources(await portalDiagnostics()), []);
  } finally {
    await Promise.all([simulator.close(), portal?.close()]);
  }
});

test('a missing source root does not hide a stale build in another repository', async (t) => {
  const { fixture, buildFolder } = await sources(t, { builds: { [NAME + '.dll']: current() } });
  const missing = path.join(fixture.dir, 'missing');
  const source = path.join(fixture.dir, 'Rules.cs');
  await fs.writeFile(source, '// Invented rule');
  await fs.utimes(path.join(buildFolder, NAME + '.dll'), 1, 1);
  const result = await importSolutionMetadata([fixture.solution], {
    pluginAssemblyBuilds: buildFolder,
    pluginAssemblySources: [missing, fixture.dir],
  });
  const warning = (code) => result.plugins.diagnostics.find((entry) => entry.code === code);
  assert.equal(warning('PLUGIN_ASSEMBLY_SOURCES_UNAVAILABLE')?.sourceRoot, missing);
  assert.equal(warning('PLUGIN_ASSEMBLY_BUILD_STALE')?.sourceFile, source);
});
