// @test-kind contract: real start/stop cycles share the core and add each selected dataset exactly once.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { workspace } from './mirage-stop-workspace.mjs';
import { devSetupOptions } from '../lense/commands/dev.mjs';
import { startSetupServer } from '../lense/setup/server.mjs';
import { mirageCommandConfiguration } from '../lense/commands/mirage.mjs';
import { parseSetting, runtimeIdentity, runtimeOptions, startupPresetChoice } from '../mirage/lib/config-keys.mjs';
import { readStateFile } from '../mirage/lib/state-storage.mjs';
import { startupDataset } from '../mirage/lib/startup-dataset.mjs';

const pack = `
import fs from 'node:fs';
export default {
  id: 'slices', name: 'Shared', description: 'Invented team datasets', matches: () => true,
  presets: () => ({core: {
    name: 'Core', mappings: {widget:{idColumn:'widgetid',entitySet:'widgets'},contact:{idColumn:'contactid',entitySet:'contacts'}},
    tables: {widget:[{widgetid:'core'}],contact:[]}, permissions:[],
  }}),
  profiles:{common:{},one:{},two:{}},
  async dataset({profile}) {
    fs.appendFileSync(new URL('./calls.txt',import.meta.url),profile+'\\n');
    const contactId = '11111111-1111-4111-8111-11111111111'+['common','one','two'].indexOf(profile);
    return {
      tables:{widget:[{widgetid:'core'},{widgetid:profile}],contact:[{contactid:contactId,fullname:profile}]},
      personaCatalog:{version:1,groups:[{id:profile,label:profile}],personas:[{key:profile,group:profile,contactId}]},
    };
  },
};`;
const team = (name) => ({
  preset: 'core',
  datasets: [
    { id: 'common', pack: 'slices' },
    { id: name, pack: 'slices' },
  ],
  personaGroups: [name, 'common'],
  startPath: '/' + name + '/',
  defaultPersona: name,
  deploymentProfile: 'development',
  environmentVariables: { sample_Team: name },
  dataverse: { enabled: false },
});

test('browser-facing Setup keeps the Mirage startup profile and listener but never a browser profile', async (t) => {
  const { directory, defaults } = await workspace(t);
  const config = path.join(directory, 'team.json');
  const mirage = { profiles: { 'no.workers': { companionServices: [] } } };
  const site = { source: 'portal', environments: { dev: 'https://test.invalid' }, mirage };
  await fs.writeFile(config, JSON.stringify({ sourceRoot: defaults, sites: { portal: site } }));
  const args = { config, site: 'portal', profile: 'no.workers', 'dataverse-port': '0', portals: 'selected' };
  const cfg = await mirageCommandConfiguration(args, 'dev', { env: {} });
  const dev = { ...cfg, mirage: true };
  const server = await startSetupServer(devSetupOptions(dev, args));
  try {
    const status = await (await fetch(new URL('api/status', server.url))).json();
    assert.match(
      status.runtime.restartCommand,
      /mirage dev .*--profile no\.workers --dataverse-port 0 --portals selected/,
    );
  } finally {
    await server.close();
  }
  const project = path.join(directory, 'project.yml');
  const linked = { ...dev, mirageConfig: { ...cfg.mirageConfig, project } };
  assert.equal(devSetupOptions(linked, { ...args, config: undefined, project }).config, config);
  assert.equal(devSetupOptions(dev, { ...args, profile: 'browser' }).startupProfileName, undefined);
  assert.equal(devSetupOptions({ ...cfg, mirage: false }, args).startupProfileName, undefined);
});

