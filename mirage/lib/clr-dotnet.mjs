// Building the plug-in host (and C# test fixtures) with a modern .NET SDK on macOS and Linux. A probe project, built once
// per SDK and cached, lets NuGet and MSBuild resolve the .NET reference assemblies, the WCF client that
// Microsoft.Xrm.Sdk's fault types bind to, the packaged .NET Framework assemblies plug-ins use, and the SDK's own C#
// compiler. Every later compilation calls that compiler
// directly with the resolved lists, so it needs no network and no project file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { programError } from './clr-toolchain.mjs';
import { compileCached, compileCacheKey } from './compile-cache.mjs';

/** The framework the host and fixtures target: .NET 10, the current long-term support release. */
const DOTNET_TARGET = 'net10.0';
// The WCF client: System.ServiceModel.Primitives with its System.ServiceModel facade, which the .NET Framework
// Microsoft.Xrm.Sdk (FaultException<OrganizationServiceFault>) and plug-ins that catch its faults bind to, and
// System.ServiceModel.Http, the HTTP bindings (BasicHttpBinding, WSHttpBinding) a plug-in's generated service client
// uses. Exact versions, so a build never floats to a newer package.
const WCF_VERSION = '10.1.0';
// .NET Framework assemblies that modern .NET ships as packages: System.Configuration (ConfigurationManager, which the
// framework's System.Configuration facade forwards to), System.Runtime.Caching (MemoryCache) and
// System.Runtime.Serialization.Formatters (BinaryFormatter, whose shared framework copy only throws; the package's higher
// version wins through the host's dependency manifest). The .NET 10 servicing release, matched to the runtime the host
// targets. System.CodeDom (CodeDomProvider, which the framework's System facade forwards to; compiling is not supported on
// modern .NET) and System.Security.Permissions (the code access security types, such as ReflectionPermission, that
// mscorlib defines on the .NET Framework and its facade forwards to; .NET Framework libraries demand them) are released
// with them.
const FRAMEWORK_PACKAGES_VERSION = '10.0.16';
// System.Data.SqlClient (SqlConnection, SqlConnectionStringBuilder, SqlException, which the framework's System.Data facade
// forwards to): the last release of the package, which Microsoft.Data.SqlClient succeeds.
const SQLCLIENT_VERSION = '4.9.1';
const PACKAGES = [
  ['System.ServiceModel.Http', WCF_VERSION],
  ['System.Configuration.ConfigurationManager', FRAMEWORK_PACKAGES_VERSION],
  ['System.Runtime.Caching', FRAMEWORK_PACKAGES_VERSION],
  ['System.Runtime.Serialization.Formatters', FRAMEWORK_PACKAGES_VERSION],
  ['System.CodeDom', FRAMEWORK_PACKAGES_VERSION],
  ['System.Security.Permissions', FRAMEWORK_PACKAGES_VERSION],
  ['System.Data.SqlClient', SQLCLIENT_VERSION],
  ['System.ServiceModel.Primitives', WCF_VERSION],
];
// hang guard only: a first restore downloads the packages
const RESTORE_GUARD_MS = 600_000;

const PROBE = `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>${DOTNET_TARGET}</TargetFramework>
    <OutputType>Library</OutputType>
    <EnableDefaultCompileItems>false</EnableDefaultCompileItems>
    <ImplicitUsings>disable</ImplicitUsings>
    <GenerateDependencyFile>false</GenerateDependencyFile>
    <CopyLocalLockFileAssemblies>true</CopyLocalLockFileAssemblies>
    <SatelliteResourceLanguages>en</SatelliteResourceLanguages>
  </PropertyGroup>
  <ItemGroup>
${PACKAGES.map(([name, version]) => `    <PackageReference Include="${name}" Version="[${version}]" />`).join('\n')}
  </ItemGroup>
  <!-- NuGet lists its folder as a source root, split at a semicolon, and the build refuses the parts. -->
  <Target Name="PaqviloNoSourceRoots" BeforeTargets="InitializeSourceRootMappedPaths">
    <ItemGroup>
      <SourceRoot Remove="@(SourceRoot)" />
    </ItemGroup>
  </Target>
  <Target Name="PaqviloBuildInputs" AfterTargets="ResolveAssemblyReferences">
    <WriteLinesToFile File="$(PaqviloOut)/compile.txt" Lines="@(ReferencePath)" Overwrite="true" />
    <WriteLinesToFile File="$(PaqviloOut)/runtime.txt" Lines="@(ReferenceCopyLocalPaths->WithMetadataValue('Extension','.dll'))" Overwrite="true" />
    <WriteLinesToFile File="$(PaqviloOut)/roslyn.txt" Lines="$(RoslynTargetsPath)" Overwrite="true" />
  </Target>
</Project>
`;

