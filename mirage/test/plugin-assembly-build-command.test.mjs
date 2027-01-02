// @test-kind contract: paqvilo mirage plugins builds the configured plug-in projects, skips unchanged ones by content and reports each result
// Invented projects: Contoso.A references Shared, Contoso.B stands alone. A stand-in for dotnet writes the DLLs, except in the
// last two tests, which use an installed .NET SDK.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildPluginAssemblies } from '../lib/plugin-assembly-build.mjs';
import { dotnetToolchain } from '../lib/clr-toolchain.mjs';
import { readPortablePdb } from '../lib/portable-pdb.mjs';
import { importSolutionMetadata } from '../lib/solution-metadata.mjs';
import { runPluginsCommand } from '../plugins-command.mjs';
import { resolveReportInputs } from '../bootstrap-report.mjs';
import { buildPlugins } from '../api.mjs';
import { buildAssembly } from './clr-assembly-fixture.mjs';
import { zipOf } from '../lib/zip-writer.mjs';
import { sourceFixture } from './fixtures/source-site.mjs';
import { pluginId } from './plugin-fixture.mjs';

const registration = (name, index) =>
  `<PluginAssembly PluginAssemblyId="{${pluginId(index)}}"><Name>${name}</Name><Version>1.0.0.0</Version><IsolationMode>2</IsolationMode><SourceType>0</SourceType></PluginAssembly>`;
const FILES = {
  'solution/Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName></SolutionManifest></ImportExportXml>',
  'solution/PluginAssemblies/A/A.xml': registration('Contoso.A', 1),
  'solution/PluginAssemblies/B/B.xml': registration('Contoso.B', 2),
  'src/A/Contoso.A.csproj':
    '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="../Shared/Shared.csproj" /></ItemGroup></Project>',
  'src/A/Plugin.cs': 'class A { }\n',
  'src/B/Contoso.B.csproj': '<Project Sdk="Microsoft.NET.Sdk" />',
  'src/B/Plugin.cs': 'class B { }\n',
  'src/B/Labels.resx': '<root />\n',
  'src/Shared/Shared.csproj': '<Project Sdk="Microsoft.NET.Sdk" />',
  'src/Shared/Rules.cs': 'class Rules { }\n',
  'mirage.yml':
    'version: 2\nruntime: { kind: dataverse-api }\nsolutions: [./solution]\npluginAssemblyBuilds: ./builds\npluginAssemblySources: ./src\n',
};
const sdk = dotnetToolchain();
const image = (name, version = '1.0.0.0') =>
  buildAssembly({ name, version, typeRefs: ['System.Object'], typeDefs: [{ full: 'Plugin', base: 'System.Object' }] });

async function project(t, files = {}) {
  const { root } = await sourceFixture(t, { prefix: 'plugin-build-command-', files: { ...FILES, ...files } });
  const at = (name) => path.join(root, name);
  const calls = [];
  const dotnet = { answer: null, version: '1.0.0.0', sdk: sdk?.sdkVersion ?? '10.0.100' };
  const execute = async (_dotnet, args) => {
    const [action, file] = args;
    calls.push({ action, name: path.basename(file, '.csproj'), args });
    const refused = dotnet.answer?.(calls.at(-1));
    if (refused) return { ok: false, output: refused };
    const out = args[args.indexOf('-o') + 1];
    for (const name of [path.basename(file, '.csproj'), 'Shared']) {
      fs.writeFileSync(path.join(out, `${name}.dll`), image(name, dotnet.version));
      fs.writeFileSync(path.join(out, `${name}.pdb`), `${dotnet.symbols ?? 'symbols'} of ${name}`);
    }
    return { ok: true, output: '' };
  };
  const run = (options = {}) =>
    buildPluginAssemblies({
      solutionRoots: [at('solution')],
      builds: at('builds'),
      sources: at('src'),
      toolchain: () => ({ dotnet: 'dotnet', sdkVersion: dotnet.sdk }),
      execute,
      ...options,
    });
  const statuses = async (options) =>
    Object.fromEntries((await run(options)).assemblies.map(({ name, status }) => [name, status]));
  const built = () => calls.splice(0).map(({ name }) => name);
  return { at, dotnet, run, statuses, built, calls };
}

test('each registered assembly with a project is built once and then skipped', async (t) => {
  const { at, statuses, built } = await project(t);
  assert.deepEqual(await statuses(), { 'Contoso.A': 'built', 'Contoso.B': 'built' });
  assert.deepEqual(built(), ['Contoso.A', 'Contoso.B']);
  assert.deepEqual(fs.readdirSync(at('builds')).sort(), [
    '.paqvilo',
    'Contoso.A.dll',
    'Contoso.A.pdb',
    'Contoso.B.dll',
    'Contoso.B.pdb',
    'Shared.dll',
    'Shared.pdb',
  ]);
  assert.deepEqual(fs.readdirSync(at('builds/.paqvilo')), ['plugin-builds.json'], 'no lock or work folder is left');
  assert.deepEqual(await statuses(), { 'Contoso.A': 'current', 'Contoso.B': 'current' });
  assert.deepEqual(built(), []);
  const { plugins } = await importSolutionMetadata([at('solution')], { pluginAssemblyBuilds: at('builds') });
  assert.deepEqual(
    plugins.diagnostics.filter(({ code }) => /BUILD_(?:MISSING|INVALID)/.test(code)),
    [],
  );
});

