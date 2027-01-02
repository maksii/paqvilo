// @test-kind contract: dotnetBuilds are built before the companion services that name them, skipped when nothing changed, and required at their start
// Invented projects: Contoso.Orders.Functions references Shared. A stand-in for dotnet writes the output, except in the last
// test, which uses an installed .NET SDK.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PRE_START_INTERRUPTED, preStartRunner } from '../../lense/pre-start.mjs';
import { preStartReport } from '../../lense/pre-start-steps.mjs';
import { buildDotnetProjects, createSimulator, loadCompanionServices } from '../api.mjs';
import { runDotnetBuildsCommand } from '../dotnet-builds-command.mjs';
import { dotnetToolchain } from '../lib/clr-toolchain.mjs';
import { launchChoices, parseSetting, resolveCatalogueSettings, runtimeIdentity } from '../lib/config-keys.mjs';
import { buildDotnetDefinitions, buildState } from '../lib/dotnet-project-build.mjs';
import { dotnetBuildSettings } from '../lib/launch-settings.mjs';
import { releaseWriterLock, takeWriterLock } from '../lib/transactional-files.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const NAME = 'Contoso.Orders.Functions';
const FILES = {
  [`services/${NAME}/${NAME}.csproj`]:
    '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="../Shared/Shared.csproj" /></ItemGroup></Project>',
  [`services/${NAME}/Program.cs`]: 'class Program { static void Main() { } }\n',
  [`services/${NAME}/host.json`]: '{ "version": "2.0" }\n',
  'services/Shared/Shared.csproj': '<Project Sdk="Microsoft.NET.Sdk" />',
  'services/Shared/Rules.cs': 'public class Rules { }\n',
  'services/schemas/order.json': '{}\n',
};
const sdk = dotnetToolchain();

async function fixture(t, files = {}) {
  const made = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-dotnet-builds-'));
  ownedFixture(t).remove(() => fs.promises.rm(made, { recursive: true, force: true, maxRetries: 5 }));
  const root = fs.realpathSync.native(made);
  const at = (name) => path.join(root, name);
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(at(name)), { recursive: true });
    fs.writeFileSync(at(name), text);
  };
  fs.mkdirSync(at('project'));
  for (const [name, text] of Object.entries({ ...FILES, ...files })) write(name, text);
  const definition = (settings = {}) =>
    dotnetBuildSettings(
      { orders: { project: `${NAME}/${NAME}.csproj`, root: '../services', ...settings } },
      'dotnetBuilds',
      at('project'),
    ).orders;
  const calls = [];
  const dotnet = { answer: null, files: { [`${NAME}.dll`]: 'one', 'host.json': '{}' }, sdk: '11.0.100' };
  const execute = async (_dotnet, args) => {
    calls.push(args);
    const refused = dotnet.answer?.(args);
    if (refused) return { ok: false, output: refused };
    const artifacts = args.indexOf('--artifacts-path');
    const out = artifacts < 0 ? args[args.indexOf('-o') + 1] : path.join(args[artifacts + 1], 'bin', NAME, 'release');
    for (const [name, text] of Object.entries(dotnet.files)) {
      fs.mkdirSync(path.dirname(path.join(out, name)), { recursive: true });
      fs.writeFileSync(path.join(out, name), text);
    }
    return { ok: true, output: '' };
  };
  const report = (settings, options = {}) =>
    buildDotnetDefinitions([definition(settings)], {
      toolchain: { dotnet: 'dotnet', sdkVersion: dotnet.sdk },
      execute,
      ...options,
    });
  const run = async (settings, options) => (await report(settings, options)).builds[0];
  const status = async (settings, options) => (await run(settings, options)).status;
  return { at, write, definition, calls, dotnet, report, run, status };
}

// ---- The declaration ----------------------------------------------------------------------------------------------------

