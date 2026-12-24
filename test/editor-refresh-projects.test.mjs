// @test-kind contract: hand-written projects get an editor workspace, and standalone project files get editor tasks
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { LENSE_OPTIONS, parseOptions } from '../lense/cli-options.mjs';
import { mirageCommandConfiguration } from '../lense/commands/mirage.mjs';
import { refreshEditor } from '../lense/project-editor.mjs';
import { prepareProject } from '../lense/project-scaffold.mjs';
import { STANDALONE_PROBLEM_MATCHER } from '../lense/dev-messages.mjs';
import { tempDir, createFixture } from './fixture.mjs';

const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));
const exists = (file) =>
  fs.access(file).then(
    () => true,
    () => false,
  );

/** A project someone wrote by hand: a package.json without a paqvilo marker and a catalogue with one site. */
async function handWritten(t, { packageName = '@contoso/Portals', site = {}, scripts = {} } = {}) {
  const directory = await tempDir('paqvilo-hand-written-');
  const portal = createFixture();
  t.after(async () => {
    portal.cleanup();
    await fs.rm(directory, { recursive: true, force: true });
  });
  await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ name: packageName, scripts }));
  await fs.writeFile(
    path.join(directory, 'paqvilo.config.yml'),
    YAML.stringify({
      sites: {
        portal: { source: portal.dir, environments: { dev: 'https://contoso-dev.example.invalid' }, ...site },
      },
    }),
  );
  return directory;
}

test('--workspace-only needs no scaffold marker and keeps an edited workspace', async (t) => {
  const directory = await handWritten(t, { scripts: { build: 'node build.mjs' } });
  const manifest = await fs.readFile(path.join(directory, 'package.json'), 'utf8');
  await assert.rejects(refreshEditor(directory, { processEnv: {} }), /add --workspace-only, or set "paqvilo"/);
  assert.equal(await exists(path.join(directory, '.vscode')), false);

  const first = await refreshEditor(directory, { workspaceOnly: true, processEnv: {} });
  assert.deepEqual(first.created, ['portals.code-workspace']);
  // The project's own scripts stay its own: nothing is proposed.
  assert.deepEqual(first.scriptChanges, []);
  assert.equal(await exists(path.join(directory, '.vscode')), false);
  assert.equal(await fs.readFile(path.join(directory, 'package.json'), 'utf8'), manifest);
  const file = path.join(directory, 'portals.code-workspace');
  const workspace = await readJson(file);
  assert.equal(workspace.folders[0].path, directory);

  const edited = JSON.stringify({ ...workspace, settings: { 'editor.wordWrap': 'on' } });
  await fs.writeFile(file, edited);
  const second = await refreshEditor(directory, { workspaceOnly: true, processEnv: {} });
  assert.deepEqual(second.conflicts, [
    { file: 'portals.code-workspace', generated: 'portals.generated.code-workspace' },
  ]);
  assert.equal(await fs.readFile(file, 'utf8'), edited);
  assert.equal(await exists(path.join(directory, 'portals.generated.code-workspace')), true);
});

test('a hand-written project is offered updates of generated commands only', async (t) => {
  const script =
    'paqvilo mirage dev --config ./paqvilo.config.yml --headed --profile mirage --preset-mode bootstrap --site portal --portals selected';
  const directory = await handWritten(t, {
    packageName: 'contoso',
    site: { mirage: { profiles: { 'team-a': { startPath: '/' } } } },
    scripts: { 'mirage:dev:portal': script },
  });
  const report = await refreshEditor(directory, { workspaceOnly: true, processEnv: {} });
  assert.deepEqual(report.created, ['contoso.code-workspace']);
  assert.deepEqual(
    report.scriptChanges.map((change) => [change.action, change.name, change.custom]),
    [['update', 'mirage:dev:portal', false]],
  );
});