test('a changed source counts with an older timestamp, for every project that compiles it', async (t) => {
  const { at, statuses, built } = await project(t);
  await statuses();
  built();
  const change = (name) => {
    fs.appendFileSync(at(name), '\n');
    fs.utimesSync(at(name), new Date(2001, 0, 1), new Date(2001, 0, 1));
  };
  change('src/B/Labels.resx');
  assert.deepEqual(await statuses({ check: true }), { 'Contoso.A': 'current', 'Contoso.B': 'stale' });
  assert.deepEqual(built(), [], 'check builds nothing');
  await statuses();
  assert.deepEqual(built(), ['Contoso.B'], 'a file that is not C# is an input too');
  change('src/Shared/Rules.cs');
  await statuses();
  assert.deepEqual(built(), ['Contoso.A']);
  fs.writeFileSync(at('src/Directory.Build.props'), '<Project />');
  await statuses();
  assert.deepEqual(built(), ['Contoso.A', 'Contoso.B']);
  // The same content with a new timestamp needs no build.
  fs.utimesSync(at('src/A/Plugin.cs'), new Date(), new Date());
  await statuses();
  assert.deepEqual(built(), []);
});

// What `dotnet msbuild -getItem:Compile` lists (SDK 11.0.100), and Microsoft Learn's "Default includes and excludes".
test('only the output folders of the project itself and dot folders do not count', async (t) => {
  const { at, statuses, built } = await project(t);
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(at(name)), { recursive: true });
    fs.writeFileSync(at(name), text);
  };
  const rebuilds = async (name) => {
    write(name, '// first\n');
    await statuses();
    built();
    write(name, '// second\n');
    await statuses();
    return built().includes('Contoso.B');
  };
  for (const name of ['Services/Bin/Rules.cs', 'Services/obj/Rules.cs', 'node_modules/x/Rules.cs'])
    assert.equal(await rebuilds(`src/B/${name}`), true, name);
  for (const name of ['bin/Rules.cs', 'obj/Rules.cs', '.vs/Rules.cs', 'Services/.x/Rules.cs', 'node_modules/x/a.json'])
    assert.equal(await rebuilds(`src/B/${name}`), false, name);
  // The output of a project in a subfolder: only what this project compiles of it counts.
  write('src/B/Tests/Tests.csproj', '<Project Sdk="Microsoft.NET.Sdk" />');
  assert.equal(await rebuilds('src/B/Tests/bin/Tests.dll'), false);
  assert.equal(await rebuilds('src/B/Tests/obj/Rules.cs'), true);

  const withProject = (content) =>
    write('src/B/Contoso.B.csproj', `<Project Sdk="Microsoft.NET.Sdk">${content}</Project>`);
  withProject('<PropertyGroup><BaseOutputPath>out/</BaseOutputPath></PropertyGroup>');
  assert.equal(await rebuilds('src/B/out/Rules.cs'), false);
  assert.equal(await rebuilds('src/B/bin/Rules.cs'), true, 'bin is a folder like others then');
  withProject('<ItemGroup><Compile Include="**/*.cs" /></ItemGroup>');
  assert.equal(await rebuilds('src/B/.gen/Rules.cs'), true, 'a pattern of the project reads every folder');
  assert.equal(await rebuilds('src/B/.gen/notes.txt'), false);
});

test('another SDK version builds again', async (t) => {
  const { dotnet, run, statuses, built } = await project(t);
  await statuses();
  built();
  dotnet.sdk = '99.0.100';
  const { assemblies } = await run({ check: true });
  assert.match(assemblies[0].reason, /the \.NET SDK changed from \S+ to 99\.0\.100/);
  await statuses();
  assert.deepEqual(built(), ['Contoso.A', 'Contoso.B']);
  assert.deepEqual(await statuses(), { 'Contoso.A': 'current', 'Contoso.B': 'current' });
  assert.deepEqual(await statuses({ check: true, toolchain: () => null }), {
    'Contoso.A': 'current',
    'Contoso.B': 'current',
  });
});

test('a builds folder inside a project folder is no input, also when a link leads to it', async (t) => {
  const { at, statuses, built } = await project(t);
  fs.symlinkSync(at('src/B'), at('linked'), 'junction');
  const builds = at('linked/builds');
  await statuses({ builds });
  assert.deepEqual(built(), ['Contoso.A', 'Contoso.B']);
  assert.deepEqual(await statuses({ builds }), { 'Contoso.A': 'current', 'Contoso.B': 'current' });
});

test('a replaced or missing output, --force and another configuration build again', async (t) => {
  const { at, run, statuses, built, calls } = await project(t);
  await statuses();
  built();
  fs.writeFileSync(at('builds/Contoso.B.dll'), image('Contoso.B', '1.0.0.1'));
  fs.rmSync(at('builds/Shared.dll'));
  const reasons = (await run({ check: true })).assemblies.map(({ reason }) => reason);
  assert.deepEqual(reasons, ['Shared.dll is missing', 'its output was replaced']);
  await statuses();
  assert.deepEqual(built(), ['Contoso.A', 'Contoso.B']);
  await statuses({ names: ['contoso.b'], force: true });
  assert.deepEqual(built(), ['Contoso.B']);
  await statuses({ names: ['Contoso.B'], configuration: 'Debug' });
  assert.deepEqual(calls[0].args.slice(2, 4), ['-c', 'Debug']);
  await assert.rejects(
    run({ names: ['Contoso.C'] }),
    /registers a plug-in assembly Contoso\.C.*Contoso\.A, Contoso\.B/,
  );
});

