// @test-kind contract+security: source profiles select local files without changing Git, code trust or environment gates.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { loadCatalogue, loadConfig } from '../lense/config.mjs';
import { loadDevTargets } from '../lense/dev-targets.mjs';
import { refreshEditor } from '../lense/project-editor.mjs';
import { mirageCommandConfiguration } from '../lense/commands/mirage.mjs';
import { pickSiteAndEnv } from '../lense/prompt.mjs';
import { sourceWorktreeFixture } from './helpers/source-worktree.mjs';

function project(t) {
  const { configDir, repo, dev, git } = sourceWorktreeFixture(t);
  const config = path.join(configDir, 'paqvilo.config.yml');
  const stage = path.join(configDir, 'stage');
  git('worktree', 'add', '-qb', 'stage', stage);
  for (const folder of [repo, dev, stage]) {
    fs.mkdirSync(path.join(folder, 'site/web-files'));
    for (const solution of ['base', 'custom']) fs.mkdirSync(path.join(folder, solution));
  }
  const site = {
    source: 'site',
    defaultEnv: 'dev',
    environments: {
      prod: { url: 'https://prod.example.test', caution: true, sourceProfile: 'production' },
      dev: 'https://dev.example.test',
      test: { url: 'https://test.example.test', sourceProfile: 'staging' },
    },
    mirage: {
      solutionRoots: ['base', 'custom'],
      solutionOrder: 'explicit',
      pluginAssemblyBuilds: 'main/bin',
      dataPacks: ['./trusted.mjs'],
    },
    sourceProfile: 'development',
    sourceProfiles: {
      production: { portal: { branch: 'master' } },
      development: { portal: { branch: 'feature/dev' } },
      staging: { portal: { branch: 'stage' }, solutions: { branch: 'feature/dev' } },
      mixed: { portal: { branch: 'master' }, plugins: { branch: 'feature/dev' } },
    },
  };
  const save = () => fs.writeFileSync(config, JSON.stringify({ sourceRoot: 'main', sites: { demo: site } }));
  save();
  const resolve = (args = {}, env = {}) => loadConfig({ config, ...args }, env);
  return { configDir, config, repo, dev, git, stage, site, save, resolve };
}

test('environment selection keeps independent portal and ordered Solution worktrees and never changes the baseline or REAL DATA gate', async (t) => {
  const { config, repo, dev, stage, git, resolve } = project(t);
  const production = await resolve({ env: 'prod', baseline: 'stage' });
  assert.equal(production.caution, true);
  assert.equal(production.site.markup.baseline, 'stage');
  assert.equal(production.sourceDir, path.join(repo, 'site'));
  assert.equal(production.sourceSelection.portal.branch, 'master');
  const selected = await resolve({ env: 'test' });
  assert.equal(selected.sourceDir, path.join(stage, 'site'));
  assert.deepEqual(selected.mirageConfig.solutionRoots, [path.join(dev, 'base'), path.join(dev, 'custom')]);
  assert.equal(selected.mirageConfig.solutionOrder, 'explicit');
  const all = await loadDevTargets({ config, portals: 'all' }, {});
  assert.deepEqual(
    all.targets.map((target) => [target.envName, target.sourceDir]),
    [
      ['dev', path.join(dev, 'site')],
      ['test', path.join(stage, 'site')],
    ],
  );
  assert.equal(git('branch', '--show-current'), 'master');
  assert.equal(git('-C', dev, 'branch', '--show-current'), 'feature/dev');
});

test('checkout-relative plug-in source paths prefer selected builds, then solutions, then the portal', async (t) => {
  const { configDir, repo, dev, stage, site, save, resolve } = project(t);
  site.mirage.pluginAssemblySources = ['main/src', { sourceRoot: 'src' }];
  site.sourceProfiles.all = {
    portal: { branch: 'stage' },
    solutions: { branch: 'master' },
    plugins: { branch: 'feature/dev' },
  };
  save();
  for (const [profile, selected] of [
    ['default', repo],
    ['development', dev],
    ['staging', dev],
    ['all', dev],
  ]) {
    const { mirageConfig } = await resolve({ 'source-profile': profile });
    assert.deepEqual(mirageConfig.pluginAssemblySources, [
      path.join(configDir, 'main/src'),
      path.join(selected, 'src'),
    ]);
  }
  const { mirageConfig } = await resolve({ 'source-profile': 'staging', 'solution-root': [repo] });
  assert.deepEqual(mirageConfig.pluginAssemblySources, [path.join(repo, 'src'), path.join(stage, 'src')]);
});

