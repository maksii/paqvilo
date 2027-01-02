// @test-kind contract: Doctor, the removal preview, Setup and the restart checks read the settings that a runtime resolves, whichever file, layer, parent profile or spelling states them (docs/configuration.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loadCatalogue, resolveMirageConfig } from '../lense/config.mjs';
import { dataModelField, filesEdits, targetOf } from '../lense/setup/quick.mjs';
import { SetupStore } from '../lense/setup/store.mjs';
import { runtimeOptions } from '../mirage/lib/config-keys.mjs';
import { watchConfiguration } from '../mirage/lib/configuration-watch.mjs';
import { loadProjectConfig, observedConfig, observedForProfile } from '../mirage/lib/project-settings.mjs';
import { settingsWithoutEffect } from '../mirage/lib/settings-without-effect.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { contosoCatalogue, smallPortal } from './helpers/small-portal.mjs';

const SITE = ['--config', 'paqvilo.config.yml', '--site', 'contoso'];
const PERSONAL = 'paqvilo.config.local.yml';
const PROFILES = { default: 'dev', profiles: { dev: {}, qa: { extends: 'dev' } } };

const catalogueOf = (mirage, more = {}) => ({ ...contosoCatalogue({ port: 0, ...mirage }), ...more });
const withDefaults = (mirage, defaults) => catalogueOf(mirage, { defaults: { mirage: defaults } });
const withOrganization = (mirage, settings) =>
  catalogueOf(mirage, { organizations: { team: { portals: ['contoso'], ...settings } } });
const portalOf = (t, catalogue) => smallPortal(t, { catalogue });

function resolvedOf({ directory, file }) {
  const catalogue = loadCatalogue({ config: file('paqvilo.config.yml') }, {});
  return resolveMirageConfig(catalogue.sites.contoso.mirage, { configDir: directory, sourceRoot: directory });
}

async function doctorOf(portal, ...args) {
  const result = await portal.hosted('lense', 'doctor', ...SITE, '--settings', '--json', ...args);
  assert.ok(result.stdout.startsWith('{'), result.stdout + result.stderr);
  const [report] = JSON.parse(result.stdout).reports;
  const row = (name) => report.mirage.settings.settings.find(({ setting }) => setting === name);
  return { ...report, status: result.status, row };
}

// Names in maps

test('the last statement about a plug-in step or an environment variable applies, however each layer spells its name', (t) => {
  const step = (name, mode) => ({ operations: { [`plugin-step:${name}`]: { mode } } });
  const id = 'aaaaaaaa-0000-4000-8000-000000000001';
  const profiles = {
    a: { ...step('Contoso.Step', 'handler'), environmentVariables: { x_Name: '1' } },
    b: { extends: 'a', ...step('contoso.step', 'clr'), environmentVariables: { x_name: '2' } },
    c: { extends: 'b', ...step('Contoso.Step', 'disabled'), environmentVariables: { x_Name: '3' } },
  };
  const { profiles: resolved } = resolvedOf(portalOf(t, catalogueOf({ profiles })));
  assert.deepEqual(
    Object.values(resolved.c.operations).map(({ mode }) => mode),
    ['disabled'],
  );
  assert.deepEqual(Object.values(resolved.c.environmentVariables), ['3']);

  const layered = portalOf(
    t,
    withDefaults(
      { ...step(`{${id.toUpperCase()}}`, 'clr'), environmentVariables: { x_name: '2' } },
      { ...step(id, 'handler'), environmentVariables: { X_NAME: '1' } },
    ),
  );
  const personal = { ...step(id, 'disabled'), environmentVariables: { X_NAME: '3' } };
  layered.write(PERSONAL, { sites: { contoso: { mirage: personal } } });
  const options = runtimeOptions({ catalogue: resolvedOf(layered) });
  assert.deepEqual(Object.values(options.environmentVariables), ['3']);
  assert.deepEqual(
    Object.values(resolvedOf(layered).operations).map(({ mode }) => mode),
    ['disabled'],
  );
});