test('a declaration resolves its folders and has defaults', () => {
  const base = path.resolve('/project'),
    sourceRoot = path.resolve('/checkouts/portal');
  const builds = dotnetBuildSettings(
    {
      orders: { project: 'Orders/Orders.csproj', root: { sourceRoot: '../services', variable: 'CONTOSO_SERVICES' } },
      stock: {
        project: 'Stock.slnx',
        root: '../stock',
        configuration: 'Debug',
        output: 'build/stock',
        inputs: ['x/*.json'],
      },
      left: null,
    },
    'dotnetBuilds',
    base,
    sourceRoot,
  );
  assert.deepEqual(builds, {
    orders: {
      name: 'orders',
      project: 'Orders/Orders.csproj',
      dir: base,
      folder: path.resolve('/checkouts/services'),
      variable: 'CONTOSO_SERVICES',
      configuration: 'Release',
      output: path.join(base, '.paqvilo/build/orders'),
    },
    stock: {
      name: 'stock',
      project: 'Stock.slnx',
      dir: base,
      folder: path.resolve('/stock'),
      configuration: 'Debug',
      output: path.join(base, 'build/stock'),
      inputs: ['x/*.json'],
    },
  });
});

// @test-kind security: a declared path cannot leave the folder it starts at, and no value becomes another argument of the build
test('a declaration refuses paths that leave their folder and values that are no names', () => {
  const project = 'Orders.csproj';
  for (const [build, message] of [
    [{}, /orders\.project must be a relative path/],
    [{ project: '../Orders.csproj' }, /orders\.project must be a relative path without \.\./],
    [{ project: 'a/../../Orders.csproj' }, /orders\.project must be a relative path without/],
    [{ project: '/srv/Orders.csproj' }, /orders\.project must be a relative path/],
    [{ project: String.raw`C:\srv\Orders.csproj` }, /orders\.project must be a relative path/],
    [{ project: 'Orders.dll' }, /orders\.project must be a project file/],
    [{ project, output: '..' }, /orders\.output must be a relative path/],
    [{ project, output: '/srv/out' }, /orders\.output must be a relative path/],
    [{ project, output: './' }, /orders\.output must be a folder of its own/],
    [{ project, inputs: ['../schemas'] }, /orders\.inputs\[0\] must be a relative path/],
    [{ project, inputs: ['schemas', '/etc/hosts'] }, /orders\.inputs\[1\] must be a relative path/],
    [{ project, inputs: [] }, /orders\.inputs must be a list of paths/],
    [{ project, configuration: '-p:X=1' }, /orders\.configuration must be a name/],
    [{ project, framework: 'net10.0 -x' }, /orders\.framework must be a name/],
    [{ project: 'Orders.sln', framework: 'net10.0' }, /framework belongs to a project file/],
    [{ project, root: {} }, /orders\.root needs sourceRoot, variable or both/],
    [{ project, root: { sourceRoot: '/srv' } }, /orders\.root\.sourceRoot must be a relative path/],
    [{ project, root: { variable: 'A-B' } }, /orders\.root\.variable must be the name/],
    [{ project, root: { folder: 'x' } }, /folder/],
    [{ project, arguments: ['-x'] }, /arguments/],
  ])
    assert.throws(() => parseSetting('dotnetBuilds', { orders: build }), message, JSON.stringify(build));
  const two = (first, second) => () =>
    parseSetting('dotnetBuilds', { a: { project, output: first }, b: { project, output: second } });
  assert.throws(two('out', 'out/b'), /b\.output must not be the output folder of a or inside it/);
  assert.throws(two('out/a', 'OUT'), /a\.output must not be the output folder of b/);
  assert.doesNotThrow(two('out', 'out-b'));
});

test('a service names declared builds, in the site and in its profiles', () => {
  const service = { name: 'functions', command: ['node', 'x.mjs'], builds: ['orders'] };
  const resolve = (settings) => resolveCatalogueSettings(settings, { configDir: '/project', sourceRoot: '/portal' });
  const dotnetBuilds = { orders: { project: 'Orders.csproj' }, unused: { project: 'Unused.csproj' } };
  const mirage = resolve({
    dotnetBuilds,
    companionServices: [service],
    profiles: { own: { companionServices: [service] }, all: {}, none: { companionServices: [] } },
  });
  const names = (args) => launchChoices(args, { catalogue: mirage }).preStart.map(({ command }) => command.at(-1));
  assert.deepEqual(names({}), ['orders']);
  assert.deepEqual(names({ profile: 'own' }), ['orders']);
  assert.deepEqual(names({ profile: 'all' }), ['orders'], 'a profile without services runs those of the site');
  assert.deepEqual(names({ profile: 'none' }), []);
  assert.throws(
    () => resolve({ dotnetBuilds, companionServices: [{ ...service, builds: ['typo'] }] }),
    /mirage\.companionServices\[0\]\.builds names the unknown build 'typo'\. dotnetBuilds: orders, unused\./,
  );
  assert.throws(() => resolve({ companionServices: [{ ...service, builds: 'orders' }] }), /builds must be a list/);
});