// @test-kind contract: the object form of pluginAssemblySources follows a selected worktree as the list form does
test('excluded plug-in source folders follow the selected checkout with the folders', async (t) => {
  const { configDir, dev, site, save, resolve } = project(t);
  site.mirage.pluginAssemblySources = {
    folders: ['main/src', { sourceRoot: 'src' }],
    exclude: { sourceRoot: 'src/tests' },
    compare: 'content',
  };
  save();
  const { mirageConfig } = await resolve({ 'source-profile': 'development' });
  assert.deepEqual(mirageConfig.pluginAssemblySources, {
    folders: [path.join(configDir, 'main/src'), path.join(dev, 'src')],
    exclude: path.join(dev, 'src/tests'),
    compare: 'content',
  });
});

test('checkout aliases preserve the selected Solution worktree even for missing source folders', async (t) => {
  const { configDir, repo, dev, site, save, resolve } = project(t);
  const alias = path.join(configDir, 'alias');
  fs.symlinkSync(repo, alias, 'junction');
  site.mirage.pluginAssemblySources = { sourceRoot: 'src' };
  save();
  const select = (sourceRoot) => resolve({ 'source-profile': 'staging' }, { PAQVILO_SOURCE_ROOT: sourceRoot });
  assert.equal((await select(alias)).mirageConfig.pluginAssemblySources, path.join(dev, 'src'));

  site.mirage.solutionRoots = ['../alias/base'];
  site.mirage.pluginAssemblySources = { sourceRoot: '../alias/src' };
  save();
  const { mirageConfig } = await select(repo);
  assert.deepEqual(mirageConfig.solutionRoots, [path.join(dev, 'base')]);
  assert.equal(mirageConfig.pluginAssemblySources, path.join(dev, 'src'));

  site.mirage.pluginAssemblyBuilds = 'alias/bin';
  save();
  const mixed = await resolve({ 'source-profile': 'mixed' });
  assert.equal(mixed.mirageConfig.pluginAssemblyBuilds, path.join(dev, 'bin'));
  assert.equal(mixed.mirageConfig.pluginAssemblySources, path.join(dev, 'src'));
});

test('a checkout-relative sibling Solution and its source folder follow the same selected repository', async (t) => {
  const { config, repo, dev, site, resolve } = project(t);
  site.mirage.solutionRoots = ['../main/base'];
  site.mirage.pluginAssemblySources = [{ sourceRoot: '../main/src' }];
  site.sourceProfiles.preview = { solutions: { repo, branch: 'feature/dev' } };
  const save = () => fs.writeFileSync(config, JSON.stringify({ sourceRoot: 'Portals', sites: { demo: site } }));
  save();
  const selected = () => resolve({ 'source-profile': 'preview', source: path.join(repo, 'site') });
  const { mirageConfig } = await selected();
  assert.deepEqual(mirageConfig.solutionRoots, [path.join(dev, 'base')]);
  assert.deepEqual(mirageConfig.pluginAssemblySources, [path.join(dev, 'src')]);
  site.mirage.solutionRoots = ['../outside/base'];
  save();
  await assert.rejects(selected(), /inside its selected worktree/);
});

test('a fresh launch sees edits made since the last multi-environment snapshot', async (t) => {
  const { config, site, save, dev } = project(t);
  site.environments.test.sourceProfile = 'development';
  save();
  const launch = async () =>
    (await loadDevTargets({ config, portals: 'all' }, {})).targets.map((item) => item.sourceSelection.portal.dirty);
  assert.deepEqual(await launch(), [false, false]);
  fs.writeFileSync(path.join(dev, 'site/file'), 'draft');
  assert.deepEqual(await launch(), [true, true]);
});

test('a personal choice overlays a URL shorthand and explicit selectors win without moving trusted modules', async (t) => {
  const { configDir, repo, dev, stage, resolve } = project(t);
  fs.writeFileSync(
    path.join(configDir, 'paqvilo.config.local.yml'),
    'sites:\n  demo:\n    environments:\n      dev:\n        sourceProfile: mixed\n',
  );
  const cfg = await resolve();
  assert.equal(cfg.origin, 'https://dev.example.test');
  assert.equal(cfg.sourceDir, path.join(repo, 'site'));
  assert.equal(cfg.mirageConfig.pluginAssemblyBuilds, path.join(dev, 'bin'));
  assert.equal(cfg.mirageConfig.selectedPluginRoot, dev);
  assert.deepEqual(cfg.mirageConfig.dataPacks, [{ id: null, module: path.join(configDir, 'trusted.mjs') }]);
  const chosen = await resolve({
    'source-profile': 'staging',
    source: path.join(dev, 'site'),
    'solution-root': [repo],
  });
  assert.equal(chosen.sourceDir, path.join(dev, 'site'));
  assert.deepEqual(chosen.sourceSelection, { name: 'staging' });
  assert.equal((await resolve({ 'source-profile': 'default', repo: stage })).sourceDir, path.join(stage, 'site'));
  assert.equal((await resolve({ project: 'other.yml' })).sourceSelection, undefined);
  await assert.rejects(resolve({ project: 'other.yml', 'source-profile': 'mixed' }), /--project.*--source-profile/);
  assert.equal(
    (await resolve({ env: 'test' }, { PAQVILO_DEMO_SOURCE: 'main/site' })).sourceDir,
    path.join(repo, 'site'),
  );
});