/** Keep plug-in startup hooks and HTTP interception out of the SDK, NuGet and compiler processes. */
export const buildEnvironment = (env = process.env) => ({
  ...Object.fromEntries(
    Object.entries(env).filter(([key]) => !/^(?:DOTNET_STARTUP_HOOKS|(?:HTTP|HTTPS|ALL)_PROXY)$/i.test(key)),
  ),
  DOTNET_CLI_TELEMETRY_OPTOUT: '1',
  DOTNET_NOLOGO: '1',
  DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1',
});

const lines = (file) =>
  fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

/**
 * One assembly of each name sits beside the host: a package's variant for this platform family (runtimes/unix/ on macOS
 * and Linux, runtimes/win/ on Windows) in place of its portable assembly, which for System.Data.SqlClient only throws.
 * Variants for other platforms (System.Security.Cryptography.Pkcs for Windows, on macOS and Linux) are left out.
 */
function platformRuntimeAssets(files, platform = process.platform) {
  const family = platform === 'win32' ? 'win' : 'unix';
  const byName = new Map();
  for (const file of files) {
    const parts = file.split(/[\\/]/),
      at = parts.lastIndexOf('runtimes');
    const variant = at < 0 ? null : parts[at + 1];
    if (variant !== null && variant !== family) continue;
    const name = parts.at(-1).toLowerCase();
    if (variant !== null || !byName.has(name)) byName.set(name, file);
  }
  return [...byName.values()];
}

