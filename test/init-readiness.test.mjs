// @test-kind contract: public init --ready composes sites and layouts, and readiness rejects empty exports and component folders.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import childProcess, { spawnSync, execFile } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { checkProject, inspectProjectAdoption, inspectProjectPaths, scaffoldMarkers } from '../lense/project-check.mjs';
import { readyProject } from '../lense/project-readiness.mjs';
import { developmentScript, developmentWorkflows } from '../lense/project-workflows.mjs';
import { withProcessSlot } from '../mirage/test/process-slots.mjs';
import { tempDir } from './fixture.mjs';
import { ownedChildren } from './helpers/owned-children.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';

const CLI_HANG_GUARD_MS = 170_000; // hang guard only: a blocked synchronous child cannot be ended by the test runner

const cli = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_') && !key.startsWith('GIT_')),
);
// Asynchronous so that independent invocations of one test run concurrently.
const children = ownedChildren();
const run = (directory, ...args) =>
  withProcessSlot(
    () =>
      new Promise((resolve) =>
        children.own(
          execFile(
            process.execPath,
            [cli, 'init', directory, ...args],
            { env, encoding: 'utf8', windowsHide: true },
            (error, stdout, stderr) =>
              resolve({ status: error ? (typeof error.code === 'number' ? error.code : null) : 0, stdout, stderr }),
          ),
        ),
      ),
  );
const secret = 'INVENTED_PROFILE_VALUE_MUST_NOT_APPEAR';
const write = async (directory, file, body) => {
  await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true });
  await fs.writeFile(path.join(directory, file), body);
};
const configFile = 'paqvilo.config.json';
async function fixture(t) {
  const directory = await tempDir('paqvilo-ready-');
  t.after(() => children.end());
  t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const config = {
    sourceRoot: './sources',
    defaultSite: 'classic',
    defaults: { scope: 'all', markup: { enabled: false }, mirage: { port: 0, solutionRoots: ['solution'] } },
    sites: Object.fromEntries(
      ['classic', 'enhanced'].map((site) => [
        site,
        {
          source: site,
          environments: { dev: 'http://127.0.0.1:1' },
          mirage: {
            dataPacks: [{ id: 'throwing', module: './pack.mjs' }],
            deploymentProfiles: {
              default: 'local',
              profiles: {
                local: { environmentVariables: './local.json' },
                other: { environmentVariables: './other.json' },
              },
            },
          },
        },
      ]),
    ),
  };
  const scripts = {
    'check:setup': 'paqvilo doctor --setup',
    'check:scaffold': 'paqvilo init --check',
    'check:project': 'paqvilo init --ready',
    configure: 'paqvilo setup',
    validate: 'node --test',
    'validate:configured': 'npm run check:project && npm run validate',
    ...Object.fromEntries(
      Object.entries(developmentWorkflows({ sites: ['classic', 'enhanced'], config: './' + configFile })).map(
        ([name, workflow]) => [name, developmentScript(name, workflow)],
      ),
    ),
  };
  await write(
    directory,
    'package.json',
    JSON.stringify({ private: true, type: 'module', scripts, devDependencies: { paqvilo: '^0.9.6' } }),
  );
  await write(directory, '.gitignore', '.paqvilo/\nnode_modules/\n.env*\n!.env.example\npaqvilo.config.local.yml\n');
  await write(directory, configFile, JSON.stringify(config));
  await write(directory, 'pack.mjs', "throw new Error('PACK_MUST_NOT_EXECUTE');\n");
  for (const name of ['local', 'other'])
    await write(
      directory,
      `${name}.json`,
      JSON.stringify({ EnvironmentVariables: [{ SchemaName: 'sample_endpoint', Value: secret }] }),
    );
  await write(directory, 'sources/classic/website.yml', 'adx_websiteid: fixture\nadx_name: Fixture');
  await write(
    directory,
    'sources/classic/web-pages/home/Home.webpage.yml',
    'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /',
  );
  await write(
    directory,
    'sources/enhanced/powerpagecomponents/home/powerpagecomponent.xml',
    '<powerpagecomponent powerpagecomponentid="home"><content>{"isroot":true,"partialurl":"/"}</content><name>Home</name><powerpagecomponenttype>2</powerpagecomponenttype></powerpagecomponent>',
  );
  await write(
    directory,
    'sources/solution/Other/Solution.xml',
    '<ImportExportXml><SolutionManifest><UniqueName>Fixture</UniqueName></SolutionManifest></ImportExportXml>',
  );
  const save = () => write(directory, configFile, JSON.stringify(config));
  return { directory, config, save };
}
const check = (directory, ...args) => run(directory, '--ready', '--config', configFile, '--json', ...args);

