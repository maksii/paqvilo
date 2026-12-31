// Install the actual distributable into an independent project, without portal traffic.
import { isEntryPoint } from '../lense/entry-point.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { validateReleaseFiles } from './release-check.mjs';
import { consumerStateIsOwned, verifyConsumerToolOwnership } from './consumer-tool-smoke.mjs';
import { packageDependencyEvidence } from './package-dependency-evidence.mjs';
import { assertSmokeProcess, CHILD_HANG_GUARD_MS, runSmokeProcess } from './smoke-process.mjs';
import { offlineSmokeEnv, runSmokeNpm, runSmokeNpmAsync } from './smoke-npm.mjs';
import { packedPackage } from './npm-pack.mjs';
import { answerHelp } from './script-help.mjs';
import { createWorkFolder, releaseOnExit, releaseWorkFolder, removeTree, sweepWorkFolders } from './work-folders.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const directory = path.join(root, '.paqvilo', 'distribution');
/** The work folders this script creates in its state folder, and the script a process that owns one runs. */
export const SMOKE_WORK = { prefix: 'smoke-', scripts: ['package-smoke.mjs'] };
/**
 * Runs `body` in a new work directory of `parent`, after removing the directories that earlier runs left there and no
 * live process owns (work-folders.mjs). The directory is removed whether the smoke passes, fails or is interrupted;
 * PAQVILO_KEEP_WORK=1 (`keep`) leaves it for diagnosis until the user deletes it. A killed process leaves its
 * directory to the next run.
 */