test('a changed registration makes the build out of date, and a build that cannot meet it fails', async (t) => {
  const { at, dotnet, run, statuses, built } = await project(t);
  await statuses();
  built();
  const register = (attributes, version = '1.0.0.0') =>
    fs.writeFileSync(
      at('solution/PluginAssemblies/B/B.xml'),
      registration('Contoso.B', 2)
        .replace('<PluginAssembly ', `<PluginAssembly ${attributes} `)
        .replace('1.0.0.0', version),
    );
  const fullName = (version, culture, token) =>
    `FullName="Contoso.B, Version=${version}, Culture=${culture}, PublicKeyToken=${token}"`;
  register(fullName('1.0.0.0', 'neutral', 'null'));
  assert.deepEqual(await statuses({ check: true }), { 'Contoso.A': 'current', 'Contoso.B': 'current' });
  for (const [attributes, version, reason] of [
    [fullName('2.0.0.0', 'neutral', 'null'), '2.0.0.0', /has version 1\.0\.0\.0, not the registered/],
    [fullName('1.0.0.0', 'de', 'null'), '1.0.0.0', /has culture neutral, not the registered/],
    [fullName('1.0.0.0', 'neutral', '0123456789abcdef'), '1.0.0.0', /has public key token null, not the registered/],
  ]) {
    register(attributes, version);
    const [, b] = (await run({ check: true })).assemblies;
    assert.equal(b.status, 'stale');
    assert.match(b.reason, reason);
    const refused = (await run({ names: ['Contoso.B'] })).assemblies[0];
    assert.deepEqual([refused.status, built()], ['failed', ['Contoso.B']]);
    assert.match(refused.output, reason);
    const { plugins } = await importSolutionMetadata([at('solution')], { pluginAssemblyBuilds: at('builds') });
    assert.ok(plugins.diagnostics.some(({ code, message }) => code.endsWith('BUILD_INVALID') && reason.test(message)));
  }
  register('', '2.0.0.0');
  dotnet.version = '2.0.0.0';
  assert.deepEqual(await statuses(), { 'Contoso.A': 'current', 'Contoso.B': 'built' });
  assert.deepEqual(await statuses(), { 'Contoso.A': 'current', 'Contoso.B': 'current' });
});

test('a registered type that the build does not define is a finding of a build and of a check', async (t) => {
  const { at, run } = await project(t);
  const types = async (options) =>
    (await run(options)).diagnostics
      .filter(({ code }) => code === 'PLUGIN_TYPE_NOT_IN_ASSEMBLY')
      .map(({ message }) => /the type (\S+), which the (\w+)/.exec(message).slice(1));
  assert.deepEqual(await types(), []);
  fs.writeFileSync(
    at('solution/PluginAssemblies/B/B.xml'),
    registration('Contoso.B', 2).replace(
      '</PluginAssembly>',
      `<PluginTypes>${['Plugin', 'Contoso.Later']
        .map((name, index) => `<PluginType Name="${name}" PluginTypeId="{${pluginId(8 + index)}}" />`)
        .join('')}</PluginTypes></PluginAssembly>`,
    ),
  );
  const checked = await run({ check: true });
  assert.deepEqual(
    checked.assemblies.map(({ status }) => status),
    ['current', 'current'],
    'another build of the same sources adds no type',
  );
  assert.deepEqual(await types({ check: true }), [['Contoso.Later', 'current']]);
  assert.deepEqual(await types({ force: true }), [['Contoso.Later', 'new']]);
});

test('a replaced copy of a referenced project builds again, and the copy of another build does not', async (t) => {
  const { at, dotnet, run, statuses, built } = await project(t, {
    'src/B/Contoso.B.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="../Shared/Shared.csproj" /></ItemGroup></Project>',
  });
  await statuses();
  built();
  // A build that is not deterministic writes other bytes of the same project.
  dotnet.symbols = 'other';
  await statuses({ names: ['Contoso.B'], force: true });
  built();
  assert.deepEqual(await statuses(), { 'Contoso.A': 'current', 'Contoso.B': 'current' });
  for (const name of ['Shared.dll', 'Shared.pdb']) {
    fs.writeFileSync(at(`builds/${name}`), 'foreign');
    const reasons = (await run({ check: true })).assemblies.map(({ reason }) => reason);
    assert.deepEqual(reasons, [`${name} was replaced`, `${name} was replaced`]);
    await statuses();
    assert.deepEqual(await statuses(), { 'Contoso.A': 'current', 'Contoso.B': 'current' });
  }
  // A record of any other shape says nothing about the copied files, also when it names none: both are built again.
  const file = at('builds/.paqvilo/plugin-builds.json');
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const other of [['Shared.dll', 'Shared.pdb'], [], null, 'Shared.dll', undefined]) {
    for (const entry of Object.values(record.builds)) entry.beside = other;
    fs.writeFileSync(file, JSON.stringify(record));
    assert.deepEqual(
      (await run({ check: true })).assemblies.map(({ reason }) => reason),
      Array(2).fill('the record does not say what its copied files were'),
      JSON.stringify(other),
    );
  }
  assert.deepEqual(await statuses(), { 'Contoso.A': 'built', 'Contoso.B': 'built' });
  assert.deepEqual(await statuses(), { 'Contoso.A': 'current', 'Contoso.B': 'current' });
});

