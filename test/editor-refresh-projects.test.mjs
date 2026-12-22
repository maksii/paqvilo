// @test-kind contract: hand-written projects get an editor workspace, and standalone project files get editor tasks
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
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
