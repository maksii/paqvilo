import { isEntryPoint } from '../lense/entry-point.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { availableParallelism, freemem, tmpdir, totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { parseOptions } from '../lense/cli-options.mjs';
import {
  classificationBase,
  classifyChanges,
  suitesForScope,
  validationPolicyTests,
} from '../.github/scripts/change-scope.mjs';
import { dependencyReadiness, browserExecutable } from './ensure-dependencies.mjs';
import { ensureVerifiedArchive, extractZipOnWindows } from './verified-download.mjs';
import { acquireCiWorkspaceLease, assertOwnedCiState, leaseAcquiredHere } from './ci-workspace-lease.mjs';
import { npmCliPath } from './npm-cli.mjs';
import {
  endRecordedWindowsProcess,
  isAlive,
  processIdentity,
  processIdentityAsync,
} from '../lense/process-identity.mjs';
import { stopCodeAppDevServer } from '../lense/code-app-dev-stop.mjs';
import { guardShutdownSignals } from '../lense/signal-forwarding.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Tests of the Lense suite that read every guide. They list the folders themselves, so no suite is selected for a guide
// that only they read: ci.yml and the scoped local run start them without the suite.
export const GUIDE_TESTS = [
  'test/cli-docs.test.mjs',
  'test/config-schemas.test.mjs',
  'test/settings-contracts.test.mjs',
];
const SDK_VERSION = '9.0.2.60'; // NOSONAR: version string or loopback address, not a network target
const SDK_SHA256 = '59650574cdc89c1f506fabd7275fe6325a59a8bae9fa9f92c5b5c2cbe31d5e1f';
// SHA-256 of lib/net462/Microsoft.Xrm.Sdk.dll inside that verified public archive.
const SDK_DLL_SHA256 = 'f696eaeb1145bce9f517d0b8fa5e925d0216176919af8d417dcd439acb1797f9';
const SDK_URL = `https://api.nuget.org/v3-flatcontainer/microsoft.crmsdk.coreassemblies/${SDK_VERSION}/microsoft.crmsdk.coreassemblies.${SDK_VERSION}.nupkg`;
const defaults = { cwd: root, stdio: 'inherit', windowsHide: true };
const seconds = (start) => `${((performance.now() - start) / 1000).toFixed(1)} s`;
function execute(command, args, options = {}) {
  const start = performance.now();
  const result = spawnSync(command, args, { ...defaults, ...options });
  if (result.status !== 0)
    throw new Error(`${command} ${args.join(' ')} failed (${result.status ?? result.error?.message}).`, {
      cause: result.error,
    });
  console.log(`[ci] ${path.basename(command)} ${args.join(' ')} (${seconds(start)})`);
  return result;
}
export { npmCliPath };
function npm(args) {
  const cli = npmCliPath();
  if (!fs.existsSync(cli))
    throw new Error(
      'Run CI commands through npm run ci:prepare, npm run ci:verify, npm run ci:sdk:prepare or npm run ci:sdk.',
    );
  execute(process.execPath, [cli, ...args]);
}
function npmScript(script) {
  npm(['run', script]);
}
/** A restore or build without the shared build servers, which outlive the step and answer later builds with its environment. */
function dotnet(...args) {
  execute('dotnet', [...args, '--disable-build-servers']);
}
function environment(name, value) {
  process.env[name] = value;
  if (process.env.GITHUB_ENV) fs.appendFileSync(process.env.GITHUB_ENV, `${name}=${value}\n`);
}
export function verifyClrSdk(sdk) {
  if (createHash('sha256').update(fs.readFileSync(sdk)).digest('hex') !== SDK_DLL_SHA256)
    throw new Error(
      'CLR SDK fixture DLL digest mismatch; use npm run ci:prepare to restore the verified public fixture.',
    );
}

/**
 * True when `actual` is the pinned SDK or a later patch of its feature band (11.0.1xx), the servicing updates
 * global.json's latestPatch roll-forward accepts. A different band, major or minor is a different compiler.
 */
export function dotnetSatisfies(expected, actual) {
  const parse = (version) => /^(\d+)\.(\d+)\.(\d)(\d{2})$/.exec(version)?.slice(1).map(Number);
  const [want, have] = [parse(expected), parse(actual)];
  if (!want || !have) return false;
  return want.slice(0, 3).every((part, index) => part === have[index]) && have[3] >= want[3];
}

function requireDotnet() {
  const expected = JSON.parse(fs.readFileSync(path.join(root, 'global.json'), 'utf8')).sdk.version;
  const version = spawnSync('dotnet', ['--version'], { cwd: root, encoding: 'utf8', windowsHide: true }); // NOSONAR: fixed tool name resolved through PATH by developer tooling
  if (version.status !== 0 || !dotnetSatisfies(expected, version.stdout.trim()))
    throw new Error(
      `Incomplete CI validation: .NET SDK ${expected} or a later ${expected.replace(/\d{2}$/, 'xx')} patch is required; install it as global.json specifies.`,
    );
}

/**
 * Extracts the verified SDK package's lib/net462 assemblies into `destination`. Windows uses its system bsdtar; macOS and
 * Linux read the ZIP with the toolkit's own validated reader (GNU tar cannot read a ZIP, and no unzip is assumed), which
 * refuses links, ZIP64, overlapping members and size or CRC mismatches before anything is written.
 */
async function extractClrSdk(archive, destination) {
  if (process.platform === 'win32') return extractZipOnWindows(archive, destination);
  const { readSolutionAssetEntries } = await import('../mirage/lib/dataverse-solution-assets.mjs');
  const net462 = (name) => name.startsWith('lib/net462/');
  for (const { name, data } of readSolutionAssetEntries(fs.readFileSync(archive), {
    include: net462,
    strictNames: net462,
  })) {
    const parts = name.split('/');
    if (parts.some((part) => !part || part === '.' || part === '..'))
      throw new Error(`CLR SDK archive member has an unsafe name: ${name}`);
    const file = path.join(destination, ...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data, { flag: 'wx' });
  }
}

async function clrFixture() {
  const directory = assertOwnedCiState(root, 'sdk-reference');
  const sdk = path.join(directory, 'reference/lib/net462/Microsoft.Xrm.Sdk.dll');
  // Re-verify the archive even on a warm local run; the fixture is never taken from a portal export.
  fs.mkdirSync(directory, { recursive: true });
  const archive = path.join(directory, 'sdk.zip');
  await ensureVerifiedArchive(SDK_URL, archive, SDK_SHA256);
  let validSdk = false;
  try {
    verifyClrSdk(sdk);
    validSdk = true;
  } catch {
    /* Re-extract a missing or changed DLL from the verified archive. */
  }
  if (!validSdk) {
    const destination = assertOwnedCiState(root, 'sdk-reference', 'reference');
    // Retire only the checked owned tree, including stale nested links, before extraction.
    fs.rmSync(destination, { recursive: true, force: true });
    fs.mkdirSync(destination);
    await extractClrSdk(archive, destination);
  }
  if (!fs.existsSync(sdk)) throw new Error('CLR SDK fixture extraction did not produce Microsoft.Xrm.Sdk.dll.');
  verifyClrSdk(sdk);
  environment('PAQ_TEST_XRM_SDK', sdk);
}

// Public MIT-licensed exports for the ecosystem import checks in this suite file, pinned by
// commit and archive digest. Only the listed subtrees are extracted.
const ECOSYSTEM_TEST = 'test/short-key-fixtures.test.mjs';
const ECOSYSTEM = [
  [
    'microsoft/power-pages-samples',
    '93d9f54b658b399ed962da8b2db7c35fb4026722',
    '53cea414c9b34a8e902a12cdd74e2abde3a6edb469d8da7423f71cc3013af124',
    ['samples', 'templates'],
  ],
  [
    'microsoft/gov-apptemplates',
    '64dabc2652a13a2423ee3fb1d6f4bfe8f33fe1d9',
    '5b2e3dc640d17f371fd3ba63e3d2220b5619d46c5b5a722eeb9fbd677f9025b7',
    ['portals/core-portal'],
  ],
  [
    'microsoft/contoso-real-estate-power-platform',
    'dbd5f76d8098d838f8cbdd050134ea6094b68cf5',
    'af122e203c50a194e83e625b3d82e7bf503d4f0cf3da7aaeeb54adf43a723649',
    ['src/portal/solution/ContosoRealEstatePortal/src'],
  ],
  [
    '365Evergreen/WorkmateProSWA',
    '6e83e55120638992684bb74bd2000cac14326dc6',
    'fa82507f2b321b2694fde63c9e836aa6e82d5972ca2cb0f3a5490bad1f6cbdb4',
    ['dataverse/hired-schemas/HiRedAUstartersolution'],
  ],
  [
    'tonipohl/PowerPagesCodeMagazine',
    '2fe359cc37ad546aead7437942b222ce9e697e8f',
    '4094027be41fb4bf5f71e771e2af38fb4889e92a2a1e88dbcdf330c7f86ae047',
    ['ContosoCoursesRegistrationSite_1_0_0_0'],
  ],
];
const ecosystemRoot = () => path.join(root, '.paqvilo/ci/ecosystem');
const ecosystemUrl = (repository, commit) => `https://codeload.github.com/${repository}/tar.gz/${commit}`;

/** CI cache keys of the pinned fixture archives: a SHA-256 over each set's URLs and digests, so only a pin change
 * changes a key, and any other edit of this script keeps the caches. */
export function fixtureCacheKeys() {
  const key = (pins) => createHash('sha256').update(JSON.stringify(pins)).digest('hex');
  return {
    ecosystem_key: key(ECOSYSTEM.map(([repository, commit, digest]) => [ecosystemUrl(repository, commit), digest])),
    sdk_reference_key: key([[SDK_URL, SDK_SHA256]]),
  };
}
// Windows ships bsdtar in System32; another tar earlier on PATH (such as MSYS) misreads drive paths.
const tar = () =>
  process.platform === 'win32'
    ? path.join(process.env.SystemRoot ?? String.raw`C:\Windows`, 'System32', 'tar.exe')
    : 'tar';