test('a project whose inputs only a build can resolve is always built', async (t) => {
  const { statuses, built } = await project(t, {
    'src/B/Contoso.B.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><EmbeddedResource Include="$(InventedFolder)/labels.xml" /></ItemGroup></Project>',
  });
  await statuses();
  built();
  assert.deepEqual(await statuses(), { 'Contoso.A': 'current', 'Contoso.B': 'built' });
  assert.deepEqual(built(), ['Contoso.B']);
});

test('a failed build shows its output, keeps the last DLL and does not stop the others', async (t) => {
  const { at, dotnet, run, statuses } = await project(t);
  await statuses();
  const before = fs.readFileSync(at('builds/Contoso.A.dll'));
  for (const name of ['A', 'B']) fs.appendFileSync(at(`src/${name}/Plugin.cs`), '// changed\n');
  dotnet.answer = ({ name }) => name === 'Contoso.A' && 'Plugin.cs(1,7): error CS1002: ; expected';
  const [a, b] = (await run()).assemblies;
  assert.deepEqual([a.status, b.status], ['failed', 'built']);
  assert.match(a.output, /error CS1002/);
  assert.deepEqual(fs.readFileSync(at('builds/Contoso.A.dll')), before);
  dotnet.answer = null;
  assert.deepEqual(await statuses(), { 'Contoso.A': 'built', 'Contoso.B': 'current' });
  // A build that Mirage would refuse replaces nothing.
  fs.appendFileSync(at('src/B/Plugin.cs'), '// again\n');
  dotnet.version = '2.0.0.0';
  const refused = (await run({ names: ['Contoso.B'] })).assemblies[0];
  assert.equal(refused.status, 'failed');
  assert.match(refused.output, /version 2\.0\.0\.0, not the registered Contoso\.B 1\.0\.0\.0/);
});

test('a source edited during its build leaves the build out of date', async (t) => {
  const { at, dotnet, statuses } = await project(t);
  dotnet.answer = ({ name }) => void (name === 'Contoso.B' && fs.appendFileSync(at('src/B/Plugin.cs'), '// late\n'));
  await statuses();
  assert.deepEqual(await statuses({ check: true }), { 'Contoso.A': 'current', 'Contoso.B': 'stale' });
});

test('two processes at once build each project once', async (t) => {
  const { at } = await project(t);
  const url = (file) => JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, file)).href);
  fs.writeFileSync(
    at('build.mjs'),
    `import fs from 'node:fs';
import path from 'node:path';
import { buildPluginAssemblies } from ${url('../lib/plugin-assembly-build.mjs')};
import { buildAssembly } from ${url('./clr-assembly-fixture.mjs')};
const execute = async (_dotnet, args) => {
  const name = path.basename(args[1], '.csproj'), out = args[args.indexOf('-o') + 1];
  fs.appendFileSync('calls.txt', name + '\\n');
  // The first build ends only when the other process waits for it.
  while (!fs.existsSync('waiting')) await new Promise((resolve) => setImmediate(resolve));
  for (const item of [name, 'Shared'])
    fs.writeFileSync(path.join(out, item + '.dll'), buildAssembly({ name: item, version: '1.0.0.0', typeRefs: [], typeDefs: [] }));
  return { ok: true, output: '' };
};
const { assemblies } = await buildPluginAssemblies({
  solutionRoots: [path.resolve('solution')], builds: path.resolve('builds'), sources: path.resolve('src'),
  toolchain: () => ({ dotnet: 'dotnet' }), execute,
  onProgress: ({ status }) => status === 'waiting' && fs.writeFileSync('waiting', ''),
});
console.log(assemblies.map(({ status }) => status).join());
`,
  );
  const start = () =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, ['build.mjs'], { cwd: at('.'), stdio: ['ignore', 'pipe', 'inherit'] });
      let output = '';
      child.stdout.setEncoding('utf8').on('data', (text) => (output += text));
      child.once('close', () => resolve(output.trim()));
    });
  const results = await Promise.all([start(), start()]);
  assert.deepEqual(results.sort(), ['built,built', 'current,current']);
  assert.deepEqual(fs.readFileSync(at('calls.txt'), 'utf8').trim().split('\n'), ['Contoso.A', 'Contoso.B']);
});

