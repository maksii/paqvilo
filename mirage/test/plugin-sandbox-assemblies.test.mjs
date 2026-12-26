// @test-kind contract: the pluginSandboxAssemblies setting is a local project contract: a trusted folder of assemblies the platform sandbox supplies joins every uploaded-assembly CLR runtime as a dependency
// A classic plug-in assembly (no package) whose type uses a separate dependency assembly that the plug-in does not carry,
// as a classic assembly uses a library the sandbox supplies. Invented schema, assemblies and types only.
import test from 'node:test';
import { nugetPackageFiles } from '../lib/clr-nuget.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { readSandboxAssemblies } from '../lib/plugin-uploaded.mjs';
import { parseSetting, resolveCatalogueSettings, runtimeOptions, runtimeIdentity } from '../lib/config-keys.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { CLR_SKIP, clrSdk, compileClr, strongNameKey } from './fixtures/clr-sdk.mjs';
import { buildAssembly } from './clr-assembly-fixture.mjs';
import { disableSteps, pluginFixture, pluginId } from './plugin-fixture.mjs';

const NAME = 'Invented.WidgetRules';
const HELPER = 'Invented.SandboxHelpers';
const FOLDER = `PluginAssemblies/${NAME}`;
const registration = () =>
  `<PluginAssembly PluginAssemblyId="{${pluginId(1)}}"><Name>${NAME}</Name>` +
  `<Version>1.0.0.0</Version><IsolationMode>2</IsolationMode><SourceType>0</SourceType>` +
  `<FileName>/${FOLDER}/${NAME}.dll</FileName>` +
  `<PluginTypes><PluginType PluginTypeId="{${pluginId(2)}}"><TypeName>${NAME}.Validate</TypeName></PluginType></PluginTypes></PluginAssembly>`;

const helperCode = (note) => `[assembly: System.Reflection.AssemblyVersion("13.0.0.0")]
namespace Invented.SandboxHelpers {
  public static class Notes { public static string Of(string title) { return title + " ${note}"; } }
}`;
const pluginCode = `using System; using Microsoft.Xrm.Sdk;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace Invented.WidgetRules {
  public sealed class Validate : IPlugin {
    public void Execute(IServiceProvider services) {
      var context = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
      var target = (Entity)context.InputParameters["Target"];
      target["fx_note"] = Invented.SandboxHelpers.Notes.Of(target.GetAttributeValue<string>("fx_title"));
    }
  }
}`;

const diagnosticsOf = async (app) => (await (await fetch(app.url + '/__sim/api/diagnostics')).json()).diagnostics;

test('pluginSandboxAssemblies resolves against the catalogue or project folder and is part of the runtime identity', () => {
  const configDir = path.resolve('/invented/catalogue');
  const catalogue = resolveCatalogueSettings({ pluginSandboxAssemblies: 'sandbox' }, { configDir });
  const options = runtimeOptions({ catalogue });
  assert.equal(options.pluginSandboxAssemblies, path.join(configDir, 'sandbox'));
  assert.equal(runtimeIdentity(options).pluginSandboxAssemblies, path.join(configDir, 'sandbox'));
  const project = path.resolve('/invented/project');
  assert.equal(parseSetting('pluginSandboxAssemblies', './lib', { base: project }), path.join(project, 'lib'));
  assert.throws(() => parseSetting('pluginSandboxAssemblies', ''), /pluginSandboxAssemblies/);
  assert.throws(() => parseSetting('pluginSandboxAssemblies', ['a']), /pluginSandboxAssemblies/);
});

