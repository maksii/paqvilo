// @test-kind contract: Mirage starts the selected checkout in the child, isolates its state and stops recorded owners without Git.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { connectRuntime } from '../mirage/testing/runtime.mjs';
import { resolveReportInputs } from '../mirage/bootstrap-report.mjs';
import { runMirageCommand } from '../mirage/cli-command.mjs';
import { catalogueStateFile } from '../mirage/lib/source-state.mjs';
import { loadCatalogue, loadConfig } from '../lense/config.mjs';
import { standaloneCatalogueConfiguration } from '../lense/standalone-mirage.mjs';
import { fixtureStatusURL, workspace } from './mirage-stop-workspace.mjs';

test('a profile follows the selected environment into a real Mirage child and can stop after its root disappears', async (t) => {
  const work = await workspace(t);
  const repo = path.join(work.defaults, 'portal');
  const stage = path.join(work.directory, 'stage profile');
  const config = path.join(work.directory, 'catalogue.json');
  const git = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true, encoding: 'utf8' });
  git('worktree', 'add', '-q', '-b', 'test-stage', stage);
  const local = path.join(stage, 'web-files', 'Site-Logo');
  const edit = '<svg xmlns="http://www.w3.org/2000/svg"><title>Uncommitted stage</title></svg>';
  await fs.writeFile(local, edit);
  const site = {
    source: '.',
    environments: { test: { url: 'https://test.invalid', sourceProfile: 'preview' } },
    sourceProfiles: { preview: { portal: { branch: 'test-stage' } } },
    mirage: { port: 0 },
  };
  const save = () => fs.writeFile(config, JSON.stringify({ sourceRoot: repo, sites: { sample: site } }));
  await save();
  const target = ['--config', config, '--site', 'sample', '--env', 'test'];
  const command = async (action, extra = []) => {
    const r = await work.run(['mirage', action, ...target, ...extra, '--json']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return JSON.parse(r.stdout);
  };
  const preview = await work.start(target);
  assert.equal(await fs.realpath(preview.sourceDir), await fs.realpath(stage));
  assert.equal(preview.sourceSelection.portal.dirty, true);
  const connected = await connectRuntime({ config, site: 'sample', env: 'test', sourceProfile: 'preview' });
  assert.equal(connected.origin, new URL(fixtureStatusURL(preview)).origin);
  assert.equal(
    await (await fetch(new URL('/Logo.svg', fixtureStatusURL(preview)), { redirect: 'error' })).text(),
    edit,
  );
  const custom = async (url) =>
    catalogueStateFile(
      work.directory,
      await loadConfig({ config, site: 'sample', url, 'source-profile': 'preview' }, {}),
    );
  assert.notEqual(await custom('https://one.invalid/'), await custom('https://two.invalid/'));
  const ordinary = await work.start([...target, '--source-profile', 'default']);
  assert.equal(await fs.realpath(ordinary.sourceDir), await fs.realpath(repo));
  assert.notEqual(ordinary.stateFile, preview.stateFile);
  const drift = async (session) =>
    (await (await fetch(new URL('/_sim/api/status', session.adminUrl))).json()).running.configuration;
  site.environments.test.sourceProfile = 'default';
  await save();
  assert.equal((await drift(preview)).changed, true);
  assert.deepEqual(await drift(ordinary), { changed: false, settings: [] });
  site.environments.test.sourceProfile = 'preview';
  await save();
  assert.deepEqual(await drift(preview), { changed: false, settings: [] });
  assert.equal((await work.start(target)).pid, preview.pid);
  const selected = ['--source-profile', 'preview'];
  assert.deepEqual(
    (await command('stop', selected)).stopped.map((row) => row.pid),
    [preview.pid],
  );
  const restarted = await work.start([...target, ...selected]);
  assert.equal(restarted.stateFile, preview.stateFile);
  assert.equal(await fs.readFile(local, 'utf8'), edit);
  site.sourceProfiles.preview.portal.repo = 'removed';
  await save();
  assert.deepEqual(await drift(restarted), { changed: true, settings: [], loadable: false });
  const status = await command('status', selected);
  assert.deepEqual(
    status.sessions.map((s) => [s.pid, s.sourceSelection.portal.branch]),
    [[restarted.pid, 'test-stage']],
  );
  assert.deepEqual(
    (await command('stop', selected)).stopped.map((row) => row.pid),
    [restarted.pid],
  );
  assert.deepEqual(
    (await command('stop', ['--source-profile', 'default'])).stopped.map((row) => row.pid),
    [ordinary.pid],
  );
});

