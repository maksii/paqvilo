// @test-kind contract+security: Setup keeps a named local profile per environment without editing origins or switching worktrees.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import YAML from 'yaml';
import { watchConfiguration } from '../mirage/lib/configuration-watch.mjs';
import { SetupStore } from '../lense/setup/store.mjs';
import { startSetupServer } from '../lense/setup/server.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { loadConfig } from '../lense/config.mjs';
import { sourceProfileWorkspace } from './helpers/setup-source-profiles.mjs';

test('Setup switches and resets one environment over a shorthand origin, with correct sources on next launch', async (t) => {
  const { directory, config, local, edited, main, dev } = await sourceProfileWorkspace(t);
  const store = new SetupStore({ directory, processEnv: {} });
  const shared = await fs.readFile(config, 'utf8');
  const original = await store.snapshot();
  assert.equal(original.ready, true, JSON.stringify(original.findings));
  const identity = await store.runtimeIdentity('example');
  const release = await store.runtimeIdentity('example', 'Mirage', { env: 'test', explicitSourceProfile: 'release' });
  const check = (args) => watchConfiguration({ args: { config, ...args }, cwd: directory, site: 'example' });
  const implicitCheck = await check({});
  const pinnedCheck = await check({ 'source-profile': 'release' });
  const choice = { site: 'example', environment: 'test', profile: 'current' };
  await store.save({ layer: 'personal', revision: original.revision, sourceChoice: choice });
  const selected = await store.snapshot();
  const site = selected.sites[0];
  assert.equal(site.sourceStatus.path, path.join(dev, 'export'));
  assert.equal(site.sourceStatus.git.branch, 'development');
  assert.equal(site.sourceStatus.git.changed, true);
  assert.notEqual(await store.runtimeIdentity('example'), identity);
  assert.equal((await implicitCheck()).changed, true);
  assert.deepEqual(await pinnedCheck(), { changed: false, settings: [] });
  assert.equal(
    await store.runtimeIdentity('example', 'Mirage', { env: 'test', explicitSourceProfile: 'release' }),
    release,
  );
  assert.deepEqual(YAML.parse(await fs.readFile(local, 'utf8')), {
    sites: { example: { environments: { test: { sourceProfile: 'current' } } } },
  });
  const run = await loadConfig({ config, site: 'example' }, {});
  assert.equal(run.origin, 'https://preview.invalid');
  assert.equal(run.sourceDir, path.join(dev, 'export'));
  const prod = await loadConfig({ config, site: 'example', env: 'prod' }, {});
  assert.equal(prod.sourceDir, path.join(main, 'export'));
  assert.equal(prod.caution, true);
  await assert.rejects(store.save({ layer: 'personal', revision: original.revision, sourceChoice: choice }), {
    status: 409,
  });
  await store.save({ layer: 'personal', revision: selected.revision, sourceChoice: { ...choice, profile: '' } });
  assert.equal(await store.runtimeIdentity('example'), identity);
  assert.deepEqual(await implicitCheck(), { changed: false, settings: [] });
  assert.equal((await store.snapshot()).sites[0].sourceStatus.path, path.join(main, 'export'));
  assert.equal(await fs.readFile(config, 'utf8'), shared);
  assert.match(await fs.readFile(edited, 'utf8'), /# unsaved to Git/);
});

test('Setup compares the effective launch sources and preserves explicit flags in a safe restart command', async (t) => {
  const { directory, dev, main } = await sourceProfileWorkspace(t);
  const store = new SetupStore({ directory, processEnv: { PAQVILO_ENV: 'prod', PAQVILO_SOURCE: 'dev/export' } });
  // The terminal launch without --site takes both personal overrides. Start & check explicitly selects the site.
  const implicit = await store.runtimeIdentity('example', 'Mirage', { implicitSite: true });
  assert.notEqual(implicit, await store.runtimeIdentity('example'));
  assert.equal(
    implicit,
    await store.runtimeIdentity('example', 'Mirage', { env: 'prod', explicitSource: path.join(dev, 'export') }),
  );
  const options = {
    store,
    site: 'example',
    env: 'test',
    command: 'mirage serve',
    runtime: { product: 'Mirage' },
    explicitSourceProfile: 'current',
    explicitRepo: main,
  };
  const status = async (opts) => {
    const server = await startSetupServer(opts);
    ownedFixture(t).add(() => server.close());
    return (await fetch(new URL('api/status', server.url)).then((response) => response.json())).runtime;
  };
  const explicit = await status(options);
  assert.equal(explicit.restartRequired, false);
  assert.match(
    explicit.restartCommand,
    /mirage serve --config .* --site example --env test --source-profile current --repo /,
  );
  assert.ok(explicit.restartCommand.includes(process.platform === 'win32' ? main.replaceAll('\\', '/') : main));
  const byDefault = await status({ ...options, runtime: { product: 'Mirage', implicitEnv: true } });
  assert.match(byDefault.restartCommand, /--site example --source-profile current/, 'the default is taken again');
  const unsafe = await status({ ...options, explicitSource: path.join(directory, 'data & more') });
  assert.equal(unsafe.restartCommand, null);
});

test('Setup rejects unavailable worktrees, unknown choices and mixed edits without creating the personal file', async (t) => {
  const { directory, local } = await sourceProfileWorkspace(t);
  const store = new SetupStore({ directory, processEnv: {} });
  const { revision } = await store.snapshot();
  const choice = { site: 'example', environment: 'test', profile: 'release' };
  const input = { layer: 'personal', revision, sourceChoice: choice };
  for (const patch of [
    { layer: 'shared' },
    { text: '{}' },
    { operations: [] },
    { sourceChoice: { ...choice, profile: 'unlisted' } },
    { sourceChoice: { ...choice, profile: 'missing' } },
    { sourceChoice: { ...choice, environment: 'elsewhere' } },
    { sourceChoice: { ...choice, profile: { plugins: { repo: 'outside' } } } },
  ]) {
    await assert.rejects(store.save({ ...input, ...patch }), /profile|worktree|environment/i);
  }
  await assert.rejects(fs.stat(local), { code: 'ENOENT' });
});

test('Setup reports a broken saved profile and allows restoring the shared choice without Git changes', async (t) => {
  const { directory, local, edited, main } = await sourceProfileWorkspace(t);
  await fs.writeFile(local, 'sites:\n  example:\n    environments:\n      test:\n        sourceProfile: missing\n');
  const store = new SetupStore({ directory, processEnv: {} });
  const broken = await store.snapshot();
  assert.equal(broken.ready, false);
  assert.ok(broken.findings.some((item) => item.code === 'source-profile' && item.message.includes('absent')));
  assert.equal(broken.sites[0].sourceStatus.path, null);
  await store.save({
    layer: 'personal',
    revision: broken.revision,
    sourceChoice: { site: 'example', environment: 'test', profile: '' },
  });
  const repaired = await store.snapshot();
  assert.equal(repaired.ready, true, JSON.stringify(repaired.findings));
  assert.equal(repaired.sites[0].sourceStatus.path, path.join(main, 'export'));
  assert.match(await fs.readFile(edited, 'utf8'), /# unsaved to Git/);
});

test('a standalone API site selects ordered Solutions without a portal or environment', async (t) => {
  const { directory, config, local, catalogue, main, dev } = await sourceProfileWorkspace(t);
  const roots = ['base', 'extension'];
  for (const repo of [main, dev]) for (const root of roots) await fs.mkdir(path.join(repo, root));
  catalogue.sites.example = {
    mirage: { runtime: { kind: 'dataverse-api' }, solutionRoots: roots },
  };
  await fs.writeFile(config, YAML.stringify(catalogue));
  const store = new SetupStore({ directory, processEnv: {} });
  assert.equal((await store.snapshot()).sites[0].sourceChoices, undefined);
  catalogue.sites.example.sourceProfiles = { current: { solutions: { branch: 'development' } } };
  await fs.writeFile(config, YAML.stringify(catalogue));
  const { revision } = await store.snapshot();
  await store.save({
    layer: 'personal',
    revision,
    sourceChoice: { site: 'example', environment: null, profile: 'current' },
  });
  const snapshot = await store.snapshot();
  assert.deepEqual(
    snapshot.sites[0].solutions.map((row) => row.path),
    roots.map((root) => path.join(dev, root)),
  );
  assert.equal(snapshot.sites[0].sourceStatus.path, null);
  assert.deepEqual(YAML.parse(await fs.readFile(local, 'utf8')), { sites: { example: { sourceProfile: 'current' } } });
});

test('a source profile selects a Solution ZIP, and a file of another type is refused', async (t) => {
  const { directory, config, catalogue, main, dev } = await sourceProfileWorkspace(t);
  for (const repo of [main, dev])
    for (const name of ['core.zip', 'notes.txt']) await fs.writeFile(path.join(repo, name), 'invented');
  const select = async (root) => {
    catalogue.sites.example = {
      mirage: { runtime: { kind: 'dataverse-api' }, solutionRoots: [root] },
      sourceProfiles: { current: { solutions: { branch: 'development' } } },
    };
    await fs.writeFile(config, YAML.stringify(catalogue));
    const store = new SetupStore({ directory, processEnv: {} });
    const { revision, findings } = await store.snapshot();
    const sourceChoice = { site: 'example', environment: null, profile: 'current' };
    return { findings, save: () => store.save({ layer: 'personal', revision, sourceChoice }) };
  };
  const refused = await select('notes.txt');
  assert.match(
    refused.findings.find((item) => item.code === 'missing-solution').message,
    /^Solution is not a directory, a Solution ZIP or an XML metadata file: /,
  );
  await assert.rejects(refused.save(), /No Solution folder or Solution ZIP at .*notes\.txt/);
  await (await select('core.zip')).save();
  const { sites } = await new SetupStore({ directory, processEnv: {} }).snapshot();
  assert.deepEqual(
    sites[0].solutions.map((row) => [row.path, row.exists]),
    [[path.join(dev, 'core.zip'), true]],
  );
});
