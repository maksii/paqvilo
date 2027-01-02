// @test-kind contract: a start reuses a running Mirage only while the settings act as they did when it started, whichever file or parent profile states them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { miragePaths, updateOwnedSessions } from '../lense/commands/mirage.mjs';
import { SetupStore } from '../lense/setup/store.mjs';
import { watchConfiguration } from '../mirage/lib/configuration-watch.mjs';
import { workspace } from './helpers/mirage-in-process.mjs';

const ORIGIN = 'https://invented.example.invalid';

/** A workspace with a running Mirage of `mirage`. `decision` says what a start with other settings does with it. */
async function running(t, mirage, { project, organizations } = {}) {
  const work = await workspace(t);
  const config = path.join(work.directory, 'paqvilo.config.yml');
  const write = (settings, origin = ORIGIN) =>
    fs.writeFile(
      config,
      JSON.stringify({
        sourceRoot: work.defaults,
        ...(organizations ? { organizations } : {}),
        sites: {
          ...(organizations ? { second: { source: 'portal', environments: { dev: ORIGIN } } } : {}),
          first: {
            source: 'portal',
            environments: { dev: origin },
            mirage: { ...(organizations ? {} : { solutionRoots: [] }), port: 0, ...settings },
          },
        },
      }),
    );
  const writeProject = (settings) =>
    fs.writeFile(
      path.join(work.directory, 'project.json'),
      JSON.stringify({
        version: 2,
        portals: [{ id: 'first', path: path.join(work.defaults, 'portal') }],
        solutions: [],
        ...settings,
      }),
    );
  for (const file of ['app.js', 'pack.mjs']) await fs.writeFile(path.join(work.directory, file), 'export default {};');
  if (project) await writeProject(project);
  await write(mirage);
  const args = ['mirage', 'start', '--config', config, '--site', 'first', '--json'];
  // A catalogue cannot link a project to a site of an organization; the command line can.
  if (organizations) args.push('--project', path.join(work.directory, 'project.json'));
  const launched = JSON.parse((await work.run(args)).stdout);
  assert.equal(launched.started, true, JSON.stringify(launched));
  const decision = async () => {
    const result = await work.run(args);
    const answer = JSON.parse(result.stdout);
    if (result.status === 0) return answer.pid === launched.pid && !answer.started ? 'reused' : 'started';
    assert.match(answer.error.message, /already uses state file .* with different settings; stop it with /);
    return 'refused';
  };
  const setup = () => new SetupStore({ directory: work.directory, processEnv: {} }).runtimeIdentity('first');
  return { ...work, config, write, writeProject, decision, setup };
}

const ENVIRONMENTS = { dev: 'https://one.example.invalid', test: 'https://two.example.invalid' };
/** A running Mirage of a site with two environments of which `dev` is the default; `start(...options)` starts again. */
async function withEnvironments(t, environments = ENVIRONMENTS) {
  const work = await workspace(t);
  const config = path.join(work.directory, 'paqvilo.config.yml');
  const write = (defaultEnv) => {
    const site = { source: 'portal', defaultEnv, environments, mirage: { solutionRoots: [], port: 0 } };
    return fs.writeFile(config, JSON.stringify({ sourceRoot: work.defaults, sites: { first: site } }));
  };
  await write('dev');
  const start = async (...options) => {
    const result = await work.run(['mirage', 'start', '--config', config, '--site', 'first', '--json', ...options]);
    const answer = JSON.parse(result.stdout);
    if (answer.error) return answer.error.message;
    return answer.started ? 'started' : 'reused';
  };
  const handedOff = () => JSON.parse(work.host.launches.at(-1).environment.MIRAGE_SETUP_RUNTIME);
  return { ...work, config, write, start, handedOff };
}

test('naming the environment that a start took by default is the same runtime, and naming another one is not', async (t) => {
  // Both environments have one address: the name alone tells them apart.
  const { start, handedOff } = await withEnvironments(t, { dev: ORIGIN, test: ORIGIN });
  assert.equal(await start(), 'started');
  assert.deepEqual([handedOff().env, handedOff().implicitEnv], ['dev', true]);
  assert.equal(await start('--env', 'dev'), 'reused');
  assert.match(await start('--env', 'test'), /with different settings/);
});

test('a named environment is handed off as named, and a start by default reuses it', async (t) => {
  const { start, handedOff } = await withEnvironments(t);
  assert.equal(await start('--env', 'dev'), 'started');
  assert.deepEqual([handedOff().env, handedOff().implicitEnv], ['dev', undefined]);
  assert.equal(await start(), 'reused');
});

