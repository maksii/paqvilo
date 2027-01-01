// @test-kind contract: Mirage-only catalogue sites are accepted by the offline Lense commands and kept out of Lense targets and audits.
// A catalogue site from the setup `model-driven` template (no portal export, no environment) is a Mirage-only site:
// init --check, lense list/doctor and mirage init accept it, and portals=all leaves it out of the Lense targets.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { renderTemplate } from '../lense/setup/templates.mjs';
import { mirageOnlySite, loadCatalogue } from '../lense/config.mjs';
import { loadDevTargets } from '../lense/dev-targets.mjs';
import { withProcessSlot } from '../mirage/test/process-slots.mjs';
import { developmentScriptDrift, developmentWorkflows } from '../lense/project-workflows.mjs';
import { inspectProjectAdoption } from '../lense/project-check.mjs';
import { prepareProject } from '../lense/project-scaffold.mjs';
import { refreshEditor } from '../lense/project-editor.mjs';
import { tempDirSync } from './fixture.mjs';

const cli = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_') && !/^GIT_/i.test(key)),
);
const runIn = (cwd, ...args) =>
  withProcessSlot(
    () =>
      new Promise((resolve) =>
        execFile(
          process.execPath,
          [cli, ...args],
          { cwd, env, encoding: 'utf8', windowsHide: true },
          (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr }),
        ),
      ),
  );

const run = (...args) => runIn(undefined, ...args);