// ---- Digest -------------------------------------------------------------------------------------------------------------

test('an unchanged build is skipped, and a changed input, configuration, SDK or output builds again', async (t) => {
  const { at, write, run, status, calls, dotnet } = await fixture(t);
  const before = fs.readdirSync(at('services'), { recursive: true }).sort();
  const built = await run();
  assert.equal(built.status, 'built', built.output);
  assert.equal(built.reason, 'no finished build is recorded');
  const output = at('project/.paqvilo/build/orders');
  assert.equal(built.folder, output);
  assert.deepEqual(fs.readdirSync(output).sort(), ['.paqvilo', `${NAME}.dll`, 'host.json']);
  assert.deepEqual(
    fs.readdirSync(path.join(output, '.paqvilo')),
    ['dotnet-build.json'],
    'no lock or work folder is left',
  );
  assert.deepEqual(fs.readdirSync(at('services'), { recursive: true }).sort(), before, 'the checkout is not written');
  assert.equal(await status(), 'current');
  assert.equal(calls.length, 1);

  const rebuilt = async (reason, settings) => {
    const checked = await run(settings, { check: true });
    assert.equal(checked.status, 'stale');
    assert.match(checked.reason, reason);
    const count = calls.length;
    assert.equal(await status(settings), 'built');
    assert.equal(calls.length, count + 1, 'the check builds nothing');
    assert.equal(await status(settings), 'current');
  };
  for (const name of [`${NAME}/Program.cs`, `${NAME}/host.json`, 'Shared/Rules.cs', 'Directory.Build.props']) {
    write(`services/${name}`, '<Project />');
    fs.utimesSync(at(`services/${name}`), new Date(2001, 0, 1), new Date(2001, 0, 1));
    await rebuilt(/its sources or its configuration changed/);
  }
  write(`services/${NAME}/bin/Debug/x.dll`, 'an own build of the developer');
  fs.utimesSync(at('services/Shared/Rules.cs'), new Date(), new Date());
  assert.equal(await status(), 'current', 'neither bin nor a new timestamp is a change');
  await rebuilt(/configuration changed/, { configuration: 'Debug' });
  await rebuilt(/configuration changed/, { framework: 'net10.0' });
  assert.ok(calls.at(-1).join(' ').includes('-f net10.0'));
  await rebuilt(/configuration changed/);
  dotnet.sdk = '11.0.200';
  await rebuilt(/SDK changed from 11\.0\.100 to 11\.0\.200/);
  fs.rmSync(path.join(output, 'host.json'));
  await rebuilt(/host\.json is missing/);
  fs.writeFileSync(path.join(output, 'host.json'), '{"edited":true}');
  assert.equal(await status(), 'current', 'a program may write settings beside itself');
  fs.writeFileSync(path.join(output, `${NAME}.dll`), 'foreign');
  await rebuilt(/\.dll was replaced/);
  for (const library of ['libsample.so', 'libsample.so.1.2', 'libsample.dylib']) {
    dotnet.files[library] = 'native';
    await run({}, { force: true });
    fs.writeFileSync(path.join(output, library), 'foreign');
    await rebuilt(/libsample\S* was replaced/);
  }
  assert.equal((await run({}, { force: true })).status, 'built');
});

test('declared inputs count, also as a pattern, and a misspelt one is an error', async (t) => {
  const { write, run, status } = await fixture(t);
  const settings = { inputs: ['schemas/**/*.json'] };
  await status(settings);
  write('services/schemas/notes.md', 'no input');
  assert.equal(await status(settings), 'current');
  write('services/schemas/deep/line.json', '{}');
  assert.equal(await status(settings), 'built');
  const { status: failed, output } = await run({ inputs: ['schema'] });
  assert.equal(failed, 'failed');
  assert.match(output, /inputs names schema, but no file is there/);
});