test('the sandbox folder supplies its top-level .NET assemblies; a missing folder or an unusable file is a warning', async (t) => {
  const fixture = await pluginFixture(t, { simulator: false });
  const folder = path.join(fixture.dir, 'sandbox');
  const missing = readSandboxAssemblies(path.join(fixture.dir, 'no-such-folder'));
  assert.deepEqual(missing.files, []);
  assert.deepEqual(
    missing.diagnostics.map((note) => [note.code, note.severity]),
    [['PLUGIN_SANDBOX_ASSEMBLIES_MISSING', 'warning']],
  );
  await fs.mkdir(path.join(folder, 'nested'), { recursive: true });
  const helper = buildAssembly({ name: HELPER, typeRefs: ['System.Object'], typeDefs: [] });
  await fs.writeFile(path.join(folder, `${HELPER}.dll`), helper);
  await fs.writeFile(path.join(folder, 'Invented.NotAnAssembly.dll'), 'not an assembly');
  await fs.writeFile(path.join(folder, 'readme.txt'), 'ignored');
  await fs.writeFile(path.join(folder, 'nested', 'Invented.Nested.dll'), helper);
  // A file link needs elevation on Windows; a junction is a link there too and is refused the same way.
  await (process.platform === 'win32'
    ? fs.symlink(path.join(folder, 'nested'), path.join(folder, 'Invented.Link.dll'), 'junction')
    : fs.symlink(path.join(folder, `${HELPER}.dll`), path.join(folder, 'Invented.Link.dll')));
  const read = readSandboxAssemblies(folder);
  assert.deepEqual(
    read.files.map((file) => file.name),
    [`${HELPER}.dll`],
  );
  assert.deepEqual(read.diagnostics.map((note) => [note.code, path.basename(note.file)]).sort(), [
    ['PLUGIN_SANDBOX_ASSEMBLY_INVALID', 'Invented.Link.dll'],
    ['PLUGIN_SANDBOX_ASSEMBLY_INVALID', 'Invented.NotAnAssembly.dll'],
  ]);
  assert.match(read.signature, /^[0-9a-f]{64}$/);
  // Other bytes are another signature, which decides whether a prepared runtime is reused.
  await fs.writeFile(path.join(folder, `${HELPER}.dll`), buildAssembly({ name: HELPER, version: '13.0.0.1' }));
  assert.notEqual(readSandboxAssemblies(folder).signature, read.signature);
});

test('a configured sandbox folder that does not exist is a runtime diagnostic, not a startup failure', async (t) => {
  const fixture = await pluginFixture(t),
    initial = fixture.app.store.snapshot();
  await fixture.app.close();
  const app = await createSimulator({
    sourceDir: fixture.portal,
    solutionRoots: [fixture.solution],
    initial,
    watch: false,
    pluginSandboxAssemblies: path.join(fixture.dir, 'no-such-folder'),
  });
  ownedFixture(t).add(() => app.close());
  const note = (await diagnosticsOf(app)).find((item) => item.code === 'PLUGIN_SANDBOX_ASSEMBLIES_MISSING');
  assert.ok(note, JSON.stringify(await diagnosticsOf(app)));
  assert.equal(note.severity, 'warning');
});

