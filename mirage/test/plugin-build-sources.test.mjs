// @test-kind contract: pluginAssemblySources maps C# sources to local plug-in builds by project and compares timestamps or content
// Invented projects: A and B are plug-ins, Shared is referenced by both, A.Tests only tests A.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { importSolutionMetadata } from '../lib/solution-metadata.mjs';
import { clrToolchain } from '../lib/clr-toolchain.mjs';
import { dotnetBuildInputs, dotnetCompile } from '../lib/clr-dotnet.mjs';
import { parseSetting, resolveCatalogueSettings, runtimeOptions } from '../lib/config-keys.mjs';
import { COMMAND_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';
import { buildAssembly } from './clr-assembly-fixture.mjs';
import { pluginId } from './plugin-fixture.mjs';
import { sourceFixture } from './fixtures/source-site.mjs';

const ASSEMBLIES = ['Contoso.A', 'Contoso.B'];
const PLUGIN_FILES = {
  'src/A/A.csproj':
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><AssemblyName>Contoso.A</AssemblyName></PropertyGroup>' +
    '<ItemGroup><ProjectReference Include="..\\Shared\\Shared.csproj" /></ItemGroup></Project>',
  'src/A/Plugin.cs': 'namespace Contoso.A { public class Plugin { public int Run() { return 1; } } }\n',
  // The file name is the assembly name of a project that sets none.
  'src/B/Contoso.B.csproj':
    '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="$(MSBuildThisFileDirectory)../Middle/Middle.csproj" /></ItemGroup></Project>',
  'src/B/Plugin.cs': 'namespace Contoso.B { public class Plugin { public int Run() { return 2; } } }\n',
  'src/Middle/Middle.csproj':
    '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="../Shared/Shared.csproj" /></ItemGroup></Project>',
  'src/Middle/Middle.cs': 'namespace Contoso { public class Middle { public int Run() { return 3; } } }\n',
  'src/Shared/Shared.csproj': '<Project Sdk="Microsoft.NET.Sdk" />',
  'src/Shared/Rules.cs': 'namespace Contoso { public class Rules { public int Run() { return 4; } } }\n',
  'src/A/A.Tests/A.Tests.csproj':
    '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="../A.csproj" /></ItemGroup></Project>',
  'src/A/A.Tests/PluginTests.cs': 'public class PluginTests { }\n',
};
const registrations = Object.fromEntries(
  ASSEMBLIES.map((name, index) => [
    `solution/PluginAssemblies/${name}/${name}.xml`,
    `<PluginAssembly PluginAssemblyId="{${pluginId(index + 1)}}"><Name>${name}</Name><IsolationMode>2</IsolationMode><SourceType>0</SourceType></PluginAssembly>`,
  ]),
);
const day = (n) => new Date(2020, 0, n);

/** The sources date from day 1 and the builds from day 2, unless `builds` is false. */
async function project(t, { files = {}, builds = true } = {}) {
  const { root } = await sourceFixture(t, {
    prefix: 'plugin-build-sources-',
    files: {
      'solution/Other/Solution.xml':
        '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName></SolutionManifest></ImportExportXml>',
      ...registrations,
      ...PLUGIN_FILES,
      ...files,
    },
  });
  const at = (name) => path.join(root, name);
  for (const name of fs.readdirSync(at('src'), { recursive: true })) {
    if (/\.(?:cs|csproj)$/.test(name)) fs.utimesSync(at(path.join('src', name)), day(1), day(1));
  }
  fs.mkdirSync(at('builds'));
  if (builds)
    for (const name of ASSEMBLIES) {
      fs.writeFileSync(at(`builds/${name}.dll`), buildAssembly({ name, typeRefs: ['System.Object'], typeDefs: [] }));
      fs.utimesSync(at(`builds/${name}.dll`), day(2), day(2));
    }
  const diagnostics = async (pluginAssemblySources = at('src')) =>
    (await importSolutionMetadata([at('solution')], { pluginAssemblyBuilds: at('builds'), pluginAssemblySources }))
      .plugins.diagnostics;
  const stale = async (sources) =>
    (await diagnostics(sources))
      .filter(({ code }) => code === 'PLUGIN_ASSEMBLY_BUILD_STALE')
      .map((note) => [path.basename(note.file), slashes(path.relative(root, note.sourceFile)), note.reason]);
  const edit = (name, date = 3) => fs.utimesSync(at(name), day(date), day(date));
  return { root, at, diagnostics, stale, edit };
}
const slashes = (file) => file.replaceAll('\\', '/');

test('an edited source warns only for the assemblies its project is built into', async (t) => {
  const { at, stale, edit, diagnostics } = await project(t);
  assert.deepEqual(await stale(), []);
  edit('src/A/Plugin.cs');
  assert.deepEqual(await stale(), [['Contoso.A.dll', 'src/A/Plugin.cs', 'newer']]);
  const [note] = (await diagnostics()).filter(({ code }) => code === 'PLUGIN_ASSEMBLY_BUILD_STALE');
  assert.equal(note.project, at('src/A/A.csproj'));
  assert.equal(note.sourceRoot, at('src/A'));
  // A test project below the plug-in folder belongs to no registered assembly.
  edit('src/A/Plugin.cs', 1);
  edit('src/A/A.Tests/PluginTests.cs');
  assert.deepEqual(await stale(), []);
});

test('an edited shared project warns for every assembly that references it, also through another project', async (t) => {
  const { at, stale, edit } = await project(t);
  edit('src/Shared/Rules.cs');
  const both = ASSEMBLIES.map((name) => [`${name}.dll`, 'src/Shared/Rules.cs', 'newer']);
  assert.deepEqual(await stale(), both);
  // The reference is followed outside the configured folders.
  assert.deepEqual(await stale([at('src/A'), at('src/B')]), both);
});

// `plugins check` follows the same rule: mirage/test/plugin-assembly-build-command.test.mjs.
test('only the output folders of the project itself and dot folders hold no source', async (t) => {
  const fixture = async (content, names) => {
    const files = Object.fromEntries(names.map((name) => [path.posix.join('src/A', name), '// source\n']));
    const { stale, edit } = await project(t, { files: { 'src/A/A.csproj': sdk(content), ...files } });
    return async (name) => {
      edit(`src/A/${name}`);
      const found = await stale();
      edit(`src/A/${name}`, 1);
      assert.ok(found.every(([dll, file]) => dll === 'Contoso.A.dll' && file === path.posix.join('src/A', name)));
      return found.length === 1;
    };
  };
  const nested = ['Services/Bin/Rules.cs', 'Services/obj/Rules.cs'];
  const outside = ['Bin/Rules.cs', 'obj/Debug/Rules.cs', '.vs/Rules.cs', 'Services/.x/Rules.cs'];
  const skipped = ['node_modules/x/Rules.cs', 'A.Tests/obj/Rules.cs'];
  const plain = await fixture('', [...nested, ...outside, ...skipped]);
  for (const name of nested) assert.equal(await plain(name), true, name);
  for (const name of [...outside, ...skipped]) assert.equal(await plain(name), false, name);

  const output = '<PropertyGroup><BaseOutputPath>out/</BaseOutputPath></PropertyGroup>';
  const configured = await fixture(output, ['out/Rules.cs', 'bin/Rules.cs']);
  assert.equal(await configured('out/Rules.cs'), false);
  assert.equal(await configured('bin/Rules.cs'), true, 'bin is a folder like others then');

  const named = '<ItemGroup><Compile Include=".gen/One.cs;.more/**/*.cs" /></ItemGroup>';
  const explicit = await fixture(named, ['.gen/One.cs', '.gen/Two.cs', '.more/deep/Three.cs', '.vs/Four.cs']);
  assert.equal(await explicit('.gen/One.cs'), true);
  assert.equal(await explicit('.gen/Two.cs'), false, 'the item names another file');
  assert.equal(await explicit('.more/deep/Three.cs'), true);
  assert.equal(await explicit('.vs/Four.cs'), false);

  const linked = '<ItemGroup><Compile Include="../Linked/**/*.cs" /></ItemGroup>';
  const elsewhere = await fixture(linked, ['../Linked/Bin/Rules.cs', '../Linked/.x/Rules.cs']);
  assert.equal(await elsewhere('../Linked/Bin/Rules.cs'), true);
  assert.equal(await elsewhere('../Linked/.x/Rules.cs'), true, 'the pattern names every folder');
});

test('files a project links from elsewhere belong to it', async (t) => {
  const { stale, edit } = await project(t, {
    files: {
      'src/A/A.csproj':
        '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><AssemblyName>Contoso.A</AssemblyName></PropertyGroup><ItemGroup>' +
        '<Compile Include="*.cs" /><Compile Include="..\\Linked\\One.cs;..\\Pattern\\**\\*.cs" /></ItemGroup><Import Project="..\\Common\\Common.projitems" Label="Shared" /></Project>',
      'src/Linked/One.cs': '// one\n',
      'src/Linked/Other.cs': '// other\n',
      'src/Pattern/deep/Two.cs': '// two\n',
      'src/Common/Common.projitems': '<Project />',
      'src/Common/Three.cs': '// three\n',
    },
  });
  for (const name of ['Linked/One.cs', 'Pattern/deep/Two.cs', 'Common/Three.cs']) {
    edit(`src/${name}`);
    assert.deepEqual(await stale(), [['Contoso.A.dll', `src/${name}`, 'newer']]);
    edit(`src/${name}`, 1);
  }
  edit('src/Linked/Other.cs');
  assert.deepEqual(await stale(), []);
});

const sdk = (content) =>
  `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><AssemblyName>Contoso.A</AssemblyName></PropertyGroup>${content}</Project>`;
const uncertain = async (fixture) =>
  (await fixture.diagnostics())
    .filter(({ code }) => code === 'PLUGIN_ASSEMBLY_BUILD_UNCERTAIN')
    .map((note) => [path.basename(note.file), path.basename(note.sourceFile), note.severity]);

test('a nested Directory.Build.props can import the one above it', async (t) => {
  const { diagnostics, edit } = await project(t, {
    files: {
      'src/Directory.Build.props':
        '<Project><PropertyGroup><DefaultItemExcludes>$(DefaultItemExcludes);Samples/**</DefaultItemExcludes></PropertyGroup></Project>',
      'src/B/Directory.Build.props':
        "<Project><Import Project=\"$([MSBuild]::GetPathOfFileAbove('Directory.Build.props', '$(MSBuildThisFileDirectory)../'))\" /></Project>",
      'src/B/Samples/One.cs': 'class One { }\n',
    },
  });
  edit('src/B/Samples/One.cs');
  const doubts = (await diagnostics()).filter(({ code }) => /BUILD_(?:STALE|UNCERTAIN)/.test(code));
  assert.deepEqual(doubts, []);
});

test('a file the project removes from its build never makes the build stale', async (t) => {
  for (const [name, content, more = {}] of [
    ['Compile Remove', '<ItemGroup><Compile Remove="Samples\\**\\*.cs;Old?.cs" /></ItemGroup>'],
    [
      'default excludes',
      '<PropertyGroup><DefaultItemExcludes>$(DefaultItemExcludes);samples/**;Old1.cs</DefaultItemExcludes></PropertyGroup>',
    ],
    [
      'no default files',
      '<PropertyGroup><EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup><ItemGroup><Compile Include="**/*.cs" Exclude="Samples/**;Old1.cs" /></ItemGroup>',
    ],
    [
      'Directory.Build.targets',
      '',
      {
        'src/Directory.Build.targets':
          '<Project><ItemGroup><Compile Remove="Samples/**;Old1.cs" /></ItemGroup></Project>',
      },
    ],
    [
      'a property of Directory.Build.props',
      '<ItemGroup><Compile Remove="$(LeftOut)/**;Old1.cs" /></ItemGroup>',
      {
        'src/Directory.Build.props':
          '<Project><Import Project="build/names.props" Condition="Exists(\'$(MSBuildThisFileDirectory)build/names.props\')" /></Project>',
        'src/build/names.props':
          "<Project><PropertyGroup><LeftOut Condition=\"'$(LeftOut)' == ''\">Samples</LeftOut></PropertyGroup></Project>",
      },
    ],
    [
      'no SDK',
      null,
      {
        'src/A/A.csproj':
          '<Project ToolsVersion="15.0"><PropertyGroup><AssemblyName>Contoso.A</AssemblyName></PropertyGroup><ItemGroup><Compile Include="Plugin.cs" /></ItemGroup><Import Project="$(MSBuildToolsPath)\\Microsoft.CSharp.targets" /></Project>',
      },
    ],
  ]) {
    const fixture = await project(t, {
      files: {
        'src/A/Samples/deep/Sample.cs': '// sample\n',
        'src/A/Old1.cs': '// old\n',
        ...(content !== null && { 'src/A/A.csproj': sdk(content) }),
        ...more,
      },
    });
    fixture.edit('src/A/Samples/deep/Sample.cs');
    fixture.edit('src/A/Old1.cs');
    assert.deepEqual(await fixture.stale(), [], name);
    assert.deepEqual(await uncertain(fixture), [], name);
    fixture.edit('src/A/Plugin.cs');
    assert.deepEqual(await fixture.stale(), [['Contoso.A.dll', 'src/A/Plugin.cs', 'newer']], name);
  }
});

test('a Remove that MSBuild applies before the default files takes nothing away', async (t) => {
  const fixture = await project(t, {
    files: {
      'src/A/Samples/Sample.cs': '// sample\n',
      'src/A/A.csproj': sdk(''),
      'src/A/Directory.Build.props': '<Project><ItemGroup><Compile Remove="Samples/**" /></ItemGroup></Project>',
    },
  });
  fixture.edit('src/A/Samples/Sample.cs');
  assert.deepEqual(await fixture.stale(), [['Contoso.A.dll', 'src/A/Samples/Sample.cs', 'newer']]);
});

test('a file that only a build can decide about is named as uncertain, not as stale', async (t) => {
  const removal = '<Compile Remove="Samples/**" />';
  for (const [name, content] of [
    ['a condition on the item', removal.replace(' />', ` Condition="'$(TargetFramework)' == 'net462'" />`)],
    ['an unknown property', '<Compile Remove="$(LeftOut)" />'],
    [
      'an unknown default',
      null,
      '<PropertyGroup><DefaultItemExcludes>$(DefaultItemExcludes);$(LeftOut)</DefaultItemExcludes></PropertyGroup>',
    ],
    [
      'a choice',
      null,
      `<Choose><When Condition="'$(Slim)' == 'true'"><ItemGroup>${removal}</ItemGroup></When></Choose>`,
    ],
    ['an import', null, '<Import Project="$(SharedBuild)/common.props" />'],
  ].map(([label, item, whole]) => [label, whole ?? `<ItemGroup>${item}</ItemGroup>`])) {
    const fixture = await project(t, {
      files: { 'src/A/Samples/Sample.cs': '// s\n', 'src/A/A.csproj': sdk(content) },
    });
    assert.deepEqual(await uncertain(fixture), [], name);
    fixture.edit('src/A/Samples/Sample.cs');
    assert.deepEqual(await fixture.stale(), [], name);
    assert.deepEqual(await uncertain(fixture), [['Contoso.A.dll', 'Sample.cs', 'info']], name);
  }
});

test('conditions the files themselves decide count, and a conditional reference is uncertain', async (t) => {
  const fixture = await project(t, {
    files: {
      'src/Directory.Build.props':
        '<Project><PropertyGroup><Slim>true</Slim><Prefix>Contoso</Prefix></PropertyGroup></Project>',
      'src/A/A.csproj':
        '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><AssemblyName>$(Prefix).$(MSBuildProjectName)</AssemblyName></PropertyGroup>' +
        `<ItemGroup Condition="'$(Slim)' == 'true'"><Compile Remove="Samples/**" /></ItemGroup>` +
        `<ItemGroup Condition="'$(Slim)' != 'true'"><Compile Remove="Plugin.cs" /></ItemGroup>` +
        `<ItemGroup Condition="'$(Configuration)' == 'Debug'"><ProjectReference Include="../Shared/Shared.csproj" /></ItemGroup></Project>`,
      'src/A/Samples/Sample.cs': '// sample\n',
    },
  });
  fixture.edit('src/A/Samples/Sample.cs');
  assert.deepEqual(await fixture.stale(), []);
  fixture.edit('src/A/Plugin.cs');
  assert.deepEqual(await fixture.stale(), [['Contoso.A.dll', 'src/A/Plugin.cs', 'newer']]);
  fixture.edit('src/A/Plugin.cs', 1);
  fixture.edit('src/Shared/Rules.cs');
  assert.deepEqual(await fixture.stale(), [['Contoso.B.dll', 'src/Shared/Rules.cs', 'newer']]);
  assert.deepEqual(await uncertain(fixture), [['Contoso.A.dll', 'Rules.cs', 'info']]);
});

test('an excluded folder never makes a build stale', async (t) => {
  // Without projects every folder is one build unit, so a test folder counts unless it is excluded.
  const { at, stale, edit } = await project(t);
  for (const name of Object.keys(PLUGIN_FILES).filter((file) => file.endsWith('.csproj'))) fs.rmSync(at(name));
  edit('src/A/A.Tests/PluginTests.cs');
  const file = 'src/A/A.Tests/PluginTests.cs';
  assert.deepEqual(
    await stale(),
    ASSEMBLIES.map((name) => [`${name}.dll`, file, 'newer']),
  );
  assert.deepEqual(await stale({ folders: at('src'), exclude: at('src/A/A.Tests') }), []);
  assert.deepEqual(await stale({ folders: [at('src')], exclude: [at('src/A/A.Tests')] }), []);
  edit('src/A/Plugin.cs', 4);
  assert.equal((await stale({ folders: at('src'), exclude: at('src/A/A.Tests') })).length, 2);
});

test('an excluded folder is skipped inside a mapped project too', async (t) => {
  const { at, stale, edit } = await project(t, { files: { 'src/A/Samples/Sample.cs': '// sample\n' } });
  edit('src/A/Samples/Sample.cs');
  assert.deepEqual(await stale(), [['Contoso.A.dll', 'src/A/Samples/Sample.cs', 'newer']]);
  assert.deepEqual(await stale({ folders: at('src'), exclude: at('src/A/Samples') }), []);
});

test('an assembly without a project, or with one that cannot be followed, compares every folder', async (t) => {
  const { at, stale, edit, diagnostics } = await project(t);
  fs.rmSync(at('src/B/Contoso.B.csproj'));
  edit('src/A/Plugin.cs');
  assert.deepEqual(
    await stale(),
    ASSEMBLIES.map((name) => [`${name}.dll`, 'src/A/Plugin.cs', 'newer']),
  );
  edit('src/A/Plugin.cs', 1);
  edit('src/B/Plugin.cs');
  fs.writeFileSync(
    at('src/A/A.csproj'),
    '<Project><PropertyGroup><AssemblyName>Contoso.A</AssemblyName></PropertyGroup><ItemGroup><ProjectReference Include="$(SharedRoot)/Shared.csproj" /></ItemGroup></Project>',
  );
  assert.deepEqual(
    await stale(),
    ASSEMBLIES.map((name) => [`${name}.dll`, 'src/B/Plugin.cs', 'newer']),
  );
  fs.writeFileSync(
    at('src/A/A.csproj'),
    '<Project><PropertyGroup><AssemblyName>Contoso.A</AssemblyName></PropertyGroup><ItemGroup><ProjectReference Include="../Gone/Gone.csproj" /></ItemGroup></Project>',
  );
  assert.equal((await stale()).length, 2);
  const notes = (await diagnostics()).filter(({ code }) => code === 'PLUGIN_ASSEMBLY_SOURCES_UNAVAILABLE');
  assert.equal(notes.length, 1);
  assert.match(notes[0].message, /Gone\.csproj/);
});

test('the object form of pluginAssemblySources resolves and validates its folders', () => {
  const configDir = path.resolve('project/config'),
    sourceRoot = path.resolve('project/checkout');
  const value = {
    folders: ['src', { sourceRoot: 'plugins' }],
    exclude: { sourceRoot: 'plugins/tests' },
    compare: 'content',
  };
  const catalogue = resolveCatalogueSettings({ pluginAssemblySources: value }, { configDir, sourceRoot });
  const expected = {
    folders: [path.join(configDir, 'src'), path.join(sourceRoot, 'plugins')],
    exclude: path.join(sourceRoot, 'plugins/tests'),
    compare: 'content',
  };
  assert.deepEqual(runtimeOptions({ catalogue }).pluginAssemblySources, expected);
  assert.deepEqual(parseSetting('pluginAssemblySources', expected), expected);
  for (const invalid of [
    { exclude: 'src' },
    { folders: [] },
    { folders: 'src', exclude: [] },
    { folders: 'src', exclude: [1] },
    { folders: 'src', compare: 'size' },
    { folders: 'src', other: true },
  ])
    assert.throws(
      () => parseSetting('pluginAssemblySources', invalid),
      /pluginAssemblySources/,
      JSON.stringify(invalid),
    );
});

// ---- Content: real builds with portable PDBs ----------------------------------------------------------------------------

const toolchain = clrToolchain();
const NO_COMPILER = toolchain?.kind !== 'dotnet' && 'portable PDBs need a .NET SDK compiler';
/** Compiles every .cs file of `folder` into `out`, as a build of that checkout does. */
function compile(folder, out, flags = ['/debug:portable'], more = []) {
  const sources = [...fs.readdirSync(folder).filter((name) => name.endsWith('.cs')), ...more];
  const built = dotnetCompile(toolchain, dotnetBuildInputs(toolchain), {
    out,
    target: 'library',
    sources: [...flags, '/deterministic+', ...sources.map((name) => path.join(folder, name))],
    run: spawnSync,
    timeout: COMMAND_HANG_GUARD_MS,
  });
  assert.equal(built.status, 0, built.stdout + built.stderr);
}
const contentProject = async (t, { files, flags } = {}) => {
  const fixture = await project(t, { files, builds: false });
  const { at } = fixture;
  const sources = { folders: at('src'), compare: 'content' };
  const build = (from = at('src'), options = flags) => {
    compile(path.join(from, 'A'), at('builds/Contoso.A.dll'), options);
    compile(path.join(from, 'B'), at('builds/Contoso.B.dll'), options);
    compile(path.join(from, 'Shared'), at('builds/Shared.dll'), options);
    compile(path.join(from, 'Middle'), at('builds/Middle.dll'), options);
  };
  const unavailable = async () =>
    (await fixture.diagnostics(sources))
      .filter(({ code }) => code === 'PLUGIN_ASSEMBLY_SOURCE_HASHES_UNAVAILABLE')
      .map(({ message }) => message);
  return {
    ...fixture,
    build,
    unavailable,
    stale: () => fixture.stale(sources),
    staleByTime: () => fixture.stale({ folders: at('src'), compare: 'time' }),
    staleByDefault: () => fixture.stale(),
  };
};
const replace = (file, from, to) => fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll(from, to));