test('another default environment changes a runtime that took the default, and not one that names its environment', async (t) => {
  const { config, directory, write } = await withEnvironments(t);
  const identity = (runtime) =>
    new SetupStore({ directory, processEnv: {} }).runtimeIdentity('first', 'Mirage', runtime);
  const [implicit, named] = [{ env: 'dev', implicitEnv: true }, { env: 'dev' }];
  const watch = (args) => watchConfiguration({ args: { config, ...args }, cwd: directory, site: 'first' });
  const watched = [await watch({}), await watch({ env: 'dev' })];
  const before = await identity(implicit);
  assert.equal(await identity(named), before);
  await write('test');
  assert.notEqual(await identity(implicit), before);
  assert.equal(await identity(named), before);
  assert.deepEqual(await Promise.all(watched.map((check) => check())), [
    { changed: true, settings: ['environments'] },
    { changed: false, settings: [] },
  ]);
});

/** Profiles without files, where `child` is the default and extends `parent`. `values` are the observed settings by profile. */
const extending = (parent, values, more = {}) => ({
  deploymentProfiles: {
    default: 'child',
    profiles: { ...more, [parent]: more[parent] ?? {}, child: { extends: parent } },
  },
  observed: { profiles: Object.fromEntries(Object.entries(values).map(([id, loginPath]) => [id, { loginPath }])) },
});

test('another parent of a profile without files is another configuration', async (t) => {
  const values = { alpha: '/alpha', beta: '/beta' };
  const both = { alpha: {}, beta: {} };
  const { config, write, decision, setup } = await running(t, extending('alpha', values, both));
  const watched = await watchConfiguration({ args: { config }, cwd: path.dirname(config), site: 'first' });
  const before = await setup();
  assert.equal(await decision(), 'reused');
  assert.deepEqual(await watched(), { changed: false, settings: [] });
  await write(extending('beta', values, both));
  assert.equal(await decision(), 'refused');
  assert.notEqual(await setup(), before);
  assert.deepEqual(await watched(), { changed: true, settings: ['deploymentProfiles'] });
});

test('a value that a profile inherits from the parent of its parent counts', async (t) => {
  const chain = { base: {}, middle: { extends: 'base' } };
  const { write, decision, setup } = await running(t, extending('middle', { base: '/one' }, chain));
  const before = await setup();
  assert.equal(await decision(), 'reused');
  await write(extending('middle', { base: '/two' }, chain));
  assert.equal(await decision(), 'refused');
  assert.notEqual(await setup(), before);
});

test('a selectable parent changes even when its new value already applies to the child', async (t) => {
  const chain = { base: {}, dev: { extends: 'base' }, qa: { extends: 'dev' } };
  const settings = (overrides) => extending('qa', { base: '/one', qa: '/two', ...overrides }, chain);
  const { config, write, decision, setup } = await running(t, settings({}));
  const watched = await watchConfiguration({ args: { config }, cwd: path.dirname(config), site: 'first' });
  const before = await setup();
  await write(settings({ dev: '/one' }));
  assert.equal(await decision(), 'reused', 'dev still has the value it inherited');
  assert.equal(await setup(), before);
  assert.deepEqual(await watched(), { changed: false, settings: [] });
  // A developer can pin dev itself. Only dev changes: base still has /one, qa and child still have /two.
  await write(settings({ dev: '/two' }));
  assert.equal(await decision(), 'refused');
  assert.notEqual(await setup(), before);
  assert.deepEqual(await watched(), { changed: true, settings: ['observed'] });
});

test('another name of a parent with the same values is the same configuration, unless corrections can name it', async (t) => {
  const { write, decision, setup } = await running(t, extending('base', { base: '/one' }));
  const before = await setup();
  await write(extending('common', { common: '/one' }));
  assert.equal(await decision(), 'reused');
  assert.equal(await setup(), before);
  await write(extending('common', { common: '/two' }));
  assert.equal(await decision(), 'refused');

  const corrected = (name) => ({ ...extending(name, { [name]: '/one' }), corrections: './corrections.yml' });
  const second = await running(t, corrected('base'));
  assert.equal(await second.decision(), 'reused');
  await second.write(corrected('common'));
  assert.equal(await second.decision(), 'refused');
});