test(
  'in clr mode a classic assembly loads a dependency only the sandbox folder supplies',
  { skip: CLR_SKIP },
  async (t) => {
    const fixture = await pluginFixture(t),
      initial = fixture.app.store.snapshot();
    await fixture.app.close();
    await disableSteps(fixture.solution, 4, 11);
    const folder = path.join(fixture.solution, FOLDER),
      sandbox = path.join(fixture.dir, 'sandbox'),
      helperBuild = path.join(fixture.dir, 'helper');
    await fs.mkdir(sandbox);
    await fs.mkdir(helperBuild);
    await fs.writeFile(path.join(folder, `${NAME}.xml`), registration());
    const compileHelper = async (note, out) => {
      const file = path.join(fixture.dir, `helper-${note}.cs`);
      await fs.writeFile(file, helperCode(note));
      compileClr(file, out);
    };
    // The plug-in compiles against the helper; the Solution export carries only the plug-in.
    await compileHelper('first', path.join(helperBuild, `${HELPER}.dll`));
    const pluginFile = path.join(fixture.dir, 'plugin.cs');
    await fs.writeFile(pluginFile, pluginCode);
    compileClr(pluginFile, path.join(folder, `${NAME}.dll`), {
      references: [clrSdk(), path.join(helperBuild, `${HELPER}.dll`)],
    });
    const create = async (settings, title) => {
      const app = await createSimulator({
        sourceDir: fixture.portal,
        solutionRoots: [fixture.solution],
        initial,
        watch: false,
        ...settings,
      });
      ownedFixture(t).add(() => app.close());
      const response = await fetch(app.url + '/_api/fx_widgets', {
        method: 'POST',
        headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
        body: JSON.stringify({ fx_title: title }),
      });
      const result = {
        status: response.status,
        body: await response.text(),
        note: app.store.snapshot().tables.fx_widget?.at(-1)?.fx_note ?? null,
        diagnostics: await diagnosticsOf(app),
      };
      await app.close();
      return result;
    };

    const without = await create({}, 'Plain');
    assert.notEqual(without.status, 204, without.body);
    assert.match(
      JSON.stringify([without.body, without.diagnostics]),
      new RegExp(`Could not load file or assembly '${HELPER.replaceAll('.', '\\.')}`),
    );

    await fs.copyFile(path.join(helperBuild, `${HELPER}.dll`), path.join(sandbox, `${HELPER}.dll`));
    const supplied = await create({ pluginSandboxAssemblies: sandbox }, 'Supplied');
    assert.equal(supplied.status, 204, supplied.body);
    assert.equal(supplied.note, 'Supplied first');

    // A changed sandbox assembly is used after a restart.
    await fs.mkdir(path.join(helperBuild, 'second'));
    await compileHelper('second', path.join(helperBuild, 'second', `${HELPER}.dll`));
    await fs.copyFile(path.join(helperBuild, 'second', `${HELPER}.dll`), path.join(sandbox, `${HELPER}.dll`));
    const restarted = await create({ pluginSandboxAssemblies: sandbox }, 'Restarted');
    assert.equal(restarted.status, 204, restarted.body);
    assert.equal(restarted.note, 'Restarted second');
  },
);

test(
  'in clr mode a strong-named sandbox assembly loads in the version the plug-in references',
  { skip: CLR_SKIP },
  async (t) => {
    const fixture = await pluginFixture(t),
      initial = fixture.app.store.snapshot();
    await fixture.app.close();
    await disableSteps(fixture.solution, 4, 11);
    const folder = path.join(fixture.solution, FOLDER),
      key = strongNameKey(path.join(fixture.dir, 'helper.snk'));
    await fs.writeFile(path.join(folder, `${NAME}.xml`), registration());
    // The same signed helper in two versions, each in a sandbox folder of its own.
    const signedHelper = async (version) => {
      const sandbox = path.join(fixture.dir, `sandbox-${version}`),
        file = path.join(fixture.dir, `helper-${version}.cs`);
      await fs.mkdir(sandbox);
      await fs.writeFile(file, helperCode('signed').replace('13.0.0.0', version));
      compileClr(file, path.join(sandbox, `${HELPER}.dll`), { keyFile: key });
      return sandbox;
    };
    const referenced = await signedHelper('13.0.0.0'),
      other = await signedHelper('14.0.0.0');
    const pluginFile = path.join(fixture.dir, 'plugin.cs');
    await fs.writeFile(pluginFile, pluginCode);
    compileClr(pluginFile, path.join(folder, `${NAME}.dll`), {
      references: [clrSdk(), path.join(referenced, `${HELPER}.dll`)],
    });
    const create = async (sandbox) => {
      const app = await createSimulator({
        sourceDir: fixture.portal,
        solutionRoots: [fixture.solution],
        initial,
        watch: false,
        pluginSandboxAssemblies: sandbox,
      });
      ownedFixture(t).add(() => app.close());
      const response = await fetch(app.url + '/_api/fx_widgets', {
        method: 'POST',
        headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
        body: JSON.stringify({ fx_title: 'Signed' }),
      });
      const result = {
        status: response.status,
        body: await response.text(),
        note: app.store.snapshot().tables.fx_widget?.at(-1)?.fx_note ?? null,
        diagnostics: await diagnosticsOf(app),
      };
      await app.close();
      return result;
    };

    const same = await create(referenced);
    assert.equal(same.status, 204, same.body);
    assert.equal(same.note, 'Signed signed');

    // The .NET Framework host binds a strong-named reference to its exact version. The modern .NET host was not
    // measured with another version, so nothing is asserted for it.
    if (process.platform === 'win32') {
      const mismatch = await create(other);
      assert.notEqual(mismatch.status, 204, mismatch.body);
      assert.match(
        JSON.stringify(mismatch.diagnostics),
        new RegExp(`Could not load file or assembly '${HELPER.replaceAll('.', '\\.')}, Version=13\\.0\\.0\\.0`),
      );
    }
  },
);