test('standalone project files of the folder get an editor task each', async (t) => {
  const root = await tempDir('paqvilo-standalone-editor-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'project');
  await prepareProject(directory, { name: 'contoso', noPack: true, sites: ['portal'] });
  await fs.mkdir(path.join(directory, 'sources/portal-portal'), { recursive: true });
  const write = (name, body) => fs.writeFile(path.join(directory, name), body);
  await write('mirage.api.project.yml', 'version: 2\nruntime: { kind: dataverse-api }\n');
  await write('mirage.project.json', JSON.stringify({ version: 2, runtime: { kind: 'model-driven' } }));
  await write('mirage.portal.project.yml', 'version: 2\nportals: [{ id: main, path: ./sources/portal-portal }]\n');
  await write('mirage.broken.project.yml', 'version: [\n');
  await write('tsconfig.project.json', '{ not a project');

  const report = await refreshEditor(directory, { processEnv: {} });
  const { tasks } = await readJson(path.join(directory, '.vscode/tasks.json'));
  const standalone = tasks.filter((task) => task.args?.includes('--project'));
  assert.deepEqual(
    standalone.map((task) => task.label),
    ['Contoso: mirage:dev (mirage.api.project.yml)', 'Contoso: mirage:dev (mirage.project.json)'],
  );
  const [api] = standalone;
  assert.equal(api.type, 'process');
  assert.equal(api.isBackground, true);
  assert.deepEqual(api.problemMatcher, STANDALONE_PROBLEM_MATCHER);
  assert.deepEqual(api.args.slice(1), [
    'mirage',
    'dev',
    '--project',
    '${workspaceFolder}/mirage.api.project.yml',
    '--headed',
    '--browser',
    'msedge',
    '--browser-profile',
    'mirage',
  ]);
  assert.deepEqual(
    report.pathWarnings.map((warning) => [warning.code, warning.file]),
    [['EDITOR_PROJECT_UNREADABLE', 'mirage.broken.project.yml']],
  );
  // The workspace alone writes no task, so it reads no project file.
  assert.deepEqual((await refreshEditor(directory, { workspaceOnly: true, processEnv: {} })).pathWarnings, []);
});

test('editor tasks and shortcuts keep the browser settings of a project file, and npm hooks get no task', async (t) => {
  const root = await tempDir('paqvilo-editor-browser-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'project');
  await prepareProject(directory, { name: 'contoso', noPack: true, sites: ['portal'] });
  await fs.mkdir(path.join(directory, 'sources/portal-portal'), { recursive: true });
  const write = (name, body) => fs.writeFile(path.join(directory, name), body);
  const api = 'version: 2\nruntime: { kind: dataverse-api }\n';
  await write('mirage.api.project.yml', api + 'browser: { profile: api }\n');
  // The personal file counts as the shared one does, also for the channel and the window.
  await write('mirage.own.project.yml', api);
  await write('mirage.own.project.local.yml', 'browser: { profile: mine, channel: chrome, headless: true }\n');
  // A site's linked project: its generated dev commands must not replace its profile either.
  await write(
    'mirage.portal.project.yml',
    'version: 2\nbrowser: { profile: linked }\nportals: [{ id: main, path: ./sources/portal-portal }]\n',
  );
  const config = path.join(directory, 'paqvilo.config.yml');
  const catalogue = YAML.parse(await fs.readFile(config, 'utf8'));
  catalogue.sites.portal.mirage = { ...catalogue.sites.portal.mirage, project: 'mirage.portal.project.yml' };
  await fs.writeFile(config, YAML.stringify(catalogue));
  const manifestFile = path.join(directory, 'package.json');
  const manifest = await readJson(manifestFile);
  Object.assign(manifest.scripts, {
    pretest: 'echo',
    posttest: 'echo',
    'prepare:data': 'echo',
    preview: 'echo',
    'test:unit': 'echo',
    'pretest:unit': 'echo',
  });
  await fs.writeFile(manifestFile, JSON.stringify(manifest));

  const report = await refreshEditor(directory, { processEnv: {} });
  const { tasks } = await readJson(path.join(directory, '.vscode/tasks.json'));
  const scripts = tasks.filter((task) => task.command === 'npm').map((task) => task.args[1]);
  assert.deepEqual(
    ['pretest', 'posttest', 'pretest:unit', 'prepare:data', 'preview', 'test:unit'].filter((name) =>
      scripts.includes(name),
    ),
    ['prepare:data', 'preview', 'test:unit'],
  );
  const args = (suffix) => tasks.find((task) => task.label === `Contoso: ${suffix}`).args.slice(1);
  const project = (file) => ['mirage', 'dev', '--project', '${workspaceFolder}/' + file];
  assert.deepEqual(args('mirage:dev (mirage.api.project.yml)'), [
    ...project('mirage.api.project.yml'),
    '--headed',
    '--browser',
    'msedge',
  ]);
  assert.deepEqual(args('mirage:dev (mirage.own.project.yml)'), project('mirage.own.project.yml'));
  for (const name of ['mirage:dev', 'mirage:dev:portal', 'mirage:dev:debug', 'mirage:dev:portal:debug'])
    assert.equal(args(name).includes('--profile'), false, name);
  // Lense reads no project file.
  assert.equal(args('dev:portal')[args('dev:portal').indexOf('--profile') + 1], 'lense');
  const proposals = report.scriptChanges.filter((change) => change.name.startsWith('mirage:dev'));
  assert.deepEqual(
    proposals.map((change) => [change.name, change.action, change.custom, change.proposed.includes('--profile')]),
    [
      ['mirage:dev', 'update', false, false],
      ['mirage:dev:portal', 'update', false, false],
    ],
  );

  // An attached browser takes no debugger port, so the debug commands start the toolkit's browser on theirs.
  await write(
    'mirage.portal.project.yml',
    'version: 2\nbrowser: { cdpUrl: msedge }\nportals: [{ id: main, path: ./sources/portal-portal }]\n',
  );
  const attached = await refreshEditor(directory, { processEnv: {} });
  const refreshed = (await readJson(path.join(directory, '.vscode/tasks.json'))).tasks;
  const options = async (suffix) => {
    const command = refreshed.find((task) => task.label === `Contoso: ${suffix}`).args.slice(2);
    const args = command.map((arg) => arg.replace('${workspaceFolder}', directory));
    const { values } = parseOptions({ args, options: LENSE_OPTIONS, allowPositionals: true });
    return (await mirageCommandConfiguration(values, 'dev', { env: {}, checkSource: false })).browser;
  };
  const plain = await options('mirage:dev:portal');
  assert.deepEqual([plain.cdpUrl, plain.profile, plain.debugPort], ['msedge', null, null]);
  const debug = await options('mirage:dev:portal:debug');
  assert.deepEqual([debug.cdpUrl, debug.profile, debug.debugPort], [null, 'mirage', 9223]);
  assert.equal(
    attached.scriptChanges.find((change) => change.name === 'mirage:dev:portal:debug').proposed,
    'npm run mirage:dev:portal -- --profile mirage --debug-port 9223',
  );
  // Applied proposals are recognized as generated and give no further change.
  for (const change of attached.scriptChanges) manifest.scripts[change.name] = change.proposed;
  await fs.writeFile(manifestFile, JSON.stringify(manifest));
  assert.deepEqual((await refreshEditor(directory, { processEnv: {} })).scriptChanges, []);
});