test('team launches focus persona and navigation and add slices to a shared checkpoint', async (t) => {
  const { directory, defaults, start, run } = await workspace(t);
  const config = path.join(directory, 'team.json');
  const target = ['--config', config, '--site', 'portal'];
  const mirage = {
    port: 0,
    solutionRoots: ['./solution'],
    dataPacks: ['./pack.mjs'],
    deploymentProfiles: { profiles: { development: { environmentVariables: './development.json' } } },
    profiles: {
      'team-a': team('one'),
      'team-b': team('two'),
      'team-error': {
        datasets: [
          { id: 'temporary', pack: 'slices', profile: 'common' },
          { id: 'missing', pack: 'unregistered' },
        ],
      },
    },
  };
  await fs.writeFile(
    config,
    JSON.stringify({
      sourceRoot: defaults,
      sites: { portal: { source: 'portal', environments: { dev: 'https://test.invalid' }, mirage } },
    }),
  );
  await fs.writeFile(path.join(directory, 'pack.mjs'), pack);
  const variable = path.join(defaults, 'solution', 'environmentvariabledefinitions', 'sample_Team');
  await fs.mkdir(variable, { recursive: true });
  await fs.writeFile(
    path.join(variable, 'environmentvariabledefinition.xml'),
    '<environmentvariabledefinition schemaname="sample_Team"><defaultvalue>default</defaultvalue><type>100000000</type></environmentvariabledefinition>',
  );
  await fs.writeFile(
    path.join(directory, 'development.json'),
    JSON.stringify({ EnvironmentVariables: [{ SchemaName: 'sample_Team', Value: 'base' }] }),
  );
  let stateFile;
  for (const [profile, name] of [
    ['team-a', 'one'],
    ['team-b', 'two'],
    ['team-a', 'one'],
  ]) {
    const cfg = await mirageCommandConfiguration({ config, site: 'portal', profile }, 'dev', { env: {} });
    assert.equal(cfg.site.startPath, '/' + name + '/');
    assert.equal(cfg.browser.profile, null);
    const started = await start([...target, '--profile', profile, '--dataverse-enabled', '--dataverse-port', '0']);
    stateFile ??= started.stateFile;
    assert.equal(started.stateFile, stateFile);
    assert.equal(started.runtime.startupPreset.profile, profile);
    const setup = async () => (await (await fetch(new URL('/_setup/api/status', started.adminUrl))).json()).runtime;
    assert.ok(
      (await setup()).restartCommand.includes('--profile ' + profile + ' --dataverse-enabled --dataverse-port 0'),
    );
    if (profile === 'team-b') {
      const original = await fs.readFile(config, 'utf8');
      const changed = JSON.parse(original);
      delete changed.sites.portal.mirage.profiles[profile];
      await fs.writeFile(config, JSON.stringify(changed));
      const removed = await setup();
      assert.equal(removed.restartRequired, true);
      assert.equal(removed.restartCommand, null);
      const status = await (await fetch(new URL('/_sim/api/status', started.adminUrl))).json();
      assert.deepEqual(status.running.configuration, { changed: true, settings: [], loadable: false });
      await fs.writeFile(config, original);
    }
    assert.equal(started.runtime.startupPreset.mode, 'bootstrap');
    assert.equal(started.runtime.startupPreset.defaultPersona, name);
    assert.equal(started.runtime.startupPreset.startPath, '/' + name + '/');
    const get = async (endpoint) => (await fetch(started.url + '/_sim/api/' + endpoint)).json();
    const personas = await get('personas');
    assert.deepEqual(
      personas.groups.map((group) => group.id),
      [name, 'common'],
    );
    assert.equal(personas.personas.find((persona) => persona.default)?.key, name);
    assert.equal(personas.total, 2);
    const session = await get('session');
    assert.equal(session.signedIn, false);
    assert.equal(session.defaultPersona.contactId, personas.personas.find((persona) => persona.key === name).contactId);
    const env = await get('environment');
    assert.equal(env.profileSelection.profile, 'development');
    assert.equal(
      env.environmentVariables.definitions.find((item) => item.schemaName === 'sample_Team')?.effectiveValue,
      name,
    );
    assert.equal((await get('dataverse')).enabled, true);
    const stopped = await run(['mirage', 'stop', ...target, '--json']);
    assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
  }
  const state = await readStateFile(stateFile);
  assert.deepEqual(
    state.tables.widget.map((row) => row.widgetid),
    ['core', 'common', 'one', 'two'],
  );
  assert.deepEqual(state.provenance.datasetSlices, ['common', 'one', 'two']);
  assert.equal(await fs.readFile(path.join(directory, 'calls.txt'), 'utf8'), 'common\none\ntwo\n');
  const failed = await run(['mirage', 'start', ...target, '--profile', 'team-error', '--json']);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stdout + failed.stderr, /names the data pack 'unregistered', which is not registered/);
  assert.deepEqual((await readStateFile(stateFile)).provenance.datasetSlices, ['common', 'one', 'two']);
});