test('the older project format gets reference assemblies and packages.config packages from a restore', async (t) => {
  const { at, run, built, calls } = await project(t, {
    'src/B/Contoso.B.csproj':
      '<Project><PropertyGroup><TargetFrameworkVersion>v4.6.2</TargetFrameworkVersion></PropertyGroup>' +
      '<ItemGroup><Compile Include="Plugin.cs" /><Reference Include="Invented.Sdk"><HintPath>..\\packages\\Invented.Sdk.1.2.0.0\\lib\\net462\\Invented.Sdk.dll</HintPath></Reference></ItemGroup></Project>',
    'src/B/packages.config': '<packages><package id="Invented.Sdk" version="1.2.0.0" /></packages>',
    'nuget/invented.sdk/1.2.0/lib/net462/Invented.Sdk.dll': '',
    'nuget/microsoft.netframework.referenceassemblies.net462/1.0.3/build/readme.txt': '',
  });
  let probe, targets;
  const execute = async (_dotnet, args) => {
    calls.push({ name: args[0] });
    if (args[0] === 'restore') {
      probe = fs.readFileSync(args[1], 'utf8');
      const assets = path.join(path.dirname(args[1]), 'obj', 'project.assets.json');
      fs.mkdirSync(path.dirname(assets));
      fs.writeFileSync(assets, JSON.stringify({ packageFolders: { [at('nuget')]: {} } }));
      return { ok: true, output: '' };
    }
    targets = fs.readFileSync(args.at(-1).split('=')[1], 'utf8');
    fs.writeFileSync(path.join(args[args.indexOf('-o') + 1], 'Contoso.B.dll'), image('Contoso.B'));
    return { ok: true, output: '' };
  };
  const [result] = (await run({ names: ['Contoso.B'], execute })).assemblies;
  assert.equal(result.status, 'built', result.output);
  assert.deepEqual(built(), ['restore', 'build']);
  assert.match(probe, /Include="Invented\.Sdk" Version="\[1\.2\.0\.0\]"/);
  assert.match(probe, /Include="Microsoft\.NETFramework\.ReferenceAssemblies\.net462"/);
  assert.ok(targets.includes(at('nuget/invented.sdk/1.2.0/lib/net462')), targets);
  assert.match(targets, /TargetFrameworkVersion\)' == 'v4\.6\.2'/);
  assert.ok(!fs.existsSync(at('src/packages')), 'the checkout is not written');
});

// What Visual Studio and NuGet write for a packages.config package with build files and an analyzer.
const PACKAGE = '..\\packages\\Contoso.Build.1.2.0';
const visualStudioProject = ({ properties = '', end = '' } = {}) =>
  `<Project ToolsVersion="15.0" xmlns="http://schemas.microsoft.com/developer/msbuild/2003">
<PropertyGroup><Configuration Condition=" '$(Configuration)' == '' ">Debug</Configuration><OutputType>Library</OutputType><AssemblyName>Contoso.B</AssemblyName><TargetFrameworkVersion>v4.6.2</TargetFrameworkVersion><DebugType>portable</DebugType>${properties}</PropertyGroup>
<ItemGroup><Compile Include="Plugin.cs" /><Reference Include="System.Runtime" /><Analyzer Include="${PACKAGE}\\analyzers\\Contoso.Analyzer.dll" /></ItemGroup>
<Import Project="$(MSBuildToolsPath)\\Microsoft.CSharp.targets" />
<Import Project="${PACKAGE}\\build\\Contoso.Build.targets" Condition="Exists('${PACKAGE}\\build\\Contoso.Build.targets')" />
<Target Name="EnsureNuGetPackageBuildImports" BeforeTargets="PrepareForBuild"><Error Condition="!Exists('${PACKAGE}\\build\\Contoso.Build.targets')" Text="This project references NuGet package(s) that are missing on this computer." /></Target>${end}</Project>`;
const PACKAGES_CONFIG = '<packages><package id="Contoso.Build" version="1.2.0" /></packages>';
const PACKAGE_TARGETS =
  '<Project><PropertyGroup><DefineConstants>$(DefineConstants);CONTOSO_BUILD</DefineConstants></PropertyGroup></Project>';

/** A stand-in for a restore that finds the packages in the folder `nuget` of the project. */
const restoreFrom = (nuget, [action, probe]) => {
  if (action !== 'restore') return false;
  const assets = path.join(path.dirname(probe), 'obj', 'project.assets.json');
  fs.mkdirSync(path.dirname(assets));
  fs.writeFileSync(assets, JSON.stringify({ packageFolders: { [nuget]: {} } }));
  return true;
};