test('standalone sites in a mixed catalogue require their Solutions and packs but no portal export', async (t) => {
  const { directory, config, save } = await fixture(t);
  config.sites.enhanced = {
    mirage: {
      runtime: { kind: 'model-driven' },
      dataPacks: [{ id: 'throwing', module: './pack.mjs' }],
    },
  };
  await save();
  const options = { config: configFile, processEnv: {} };
  const ready = await readyProject(directory, options);
  assert.equal(ready.ok, true, JSON.stringify(ready));
  assert.deepEqual(
    ready.paths.sites.map((site) => site.runtime ?? site.dialect),
    ['standard-yaml', 'model-driven'],
  );
  assert.equal(ready.doctor.sites[1].sourcesReady, true);
  config.sites.enhanced.mirage.solutionRoots = ['missing'];
  config.sites.enhanced.mirage.dataPacks[0].module = './missing.mjs';
  await save();
  assert.deepEqual(
    checkProject(directory, options).todo.map((item) => item.kind),
    ['missing-source', 'missing-pack'],
  );
  const broken = await readyProject(directory, options);
  assert.equal(broken.ok, false);
  assert.deepEqual(
    broken.paths.diagnostics.map((item) => [item.site, item.code]),
    [
      ['enhanced', 'SOLUTION_LAYOUT_MISSING'],
      ['enhanced', 'PACK_MODULE_MISSING'],
    ],
  );
  assert.equal(broken.doctor.sites[0].ready, true);
  assert.equal(broken.doctor.sites[1].ready, false);
});

test('readiness accepts a Solution root of loose metadata, as setup and Mirage do', async (t) => {
  const { directory } = await fixture(t);
  await fs.rm(path.join(directory, 'sources/solution/Other'), { recursive: true });
  await write(
    directory,
    'sources/solution/Entities/sample_item/Entity.xml',
    '<Entity><Name>sample_item</Name><EntityInfo><entity Name="sample_item"/></EntityInfo></Entity>',
  );
  const ready = await readyProject(directory, { config: configFile, processEnv: {} });
  assert.equal(ready.ok, true, JSON.stringify(ready.paths.diagnostics));
});

test('the project check warns about a local resource file that does not exist', async (t) => {
  const { directory, config, save } = await fixture(t);
  const site = Object.keys(config.sites)[0];
  await fs.writeFile(path.join(directory, 'present.js'), 'window.present = 1;');
  config.sites[site].mirage = {
    ...config.sites[site].mirage,
    localResources: [
      { url: 'https://cdn.contoso.test/present.js', file: './present.js' },
      { url: 'https://cdn.contoso.test/absent.js', file: './absent.js' },
      { standIn: 'telemetry' },
    ],
  };
  await save();
  const options = { config: configFile, processEnv: {} };
  const checked = checkProject(directory, options);
  const found = checked.todo.filter((item) => item.kind === 'missing-local-resource');
  assert.equal(found.length, 1, JSON.stringify(checked.todo));
  assert.equal(found[0].line > 0, true, 'the finding names its line');
  assert.equal(found[0].severity, 'warning');
  assert.match(found[0].text, /^sites\.classic\.mirage\.localResources: .*absent\.js$/);
  await write(directory, 'absent.js', '');
  assert.ok(checkProject(directory, options).todo.every((item) => item.kind !== 'missing-local-resource'));
});

