// @test-kind contract: editor shortcuts of a site with Mirage startup profiles do not claim --profile, and tasks start each profile
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { prepareProject } from '../lense/project-scaffold.mjs';
import { refreshEditor } from '../lense/project-editor.mjs';
import { inspectProjectAdoption } from '../lense/project-check.mjs';
import { developmentScript, developmentWorkflows, developmentScriptDrift } from '../lense/project-workflows.mjs';
import { loadConfig } from '../lense/config.mjs';
import { catalogueArgs } from '../lense/commands/mirage.mjs';
import { tempDir } from './fixture.mjs';

const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));
const PROFILES = { 'team-a': { startPath: '/' }, 'team-b': { startPath: '/' } };

/** A generated project with a site that declares startup profiles and one that declares none. */
async function fixture(t) {
  const root = await tempDir('paqvilo-editor-profiles-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'project');
  await prepareProject(directory, { name: 'contoso', noPack: true, sites: ['portal', 'plain'] });
  for (const site of ['portal', 'plain']) {
    const source = path.join(directory, `sources/${site}-portal`);
    await fs.mkdir(path.join(source, 'web-pages'), { recursive: true });
    await fs.writeFile(path.join(source, 'website.yml'), 'adx_name: Contoso\n');
  }
  const configFile = path.join(directory, 'paqvilo.config.yml');
  const config = YAML.parse(await fs.readFile(configFile, 'utf8'));
  config.sites.portal.mirage.profiles = PROFILES;
  await fs.writeFile(configFile, YAML.stringify(config));
  return { directory, configFile };
}

const tokens = (command) => command.split(' ');
const valueOf = (args, option) => (args.includes(option) ? args[args.indexOf(option) + 1] : null);

test('only the commands that reach a profiled site choose the browser profile with --browser-profile', () => {
  const workflows = developmentWorkflows({
    sites: ['portal', 'plain'],
    startupProfiles: { portal: ['team-a'], plain: [] },
  });
  for (const name of ['mirage:dev', 'mirage:dev:portal']) {
    for (const suffix of ['', ':debug']) {
      const { args } = workflows[name + suffix];
      assert.equal(args.includes('--profile'), false, name + suffix);
      assert.equal(valueOf(args, '--browser-profile'), 'mirage');
    }
  }
  const plain = developmentWorkflows({ sites: ['portal', 'plain'] });
  for (const name of ['mirage:dev:plain', 'mirage:dev:plain:debug', 'dev', 'dev:portal', 'dev:pick'])
    assert.deepEqual(workflows[name], plain[name], name);
  assert.equal(valueOf(plain['mirage:dev:portal'].args, '--profile'), 'mirage');
  // A startup profile with the browser profile's own name keeps the command that already starts it.
  const named = developmentWorkflows({ sites: ['portal'], startupProfiles: { portal: ['mirage', 'team-a'] } });
  assert.deepEqual(named, developmentWorkflows({ sites: ['portal'] }));
});

test('with --portals all a startup profile named mirage starts on its own site, unless another site refuses the name', () => {
  const all = (startupProfiles) =>
    developmentWorkflows({ sites: ['portal', 'plain'], startupProfiles })['mirage:dev'].args;
  // The site without startup profiles takes the name as the browser profile and passes no startup profile on.
  const args = all({ portal: ['mirage'], plain: [] });
  assert.equal(valueOf(args, '--portals'), 'all');
  assert.equal(valueOf(args, '--profile'), 'mirage');
  assert.equal(args.includes('--browser-profile'), false);
  const site = (profiles) => catalogueArgs({ mirageConfig: { profiles } }, { profile: 'mirage' }).profile;
  assert.equal(site({ mirage: { startPath: '/' } }), 'mirage');
  assert.equal(site(undefined), undefined);
  // A site whose startup profiles have other names would refuse --profile mirage when it is the selected one.
  const mixed = all({ portal: ['mirage'], plain: ['team-a'] });
  assert.equal(mixed.includes('--profile'), false);
  assert.equal(valueOf(mixed, '--browser-profile'), 'mirage');
});

test('--browser-profile names the browser profile beside a startup profile', async (t) => {
  const fx = await fixture(t);
  const load = (options) =>
    loadConfig({ config: fx.configFile, site: 'portal', env: 'dev', ...options }, {}, { mirageLaunch: true });
  assert.equal((await load({ 'browser-profile': 'mirage' })).browser.profile, 'mirage');
  assert.equal((await load({ 'browser-profile': 'mirage', profile: 'team-a' })).browser.profile, 'mirage');
  assert.equal((await load({ 'browser-profile': 'review', profile: 'other' })).browser.profile, 'review');
  assert.equal((await load({ profile: 'team-a' })).browser.profile, (await load({})).browser.profile);
});

test('refresh and the completion check flag shortcuts that pass --profile mirage, and add a task per profile', async (t) => {
  const fx = await fixture(t);
  const manifestFile = path.join(fx.directory, 'package.json');
  const before = await fs.readFile(manifestFile, 'utf8');
  const { scripts } = JSON.parse(before);
  assert.equal(valueOf(tokens(scripts['mirage:dev:portal']), '--profile'), 'mirage');

  const report = await refreshEditor(fx.directory, { processEnv: {} });
  assert.equal(await fs.readFile(manifestFile, 'utf8'), before);
  const flagged = ['mirage:dev', 'mirage:dev:debug', 'mirage:dev:portal', 'mirage:dev:portal:debug'];
  const updates = report.scriptChanges.filter((change) => change.action === 'update');
  // A debug shortcut runs its base script, so it needs no change of its own.
  assert.deepEqual(
    updates.map((change) => change.name),
    flagged.filter((name) => !name.endsWith(':debug')),
  );
  for (const change of updates) {
    assert.equal(change.custom, false, change.name);
    assert.equal(change.requiresReview, false);
    assert.match(change.reason, /--profile mirage, which names a startup profile/);
    assert.equal(valueOf(tokens(change.proposed), '--browser-profile'), 'mirage');
  }

  const checked = inspectProjectAdoption(fx.directory, { processEnv: {} });
  assert.deepEqual(
    checked.diagnostics
      .filter((entry) => entry.code === 'DEVELOPMENT_SCRIPT_DRIFT')
      .map((entry) => [entry.script, entry.severity]),
    [
      ['mirage:dev', 'error'],
      ['mirage:dev:portal', 'error'],
    ],
  );

  const { tasks } = await readJson(path.join(fx.directory, '.vscode/tasks.json'));
  const byLabel = new Map(tasks.map((task) => [task.label, task]));
  for (const id of Object.keys(PROFILES)) {
    const task = byLabel.get(`Contoso: mirage:dev:portal:${id}`);
    assert.equal(task.type, 'process');
    assert.equal(task.isBackground, true);
    assert.equal(valueOf(task.args, '--profile'), id);
    assert.equal(valueOf(task.args, '--browser-profile'), 'mirage');
    assert.equal(valueOf(task.args, '--site'), 'portal');
    assert.equal(task.args.includes('--preset-mode'), false);
  }
  assert.equal(
    [...byLabel.keys()].some((label) => label.includes('mirage:dev:plain:team')),
    false,
  );
  // The old scripts are recognised as generated, so their tasks are the new commands rather than npm tasks.
  assert.equal(
    tasks.some((task) => task.command === 'npm' && task.args[1].startsWith('mirage:dev')),
    false,
  );

  // Once the proposals are applied there is nothing left, also after the profiles are removed again.
  const manifest = JSON.parse(before);
  for (const change of updates) manifest.scripts[change.name] = change.proposed;
  const startupProfiles = { portal: ['team-a', 'team-b'], plain: [] };
  const sites = ['portal', 'plain'];
  assert.deepEqual(developmentScriptDrift({ scripts: manifest.scripts, sites, startupProfiles }), []);
  const removed = developmentScriptDrift({ scripts: manifest.scripts, sites });
  assert.deepEqual(
    removed.map((change) => [change.name, change.custom]),
    [
      ['mirage:dev', false],
      ['mirage:dev:portal', false],
    ],
  );
});

test('a project without startup profiles keeps the same shortcuts', () => {
  const workflows = developmentWorkflows({ sites: ['alpha'], startupProfiles: { alpha: [] } });
  assert.equal(
    developmentScript('mirage:dev:alpha', workflows['mirage:dev:alpha']),
    'paqvilo mirage dev --config ./paqvilo.config.yml --headed --profile mirage --preset-mode bootstrap --site alpha --portals selected',
  );
});

test('a startup profile named debug keeps the debugger task of its site', async (t) => {
  const fx = await fixture(t);
  const config = YAML.parse(await fs.readFile(fx.configFile, 'utf8'));
  config.sites.portal.mirage.profiles = { debug: { startPath: '/' }, 'team-a': { startPath: '/' } };
  await fs.writeFile(fx.configFile, YAML.stringify(config));
  await refreshEditor(fx.directory, { processEnv: {} });
  const { tasks } = await readJson(path.join(fx.directory, '.vscode/tasks.json'));
  const { configurations } = await readJson(path.join(fx.directory, '.vscode/launch.json'));
  const task = (name) => tasks.filter((item) => item.label === `Contoso: ${name}`);
  const [debugging, ...more] = task('mirage:dev:portal:debug');
  assert.deepEqual(more, []);
  assert.equal(valueOf(debugging.args, '--debug-port'), '9223');
  assert.equal(debugging.args.includes('--profile'), false);
  assert.ok(configurations.some((item) => item.port === 9223 && item.preLaunchTask === debugging.label));
  assert.equal(valueOf(task('mirage:dev:portal:profile:debug')[0].args, '--profile'), 'debug');
  assert.equal(valueOf(task('mirage:dev:portal:team-a')[0].args, '--profile'), 'team-a');
});