test('a child profile that changes the path of a plug-in source keeps the root of its parent', async (t) => {
  const name = 'Contoso.Plugins.Order';
  const observed = {
    profiles: {
      dev: { pluginSources: { [name]: { root: '../x_plugins', path: 'A.cs' } } },
      qa: { pluginSources: { [name]: { path: 'B.cs' }, 'Contoso.Plugins.Other': { path: 'C.cs' } } },
    },
  };
  const portal = portalOf(t, catalogueOf({ deploymentProfiles: PROFILES, observed }));
  const sourcesOf = ({ observed: values, deploymentProfiles }) =>
    observedForProfile(observedConfig(values, 'observed', { deploymentProfiles }), deploymentProfiles, 'qa')
      .pluginSources;
  const expected = { root: path.resolve(portal.directory, '../x_plugins'), path: 'B.cs' };
  const sources = sourcesOf(resolvedOf(portal));
  assert.deepEqual(sources[name], expected);
  assert.deepEqual(
    sources['Contoso.Plugins.Other'],
    { root: portal.directory, path: 'C.cs' },
    'nothing declares a root',
  );

  portal.write('mirage.yml', {
    version: 2,
    portals: [{ id: 'main', path: 'portal', deploymentProfiles: PROFILES, observed }],
  });
  const project = await loadProjectConfig(portal.file('mirage.yml'));
  assert.deepEqual(sourcesOf(project.portals[0])[name], expected);
});

// Doctor and the removal preview

test('the removal preview names the value of the shared file below the personal one', async (t) => {
  const portal = portalOf(t, catalogueOf({ observed: { loginPath: '/shared' } }));
  portal.write(PERSONAL, { sites: { contoso: { mirage: { observed: { loginPath: '/local' } } } } });
  const { value, place, without } = (await doctorOf(portal)).row('observed.loginPath');
  assert.deepEqual(
    { value, place, without },
    {
      value: '/local',
      place: `${PERSONAL}: sites.contoso.mirage.observed.loginPath`,
      without: { value: '/shared', source: 'observed', place: 'sites.contoso.mirage.observed.loginPath' },
    },
  );
  portal.write(PERSONAL, {});
  assert.equal((await doctorOf(portal)).row('observed.loginPath').value, '/shared');
});

test('the rows show the values in force when the portal entry of the project only takes one back', async (t) => {
  const observed = { loginPath: '/all', recordFilterDelaySeconds: 300 };
  const portal = portalOf(t, catalogueOf({ project: 'mirage.yml', observed }));
  const portals = [{ id: 'main', path: 'portal', observed: { loginPath: null } }];
  portal.write('mirage.yml', { version: 2, defaultPortal: 'main', portals });
  const { mirage, row } = await doctorOf(portal);
  const names = ['loginPath', 'recordFilterDelaySeconds'];
  assert.deepEqual(
    names.map((name) => row(`observed.${name}`).value),
    names.map((name) => mirage.observed[name]),
  );
  assert.equal(row('observed.loginPath').value, '/all');
});

test('a value that replaces another layer is not called redundant, and its removal shows what it replaced', async (t) => {
  const stated = (loginPath) => ({ observed: { profiles: { dev: { loginPath } } } });
  const lower = { deploymentProfiles: PROFILES, ...stated('/all') };
  const layers = {
    defaults: () => portalOf(t, withDefaults(stated('/SignIn'), lower)),
    personal: () => {
      const portal = portalOf(t, catalogueOf(lower));
      portal.write(PERSONAL, { sites: { contoso: { mirage: stated('/SignIn') } } });
      return portal;
    },
  };
  for (const [name, create] of Object.entries(layers)) {
    const { mirage, row } = await doctorOf(create());
    assert.deepEqual(
      (mirage.findings ?? []).filter(({ code }) => code === 'OBSERVED_VALUE_REDUNDANT'),
      [],
      name,
    );
    assert.equal(row('observed.loginPath').without.value, '/all', name);
  }
});

test('the profile named on the command line is the one that a strict run judges', async (t) => {
  const profiles = { dev: { expectedBranch: 'main' }, qa: { expectedBranch: 'release' } };
  const portal = portalOf(t, catalogueOf({ deploymentProfiles: { default: 'dev', profiles } }));
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=x', '-c', 'user.email=x@example.invalid', '-c', 'commit.gpgsign=false', ...args],
      { cwd: portal.directory, env: portal.env },
    );
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-qm', 'Initial');
  const named = await doctorOf(portal, '--strict', '--deployment-profile', 'qa');
  assert.equal(named.status, 1);
  assert.match(named.errors.map(({ message }) => message).join('\n'), /deployment profile qa expects release/);
  assert.equal((await doctorOf(portal, '--strict')).status, 0, 'the default profile');
  git('switch', '-qc', 'release');
  const switched = await doctorOf(portal, '--strict', '--deployment-profile', 'qa');
  assert.equal(switched.status, 0, 'the default profile is not judged beside the named one');
});

test('an invalid file of the named profile fails the run as one of the default profile does', async (t) => {
  const profiles = { dev: {}, qa: { pages: 'missing.deployment.yml' } };
  const portal = portalOf(t, catalogueOf({ deploymentProfiles: { default: 'dev', profiles } }));
  const problem = ({ mirage }) =>
    [mirage.errors.map(({ message }) => message), mirage.warnings].map((list) => /profile 'qa'/.test(list.join('\n')));
  assert.deepEqual(problem(await doctorOf(portal)), [false, true]);
  assert.deepEqual(problem(await doctorOf(portal, '--deployment-profile', 'qa')), [true, false]);
});

