// @test-kind contract: startup profiles inherit with `extends`, and catalogue and project files accept YAML merge keys (mirage/docs/data-packs.md)
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadCatalogue, loadConfig, resolveMirageConfig } from '../lense/config.mjs';
import { SetupStore } from '../lense/setup/store.mjs';
import { loadProjectConfig } from '../mirage/lib/project-config.mjs';
import { makeTemporaryDirectory } from '../mirage/testing/owned-fixture.mjs';

const site = (profiles, settings = '') => `sites:
  contoso:
    source: portal
    defaultEnv: local
    environments: { local: 'http://127.0.0.1:8787' }
    mirage:
      ${settings}
      profiles:
${profiles.replace(/^/gm, '        ')}
`;
async function workspace(t, profiles, settings) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'profile-inheritance-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.mkdir(path.join(directory, 'portal/web-pages'), { recursive: true });
  await fs.writeFile(path.join(directory, 'portal/website.yml'), 'adx_name: Contoso\n');
  const config = path.join(directory, 'paqvilo.config.yml');
  await fs.writeFile(config, site(profiles, settings));
  return { directory, config };
}
async function profilesOf(t, profiles, settings) {
  const { config } = await workspace(t, profiles, settings);
  const catalogue = loadCatalogue({ config }, {});
  return resolveMirageConfig(catalogue.sites.contoso.mirage, { configDir: catalogue.configDir }).profiles;
}

test('a profile inherits every setting of the profile it extends and overrides its own', async (t) => {
  const profiles = await profilesOf(
    t,
    `api: { extends: team, preset: other, datasets: [own], environmentVariables: { x_B: two } }
team:
  extends: base
  operations: { 'cloud-flow:one': { mode: exported }, 'cloud-flow:two': { mode: exported, activation: local-enabled } }
base:
  startPath: /a/
  preset: core
  datasets: [common, extra]
  environmentVariables: { x_A: one, x_B: one }
  operations: { 'cloud-flow:one': { mode: disabled, note: base } }
  dataverse: { enabled: true, port: 0 }`,
  );
  const { api } = profiles;
  assert.equal(api.startPath, '/a/');
  assert.equal(api.preset, 'other');
  assert.equal(api.name, 'api');
  assert.equal('extends' in api, false);
  assert.deepEqual(
    api.datasets.map((item) => item.id),
    ['own'],
  );
  assert.deepEqual(api.environmentVariables, { x_A: 'one', x_B: 'two' });
  assert.deepEqual(api.operations, {
    'cloud-flow:one': { mode: 'exported' },
    'cloud-flow:two': { mode: 'exported', activation: 'local-enabled' },
  });
  assert.deepEqual(api.dataverse, { enabled: true, port: 0 });
  assert.equal(profiles.base.preset, 'core');
});

test('a profile inherits launch settings and whole companion services, and operation groups keep every service field', async (t) => {
  const managedIdentity = '33333333-3333-4333-8333-333333333333';
  const { base, api, quick } = await profilesOf(
    t,
    `base:
  startupTimeout: 5000
  nodeHeapMb: 900
  preStart: [[node, prepare.mjs]]
  companionServices:
    - name: worker
      command: [node, worker.mjs]
      port: 0
      stdin: pipe
      outbound: loopback-only
      logFile: true
      managedIdentity: ${managedIdentity}
      operationGroups: [quiet]
api: { extends: base, nodeHeapMb: 1800, operationGroups: [quiet] }
quick: { extends: api, preStart: [], companionServices: [] }`,
    "operationGroups: { quiet: { pluginRules: { 'send-mail': false } } }",
  );
  assert.deepEqual([api.startupTimeout, api.nodeHeapMb, api.preStart], [5000, 1800, base.preStart]);
  assert.deepEqual(api.preStart[0].command, ['node', 'prepare.mjs']);
  assert.deepEqual(api.companionServices, base.companionServices);
  const [worker] = api.companionServices;
  assert.deepEqual(
    [worker.stdin, worker.outbound, worker.managedIdentity, worker.pluginRules, api.pluginRules],
    ['pipe', 'loopback-only', managedIdentity, { 'send-mail': false }, { 'send-mail': false }],
  );
  assert.ok(worker.logFile);
  assert.deepEqual([quick.startupTimeout, quick.preStart, quick.companionServices], [5000, [], []]);
});

test('the launch opens the inherited start page', async (t) => {
  const { config } = await workspace(t, 'base: { startPath: /a/ }\napi: { extends: base }');
  const loaded = await loadConfig({ config, site: 'contoso', profile: 'api' }, process.env, { mirageLaunch: true });
  assert.equal(loaded.site.startPath, '/a/');
});

test('a cycle, an unknown parent and a malformed parent fail and name the profile', async (t) => {
  const refused = (profiles, message) => assert.rejects(profilesOf(t, profiles), message);
  await refused(
    'a: { extends: b }\nb: { extends: c }\nc: { extends: a }',
    /profiles\.c\.extends forms a cycle: a -> b -> c -> a\./,
  );
  await refused('a: { extends: a }', /profiles\.a\.extends forms a cycle: a -> a\./);
  await refused(
    'a: { extends: bsae }\nbase: {}',
    /profiles\.a\.extends names the unknown profile 'bsae'\. Profiles: a, base\./,
  );
  await refused('a: { extends: toString }', /unknown profile 'toString'/);
  await refused('a: { extends: [base] }\nbase: {}', /profiles\.a\.extends must be the ID of another profile\./);
  await refused('a: { extends: base }\nbase: { bogus: 1 }', /Unknown setting .*bogus/);
});