export async function withWorkDirectory(
  parent,
  body,
  { keep = false, remove = removeTree, report = console.error, events = process, ...owners } = {},
) {
  await sweepWorkFolders(parent, SMOKE_WORK, { remove, report, ...owners });
  const work = createWorkFolder(parent, SMOKE_WORK.prefix);
  const release = () => releaseWorkFolder(work, { keep, remove, report, label: 'smoke' });
  const finish = releaseOnExit(release, { events });
  try {
    return await body(work);
  } finally {
    finish();
  }
}
function packAndInstallBootstrap(work, run) {
  const packed = packedPackage(run(['pack', '--json', '--ignore-scripts', '--pack-destination', work], root));
  validateReleaseFiles(packed.files, root);
  const archive = `file:${path.join(work, packed.filename).replaceAll('\\', '/')}`;
  const bootstrap = path.join(work, 'bootstrap');
  fs.mkdirSync(bootstrap);
  fs.writeFileSync(
    path.join(bootstrap, 'package.json'),
    JSON.stringify({ name: 'paqvilo-smoke-bootstrap', private: true, dependencies: { paqvilo: archive } }),
  );
  run(['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], bootstrap);
  const dependencyEvidence = packageDependencyEvidence(
    JSON.parse(fs.readFileSync(path.join(bootstrap, 'node_modules/paqvilo/paqvilo-lock.json'), 'utf8')),
    JSON.parse(fs.readFileSync(path.join(bootstrap, 'package-lock.json'), 'utf8')),
    'paqvilo',
  );
  const dependencyEvidenceFile = path.join(work, 'dependency-evidence.json');
  fs.writeFileSync(
    dependencyEvidenceFile,
    JSON.stringify(
      { npmVersion: run(['--version'], bootstrap).trim(), archive: packed.filename, ...dependencyEvidence },
      null,
      2,
    ) + '\n',
  );
  console.log(`Consumer dependency differences: ${JSON.stringify(dependencyEvidence.differences)}`);
  return { packed, archive, bootstrap, dependencyEvidenceFile };
}

export async function assertInstalledPublicApi(bootstrap) {
  // Resolve every supported entry point from the independent installed consumer.
  // Checkout imports alone cannot detect missing packaged dependencies or exports.
  const consumerRequire = createRequire(path.join(bootstrap, 'package.json'));
  const publicContract = JSON.parse(fs.readFileSync(path.join(root, 'test/fixtures/public-api.json'), 'utf8'));
  const consumer = path.join(bootstrap, 'public-api-contract.mjs');
  fs.copyFileSync(path.join(root, 'test/public-api-contract.mjs'), consumer);
  const { loadPublicApi, assertPublicExports } = await import(pathToFileURL(consumer));
  const modules = await loadPublicApi(publicContract.surfaces);
  for (const [entry, names] of Object.entries(publicContract.surfaces)) {
    const installedModule = await import(pathToFileURL(consumerRequire.resolve(entry)));
    for (const name of names)
      if (!Object.hasOwn(installedModule, name) || !Object.hasOwn(modules[entry], name))
        throw new Error(`Installed public export is missing: ${entry}: ${name}`);
  }
  assertPublicExports(modules, publicContract.surfaces);
  console.log(`Installed public API contract passed: ${Object.keys(publicContract.surfaces).length} entry points.`);
  // Load the shipped inspector graph: a file-list check alone misses broken runtime imports.
  const modelInspector = await import(
    pathToFileURL(path.join(bootstrap, 'node_modules/paqvilo/lense/model-driven-inspector.mjs'))
  );
  if (typeof modelInspector.startModelDrivenInspector !== 'function')
    throw new Error('Installed model-driven inspector is unavailable.');
  return modules;
}

async function bootstrapConsumer(consumer, npm, npmLogs) {
  const result = await runSmokeProcess(process.execPath, [path.join(consumer, 'tools/bootstrap.mjs')], {
    cwd: consumer,
    env: {
      ...offlineSmokeEnv(),
      npm_execpath: npm,
      npm_config_logs_dir: npmLogs,
      npm_config_timing: 'true',
    },
  });
  assertSmokeProcess(result, `Installed consumer bootstrap failed (npm logs: ${npmLogs})`);
}

const CONSUMER_TEMPLATES = [
  [],
  ['--no-pack', '--no-vscode'],
  ['--pack', 'alpha', '--pack', 'beta', '--site', 'one', '--site', 'two'],
];

/** One empty consumer from the archive: scaffold, bootstrap twice, unit and browser tests. Returns the test output. */
async function smokeConsumerTemplate({ work, bootstrap, archive, npm, options }) {
  const consumer = path.join(work, `consumer-${options.length}`);
  const init = await runSmokeProcess(
    process.execPath,
    [
      path.join(bootstrap, 'node_modules/paqvilo/bin/paqvilo.mjs'),
      'init',
      consumer,
      '--name',
      'smoke',
      '--toolkit',
      archive,
      '--json',
      ...options,
    ],
    { cwd: bootstrap },
  );
  if (init.status !== 0 || !JSON.parse(init.stdout).ok)
    throw new Error(`Installed init failed: ${init.stdout}\n${init.stderr}`);
  const npmLogs = path.join(consumer, '.paqvilo', 'npm-logs');
  fs.mkdirSync(npmLogs, { recursive: true });
  await bootstrapConsumer(consumer, npm, npmLogs);
  const lockFile = path.join(consumer, 'package-lock.json'),
    firstLock = fs.readFileSync(lockFile, 'utf8');
  await bootstrapConsumer(consumer, npm, npmLogs);
  if (fs.readFileSync(lockFile, 'utf8') !== firstLock)
    throw new Error('Repeat consumer bootstrap rewrote its lockfile');
  return [
    (await runSmokeNpmAsync(npm, ['test'], consumer)).trim(),
    (await runSmokeNpmAsync(npm, ['run', 'test:browser'], consumer)).trim(),
  ];
}

/**
 * Exercise empty consumer templates from the actual archive, independently of the demo. The checks run side by side:
 * each has its own project directory and npm log folder, and its offline installs only read the npm cache. Every
 * check runs to its end; the output of each is printed in the order of the templates, then every failure is thrown.
 */
export async function smokeConsumerTemplates(context, check = smokeConsumerTemplate, templates = CONSUMER_TEMPLATES) {
  const checks = await Promise.allSettled(templates.map((options) => check({ ...context, options })));
  const failures = [];
  for (const { status, value, reason } of checks) {
    if (status === 'fulfilled') for (const output of value) console.log(output);
    else failures.push(reason);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length)
    throw new AggregateError(failures, failures.map((failure) => failure.message).join('\n'), { cause: failures[0] });
}

function installProject({ work, bootstrap, archive, run }) {
  const project = path.join(work, 'project');
  const scaffold = spawnSync(
    process.execPath,
    [path.join(bootstrap, 'node_modules/paqvilo/bin/paqvilo.mjs'), 'mirage', 'demo', '--scaffold', '--dir', project],
    { cwd: bootstrap, encoding: 'utf8', windowsHide: true, timeout: CHILD_HANG_GUARD_MS },
  );
  if (scaffold.status !== 0 || !scaffold.stdout.includes('No runtime was started.'))
    throw new Error(`Installed scaffold failed: ${scaffold.stdout}\n${scaffold.stderr}`);
  const manifestFile = path.join(project, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  manifest.devDependencies.paqvilo = archive;
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n');
  run(['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], project);
  const installed = path.join(project, 'node_modules/paqvilo/bin/paqvilo.mjs');
  verifyConsumerToolOwnership(installed, project);
  return { project, installed };
}

function projectCli(installed, project) {
  return (...args) => {
    const result = spawnSync(process.execPath, [installed, ...args], {
      cwd: project,
      encoding: 'utf8',
      windowsHide: true,
      timeout: CHILD_HANG_GUARD_MS,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (result.status !== 0)
      throw new Error(`Installed command failed: ${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
    return JSON.parse(result.stdout);
  };
}

function assertInstalledProject({ installed, project, cli, modules }) {
  const catalogue = modules['paqvilo/lense/config.mjs'].loadCatalogue({ cwd: project }, {});
  assert.ok(catalogue.sites.example, 'Installed Lense must resolve the scaffolded example site.');
  const readiness = cli('doctor', '--setup', '--json');
  if (!readiness.ready) throw new Error('Plain packed npm installation must be ready before any package-local setup.');
  if (fs.existsSync(path.join(project, 'node_modules/paqvilo/mirage/node_modules')))
    throw new Error('Packed consumer unexpectedly needs a duplicate Mirage dependency installation.');
  for (const product of ['lense', 'mirage', 'dataverse']) {
    const help = spawnSync(process.execPath, [installed, product, '--help'], {
      cwd: project,
      encoding: 'utf8',
      windowsHide: true,
      timeout: CHILD_HANG_GUARD_MS,
    });
    if (help.status !== 0 || !help.stdout.toLowerCase().includes(product))
      throw new Error(`Installed ${product} help failed: ${help.stderr}`);
  }
  const demoHelp = spawnSync(process.execPath, [installed, 'mirage', 'demo', '--help'], {
    cwd: project,
    encoding: 'utf8',
    windowsHide: true,
    timeout: CHILD_HANG_GUARD_MS,
  });
  if (demoHelp.status !== 0 || !demoHelp.stdout.includes('Copies a populated'))
    throw new Error(`Installed demo command is missing: ${demoHelp.stderr}`);
  const initialized = cli('mirage', 'init', '--site', 'example', '--json');
  if (!consumerStateIsOwned(project, initialized.file))
    throw new Error('Project initialization wrote inside the installed toolkit.');
}

const MODEL_ASSETS = [
  'app.mjs',
  'client-runtime.mjs',
  'pcf-runtime.mjs',
  'controls.mjs',
  'control-descriptors.mjs',
  'icons.mjs',
  'style.css',
];

async function assertAssetsServed(baseUrl, assets, label) {
  for (const asset of assets) if (!(await fetch(baseUrl + asset)).ok) throw new Error(`${label}: ${asset}`);
}

async function assertProjectApps(url) {
  const appShell = await fetch(url + '/main.aspx');
  if (!appShell.ok || !(await appShell.text()).includes('/_apps/assets/app.mjs'))
    throw new Error('Installed model-driven shell is missing.');
  await assertAssetsServed(url + '/_apps/assets/', MODEL_ASSETS, 'Installed model-driven asset is missing');
  const apps = await fetch(url + '/_apps/api').then((response) => response.json());
  if (apps.version !== 1 || !apps.apps.some((app) => app.id === apps.defaultApp && app.name === 'Mirage Site Manager'))
    throw new Error('Installed default management application is unavailable.');
}

async function assertProjectSession({ cli, project, session }) {
  if (!consumerStateIsOwned(project, session.stateFile))
    throw new Error('Runtime state did not stay in the portal project.');
  if (!cli('mirage', 'status', '--json').sessions.some((item) => item.pid === session.pid && item.ready))
    throw new Error('Project-scoped status did not discover its runtime.');
  const response = await fetch(session.url);
  if (!response.ok || !(await response.text()).includes('Build it three ways'))
    throw new Error('Installed lifecycle did not render the project.');
  const setupStatus = await fetch(session.url + '/_setup/api/status').then((response) => response.json());
  if (
    setupStatus.kind !== 'catalogue' ||
    setupStatus.layers.shared.file !== path.join(project, 'paqvilo.config.yml') ||
    setupStatus.sites[0]?.id !== 'example'
  )
    throw new Error('Installed setup did not use the consumer catalogue.');
  await assertAssetsServed(session.url + '/_setup/', ['', 'app.mjs', 'style.css'], 'Installed setup asset is missing');
  await assertProjectApps(session.url);
}

async function smokeProjectLifecycle({ cli, project }) {
  let session;
  try {
    session = cli('mirage', 'start', '--site', 'example', '--port', '0', '--preset', 'example-demo', '--json');
    await assertProjectSession({ cli, project, session });
  } finally {
    if (session) cli('mirage', 'stop', '--site', 'example', '--json');
  }
  if (cli('mirage', 'status', '--json').sessions.some((item) => item.processAlive))
    throw new Error('Installed lifecycle left an owned runtime running.');
}

const STANDALONE_APP_ID = '77777777-7777-4777-8777-777777777777';

function standaloneSolutionFiles(appId) {
  return {
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>InventedInstalled</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    'solution/Entities/x_item/Entity.xml':
      '<Entity><Name>x_item</Name><EntityInfo><entity Name="x_item"><EntitySetName>x_items</EntitySetName><PrimaryIdAttribute>x_itemid</PrimaryIdAttribute><PrimaryNameAttribute>x_name</PrimaryNameAttribute><attributes><attribute PhysicalName="x_itemid"><Name>x_itemid</Name><Type>primarykey</Type></attribute><attribute PhysicalName="x_name"><Name>x_name</Name><Type>nvarchar</Type></attribute></attributes></entity></EntityInfo></Entity>',
    'solution/AppModules/x_workspace/AppModule.xml': `<AppModule><AppModuleId>${appId}</AppModuleId><UniqueName>x_workspace</UniqueName><LocalizedNames><LocalizedName languagecode="1033" description="Installed workspace"/></LocalizedNames><AppModuleComponents><AppModuleComponent type="1" schemaName="x_item"/></AppModuleComponents></AppModule>`,
  };
}

export function writeSolutionSources(standalone, solutionFiles = standaloneSolutionFiles(STANDALONE_APP_ID)) {
  for (const [relative, contents] of Object.entries(solutionFiles)) {
    const file = path.join(standalone, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
}

function standaloneConfiguration(kind, appId) {
  return JSON.stringify({
    version: 2,
    runtime: { kind, ...(kind === 'model-driven' ? { defaultApp: appId } : {}) },
    simulation: { level: 'dry-run' },
    solutions: kind === 'model-driven' ? [{ id: 'core', path: './solution' }] : [],
    dataverse: { enabled: kind === 'dataverse-api', tls: false, tds: { enabled: false } },
  });
}

function standaloneCliFor({ installed, standalone, file, kind }) {
  return (command, ...args) => {
    const result = spawnSync(process.execPath, [installed, 'mirage', command, '--project', file, '--json', ...args], {
      cwd: standalone,
      encoding: 'utf8',
      windowsHide: true,
      timeout: CHILD_HANG_GUARD_MS,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (result.status !== 0)
      throw new Error(`Installed standalone ${kind} ${command} failed:\n${result.stdout}\n${result.stderr}`);
    return JSON.parse(result.stdout);
  };
}

async function assertApiOnlyRuntime(local, status) {
  if (
    status.links.modelDriven !== null ||
    !status.links.dataverseApi ||
    (await fetch(local.url + '/main.aspx')).status !== 404 ||
    (await fetch(local.url + '/_apps/api')).status !== 404
  )
    throw new Error('Installed API-only runtime exposed an unavailable app surface.');
  const metadata = await fetch(status.links.dataverseApi + '/api/data/v9.2/$metadata');
  if (metadata.status !== 401) throw new Error('Installed organization listener did not require an API identity.');
}

async function assertModelOnlyRuntime(local, status, appId) {
  if (status.links.modelDriven !== '/main.aspx' || status.links.dataverseApi !== null)
    throw new Error('Installed model-only runtime links are incorrect.');
  const shell = await fetch(local.url + status.links.modelDriven);
  if (!shell.ok || !(await shell.text()).includes('/_apps/assets/app.mjs'))
    throw new Error('Installed source-only model shell is unavailable.');
  await assertAssetsServed(local.url + '/_apps/assets/', MODEL_ASSETS, 'Installed standalone model asset is missing');
  const catalogue = await fetch(local.url + '/_apps/api').then((response) => response.json());
  if (
    catalogue.defaultApp !== appId ||
    catalogue.apps.length !== 1 ||
    catalogue.apps[0].name !== 'Installed workspace' ||
    !catalogue.tables.x_item
  )
    throw new Error('Installed source-only app catalogue did not derive the selected Solution.');
  const created = await fetch(local.url + '/_apps/api/tables/x_item', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': status.csrf },
    body: JSON.stringify({ x_name: 'Installed record' }),
  });
  const result = await created.json();
  if (created.status !== 201 || result.row?.x_name !== 'Installed record')
    throw new Error('Installed model-only record service did not create a row.');
  const read = await fetch(local.url + '/_apps/api/tables/x_item/' + result.row.x_itemid).then((response) =>
    response.json(),
  );
  if (read.row?.x_name !== 'Installed record')
    throw new Error('Installed model-only record service did not read its created row.');
}

async function assertStandaloneRuntime({ kind, local, standaloneCli, file, appId }) {
  if (!standaloneCli('status').sessions.some((item) => item.pid === local.pid && item.ready))
    throw new Error('Installed standalone status did not find its runtime.');
  const status = await fetch(local.url + '/_sim/api/status').then((response) => response.json());
  if (
    status.runtime.kind !== kind ||
    !status.capabilities.organization ||
    status.capabilities.powerPages ||
    status.links.powerPages !== null ||
    status.capabilities.modelDriven !== (kind === 'model-driven') ||
    status.capabilities.dataverseApi !== (kind === 'dataverse-api')
  )
    throw new Error('Installed standalone capabilities do not match the selected surface.');
  await assertAssetsServed(
    local.url + '/_sim/',
    ['', 'app.mjs', 'persona-manager.mjs', 'persona-picker.mjs', 'persona-picker-view.mjs', 'persona-search.mjs'],
    'Installed standalone admin asset is missing',
  );
  const setup = await fetch(local.url + '/_setup/api/status').then((response) => response.json());
  if (setup.kind !== 'project' || setup.layers.shared.file !== file)
    throw new Error('Installed standalone setup did not retain the selected project.');
  if (kind === 'dataverse-api') await assertApiOnlyRuntime(local, status);
  else await assertModelOnlyRuntime(local, status, appId);
  if (fs.existsSync(local.stateFile)) throw new Error('Installed standalone dry run wrote a runtime checkpoint.');
}

function stopStandaloneRuntime(local, standaloneCli, failures) {
  try {
    const stopped = standaloneCli('stop');
    if (!stopped.stopped.some((item) => item.pid === local.pid))
      failures.push(new Error('Installed standalone stop did not stop its owned runtime.'));
  } catch (error) {
    failures.push(error);
  }
}

async function smokeStandaloneKind({ kind, standalone, installed, appId }) {
  const file = path.join(standalone, `${kind}.project.json`);
  const configuration = standaloneConfiguration(kind, appId);
  fs.writeFileSync(file, configuration);
  const standaloneCli = standaloneCliFor({ installed, standalone, file, kind });
  const inspect = standaloneCli('inspect');
  if (inspect.runtime.kind !== kind || inspect.portals.length)
    throw new Error('Installed standalone inspection invented a portal.');
  let local;
  const failures = [];
  try {
    local = standaloneCli('start', '--port', '0');
    await assertStandaloneRuntime({ kind, local, standaloneCli, file, appId });
  } catch (error) {
    failures.push(error);
  } finally {
    if (local) stopStandaloneRuntime(local, standaloneCli, failures);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, 'Installed standalone verification and cleanup failed.');
  if (standaloneCli('status').sessions.some((item) => item.processAlive))
    throw new Error('Installed standalone lifecycle left an owned runtime running.');
  if (fs.readFileSync(file, 'utf8') !== configuration)
    throw new Error('Installed lifecycle changed the standalone project configuration.');
}

// Use the SDK and model-driven app against one temporary Solution. Each CLI-only mode above still runs in isolation.
export async function assertCombinedApi(modules, standalone) {
  const appId = randomUUID();
  const secretEnvironmentVariable = `PAQVILO_SMOKE_${randomUUID().replaceAll('-', '').toUpperCase()}`;
  const stateFile = path.join(standalone, 'must-not-be-written.json');
  process.env[secretEnvironmentVariable] = randomUUID();
  let sim;
  try {
    sim = await modules['paqvilo/mirage/server.mjs'].createSimulator({
      projectRoot: standalone,
      solutionRoots: [path.join(standalone, 'solution')],
      runtime: { kind: 'model-driven', defaultApp: STANDALONE_APP_ID },
      simulation: { level: 'dry-run' },
      stateFile,
      watch: false,
      port: 0,
      dataverse: {
        enabled: true,
        port: 0,
        tls: false,
        tds: { enabled: false },
        applications: [
          { appId, displayName: 'Installed client', secretEnvironmentVariable, roles: ['System Administrator'] },
        ],
      },
    });
    const { origin, tenantId, organizationId } = sim.dataverse;
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.match(sim.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    const connection = {
      schemaVersion: 1,
      environmentUrl: origin,
      authorityHost: origin,
      tenantId,
      clientId: appId,
      credentialSource: 'environment',
      secretEnvironmentVariable,
    };
    const client = modules['paqvilo/dataverse'].connectedClient(connection, { allowLoopback: true });
    await assert.rejects(client.verify(randomUUID()), /Connected organisation differs/);
    assert.equal((await client.verify(organizationId)).organisationId, organizationId);
    const { status, data } = await client.request('x_items', {
      method: 'POST',
      body: { x_name: 'Installed client row' },
      prefer: 'return=representation',
    });
    assert.equal(status, 201);
    const response = await fetch(sim.url + '/_apps/api/tables/x_item/' + data.x_itemid);
    assert.equal(response.status, 200);
    const { row } = await response.json();
    assert.equal(row.x_itemid, data.x_itemid);
    assert.equal(row.x_name, 'Installed client row');
  } finally {
    delete process.env[secretEnvironmentVariable];
    await sim?.close();
  }
  assert.ok(!fs.existsSync(stateFile), 'Installed API dry run wrote a runtime checkpoint.');
}

async function smokeStandalone({ work, installed, modules }) {
  // A separate consumer folder deliberately has no portal export or catalogue.
  // Exercise installed entry points and dynamically imported platform/UI modules,
  // rather than relying on package file presence or checkout-only host tests.
  const standalone = path.join(work, 'standalone');
  const appId = STANDALONE_APP_ID;
  const solutionFiles = standaloneSolutionFiles(appId);
  writeSolutionSources(standalone, solutionFiles);
  for (const kind of ['dataverse-api', 'model-driven'])
    await smokeStandaloneKind({ kind, standalone, installed, appId });
  await assertCombinedApi(modules, standalone);
  for (const [relative, contents] of Object.entries(solutionFiles))
    if (fs.readFileSync(path.join(standalone, relative), 'utf8') !== contents)
      throw new Error('Installed standalone runtime changed Solution sources.');
  console.log(
    'Installed standalone smoke passed: API-only and model-driven CLI, assets, capabilities, shared SDK and app records.',
  );
}

function runProjectChecks({ run, project, installed }) {
  const tests = run(['test'], project);
  console.log(tests.trim());
  const workspace = spawnSync(process.execPath, ['--test', path.join(root, 'test-browser/demo-workspace.test.mjs')], {
    cwd: root,
    env: { ...process.env, PAQVILO_DEMO_CLI: installed },
    encoding: 'utf8',
    windowsHide: true,
    timeout: CHILD_HANG_GUARD_MS,
    maxBuffer: 1024 * 1024,
  });
  if (workspace.status !== 0)
    throw new Error(`Installed workspace browser check failed: ${workspace.stdout}\n${workspace.stderr}`);
  console.log(workspace.stdout.trim());
}

function preserveEvidence({ work, packed, dependencyEvidenceFile }) {
  // The evidence and archive outlive the work directory, which is removed when smokePackage returns.
  const last = path.join(directory, 'last');
  fs.rmSync(last, { recursive: true, force: true });
  fs.mkdirSync(last, { recursive: true });
  fs.copyFileSync(path.join(work, packed.filename), path.join(last, packed.filename));
  fs.copyFileSync(dependencyEvidenceFile, path.join(last, 'dependency-evidence.json'));
  console.log(`Consumer dependency evidence: ${path.join(last, 'dependency-evidence.json')}`);
  console.log(
    `Distribution smoke passed: ${packed.files.length} files; independent offline install, installed demo scaffold, project-scoped lifecycle, project acceptance tests and workspace browser debugging. Artifact: ${path.join(last, packed.filename)}`,
  );
}

async function smokePackage(work) {
  const npm = process.env.npm_execpath;
  if (!npm || !fs.existsSync(npm)) throw new Error('Run npm run release:smoke to use the configured npm CLI.');
  const run = (args, cwd, timeout) => runSmokeNpm(npm, args, cwd, timeout);

  const { packed, archive, bootstrap, dependencyEvidenceFile } = packAndInstallBootstrap(work, run);
  const modules = await assertInstalledPublicApi(bootstrap);
  await smokeConsumerTemplates({ work, bootstrap, archive, npm });
  const { project, installed } = installProject({ work, bootstrap, archive, run });
  const cli = projectCli(installed, project);
  assertInstalledProject({ installed, project, cli, modules });
  await smokeProjectLifecycle({ cli, project });
  await smokeStandalone({ work, installed, modules });
  runProjectChecks({ run, project, installed });
  preserveEvidence({ work, packed, dependencyEvidenceFile });
}

const isEntry = isEntryPoint(import.meta.url);
if (isEntry)
  answerHelp(process.argv.slice(2), {
    name: 'package-smoke',
    usage: `Usage: npm run release:smoke   (node scripts/package-smoke.mjs under npm)
Packs the toolkit, installs it offline into fresh consumer projects and exercises the installed CLI, public API,
project lifecycle, project tests and workspace browser debugging. Works in a .paqvilo/distribution/smoke-* directory,
removed when the run ends (PAQVILO_KEEP_WORK=1 keeps it until you delete it); a run first removes the smoke-*
directories that killed runs left there. Keeps the archive and dependency evidence in .paqvilo/distribution/last.
Installs use the npm cache only (prepare it with npm run cache:package). Takes no options; --help prints this help.`,
  });
if (isEntry) {
  const keep = process.env.PAQVILO_KEEP_WORK === '1';
  delete process.env.PAQVILO_KEEP_WORK;
  await withWorkDirectory(directory, smokePackage, { keep });
}
