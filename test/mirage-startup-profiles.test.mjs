// @test-kind contract: real start/stop cycles share the core and add each selected dataset exactly once.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { workspace } from './mirage-stop-workspace.mjs';
import { mirageCommandConfiguration } from '../lense/commands/mirage.mjs';
import { parseSetting, runtimeIdentity, runtimeOptions, startupPresetChoice } from '../mirage/lib/config-keys.mjs';
import { readStateFile } from '../mirage/lib/state-storage.mjs';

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
  assert.match(failed.stdout + failed.stderr, /Missing dataset generator for data pack 'unregistered'/);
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
