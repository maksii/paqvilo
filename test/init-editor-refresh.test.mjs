// @test-kind contract: editor files follow the effective configuration, and a refresh keeps what a person edited.
import { makeTemporaryDirectory } from '../mirage/testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { prepareProject } from '../lense/project-scaffold.mjs';
import { refreshEditor } from '../lense/project-editor.mjs';
import { developmentScript, developmentWorkflows, developmentScriptDrift } from '../lense/project-workflows.mjs';
import { loadCatalogue } from '../lense/config.mjs';
import { tempDir } from './fixture.mjs';

const scriptsFor = (options) =>
  Object.fromEntries(
    Object.entries(developmentWorkflows(options)).map(([name, workflow]) => [name, developmentScript(name, workflow)]),
  );
const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));
const volumeOf = async (directory) => path.parse(await fs.realpath(directory)).root.toLowerCase();
const differentVolumes = async (left, right, volume = volumeOf) => (await volume(left)) !== (await volume(right));
/** The folders a project can be made in, the temporary folder first and then those a Windows account has. */
const projectFolders = (env = process.env) =>
  [os.tmpdir(), env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Temp'), env.RUNNER_TEMP, env.USERPROFILE].filter(
    Boolean,
  );
/**
 * The first of `folders` on another Windows volume than `anchor`, or null. The cross-volume tests need a project that
 * no relative path joins to the toolkit checkout. They do not depend on where the temporary folder is: a hosted job
 * can have it on the checkout's drive, and the account's own folders are then still on the system drive.
 */
async function otherVolume(anchor, folders = projectFolders(), volume = volumeOf) {
  for (const folder of folders) {
    // A folder that is not there is passed over.
    if (await differentVolumes(folder, anchor, volume).catch(() => false)) return folder;
  }
  return null;
}
/**
 * Skips a test that needs two volumes on a machine that has one. A GitHub-hosted Windows runner has two (the checkout
 * on its work drive, the account on the system drive), so there the test fails instead: it cannot stop running
 * without anyone noticing.
 */