test('a project that names files of a missing packages folder is built in a copy that has them', async (t) => {
  const { at, run } = await project(t, {
    'src/Contoso.sln': '',
    'src/B/Contoso.B.csproj': visualStudioProject({
      end: '<Import Project="..\\Common\\Common.projitems" Label="Shared" /><PropertyGroup><PostBuildEvent>copy $(SolutionDir)packages\\Contoso.Tool.2.0.0\\tools\\a.txt $(TargetDir)</PostBuildEvent></PropertyGroup>',
    }),
    'src/B/packages.config': PACKAGES_CONFIG.replace(
      '</packages>',
      '<package id="Contoso.Tool" version="2.0.0" /></packages>',
    ),
    'src/Common/Common.projitems':
      '<Project><ItemGroup><Compile Include="$(MSBuildThisFileDirectory)Common.cs" /></ItemGroup></Project>',
    'src/Common/Common.cs': 'class Common { }\n',
    'nuget/contoso.build/1.2.0/build/Contoso.Build.targets': PACKAGE_TARGETS,
    'nuget/contoso.build/1.2.0/analyzers/Contoso.Analyzer.dll': 'analyzer',
    'nuget/contoso.tool/2.0.0/tools/a.txt': 'tool',
    'nuget/microsoft.netframework.referenceassemblies.net462/1.0.3/build/readme.txt': '',
  });
  const sources = () =>
    fs
      .readdirSync(at('src'), { recursive: true })
      .sort()
      .map((name) => [name, fs.statSync(at(`src/${name}`)).mtimeMs]);
  const before = sources();
  let seen, fail;
  const execute = async (_dotnet, args, { cwd }) => {
    if (restoreFrom(at('nuget'), args)) return { ok: true, output: '' };
    const root = path.dirname(path.dirname(args[1]));
    const setting = (name) =>
      args
        .find((item) => item.startsWith(`-p:${name}=`))
        ?.split('=')
        .slice(1)
        .join('=');
    seen = { root, cwd, map: setting('PathMap'), solution: setting('SolutionDir') };
    seen.files = fs
      .readdirSync(root, { recursive: true })
      .filter((name) => fs.statSync(path.join(root, name)).isFile())
      .map((name) => name.replaceAll('\\', '/'))
      .sort();
    if (fail) return { ok: false, output: `${path.join(root, 'B', 'Plugin.cs')}(1,1): ${fail}` };
    fs.writeFileSync(path.join(args[args.indexOf('-o') + 1], 'Contoso.B.dll'), image('Contoso.B'));
    return { ok: true, output: '' };
  };
  const build = async (options) => (await run({ names: ['Contoso.B'], execute, ...options })).assemblies[0];
  const result = await build();
  assert.equal(result.status, 'built', result.output);
  assert.ok(!seen.root.startsWith(at('src')), 'the copy is outside the checkout');
  assert.equal(seen.cwd, at('src/B'), 'the SDK is chosen from the folder of the project');
  assert.equal(seen.map, `${seen.root}=${at('src')}`, 'the PDB names the files of the checkout');
  assert.equal(seen.solution, `${seen.root}/`);
  for (const name of [
    'B/Contoso.B.csproj',
    'B/Labels.resx',
    'B/Plugin.cs',
    'Common/Common.cs',
    'packages/Contoso.Build.1.2.0/analyzers/Contoso.Analyzer.dll',
    'packages/Contoso.Build.1.2.0/build/Contoso.Build.targets',
    'packages/Contoso.Tool.2.0.0/tools/a.txt',
  ])
    assert.ok(seen.files.includes(name), `${name} in ${seen.files}`);
  assert.equal((await build()).status, 'current');
  fail = 'error CS0103: Invented';
  const failed = await build({ force: true });
  assert.ok(failed.output.startsWith(at('src/B/Plugin.cs')), failed.output);
  assert.match(failed.output, /a copy of the project was built.*restore the packages in the checkout/);
  assert.deepEqual(sources(), before, 'the checkout is not written');
});