async function directProfile(t) {
  const { directory, defaults } = await workspace(t);
  const config = path.join(directory, 'direct.json');
  const roots = ['one', 'two'].map((name) => path.join(directory, name));
  for (const root of roots) await fs.mkdir(root);
  const site = {
    source: '.',
    environments: { dev: 'https://one.invalid' },
    sourceProfile: 'current',
    sourceProfiles: { current: { portal: { repo: path.join(defaults, 'portal') } } },
  };
  const save = () => fs.writeFile(config, JSON.stringify({ sites: { sample: site } }));
  return { directory, config, roots, site, save };
}

test('preflight compares the state of the site and source profile that serve selects, also without --site', async (t) => {
  const { directory, config, roots, site, save } = await directProfile(t);
  site.source = site.sourceProfiles.current.portal.repo;
  site.mirage = { solutionRoots: [roots[0]] };
  const stateRoot = path.join(directory, '.paqvilo', 'simulator');
  const preflight = async (...args) => {
    const errors = [];
    const code = await runMirageCommand(['preflight', '--config', config, ...args], {
      cwd: directory,
      stdout: { write() {} },
      stderr: { write: (line) => errors.push(line) },
    });
    return { code, text: errors.join('') };
  };
  const reads = async (state, ...args) => {
    await fs.mkdir(path.dirname(state), { recursive: true });
    await fs.writeFile(state, '{broken');
    for (const selection of [args, ['--site', 'sample', ...args]]) {
      const { code, text } = await preflight(...selection);
      assert.equal(code, 2, text);
      assert.ok(text.includes(state), `${selection.join(' ')}: ${text}`);
    }
    await fs.rm(state);
  };
  await save();
  await reads(catalogueStateFile(stateRoot, await loadConfig({ config, site: 'sample' }, {}), [roots[0]]));
  await reads(path.join(stateRoot, 'sample', 'state.json'), '--source-profile', 'default');
});

test('direct render does not start the catalogue site companions', async (t) => {
  const { directory, config, site, save } = await directProfile(t);
  site.mirage = { companionServices: [{ name: 'worker', command: [process.execPath, 'absent.mjs'] }] };
  await save();
  const errors = [];
  const code = await runMirageCommand(
    ['render', '--config', config, '--site', 'sample', '--state-dir', directory, '--path', '/'],
    { stdout: { write() {} }, stderr: { write: (line) => errors.push(line) } },
  );
  assert.equal(code, 0, errors.join(''));
});

test('direct render keeps state separate for different reference origins and reversed explicit Solution layers', async (t) => {
  const { directory, config, roots, save } = await directProfile(t);
  await save();
  const render = async (origin, layers) => {
    const errors = [];
    const code = await runMirageCommand(
      [
        'render',
        '--config',
        config,
        '--state-dir',
        directory,
        '--origin',
        origin,
        '--solution-order',
        'explicit',
        ...layers.flatMap((root) => ['--solution-root', root]),
        '--path',
        '/',
      ],
      { stdout: { write() {} }, stderr: { write: (line) => errors.push(line) } },
    );
    assert.equal(code, 0, errors.join(''));
    return (await fs.readdir(path.join(directory, 'simulator/sample/sources'))).length;
  };
  assert.equal(await render('https://one.invalid', roots), 1);
  assert.equal(await render('https://two.invalid', roots), 2);
  assert.equal(await render('https://two.invalid', roots.toReversed()), 3);
});

test('profile state and bootstrap cache follow the same Solution order for catalogue and CLI roots', async (t) => {
  const { config, roots, site, save } = await directProfile(t);
  site.mirage = { solutionRoots: roots, solutionOrder: 'explicit' };
  await save();
  const render = async (cliRoots, order, expectedOrder) => {
    const report = await resolveReportInputs({ config, 'solution-root': cliRoots, 'solution-order': order });
    assert.equal(report.rootSource, cliRoots ? 'cli' : 'catalogue');
    assert.deepEqual(report.solutionRoots, cliRoots ?? site.mirage.solutionRoots);
    assert.equal(report.order, expectedOrder);
    const errors = [];
    const code = await runMirageCommand(
      [
        'render',
        '--config',
        config,
        ...(order ? ['--solution-order', order] : []),
        ...(cliRoots ?? []).flatMap((root) => ['--solution-root', root]),
      ],
      { stdout: { write() {} }, stderr: { write: (line) => errors.push(line) } },
    );
    assert.equal(code, 0, errors.join(''));
    const stateFile = path.resolve(path.dirname(report.cacheFile), '..', 'state.json');
    await fs.access(stateFile);
    return stateFile;
  };
  const derived = await render(undefined, 'derived', 'derived');
  const explicit = await render(undefined, undefined, 'explicit');
  assert.notEqual(explicit, derived);
  const reversed = await render(roots.toReversed(), undefined, 'explicit');
  assert.notEqual(reversed, explicit);
  assert.equal(await render(roots.toReversed(), 'derived', 'derived'), derived);
  site.mirage.solutionOrder = 'derived';
  await save();
  assert.equal(await render(undefined, 'explicit', 'explicit'), explicit);
  assert.equal(await render(roots.toReversed(), 'explicit', 'explicit'), reversed);
});