test('every setting that a runtime reads decides about its reuse, and a text without effect does not', async (t) => {
  const { write, decision } = await running(t, { observed: { loginPath: '/one', evidence: 'first' } });
  await write({ observed: { loginPath: '/one', evidence: 'second' } });
  assert.equal(await decision(), 'reused');
  const base = { observed: { loginPath: '/one' } };
  await write({ ...base, compat: { entityGrid: true } });
  assert.equal(await decision(), 'reused', 'a stated default of an adapter');
  for (const changed of [
    { observed: { loginPath: '/two' } },
    { compat: { footerSpacing: false } },
    { compat: { footerSpacing: true } },
    { head: { scripts: ['./app.js'] } },
    { dataPacks: ['./pack.mjs'] },
    { externalAssets: true },
    { personaContexts: { maxInstances: 2 } },
    { identityProvider: { localAccounts: true } },
    { trace: { level: 'full' } },
    { time: { server: '+1d' } },
    { logs: { retain: 10 } },
  ]) {
    await write({ ...base, ...changed });
    assert.equal(await decision(), 'refused', JSON.stringify(changed));
  }
  await write(base, 'https://other.example.invalid');
  assert.equal(await decision(), 'refused', 'another reference origin');
  await write(base);
  assert.equal(await decision(), 'reused');
});

test('the settings of a linked project count, also with profiles of the catalogue', async (t) => {
  const { deploymentProfiles } = extending('alpha', {}, { alpha: {}, beta: {} });
  const mirage = { project: './project.json', deploymentProfiles };
  const project = { observed: { loginPath: '/one' } };
  const { write, writeProject, decision } = await running(t, mirage, { project });
  assert.equal(await decision(), 'reused');
  for (const changed of [
    { observed: { loginPath: '/two' } },
    { ...project, lcid: 1031 },
    { ...project, dataPacks: ['./pack.mjs'] },
  ]) {
    await writeProject(changed);
    assert.equal(await decision(), 'refused', JSON.stringify(changed));
  }
  await writeProject(project);
  assert.equal(await decision(), 'reused');
  await write({ ...mirage, deploymentProfiles: { ...deploymentProfiles, default: 'beta' } });
  assert.equal(await decision(), 'refused');
});

test('a project started with a site of a shared organization counts', async (t) => {
  const organizations = { local: { portals: ['first', 'second'], solutionRoots: [] } };
  const project = { observed: { loginPath: '/one' } };
  const { writeProject, decision } = await running(t, {}, { project, organizations });
  assert.equal(await decision(), 'reused');
  await writeProject({ observed: { loginPath: '/two' } });
  assert.equal(await decision(), 'refused');
});

test('a runtime that an earlier version recorded is not reused', async (t) => {
  const { config, decision } = await running(t, { observed: { loginPath: '/one' } });
  const paths = miragePaths({ stateDir: path.join(path.dirname(config), '.paqvilo') });
  let recorded = 0;
  await updateOwnedSessions(paths, (sessions) =>
    sessions.map((session) => {
      const { others, ...settings } = session.identity.settings;
      if (others) recorded++;
      return { ...session, identity: { ...session.identity, settings } };
    }),
  );
  assert.equal(recorded, 1);
  assert.equal(await decision(), 'refused');
});

test('a record without the settings of its runtime matches no start, and the message says what to do', async (t) => {
  const { config, write, start } = await withEnvironments(t);
  await write('dev');
  assert.equal(await start(), 'started');
  const paths = miragePaths({ stateDir: path.join(path.dirname(config), '.paqvilo') });
  await updateOwnedSessions(paths, (sessions) =>
    sessions.map(({ identity: { settings: _settings, ...identity }, ...session }) => ({ ...session, identity })),
  );
  assert.match(
    await start(),
    /its record does not say with which settings it runs; it cannot be reused\. Stop it with .*mirage stop.*, then start again\./,
  );
});

test('a parent that a sibling of a shared organization extends counts for the group', async (t) => {
  const values = { alpha: '/alpha', beta: '/beta' };
  const both = { alpha: {}, beta: {} };
  const work = await workspace(t);
  const config = path.join(work.directory, 'paqvilo.config.yml');
  const site = (source, mirage) => ({
    source: path.join(source, 'portal'),
    environments: { dev: ORIGIN },
    mirage: { port: 0, ...mirage },
  });
  const write = (parent) =>
    fs.writeFile(
      config,
      JSON.stringify({
        sourceRoot: work.directory,
        organizations: { local: { portals: ['one', 'two'], solutionRoots: [] } },
        sites: { one: site('default checkout', {}), two: site('alternate checkout', extending(parent, values, both)) },
      }),
    );
  await write('alpha');
  const args = ['mirage', 'start', '--config', config, '--site', 'one', '--state', path.join(work.directory, 's.json')];
  const settings = async () => {
    const result = await work.run([...args, '--json']);
    return JSON.parse(result.stdout).error?.message ?? 'started';
  };
  assert.equal(await settings(), 'started');
  // The double publishes no group, so a start with the same settings is refused as well, in other words.
  assert.match(await settings(), /with the same settings/);
  await write('beta');
  assert.match(await settings(), /with different settings/);
});