function probe(toolchain, run, timeout, platform) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-dotnet-'));
  try {
    const project = path.join(work, 'paqvilo-build-inputs.csproj');
    fs.writeFileSync(project, PROBE);
    // dotnet picks its SDK from the nearest global.json above the working folder: a project's own global.json (pinning
    // another SDK) must not apply, so the probe runs in its private folder pinned to the SDK the toolchain chose.
    fs.writeFileSync(
      path.join(work, 'global.json'),
      JSON.stringify({ sdk: { version: toolchain.sdkVersion, rollForward: 'disable' } }) + '\n',
    );
    // `dotnet build` leaves an MSBuild node and the compiler server running for minutes after it returns, with their
    // pipes and folders in the temporary folder, and a folder of its own there. MSBuild itself, with node reuse and the
    // shared compiler off, restores and builds the same and leaves no process.
    const build = run(
      toolchain.dotnet,
      [
        'msbuild',
        project,
        '-restore',
        '-nologo',
        '-v:q',
        '-nodeReuse:false',
        '-p:UseSharedCompilation=false',
        '-p:Configuration=Release',
        '-p:PaqviloOut=' + work,
        '-p:OutputPath=' + path.join(work, 'out') + path.sep,
      ],
      { shell: false, cwd: work, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout, env: buildEnvironment() },
    );
    if (build.error || build.status !== 0) {
      const detail = String(build.error ? programError(build.error) : build.stdout + build.stderr)
        .trim()
        .split(/\r?\n/)
        .slice(-12)
        .join('\n');
      throw new Error(
        `The .NET plug-in host needs the ${DOTNET_TARGET} reference pack and ` +
          PACKAGES.slice(0, -1)
            .map(([name, version]) => `${name} ${version}, `)
            .join('') +
          `and ${PACKAGES.at(-1).join(' ')} from NuGet (restored once, then used offline); dotnet build failed:\n${detail}`,
        { cause: build.error },
      );
    }
    const roslyn = lines(path.join(work, 'roslyn.txt'))[0];
    return {
      csc: path.join(roslyn, 'bincore', 'csc.dll'),
      compile: lines(path.join(work, 'compile.txt')),
      runtime: platformRuntimeAssets(lines(path.join(work, 'runtime.txt')), platform),
    };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// What this process resolved with each `run`, per key.
const resolvedInputs = new WeakMap();

/**
 * `{ csc, compile, runtime }` for `toolchain` (a dotnet clrToolchain): the SDK's C# compiler (csc.dll), the reference
 * assemblies to compile against and the package assemblies a host or fixture needs beside it at run time. Cached per SDK
 * and package set; a cached list whose files were since removed (a cleared NuGet cache) is resolved again. A process
 * resolves them once even without a cache folder (a toolkit installed read-only), since each resolution runs MSBuild.
 */
export function dotnetBuildInputs(
  toolchain,
  { run = spawnSync, cacheRoot, timeout = RESTORE_GUARD_MS, platform = process.platform } = {},
) {
  const usable = (inputs) =>
    inputs && [inputs.csc, ...inputs.compile, ...inputs.runtime].every((file) => fs.existsSync(file));
  const key = compileCacheKey([
    'clr-dotnet-inputs/4',
    toolchain.dotnet,
    toolchain.sdkVersion,
    DOTNET_TARGET,
    platform === 'win32' ? 'win' : 'unix',
    ...PACKAGES.flat(),
  ]);
  const resolved = resolvedInputs.get(run) ?? new Map();
  resolvedInputs.set(run, resolved);
  if (usable(resolved.get(key))) return resolved.get(key);
  const cached = compileCached({
    ...(cacheRoot === undefined ? {} : { root: cacheRoot }),
    key,
    files: [],
    into: os.tmpdir(),
    build: () => probe(toolchain, run, timeout, platform),
  }).meta;
  const inputs = usable(cached) ? cached : probe(toolchain, run, timeout, platform);
  resolved.set(key, inputs);
  return inputs;
}

// The compiler splits an unquoted value at a comma or a semicolon and reads `name=` as an alias. The SDK reference lies
// below the project folder and the packages below the NuGet folder: both can have them in a name. An alias of its own
// (`{ alias, path }`) stays outside the quotes.
function referenceArgument(reference) {
  const { alias, path: file } = typeof reference === 'string' ? { path: reference } : reference;
  return `/reference:${alias ? alias + '=' : ''}${/[,;=]/.test(file) ? `"${file}"` : file}`;
}

/** The dotnet arguments that start the SDK's C# compiler against the .NET reference assemblies (csc options follow). */
const dotnetCompilerArguments = (inputs) => [
  'exec',
  inputs.csc,
  '/noconfig',
  '/nostdlib+',
  '/nologo',
  '/deterministic+',
  ...inputs.compile.map(referenceArgument),
];

/**
 * Runs the SDK's C# compiler: `target` (exe or library) into `out` from `sources`, against the .NET reference assemblies
 * (`inputs.compile`) and `references`, with `defines`. A reference is a path, or `{ alias, path }`.
 */
export function dotnetCompile(
  toolchain,
  inputs,
  { out, target, sources, references = [], defines = [], run, timeout },
) {
  return run(
    toolchain.dotnet,
    [
      ...dotnetCompilerArguments(inputs),
      '/target:' + target,
      ...defines.map((name) => '/define:' + name),
      '/out:' + out,
      ...references.map(referenceArgument),
      ...sources,
    ],
    {
      shell: false,
      encoding: 'utf8',
      maxBuffer: 256 * 1024,
      timeout,
      env: buildEnvironment(),
    },
  );
}

// What the .NET Framework of the Dataverse sandbox allows and modern .NET switches off: BinaryFormatter (with the
// Formatters package above) and Encoding.GetEncoding("utf-7"), both recorded working by a sandbox probe.
const SANDBOX_RUNTIME_SWITCHES = Object.freeze({
  'System.Runtime.Serialization.EnableUnsafeBinaryFormatterSerialization': true,
  'System.Text.Encoding.EnableUnsafeUTF7Encoding': true,
});

/**
 * Writes the runtime configuration beside `executable` (name.runtimeconfig.json): .NET 10 or any later runtime, with the
 * sandbox's switches.
 */
export function writeDotnetRuntimeConfig(executable) {
  const file = path.join(
    path.dirname(executable),
    path.basename(executable, path.extname(executable)) + '.runtimeconfig.json',
  );
  const config = {
    runtimeOptions: {
      tfm: DOTNET_TARGET,
      rollForward: 'Major',
      framework: { name: 'Microsoft.NETCore.App', version: DOTNET_TARGET.slice(3) + '.0' },
      configProperties: SANDBOX_RUNTIME_SWITCHES,
    },
  };
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
  return file;
}

/**
 * Writes the dependency manifest beside `executable` (name.deps.json): every assembly of its folder (`assemblies`,
 * `[{ file, version }]`, the version null when unknown) as the application's runtime assets. With a manifest the runtime
 * loads exactly these from the folder, as it loaded every assembly there without one, and resolves an assembly that the
 * shared framework also ships by version: a newer package or compatible assembly (Formatters, System.Web) is chosen over
 * the framework's stub or facade.
 */
export function writeDotnetDependencyManifest(executable, assemblies) {
  const name = path.basename(executable, path.extname(executable));
  const file = path.join(path.dirname(executable), name + '.deps.json');
  const target = `.NETCoreApp,Version=v${DOTNET_TARGET.slice(3)}`;
  const runtime = Object.fromEntries(
    assemblies.map(({ file: assembly, version }) => [assembly, version ? { assemblyVersion: version } : {}]),
  );
  const manifest = {
    runtimeTarget: { name: target, signature: '' },
    compilationOptions: {},
    targets: { [target]: { [`${name}/1.0.0`]: { runtime } } },
    libraries: { [`${name}/1.0.0`]: { type: 'project', serviceable: false, sha512: '' } },
  };
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  return file;
}