async function ecosystemFixtures() {
  const directory = assertOwnedCiState(root, 'ecosystem');
  fs.mkdirSync(directory, { recursive: true });
  for (const [repository, commit, digest, members] of ECOSYSTEM) {
    const name = repository.replace('/', '__');
    const archive = path.join(directory, name + '.tar.gz');
    // A persistent runner or a restored cache keeps the archive; one that does not match its pin is downloaded again.
    await ensureVerifiedArchive(ecosystemUrl(repository, commit), archive, digest, {
      maxBytes: 256 * 1024 * 1024,
    });
    // Extract afresh from the verified archive so no earlier run's edits survive.
    const target = path.join(directory, name);
    fs.rmSync(target, { recursive: true, force: true });
    fs.mkdirSync(target);
    const prefix = `${repository.split('/')[1]}-${commit}/`;
    execute(tar(), [
      '-xzf',
      archive,
      '-C',
      target,
      '--strip-components=1',
      ...members.map((member) => prefix + member),
    ]);
  }
}

function requireEcosystemFixtures() {
  for (const [repository, , , members] of ECOSYSTEM)
    for (const member of members)
      if (!fs.existsSync(path.join(ecosystemRoot(), repository.replace('/', '__'), member)))
        throw new Error('Incomplete CI validation: public ecosystem fixtures missing; use npm run ci:prepare.');
  // Not a PAQVILO_ name: the toolkit rejects unknown PAQVILO_ settings in every spawned CLI.
  environment('PAQ_TEST_ECOSYSTEM_FIXTURES', ecosystemRoot());
}

// Shards partition a package's `node --test [flags] <glob>` script by sorted file index, as node:test does.
function packageTests(directory, script) {
  const command = JSON.parse(fs.readFileSync(path.join(root, directory, 'package.json'), 'utf8')).scripts[script];
  const words = command.split(' ');
  const flags = words.slice(2, -1);
  if (words[0] !== 'node' || words[1] !== '--test' || flags.some((flag) => !flag.startsWith('--')))
    throw new Error(`Cannot shard the ${directory || 'root'} ${script} script.`);
  return { flags, files: fs.globSync(words.at(-1), { cwd: path.join(root, directory) }).sort() };
}

export function shardFiles(files, shard) {
  const [index, total] = shard.split('/').map(Number);
  return files.filter((_, position) => position % total === index - 1);
}

// Hosted shards run directly, outside runSteps. Only the two-file Mirage browser script uses
// the extra fixture slot. Leave an explicit budget (including its validation) to process-slots.mjs.
export function shardEnvironment(
  directory,
  script,
  flags,
  env = process.env,
  cpus = availableParallelism(),
  freeBytes = freemem(),
) {
  const concurrency = flags.filter((flag) => flag.startsWith('--test-concurrency='));
  if (
    env.GITHUB_ACTIONS !== 'true' ||
    env.PAQ_TEST_PROCESS_SLOTS !== undefined ||
    directory !== 'mirage' ||
    script !== 'test:browser' ||
    concurrency.length !== 1 ||
    concurrency[0] !== '--test-concurrency=2'
  )
    return env;
  const slots = fixtureSlots({ fileConcurrency: 2 }, 1, cpus, freeBytes);
  return { ...env, PAQ_TEST_PROCESS_SLOTS: String(slots) };
}

function runPackageTests(directory, script, shard) {
  if (!shard) return npm([...(directory ? ['--prefix', directory] : []), 'run', script]);
  const { flags, files } = packageTests(directory, script);
  if (!files.length)
    throw new Error(`Cannot shard the ${directory || 'root'} ${script} script: test glob matched no files.`);
  const total = Number(shard.split('/')[1]);
  if (total > files.length)
    throw new Error(
      `Cannot shard the ${directory || 'root'} ${script} script: ${total} shards exceed the ${files.length} matched test files.`,
    );
  const env = shardEnvironment(directory, script, flags);
  if (env !== process.env) console.log(`[ci] Mirage browser fixture slots per file: ${env.PAQ_TEST_PROCESS_SLOTS}`);
  execute(process.execPath, ['--test', ...flags, ...shardFiles(files, shard)], {
    cwd: path.join(root, directory),
    env,
  });
}

export const needsEcosystem = (suite, unit, shard) =>
  unit &&
  ['mirage', 'all'].includes(suite) &&
  (!shard || shardFiles(packageTests('mirage', 'test').files, shard).includes(path.normalize(ECOSYSTEM_TEST)));

// Windows runs the original plug-in DLLs on the .NET Framework (Mirage and the examples); macOS and Linux run Mirage's
// on the .NET SDK the lane installs (the examples' own CLR checks are Windows-only).
export function requiresClrFixture(suite, platform = process.platform) {
  return (platform === 'win32' ? ['mirage', 'examples', 'all'] : ['mirage', 'all']).includes(suite);
}

