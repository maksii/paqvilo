// @test-kind contract: the .NET build inputs come from the SDK the toolchain chose, never a project's global.json pin
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { inspectAssembly } from '../lib/clr-assembly-reader.mjs';
import { buildClrCompatAssemblies, CLR_COMPAT_ASSEMBLIES } from '../lib/clr-compat.mjs';
import {
  dotnetBuildInputs,
  dotnetCompile,
  writeDotnetDependencyManifest,
  writeDotnetRuntimeConfig,
} from '../lib/clr-dotnet.mjs';
import { buildFailureNote, clrToolchain, dotnetToolchain } from '../lib/clr-toolchain.mjs';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';

function folder(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paq-clr-dotnet-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('the probe builds in its private folder pinned to the chosen SDK and keeps the package assemblies of this platform', (t) => {
  const root = folder(t);
  const file = (name) => {
    const full = path.join(root, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, '');
    return full;
  };
  const roslyn = path.join(root, 'sdk/10.0.404/Roslyn');
  file('sdk/10.0.404/Roslyn/bincore/csc.dll');
  const reference = file('packs/ref/net10.0/System.Runtime.dll');
  const portable = file('nuget/system.security.cryptography.pkcs/lib/net10.0/System.Security.Cryptography.Pkcs.dll');
  const windowsOnly = file(
    'nuget/system.security.cryptography.pkcs/runtimes/win/lib/net10.0/System.Security.Cryptography.Pkcs.dll',
  );
  const sqlPortable = file('nuget/system.data.sqlclient/lib/net8.0/System.Data.SqlClient.dll');
  const sqlUnix = file('nuget/system.data.sqlclient/runtimes/unix/lib/net8.0/System.Data.SqlClient.dll');
  const sqlWindows = file('nuget/system.data.sqlclient/runtimes/win/lib/net8.0/System.Data.SqlClient.dll');
  const calls = [];
  // The caller's folder may hold a global.json pinning another SDK: the probe runs in its own folder, pinned.
  const run = (command, args, options) => {
    const out = args.find((argument) => argument.startsWith('-p:PaqviloOut=')).slice('-p:PaqviloOut='.length);
    calls.push({
      command,
      args,
      cwd: options.cwd,
      globalJson: JSON.parse(fs.readFileSync(path.join(options.cwd, 'global.json'), 'utf8')),
      project: fs.readFileSync(args[1], 'utf8'),
    });
    fs.writeFileSync(path.join(out, 'roslyn.txt'), roslyn + '\n');
    fs.writeFileSync(path.join(out, 'compile.txt'), reference + '\n');
    fs.writeFileSync(
      path.join(out, 'runtime.txt'),
      [portable, windowsOnly, sqlPortable, sqlUnix, sqlWindows].join('\n') + '\n',
    );
    return { status: 0, stdout: '', stderr: '' };
  };
  const toolchain = { dotnet: '/usr/share/dotnet/dotnet', sdkVersion: '10.0.404' };
  const inputs = dotnetBuildInputs(toolchain, { run, cacheRoot: false, platform: 'linux' });
  assert.equal(calls.length, 1);
  assert.notEqual(calls[0].cwd, process.cwd(), 'not the caller folder');
  assert.ok(calls[0].cwd.startsWith(os.tmpdir()), 'a private folder');
  assert.deepEqual(calls[0].globalJson, { sdk: { version: '10.0.404', rollForward: 'disable' } });
  assert.deepEqual(calls[0].args.slice(0, 3), ['msbuild', calls[0].args[1], '-restore']);
  // The WCF client and HTTP bindings, and the packaged .NET Framework assemblies plug-ins use, at exact versions.
  assert.deepEqual(
    [...calls[0].project.matchAll(/<PackageReference Include="([^"]+)" Version="([^"]+)" \/>/g)].map((m) => [
      m[1],
      m[2],
    ]),
    [
      ['System.ServiceModel.Http', '[10.1.0]'],
      ['System.Configuration.ConfigurationManager', '[10.0.16]'],
      ['System.Runtime.Caching', '[10.0.16]'],
      ['System.Runtime.Serialization.Formatters', '[10.0.16]'],
      ['System.CodeDom', '[10.0.16]'],
      ['System.Security.Permissions', '[10.0.16]'],
      ['System.Data.SqlClient', '[4.9.1]'],
      ['System.ServiceModel.Primitives', '[10.1.0]'],
    ],
  );
  for (const argument of ['-nodeReuse:false', '-p:UseSharedCompilation=false'])
    assert.ok(calls[0].args.includes(argument), argument + ': no build process outlives the probe');
  assert.equal(inputs.csc, path.join(roslyn, 'bincore', 'csc.dll'));
  assert.deepEqual(inputs.compile, [reference]);
  // A runtimes/win/ variant is for another platform; SqlClient's portable assembly only throws, its Unix variant runs.
  assert.deepEqual(inputs.runtime, [portable, sqlUnix]);
  assert.deepEqual(dotnetBuildInputs(toolchain, { run, cacheRoot: false, platform: 'win32' }).runtime, [
    windowsOnly,
    sqlWindows,
  ]);
  // Every plug-in host build asks again; without a cache folder (cacheRoot false) the answer is still resolved once.
  assert.deepEqual(dotnetBuildInputs(toolchain, { run, cacheRoot: false, platform: 'linux' }), inputs);
  assert.equal(calls.length, 2, 'one probe for each platform');
  assert.equal(fs.existsSync(calls[0].cwd), false, 'the probe folder is removed');
  const [command, compile] = dotnetCompile(toolchain, inputs, {
    out: 'Host.exe',
    target: 'exe',
    sources: ['Host.cs'],
    references: ['Sdk.dll'],
    defines: ['PAQVILO_CORECLR'],
    run: (file, args) => [file, args],
  });
  assert.equal(command, toolchain.dotnet);
  assert.deepEqual(
    compile.slice(0, 4),
    ['exec', inputs.csc, '/noconfig', '/nostdlib+'],
    'the SDK compiler, no csc.rsp',
  );
  for (const argument of [
    '/target:exe',
    '/define:PAQVILO_CORECLR',
    '/out:Host.exe',
    '/reference:' + reference,
    '/reference:Sdk.dll',
  ])
    assert.ok(compile.includes(argument), argument);
  assert.equal(compile.at(-1), 'Host.cs');
});

test('every reference below a folder whose name has a comma, a semicolon or an equals sign is quoted', () => {
  const [plain, packaged, sdk] = [
    '/packs/System.Runtime.dll',
    '/home/Contoso, Ltd/nuget/System.ServiceModel.Primitives.dll',
    '/projects/a=b; c/Microsoft.Xrm.Sdk.dll',
  ];
  const compile = dotnetCompile(
    { dotnet: 'dotnet' },
    { csc: 'csc.dll', compile: [plain, packaged, { alias: 'Modern', path: plain }] },
    { out: 'Host.exe', target: 'exe', sources: ['Host.cs'], references: [sdk], run: (file, args) => args },
  );
  assert.deepEqual(
    compile.filter((argument) => argument.startsWith('/reference:')),
    [`/reference:${plain}`, `/reference:"${packaged}"`, `/reference:Modern=${plain}`, `/reference:"${sdk}"`],
  );
});

test(
  'the .NET SDK builds the compatibility assemblies, also with the packages and the aliased reference below such a folder',
  { skip: !dotnetToolchain() && 'needs a .NET SDK 10 or later' },
  (t) => {
    // .NET answers with long names, also when the temporary folder is given by its short Windows name.
    const into = fs.realpathSync.native(folder(t)),
      toolchain = dotnetToolchain(),
      odd = path.join(into, 'a=b, c; d');
    // The shared NuGet folder has the packages after this call: a link to it needs no second download.
    const { runtime } = dotnetBuildInputs(toolchain);
    const shared = path.resolve(process.env.NUGET_PACKAGES || path.join(os.homedir(), '.nuget', 'packages'));
    fs.symlinkSync(shared, odd, process.platform === 'win32' ? 'junction' : 'dir');
    const run = (command, args, options) =>
      spawnSync(command, args, { ...options, env: { ...options.env, NUGET_PACKAGES: odd } });
    const inputs = dotnetBuildInputs(toolchain, { run, cacheRoot: false });
    assert.deepEqual(
      inputs.runtime,
      runtime.map((file) => file.replace(shared, odd)),
    );
    // This reference can be in the folder of the SDK, not in the NuGet folder.
    const utility = inputs.compile.find((file) => path.basename(file) === 'System.Web.HttpUtility.dll'),
      moved = path.join(into, 'e=f, g; h', path.basename(utility));
    fs.mkdirSync(path.dirname(moved));
    fs.copyFileSync(utility, moved);
    const built = buildClrCompatAssemblies(
      toolchain,
      { ...inputs, compile: inputs.compile.map((file) => (file === utility ? moved : file)) },
      { into, cacheRoot: false },
    );
    const assemblies = built.map((file) => inspectAssembly(fs.readFileSync(file.path), { references: true }));
    assert.deepEqual(
      assemblies.map((assembly) => assembly.name),
      CLR_COMPAT_ASSEMBLIES,
    );
    assert.ok(assemblies[1].references.includes('System.Web.HttpUtility'), 'System.Web calls it by the alias');
  },
);

// @test-kind security: the failure of a build reaches API callers, so its message has no folder of this computer; the diagnostic has the path
test('a dotnet that does not start is named without its path, which the diagnostic has', (t) => {
  const root = folder(t),
    toolchain = { dotnet: path.join(root, 'Contoso', 'dotnet'), sdkVersion: '10.0.100' };
  for (const [build, message] of [
    [() => dotnetBuildInputs(toolchain, { cacheRoot: false }), /dotnet build failed:\nspawnSync dotnet ENOENT$/],
    [
      () => buildClrCompatAssemblies(toolchain, { csc: 'csc.dll', compile: [] }, { into: root, cacheRoot: false }),
      /^The System\.Web\.Extensions compatibility assembly failed to compile: spawnSync dotnet ENOENT$/,
    ],
  ])
    assert.throws(build, (error) => {
      assert.match(error.message, message);
      assert.ok(!error.message.includes(root));
      assert.equal(buildFailureNote(error), `${error.message} (${toolchain.dotnet})`);
      return true;
    });
});

// @test-kind contract: the loader and the shell of Linux name a program that they cannot start with its whole path
test('a dotnet that the system loader or the shell refuses is named without its path, which the diagnostic has', () => {
  const toolchain = { dotnet: '/home/contoso/.dotnet/dotnet', sdkVersion: '10.0.100' };
  const reason = 'error while loading shared libraries: libcontoso.so.1: cannot open shared object file';
  const options = {
    cacheRoot: false,
    run: () => ({ status: 127, stdout: '', stderr: `${toolchain.dotnet}: ${reason}\n` }),
  };
  for (const build of [
    () => dotnetBuildInputs(toolchain, options),
    () => buildClrCompatAssemblies(toolchain, { csc: 'csc.dll', compile: [] }, { into: '.', ...options }),
  ])
    assert.throws(build, (error) => {
      assert.ok(error.message.trimEnd().endsWith(`dotnet: ${reason}`), error.message);
      assert.ok(!error.message.includes('contoso/.dotnet'));
      assert.equal(buildFailureNote(error), `${error.message} (${toolchain.dotnet})`);
      return true;
    });
});

test('a failed restore names the packages it needs and the last lines of the build output', (t) => {
  const run = () => ({
    status: 1,
    stdout: 'error NU1101: Unable to find package System.ServiceModel.Primitives',
    stderr: '',
  });
  assert.throws(
    () => dotnetBuildInputs({ dotnet: 'dotnet', sdkVersion: '10.0.100' }, { run, cacheRoot: false }),
    /System\.ServiceModel\.Primitives 10\.1\.0 from NuGet[\s\S]*NU1101/,
  );
  const host = path.join(folder(t), 'paqvilo-plugin-host.exe');
  const config = JSON.parse(fs.readFileSync(writeDotnetRuntimeConfig(host), 'utf8'));
  assert.deepEqual(config.runtimeOptions.framework, { name: 'Microsoft.NETCore.App', version: '10.0.0' });
  assert.equal(config.runtimeOptions.rollForward, 'Major', 'any later .NET runs the host');
  assert.deepEqual(
    config.runtimeOptions.configProperties,
    {
      'System.Runtime.Serialization.EnableUnsafeBinaryFormatterSerialization': true,
      'System.Text.Encoding.EnableUnsafeUTF7Encoding': true,
    },
    'BinaryFormatter and UTF-7 are available, as in the sandbox',
  );
  const manifest = JSON.parse(
    fs.readFileSync(
      writeDotnetDependencyManifest(host, [
        { file: 'paqvilo-plugin-host.exe', version: null },
        { file: 'System.Web.dll', version: '4.0.0.1' },
      ]),
      'utf8',
    ),
  );
  assert.deepEqual(manifest.runtimeTarget, { name: '.NETCoreApp,Version=v10.0', signature: '' });
  assert.deepEqual(manifest.targets['.NETCoreApp,Version=v10.0']['paqvilo-plugin-host/1.0.0'].runtime, {
    'paqvilo-plugin-host.exe': {},
    'System.Web.dll': { assemblyVersion: '4.0.0.1' },
  });
  assert.deepEqual(manifest.libraries['paqvilo-plugin-host/1.0.0'], {
    type: 'project',
    serviceable: false,
    sha512: '',
  });
  assert.throws(
    () => writeDotnetRuntimeConfig(host),
    { code: 'EEXIST' },
    'an existing configuration is never replaced',
  );
});

test(
  'the probe build leaves no process running',
  {
    skip:
      CLR_SKIP ||
      (clrToolchain()?.kind !== 'dotnet' && 'the .NET Framework compiler on Windows starts no build server') ||
      (process.platform !== 'linux' && 'the processes a build left are found through /proc'),
  },
  () => {
    // Every process the build starts inherits its environment, a build server that outlives it included: the build
    // runs with a variable of its own, and afterwards no process may carry it. The temporary folder and the NuGet
    // folders stay the shared ones (NuGet keeps its locks between processes in the temporary folder).
    const mark = 'PAQVILO_PROBE_TEST_' + randomUUID().replaceAll('-', '');
    const run = (command, args, options) =>
      spawnSync(command, args, { ...options, env: { ...options.env, [mark]: '1' } });
    const inputs = dotnetBuildInputs(clrToolchain(), { run, cacheRoot: false });
    assert.ok(inputs.compile.length > 0 && inputs.runtime.length > 0, 'the probe resolved the assemblies');
    const left = fs
      .readdirSync('/proc')
      .filter((name) => /^\d+$/.test(name))
      .flatMap((pid) => {
        try {
          const marked = fs
            .readFileSync(`/proc/${pid}/environ`, 'utf8')
            .split('\0')
            .includes(mark + '=1');
          return marked ? [fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').slice(0, 3).join(' ')] : [];
        } catch {
          // Gone meanwhile, or another account's process.
          return [];
        }
      });
    assert.deepEqual(left, [], 'no process of the build is still running');
  },
);

test('SDK restore and compilation ignore plug-in startup hooks and proxy overrides', (t) => {
  const root = folder(t);
  const names = ['DOTNET_STARTUP_HOOKS', 'HTTP_PROXY', 'https_proxy', 'ALL_PROXY'];
  for (const name of names) {
    const old = process.env[name];
    t.after(() => {
      if (old === undefined) delete process.env[name];
      else process.env[name] = old;
    });
    process.env[name] = name === 'DOTNET_STARTUP_HOOKS' ? path.join(root, 'missing.dll') : 'http://127.0.0.1:1/';
  }
  const run = (command, args, { env }) => {
    for (const name of names) assert.equal(env[name], undefined, name);
    if (args[0] === 'msbuild') {
      for (const file of ['compile', 'runtime', 'roslyn'])
        fs.writeFileSync(path.join(args[1], '..', file + '.txt'), root);
    }
    return { status: 0 };
  };
  const tc = { dotnet: 'dotnet', sdkVersion: '10.0.100' };
  const inputs = dotnetBuildInputs(tc, { run, cacheRoot: false });
  dotnetCompile(tc, inputs, { out: 'Host.exe', target: 'exe', sources: ['Host.cs'], run });
  assert.equal(process.env.DOTNET_STARTUP_HOOKS, path.join(root, 'missing.dll'));
});