test('startup profile validation and command precedence', () => {
  const profile = team('one');
  const profiles = parseSetting('profiles', { team: profile });
  const catalogue = { profiles, preset: 'fallback', dataverse: { enabled: false, port: 5000 } };
  const args = { profile: 'team', 'dataverse-port': '0', preset: 'override' };
  const opts = runtimeOptions({ catalogue, args });
  assert.equal(opts.deploymentProfiles.default, 'development');
  assert.equal(opts.dataverse.enabled, true);
  assert.equal(opts.dataverse.port, 0);
  assert.equal(startupPresetChoice(args, { catalogue }).preset, 'override');
  assert.notDeepEqual(runtimeIdentity(opts), runtimeIdentity(runtimeOptions({ catalogue })));
  assert.throws(() => runtimeOptions({ catalogue, args: { profile: 'missing' } }), /Unknown Mirage startup profile/);
  assert.throws(() => runtimeOptions({ catalogue, args: { 'dataverse-port': '65536' } }), /dataverse-port/);
  assert.throws(
    () => parseSetting('profiles', { team: { environmentVariables: { x_bad: { value: 'broken' } } } }),
    /string, number or boolean/,
  );
  assert.throws(() => parseSetting('profiles', { team: { startPath: '/%2fexample.invalid' } }), /relative path/);
  assert.throws(
    () => parseSetting('profiles', { team: { datasets: [...profile.datasets, ...profile.datasets] } }),
    /distinct/,
  );
});

// @test-kind security: service probes are loopback-only and a command's working directory stays in the catalogue tree.
test('service launch rejects non-local URLs and cwd escapes before executing a command', () => {
  const service = { name: 'my-service', command: ['node', 'run.mjs'], readinessUrl: 'http://127.0.0.1:2345/ready' };
  const parse = (override) => parseSetting('profiles', { team: { companionServices: [{ ...service, ...override }] } });
  assert.throws(() => parse({ readinessUrl: 'https://remote.invalid/path' }), /loopback/);
  assert.throws(() => parse({ cwd: '../other' }), /relative/);
  assert.throws(() => parse({ command: 'node run.mjs' }), /array/);
  assert.throws(() => parse({ rewriteFrom: ['http://127.0.0.1/'] }), /external URL/);
});

test('named slices and explicit merge options survive catalogue parsing and change runtime reuse', () => {
  const profile = (datasets) => parseSetting('profiles', { team: { datasets } }).team;
  const item = { id: 'release', pack: 'desk', patchRows: true, groupMetadata: 'slice', additivePermissions: true };
  const full = profile(['inbox', item]);
  assert.deepEqual(full.datasets, [
    { id: 'inbox', profile: 'inbox', counts: {} },
    { profile: 'release', counts: {}, ...item },
  ]);
  assert.notDeepEqual(
    runtimeIdentity({ startupProfile: full }),
    runtimeIdentity({ startupProfile: profile(['inbox', { ...item, additivePermissions: false }]) }),
  );
  for (const [key, value] of [
    ['groupMetadata', 'both'],
    ['patchRows', 1],
    ['additivePermissions', 'yes'],
  ]) {
    assert.throws(() => profile([{ ...item, [key]: value }]), new RegExp(key));
  }
  assert.throws(() => profile(['release', item]), /distinct/);
  assert.throws(() => profile(['../inbox']), /ID/);
});