test('a stated footer switch is never called needless: unset does something else than both values', async (t) => {
  for (const footerSpacing of [true, false]) {
    const portal = portalOf(t, catalogueOf({ compat: { footerSpacing } }));
    const catalogue = loadCatalogue({ config: portal.file('paqvilo.config.yml') }, {});
    const named = (await settingsWithoutEffect({ catalogue })).flatMap(({ settings }) => settings);
    assert.ok(!named.some(({ setting }) => setting.includes('compat')), String(footerSpacing));
  }
});

// Setup

async function savedPort(portal) {
  const store = new SetupStore({ directory: portal.directory, processEnv: {} });
  const { revision } = await store.snapshot();
  await store.save({
    revision,
    layer: 'shared',
    operations: [{ op: 'set', path: ['sites', 'contoso', 'mirage', 'port'], value: 9123 }],
  });
  return loadCatalogue({ config: portal.file('paqvilo.config.yml') }, {}).sites.contoso.mirage.port;
}

test('Setup saves beside every configuration that a start accepts', async (t) => {
  const open = { siteVisibility: 'public' };
  const cors = { corsPages: ['/identity/'] };
  const ofQa = { deploymentProfiles: PROFILES, observed: { profiles: { qa: cors } } };
  const accepted = {
    organization: withOrganization(ofQa, { observed: open }),
    parent: catalogueOf({ ...ofQa, observed: { profiles: { dev: open, qa: cors } } }),
    'defaults completed by the site': withDefaults({ observed: open }, { observed: cors }),
  };
  for (const [name, catalogue] of Object.entries(accepted))
    assert.equal(await savedPort(portalOf(t, catalogue)), 9123, name);

  const linked = portalOf(
    t,
    catalogueOf({ project: 'mirage.yml', observed: { profiles: { qa: { loginPath: '/qa' } } } }),
  );
  linked.write('mirage.yml', {
    version: 2,
    portals: [{ id: 'main', path: 'portal', deploymentProfiles: PROFILES }],
  });
  assert.equal(await savedPort(linked), 9123, 'profiles of the linked project');

  await assert.rejects(savedPort(portalOf(t, catalogueOf(ofQa))), /corsPages requires siteVisibility public/);
  const unknown = { deploymentProfiles: PROFILES, observed: { profiles: { other: { loginPath: '/other' } } } };
  await assert.rejects(savedPort(portalOf(t, catalogueOf(unknown))), /unknown deployment profile 'other'/);
});

test('Setup validates the profiles of the linked portal selected by the source root, including a pending edit', async (t) => {
  const mirage = { project: 'mirage.yml', observed: { profiles: { qa: { loginPath: '/qa' } } } };
  const portal = portalOf(t, catalogueOf(mirage, { sourceRoot: 'exports' }));
  fs.cpSync(portal.file('portal'), portal.file('exports/portal'), { recursive: true });
  portal.write('mirage.yml', {
    version: 2,
    defaultPortal: 'other',
    portals: [
      { id: 'other', path: 'portal', deploymentProfiles: { profiles: { dev: {} } } },
      { id: 'main', path: 'exports/portal', deploymentProfiles: PROFILES },
    ],
  });
  const store = new SetupStore({ directory: portal.directory, processEnv: {} });
  const state = await store.snapshot();
  assert.equal(state.sites[0]?.observedProfiles?.profile, 'dev', JSON.stringify(state.findings));
  assert.equal(await savedPort(portal), 9123);
  const { revision } = await store.snapshot();
  await assert.rejects(
    store.save({ revision, layer: 'shared', operations: [{ op: 'set', path: ['sourceRoot'], value: '.' }] }),
    /unknown deployment profile 'qa'/,
  );
  portal.write(PERSONAL, { sourceRoot: '.' });
  await assert.rejects(savedPort(portal), /unknown deployment profile 'qa'/);
  portal.write('.env', 'PAQVILO_REPO=exports\n');
  assert.equal(await savedPort(portal), 9123);
});

