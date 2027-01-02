// @test-kind contract: resolveObservedSettings() and readProfileCorrections() answer what a start with one deployment profile uses (docs/public-api.md); every setting value and file is invented
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadCatalogue, resolveMirageConfig } from 'paqvilo/lense';
import { loadProjectConfig, readProfileCorrections, resolveObservedSettings } from 'paqvilo/mirage';
import { contosoCatalogue, smallPortal } from './helpers/small-portal.mjs';

const PROFILES = { default: 'dev', profiles: { base: {}, shared: { extends: 'base' }, dev: { extends: 'shared' } } };
const OBSERVED = {
  loginPath: '/site',
  searchPage: 'summary',
  headers: { page: { 'x-site': 'site', 'x-gone': 'site' } },
  profiles: {
    base: { loginPath: '/base', headers: { page: { 'x-base': 'base', 'X-Site': 'base' } } },
    shared: { loginPath: null, headers: { page: { 'x-gone': null } } },
    dev: { headers: { page: { 'x-dev': 'dev' } } },
  },
};

const correction = (id, more) => ({
  id,
  purpose: 'local-only',
  reason: 'Invented reason',
  target: { sitesetting: `Contoso/${id}` },
  expect: 'any',
  set: 'x',
  ...more,
});

/** The settings of the catalogue site, read from another folder than that of the project. */
function settingsOf(folder) {
  const { sites, configDir, sourceRoot } = loadCatalogue({ config: folder.file('paqvilo.config.yml') });
  const { mirage, sourceDir } = sites.contoso;
  return resolveMirageConfig(mirage, { configDir, sourceRoot, sourceDir });
}
const places = ({ values }) => Object.fromEntries(values.map(({ path: names, profile }) => [names.join('/'), profile]));

test('raw deployment profiles give the same inherited settings and origins as a catalogue start', (t) => {
  const raw = { deploymentProfiles: PROFILES, observed: OBSERVED };
  const settings = settingsOf(smallPortal(t, { catalogue: contosoCatalogue(raw) }));
  for (const deploymentProfile of [undefined, 'shared', 'base', null]) {
    const options = { deploymentProfile };
    assert.deepEqual(resolveObservedSettings(raw, options), resolveObservedSettings(settings, options));
  }
  assert.throws(() => resolveObservedSettings({ deploymentProfiles: { profiles: { dev: { extends: 'missing' } } } }), {
    code: 'InvalidDeploymentProfile',
    message: /unknown profile 'missing'/,
  });
  assert.throws(() => resolveObservedSettings({ observed: OBSERVED }), /unknown deployment profile 'base'/);
});

test('each observed value in force has the profile that states it, or the site', (t) => {
  const mirage = { deploymentProfiles: PROFILES, observed: OBSERVED };
  const settings = settingsOf(smallPortal(t, { catalogue: contosoCatalogue(mirage) }));
  const dev = resolveObservedSettings(settings, { deploymentProfile: 'dev' });
  assert.deepEqual([dev.deploymentProfile, dev.extends], ['dev', ['shared', 'base']]);
  assert.deepEqual(dev.observed, {
    searchPage: 'summary',
    headers: { page: { 'x-site': 'base', 'x-base': 'base', 'x-dev': 'dev' } },
  });
  assert.deepEqual(places(dev), {
    searchPage: null,
    'headers/page/x-site': 'base',
    'headers/page/x-base': 'base',
    'headers/page/x-dev': 'dev',
  });
  for (const { path: names, value } of dev.values)
    assert.deepEqual(
      names.reduce((found, name) => found[name], dev.observed),
      value,
    );
  assert.deepEqual(resolveObservedSettings(settings), dev, 'the default profile');

  const base = resolveObservedSettings(settings, { deploymentProfile: 'base' });
  assert.deepEqual([base.extends, base.observed.loginPath, places(base).loginPath], [[], '/base', 'base']);
  const none = resolveObservedSettings(settings, { deploymentProfile: null });
  assert.deepEqual([none.deploymentProfile, none.extends, none.observed.loginPath], [null, [], '/site']);
  assert.ok(Object.values(places(none)).every((profile) => profile === null));

  dev.observed.headers.page['x-dev'] = 'changed';
  assert.equal(resolveObservedSettings(settings).observed.headers.page['x-dev'], 'dev', 'the answer is a copy');
  assert.deepEqual(resolveObservedSettings(resolveMirageConfig({}, { configDir: '.', sourceRoot: '.' })), {
    deploymentProfile: null,
    extends: [],
    observed: {},
    values: [],
  });
});