function withoutSecondVolume(t, env = process.env, platform = process.platform) {
  const reason = 'Requires the toolkit checkout and a project folder on different Windows volumes';
  if (platform === 'win32' && env.GITHUB_ACTIONS === 'true')
    throw new Error(`${reason}. A hosted Windows runner has both, so this test may not be skipped there.`);
  t.skip(reason);
}
async function fixture(t, parent) {
  const root = parent
    ? await makeTemporaryDirectory(path.join(parent, 'paqvilo-editor-refresh-'))
    : await tempDir('paqvilo-editor-refresh-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'project');
  await prepareProject(directory, { name: 'invented', noPack: true, sites: ['alpha'] });
  const configFile = path.join(directory, 'paqvilo.config.yml');
  const config = YAML.parse(await fs.readFile(configFile, 'utf8'));
  await fs.mkdir(path.join(directory, 'sources/alpha-portal'), { recursive: true });
  return { root, directory, config, configFile, write: () => fs.writeFile(configFile, YAML.stringify(config)) };
}

test('configuration-driven shortcuts follow browser settings and drift proposals preserve custom and legacy scripts', async (t) => {
  const fx = await fixture(t);
  const current = scriptsFor({ sites: ['alpha'], browser: 'msedge' });
  current.dev = 'node tools/custom-development.mjs';
  current['my-task'] = 'node tools/custom-task.mjs';
  const manifestFile = path.join(fx.directory, 'package.json'),
    manifest = await readJson(manifestFile);
  manifest.scripts = { ...manifest.scripts, ...current };
  await fs.writeFile(manifestFile, JSON.stringify(manifest, null, 2));
  const before = await fs.readFile(manifestFile, 'utf8');
  fx.config.sites.beta = { ...fx.config.sites.alpha, source: 'beta-portal' };
  delete fx.config.sites.alpha;
  fx.config.defaultSite = 'beta';
  fx.config.browser.channel = 'chrome';
  await fs.mkdir(path.join(fx.directory, 'sources/beta-portal'));
  await fx.write();
  const report = await refreshEditor(fx.directory, { processEnv: {} });
  assert.deepEqual(report.pathWarnings, []);
  assert.equal(await fs.readFile(manifestFile, 'utf8'), before, 'refresh never overwrites package scripts');
  assert.ok(report.scriptChanges.some((change) => change.action === 'add' && change.name === 'dev:beta'));
  assert.ok(report.scriptChanges.some((change) => change.action === 'remove' && change.name === 'dev:alpha'));
  assert.ok(
    report.scriptChanges.some((change) => change.action === 'update' && change.name === 'mirage:dev' && !change.custom),
  );
  assert.ok(report.scriptChanges.some((change) => change.name === 'dev' && change.custom && change.requiresReview));
  assert.equal(
    report.scriptChanges.some((change) => change.name === 'my-task'),
    false,
  );
  const tasks = await readJson(path.join(fx.directory, '.vscode/tasks.json'));
  const processTask = tasks.tasks.find((task) => task.type === 'process' && task.label === 'Invented: dev:beta');
  assert.equal(processTask.args[processTask.args.indexOf('--browser') + 1], 'chrome');
  assert.equal(
    tasks.tasks.some((task) => task.type === 'process' && task.label === 'Invented: dev:alpha'),
    false,
  );
  const npmTasks = tasks.tasks.filter((task) => task.command === 'npm');
  assert.ok(npmTasks.some((task) => task.args.join(' ') === 'run dev'));
  // Windows PowerShell may refuse npm.ps1, so no task runs npm through the default terminal.
  assert.ok(npmTasks.every((task) => task.type === 'process' && task.windows.command === 'npm.cmd'));
  assert.ok(tasks.tasks.every((task) => task.type === 'process'));
  assert.ok(processTask.args.includes('${workspaceFolder}/paqvilo.config.yml'));
  assert.equal(JSON.stringify(tasks).includes(fx.directory), false, 'tracked tasks use portable paths');
  const launches = await readJson(path.join(fx.directory, '.vscode/launch.json'));
  assert.equal(launches.configurations[0].type, 'chrome');
  assert.equal(launches.configurations[0].webRoot, '${workspaceFolder}/sources');
  const expected = scriptsFor({ sites: ['beta'] });
  assert.equal(
    Object.values(expected).some((command) => command.includes('--browser')),
    false,
  );
  assert.deepEqual(developmentScriptDrift({ scripts: expected, sites: ['beta'] }), []);
});

test('editor refresh replaces a generated file that only gained a byte order mark', async (t) => {
  const fx = await fixture(t);
  await refreshEditor(fx.directory, { processEnv: {} });
  const file = path.join(fx.directory, '.vscode/tasks.json');
  const body = await fs.readFile(file, 'utf8');
  await fs.writeFile(file, '\uFEFF' + body);
  const report = await refreshEditor(fx.directory, { processEnv: {} });
  assert.deepEqual(report.conflicts, []);
  assert.deepEqual(report.created, []);
  assert.ok(report.updated.includes('.vscode/tasks.json'));
  assert.equal(await fs.readFile(file, 'utf8'), body);
});

test('editor refresh and a repeated init read a package.json with a byte order mark and name one that does not parse', async (t) => {
  const fx = await fixture(t);
  const file = path.join(fx.directory, 'package.json');
  const body = await fs.readFile(file, 'utf8');
  const options = { name: 'invented', noPack: true, sites: ['alpha'], intoExisting: true };
  const plain = await refreshEditor(fx.directory, { processEnv: {} });
  const repeated = await prepareProject(fx.directory, options);
  await fs.writeFile(file, '\uFEFF' + body);
  assert.deepEqual((await refreshEditor(fx.directory, { processEnv: {} })).scriptChanges, plain.scriptChanges);
  assert.ok(repeated.next.includes('npm run check:scaffold'));
  assert.deepEqual((await prepareProject(fx.directory, options)).next, repeated.next);
  await fs.writeFile(file, '{\n  "name": invented\n}');
  await assert.rejects(refreshEditor(fx.directory, { processEnv: {} }), {
    message: `${file} is not valid JSON (line 2, column 11). Fix the file.`,
  });
});

test('workspace discovers all mapped deployment repositories and preserves personal workspace conflicts', async (t) => {
  const fx = await fixture(t);
  const settings = path.join(fx.root, 'settings-repo'),
    projectSettings = path.join(fx.root, 'project-settings-repo');
  for (const repo of [settings, projectSettings]) {
    await fs.mkdir(path.join(repo, 'nested'), { recursive: true });
    await fs.mkdir(path.join(repo, '.git'));
  }
  await fs.writeFile(path.join(settings, 'nested/pages.yml'), 'private-value-sentinel: never read or disclose');
  await fs.symlink(settings, path.join(fx.root, 'settings-alias'), process.platform === 'win32' ? 'junction' : 'dir');
  fx.config.sites.alpha.mirage.deploymentProfiles = {
    profiles: {
      first: { pages: '../settings-repo/nested/pages.yml' },
      nonselected: {
        environmentVariables: ['../settings-repo/missing.json', '../settings-repo/nested/also-missing.json'],
      },
      samePhysicalRepository: { pages: '../settings-alias/nested/missing.yml' },
    },
  };
  const projectFile = path.join(fx.directory, 'project.json');
  await fs.writeFile(
    projectFile,
    JSON.stringify({
      version: 2,
      portals: [
        {
          id: 'main',
          path: './sources/alpha-portal',
          deploymentProfiles: {
            profiles: {
              local: { pages: '../project-settings-repo/nested/missing.yml' },
            },
          },
        },
      ],
    }),
  );
  fx.config.sites.alpha.mirage.project = './project.json';
  await fx.write();
  const report = await refreshEditor(fx.directory, { processEnv: {} });
  const workspaceFile = path.join(fx.directory, 'invented.code-workspace');
  const workspace = await readJson(workspaceFile);
  assert.deepEqual(
    workspace.folders.map((folder) => folder.path),
    [fx.directory, settings, projectSettings],
  );
  assert.equal(JSON.stringify(report).includes('private-value-sentinel'), false);
  const personal = {
    ...workspace,
    folders: [...workspace.folders, { path: './personal' }],
    settings: { 'editor.wordWrap': 'on' },
  };
  await fs.writeFile(workspaceFile, JSON.stringify(personal));
  const personalBody = await fs.readFile(workspaceFile, 'utf8');
  delete fx.config.sites.alpha.mirage.deploymentProfiles;
  await fx.write();
  const conflict = await refreshEditor(fx.directory, { workspaceOnly: true, processEnv: {} });
  assert.equal(await fs.readFile(workspaceFile, 'utf8'), personalBody);
  assert.ok(conflict.conflicts.some((item) => item.generated === 'invented.generated.code-workspace'));
  const alternate = path.join(fx.directory, 'invented.generated.code-workspace');
  assert.deepEqual(
    (await readJson(alternate)).folders.map((folder) => folder.path),
    [fx.directory, projectSettings],
    'stale managed repository disappears from the proposed workspace',
  );
  await fs.writeFile(alternate, 'Personal comparison');
  await refreshEditor(fx.directory, { processEnv: {} });
  assert.equal(await fs.readFile(alternate, 'utf8'), 'Personal comparison');
});

test('selected catalogue proposals retain portable quoted paths and unsafe shell paths require manual review', async (t) => {
  const fx = await fixture(t),
    catalogues = path.join(fx.directory, 'catalogues');
  await fs.mkdir(catalogues);
  const config = { ...fx.config, sourceRoot: '../sources' };
  const selected = 'catalogues/alternate config.yml';
  await fs.writeFile(path.join(fx.directory, selected), YAML.stringify(config));
  const manifestFile = path.join(fx.directory, 'package.json'),
    before = await fs.readFile(manifestFile, 'utf8');
  const report = await refreshEditor(fx.directory, { config: selected, processEnv: {} });
  const proposal = report.scriptChanges.find((change) => change.name === 'dev');
  assert.ok(proposal);
  assert.match(proposal.proposed, /--config "\.\/catalogues\/alternate config\.yml"/);
  assert.equal(proposal.proposed.includes(fx.directory), false);
  const tasks = await readJson(path.join(fx.directory, '.vscode/tasks.json'));
  assert.ok(
    tasks.tasks
      .find((task) => task.command === 'node')
      .args.includes('${workspaceFolder}/catalogues/alternate config.yml'),
  );
  const unsafe = 'catalogues/$choice%local.yml';
  await fs.writeFile(path.join(fx.directory, unsafe), YAML.stringify(config));
  const manual = await refreshEditor(fx.directory, { config: unsafe, processEnv: {} });
  assert.ok(manual.scriptChanges.length);
  assert.ok(manual.scriptChanges.every((change) => change.requiresReview && !Object.hasOwn(change, 'proposed')));
  const unsafeTasks = await readJson(path.join(fx.directory, '.vscode/tasks.json'));
  assert.ok(
    unsafeTasks.tasks
      .find((task) => task.command === 'node')
      .args.includes('${workspaceFolder}/catalogues/$choice%local.yml'),
  );
  assert.equal(await fs.readFile(manifestFile, 'utf8'), before);
  for (const character of ['$', '`', '%', '"', "'", '&', '|', '^', '!', ';', '<', '>', '\r', '\n', '\t', '\\']) {
    const changes = developmentScriptDrift({
      scripts: scriptsFor({ sites: ['alpha'] }),
      sites: ['alpha'],
      config: `./catalogue${character}local.yml`,
    });
    assert.ok(changes.length);
    assert.ok(
      changes.every((change) => change.requiresReview && !Object.hasOwn(change, 'proposed')),
      `Unsafe ${JSON.stringify(character)} cannot become a shell proposal`,
    );
  }
});

test('the cross-volume tests find their own second volume, and a hosted Windows runner may not skip them', async () => {
  const volumes = { checkout: 'd:\\', temporary: 'd:\\', account: 'c:\\', home: 'c:\\' };
  const volume = async (folder) => {
    if (!volumes[folder]) throw Object.assign(new Error('absent'), { code: 'ENOENT' });
    return volumes[folder];
  };
  // The temporary folder comes first; where it is on the checkout's volume, the next folder on another one is taken.
  assert.equal(await otherVolume('checkout', ['temporary', 'absent', 'account', 'home'], volume), 'account');
  assert.equal(await otherVolume('checkout', ['home', 'temporary'], volume), 'home');
  assert.equal(await otherVolume('checkout', ['temporary', 'absent'], volume), null);
  assert.equal(await otherVolume('checkout', [], volume), null);
  assert.equal(projectFolders({})[0], os.tmpdir());
  assert.deepEqual(projectFolders({ LOCALAPPDATA: 'L', RUNNER_TEMP: 'R', USERPROFILE: 'U' }).slice(1), [
    path.join('L', 'Temp'),
    'R',
    'U',
  ]);
  // Without a second volume the tests skip, except where one is known to exist.
  const skipped = [];
  const context = { skip: (reason) => skipped.push(reason) };
  withoutSecondVolume(context, {}, 'win32');
  withoutSecondVolume(context, { GITHUB_ACTIONS: 'true' }, 'linux');
  assert.equal(skipped.length, 2);
  assert.throws(
    () => withoutSecondVolume(context, { GITHUB_ACTIONS: 'true' }, 'win32'),
    /different Windows volumes\. A hosted Windows runner has both, so this test may not be skipped there\./,
  );
  assert.equal(skipped.length, 2);
});

test('cross-volume capability resolves directory aliases before choosing the assertion path', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Requires Windows volume semantics');
    return;
  }
  const evidenceRoot = path.join(fileURLToPath(new URL('../', import.meta.url)), '.paqvilo');
  await fs.mkdir(evidenceRoot, { recursive: true });
  const parent = await otherVolume(evidenceRoot);
  if (!parent) return withoutSecondVolume(t);
  const temporary = await makeTemporaryDirectory(path.join(parent, 'paqvilo-editor-volume-alias-'));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const physical = await makeTemporaryDirectory(path.join(evidenceRoot, 'editor-volume-target-'));
  t.after(() => fs.rm(physical, { recursive: true, force: true }));
  const alias = path.join(temporary, 'alias');
  await fs.symlink(physical, alias, 'junction');
  assert.equal(await differentVolumes(alias, physical), false, 'a junction is on its target volume');
  assert.equal(await differentVolumes(temporary, physical), true, 'the independent actual volumes stay distinct');
});