test('a project with inputs that only a build resolves is always built, and a check says so', async (t) => {
  const { report, status } = await fixture(t, {
    [`services/${NAME}/${NAME}.csproj`]:
      '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><None Include="$(ContosoAssets)/logo.png" /></ItemGroup></Project>',
  });
  assert.equal(await status(), 'built');
  assert.equal(await status(), 'built');
  const { builds, diagnostics } = await report({}, { check: true });
  assert.equal(builds[0].status, 'current', 'a start could never satisfy another answer');
  assert.deepEqual(
    diagnostics.map(({ code }) => code),
    ['DOTNET_BUILD_INPUTS_UNKNOWN'],
  );
  const declared = { inputs: [NAME] };
  await status(declared);
  assert.equal(await status(declared), 'current');
});

test('a new build removes what only the last one had, and keeps files of others', async (t) => {
  const { at, run, dotnet } = await fixture(t);
  dotnet.files['old/Gone.dll'] = 'old';
  await run();
  const output = at('project/.paqvilo/build/orders');
  fs.writeFileSync(path.join(output, 'notes.txt'), 'mine');
  delete dotnet.files['old/Gone.dll'];
  await run({}, { force: true });
  assert.equal(fs.existsSync(path.join(output, 'old/Gone.dll')), false);
  assert.equal(fs.readFileSync(path.join(output, 'notes.txt'), 'utf8'), 'mine');
});

test('a failed build shows its output and keeps the last files', async (t) => {
  const { at, write, run, dotnet } = await fixture(t);
  await run();
  write(`services/${NAME}/Program.cs`, 'class\n');
  dotnet.answer = () => 'Program.cs(1,6): error CS1001';
  const failed = await run();
  assert.equal(failed.status, 'failed');
  assert.match(failed.output, /CS1001/);
  assert.equal(fs.readFileSync(at(`project/.paqvilo/build/orders/${NAME}.dll`), 'utf8'), 'one');
  assert.equal((await run({}, { check: true })).status, 'stale');
  await assert.rejects(run({}, { toolchain: null }), /No \.NET SDK 10 or later was found/);
});

test('a project for several frameworks asks for one, and a solution keeps its projects apart', async (t) => {
  const { at, run, status, write, calls } = await fixture(t, {
    [`services/${NAME}/${NAME}.csproj`]:
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFrameworks>net10.0;net11.0</TargetFrameworks></PropertyGroup></Project>',
    'services/Contoso.slnx': `<Solution><Folder Name="/src/"><Project Path="${NAME}/${NAME}.csproj" /></Folder></Solution>`,
    'services/Contoso.sln': `Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Shared", "Shared\\Shared.csproj", "{11111111-1111-4111-8111-111111111111}"\nEndProject\n`,
  });
  assert.match((await run()).output, /targets several frameworks \(net10\.0;net11\.0\)/);
  assert.equal(calls.length, 0);
  assert.equal(await status({ framework: 'net10.0' }), 'built');
  const solution = { project: 'Contoso.slnx' };
  assert.equal(await status(solution), 'built');
  assert.ok(fs.existsSync(at(`project/.paqvilo/build/orders/${NAME}/release/${NAME}.dll`)));
  write(`services/${NAME}/Program.cs`, '// changed\n');
  assert.equal(await status(solution), 'built');
  await status({ project: 'Contoso.sln' });
  assert.equal(await status({ project: 'Contoso.sln' }), 'current');
  write('services/Shared/Rules.cs', '// changed\n');
  assert.equal(await status({ project: 'Contoso.sln' }), 'built');
});

// ---- Roots --------------------------------------------------------------------------------------------------------------

test('a variable names the source folder of each developer, from the environment or .env', async (t) => {
  const { at, write, run, status } = await fixture(t);
  const variable = 'CONTOSO_TEST_SERVICES';
  const missing = await run({ root: { variable } });
  assert.equal(missing.status, 'failed');
  assert.match(missing.output, /CONTOSO_TEST_SERVICES is not set/);
  assert.equal(
    await status({ root: { variable, sourceRoot: '../services' } }),
    'built',
    'the other folder is the default',
  );
  write('project/.env', `${variable}=../services\n`);
  assert.equal(await status({ root: { variable } }), 'current');
  write(`other/${NAME}/${NAME}.csproj`, '<Project Sdk="Microsoft.NET.Sdk" />');
  process.env[variable] = at('other');
  t.after(() => delete process.env[variable]);
  const moved = await run({ root: { variable } });
  assert.equal(moved.status, 'built');
  assert.equal(moved.project, at(`other/${NAME}/${NAME}.csproj`));
  process.env[variable] = at('absent');
  assert.match((await run({ root: { variable } })).output, /absent \(CONTOSO_TEST_SERVICES\) does not exist/);
});