function fixture(t) {
  const dir = tempDirSync('paqvilo-mirage-only-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  fs.mkdirSync(path.join(dir, 'solutions', 'x_core', 'Other'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'solutions', 'x_core', 'Other', 'Solution.xml'),
    '<ImportExportXml><SolutionManifest><UniqueName>InventedCore</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  );
  const catalogue = renderTemplate('catalogue', 'model-driven', { id: 'org', root: './solutions/x_core' });
  const file = path.join(dir, 'paqvilo.config.json');
  fs.writeFileSync(file, JSON.stringify(catalogue, null, 2));
  return { dir, file };
}

test('the model-driven template site needs no portal export and no environment', async (t) => {
  const { file } = fixture(t);
  assert.equal(mirageOnlySite(loadCatalogue({ config: file }).sites.org), true);
  // The commands only read the catalogue, so they run concurrently.
  const [check, list, doctor, init] = await Promise.all([
    run('init', path.dirname(file), '--check', '--config', file, '--json'),
    run('lense', 'list', '--config', file, '--json'),
    run('lense', 'doctor', '--config', file, '--all', '--mirage', '--json'),
    run('mirage', 'init', '--config', file, '--site', 'org', '--json'),
  ]);
  assert.equal(check.status, 0, check.stdout + check.stderr);
  assert.deepEqual(JSON.parse(check.stdout).todo, []);
  assert.equal(list.status, 0, list.stdout + list.stderr);
  const listed = JSON.parse(list.stdout);
  assert.equal(listed.ok, true);
  assert.equal(listed.sites[0].mirageOnly, true);
  assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
  const report = JSON.parse(doctor.stdout).reports[0];
  assert.equal(report.runtime, 'model-driven');
  assert.equal(report.mirage.ready, true);
  assert.equal(init.status, 0, init.stdout + init.stderr);
  assert.deepEqual(JSON.parse(init.stdout).writesFiles, []);
});

test('a Mirage command in the folder of the catalogue takes its default site, also when that site has no portal', async (t) => {
  const { dir, file } = fixture(t);
  fs.renameSync(file, path.join(dir, 'paqvilo.config.yml'));
  const other = path.join(dir, 'other-checkout');
  fs.mkdirSync(other);
  const [inspected, elsewhere, startElsewhere, checked, refused] = await Promise.all([
    runIn(dir, 'mirage', 'inspect'),
    runIn(dir, 'mirage', 'inspect', '--repo', other),
    runIn(dir, 'mirage', 'start', '--repo', other, '--json'),
    runIn(dir, 'mirage', 'preflight', '--json'),
    runIn(dir, 'lense', 'resources', '--json'),
  ]);
  assert.equal(inspected.status, 0, inspected.stdout + inspected.stderr);
  assert.equal(JSON.parse(inspected.stdout).runtime.kind, 'model-driven');
  assert.equal(JSON.parse(checked.stdout).runtime.kind, 'model-driven', checked.stdout);
  assert.match(refused.stdout + refused.stderr, /it is not a Lense target/, 'Lense still has no target there');
  // --repo names a portal checkout, which this site does not have: it is not left out without a word.
  for (const answer of [elsewhere, startElsewhere]) assert.notEqual(answer.status, 0, answer.stdout);
  const started = await runIn(dir, 'mirage', 'start', '--port', '0', '--json');
  const stopped = await runIn(dir, 'mirage', 'stop', '--json');
  assert.equal(started.status, 0, started.stdout + started.stderr);
  assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
  assert.equal(JSON.parse(stopped.stdout).stopped.length, 1, stopped.stdout);
});

test('portals=all keeps a Mirage-only site out of the Lense targets', async (t) => {
  const { dir, file } = fixture(t);
  fs.mkdirSync(path.join(dir, 'portal', 'web-pages'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'portal', 'web-files'), { recursive: true });
  const catalogue = JSON.parse(fs.readFileSync(file, 'utf8'));
  catalogue.portals = 'all';
  catalogue.sites.portal = { source: './portal', environments: { local: 'http://127.0.0.1:9' } };
  fs.writeFileSync(file, JSON.stringify(catalogue));
  const { targets, initial } = await loadDevTargets({ config: file }, env);
  assert.deepEqual(
    targets.map((target) => target.siteName),
    ['portal'],
  );
  assert.equal(initial.siteName, 'portal');
  await assert.rejects(
    () => loadDevTargets({ config: file, site: 'org', portals: 'selected' }, env),
    (error) => error.code === 'mirage_only_site',
  );
});

test('portals=all with only Mirage-only sites: list succeeds and names them, the Lense targets refuse', async (t) => {
  const { file } = fixture(t);
  const catalogue = JSON.parse(fs.readFileSync(file, 'utf8'));
  catalogue.portals = 'all';
  fs.writeFileSync(file, JSON.stringify(catalogue));
  await assert.rejects(
    () => loadDevTargets({ config: file }, env),
    (error) => error.code === 'mirage_only_site' && /\(org\)/.test(error.message),
  );
  const list = await run('lense', 'list', '--config', file, '--json');
  assert.equal(list.status, 0, list.stdout + list.stderr);
  const listed = JSON.parse(list.stdout);
  assert.equal(listed.ok, true);
  assert.deepEqual(
    listed.sites.map((site) => [site.name, site.mirageOnly]),
    [['org', true]],
  );
});

test('audit --all skips a Mirage-only site as skipped and keeps the portal verdict under strict', async (t) => {
  const { dir, file } = fixture(t);
  fs.mkdirSync(path.join(dir, 'portal', 'web-pages'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'portal', 'website.yml'), 'adx_websiteid: site\nadx_name: Invented');
  fs.writeFileSync(
    path.join(dir, 'portal', 'web-pages', 'Home.webpage.yml'),
    'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /',
  );
  const catalogue = JSON.parse(fs.readFileSync(file, 'utf8'));
  const portal = { source: './portal', environments: { local: 'http://127.0.0.1:9' } };
  const mixed = path.join(dir, 'mixed.json');
  fs.writeFileSync(mixed, JSON.stringify({ ...catalogue, sites: { portal, org: catalogue.sites.org } }));
  const [strict, lax, onlyAll, onlySite] = await Promise.all([
    run('lense', 'audit', '--config', mixed, '--all', '--strict', '--json'),
    run('lense', 'audit', '--config', mixed, '--all', '--json'),
    run('lense', 'audit', '--config', file, '--all', '--json'),
    run('lense', 'audit', '--config', mixed, '--site', 'org', '--json'),
  ]);
  assert.equal(strict.status, 0, strict.stdout + strict.stderr);
  const report = JSON.parse(strict.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.complete, true);
  const byName = (name) => report.reports.find((item) => item.site === name);
  assert.equal(byName('org').skipped.code, 'mirage_only_site');
  assert.equal(byName('portal').coverage.complete, true);
  assert.equal(lax.status, 0, lax.stdout + lax.stderr);
  assert.equal(JSON.parse(lax.stdout).ok, true);
  // A catalogue of only Mirage-only sites, or an explicit --site naming one, is still a failed audit.
  assert.equal(onlyAll.status, 1);
  assert.equal(JSON.parse(onlyAll.stdout).ok, false);
  assert.match(onlyAll.stdout, /is a model-driven Mirage site without a portal/);
  assert.equal(onlySite.status, 1);
  assert.equal(JSON.parse(onlySite.stdout).ok, false);
});

/** A generated project whose sites are the given ones; readiness and tasks are read from its files. */
async function editorProject(t, sites) {
  const root = tempDirSync('paqvilo-mirage-only-editor-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const directory = path.join(root, 'project');
  await prepareProject(directory, { name: 'contoso', noPack: true });
  fs.writeFileSync(path.join(directory, 'paqvilo.config.yml'), JSON.stringify({ sites }));
  return directory;
}
const API_SITE = { mirage: { port: 0, runtime: { kind: 'dataverse-api' } } };
const PORTAL_SITE = { source: 'portal', environments: { dev: 'https://portal.contoso.com' }, mirage: { port: 0 } };
const names = (list) => list.map((item) => (item.label ?? item.name).replace('Contoso: ', ''));
const lenseNames = (list) => names(list).filter((name) => /^dev(?::|$)/.test(name));

test('editor tasks and readiness ask for no Lense command that a Mirage-only site refuses', async (t) => {
  const directory = await editorProject(t, { api: API_SITE, portal: PORTAL_SITE });
  await refreshEditor(directory, { processEnv: {} });
  const read = (file) => JSON.parse(fs.readFileSync(path.join(directory, '.vscode', file), 'utf8'));
  const { tasks } = read('tasks.json'),
    { configurations } = read('launch.json');
  assert.equal(
    lenseNames([...tasks, ...configurations]).some((name) => name.includes('api')),
    false,
  );
  assert.ok(lenseNames(tasks).includes('dev:portal:debug'));
  assert.ok(names(tasks).includes('mirage:dev:api:debug'));
  assert.ok(names(configurations).includes('mirage:dev:api:debug'));
  const drift = inspectProjectAdoption(directory, { processEnv: {} }).diagnostics.filter(
    (item) => item.code === 'DEVELOPMENT_SCRIPT_DRIFT',
  );
  assert.equal(
    drift.some((item) => /^dev:api/.test(item.script)),
    false,
  );
});

test('a project with Mirage-only sites has no Lense task at all', async (t) => {
  const directory = await editorProject(t, { api: API_SITE });
  await refreshEditor(directory, { processEnv: {} });
  const tasks = JSON.parse(fs.readFileSync(path.join(directory, '.vscode', 'tasks.json'), 'utf8')).tasks;
  const commands = tasks.filter((task) => task.type === 'process').map((task) => task.args.join(' '));
  assert.equal(
    commands.some((command) => /\blense dev\b/.test(command)),
    false,
  );
  assert.ok(names(tasks).includes('mirage:dev:api'));
});

test('a generated Lense shortcut of a site that has become Mirage-only is advice, not an error', () => {
  const sites = ['api', 'portal'];
  const options = { sites, portalSites: ['portal'] };
  const { args } = developmentWorkflows({ sites })['dev:api'];
  const [change, ...more] = developmentScriptDrift({
    ...options,
    scripts: { 'dev:api': `paqvilo ${args.join(' ')}` },
  }).filter((item) => item.name.startsWith('dev:api'));
  assert.deepEqual(more, []);
  assert.deepEqual([change.action, change.severity, change.custom], ['remove', 'warning', false]);
  assert.match(change.reason, /runs in Mirage only/);
});