export function resetExampleModules(checkout = root) {
  const owner = fs.realpathSync(checkout);
  const project = fs.realpathSync(path.join(checkout, 'examples/project'));
  const relative = path.relative(owner, project);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    throw new Error('Example dependency directory escaped the owned checkout.');
  const modules = path.join(project, 'node_modules');
  let entry;
  try {
    entry = fs.lstatSync(modules);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (entry.isSymbolicLink()) fs.unlinkSync(modules);
  else fs.rmSync(modules, { recursive: true, force: true });
}

/** npm ci can traverse a linked top-level node_modules directory on Windows.
 * Unlink only the generated dependency entry before the owned installation. */
export function resetLinkedDependencyDirectory(directory, checkout = root) {
  const owner = fs.realpathSync(checkout);
  let project;
  try {
    project = fs.realpathSync(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const relative = path.relative(owner, project);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    throw new Error('Dependency preparation escaped the owned checkout.');
  const modules = path.join(project, 'node_modules');
  try {
    if (fs.lstatSync(modules).isSymbolicLink()) fs.unlinkSync(modules);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export function requireExampleBrowserDependency(project, checkout = root) {
  const lock = JSON.parse(fs.readFileSync(path.join(checkout, 'paqvilo-lock.json'), 'utf8'));
  // Probe in a fresh process, as the suite does: Node caches resolutions across fixture cleanup.
  const resolved = spawnSync(process.execPath, ['-p', "require('playwright-core/package.json').version"], {
    cwd: path.join(checkout, project),
    encoding: 'utf8',
    windowsHide: true,
  });
  const actual = resolved.status === 0 ? resolved.stdout.trim() : null;
  const expected = lock.packages?.['node_modules/playwright-core']?.version;
  if (!actual || !expected || actual !== expected)
    throw new Error(
      'Incomplete example validation: resolved Playwright differs from the toolkit lockfile; use npm run ci:prepare.',
    );
}

const PREPARE_SUITES = new Set(['lense', 'mirage', 'examples', 'all', 'quality', 'sdk']);
export async function prepareLane(
  suite,
  { browser = false, unit = true, quality = false, sdk = false, shard = null } = {},
) {
  if (!PREPARE_SUITES.has(suite)) throw new Error(`Unknown CI suite: ${suite}`);
  if (!['lense', 'quality'].includes(suite)) requireDotnet();
  quality ||= suite === 'quality';
  for (const project of [
    '',
    'mirage',
    'mirage/test-sdk/tds',
    'mirage/test-sdk/dynamics-web-api',
    'mirage/test-sdk/cert-auth',
    'examples/company-operations',
    'examples/implicit-grant/functions',
  ])
    resetLinkedDependencyDirectory(path.join(root, project));
  npm(['ci', '--ignore-scripts', '--no-audit', '--no-fund']);
  npm(['ci', '--prefix', 'mirage', '--ignore-scripts', '--no-audit', '--no-fund']);
  if (suite === 'mirage' || suite === 'all' || quality || sdk) {
    npm(['ci', '--prefix', 'mirage/test-sdk/tds', '--ignore-scripts', '--no-audit', '--no-fund']);
  }
  if (requiresClrFixture(suite)) await clrFixture();
  if (needsEcosystem(suite, unit, shard)) await ecosystemFixtures();
  if (suite === 'all' || quality || sdk) {
    for (const project of ['mirage/test-sdk/dynamics-web-api', 'mirage/test-sdk/cert-auth'])
      npm(['ci', '--prefix', project, '--ignore-scripts', '--no-audit', '--no-fund']);
  }
  if (suite === 'examples' || suite === 'all' || quality) {
    resetExampleModules();
    // This example intentionally has no lockfile. Exact direct pins still need
    // packuments: root npm ci may have cached only their tarballs. Preparation
    // may fetch that metadata; test:example verifies the prepared cache offline.
    npm([
      'install',
      '--prefix',
      'examples/project',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--package-lock=false',
      '--install-links=false',
    ]);
    npm([
      'ci',
      '--prefix',
      'examples/company-operations',
      '--offline',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--install-links=false',
    ]);
    npm(['ci', '--prefix', 'examples/implicit-grant/functions', '--ignore-scripts', '--no-audit', '--no-fund']);
    if (process.platform === 'win32' && ['examples', 'all'].includes(suite)) {
      const probes = 'examples/company-operations/plugins/SdkProbes/SdkProbes.csproj';
      dotnet('restore', probes, '--locked-mode');
      // Compile once here: a cold MSBuild run inside the test budget times out on loaded runners.
      dotnet('build', probes, '--no-restore', '--configuration', 'Release');
    }
  }
  if (browser) installChromium();
  if (sdk || suite === 'all' || suite === 'sdk') {
    const { prepareSdkFixtures } = await import('./sdk-preparation.mjs');
    await prepareSdkFixtures({ root, execute });
  }
}

// System libraries need root. Use passwordless sudo when available (GitHub-hosted Linux);
// otherwise the runner must already provide them (CONTRIBUTING.md) and a launch reports what is missing.
export function chromiumInstallArguments(platform = process.platform, canInstallSystemDependencies = rootAvailable) {
  return [
    'node_modules/playwright-core/cli.js',
    'install',
    ...(platform === 'linux' && canInstallSystemDependencies() ? ['--with-deps'] : []),
    'chromium',
  ];
}
function rootAvailable() {
  if (process.getuid?.() === 0) return true;
  return spawnSync('sudo', ['-n', 'true'], { stdio: 'ignore', timeout: 10_000 }).status === 0; // NOSONAR: fixed tool name resolved through PATH by developer tooling
}
function installChromium() {
  const args = chromiumInstallArguments();
  if (args.includes('--with-deps')) prepareHostedApt();
  execute(process.execPath, args);
}

/** Bound hosted Ubuntu mirror failures before Playwright invokes apt as root. */
export function prepareHostedApt({
  platform = process.platform,
  env = process.env,
  read = (file) => fs.readFileSync(file, 'utf8'),
  run = execute,
  uid = process.getuid?.(),
} = {}) {
  if (platform !== 'linux' || env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted') return;
  const write = (file, input) =>
    run(uid === 0 ? '/usr/bin/tee' : '/usr/bin/sudo', uid === 0 ? [file] : ['-n', '--', '/usr/bin/tee', file], {
      input,
      stdio: ['pipe', 'ignore', 'inherit'],
    });
  const mirrors = '/etc/apt/apt-mirrors.txt';
  let before;
  try {
    before = read(mirrors);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (before !== undefined) {
    // The hosted mirror list can fall back for InRelease yet retain the failed
    // Azure mirror for package indexes. Use the official mirror that succeeded.
    const after = before.replace(
      /(^|\n)([ \t]*)https?:\/\/azure\.archive\.ubuntu\.com\/ubuntu(\/?)(?=[ \t\r\n]|$)/g,
      '$1$2https://archive.ubuntu.com/ubuntu$3',
    );
    if (after !== before) write(mirrors, after);
  }
  write(
    // Runner images also install zz-retries; our bounded settings must sort later.
    '/etc/apt/apt.conf.d/zzz-paqvilo-ci',
    'Acquire::http::Timeout "20";\nAcquire::https::Timeout "20";\nAcquire::Retries "1";\nAPT::Update::Error-Mode "any";\n',
  );
  run('/usr/bin/apt-config', ['dump', 'Acquire::Retries', 'Acquire::http::Timeout', 'Acquire::https::Timeout']);
}

function requireLockedClients(projects, preparation) {
  for (const project of projects) {
    const directory = path.join(root, project);
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.join(directory, 'package-lock.json'), 'utf8'));
    for (const name of Object.keys(manifest.dependencies ?? {})) {
      const installed = path.join(directory, 'node_modules', name, 'package.json');
      if (
        !fs.existsSync(installed) ||
        JSON.parse(fs.readFileSync(installed, 'utf8')).version !== lock.packages?.['node_modules/' + name]?.version
      )
        throw new Error(`Incomplete CI validation: install locked dependencies for ${project} with ${preparation}.`);
    }
  }
}

function requireSdkClients() {
  requireLockedClients(
    ['mirage/test-sdk/tds', 'mirage/test-sdk/dynamics-web-api', 'mirage/test-sdk/cert-auth'],
    'npm run ci:prepare -- --quality',
  );
}

function requireQualityDependencies() {
  requireSdkClients();
  requireExampleDependencies(true);
}

function requireFixtures(suite, { unit = true, browser = true, shard = null, examplesChecked = false } = {}) {
  if (suite !== 'lense') requireDotnet();
  if (suite === 'mirage') {
    if (unit) environment('PAQ_TEST_REQUIRE_TLS_TOOLS', '1');
    if (!fs.existsSync(path.join(root, 'mirage/test-sdk/tds/node_modules/tedious/lib/tedious.js')))
      throw new Error('Incomplete CI validation: install the locked TDS fixture with ci:prepare.');
  }
  if (needsEcosystem(suite, unit, shard)) requireEcosystemFixtures();
  if (requiresClrFixture(suite)) requireClrFixtureFile({ required: process.platform === 'win32' });
  if (suite === 'examples') {
    if (!examplesChecked) requireExampleDependencies(false);
    if (unitPlatformNeedsSdk()) requireSdkProjectionDriver();
  }
  if (browser) environment('PAQVILO_BROWSER', ciBrowser());
}

/**
 * The verified SDK fixture for the original plug-in DLL tests. Windows requires it: the .NET Framework host is the
 * reference runtime. macOS and Linux use it when preparation restored it (prepare fails when it cannot) and otherwise
 * leave those tests to skip; a fixture that is present is always digest-checked.
 */
function requireClrFixtureFile({ required = true } = {}) {
  const sdk =
    process.env.PAQ_TEST_XRM_SDK ||
    path.join(root, '.paqvilo/ci/sdk-reference/reference/lib/net462/Microsoft.Xrm.Sdk.dll');
  if (!fs.existsSync(sdk)) {
    if (!required) return;
    throw new Error('Incomplete CI validation: CLR SDK fixture missing; use npm run ci:prepare.');
  }
  verifyClrSdk(sdk);
  environment('PAQ_TEST_XRM_SDK', sdk);
}

function requireExampleDependencies(quality) {
  requireLockedClients(
    ['examples/implicit-grant/functions'],
    quality ? 'npm run ci:prepare -- --quality' : 'npm run ci:prepare -- --suite examples',
  );
  for (const project of ['examples/project', 'examples/company-operations']) {
    const dependency = path.join(root, project, 'node_modules/paqvilo');
    if (!fs.existsSync(path.join(dependency, 'package.json')) || fs.realpathSync(dependency) !== fs.realpathSync(root))
      throw new Error(
        quality
          ? 'Incomplete quality validation: fixture self-imports must link this checkout; use npm run ci:prepare -- --quality.'
          : `Incomplete CI validation: ${project} must link to this checkout; use npm run ci:prepare.`,
      );
    requireExampleBrowserDependency(project);
  }
}

function requireSdkProjectionDriver() {
  if (!fs.existsSync(path.join(root, 'examples/company-operations/plugins/SdkProbes/bin/Release/net462/SdkProbes.exe')))
    throw new Error('Incomplete CI validation: SDK projection driver build missing; use npm run ci:prepare.');
}

/** Recheck mutable prerequisites before reusing evidence for an otherwise identical source tree. */
export async function verificationFixturesReady(
  scope,
  suites,
  { unit = true, browser = true, shard = null, quality = true, platform = process.platform } = {},
  checks = {},
) {
  try {
    const checkQuality = quality && scope.quality ? (checks.quality ?? requireQualityDependencies) : null;
    checkQuality?.();
    // Only the built-in quality check covered the example links and clients in this preflight.
    for (const selected of suites) {
      const checkSuite = checks.suite ?? requireFixtures;
      const options = { unit, browser, shard };
      if (checkSuite === requireFixtures && checkQuality === requireQualityDependencies) options.examplesChecked = true;
      checkSuite(selected, options);
    }
    if (unit && suites.includes('mirage')) {
      const requireTls =
        checks.tls ??
        (async () => {
          const { tlsTools } = await import('../mirage/test/tls-tools-fixture.mjs');
          tlsTools({ required: true });
        });
      await requireTls();
    }
    if (fullSdkGate(scope, platform)) {
      const requireSdk =
        checks.sdk ??
        (async () => {
          const { requireSdkFixtures } = await import('./sdk-preparation.mjs');
          requireSdkFixtures(root);
        });
      await requireSdk();
    }
    return true;
  } catch {
    return false; // A missing or modified fixture requires preparation and fresh verification.
  }
}

export function ciBrowser(env = process.env, platform = process.platform) {
  const channel = env.PAQ_CI_BROWSER || 'chromium';
  if (!['chromium', 'msedge'].includes(channel) || (channel === 'msedge' && platform !== 'win32'))
    throw new Error('PAQ_CI_BROWSER must select chromium, or msedge on Windows.');
  return channel;
}

/** Local validation covers every hosted browser lane of its platform: Windows runs both Chromium and Edge. */
export const localBrowserChannels = (platform = process.platform) =>
  platform === 'win32' ? ['chromium', 'msedge'] : ['chromium'];

/**
 * The environment of a Windows PowerShell child without the caller's PSModulePath: PowerShell then builds its own
 * default module path, instead of loading modules from a path that a PowerShell 7 caller set.
 */
export const windowsPowerShellEnvironment = (env) =>
  Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== 'PSMODULEPATH'));

/**
 * Hosted Windows runners expose TEMP through an 8.3 alias (C:\Users\RUNNER~1\...), so os.tmpdir() differs from its
 * real path there. Local Windows validation runs under the short alias of a long-named directory to reproduce that;
 * a volume without 8.3 names keeps the long path.
 */
export function runnerTemporaryDirectory({ platform = process.platform, env = process.env, base = tmpdir() } = {}) {
  if (platform !== 'win32' || env.GITHUB_ACTIONS === 'true') return null;
  const directory = path.join(base, 'paqvilo-validation-temporary');
  fs.mkdirSync(directory, { recursive: true });
  const result = spawnSync(
    'powershell.exe', // NOSONAR: fixed tool name resolved through PATH by developer tooling
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:PAQ_CI_TEMPORARY).ShortPath',
    ],
    {
      env: { ...windowsPowerShellEnvironment(process.env), PAQ_CI_TEMPORARY: directory },
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  const short = result.status === 0 ? result.stdout.trim() : '';
  return short || directory;
}

export function fullSdkGate(scope, platform = process.platform) {
  return Boolean(scope.full || scope.sdk) && ['win32', 'linux', 'darwin'].includes(platform);
}

async function verifySdkGates() {
  requireDotnet();
  requireSdkClients();
  const { requireSdkFixtures, auditServiceClientDependencies } = await import('./sdk-preparation.mjs');
  await requireSdkFixtures(root); // NOSONAR: await kept: the value may be a thenable and timing matters
  environment('PAQ_TEST_REQUIRE_SDK_GATES', '1');
  dotnet('restore', 'mirage/test-sdk/cert-auth/Gate/Gate.csproj', '--locked-mode');
  for (const project of ['tds', 'dynamics-web-api', 'cert-auth'])
    npm(['--prefix', 'mirage/test-sdk/' + project, 'test']);
  dotnet('restore', 'mirage/test-sdk/serviceclient/Gate/Gate.csproj', '--locked-mode');
  await auditServiceClientDependencies({ root, execute });
  dotnet('restore', 'mirage/test-sdk/azure-clients/Gate/Gate.csproj', '--locked-mode');
  execute(process.execPath, ['--test', '--test-timeout=600000', 'mirage/test-sdk/serviceclient/gate.test.mjs'], {
    env: { ...process.env, PAQ_TEST_REQUIRE_SDK_GATES: '1' },
  });
  execute(
    process.execPath,
    [
      '--test',
      '--test-timeout=600000',
      'mirage/test-sdk/azure-clients/gate.test.mjs',
      'mirage/test-sdk/python-dataverse/gate.test.mjs',
      'mirage/test-sdk/webapi-samples/gate.test.mjs',
    ],
    {
      env: { ...process.env, PAQ_TEST_REQUIRE_SDK_GATES: '1' },
    },
  );
  // Overrides references App's build output, so the gate builds both after this restore.
  for (const project of ['App', 'Overrides'])
    dotnet('restore', `mirage/test-sdk/functions-worker/${project}/${project}.csproj`, '--locked-mode');
  execute(process.execPath, ['--test', '--test-timeout=600000', 'mirage/test-sdk/functions-worker/gate.test.mjs'], {
    env: { ...process.env, PAQ_TEST_REQUIRE_SDK_GATES: '1' },
  });
  // The shipped verify-storage check: 600,000 rows past the engine string limit, about 1 GiB of temporary disk.
  execute(process.execPath, ['--expose-gc', '--max-old-space-size=4096', 'mirage/test-volume/state-storage.mjs']);
}

const unitPlatformNeedsSdk = () => process.platform === 'win32';

export function verifyLane(suite, { unit = true, browser = true, shard = null } = {}) {
  requireFixtures(suite, { unit, browser, shard });
  if (unit) verifyUnitLane(suite, shard);
  if (browser) verifyBrowserLane(suite, shard);
}

function verifyUnitLane(suite, shard) {
  if (suite === 'lense') runPackageTests('', 'test', shard);
  if (suite === 'mirage') {
    runPackageTests('mirage', 'test', shard);
    // In-process gates without extra installs: size ratios, never absolute times, and the toolkit's own client.
    // A sharded lane runs them once, beside the first shard.
    for (const command of mirageUnitExtraCommands(shard)) execute(process.execPath, command);
  }
  if (suite === 'examples') {
    npmScript('test:example');
    npmScript('test:company');
    npmScript('test:implicit-grant');
    if (process.platform === 'win32') verifyExampleDotnetProjects();
  }
}

function verifyExampleDotnetProjects() {
  for (const project of ['Tests', 'QueryObservation', 'PipelineTests']) {
    const file = `examples/company-operations/plugins/${project}/${project}.csproj`;
    dotnet('restore', file, '--locked-mode');
    dotnet('build', file, '--no-restore', '-c', 'Release');
    if (project === 'Tests')
      execute(path.join(root, 'examples/company-operations/plugins/Tests/bin/Release/net462/Tests.exe'), []);
  }
}

export function mirageUnitExtraCommands(shard) {
  if (shard && !shard.startsWith('1/')) return [];
  return [['--test', 'mirage/test-volume/write-volume.test.mjs', 'mirage/test-sdk/toolkit-client/gate.test.mjs']];
}

function verifyBrowserLane(suite, shard) {
  if (suite === 'lense') runPackageTests('', 'test:browser', shard);
  if (suite === 'mirage') runPackageTests('mirage', 'test:browser', shard);
  if (suite === 'examples') {
    npmScript('test:example:browser');
    npmScript('test:company:browser');
  }
}

/**
 * The independent steps of a scoped or full run, longest first so a parallel run ends on short steps. Each lane is
 * its own `ci.mjs verify --suite` process, so it runs exactly as the matching hosted job does. Local unit lanes also
 * run under Node coverage, as the hosted SonarQube lanes do (`coverage: true`: runSteps gives each such command its own
 * NODE_V8_COVERAGE directory); hosted lanes keep the plain mode.
 */
export function validationSteps(
  scope,
  suites,
  { unit = true, browser = true, changed = [], repeat = 0, env = process.env, base = 'origin/main' } = {},
  platform = process.platform,
) {
  let cli;
  const npmRun = (script) => {
    cli ??= npmCliPath();
    return [cli, 'run', script];
  };
  const coverage = env.GITHUB_ACTIONS !== 'true';
  const verify = (suite, kind, channel = 'chromium') => ({
    args: ['scripts/ci.mjs', 'verify', '--suite', suite, `--${kind}`, '--prepared'],
    env: { PAQ_CI_BROWSER: channel },
    ...(kind === 'unit' && coverage ? { coverage } : {}),
  });
  const channels = browser ? localBrowserChannels(platform) : [];
  const steps = [];
  // CodeQL uses all CPUs (--threads=0), as its dedicated hosted job does. It
  // must not compete with timed CLR/browser lanes in a local parallel run.
  if (scope.localCodeql && env.GITHUB_ACTIONS !== 'true')
    steps.push({ label: 'codeql', exclusive: true, commands: [['scripts/codeql.mjs']] });
  // The hosted change-scope job checks test kinds over the whole pull request range. A release line's own pull
  // request targets the default branch, so local validation compares with it, not only with the staged index.
  if (env.GITHUB_ACTIONS !== 'true')
    steps.push({ label: 'test kinds', commands: [['scripts/check-test-tags.mjs', '--base', base]] });
  // The hosted SonarQube gate is a server that local validation cannot reach. Its rule profile is approximated on the
  // files that differ from the same base, so new findings appear before a push; hosted CI keeps the server only.
  if (scope.sonar && env.GITHUB_ACTIONS !== 'true')
    steps.push({ label: 'sonar rules', commands: [['scripts/sonar-rules.mjs', '--base', base]] });
  if (scope.policyTests) steps.push({ label: 'validation policy', commands: [['--test', ...validationPolicyTests]] });
  for (const suite of ['mirage', 'lense'].filter((suite) => suites.includes(suite))) {
    appendSuiteSteps(steps, suite, { unit, channels, changed, repeat, verify, coverage });
  }
  // Example unit and browser tests share one installed project, so they stay in one ordered step.
  if (suites.includes('examples')) appendExampleSteps(steps, { unit, browser, channels, verify });
  appendAdditionalSteps(steps, { scope, platform, npmRun });
  return steps;
}

function appendSuiteSteps(steps, suite, { unit, channels, changed, repeat, verify, coverage }) {
  if (unit)
    steps.push({
      label: `${suite} unit`,
      commands: [
        ...(verify ? [verify(suite, 'unit')] : []),
        ...changedTests(changed, repeat, suite).map((command) => (coverage ? { ...command, coverage } : command)),
      ],
    });
  for (const channel of channels)
    steps.push({
      label: channel === 'chromium' ? `${suite} browser` : `${suite} browser ${channel}`,
      fileConcurrency: 2,
      commands: [
        ...(verify ? [verify(suite, 'browser', channel)] : []),
        ...(channel === 'chromium' ? changedTests(changed, repeat, suite, true) : []),
      ],
    });
}

function appendExampleSteps(steps, { unit, browser, channels, verify }) {
  let label = 'examples';
  if (!browser) label = 'examples unit';
  else if (!unit) label = 'examples browser';
  steps.push({
    label,
    commands: [
      ...(unit ? [verify('examples', 'unit')] : []),
      ...channels.map((channel) => verify('examples', 'browser', channel)),
    ],
  });
}

function appendAdditionalSteps(steps, { scope, platform, npmRun }) {
  if (fullSdkGate(scope, platform)) steps.push({ label: 'sdk gates', commands: [['scripts/ci.mjs', 'sdk']] });
  // Hosted runners start from a lockfile-keyed npm cache; a contributor's warm cache would hide a missing prime.
  if (scope.smoke)
    steps.push({
      label: 'package smoke',
      env: { npm_config_cache: path.join(root, '.paqvilo', 'ci', 'npm-cache-smoke') },
      commands: [
        ['-e', "require('node:fs').rmSync(process.env.npm_config_cache, { recursive: true, force: true })"],
        npmRun('cache:package'),
        npmRun('release:smoke'),
      ],
    });
  if (scope.quality) {
    const parts = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
      .scripts.quality.split('&&')
      .map((part) => /^npm run (\S+)$/.exec(part.trim())?.[1]);
    if (!parts.every(Boolean)) throw new Error('The quality script must be a chain of `npm run <script>` steps.');
    for (const part of parts) steps.push({ label: part, commands: [npmRun(part)] });
  }
  if (scope.guides && !scope.lense) steps.push({ label: 'guides', commands: [['--test', ...GUIDE_TESTS]] });
  if (scope.runtime) steps.push({ label: 'check', commands: [npmRun('check')] });
  if (scope.package) steps.push({ label: 'release:check', commands: [npmRun('release:check')] });
  if (scope.site) steps.push({ label: 'site:build', commands: [npmRun('site:build')] });
}

/**
 * Changed test files of one package script, rerun `repeat` more times after their lane passes, so a timing-dependent
 * test fails locally before the hosted matrix runs it on slower runners.
 */
export function changedTests(changed, repeat, suite, browser = false) {
  if (!repeat) return [];
  const directory = suite === 'mirage' ? 'mirage' : '';
  const { flags, files } = packageTests(directory, browser ? 'test:browser' : 'test');
  const selected = files.filter((file) => changed.includes(path.posix.join(directory, file.replaceAll('\\', '/'))));
  if (!selected.length) return [];
  return Array.from({ length: repeat }, () => ({
    args: ['--test', ...flags, ...selected],
    cwd: path.join(root, directory),
    env: browser ? { PAQVILO_BROWSER: 'chromium' } : {},
  }));
}

/**
 * Files changed by commits no remote branch contains: what a push introduces. The suite selection compares with the
 * base branch instead, which on a release branch spans nearly every test.
 */
export function unpushedFiles(directory = root) {
  const log = spawnSync(
    'git', // NOSONAR: fixed tool name resolved through PATH by developer tooling
    ['--no-optional-locks', 'log', '--format=', '--name-only', '--no-renames', '-z', 'HEAD', '--not', '--remotes'],
    { cwd: directory, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
  );
  if (log.status !== 0) throw new Error('Cannot list unpushed changes.', { cause: log.error });
  return [...new Set(log.stdout.split(/[\0\n]/).filter(Boolean))];
}

/** Extra runs of changed test files: PAQ_CI_REPEAT, else `git config paqvilo.ci.repeat`, else 2; 0 disables. */
export function validationRepeat(env = process.env, configured = gitConfig('paqvilo.ci.repeat')) {
  const value = env.PAQ_CI_REPEAT || configured || '2';
  if (!/^\d+$/.test(value)) throw new Error('PAQ_CI_REPEAT or paqvilo.ci.repeat must be a non-negative integer.');
  return Number(value);
}

function gitConfig(key) {
  /* NOSONAR */ const result = spawnSync('git', ['--no-optional-locks', 'config', '--get', key], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

/**
 * How many validation steps run at once: PAQ_CI_JOBS, else `git config paqvilo.ci.jobs`, else one per four CPUs and
 * 4 GiB of memory. Hosted CI runs one lane per job, so it keeps one.
 */
export function validationJobs(env = process.env, configured = gitConfig('paqvilo.ci.jobs'), machine = {}) {
  const value = env.PAQ_CI_JOBS || configured;
  if (value) {
    if (!/^[1-9]\d*$/.test(value)) throw new Error(`PAQ_CI_JOBS or paqvilo.ci.jobs must be a positive integer.`);
    return Number(value);
  }
  if (env.GITHUB_ACTIONS === 'true') return 1;
  const { cpus = availableParallelism(), memory = totalmem() } = machine;
  return Math.max(1, Math.min(Math.floor(cpus / 4), Math.floor(memory / 2 ** 32)));
}

// Unit lanes run four files at once. Browser lanes run two, so their four-CPU share can serve
// two isolated flows per file. Only add that second slot with at least 8 GiB free per concurrent lane.
export function fixtureSlots(step, jobs, cpus, freeBytes, inherited) {
  const lanes = step.exclusive ? 1 : jobs;
  const normal = Math.max(1, Math.floor(cpus / lanes / 4));
  const pair = step.fileConcurrency === 2 && cpus / lanes >= 4 && freeBytes / lanes >= 8 * 2 ** 30;
  const slots = pair ? Math.max(normal, 2) : normal;
  return inherited === undefined ? slots : Math.min(slots, Number(inherited));
}

/**
 * Runs every step, at most `jobs` at a time, so one pass reports every failure. With one job the output streams as
 * before; otherwise each step writes its own log, and a failed step's log tail is printed when it ends.
 */
export async function runSteps(
  steps,
  jobs,
  {
    cwd = root,
    logs,
    cpus = availableParallelism(),
    removeDirectory = removeCoverageDirectory,
    identityOf = processIdentity,
    stopTree = endLaneTree,
    laneIdentity = processIdentityAsync,
    environment = process.env,
  } = {},
) {
  const parallel = jobs > 1 && steps.length > 1;
  const coverage = steps.some((step) => step.commands.some((command) => command.coverage));
  // Only the process that acquired the checkout's lease removes what an earlier run left in it. A member that
  // inherited the lease shares the owner's run folder, where the owner's lanes and coverage directories are live.
  const owner = leaseAcquiredHere(environment);
  if (coverage && owner) removeLeftoverCoverage(assertOwnedCiState(cwd, 'runs'), removeDirectory);
  if (owner) await reapLanes(assertOwnedCiState(cwd, 'runs'), { identityOf, stopTree });
  if (!logs) {
    if (parallel || coverage) {
      const parent = assertOwnedCiState(cwd, 'runs');
      logs = path.join(fs.mkdtempSync(path.join(parent, `run-${process.pid}-`)), 'logs');
    } else logs = path.join(cwd, '.paqvilo/ci/runs/serial-logs');
  }
  const run = path.dirname(logs);
  if (parallel) {
    fs.mkdirSync(logs, { recursive: true });
    console.log(`[ci] ${steps.length} steps, ${jobs} at a time; logs in ${logs}`);
  }
  const failed = [],
    timings = [];
  await runStepBatches(steps, jobs, async (step) => {
    if (shutdown) throw new Error('Validation interrupted.');
    const start = performance.now();
    const log = path.join(logs, step.label.replace(/[^\w.-]+/g, '-') + '.log');
    const { output, logError } = openStepLog(parallel, log);
    const budget = fixtureSlots(step, jobs, cpus, freemem(), process.env.PAQ_TEST_PROCESS_SLOTS);
    const boundedStep = {
      ...step,
      env: { PAQ_TEST_PROCESS_SLOTS: String(budget), ...step.env },
    };
    const code = await executeStepCommands(boundedStep, output, cwd, logError, run, removeDirectory, laneIdentity);
    if (shutdown) throw new Error('Validation interrupted.');
    reportStepResult(step, code, start, log, parallel, failed, timings);
  });
  if (parallel) console.log(`[ci] step times: ${timings.map(([label, time]) => label + ' ' + time).join(', ')}`);
  if (failed.length) throw new Error(`Validation failed: ${failed.join(', ')}.`);
}

export async function runStepBatches(steps, jobs, runStep) {
  let queued = [];
  const drain = async () => {
    const queue = queued;
    queued = [];
    const worker = async () => {
      for (let step = queue.shift(); step; step = queue.shift()) await runStep(step);
    };
    await Promise.all(Array.from({ length: Math.min(jobs, queue.length) }, worker));
  };
  for (const step of steps) {
    if (!step.exclusive) {
      queued.push(step);
      continue;
    }
    await drain();
    console.log(`[ci] Exclusive step: ${step.label}`);
    await runStep(step);
  }
  await drain();
}

function openStepLog(parallel, log) {
  let output = 'inherit',
    logError;
  if (parallel) {
    try {
      output = fs.openSync(log, 'w');
    } catch (error) {
      logError = error;
      console.log(`[ci] Step log cannot be opened (${error.code}): ${log}`);
    }
  }
  return { output, logError };
}

async function executeStepCommands(step, output, cwd, logError, run, removeDirectory, laneIdentity) {
  let code = 0;
  const lane = { file: path.join(run, LANE_RECORD), label: step.label, identity: laneIdentity };
  try {
    for (const command of step.commands) {
      if (shutdown) break;
      // A command is node arguments, or { args, env, cwd, coverage } for one lane's browser channel, package
      // directory or coverage mode.
      const { args, env = {}, cwd: directory = cwd } = Array.isArray(command) ? { args: command } : command;
      const environment = { ...process.env, ...step.env, ...env };
      code = command.coverage
        ? await withCoverageDirectory(run, environment, removeDirectory, () =>
            spawnStepCommand(args, directory, environment, output, lane),
          )
        : await spawnStepCommand(args, directory, environment, output, lane);
      if (code !== 0) break;
    }
  } catch (error) {
    code = error.code ?? 'execution error';
    console.log(`[ci] Step execution failed: ${error.message}`);
  } finally {
    if (typeof output === 'number') {
      try {
        fs.closeSync(output);
      } catch (error) {
        logError ??= error;
      }
    }
  }
  if (code === 0 && logError) code = logError.code ?? 'log error';
  return code;
}

/** Runs a command with NODE_V8_COVERAGE set to a new directory of its own under the run folder, never the caller's
 * value, and removes that directory when the command ends, whatever its result. */
async function withCoverageDirectory(run, environment, removeDirectory, command) {
  fs.mkdirSync(run, { recursive: true });
  const directory = fs.mkdtempSync(path.join(run, 'v8-coverage-'));
  try {
    environment.NODE_V8_COVERAGE = directory;
    return await command();
  } finally {
    removeCoverage(directory, removeDirectory);
  }
}

function removeCoverageDirectory(directory) {
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
}

/** A failed removal is reported and left to the next run; it never replaces the command's result. */
function removeCoverage(directory, removeDirectory) {
  try {
    removeDirectory(directory);
  } catch (error) {
    console.log(
      `[ci] Could not remove ${directory} (${error.code ?? error.message}); the next coverage run removes it.`,
    );
  }
}

/** Coverage directories of earlier runs under .paqvilo/ci/runs/<run>/: an interrupted run leaves its own, and a
 * process that outlives its lane writes one again when it exits. The caller holds the checkout's validation lease,
 * so no other run of this checkout is writing them. */
function removeLeftoverCoverage(runs, removeDirectory) {
  for (const run of fs.readdirSync(runs, { withFileTypes: true })) {
    if (!run.isDirectory()) continue;
    for (const entry of fs.readdirSync(path.join(runs, run.name), { withFileTypes: true }))
      if (entry.isDirectory() && entry.name.startsWith('v8-coverage-'))
        removeCoverage(path.join(runs, run.name, entry.name), removeDirectory);
  }
}

const LANE_RECORD = 'lanes.json';
const SHUTDOWN_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 };
// The lane processes this process started and has not seen close, by PID.
const liveLanes = new Map();
// Closing a lane frees a worker. Once shutdown takes its snapshot no worker may start more work.
let shutdown;

/** The root processes of one run folder's lanes with their start identities, until each lane closes. A record file
 * that cannot be parsed is logged and removed: the processes it named cannot be identified, so none is ended. */
function laneRecords(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  let records = null;
  try {
    records = JSON.parse(text);
  } catch {
    /* reported below as unreadable */
  }
  if (Array.isArray(records)) return records.filter((record) => Number.isInteger(record?.pid) && record.pid > 0);
  console.log(`[ci] Lane record ${file} is unreadable; the processes it named cannot be identified, so none is ended.`);
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* the next run reports it again */
  }
  return [];
}

/** Writes a run folder's lane records; an empty list removes the file. */
function writeLaneRecords(file, records) {
  if (records.length) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(records));
  } else fs.rmSync(file, { force: true });
}

function forgetLane(file, pid) {
  try {
    writeLaneRecords(
      file,
      laneRecords(file).filter((record) => record.pid !== pid),
    );
  } catch {
    /* A record that stays is dropped by the next run's reaper once its PID has ended or changed identity. */
  }
}

/** Tracks a lane at once, and records it when its start identity has been read. The read runs off the event loop; a
 * lane that closes before it resolves is not recorded, and a lane whose identity cannot be read is never recorded,
 * because a later run could only end it by PID alone. */
function trackLane(lane, child, closed) {
  const entry = { child, closed, file: lane.file, label: lane.label };
  liveLanes.set(child.pid, entry);
  Promise.resolve()
    .then(() => lane.identity(child.pid))
    .then((identity) => {
      if (liveLanes.get(child.pid) !== entry) return;
      if (identity === null) {
        console.log(
          `[ci] Lane "${lane.label}" is not recorded (its start identity cannot be read); a later run cannot end it.`,
        );
        return;
      }
      writeLaneRecords(lane.file, [...laneRecords(lane.file), { pid: child.pid, identity, label: lane.label }]);
    })
    .catch((error) => {
      console.log(
        `[ci] Lane "${lane.label}" is not recorded (${error.code ?? error.message}); a later run cannot end it.`,
      );
    });
}

function untrackLane(lane, pid) {
  liveLanes.delete(pid);
  forgetLane(lane.file, pid);
}

function spawnStepCommand(args, cwd, env, output, lane) {
  // On POSIX the lane leads its own process group, so one signal ends its whole tree. A terminal interrupt reaches
  // only the runner, which ends the lanes it started (endOnShutdown).
  const child = spawn(process.execPath, args, {
    cwd,
    env,
    stdio: ['ignore', output, output],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  const closed = new Promise((resolve) => child.once('close', (status, signal) => resolve(status ?? signal)));
  if (child.pid) trackLane(lane, child, closed);
  return new Promise((resolve, reject) => {
    child.once('error', () => {
      untrackLane(lane, child.pid);
      resolve('spawn error');
    });
    closed
      .then((code) => {
        untrackLane(lane, child.pid);
        resolve(code);
      })
      .catch(reject);
  });
}

/** Ends the tree of a lane process that this run did not start, known only by its PID. */
export function endLaneTree(pid) {
  return stopCodeAppDevServer({ pid, exitCode: null, signalCode: null }, exitedPromise(pid));
}

function exitedPromise(pid) {
  return new Promise((resolve) => {
    const poll = setInterval(() => {
      if (!isAlive(pid)) {
        clearInterval(poll);
        resolve();
      }
    }, 100);
    poll.unref();
  });
}

/** Ends the lane trees that an interrupted earlier run of this checkout left running. A record ends only while its PID
 * still has the start identity recorded for it; a PID that now belongs to something else is dropped, not signalled.
 * Lanes that this process still runs are left alone. */
export async function reapLanes(
  runs,
  {
    identityOf = processIdentity,
    stopTree = endLaneTree,
    endRecorded = endRecordedWindowsProcess,
    platform = process.platform,
  } = {},
) {
  for (const file of laneRecordFiles(runs))
    for (const record of laneRecords(file))
      await reapLane(file, record, { identityOf, stopTree, endRecorded, platform });
}

/** The lane record files of a runs folder: its own, and one per run folder. */
function laneRecordFiles(runs) {
  const files = [path.join(runs, LANE_RECORD)];
  for (const entry of fs.readdirSync(runs, { withFileTypes: true }))
    if (entry.isDirectory() && entry.name.startsWith('run-')) files.push(path.join(runs, entry.name, LANE_RECORD));
  return files;
}

/** Ends one recorded lane tree when its PID still has the recorded start identity. Any other record is dropped without
 * signalling its PID: a record without an identity, a root that has already ended (its descendants cannot be identified
 * from the record) and a PID that now has another start identity. */
async function reapLane(file, { pid, identity, label }, { identityOf, stopTree, endRecorded, platform }) {
  if (liveLanes.has(pid)) return;
  if (typeof identity !== 'string') {
    console.log(`[ci] lane record "${label}" (pid ${pid}) has no start identity; its process is not ended`);
    forgetLane(file, pid);
    return;
  }
  if (!isAlive(pid)) {
    console.log(
      `[ci] lane "${label}" (pid ${pid}) left by an earlier run has already ended; any descendants it left running cannot be identified from its record`,
    );
    forgetLane(file, pid);
    return;
  }
  if (platform === 'win32' && identityOf === processIdentity && stopTree === endLaneTree) {
    await reapWindowsLane(file, pid, identity, label, endRecorded);
    return;
  }
  if (identityOf(pid) !== identity) {
    console.log(`[ci] lane record "${label}" (pid ${pid}) names a process that has since changed; it is not ended`);
    forgetLane(file, pid);
    return;
  }
  try {
    await stopTree(pid);
    console.log(`[ci] ended lane "${label}" (pid ${pid}) left running by an earlier run`);
    forgetLane(file, pid);
  } catch (error) {
    console.log(
      `[ci] lane "${label}" (pid ${pid}) left running by an earlier run did not end (${error.message}); the next run retries it.`,
    );
  }
}

/** Windows marks a terminated process as exited before it closes the handles it held, such as a listening port. A lane
 * is therefore ended through its held process handle, which is signalled only once those handles are closed. */
async function reapWindowsLane(file, pid, identity, label, endRecorded) {
  const answer = await endRecorded(pid, identity, { tree: true });
  if (answer === 'ended' || answer === 'gone') {
    console.log(`[ci] ended lane "${label}" (pid ${pid}) left running by an earlier run`);
    forgetLane(file, pid);
  } else if (answer === 'other') {
    console.log(`[ci] lane record "${label}" (pid ${pid}) names a process that has since changed; it is not ended`);
    forgetLane(file, pid);
  } else {
    console.log(
      `[ci] lane "${label}" (pid ${pid}) left running by an earlier run did not end (${answer}); the next run retries it.`,
    );
  }
}

/** Ends every lane tree this process started and has not seen close. A tree that ends loses its record; one that does
 * not end keeps it, so the next run ends it. */
async function endLiveLanes() {
  const lanes = [...liveLanes];
  const results = await Promise.allSettled(lanes.map(([, { child, closed }]) => stopCodeAppDevServer(child, closed)));
  lanes.forEach(([pid, { file, label }], index) => {
    if (results[index].status === 'rejected') {
      console.log(
        `[ci] lane "${label}" (pid ${pid}) did not end (${results[index].reason.message}); the next run ends it`,
      );
      return;
    }
    liveLanes.delete(pid);
    forgetLane(file, pid);
  });
}

/** Until the returned function runs, SIGINT or SIGTERM ends this process's lane trees, then runs `release` (the
 * workspace lease) and exits with that signal's code. The first signal starts the stop; guardShutdownSignals absorbs
 * the signals that follow it. */
export function endOnShutdown(release) {
  const onSignal = (signal) => {
    if (shutdown) return;
    shutdown = guardShutdownSignals(async () => {
      await endLiveLanes();
      await release();
    })
      .catch((error) => console.log(`[ci] shutdown did not finish cleanly (${error.message})`))
      .finally(() => process.exit(SHUTDOWN_EXIT_CODES[signal]));
  };
  const listeners = Object.keys(SHUTDOWN_EXIT_CODES).map((signal) => [signal, () => onSignal(signal)]);
  for (const [signal, listener] of listeners) process.on(signal, listener);
  return () => {
    for (const [signal, listener] of listeners) process.off(signal, listener);
  };
}

function reportStepResult(step, code, start, log, parallel, failed, timings) {
  const elapsed = seconds(start);
  timings.push([step.label, elapsed]);
  if (code === 0) {
    console.log(`[ci] ✔ ${step.label} (${elapsed})`);
    return;
  }
  failed.push(step.label);
  if (parallel) reportStepLog(log);
  const fullLog = () => (parallel ? '; full log: ' + log : '');
  console.log(`[ci] ✖ ${step.label} failed (${code}) after ${elapsed}${fullLog()}`);
}

function reportStepLog(log) {
  try {
    console.log(fs.readFileSync(log, 'utf8').split('\n').slice(-200).join('\n'));
  } catch (error) {
    console.log(`[ci] Step log unavailable (${error.code}): ${log}`);
  }
}

export function checkedGitStatus(directory = root) {
  /* NOSONAR */ const status = spawnSync('git', ['--no-optional-locks', 'status', '--porcelain'], {
    cwd: directory,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (status.status !== 0)
    throw new Error('Cannot determine Git worktree status; refusing to qualify validation.', { cause: status.error });
  return status.stdout.trim();
}

export function validationTree({ allowStaged = false, directory = root } = {}) {
  const git = (args) =>
    spawnSync('git', ['--no-optional-locks', ...args], { cwd: directory, encoding: 'utf8', windowsHide: true }); // NOSONAR: fixed tool name resolved through PATH by developer tooling
  if (allowStaged) {
    const unstaged = git(['diff', '--no-ext-diff', '--quiet', '--']);
    const untracked = git(['ls-files', '--others', '--exclude-standard', '-z']);
    if (unstaged.status !== 0 || untracked.status !== 0 || untracked.stdout.length) return null;
    const tree = git(['write-tree']);
    return tree.status === 0 ? tree.stdout.trim() : null;
  }
  const status = git(['status', '--porcelain']);
  if (status.status !== 0 || status.stdout.trim()) return null;
  const tree = git(['rev-parse', 'HEAD^{tree}']);
  return tree.status === 0 ? tree.stdout.trim() : null;
}

function chromiumHeadlessExecutable() {
  try {
    const require = createRequire(path.join(root, 'package.json'));
    return (
      require('playwright-core/lib/coreBundle')
        .registry.registry.findExecutable('chromium-headless-shell')
        ?.executablePath() ?? null
    );
  } catch {
    return null; // Preparation installs the pinned registry and browser cache.
  }
}

/** Qualify receipts against the selected channel and both Chromium launch modes. */
export async function verificationBrowser({
  env = process.env,
  platform = process.platform,
  locate = browserExecutable,
  locateHeadless = chromiumHeadlessExecutable,
} = {}) {
  const channel = ciBrowser(env, platform);
  const located = await locate(channel, { env, platform });
  const fingerprint = (executable) => {
    const browser = executable && fs.existsSync(executable) ? fs.statSync(executable) : null;
    return browser ? `${fs.realpathSync(executable)}:${browser.size}:${browser.mtimeMs}` : null;
  };
  return {
    channel,
    executable: fingerprint(located.path),
    headlessShell: channel === 'chromium' ? fingerprint(await locateHeadless()) : null,
  };
}

async function verificationIdentity(allowStaged = false) {
  const tree = validationTree({ allowStaged });
  if (!tree) return null;
  const cli = npmCliPath();
  const npmVersion = spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8', windowsHide: true });
  if (npmVersion.status !== 0) return null;
  const require = createRequire(path.join(root, 'package.json'));
  try {
    require('playwright-core');
  } catch {
    return null; /* Preparation installs the locked package before validation. */
  }
  const selectedBrowser = await verificationBrowser();
  // Local validation runs every channel of this platform, so a changed Edge also requires a fresh pass.
  const localBrowsers = [];
  for (const channel of localBrowserChannels()) {
    let browser;
    try {
      browser = await verificationBrowser({ env: { ...process.env, PAQ_CI_BROWSER: channel } });
    } catch {
      browser = { channel, executable: null, headlessShell: null };
    }
    localBrowsers.push(`${browser.channel}:${browser.executable}:${browser.headlessShell}`);
  }
  const readPackageVersion = (file) => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')).version;
    } catch {
      return null;
    }
  };
  const sdk =
    process.env.PAQ_TEST_XRM_SDK ||
    path.join(root, '.paqvilo/ci/sdk-reference/reference/lib/net462/Microsoft.Xrm.Sdk.dll');
  const dotnet = spawnSync('dotnet', ['--version'], { encoding: 'utf8', windowsHide: true }); // NOSONAR: fixed tool name resolved through PATH by developer tooling
  return {
    tree,
    node: process.version,
    npm: npmVersion.stdout.trim(),
    platform: process.platform,
    arch: process.arch,
    nodeOptions: process.env.NODE_OPTIONS ?? '',
    playwright: require('playwright-core/package.json').version,
    browserChannel: selectedBrowser.channel,
    browserExecutable: selectedBrowser.executable,
    browserHeadlessShell: selectedBrowser.headlessShell,
    localBrowsers: localBrowsers.join('|'),
    tedious: readPackageVersion(path.join(root, 'mirage/test-sdk/tds/node_modules/tedious/package.json')),
    clrSdk: fs.existsSync(sdk) ? createHash('sha256').update(fs.readFileSync(sdk)).digest('hex') : null,
    dotnet: dotnet.status === 0 ? dotnet.stdout.trim() : null,
  };
}

function policyUnitFiles() {
  const { files, flags } = packageTests('', 'test');
  // Only flags that leave out no test: another one may run a part of the files.
  if (!flags.every((flag) => /^--test-(?:(?:concurrency|timeout)=\d+|reporter(?:-destination)?=\S+)$/.test(flag)))
    return [];
  return files.map((file) => file.replaceAll('\\', '/'));
}

function coversPolicyTests(pass, files = policyUnitFiles()) {
  return pass.lense && validationPolicyTests.length > 0 && validationPolicyTests.every((file) => files.includes(file));
}

export function matchingVerification(receipt, identity, scope, unitFiles) {
  // An explicit scoped pass also ran local CodeQL. Only the push may accept that extra work.
  const pass = { ...receipt?.scope };
  if (scope.localCodeql === false && pass.localCodeql === true) {
    pass.localCodeql = false;
    if (scope.policyTests && pass.policyOnly && coversPolicyTests(pass, unitFiles)) selectPolicyTests(pass);
  }
  // Once pushed, the same tree may have no remaining tests to repeat.
  if (scope.changedDigest === null && pass.changedDigest) pass.changedDigest = null;
  return Boolean(
    !scope.full &&
    identity &&
    receipt?.identity &&
    Object.entries(identity).every(([name, value]) => receipt.identity[name] === value) &&
    (receipt.full
      ? !scope.policyTests || coversPolicyTests(pass, unitFiles)
      : receipt.scope && isDeepStrictEqual(pass, scope)),
  );
}

export function consumeVerificationReceipt(file) {
  let receipt;
  try {
    receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    /* Missing or malformed evidence cannot qualify validation. */
  }
  // Any failed audit, preparation or suite run must revoke an earlier pass.
  fs.rmSync(file, { force: true });
  return receipt;
}

function saveVerificationReceipt(file, receipt) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(receipt, null, 2) + '\n');
}

function validateRunOptions(command, values) {
  if (values['pre-push'] && (command !== 'verify' || values.suite || values.unit || values.browser || values.prepared))
    throw new Error('--pre-push requires whole selected lanes on a clean worktree.');
  if (
    values.quality &&
    (command !== 'prepare' || values.suite || values.unit || values.browser || values.full || values.base)
  )
    throw new Error('--quality is a standalone preparation mode.');
  if (
    values.sdk &&
    (command !== 'prepare' ||
      values.suite !== 'mirage' ||
      !values.unit ||
      values.browser ||
      values.full ||
      values.quality ||
      values.base)
  )
    throw new Error('--sdk prepares full client gates; combine only with prepare --suite mirage --unit.');
  if (values.unit && values.browser)
    throw new Error('--unit and --browser are mutually exclusive. Omit both to run both.');
  if (values.full && (values.unit || values.browser))
    throw new Error('--full requires unit and browser validation; use --suite for a partial run.');
  if (values.full && values.suite) throw new Error('--full selects every suite and cannot be combined with --suite.');
  if (values.base && values.suite) throw new Error('--base cannot be combined with an explicit --suite.');
  if (values.shard !== undefined) validateShard(values);
}

function validateShard(values) {
  const [index, total] = values.shard.split('/').map(Number);
  if (
    !/^[1-9]\d*\/[1-9]\d*$/.test(values.shard) ||
    index > total ||
    !['lense', 'mirage'].includes(values.suite) ||
    !(values.unit || values.browser)
  )
    throw new Error('--shard <index>/<total> splits only --suite lense|mirage with --unit or --browser.');
}

function dispatchSpecialCommand(command, values) {
  if (command === 'sdk') return { handled: true, result: verifySdkGates() };
  if (command === 'sdk-prepare')
    return { handled: true, result: prepareLane('sdk', { unit: false, browser: false, sdk: true }) };
  if (command === 'browser') {
    installChromium();
    return { handled: true };
  }
  if (command === 'prepare') return { handled: true, result: prepareLane(...prepareSelection(values)) };
  return { handled: false };
}

// The suite and lane options `prepare` runs for its parsed arguments.
function prepareSelection(values) {
  return [
    values.quality ? 'quality' : (values.suite ?? 'all'),
    {
      browser: values.quality ? false : !values.unit,
      unit: values.quality ? false : !values.browser,
      sdk: values.sdk,
      shard: values.shard,
    },
  ];
}

/**
 * Which pinned fixture archives `prepare` downloads for the same arguments, decided by the same functions prepare
 * uses. CI writes the answer to the step outputs so a lane restores and saves only the fixture caches it uses.
 */
export function laneFixtures(args, platform = process.platform) {
  const values = parseRunArgs(args);
  validateRunOptions('prepare', values);
  const [suite, { unit, shard }] = prepareSelection(values);
  if (!PREPARE_SUITES.has(suite)) throw new Error(`Unknown CI suite: ${suite}`);
  return { ecosystem: needsEcosystem(suite, unit, shard), sdk_reference: requiresClrFixture(suite, platform) };
}

// One-line refusals for unknown, valueless and repeated options (`--suite` given twice must not pick one silently).
function parseRunArgs(args) {
  return parseOptions({
    args,
    options: {
      full: { type: 'boolean' },
      'pre-push': { type: 'boolean' },
      suite: { type: 'string' },
      base: { type: 'string' },
      browser: { type: 'boolean' },
      unit: { type: 'boolean' },
      prepared: { type: 'boolean' },
      quality: { type: 'boolean' },
      sdk: { type: 'boolean' },
      shard: { type: 'string' },
    },
    strict: true,
  }).values;
}

function selectPolicyTests(scope) {
  scope.lense = scope.mirage = scope.examples = scope.smoke = scope.sdk = false;
  scope.policyTests = true;
}

function verificationBase(revisionRoot, base, full) {
  const comparisonBase = classificationBase(revisionRoot, base, 'HEAD');
  // Full local runs still need a range for test kinds and Sonar. Check before preparation and CodeQL.
  if (!comparisonBase && (!full || process.env.GITHUB_ACTIONS !== 'true')) {
    const hint =
      base === 'origin/main'
        ? ' If origin has main, run git fetch origin refs/heads/main:refs/remotes/origin/main.'
        : '';
    throw new Error(
      `Cannot compare ${base} with HEAD.${hint} Ensure shared history or supply an existing --base for manual validation.`,
    );
  }
  return comparisonBase;
}

export function selectVerificationScope(suite, full, values, revisionRoot = root) {
  if (suite) {
    if (!['lense', 'mirage', 'examples'].includes(suite)) throw new Error(`Unknown CI suite: ${suite}`);
    return { scope: { [suite]: true }, changed: [] };
  }
  const base = values.base ?? 'origin/main';
  const comparisonBase = verificationBase(revisionRoot, base, full);
  if (full) {
    const scope = classifyChanges([], { full: true });
    // Test kinds compare committed HEAD. A fully staged pass must recheck the range after commit.
    if (!checkedGitStatus(revisionRoot)) scope.comparisonBase = comparisonBase;
    return { scope, changed: [] };
  }
  const diff = spawnSync(
    'git', // NOSONAR: fixed tool name resolved through PATH by developer tooling
    ['--no-optional-locks', 'diff', '--name-only', '--no-renames', '-z', comparisonBase, 'HEAD', '--'],
    {
      cwd: revisionRoot,
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  if (diff.status !== 0) throw new Error(`Cannot compare ${base} with HEAD. Check git diff ${comparisonBase} HEAD.`);
  if (checkedGitStatus(revisionRoot))
    throw new Error('Scoped pre-push validation requires a clean checkout; commit changes or use --full.');
  const scope = classifyChanges(diff.stdout.split('\0').filter(Boolean), {
    revisionRoot,
    base: comparisonBase,
    head: 'HEAD',
  });
  // Hosted Security owns the three-language scan on every PR. Keep the explicit local equivalent.
  if (values['pre-push']) {
    scope.localCodeql = false;
    // Local contract tests cover policy changes; hosted CI still exercises each applicable lane.
    if (scope.policyOnly) selectPolicyTests(scope);
  }
  const changed = scope.lense || scope.mirage ? unpushedFiles(revisionRoot) : [];
  scope.comparisonBase = comparisonBase;
  scope.repeat = validationRepeat();
  scope.changedDigest = repeatDigest(scope, changed);
  return { scope, changed };
}

// A full receipt covers the suite commands. Rebuild just the changed-test commands with the same flags and coverage.
function repeatSteps(suites, changed, repeat) {
  const steps = [];
  for (const suite of ['mirage', 'lense'].filter((name) => suites.includes(name)))
    appendSuiteSteps(steps, suite, { unit: true, channels: ['chromium'], changed, repeat, coverage: true });
  return steps.filter((step) => step.commands.length);
}

function repeatDigest(scope, changed) {
  if (!scope.repeat || !changed.length) return null;
  const steps = repeatSteps(suitesForScope(scope), changed, 1);
  return steps.length ? createHash('sha256').update(JSON.stringify(steps)).digest('hex') : null;
}

function runOnlineChecks() {
  npmScript('audit:dependencies');
  npm(['audit', 'signatures']);
  npm(['audit', 'signatures', '--prefix', 'mirage']);
  npm(['audit', 'signatures', '--prefix', 'examples/implicit-grant/functions']);
}

function canReuseVerification({ full, unit, browser, ready, fixturesReady, receipt, identity, scope }) {
  return (
    !full &&
    process.env.GITHUB_ACTIONS !== 'true' &&
    unit &&
    browser &&
    ready &&
    fixturesReady &&
    matchingVerification(receipt, identity, scope)
  );
}

async function recheckReceipt(receipt, scope, suites, changed) {
  if (!matchingVerification(receipt, await verificationIdentity(), scope))
    throw new Error('Source, toolchain or fixtures changed during dependency audits; rerun validation.');
  if (!receipt.full) return;
  const needsRange = receipt.scope?.comparisonBase !== scope.comparisonBase;
  const needsRepeats =
    scope.changedDigest && (receipt.repeated !== scope.changedDigest || receipt.repeat !== scope.repeat);
  if (!needsRange && !needsRepeats) return;
  // A full run covers every suite, but these checks depend on the PR range.
  if (needsRange) {
    execute(process.execPath, ['scripts/check-test-tags.mjs', '--base', scope.comparisonBase]);
    if (scope.sonar) execute(process.execPath, ['scripts/sonar-rules.mjs', '--base', scope.comparisonBase]);
  }
  if (needsRepeats) {
    prepareLocalEnvironment(suites, { unit: true, browser: true });
    await runSteps(repeatSteps(suites, changed, scope.repeat), validationJobs());
    receipt.repeated = scope.changedDigest;
    receipt.repeat = scope.repeat;
  }
  if (!matchingVerification(receipt, await verificationIdentity(), scope))
    throw new Error('Source, toolchain or fixtures changed during range checks; rerun validation.');
}

async function verificationPreflight({
  scope,
  suites,
  changed,
  full,
  unit,
  browser,
  shard,
  receipt,
  identity,
  receiptFile,
}) {
  let securityChecked = false;
  const ready = dependencyReadiness(root).ready;
  const fixturesReady = await verificationFixturesReady(scope, suites, {
    unit,
    browser,
    shard,
  });
  if (scope.dependencies && ready && fixturesReady) {
    runOnlineChecks();
    securityChecked = true;
  }
  if (canReuseVerification({ full, unit, browser, ready, fixturesReady, receipt, identity, scope })) {
    await recheckReceipt(receipt, scope, suites, changed);
    saveVerificationReceipt(receiptFile, receipt);
    const kind = receipt.full ? 'full' : 'scoped';
    const audits = securityChecked ? ' after refreshing dependency audits/signatures' : '';
    console.log(
      `Verification receipt reused ${kind} deterministic validation for the identical source tree ${identity.tree}, toolchain and fixtures${audits}.`,
    );
    return { reused: true, securityChecked };
  }
  return { reused: false, securityChecked };
}

function prepareVerification({ values, suites, scope, browser, unit, shard }) {
  if (values.prepared || !(suites.length || scope.quality)) return { shouldPrepare: false };
  let lane;
  if (suites.length === 0) lane = 'quality';
  else if (suites.length === 1) lane = suites[0];
  else lane = 'all';
  return {
    shouldPrepare: true,
    result: prepareLane(lane, {
      browser: Boolean((suites.length && browser) || scope.smoke),
      unit,
      quality: Boolean(scope.quality),
      shard,
      sdk: fullSdkGate(scope),
    }),
  };
}

function prepareLocalEnvironment(suites, { unit, browser, shard }) {
  // Repeated changed tests run outside their lane process, so this process carries the lane fixture settings.
  for (const selected of suites) requireFixtures(selected, { unit, browser, shard });
  const temporary = runnerTemporaryDirectory();
  if (temporary) {
    process.env.TEMP = process.env.TMP = temporary; // NOSONAR: process temp directory override for tooling
    console.log(`[ci] Temporary files use ${temporary}, as hosted Windows runners use an 8.3 TEMP alias.`);
  }
}

function runVerificationLanes({ suites, scope, changed, unit, browser, shard, securityChecked, base }) {
  if (scope.dependencies && !securityChecked) runOnlineChecks();
  prepareLocalEnvironment(suites, { unit, browser, shard });
  if (scope.smoke) assertOwnedCiState(root, 'npm-cache-smoke');
  return runSteps(
    validationSteps(scope, suites, {
      unit,
      browser,
      changed,
      repeat: scope.repeat ?? validationRepeat(),
      base: scope.comparisonBase ?? base,
    }),
    validationJobs(),
  );
}

async function completeVerification({ unit, browser, full, scope, baselineIdentity, receiptFile }) {
  const completedIdentity = await verificationIdentity(Boolean(full));
  if (JSON.stringify(baselineIdentity) !== JSON.stringify(completedIdentity))
    throw new Error('Source, toolchain or fixtures changed during validation; review the tree and rerun.');
  if (unit && browser && baselineIdentity && completedIdentity && process.env.GITHUB_ACTIONS !== 'true') {
    saveVerificationReceipt(receiptFile, {
      identity: completedIdentity,
      scope,
      full: Boolean(scope.full),
      completedAt: new Date().toISOString(),
    });
  }
  console.log('Selected CI validation completed without errors.');
}

async function runVerification({ values, suite, full, unit, browser, scope, suites, changed, receipt, receiptFile }) {
  console.log(
    `CI selection: ${JSON.stringify({ ...scope, suites, node: process.version, platform: process.platform, availableParallelism: availableParallelism(), totalMemoryMiB: Math.floor(totalmem() / 1024 / 1024) })}`,
  );
  // A single lane can neither reuse nor issue a receipt. It still acquires the lease, revokes
  // previous evidence, prepares unless requested otherwise and checks its fixtures in verifyLane.
  if (suite) {
    ciBrowser();
    if (!values.prepared) await prepareLane(suite, { browser, unit, shard: values.shard });
    verifyLane(suite, { unit, browser, shard: values.shard });
    console.log('Selected CI validation completed without errors.');
    return;
  }
  const startingTree = validationTree({ allowStaged: Boolean(full) });
  if (!startingTree)
    throw new Error(
      'Validation requires worktree files to match the index and no untracked files; stage the full tree for --full, or commit before scoped validation.',
    );
  const identity = receipt && !full && process.env.GITHUB_ACTIONS !== 'true' ? await verificationIdentity() : null;
  const preflight = await verificationPreflight({
    scope,
    suites,
    changed,
    full,
    unit,
    browser,
    shard: values.shard,
    receipt,
    identity,
    receiptFile,
  });
  if (preflight.reused) return;
  const preparation = prepareVerification({ values, suites, scope, browser, unit, shard: values.shard });
  if (preparation.shouldPrepare) await preparation.result;
  const baselineIdentity = await verificationIdentity(Boolean(full));
  if (baselineIdentity?.tree !== startingTree)
    throw new Error('Source or toolchain changed during preparation; review the staged tree and rerun validation.');
  await runVerificationLanes({
    suites,
    scope,
    changed,
    unit,
    browser,
    shard: values.shard,
    securityChecked: preflight.securityChecked,
    base: values.base,
  });
  await completeVerification({ unit, browser, full, scope, baselineIdentity, receiptFile });
}

async function runMain() {
  const [command, ...args] = process.argv.slice(2);
  const receiptFile = path.join(assertOwnedCiState(root, 'runs'), 'verification.json');
  const receipt = ['verify', 'sdk'].includes(command) ? consumeVerificationReceipt(receiptFile) : undefined;
  const values = parseRunArgs(args);
  validateRunOptions(command, values);
  if (['sdk', 'sdk-prepare', 'browser'].includes(command) && Object.values(values).some(Boolean)) {
    if (command === 'sdk') throw new Error('The SDK gate command takes no options.');
    if (command === 'sdk-prepare') throw new Error('SDK preparation takes no options.');
    throw new Error('The browser installation command takes no options.');
  }
  const special = dispatchSpecialCommand(command, values);
  if (special.handled) return special.result;
  const full = values.full;
  const suite = values.suite;
  const browser = !values.unit;
  const unit = !values.browser;
  const selected = selectVerificationScope(suite, full, values);
  const { scope, changed } = selected;
  const suites = suitesForScope(scope);
  await runVerification({ values, suite, full, unit, browser, scope, suites, changed, receipt, receiptFile });
}
const CI_COMMANDS = ['prepare', 'verify', 'fixtures', 'sdk', 'sdk-prepare', 'browser'];
export const CI_USAGE = `Usage: node scripts/ci.mjs <command> [options]
Commands:
  verify        run the suites a change touches against --base (default origin/main), preparing them first
  prepare       install dependencies, fixtures and browsers for a suite or lane
  fixtures      print which fixture caches prepare uses for the same options (key=value lines)
  sdk           run the SDK client gates prepared by sdk-prepare (takes no options)
  sdk-prepare   prepare the SDK client gates (takes no options)
  browser       install the pinned Chromium (takes no options)
Options for verify, prepare and fixtures:
  --suite <name>         lense, mirage or examples
  --unit | --browser     only the unit or only the browser lane (omit both to run both)
  --shard <i>/<n>        one shard of --suite lense|mirage with --unit or --browser
Options for verify:
  --full                 every suite, unit and browser lanes (npm run validate)
  --base <ref>           compare HEAD with <ref> to select suites (not with --suite)
  --prepared             skip preparation that an earlier prepare completed
  --pre-push             leave CodeQL to hosted Security for a scoped Git push
Options for prepare and fixtures:
  --quality              the standalone quality lane
  --sdk                  also prepare the full SDK client gates (only with --suite mirage --unit)
  --help                 print this help
See CONTRIBUTING.md.`;

// Help and an unknown command are answered before the workspace lease or any installation.
function helpRequested(command, args) {
  if ([command, ...args].some((arg) => ['--help', '-h'].includes(arg))) return true;
  if (!CI_COMMANDS.includes(command)) {
    const problem = command ? 'Unknown command ' + command : 'No command given';
    throw new Error(`${problem}; use ${CI_COMMANDS.join(', ')} (see --help).`);
  }
  // Option errors stay with the command: an invalid verify still revokes an earlier receipt first.
  return false;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (helpRequested(command, args)) {
    console.log(CI_USAGE);
    return;
  }
  // Read-only: answers without the workspace lease, before any dependency is installed.
  if (command === 'fixtures') {
    const lines = Object.entries({ ...laneFixtures(args), ...fixtureCacheKeys() })
      .map(([name, value]) => `${name}=${value}\n`)
      .join('');
    process.stdout.write(lines);
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, lines);
    return;
  }
  const inherit =
    command === 'sdk' || (command === 'verify' && args.includes('--prepared') && !args.includes('--full'));
  const acquired = await acquireCiWorkspaceLease(root, process.env, { inherit });
  // The lease is released once, by whichever ends the run: the normal return or a shutdown signal.
  let ended;
  const endLease = () => (ended ??= acquired());
  const stopShutdown = endOnShutdown(endLease);
  let failure;
  try {
    await runMain();
  } catch (error) {
    failure = error;
  }
  // An interrupted scheduler can return while other lane trees are still closing. Only shutdown releases the lease then.
  if (shutdown) return shutdown;
  stopShutdown();
  try {
    await endLease();
  } catch (error) {
    if (failure)
      throw new AggregateError([failure, error], `${failure.message}; workspace cleanup failed: ${error.message}`, {
        cause: error,
      });
    throw error;
  }
  if (failure) throw failure;
}
if (isEntryPoint(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