test('public init --ready composes all sites and classic/enhanced layouts without executing packs or disclosing profile values', async (t) => {
  const { directory } = await fixture(t);
  const result = await check(directory);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.offline, true);
  assert.equal(report.ok, true);
  assert.deepEqual(
    report.paths.sites.map((site) => site.dialect),
    ['standard-yaml', 'enhanced-solution'],
  );
  assert.deepEqual(
    report.doctor.sites.map((site) => site.site),
    ['classic', 'enhanced'],
  );
  assert.ok(
    report.doctor.sites.every((site) => site.profiles.length === 2 && site.profiles.every((profile) => profile.valid)),
  );
  assert.doesNotMatch(
    result.stdout + result.stderr,
    new RegExp(`${secret}|PACK_MUST_NOT_EXECUTE|127\\.0\\.0\\.1:1|EnvironmentVariables|observed`),
  );
});

test('completion permits an empty export while readiness rejects it and an empty enhanced component folder', async (t) => {
  const { directory } = await fixture(t);
  await fs.rm(path.join(directory, 'sources/classic'), { recursive: true });
  await fs.mkdir(path.join(directory, 'sources/classic'));
  await fs.rm(path.join(directory, 'sources/enhanced/powerpagecomponents/home'), { recursive: true });
  assert.equal(checkProject(directory, { config: configFile, processEnv: {} }).ok, true);
  const result = await check(directory),
    report = JSON.parse(result.stdout);
  assert.equal(result.status, 1);
  assert.equal(report.completion.ok, true);
  assert.ok(
    report.paths.diagnostics.some((item) => item.site === 'classic' && item.code === 'PORTAL_LAYOUT_UNSUPPORTED'),
  );
  assert.ok(
    report.doctor.sites.some(
      (site) => site.site === 'enhanced' && site.diagnostics.some((item) => item.code === 'PORTAL_PAGES_MISSING'),
    ),
  );
});

test('all mapped profile files including nonselected files, empty Solution roots and pack paths gate readiness', async (t) => {
  const { directory } = await fixture(t);
  await fs.rm(path.join(directory, 'other.json'));
  await fs.rm(path.join(directory, 'pack.mjs'));
  await fs.rm(path.join(directory, 'sources/solution/Other'), { recursive: true });
  const result = await check(directory),
    report = JSON.parse(result.stdout);
  assert.equal(result.status, 1);
  for (const site of ['classic', 'enhanced'])
    for (const code of ['PROFILE_FILE_MISSING', 'PACK_MODULE_MISSING', 'SOLUTION_LAYOUT_MISSING'])
      assert.ok(
        report.paths.diagnostics.some((item) => item.site === site && item.code === code),
        `${site}: ${code}`,
      );
  assert.ok(
    report.paths.diagnostics
      .filter((item) => item.code === 'PROFILE_FILE_MISSING')
      .every((item) => item.profile === 'other'),
  );
});

test('nonselected invalid profile gates project readiness while preserving the existing doctor verdict and parser privacy', async (t) => {
  const { directory } = await fixture(t);
  await write(directory, 'other.json', `{"credential":"${secret}",}`);
  const result = await check(directory),
    report = JSON.parse(result.stdout);
  assert.equal(result.status, 1);
  assert.equal(report.paths.ok, true);
  assert.equal(report.doctor.ok, false);
  assert.ok(
    report.doctor.sites.every((site) =>
      site.profiles.some((profile) => profile.id === 'other' && profile.code === 'PROFILE_INVALID'),
    ),
  );
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(secret + '|credential'));
  const doctor = spawnSync(
    process.execPath,
    [cli, 'lense', 'doctor', '--config', path.join(directory, configFile), '--all', '--mirage', '--json'],
    { env, encoding: 'utf8', windowsHide: true, timeout: CLI_HANG_GUARD_MS },
  );
  assert.equal(doctor.status, 0, doctor.stderr);
  assert.equal(
    JSON.parse(doctor.stdout).ready,
    true,
    'the existing doctor verdict gates only the selected default profile',
  );
});