test('cross-volume refresh retains working absolute debugger paths and explicitly requests review before commit', async (t) => {
  // Only Windows paths have volumes that no relative path crosses; POSIX paths share one root. The sources live in
  // the toolkit checkout's ignored .paqvilo and the project in a folder on another drive (otherVolume): a
  // GitHub-hosted Windows runner checks out to D: and keeps the account's folders on C:.
  const evidenceRoot = path.join(fileURLToPath(new URL('../', import.meta.url)), '.paqvilo');
  if (process.platform !== 'win32') {
    t.skip('Requires a toolkit checkout and temporary project on different Windows volumes');
    return;
  }
  await fs.mkdir(evidenceRoot, { recursive: true });
  const parent = await otherVolume(evidenceRoot);
  if (!parent) return withoutSecondVolume(t);
  const fx = await fixture(t, parent);
  assert.equal(await differentVolumes(fx.directory, evidenceRoot), true);
  const sources = await makeTemporaryDirectory(path.join(evidenceRoot, 'editor-cross-volume-'));
  t.after(() => fs.rm(sources, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const configFile = path.join(sources, 'selected.config.yml');
  const config = {
    sourceRoot: sources,
    defaultSite: 'alpha',
    sites: { alpha: { source: '.', environments: { local: 'http://127.0.0.1:1' }, mirage: { solutionRoots: [] } } },
  };
  await fs.writeFile(configFile, YAML.stringify(config));
  const report = await refreshEditor(fx.directory, { config: configFile, processEnv: {} });
  assert.deepEqual(report.pathWarnings.map((item) => item.file).sort(), ['.vscode/launch.json', '.vscode/tasks.json']);
  assert.ok(
    report.pathWarnings.every(
      (item) =>
        item.code === 'EDITOR_ABSOLUTE_PATH' &&
        item.requiresReview &&
        item.action.includes('review it before committing'),
    ),
  );
  const launches = await readJson(path.join(fx.directory, '.vscode/launch.json'));
  assert.equal(launches.configurations[0].webRoot, sources.replaceAll('\\', '/'));
  assert.equal(path.isAbsolute(launches.configurations[0].webRoot), true);
  const tasksFile = path.join(fx.directory, '.vscode/tasks.json'),
    tasks = await readJson(tasksFile);
  assert.ok(tasks.tasks.find((task) => task.command === 'node').args.includes(configFile.replaceAll('\\', '/')));
  const before = await fs.readFile(tasksFile, 'utf8');
  const workspaceOnly = await refreshEditor(fx.directory, { config: configFile, workspaceOnly: true, processEnv: {} });
  assert.deepEqual(workspaceOnly.pathWarnings, []);
  assert.equal(await fs.readFile(tasksFile, 'utf8'), before);
});

test('canonical added shortcuts retire uppercase and underscore catalogue site IDs while custom edits stay protected', async (t) => {
  const fx = await fixture(t),
    site = 'Portal_Archive';
  const scripts = scriptsFor({ sites: ['alpha'] });
  fx.config.sites[site] = { ...fx.config.sites.alpha };
  await fx.write();
  const sites = Object.keys(loadCatalogue({ config: fx.configFile }, {}).sites);
  assert.ok(sites.includes(site), 'production catalogue accepts this identifier');
  const added = developmentScriptDrift({ scripts, sites });
  const siteNames = [`dev:${site}`, `dev:${site}:debug`, `mirage:dev:${site}`, `mirage:dev:${site}:debug`];
  assert.deepEqual(added.map((change) => change.name).sort(), [...siteNames].sort());
  assert.ok(added.every((change) => change.action === 'add' && !change.custom));
  for (const change of added) scripts[change.name] = change.proposed;
  assert.deepEqual(developmentScriptDrift({ scripts, sites }), []);
  delete fx.config.sites[site];
  await fx.write();
  const remaining = Object.keys(loadCatalogue({ config: fx.configFile }, {}).sites);
  const removed = developmentScriptDrift({ scripts, sites: remaining });
  assert.deepEqual(removed.map((change) => change.name).sort(), [...siteNames].sort());
  assert.ok(removed.every((change) => change.action === 'remove' && !change.custom));
  scripts[`dev:${site}`] = 'node tools/custom-development.mjs';
  const protectedChanges = developmentScriptDrift({ scripts, sites: remaining });
  assert.deepEqual(
    protectedChanges.map((change) => change.name).sort(),
    [`mirage:dev:${site}`, `mirage:dev:${site}:debug`].sort(),
  );
  assert.equal(scripts[`dev:${site}`], 'node tools/custom-development.mjs');
});