test('a failed build of an older project says what to do about parts that need Visual Studio', async (t) => {
  const failure = async (properties, output) => {
    const { run } = await project(t, {
      'src/B/Contoso.B.csproj': `<Project><PropertyGroup>${properties}</PropertyGroup><ItemGroup><Compile Include="Plugin.cs" /><Reference Include="Contoso.Lib"><HintPath>..\\lib\\Contoso.Lib.dll</HintPath></Reference></ItemGroup></Project>`,
    });
    const execute = async () => ({ ok: false, output });
    return (await run({ names: ['Contoso.B'], execute })).assemblies[0].output;
  };
  const key = '<AssemblyOriginatorKeyFile>Contoso.snk</AssemblyOriginatorKeyFile>';
  const event = '<PostBuildEvent>signtool.exe $(TargetPath)</PostBuildEvent>';
  for (const [properties, output, advice] of [
    [key, 'error CS7027: Error signing output', /The key file \S+Contoso\.snk is not in the checkout\. Put it there/],
    [event, 'error MSB3073: The command exited with code 127', /\(PostBuildEvent of Contoso\.B\.csproj\).*Windows_NT/],
    [
      '',
      "error CS0246: 'Lib' could not be found",
      /assemblies that are not there: \S+Contoso\.Lib\.dll\. Correct the HintPath/,
    ],
    ['', 'error MSB4803: ResolveComReference is not supported', /only in the MSBuild of Visual Studio/],
    ['', 'error MSB4019: The imported project was not found', /Condition="Exists/],
    ['', 'error : PFX signing not supported on .NET Core.', /Sign with an \.snk file/],
    [
      '',
      'error : This project references NuGet package(s) that are missing',
      /packages\.config of the project does not name/,
    ],
  ]) {
    const text = await failure(properties, output);
    assert.ok(text.startsWith(output), text);
    assert.match(text, advice);
  }
  assert.equal(await failure('', 'error CS1002: ; expected'), 'error CS1002: ; expected', 'no advice without a cause');
});

const streams = () => {
  const text = { out: '', err: '' };
  return {
    text,
    stdout: { write: (part) => (text.out += part) },
    stderr: { write: (part) => (text.err += part) },
  };
};

test('the command reads a project file, checks without an SDK and answers 1 for a stale build', async (t) => {
  const { at, statuses } = await project(t);
  const command = async (...args) => {
    const io = streams();
    const code = await runPluginsCommand([...args, '--project', at('mirage.yml')], io);
    return { code, ...io.text };
  };
  const stale = await command('check', '--json');
  assert.equal(stale.code, 1);
  const report = JSON.parse(stale.out);
  assert.deepEqual([report.ok, report.command], [false, 'check']);
  assert.deepEqual(
    report.assemblies.map(({ status }) => status),
    ['stale', 'stale'],
  );
  await statuses();
  const current = await command('check');
  assert.deepEqual(current, { code: 0, out: 'Contoso.A: up to date\nContoso.B: up to date\n', err: '' });
  assert.match((await command('check', '--force')).err, /--force is supported only by plugins build/);
  assert.match((await command('bulid')).err, /Unknown plugins action "bulid"/);
});

test('a project file cannot silently replace a checkout, environment or named source profile', async (t) => {
  const { at } = await project(t);
  const projectFile = at('mirage.yml');
  for (const [option, flag, value, message] of [
    ['repo', '--repo', at('src'), /Use --project or a catalogue site/],
    ['env', '--env', 'test', /Use --project or a catalogue site/],
    ['sourceProfile', '--source-profile', 'feature', /Use either --source-profile NAME or --project/],
  ]) {
    const io = streams();
    assert.equal(await runPluginsCommand(['check', '--project', projectFile, flag, value], io), 1);
    assert.match(io.text.err, message);
    await assert.rejects(buildPlugins({ projectFile, [option]: value, check: true }), message);
  }
});

test('a standalone preStart can build plug-ins from listed Solutions without the portal export', async (t) => {
  const mirage = {
    solutionRoots: ['./solution'],
    pluginAssemblyBuilds: './builds',
    pluginAssemblySources: { sourceRoot: './src' },
  };
  const site = { source: 'missing-portal', environments: { dev: 'https://portal.example.test' }, mirage };
  const discovery = { ...site, mirage: { ...mirage, solutionRoots: [] } };
  const { at, statuses } = await project(t, {
    'paqvilo.config.yml': JSON.stringify({ sourceRoot: './other', sites: { portal: site, discovery } }),
  });
  const config = at('paqvilo.config.yml');
  const repo = at('.');
  const selection = { config, site: 'portal', repo };
  await statuses();
  const io = streams();
  const args = ['build', '--config', config, '--site', 'portal', '--repo', repo, '--json'];
  assert.equal(await runPluginsCommand(args, io), 0, io.text.err || io.text.out);
  const report = await buildPlugins({ ...selection, check: true });
  assert.deepEqual(report.assemblies, JSON.parse(io.text.out).assemblies);
  assert.deepEqual(
    report.assemblies.map(({ name, status }) => [name, status]),
    [
      ['Contoso.A', 'current'],
      ['Contoso.B', 'current'],
    ],
  );
  await assert.rejects(buildPlugins({ ...selection, check: true, sourceProfile: 'unknown' }), /Unknown source profile/);
  await assert.rejects(resolveReportInputs(selection), { code: 'source_not_portal_extract' });
  await assert.rejects(buildPlugins({ ...selection, site: 'discovery', check: true }), {
    code: 'source_not_portal_extract',
  });
});

test('plugins check uses the default standalone catalogue site without --site or --config', async (t) => {
  const mirage = {
    runtime: { kind: 'dataverse-api' },
    solutionRoots: ['./solution'],
    pluginAssemblyBuilds: './builds',
    pluginAssemblySources: './src',
  };
  const { at } = await project(t, {
    'paqvilo.config.yml': JSON.stringify({ defaultSite: 'api', sites: { api: { mirage } } }),
  });
  const cwd = process.cwd();
  try {
    process.chdir(at('.'));
    const io = streams();
    assert.equal(await runPluginsCommand(['check', '--json'], io), 1);
    const report = JSON.parse(io.text.out);
    assert.ifError(report.error);
    assert.deepEqual(
      report.assemblies.map(({ name, status }) => [name, status]),
      [
        ['Contoso.A', 'stale'],
        ['Contoso.B', 'stale'],
      ],
    );
    assert.deepEqual(await buildPlugins({ check: true }), report);
  } finally {
    process.chdir(cwd);
  }
});

test('buildPlugins answers with the report that the command prints with --json', async (t) => {
  const { at } = await project(t);
  const command = async (...args) => {
    let out = '';
    const code = await runPluginsCommand([...args, '--project', at('mirage.yml'), '--json'], {
      stdout: { write: (text) => (out += text) },
    });
    return { code, report: JSON.parse(out) };
  };
  // A check starts no build, so it needs no SDK. The answer is a report, not a rejection, when builds are out of date.
  const report = await buildPlugins({ projectFile: pathToFileURL(at('mirage.yml')), check: true });
  const printed = await command('check');
  assert.deepEqual(report, printed.report);
  assert.equal(report.ok, false);
  assert.equal(report.command, 'check');
  assert.equal(printed.code, 1);
  assert.deepEqual(
    report.assemblies.map(({ name, status }) => [name, status]),
    [
      ['Contoso.A', 'stale'],
      ['Contoso.B', 'stale'],
    ],
  );
  const one = await buildPlugins({ projectFile: at('mirage.yml'), assembly: 'Contoso.B', check: true });
  assert.deepEqual(one, (await command('check', '--assembly', 'Contoso.B')).report);
  await assert.rejects(
    buildPlugins({ projectFile: at('mirage.yml'), assembly: 'Contoso.C', check: true }),
    /Contoso\.C/,
  );
  await assert.rejects(buildPlugins({ projectFile: at('mirage.yml'), site: 'main' }), /not both/);
  for (const [options, message] of [
    [{ project: 'mirage.yml' }, /does not know the option 'project'/],
    [{ assembly: [] }, /assembly must be a name or a list of names/],
    [{ force: 'yes' }, /force must be true or false/],
    [{ check: true, force: true }, /force applies to a build/],
    [{ site: '' }, /site must be a non-empty string/],
  ])
    await assert.rejects(buildPlugins(options), { name: 'TypeError', message });
});

test(
  'an installed SDK builds a project without writing into its folder',
  { skip: !sdk && 'no .NET SDK' },
  async (t) => {
    // The SDK contains the reference assemblies of its own version, so this build needs no download.
    const framework = `net${sdk?.sdkVersion.split('.')[0]}.0`;
    const { at, run } = await project(t, {
      'src/B/Contoso.B.csproj': `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>${framework}</TargetFramework></PropertyGroup></Project>`,
    });
    const before = fs.readdirSync(at('src'), { recursive: true }).sort();
    const build = async () =>
      (await run({ names: ['Contoso.B'], toolchain: () => sdk, execute: undefined })).assemblies[0];
    const built = await build();
    assert.equal(built.status, 'built', built.output);
    assert.equal((await build()).status, 'current');
    fs.writeFileSync(at('src/B/Plugin.cs'), 'class B {\n');
    const failed = await build();
    assert.equal(failed.status, 'failed');
    assert.match(failed.output, /Plugin\.cs\(\d+,\d+\): error CS1513/);
    assert.deepEqual(fs.readdirSync(at('src'), { recursive: true }).sort(), before);
  },
);

// The reference assemblies of the installed SDK stand in for those of the .NET Framework, which would be a download.
const referencePack = () => {
  const packs = sdk && path.join(path.dirname(sdk.dotnet), 'packs', 'Microsoft.NETCore.App.Ref');
  if (!packs || !fs.existsSync(packs)) return null;
  const folder = path.join(packs, fs.readdirSync(packs).sort().at(-1), 'ref');
  return path.join(folder, fs.readdirSync(folder)[0]);
};
const REFERENCES = referencePack();

test(
  'an installed SDK builds a Visual Studio project whose packages folder is missing',
  { skip: !REFERENCES && 'no .NET SDK with reference assemblies' },
  async (t) => {
    const { at, run } = await project(t, {
      'src/nuget.config':
        '<configuration><packageSources><clear /><add key="local" value="../feed" /></packageSources></configuration>',
      'src/B/Contoso.B.csproj': visualStudioProject(),
      'src/B/packages.config': PACKAGES_CONFIG,
      'src/B/Plugin.cs':
        '#if !CONTOSO_BUILD\n#error the targets of the package are missing\n#endif\n[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]\nclass B { void Run() { } }\n',
    });
    const framework = 'Microsoft.NETFramework.ReferenceAssemblies.net462';
    const v462 = 'build/.NETFramework/v4.6.2';
    const reference = (name) => ({ name: `${v462}/${name}`, data: fs.readFileSync(path.join(REFERENCES, name)) });
    fs.mkdirSync(at('feed'));
    const pack = (id, version, files) => {
      const nuspec = `<package><metadata><id>${id}</id><version>${version}</version><authors>Contoso</authors><description>Invented</description></metadata></package>`;
      fs.writeFileSync(
        at(`feed/${id}.${version}.nupkg`),
        zipOf([{ name: `${id}.nuspec`, data: Buffer.from(nuspec) }, ...files]),
      );
    };
    pack('Contoso.Build', '1.2.0', [
      { name: 'build/Contoso.Build.targets', data: Buffer.from(PACKAGE_TARGETS) },
      { name: 'analyzers/Contoso.Analyzer.dll', data: image('Contoso.Analyzer') },
    ]);
    pack(framework, '1.0.3', [
      ...['mscorlib.dll', 'System.Runtime.dll'].map(reference),
      {
        name: `${v462}/RedistList/FrameworkList.xml`,
        data: Buffer.from('<FileList Name=".NET Framework 4.6.2" Redist="Microsoft-Windows-CLRCoreComp.4.6.2" />'),
      },
    ]);
    const before = fs.readdirSync(at('src'), { recursive: true }).sort();
    const build = async () =>
      (
        await run({
          names: ['Contoso.B'],
          toolchain: () => sdk,
          execute: undefined,
          env: { ...process.env, NUGET_PACKAGES: at('cache') },
        })
      ).assemblies[0];
    const built = await build();
    assert.equal(built.status, 'built', built.output);
    assert.equal((await build()).status, 'current');
    const { documents } = readPortablePdb(fs.readFileSync(at('builds/Contoso.B.pdb')));
    assert.ok(
      documents.some(({ name }) => path.resolve(name) === at('src/B/Plugin.cs')),
      JSON.stringify(documents),
    );
    assert.deepEqual(fs.readdirSync(at('src'), { recursive: true }).sort(), before, 'the checkout is not written');
  },
);