test('excluded REAL DATA and one-off URLs never resolve an unrelated environment worktree', async (t) => {
  const { config, resolve, site, save } = project(t);
  site.defaultEnv = 'prod';
  site.sourceProfiles.production.portal.branch = 'unavailable';
  save();
  const targets = await loadDevTargets({ config, portals: 'all' }, {});
  await assert.rejects(loadDevTargets({ config, portals: 'all', 'source-profile': 'staging' }, {}), /--site and --env/);
  assert.equal(targets.initial.envName, 'dev');
  assert.deepEqual(
    targets.targets.map((target) => target.envName),
    ['dev', 'test'],
  );
  await assert.rejects(loadDevTargets({ config, env: 'prod', portals: 'all' }, {}), /unavailable/);
  site.environments.custom = { url: 'https://custom.example.test', sourceProfile: 'production' };
  save();
  const url = 'https://other.example.test';
  for (const cfg of [await resolve({ url }), await resolve({}, { PAQVILO_URL: url })]) {
    assert.equal(cfg.origin, url);
    assert.equal(cfg.sourceSelection.name, 'development');
  }
});

test('editor refresh uses the environment checkout for default and site-specific debug launch roots', async (t) => {
  const { configDir } = project(t);
  fs.writeFileSync(
    path.join(configDir, 'package.json'),
    JSON.stringify({ name: 'example', scripts: {}, paqvilo: { scaffold: 1 } }),
  );
  await refreshEditor(configDir, { processEnv: {} });
  const launch = JSON.parse(fs.readFileSync(path.join(configDir, '.vscode/launch.json'), 'utf8'));
  const browsers = launch.configurations.filter(({ type }) => type === 'msedge' || type === 'chrome');
  assert.equal(browsers.length, 4);
  for (const entry of browsers) assert.equal(entry.webRoot, '${workspaceFolder}/work tree');
});

test('the Mirage picker can select an API-only Solution worktree without requesting a portal environment', async (t) => {
  const { config, dev } = project(t);
  const api = {
    mirage: { runtime: { kind: 'dataverse-api' }, solutionRoots: ['base'] },
    sourceProfiles: { development: { solutions: { branch: 'feature/dev' } } },
  };
  fs.writeFileSync(config, JSON.stringify({ sourceRoot: 'main', sites: { api } }));
  const catalogue = loadCatalogue({ config }, {});
  const pick = async (values) => {
    const selection = await pickSiteAndEnv(catalogue, {}, {}, { allowStandalone: true });
    assert.deepEqual(selection, { site: 'api' });
    Object.assign(values, selection, { 'source-profile': 'development' });
  };
  const cfg = await mirageCommandConfiguration({ config, pick: true }, 'start', { pick });
  assert.deepEqual(cfg.mirageConfig.solutionRoots, [path.join(dev, 'base')]);
  assert.equal(cfg.sourceDir, null);
});

test('profile failures are scoped, stop can still resolve ownership, and ordinary paths require no Git', async (t) => {
  const { configDir, config, site, save, resolve } = project(t);
  site.sourceProfiles.development.portal.branch = 'missing';
  save();
  await assert.rejects(resolve(), /missing/);
  await assert.rejects(resolve({ 'source-profile': 'other' }), /Unknown source profile/);
  assert.equal((await loadConfig({ config }, {}, { resolveSources: false, checkSource: false })).envName, 'dev');
  assert.equal((await resolve({ env: 'test' })).sourceSelection.name, 'staging');
  site.mirage.pluginAssemblyBuilds = 'outside';
  save();
  await assert.rejects(resolve({ 'source-profile': 'mixed' }), /worktree/);
  fs.mkdirSync(path.join(configDir, 'site/web-files'), { recursive: true });
  const plain = await resolve({ 'source-profile': 'default' }, { PAQVILO_REPO: '.' });
  assert.equal(plain.sourceDir, path.join(configDir, 'site'));
  assert.equal(plain.sourceSelection, undefined);
  site.sourceProfiles.development.portal.checkout = true;
  save();
  assert.throws(() => loadCatalogue({ config }, {}), /Unknown setting.*checkout/);
});