// @test-kind security: nothing outside the declared root is read, and an output folder cannot be redirected
test('a reference, an import, a link or an output that leads outside is refused before a build', async (t) => {
  const { at, write, run, calls } = await fixture(t, {
    'outside/Secret.cs': 'class Secret { }\n',
    'outside/Outside.csproj': '<Project />',
    'outside/Outside.props': '<Project />',
  });
  const file = `services/${NAME}/${NAME}.csproj`;
  const refused = async (expected, settings) => {
    const { status, output } = await run(settings);
    assert.equal(status, 'failed');
    assert.match(output, expected);
  };
  for (const content of [
    '<ItemGroup><ProjectReference Include="../../outside/Outside.csproj" /></ItemGroup>',
    '<Import Project="../../outside/Outside.props" />',
    '<ItemGroup><Compile Include="../../outside/Secret.cs" /></ItemGroup>',
  ]) {
    write(file, `<Project Sdk="Microsoft.NET.Sdk">${content}</Project>`);
    await refused(/is outside the root folder/);
  }
  write(file, '<Project Sdk="Microsoft.NET.Sdk"><Import Project="inner.props" /></Project>');
  write(`services/${NAME}/inner.props`, '<Project><Import Project="../../outside/Outside.props" /></Project>');
  await refused(/Outside\.props is outside the root folder/);
  write(file, FILES[file]);
  fs.rmSync(at(`services/${NAME}/inner.props`));
  if (process.platform !== 'win32') {
    const link = at(`services/${NAME}/linked`);
    for (const target of ['outside', 'outside/Secret.cs']) {
      fs.symlinkSync(at(target), link);
      await refused(/linked is outside the root folder/);
      fs.rmSync(link);
    }
    fs.symlinkSync(at('outside'), at('services/schemas/linked'));
    await refused(/linked is outside the root folder/, { inputs: ['schemas'] });
    fs.symlinkSync(at('outside'), at('project/out'));
    await refused(/out\/orders is a link that leads outside/, { output: 'out/orders' });
  }
  await refused(/holds the project/, {
    root: './',
    output: 'src',
    project: 'src/A.csproj',
    ...(write('project/src/A.csproj', '<Project />') ?? {}),
  });
  assert.equal(calls.length, 0);
});

// ---- Lock ---------------------------------------------------------------------------------------------------------------

test('a build waits for another process and then finds its result', async (t) => {
  const { at, run, calls } = await fixture(t);
  await run();
  const record = at('project/.paqvilo/build/orders/.paqvilo/dotnet-build.json');
  const finished = fs.readFileSync(record);
  fs.rmSync(record);
  const lock = await takeWriterLock(record);
  const events = [];
  let released;
  const second = run(
    {},
    {
      onProgress: (event) => {
        events.push(event.status);
        // The other process finishes now.
        fs.writeFileSync(record, finished);
        released = releaseWriterLock(record, lock);
      },
    },
  );
  assert.equal((await second).status, 'current');
  await released;
  assert.deepEqual(events, ['waiting']);
  assert.equal(calls.length, 1);
});

// ---- Commands -----------------------------------------------------------------------------------------------------------

const projectFile = (settings = '') =>
  `version: 2\nruntime: { kind: dataverse-api }\nwatch: false\ndataverse: { enabled: true, port: 0 }\ndotnetBuilds:\n  orders:\n    project: ${NAME}/${NAME}.csproj\n    root: ../services\n${settings}`;