// @test-kind security: selected child environment changes affect reuse without exposing their values.
test('only allow-listed companion environment changes invalidate a portal or project launch', async (t) => {
  const { directory } = await workspace(t);
  const file = path.join(directory, '.env');
  const service = { name: 'worker', command: ['node', 'worker.mjs'], port: 0, passEnv: ['FIXTURE_CHECKOUT'] };
  const read = () => {
    const companionServices = parseSetting('companionServices', [service], { base: directory });
    const startupProfile = parseSetting(
      'profiles',
      { team: { companionServices: [service] } },
      { base: directory },
    ).team;
    return [runtimeIdentity({ companionServices }), runtimeIdentity({ startupProfile })];
  };
  await fs.writeFile(file, 'FIXTURE_CHECKOUT=checkout-one\nPRIVATE_NOTE=first\n');
  const first = read();
  await fs.writeFile(file, 'FIXTURE_CHECKOUT=checkout-one\nPRIVATE_NOTE=second\n');
  assert.deepEqual(read(), first);
  await fs.writeFile(file, 'FIXTURE_CHECKOUT=checkout-two\nPRIVATE_NOTE=second\n');
  const second = read();
  assert.doesNotMatch(JSON.stringify([first, second]), /checkout-one|checkout-two|PRIVATE_NOTE/);
  for (const [index, identity] of first.entries()) assert.notDeepEqual(identity, second[index]);
});

// @test-kind security: rotated application credentials must invalidate a running companion without recording the value.
test('only the selected local application affects companion credential reuse', (t) => {
  const key = 'SYNTHETIC_LAUNCH_' + process.pid;
  const other = key + '_UNUSED';
  t.after(() => {
    delete process.env[key];
    delete process.env[other];
  });
  const clientId = '12345678-4321-4321-8321-000000000001';
  const applications = [
    { appId: clientId, secretEnvironmentVariable: key },
    { appId: '12345678-4321-4321-8321-000000000002', secretEnvironmentVariable: other },
  ];
  const companionServices = parseSetting('companionServices', [
    { name: 'worker', command: ['node', 'worker.mjs'], port: 0, clientId, entraAuthority: 'local' },
  ]);
  const read = () => runtimeIdentity({ dataverse: { applications }, companionServices });
  const absent = read();
  process.env[key] = 'invented-one';
  const initial = read();
  process.env[other] = 'invented-unused';
  assert.deepEqual(read(), initial);
  process.env[key] = 'invented-two';
  assert.doesNotMatch(JSON.stringify([initial, read()]), /invented-/);
  assert.notDeepEqual(read(), initial);
  assert.notDeepEqual(absent, initial);
});

test('a short slice ID must identify one registered pack before any generator runs', async () => {
  const calls = [];
  const generate = async ({ profile, seed, counts }) => {
    calls.push(profile);
    return { provenance: { seed, count: counts.widgets } };
  };
  const packs = [
    { id: 'plain', datasets: { sample: generate } },
    { id: 'legacy', profiles: { sample: {}, extra: {} }, dataset: generate },
    { id: 'fallback', dataset: generate },
  ];
  const [item] = parseSetting('profiles', {
    team: { datasets: [{ id: 'sample', seed: 1, counts: { widgets: 3 } }] },
  }).team.datasets;
  await assert.rejects(startupDataset(packs, item), /Multiple data packs/);
  await assert.rejects(startupDataset([], item), /No registered data pack/);
  assert.deepEqual(calls, []);
  const fragment = { provenance: { seed: 1, count: 3 } };
  assert.deepEqual(await startupDataset(packs, { ...item, pack: 'plain' }), { packId: 'plain', fragment });
  assert.deepEqual(await startupDataset(packs, { ...item, profile: 'extra' }), { packId: 'legacy', fragment });
  assert.deepEqual(await startupDataset(packs, { ...item, profile: 'custom' }), { packId: 'fallback', fragment });
  assert.deepEqual(calls, ['sample', 'extra', 'custom']);
});