test('adoption diagnoses missing wiring read-only and leaves unrelated existing manifests/config/ignores unchanged on repeated calls', async (t) => {
  const { directory } = await fixture(t);
  const custom = {
    private: true,
    scripts: { build: 'echo keep', dev: 'node custom.mjs --token PRIVATE_SCRIPT_VALUE' },
    dependencies: { unrelated: '1.2.3' },
  };
  await write(directory, 'package.json', JSON.stringify(custom));
  await write(directory, '.gitignore', 'custom-output/\n');
  const files = ['package.json', configFile, '.gitignore', 'pack.mjs'];
  const before = await Promise.all(files.map((file) => fs.readFile(path.join(directory, file))));
  const assertMissingWiring = (report) => {
    assert.equal(report.adoption.ok, false);
    for (const code of [
      'PAQVILO_DEPENDENCY_MISSING',
      'PROJECT_SCRIPT_MISSING',
      'PRIVATE_IGNORE_REVIEW',
      'DEVELOPMENT_SCRIPT_DRIFT',
    ])
      assert.ok(report.adoption.diagnostics.some((item) => item.code === code));
    assert.ok(report.adoption.diagnostics.some((item) => item.script === 'dev' && item.requiresReview));
  };
  // The first check runs the command line; the second asks the same readiness question in-process, which starts no
  // second process and reports the same verdict the command maps to exit status 1.
  {
    const result = await check(directory),
      report = JSON.parse(result.stdout);
    assert.equal(result.status, 1);
    assertMissingWiring(report);
    assert.doesNotMatch(result.stdout, /PRIVATE_SCRIPT_VALUE/);
  }
  {
    const report = await readyProject(directory, { config: configFile, processEnv: {} });
    assert.equal(report.ok, false);
    assertMissingWiring(report);
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_SCRIPT_VALUE/);
  }
  for (const [index, file] of files.entries())
    assert.deepEqual(await fs.readFile(path.join(directory, file)), before[index], file);
});

test('a package.json with a byte order mark gives the same adoption report as without', async (t) => {
  const { directory } = await fixture(t);
  const body = JSON.stringify({ name: 'invented', private: true, scripts: { build: 'echo keep' } });
  await write(directory, 'package.json', body);
  const plain = inspectProjectAdoption(directory, { config: configFile, processEnv: {} });
  assert.equal(
    plain.diagnostics.some((item) => item.code === 'PACKAGE_MANIFEST_INVALID'),
    false,
  );
  await write(directory, 'package.json', '\uFEFF' + body);
  assert.deepEqual(inspectProjectAdoption(directory, { config: configFile, processEnv: {} }), plain);
});

test('custom development scripts remain advisory when required wiring is present', async (t) => {
  const { directory } = await fixture(t);
  const manifest = JSON.parse(await fs.readFile(path.join(directory, 'package.json'), 'utf8'));
  manifest.scripts.dev = 'node custom.mjs';
  await write(directory, 'package.json', JSON.stringify(manifest));
  const adoption = inspectProjectAdoption(directory, { config: configFile, processEnv: {} });
  assert.equal(adoption.ok, true);
  assert.ok(
    adoption.diagnostics.some((item) => item.script === 'dev' && item.severity === 'warning' && item.requiresReview),
  );
});

// @test-kind security: adoption flags unignored private paths without reading private files
test('adoption detects effective private-path unignore rules without creating or reading private files', async (t) => {
  const { directory } = await fixture(t);
  assert.equal(
    inspectProjectAdoption(directory, { config: configFile, processEnv: {} }).ok,
    true,
    'a valid starter works before Git initialization',
  );
  const git = spawnSync('git', ['-C', directory, 'init', '-q'], {
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: CLI_HANG_GUARD_MS,
  });
  assert.equal(git.status, 0, git.stderr);
  assert.equal(inspectProjectAdoption(directory, { config: configFile, processEnv: {} }).ok, true);
  await fs.appendFile(path.join(directory, '.gitignore'), '!.paqvilo/\n!.env\n!paqvilo.config.local.yml\n');
  const ignored = spawnSync('git', ['-C', directory, 'check-ignore', '--no-index', '--stdin'], {
    input: '.paqvilo/fixture\n.env\npaqvilo.config.local.yml\n',
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: CLI_HANG_GUARD_MS,
  });
  assert.equal(ignored.status, 1, 'Git confirms each overridden private path is unignored');
  const adoption = inspectProjectAdoption(directory, { config: configFile, processEnv: {} });
  assert.equal(adoption.ok, false);
  for (const name of ['.paqvilo', '.env', 'paqvilo.config.local.yml'])
    assert.ok(
      adoption.diagnostics.some((item) => item.code === 'PRIVATE_IGNORE_REVIEW' && item.action.includes(name)),
      name,
    );
  for (const name of ['.paqvilo', '.env', '.env.local', 'paqvilo.config.local.yml', 'node_modules'])
    await assert.rejects(fs.access(path.join(directory, name)), { code: 'ENOENT' });
  await fs.rm(path.join(directory, '.git'), { recursive: true });
  assert.equal(
    inspectProjectAdoption(directory, { config: configFile, processEnv: {} }).ok,
    false,
    'outside Git, custom exceptions require review rather than a false ready verdict',
  );
});