test('check names what is missing and exits 1, and the script form answers with the same report', async (t) => {
  const { at, definition, report } = await fixture(t, {
    'project/mirage.yml': projectFile(),
    'project/paqvilo.config.yml': `sites:\n  portal:\n    source: ./portal\n    environments: { dev: { url: 'https://contoso.example.invalid' } }\n    mirage:\n      dotnetBuilds:\n        orders: { project: ${NAME}/${NAME}.csproj, root: { sourceRoot: ../services } }\n`,
  });
  const command = async (...args) => {
    const io = { out: '', err: '' };
    const stream = (name) => ({ write: (text) => (io[name] += text) });
    const code = await runDotnetBuildsCommand(args, { stdout: stream('out'), stderr: stream('err') });
    return { code, ...io };
  };
  const project = ['--project', at('project/mirage.yml')];
  const site = ['--config', at('project/paqvilo.config.yml'), '--site', 'portal'];
  for (const source of [project, site]) {
    const missing = await command('check', ...source);
    assert.equal(missing.code, 1);
    assert.equal(missing.out, 'orders: missing or out of date (no finished build is recorded)\n');
  }
  // Built with the SDK that the command finds: without one it compares no version.
  await report({}, { toolchain: { dotnet: 'dotnet', sdkVersion: sdk?.sdkVersion ?? '10.0.100' } });
  for (const source of [project, site]) assert.equal((await command('check', ...source)).code, 0);
  const printed = JSON.parse((await command('check', ...project, '--json')).out);
  assert.deepEqual(printed, {
    schemaVersion: 1,
    ok: true,
    command: 'check',
    builds: [
      {
        name: 'orders',
        project: at(`services/${NAME}/${NAME}.csproj`),
        folder: definition().output,
        status: 'current',
      },
    ],
    diagnostics: [],
  });
  const options = { projectFile: pathToFileURL(at('project/mirage.yml')), check: true };
  assert.deepEqual(await buildDotnetProjects(options), printed);
  await assert.rejects(
    buildDotnetProjects({ ...options, name: 'stock' }),
    /dotnetBuilds has no build stock\. Builds: orders/,
  );
  await assert.rejects(buildDotnetProjects({ ...options, force: true }), /force applies to a build/);
  await assert.rejects(buildDotnetProjects({ ...options, assembly: 'x' }), /assembly/);
  assert.match((await command('check', ...project, '--force')).err, /--force is supported only by/);
  const failure = JSON.parse((await command('check', '--config', at('absent.yml'), '--json')).out);
  assert.equal(failure.ok, false);
});

// ---- Start --------------------------------------------------------------------------------------------------------------

const SERVICE = `companionServices:\n  - name: functions\n    command: [${JSON.stringify(process.execPath)}, -e, "require('fs').writeFileSync('launched', '')"]\n    builds: [orders]\n`;

test('a runtime refuses a service whose build is missing before it launches one', async (t) => {
  const { at } = await fixture(t, { 'project/mirage.yml': projectFile(SERVICE) });
  const options = { projectFile: at('project/mirage.yml'), stateFile: at('project/state.json') };
  const [described] = await loadCompanionServices({ projectFile: options.projectFile });
  assert.deepEqual(described.builds, ['orders']);
  await assert.rejects(createSimulator(options), (error) => {
    assert.equal(error.code, 'COMPANION_BUILD_NOT_CURRENT');
    assert.match(
      error.message,
      /Companion service functions needs the \.NET build orders: it is missing or out of date: no finished build is recorded\. Run paqvilo mirage dotnet-builds build --name orders with the same/,
    );
    return true;
  });
  assert.equal(fs.existsSync(at('project/launched')), false);
  await assert.rejects(
    createSimulator({
      runtime: { kind: 'dataverse-api' },
      companionServices: [{ name: 'a', command: ['node'], builds: ['orders'] }],
    }),
    /builds names the unknown build 'orders'\. dotnetBuilds: none/,
  );
});