test('named fragments from one pack patch the selected fields, activate both rules and update the persona picker', async (t) => {
  const { directory, defaults, start, run } = await workspace(t);
  const config = path.join(directory, 'named.json');
  const target = ['--config', config, '--site', 'portal'];
  const contactId = '12345678-4321-4321-8321-000000000001';
  const base = {
    name: 'Core',
    mappings: {
      widget: { idColumn: 'widgetid', entitySet: 'widgets' },
      contact: { idColumn: 'contactid', entitySet: 'contacts' },
    },
    tables: {
      widget: [{ widgetid: 'base', name: 'Preserved' }],
      contact: [{ contactid: contactId, fullname: 'Editor' }],
    },
    permissions: [],
    personaCatalog: {
      version: 1,
      groups: [{ id: 'staff', label: 'Staff' }],
      personas: [{ key: 'editor', group: 'staff', contactId }],
    },
  };
  const common = { id: 'common', entity: 'widget', operations: ['create'], set: { first: 'enabled' } };
  const datasets = {
    common: {
      tables: { widget: [{ widgetid: 'base', name: 'Skipped' }] },
      provenance: { source: 'common' },
      plugins: [common],
    },
    review: {
      tables: { widget: [{ widgetid: 'base', detail: 'Added' }] },
      provenance: { source: 'review' },
      plugins: [common, { id: 'review', entity: 'widget', operations: ['create'], set: { second: 'enabled' } }],
      personaCatalog: {
        version: 1,
        groups: [{ id: 'staff', label: 'Reviewers', hint: 'Handle reviews' }],
        personas: [],
      },
    },
  };
  const module = `export default {
    id:'desk', name:'Desk', description:'Local example', matches:()=>true,
    presets:()=>({core:${JSON.stringify(base)}}), datasets:${JSON.stringify(datasets)}
  };`;
  const mirage = {
    port: 0,
    dataPacks: ['./desk.mjs'],
    profiles: {
      team: {
        preset: 'core',
        datasets: ['common', { id: 'review', pack: 'desk', patchRows: true, groupMetadata: 'slice' }],
      },
    },
  };
  await fs.writeFile(path.join(directory, 'desk.mjs'), module);
  await fs.writeFile(
    config,
    JSON.stringify({
      sourceRoot: defaults,
      sites: { portal: { source: 'portal', environments: { dev: 'https://test.invalid' }, mirage } },
    }),
  );
  const started = await start([...target, '--profile', 'team']);
  assert.deepEqual(started.runtime.startupPreset.datasets, ['common', 'review']);
  const api = started.url + '/_sim/api/';
  const people = await (await fetch(api + 'personas')).json();
  const group = people.groups.find(({ id }) => id === 'staff');
  assert.equal(group.label, 'Reviewers');
  assert.equal(group.hint, 'Handle reviews');
  const { csrf } = await (await fetch(api + 'state')).json();
  const created = await fetch(api + 'records/widget', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': csrf },
    body: JSON.stringify({ widgetid: 'new' }),
  });
  assert.ok(created.ok, await created.text());
  const stopped = await run(['mirage', 'stop', ...target, '--json']);
  assert.equal(stopped.status, 0, stopped.stderr);
  const state = await readStateFile(started.stateFile);
  assert.deepEqual(state.provenance.datasetSlices, ['common', 'review']);
  for (const slice of ['common', 'review'])
    assert.equal(state.provenance.datasetSliceDetails[slice].provenance.source, slice);
  assert.deepEqual(
    state.plugins.map((rule) => rule.id),
    ['common', 'review'],
  );
  const rows = state.tables.widget;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].name, 'Preserved');
  assert.equal(rows[0].detail, 'Added');
  assert.equal(rows[1].first, 'enabled');
  assert.equal(rows[1].second, 'enabled');
  mirage.profiles.team.datasets[1].pack = 'other';
  const updated = JSON.parse(await fs.readFile(config, 'utf8'));
  updated.sites.portal.mirage = mirage;
  await fs.writeFile(config, JSON.stringify(updated));
  const mismatch = await run(['mirage', 'start', ...target, '--profile', 'team', '--json']);
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stdout + mismatch.stderr, /review.*desk.*distinct slice ID/);
});