test(
  'classic assemblies resolve Newtonsoft.Json by default and respect a replacement sandbox',
  { skip: CLR_SKIP },
  async (t) => {
    const fixture = await pluginFixture(t);
    const initial = fixture.app.store.snapshot();
    await fixture.app.close();
    await disableSteps(fixture.solution, 4, 11);
    const folder = path.join(fixture.solution, FOLDER);
    await fs.writeFile(path.join(folder, NAME + '.xml'), registration());
    const builds = path.join(fixture.dir, 'builds');
    const sandbox = path.join(fixture.dir, 'sandbox');
    await fs.mkdir(builds);
    await fs.mkdir(sandbox);
    const file = path.join(fixture.dir, 'plugin.cs');
    await fs.writeFile(
      file,
      pluginCode.replace('Invented.SandboxHelpers.Notes.Of', 'Newtonsoft.Json.JsonConvert.SerializeObject'),
    );
    const compile = (reference) =>
      compileClr(file, path.join(builds, NAME + '.dll'), { references: [clrSdk(), reference] });
    const create = async (pluginSandboxAssemblies) => {
      const app = await createSimulator({
        sourceDir: fixture.portal,
        solutionRoots: [fixture.solution],
        initial,
        watch: false,
        uploadedAssemblies: 'clr',
        pluginAssemblyBuilds: builds,
        pluginSandboxAssemblies,
      });
      ownedFixture(t).add(() => app.close());
      const response = await fetch(app.url + '/_api/fx_widgets', {
        method: 'POST',
        headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
        body: JSON.stringify({ fx_title: 'Example' }),
      });
      const result = {
        status: response.status,
        text: await response.text(),
        note: app.store.snapshot().tables.fx_widget?.at(-1)?.fx_note,
      };
      await app.close();
      return result;
    };
    const [json] = nugetPackageFiles('Newtonsoft.Json', '13.0.4', [
      process.platform === 'win32' ? 'lib/net45/Newtonsoft.Json.dll' : 'lib/net6.0/Newtonsoft.Json.dll',
    ]);
    compile(json);
    const builtin = await create();
    assert.equal(builtin.status, 204, builtin.text);
    assert.equal(builtin.note, '"Example"');
    const absent = await create(sandbox);
    assert.equal(absent.status, 400, absent.text);
    const override = path.join(sandbox, 'Newtonsoft.Json.dll');
    const source = path.join(fixture.dir, 'Json.cs');
    await fs.writeFile(
      source,
      '[assembly:System.Reflection.AssemblyVersion("14.0.0.0")] namespace Newtonsoft.Json { public static class JsonConvert { public static string SerializeObject(object value) { return "custom "+value; } } }',
    );
    compileClr(source, override);
    compile(override);
    const custom = await create(sandbox);
    assert.equal(custom.status, 204, custom.text);
    assert.equal(custom.note, 'custom Example');
  },
);