test('a start builds what is out of date, skips it afterwards, and a new result needs a new runtime', async (t) => {
  const { at, definition, report, dotnet } = await fixture(t);
  const build = definition();
  const companionServices = [{ name: 'functions', builds: [build] }];
  const [step] = launchChoices({}, { project: { runtime: { kind: 'dataverse-api' }, companionServices } }).preStart;
  assert.deepEqual(step.command, ['paqvilo', 'mirage', 'dotnet-builds', 'build', '--name', 'orders']);
  assert.deepEqual(JSON.parse(step.launch.at(-1)), build);
  assert.deepEqual(await preStartReport([step]), [
    { command: step.command, status: 'needed', reason: 'no finished build is recorded' },
  ]);
  // A stand-in for the process that builds.
  const script =
    "require('fs').appendFileSync('ran', 'x'); if (process.argv[1]) { console.log('CS1001'); process.exitCode = 1 }";
  const steps = [];
  const runner = () => preStartRunner({ openLog: async () => at('start.log'), onStep: (item) => steps.push(item) });
  await runner()([{ ...step, launch: [process.execPath, '-e', script] }]);
  await assert.rejects(runner()([{ ...step, launch: [process.execPath, '-e', script, 'fail'] }]), (error) => {
    assert.notEqual(error.code, PRE_START_INTERRUPTED);
    assert.match(
      error.message,
      /^The build for the companion services failed \(exit code 1\): paqvilo mirage dotnet-builds build --name orders\./,
    );
    assert.match(error.message, /CS1001$/);
    return true;
  });
  assert.equal(fs.readFileSync(at('project/ran'), 'utf8'), 'xx');

  const identity = () => runtimeIdentity({ companionServices }).companionBuilds;
  const own = { toolchain: { dotnet: 'dotnet', sdkVersion: sdk?.sdkVersion ?? '10.0.100' } };
  assert.deepEqual(identity(), { [build.output]: null });
  await report({}, own);
  const first = identity();
  assert.match(first[build.output], /^[0-9a-f]{64}$/);
  await runner()([{ ...step, launch: [process.execPath, '-e', script] }]);
  assert.equal(fs.readFileSync(at('project/ran'), 'utf8'), 'xx', 'a current build starts no process');
  assert.deepEqual(
    steps.map(({ status }) => status),
    ['ran', 'current'],
  );
  await report({}, { ...own, force: true });
  assert.deepEqual(identity(), first, 'the same files need no new runtime');
  dotnet.files[`${NAME}.dll`] = 'two';
  await report({}, { ...own, force: true });
  assert.notDeepEqual(identity(), first);
  assert.equal(runtimeIdentity({ companionServices: [] }).companionBuilds, undefined);
});

// ---- A real build -------------------------------------------------------------------------------------------------------

test(
  'an installed SDK builds a program that a companion can run, in the process of a start',
  { skip: !sdk && 'no .NET SDK' },
  async (t) => {
    const framework = `net${sdk?.sdkVersion.split('.')[0]}.0`;
    // The SDK contains the reference assemblies of its own version, so this build needs no download.
    const properties = `<PropertyGroup><TargetFramework>${framework}</TargetFramework><UseAppHost>false</UseAppHost>`;
    const { at, definition } = await fixture(t, {
      'services/nuget.config': '<configuration><packageSources><clear /></packageSources></configuration>',
      [`services/${NAME}/${NAME}.csproj`]: `<Project Sdk="Microsoft.NET.Sdk">${properties}<OutputType>Exe</OutputType></PropertyGroup><ItemGroup><ProjectReference Include="../Shared/Shared.csproj" /><None Update="host.json" CopyToOutputDirectory="PreserveNewest" /></ItemGroup></Project>`,
      'services/Shared/Shared.csproj': `<Project Sdk="Microsoft.NET.Sdk">${properties}</PropertyGroup></Project>`,
    });
    const before = fs.readdirSync(at('services'), { recursive: true }).sort();
    const build = definition();
    const { preStart } = launchChoices(
      {},
      { project: { runtime: { kind: 'dataverse-api' }, companionServices: [{ builds: [build] }] } },
    );
    await preStartRunner({ openLog: async () => at('start.log') })(preStart);
    assert.equal(buildState(build).status, 'current', fs.readFileSync(at('start.log'), 'utf8'));
    for (const name of [`${NAME}.dll`, `${NAME}.runtimeconfig.json`, 'Shared.dll', 'host.json'])
      assert.ok(fs.existsSync(path.join(build.output, name)), name);
    assert.deepEqual(fs.readdirSync(at('services'), { recursive: true }).sort(), before, 'the checkout is not written');
    fs.writeFileSync(at(`services/${NAME}/Program.cs`), 'class Program {\n');
    const { builds } = await buildDotnetDefinitions([build]);
    assert.equal(builds[0].status, 'failed');
    assert.match(builds[0].output, /Program\.cs\(\d+,\d+\): error CS1513/);
  },
);