test('the corrections of a profile have the files they read, also a missing one', async (t) => {
  const mirage = { deploymentProfiles: PROFILES, corrections: ['rules/one.yml', 'rules/two.yml'] };
  const folder = smallPortal(t, { catalogue: contosoCatalogue(mirage) });
  folder.write('rules/one.yml', {
    corrections: [
      correction('always'),
      correction('parent', { profiles: ['base'], set: { file: 'values/present.txt' } }),
      correction('other', { profiles: ['shared'] }),
    ],
  });
  folder.write('rules/values/present.txt', 'x');
  folder.write('rules/two.yml', {
    corrections: [correction('absent', { optional: true, set: { file: '../local/absent.txt' } })],
  });
  const settings = settingsOf(folder);
  const always = { id: 'always', optional: false, files: [] };
  const parent = { id: 'parent', optional: false, files: [folder.file(path.join('rules', 'values', 'present.txt'))] };
  const other = { id: 'other', optional: false, files: [] };
  const absent = { id: 'absent', optional: true, files: [folder.file(path.join('local', 'absent.txt'))] };
  const expected = [always, parent, other, absent];
  assert.deepEqual(await readProfileCorrections(settings), expected);
  assert.deepEqual(await readProfileCorrections({ ...settings, deploymentProfiles: PROFILES }), expected);
  await assert.rejects(readProfileCorrections(mirage), /resolveMirageConfig/);
  assert.deepEqual(await readProfileCorrections(settings, { deploymentProfile: 'base' }), [always, parent, absent]);
  assert.deepEqual(await readProfileCorrections(settings, { deploymentProfile: null }), [always, absent]);

  folder.write('rules/two.yml', { corrections: [correction('absent', { set: { file: '../local/absent.txt' } })] });
  await assert.rejects(readProfileCorrections(settings), { code: 'InvalidCorrections', message: /absent\.txt/ });
  assert.deepEqual(await readProfileCorrections(resolveMirageConfig({}, { configDir: '.', sourceRoot: '.' })), []);
});

test('an unknown profile is refused with the configured ones', async (t) => {
  const mirage = { deploymentProfiles: PROFILES, observed: OBSERVED };
  const settings = settingsOf(smallPortal(t, { catalogue: contosoCatalogue(mirage) }));
  const unknown = { message: /^Unknown deployment profile "dve"\. .*dev/ };
  assert.throws(() => resolveObservedSettings(settings, { deploymentProfile: 'dve' }), unknown);
  await assert.rejects(readProfileCorrections(settings, { deploymentProfile: 'dve' }), unknown);
  assert.throws(() => resolveObservedSettings({}, { deploymentProfile: 'dev' }), /The site configures none\.$/);
});

test('a portal of a project file is read in the same way', async (t) => {
  const folder = smallPortal(t);
  folder.write('rules.yml', { corrections: [correction('always')] });
  const file = folder.write('contoso.project.yml', {
    version: 2,
    deploymentProfiles: PROFILES,
    corrections: 'rules.yml',
    portals: [{ id: 'web', path: './portal', observed: OBSERVED }],
  });
  const [portal] = (await loadProjectConfig(file)).portals;
  assert.equal(places(resolveObservedSettings(portal))['headers/page/x-base'], 'base');
  assert.deepEqual(await readProfileCorrections(portal), [{ id: 'always', optional: false, files: [] }]);
});