test('bootstrap-report rejects Solution order overrides when a project supplies the order', async (t) => {
  const { directory, defaults, run } = await workspace(t);
  const project = path.join(directory, 'project.json');
  const portals = [{ id: 'sample', path: path.join(defaults, 'portal') }];
  await fs.writeFile(project, JSON.stringify({ version: 1, portals, solutions: [], solutionOrder: 'derived' }));
  assert.equal((await resolveReportInputs({ project })).order, 'derived');
  for (const order of ['explicit', 'bogus']) {
    const result = await run([
      'mirage',
      'bootstrap-report',
      '--project',
      project,
      '--solution-order',
      order,
      '--no-cache',
      '--json',
    ]);
    assert.equal(result.status, 1, order);
    assert.equal(result.stderr, '');
    assert.equal(
      JSON.parse(result.stdout).error.message,
      '--solution-order is supplied by the project configuration (solutionOrder).',
    );
  }
});

test('standalone Mirage keeps the ordered Solution checkout separate from the portal and honours explicit roots', async (t) => {
  const work = await workspace(t);
  const config = path.join(work.directory, 'sources.json');
  const repo = path.join(work.alternate, 'portal');
  const stage = path.join(work.directory, 'solutions checkout');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'solution-stage', stage], { cwd: repo, windowsHide: true });
  const layers = ['upper', 'lower'];
  const selected = layers.map((name) => path.join(stage, name));
  for (const root of selected) await fs.mkdir(root);
  const site = {
    source: 'portal',
    defaultEnv: 'prod',
    environments: { prod: 'https://prod.invalid', dev: { url: 'https://dev.invalid', sourceProfile: 'integrate' } },
    sourceProfiles: { integrate: { solutions: { repo, branch: 'solution-stage' } } },
    mirage: { solutionRoots: layers, solutionOrder: 'explicit', port: 0 },
  };
  await fs.writeFile(config, JSON.stringify({ sourceRoot: work.defaults, sites: { sample: site } }));
  const catalogue = loadCatalogue({ config }, { PAQVILO_SITE: 'sample', PAQVILO_ENV: 'dev' });
  const cfg = standaloneCatalogueConfiguration(catalogue, 'sample');
  assert.equal(cfg.envName, 'dev');
  const implicit = loadCatalogue({ config }, { PAQVILO_ENV: 'dev' });
  assert.equal(standaloneCatalogueConfiguration(implicit, 'sample').envName, 'dev');
  assert.deepEqual(cfg.mirageConfig.solutionRoots, selected);
  assert.throws(() => standaloneCatalogueConfiguration(catalogue, 'sample', { env: 'typo' }), /Unknown environment/);
  const args = ['--runtime', 'dataverse-api', '--config', config, '--site', 'sample', '--env', 'dev'];
  const asRuntime = (kind) =>
    catalogueStateFile(work.directory, standaloneCatalogueConfiguration(catalogue, 'sample', { runtime: kind }));
  assert.notEqual(asRuntime('model-driven'), asRuntime('dataverse-api'));
  const start = await work.start(args);
  assert.equal(start.sourceSelection.solutions.branch, 'solution-stage');
  assert.deepEqual(start.solutionRoots, selected);
  assert.equal(start.sourceDir, null);
  const override = await work.run(['mirage', 'inspect', ...args, '--solution-root', selected[1]]);
  assert.equal(override.status, 0, override.stderr);
  const report = JSON.parse(override.stdout);
  assert.deepEqual(report.solutions, [selected[1]]);
  assert.equal(report.sourceSelection.solutions, undefined);
  const stop = await work.run(['mirage', 'stop', ...args, '--source-profile', 'integrate', '--json']);
  assert.equal(stop.status, 0, stop.stderr);
  assert.deepEqual(
    JSON.parse(stop.stdout).stopped.map((s) => s.pid),
    [start.pid],
  );
});