test('Setup offers an inherited data model and none at all as two choices, in the file that it saves', async (t) => {
  const model = { dataModel: 'enhanced' };
  for (const [name, catalogue, layer] of [
    ['defaults', withDefaults({}, model), 'shared'],
    ['organization', withOrganization({}, model), 'shared'],
    ['shared file', catalogueOf(model), 'personal'],
  ]) {
    const { directory } = portalOf(t, catalogue);
    const store = new SetupStore({ directory, processEnv: {} });
    const shown = async () => {
      const state = await store.snapshot();
      const target = targetOf(state, 'contoso');
      const html = dataModelField(String, 'model', { current: target.dataModel, layer });
      return { state, target, chosen: /<option value="(\w*)" selected>([^<]*)</.exec(html).slice(1) };
    };
    const choose = async (dataModel) => {
      const { state, target } = await shown();
      const operations = filesEdits(target, { website: target.source, solutions: [], dataModel, layer });
      await store.save({ revision: state.revision, layer, operations });
      const { target: after, chosen } = await shown();
      return [after.dataModel.declared, chosen[1]];
    };
    assert.deepEqual((await shown()).chosen, ['inherited', 'Inherited: enhanced'], name);
    assert.deepEqual(await choose(''), [null, 'Not declared'], name);
    assert.deepEqual(await choose('standard'), ['standard', 'Standard'], name);
    assert.deepEqual(await choose('inherited'), ['enhanced', 'Inherited: enhanced'], name);
  }
});

test('Setup refuses a data model in the shared file that the personal one overrides', async (t) => {
  const { directory, write } = portalOf(t, catalogueOf({ dataModel: 'enhanced' }));
  write(PERSONAL, { sites: { contoso: { mirage: { dataModel: 'standard' } } } });
  const target = targetOf(await new SetupStore({ directory, processEnv: {} }).snapshot(), 'contoso');
  const choice = { website: target.source, solutions: [], dataModel: '' };
  assert.throws(() => filesEdits(target, { ...choice, layer: 'shared' }), /personal settings override this data model/);
});

// Restart checks

const parentNamed = (parent, loginPath = '/one') => ({
  deploymentProfiles: { default: 'child', profiles: { [parent]: {}, child: { extends: parent } } },
  observed: { profiles: { [parent]: { loginPath } } },
});
const groupOf = ({
  own = parentNamed('base'),
  sibling = parentNamed('base'),
  test: origin = 'https://a.example.invalid',
}) => ({
  organizations: { team: { portals: ['contoso', 'second'] } },
  sites: {
    contoso: {
      source: 'portal',
      defaultEnv: 'dev',
      environments: { dev: 'https://dev.example.invalid', test: origin },
      mirage: { port: 0, ...own },
    },
    second: { source: 'portal', environments: { dev: 'https://b.example.invalid' }, mirage: { port: 0, ...sibling } },
  },
});

test('Setup and status ask for a restart for what acts differently, and only for that', async (t) => {
  const portal = portalOf(t, groupOf({}));
  const env = 'test';
  const setup = () =>
    new SetupStore({ directory: portal.directory, processEnv: {} }).runtimeIdentity('contoso', 'Mirage', { env });
  const args = { config: portal.file('paqvilo.config.yml'), env };
  const status = await watchConfiguration({ args, cwd: portal.directory, site: 'contoso' });
  const before = await setup();
  for (const [changes, settings] of [
    [{ test: 'https://c.example.invalid' }, ['environments']],
    [{ own: parentNamed('common') }, null],
    [{ sibling: parentNamed('common') }, null],
    [{ own: parentNamed('base', '/two') }, ['observed']],
    [{ sibling: parentNamed('base', '/two') }, ['organization']],
  ]) {
    portal.write('paqvilo.config.yml', groupOf(changes));
    assert.deepEqual(await status(), { changed: settings !== null, settings: settings ?? [] }, JSON.stringify(changes));
    assert.equal((await setup()) !== before, settings !== null, JSON.stringify(changes));
  }
});

test('a runtime that was started for a named environment asks for a restart when that origin changes', async (t) => {
  const environments = (test) => ({ dev: 'https://dev.example.invalid', test });
  const write = (origin) => contosoCatalogue({ port: 0, solutionRoots: [] }, environments(origin));
  const portal = portalOf(t, write('https://a.example.invalid'));
  const json = async (...args) => {
    const result = await portal.run('mirage', ...args, ...SITE, '--json');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  const started = await json('start', '--env', 'test', '--port', '0');
  ownedFixture(t).add(() => portal.run('mirage', 'stop', ...SITE, '--port', new URL(started.url).port));
  const asks = async () => {
    const setup = await fetch(new URL('/_setup/api/status', started.url)).then((response) => response.json());
    const status = await fetch(new URL('/_sim/api/status', started.url)).then((response) => response.json());
    return [setup.runtime.restartRequired, status.running.configuration];
  };
  assert.deepEqual(await asks(), [false, { changed: false, settings: [] }]);
  const changed = write('https://c.example.invalid');
  fs.writeFileSync(path.join(portal.directory, 'paqvilo.config.yml'), JSON.stringify(changed));
  assert.deepEqual(await asks(), [true, { changed: true, settings: ['environments'] }]);
});