// @test-kind security: a Git check that gave no answer is reported, never read as a folder outside Git
test('completion and adoption report a Git command that gave no answer instead of reading it as no repository', async (t) => {
  const { directory } = await fixture(t);
  const original = childProcess.spawnSync;
  let failure;
  // The product imports spawnSync by name; syncBuiltinESMExports carries the replacement to that binding.
  const replaced = t.mock.method(childProcess, 'spawnSync', (command, ...rest) =>
    command === 'git'
      ? { status: null, signal: failure.signal ?? null, error: failure.error, stdout: '' }
      : original(command, ...rest),
  );
  syncBuiltinESMExports();
  t.after(() => {
    replaced.mock.restore();
    syncBuiltinESMExports();
  });
  // Killed at its hang guard, and not started at all.
  for (failure of [
    { signal: 'SIGTERM', error: Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' }) },
    { error: Object.assign(new Error('spawnSync git ENOENT'), { code: 'ENOENT' }) },
  ]) {
    assert.throws(() => scaffoldMarkers(directory), /Git did not answer which project files to check/);
    const adoption = inspectProjectAdoption(directory, { config: configFile, processEnv: {} });
    assert.equal(adoption.ok, false);
    assert.ok(
      adoption.diagnostics.some(
        (item) => item.code === 'PRIVATE_IGNORE_REVIEW' && /Git did not answer the ignore check/.test(item.action),
      ),
      JSON.stringify(adoption.diagnostics),
    );
  }
});

test('a Git command that exited has answered, also when writing its input failed', async (t) => {
  const { directory } = await fixture(t);
  const original = childProcess.spawnSync;
  // Outside a repository Git exits at once with 128; the write of the probe list to its closed input then fails.
  const replaced = t.mock.method(childProcess, 'spawnSync', (command, ...rest) =>
    command === 'git'
      ? {
          status: 128,
          signal: null,
          error: Object.assign(new Error('spawnSync git EPIPE'), { code: 'EPIPE' }),
          stdout: '',
          stderr: 'fatal: not a git repository',
        }
      : original(command, ...rest),
  );
  syncBuiltinESMExports();
  t.after(() => {
    replaced.mock.restore();
    syncBuiltinESMExports();
  });
  const adoption = inspectProjectAdoption(directory, { config: configFile, processEnv: {} });
  assert.deepEqual(
    adoption.diagnostics.filter((item) => /Git did not answer/.test(item.action ?? '')),
    [],
  );
  assert.doesNotThrow(() => scaffoldMarkers(directory));
});

test('targeted private exceptions require review even when representative Git probes remain excluded', async (t) => {
  const { directory } = await fixture(t);
  const git = spawnSync('git', ['-C', directory, 'init', '-q'], {
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: CLI_HANG_GUARD_MS,
  });
  assert.equal(git.status, 0, git.stderr);
  await fs.appendFile(path.join(directory, '.gitignore'), '!.paqvilo/\n.paqvilo/*\n!.paqvilo/private-discovery.json\n');
  const inspect = (input) =>
    spawnSync('git', ['-C', directory, 'check-ignore', '--no-index', '--stdin'], {
      input,
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: CLI_HANG_GUARD_MS,
    });
  assert.equal(inspect('.paqvilo/readiness-private-probe\n').status, 0, 'the generic probe is still ignored');
  assert.equal(inspect('.paqvilo/private-discovery.json\n').status, 1, 'a different private file is unignored');
  assert.equal(inspectProjectAdoption(directory, { config: configFile, processEnv: {} }).ok, false);
  await assert.rejects(fs.access(path.join(directory, '.paqvilo')), { code: 'ENOENT' });
  // A plain unrelated literal exception need not block adoption; broad exceptions
  // require review because they can affect private names that were not probed.
  await write(
    directory,
    '.gitignore',
    '.paqvilo/\nnode_modules/\n.env*\n!.env.example\npaqvilo.config.local.yml\n!README.md\n',
  );
  assert.equal(inspectProjectAdoption(directory, { config: configFile, processEnv: {} }).ok, true);
  await fs.appendFile(path.join(directory, '.gitignore'), '!**/private-*.json\n');
  assert.equal(inspectProjectAdoption(directory, { config: configFile, processEnv: {} }).ok, false);
});

// @test-kind security: adoption reports indexed private paths without altering them
test('adoption reports indexed private paths even when ignore rules are correct without altering the index or private files', async (t) => {
  const { directory } = await fixture(t);
  const git = (args) =>
    spawnSync('git', ['-C', directory, ...args], {
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: CLI_HANG_GUARD_MS,
    });
  assert.equal(git(['init', '-q']).status, 0);
  await write(directory, '.env', 'INVENTED_PRIVATE_FILE_DO_NOT_READ=fixture');
  await write(directory, '.ENV.FIXTURE', 'INVENTED_CASE_VARIANT_DO_NOT_READ');
  await write(directory, '.paqvilo/private-discovery.json', 'INVENTED_DISCOVERY_BODY_DO_NOT_READ');
  assert.equal(git(['add', '-f', '.env', '.ENV.FIXTURE', '.paqvilo/private-discovery.json']).status, 0);
  const before = git(['ls-files', '--stage']).stdout;
  const adoption = inspectProjectAdoption(directory, { config: configFile, processEnv: {} });
  assert.equal(adoption.ok, false);
  assert.deepEqual(
    adoption.diagnostics
      .filter((item) => item.code === 'PRIVATE_FILE_TRACKED')
      .map((item) => item.file)
      .sort(),
    [...(process.platform === 'win32' ? ['.ENV.FIXTURE'] : []), '.env', '.paqvilo/private-discovery.json'],
  );
  assert.doesNotMatch(
    JSON.stringify(adoption),
    /INVENTED_PRIVATE_FILE_DO_NOT_READ|INVENTED_DISCOVERY_BODY_DO_NOT_READ/,
  );
  assert.equal(git(['ls-files', '--stage']).stdout, before);
  assert.equal(await fs.readFile(path.join(directory, '.env'), 'utf8'), 'INVENTED_PRIVATE_FILE_DO_NOT_READ=fixture');
  assert.equal(
    await fs.readFile(path.join(directory, '.paqvilo/private-discovery.json'), 'utf8'),
    'INVENTED_DISCOVERY_BODY_DO_NOT_READ',
  );
});

test('completion follows the platform path case rules for private paths and the public environment example', async (t) => {
  const { directory } = await fixture(t);
  await write(directory, '.ENV.FIXTURE', 'TODO(paqvilo-init): private alias must not be scanned');
  await write(directory, '.PAQVILO/private.txt', 'TODO(paqvilo-init): private evidence alias must not be scanned');
  await write(directory, '.ENV.EXAMPLE', 'TODO(paqvilo-init): public example should be scanned');
  const git = (args) =>
    spawnSync('git', ['-C', directory, ...args], {
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: CLI_HANG_GUARD_MS,
    });
  assert.equal(git(['init', '-q']).status, 0);
  assert.equal(git(['add', '-f', '.ENV.FIXTURE', '.PAQVILO/private.txt', '.ENV.EXAMPLE']).status, 0);
  const markers = scaffoldMarkers(directory);
  // Windows paths are case-insensitive: the upper-case names are aliases of .env.fixture, .paqvilo and .env.example.
  // POSIX paths are case-sensitive: .PAQVILO is an ordinary folder, and neither .ENV file is the public example.
  assert.deepEqual(
    markers.map((item) => item.file),
    process.platform === 'win32' ? ['.ENV.EXAMPLE'] : ['.PAQVILO/private.txt'],
  );
});

test('readiness validates project-owned paths without importing project packs', async (t) => {
  const { directory, config, save } = await fixture(t);
  config.sites.classic.mirage.project = './project.json';
  await save();
  const result = await check(directory),
    report = JSON.parse(result.stdout);
  assert.equal(result.status, 1);
  assert.ok(report.paths.diagnostics.some((item) => item.code === 'PROJECT_FILE_MISSING'));
  await write(
    directory,
    'project.json',
    JSON.stringify({
      version: 2,
      portals: [
        {
          id: 'local',
          path: './sources/classic',
          deploymentProfiles: { profiles: { alternative: { environmentVariables: './absent-project-profile.json' } } },
        },
      ],
      solutions: ['./sources/solution'],
      dataPacks: [{ id: 'project-pack', module: './absent-project-pack.mjs' }],
    }),
  );
  const paths = await inspectProjectPaths(directory, { config: configFile, processEnv: {} });
  assert.ok(
    paths.diagnostics.some(
      (item) => item.code === 'PACK_MODULE_MISSING' && item.file.endsWith('absent-project-pack.mjs'),
    ),
  );
  assert.ok(paths.diagnostics.some((item) => item.code === 'PROFILE_FILE_MISSING' && item.profile === 'alternative'));
  await write(directory, 'absent-project-pack.mjs', "throw new Error('DORMANT_PACK_MUST_NOT_EXECUTE');\n");
  await write(directory, 'absent-project-profile.json', 'dormant project mapping: only its file path is checked');
  assert.equal((await inspectProjectPaths(directory, { config: configFile, processEnv: {} })).ok, true);
  const ready = await readyProject(directory, { config: configFile, processEnv: {} });
  // The report names the check and the diagnostic codes that refused readiness, so a failure states its cause.
  assert.equal(
    ready.ok,
    true,
    `catalogue runtime mappings override dormant project mappings; those bodies are not a new syntax gate: ${JSON.stringify(ready)}`,
  );
});

// Hang guard only: it drives a runtime, the CLI or child processes through this file's fixtures; on a loaded slow host that is slow, not hung.
test(
  'public readiness errors and mode conflicts are structured and do not create a project',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const { directory } = await fixture(t);
    const conflicts = [
      [['--ready', '--check'], /separate operations/],
      [['--ready', '--refresh-editor'], /separate operations/],
      [['--ready', '--site', 'other'], /Generation options cannot be combined/],
    ];
    const malformed = ['{"SECRET_INPUT":', 'true', '[]'];
    for (const [index, contents] of malformed.entries()) await write(directory, `malformed-${index}.json`, contents);
    const absent = path.join(directory, 'not-created');
    const [missing, unavailable, ...results] = await Promise.all([
      run(absent, '--ready', '--json'),
      run(directory, '--ready', '--config', 'missing.json', '--json'),
      ...conflicts.map(([args]) => run(directory, ...args, '--json')),
      ...malformed.map((_contents, index) =>
        run(directory, '--ready', '--config', `malformed-${index}.json`, '--json'),
      ),
    ]);
    for (const [index, [args, message]] of conflicts.entries()) {
      const result = results[index];
      assert.equal(result.status, 1, args.join(' '));
      assert.equal(JSON.parse(result.stdout).ok, false);
      assert.match(JSON.parse(result.stdout).error.message, message);
    }
    for (const [index, contents] of malformed.entries()) {
      const result = results[conflicts.length + index];
      assert.equal(result.status, 1, contents);
      assert.equal(JSON.parse(result.stdout).ok, false, contents);
      assert.doesNotMatch(result.stdout + result.stderr, /SECRET_INPUT|node:internal/);
    }
    assert.equal(unavailable.status, 1);
    assert.ok(JSON.parse(unavailable.stdout).adoption.diagnostics.some((item) => item.code === 'CATALOGUE_MISSING'));
    assert.equal(missing.status, 1);
    assert.equal(JSON.parse(missing.stdout).ok, false);
    await assert.rejects(fs.access(absent), { code: 'ENOENT' });
  },
);

test('readiness performs no fetch and path-only inspection never reads deployment bodies', async (t) => {
  const { directory } = await fixture(t);
  t.mock.method(globalThis, 'fetch', () => {
    throw new Error('Offline readiness must not fetch');
  });
  await write(directory, 'other.json', 'invalid profile body is irrelevant to path-only checking');
  assert.equal((await inspectProjectPaths(directory, { config: configFile, processEnv: {} })).ok, true);
  assert.equal((await readyProject(directory, { config: configFile, processEnv: {} })).ok, false);
});