test(
  'content comparison finds a newer build of another checkout and ignores new timestamps',
  { skip: NO_COMPILER },
  async (t) => {
    const { root, at, build, stale, staleByTime, unavailable, edit } = await contentProject(t);
    const other = path.join(root, 'other-checkout');
    fs.cpSync(at('src'), other, { recursive: true });
    replace(path.join(other, 'A/Plugin.cs'), 'return 1', 'return 10');
    build(other);
    assert.deepEqual(await staleByTime(), [], 'the build is newer than every source');
    assert.deepEqual(await stale(), [['Contoso.A.dll', 'src/A/Plugin.cs', 'changed']]);
    build();
    assert.deepEqual(await stale(), []);
    // A checkout or a touch changes the time only, and Git may convert line endings.
    replace(at('src/A/Plugin.cs'), '\n', '\r\n');
    fs.utimesSync(at('src/A/Plugin.cs'), new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
    assert.equal((await staleByTime()).length, 1);
    assert.deepEqual(await stale(), []);
    assert.deepEqual(await unavailable(), []);
    edit('src/A/Plugin.cs', 1);
  },
);

test('content comparison covers shared projects, removed and added files', { skip: NO_COMPILER }, async (t) => {
  const { at, build, stale } = await contentProject(t, {
    files: { 'src/A/Old.cs': 'namespace Contoso.A { public class Old { public int Run() { return 5; } } }\n' },
  });
  build();
  assert.deepEqual(await stale(), []);
  replace(at('src/Shared/Rules.cs'), 'return 4', 'return 40');
  assert.deepEqual(
    await stale(),
    ASSEMBLIES.map((name) => [`${name}.dll`, 'src/Shared/Rules.cs', 'changed']),
  );
  replace(at('src/Shared/Rules.cs'), 'return 40', 'return 4');
  fs.renameSync(at('src/A/Old.cs'), at('src/A/New.cs'));
  assert.deepEqual(await stale(), [['Contoso.A.dll', 'src/A/Old.cs', 'removed']]);
  build();
  // A file the build does not name is compared by time.
  fs.writeFileSync(at('src/A/Added.cs'), '// no code\n');
  fs.utimesSync(at('src/A/Added.cs'), day(1), day(1));
  assert.deepEqual(await stale(), []);
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(at('src/A/Added.cs'), later, later);
  assert.deepEqual(await stale(), [['Contoso.A.dll', 'src/A/Added.cs', 'newer']]);
});

test(
  'content comparison finds an edited and a removed source in a nested Bin folder',
  { skip: NO_COMPILER },
  async (t) => {
    const { at, build, stale } = await contentProject(t);
    const rules = (value) => `namespace Contoso.A { public class Extra { public int Run() { return ${value}; } } }\n`;
    const write = (name, text) => {
      fs.mkdirSync(path.dirname(at(name)), { recursive: true });
      fs.writeFileSync(at(name), text);
    };
    write('src/A/Services/Bin/Extra.cs', rules(6));
    write('src/A/obj/Generated.cs', 'namespace Contoso.A { public class Made { public int Run() { return 7; } } }\n');
    build();
    compile(
      at('src/A'),
      at('builds/Contoso.A.dll'),
      ['/debug:portable'],
      ['Services/Bin/Extra.cs', 'obj/Generated.cs'],
    );
    fs.rmSync(at('src/A/obj'), { recursive: true });
    assert.deepEqual(await stale(), []);
    write('src/A/Services/Bin/Extra.cs', rules(60));
    assert.deepEqual(await stale(), [['Contoso.A.dll', 'src/A/Services/Bin/Extra.cs', 'changed']]);
    fs.rmSync(at('src/A/Services'), { recursive: true });
    assert.deepEqual(await stale(), [['Contoso.A.dll', 'src/A/Services/Bin/Extra.cs', 'removed']]);
  },
);

test('content comparison reads embedded PDBs, mapped paths and SHA-1 documents', { skip: NO_COMPILER }, async (t) => {
  for (const flags of [
    ['/debug:embedded'],
    ['/debug:portable', '/checksumalgorithm:SHA1'],
    ['/debug:portable', '/pathmap:@root@=/_/'],
  ]) {
    const { root, at, build, stale, unavailable } = await contentProject(t);
    build(
      at('src'),
      flags.map((flag) => flag.replace('@root@', root + path.sep)),
    );
    assert.deepEqual(await stale(), [], flags.join(' '));
    replace(at('src/B/Plugin.cs'), 'return 2', 'return 20');
    assert.deepEqual(await stale(), [['Contoso.B.dll', 'src/B/Plugin.cs', 'changed']], flags.join(' '));
    assert.deepEqual(await unavailable(), []);
  }
});

test(
  'content comparison falls back to timestamps, with a warning, without a matching PDB or project',
  { skip: NO_COMPILER },
  async (t) => {
    const { at, build, stale, unavailable } = await contentProject(t);
    build();
    // The PDB of another build beside the DLL.
    fs.copyFileSync(at('builds/Contoso.B.pdb'), at('builds/Contoso.A.pdb'));
    assert.deepEqual(await unavailable(), [
      `Cannot compare the sources of ${at('builds/Contoso.A.dll')} by content: no matching portable PDB for Contoso.A. Mirage compares timestamps instead.`,
    ]);
    fs.writeFileSync(at('builds/Contoso.A.pdb'), 'Microsoft C/C++ MSF 7.00\r\n');
    assert.equal((await unavailable()).length, 1);
    assert.deepEqual(await stale(), []);
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(at('src/A/Plugin.cs'), later, later);
    assert.deepEqual(await stale(), [['Contoso.A.dll', 'src/A/Plugin.cs', 'newer']]);
    fs.rmSync(at('src/A/A.csproj'));
    assert.match((await unavailable()).join('\n'), /no project builds Contoso\.A/);
  },
);

test(
  'without compare the content decides where a matching PDB allows it, else the time, and nothing warns about hashes',
  { skip: NO_COMPILER },
  async (t) => {
    const { at, build, diagnostics, staleByDefault, staleByTime } = await contentProject(t);
    build();
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(at('src/A/Plugin.cs'), later, later);
    assert.equal((await staleByTime()).length, 1);
    assert.deepEqual(await staleByDefault(), [], 'the same content with a new time, as after a checkout');
    replace(at('src/B/Plugin.cs'), 'return 2', 'return 20');
    fs.utimesSync(at('src/B/Plugin.cs'), day(1), day(1));
    assert.deepEqual(await staleByDefault(), [['Contoso.B.dll', 'src/B/Plugin.cs', 'changed']]);
    fs.rmSync(at('builds/Contoso.A.pdb'));
    assert.deepEqual(await staleByDefault(), [
      ['Contoso.A.dll', 'src/A/Plugin.cs', 'newer'],
      ['Contoso.B.dll', 'src/B/Plugin.cs', 'changed'],
    ]);
    assert.deepEqual(
      (await diagnostics()).filter(({ code }) => code === 'PLUGIN_ASSEMBLY_SOURCE_HASHES_UNAVAILABLE'),
      [],
    );
  },
);