// A catalogue with the given profiles in each part that can declare some.
async function layered(t, { defaults, organization, profiles, local }) {
  const { directory, config } = await workspace(t, 'none: {}');
  const catalogue = {
    ...(defaults && { defaults: { mirage: { profiles: defaults } } }),
    ...(organization && { organizations: { team: { portals: ['contoso'], profiles: organization } } }),
    sites: {
      contoso: {
        source: 'portal',
        environments: { local: 'http://127.0.0.1:8787' },
        ...(profiles && { mirage: { profiles } }),
      },
    },
  };
  await fs.writeFile(config, JSON.stringify(catalogue));
  if (local)
    await fs.writeFile(
      path.join(directory, 'paqvilo.config.local.yml'),
      JSON.stringify({ sites: { contoso: { mirage: { profiles: local } } } }),
    );
  return config;
}
const layeredProfiles = async (t, parts) => {
  const catalogue = loadCatalogue({ config: await layered(t, parts) }, {});
  return resolveMirageConfig(catalogue.sites.contoso.mirage, { configDir: catalogue.configDir }).profiles;
};

test('a profile extends one that another part of the catalogue declares', async (t) => {
  const base = { startPath: '/a/', environmentVariables: { x_A: 'one' } };
  const api = { extends: 'base', environmentVariables: { x_B: 'two' } };
  for (const parts of [
    { defaults: { base }, profiles: { api } },
    { organization: { base }, profiles: { api } },
    { profiles: { base }, local: { api } },
    { defaults: { api }, profiles: { base } },
  ]) {
    const profiles = await layeredProfiles(t, parts);
    assert.deepEqual([profiles.api.startPath, profiles.api.environmentVariables], ['/a/', { x_A: 'one', x_B: 'two' }]);
  }
  const config = await layered(t, { defaults: { base }, profiles: { api } });
  const loaded = await loadConfig({ config, site: 'contoso', profile: 'api' }, {}, { mirageLaunch: true });
  assert.equal(loaded.site.startPath, '/a/');
  // A shared default changes for one site only.
  const own = await layeredProfiles(t, { defaults: { base }, profiles: { base: { startPath: '/b/' }, api } });
  assert.deepEqual([own.api.startPath, own.api.environmentVariables.x_A], ['/b/', 'one']);
});

test('an unknown parent and a cycle are found in the merged profiles when the catalogue is read', async (t) => {
  const refused = async (parts, message) => {
    const config = await layered(t, parts);
    assert.throws(() => loadCatalogue({ config }, {}), message);
  };
  await refused(
    { defaults: { base: {} }, profiles: { api: { extends: 'bsae' } } },
    /sites\.contoso\.mirage\.profiles\.api\.extends names the unknown profile 'bsae'\. Profiles: base, api\./,
  );
  await refused(
    { defaults: { base: { extends: 'api' } }, profiles: { api: { extends: 'base' } } },
    /profiles\.api\.extends forms a cycle: base -> api -> base\./,
  );
  await refused(
    { defaults: { base: { extends: ['api'] } } },
    /defaults\.mirage\.profiles\.base\.extends must be the ID of another profile\./,
  );
});

test('Setup refuses to save a parent that no part of the catalogue declares', async (t) => {
  const config = await layered(t, { defaults: { base: { startPath: '/a/' } }, profiles: { api: { extends: 'base' } } });
  const store = new SetupStore({ directory: path.dirname(config), processEnv: {} });
  const before = await fs.readFile(config, 'utf8');
  const save = async (value) =>
    store.save({
      layer: 'shared',
      revision: (await store.snapshot()).revision,
      operations: [{ op: 'set', path: ['sites', 'contoso', 'mirage', 'profiles', 'api', 'extends'], value }],
    });
  await assert.rejects(save('gone'), /unknown profile 'gone'/);
  assert.equal(await fs.readFile(config, 'utf8'), before);
});

const MERGED = 'base: &base { startPath: /a/, preset: core }\napi:\n  <<: *base\n  preset: other';

test('YAML merge keys work in a catalogue and a project file', async (t) => {
  const { api } = await profilesOf(t, MERGED);
  assert.deepEqual([api.startPath, api.preset], ['/a/', 'other']);
  const { directory } = await workspace(t, MERGED);
  const file = path.join(directory, 'api.yml');
  await fs.writeFile(file, 'version: 2\nruntime:\n  <<: { kind: dataverse-api }\nsolutions: []\n');
  assert.equal((await loadProjectConfig(file)).runtime.kind, 'dataverse-api');
});

test('Setup reads merge keys and keeps them when it saves another field', async (t) => {
  const { directory, config } = await workspace(t, MERGED);
  const store = new SetupStore({ directory, processEnv: {} });
  const { revision } = await store.snapshot();
  await store.save({
    layer: 'shared',
    revision,
    operations: [
      { op: 'set', path: ['sites', 'contoso', 'mirage', 'port'], value: 8791 },
      { op: 'set', path: ['sites', 'contoso', 'mirage', 'profiles', 'api', 'startPath'], value: '/b/' },
    ],
  });
  const saved = await fs.readFile(config, 'utf8');
  assert.match(saved, /base: &base \{ startPath: \/a\/, preset: core \}/);
  assert.match(saved, /<<: \*base/);
  const { mirage } = loadCatalogue({ config }, {}).sites.contoso;
  assert.deepEqual(mirage.profiles.api, { startPath: '/b/', preset: 'other' });
});
