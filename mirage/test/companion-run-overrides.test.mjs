// @test-kind contract: a program changes declared companion services and rule switches for one run, and reads what a configuration starts (docs/public-api.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSimulator, loadCompanionServices } from '../api.mjs';
import { companionOptions } from '../lib/companion-options.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { withoutToolkitEnvironment } from '../../test/fixture.mjs';
import { sourceFixture } from './fixtures/source-site.mjs';

const CONTACT = '55555555-5555-4555-8555-555555555555';
const SECRET = 'invented-Secret-value-1';
const pack = `export default {
  id: 'contoso', name: 'Contoso', description: 'Invented pack', matches: () => true,
  presets: () => ({ core: { name: 'Core', description: 'One row',
    mappings: { contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' } },
    tables: { contact: [{ contactid: '${CONTACT}', fullname: 'Ada Example' }] },
    plugins: [
      { id: 'greeting', entity: 'contact', operations: ['create'], set: { nickname: 'Ada' } },
      { id: 'title', entity: 'contact', operations: ['create'], set: { jobtitle: 'Engineer' } },
    ] } }),
};`;
// Writes what it got, then answers.
const worker = `import fs from 'node:fs';
import http from 'node:http';
const { MODE, KEPT, DROPPED, API_TOKEN } = process.env;
console.log('token', API_TOKEN);
fs.writeFileSync(process.env.REPORT, JSON.stringify({ args: process.argv.slice(2), execPath: process.execPath, MODE, KEPT, DROPPED }));
http.createServer((request, response) => response.end('ready')).listen(Number(process.env.PORT), '127.0.0.1');`;
const service = {
  name: 'worker',
  command: ['${paqviloNode}', 'worker.mjs', '${paqviloCli}'],
  env: { MODE: 'configured', KEPT: 'yes', DROPPED: 'yes', REPORT: 'report.json', API_URL: '${portalOrigin}/api' },
  plainEnv: ['DROPPED'],
  pluginRules: { greeting: false },
};

// The rules belong to the preset of the profiles.
const { pluginRules: _, ...plain } = service;

async function site(t, mirage = {}) {
  withoutToolkitEnvironment(t);
  const { root } = await sourceFixture(t, {
    prefix: 'paqvilo-run-overrides-',
    files: {
      'portal/website.yml': 'adx_name: Contoso\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n',
      'portal/web-pages/home/Home.webpage.yml':
        'adx_name: Home\nadx_partialurl: /\nadx_webpageid: 22222222-2222-4222-8222-222222222222\n',
      'pack.mjs': pack,
      'worker.mjs': worker,
      'paqvilo.config.yml': JSON.stringify({
        sites: {
          contoso: {
            source: 'portal',
            environments: { local: 'http://127.0.0.1:8787' },
            mirage: {
              ...mirage,
              dataPacks: [{ id: 'contoso', module: './pack.mjs' }],
              profiles: {
                functions: { preset: 'core', pluginRules: { title: false }, companionServices: [service] },
                quiet: { preset: 'core' },
              },
            },
          },
        },
      }),
    },
  });
  return { root, selection: { config: path.join(root, 'paqvilo.config.yml'), site: 'contoso' } };
}
async function start(t, options) {
  const sim = await createSimulator({ watch: false, ...options });
  ownedFixture(t).add(() => sim.close());
  return sim;
}
const report = async (root) => JSON.parse(await fs.readFile(path.join(root, 'report.json'), 'utf8'));
/** What the two rules write into a new row. */
async function created(sim) {
  await sim.store.create('contact', { fullname: 'Grace Example' }, { admin: true });
  const { nickname, jobtitle } = sim.store.state.tables.contact.find((row) => row.fullname === 'Grace Example');
  return [nickname, jobtitle];
}

test('a run changes the variables and arguments of a configured service, and the next run has the declared ones', async (t) => {
  const { root, selection } = await site(t);
  const cli = fileURLToPath(new URL('../../bin/paqvilo.mjs', import.meta.url));
  const options = { ...selection, profile: 'functions', stateDir: path.join(root, 'state') };
  const changed = await start(t, {
    ...options,
    companionOverrides: {
      worker: { env: { MODE: 'one run', DROPPED: null, API_TOKEN: SECRET }, args: ['--timer'], logFile: true },
    },
  });
  assert.deepEqual(await report(root), {
    args: [cli, '--timer'],
    execPath: process.execPath,
    MODE: 'one run',
    KEPT: 'yes',
  });
  const log = changed.state().status.startupPreset.companionLogs.worker;
  await changed.close();
  assert.equal(await fs.readFile(log, 'utf8'), 'token [redacted]\n', 'an overriding secret is masked');

  await start(t, options);
  assert.deepEqual(await report(root), {
    args: [cli],
    execPath: process.execPath,
    MODE: 'configured',
    KEPT: 'yes',
    DROPPED: 'yes',
  });
});

test('companionServices of the call replace those of a portal profile, and an empty list starts none', async (t) => {
  const { root, selection } = await site(t);
  const own = { ...plain, name: 'own', env: { ...service.env, MODE: 'own', REPORT: 'own.json' } };
  const written = async () => (await fs.readdir(root)).filter((name) => ['own.json', 'report.json'].includes(name));
  const run = async (options) => {
    for (const name of await written()) await fs.rm(path.join(root, name));
    const sim = await start(t, { ...selection, stateDir: path.join(root, 'state'), ...options });
    const { companionServices } = sim.state().status.startupPreset ?? {};
    await sim.close();
    return [await written(), companionServices];
  };
  const profile = 'functions';
  assert.deepEqual(await run({ profile }), [['report.json'], 'ready']);
  assert.deepEqual((await run({ profile, companionServices: [] }))[0], []);
  assert.deepEqual(await run({ profile, companionServices: [own] }), [['own.json'], 'ready']);
  assert.deepEqual((await run({ companionServices: [] }))[0], []);
  assert.deepEqual(await run({ companionServices: [own] }), [['own.json'], 'ready']);
  // The rest of the profile stays, and overrides apply to the services of the call.
  const sim = await start(t, {
    ...selection,
    profile,
    companionServices: [own],
    companionOverrides: { own: { env: { MODE: 'changed' } } },
  });
  assert.equal(JSON.parse(await fs.readFile(path.join(root, 'own.json'), 'utf8')).MODE, 'changed');
  assert.deepEqual(await created(sim), ['Ada', undefined], 'the rule switches of the profile stay');
  await assert.rejects(
    createSimulator({ ...selection, profile, companionServices: [{ name: 'own' }] }),
    /companionServices\[0\]/,
  );
  await assert.rejects(createSimulator({ ...selection, profile, companionServices: 'own' }), /companionServices/);
});

test('companionServices of the call replace the services that a site starts without a profile', async (t) => {
  const { root, selection } = await site(t, { companionServices: [plain] });
  const options = { ...selection, stateDir: path.join(root, 'state') };
  const isStarted = async () => (await fs.readdir(root)).includes('report.json');
  await (await start(t, { ...options, companionServices: [] })).close();
  assert.equal(await isStarted(), false);
  await (await start(t, options)).close();
  assert.equal(await isStarted(), true);
});

test('a portal without a configuration takes its services in startupProfile, and an empty list stops them', () => {
  const startupProfile = { name: 'mine', companionServices: [service] };
  assert.deepEqual(companionOptions({ startupProfile, companionServices: [] }).startupProfile, {
    name: 'mine',
    companionServices: [],
  });
  assert.throws(
    () => companionOptions({ startupProfile, companionServices: [service] }),
    /startupProfile\.companionServices/,
  );
  assert.equal(companionOptions({ companionServices: [] }).startupProfile, undefined);
});

test('pluginRules of the call win over the switches of the profile and of its services', async (t) => {
  const { selection } = await site(t);
  const configured = await start(t, { ...selection, profile: 'functions' });
  assert.deepEqual(await created(configured), [undefined, undefined]);
  // `greeting` is a switch of the service, `title` one of the profile.
  const called = await start(t, { ...selection, profile: 'functions', pluginRules: { greeting: true, title: true } });
  assert.deepEqual(await created(called), ['Ada', 'Engineer']);
  const alone = await start(t, { ...selection, profile: 'quiet', pluginRules: { title: false } });
  assert.deepEqual(await created(alone), ['Ada', undefined]);
  await assert.rejects(
    createSimulator({ ...selection, profile: 'quiet', pluginRules: { greting: false }, watch: false }),
    /The option pluginRules names an unknown rule 'greting'\. Close matches: greeting\./,
  );
});

test('a standalone runtime takes both options, and an unknown rule or service is refused by name', async (t) => {
  const { root } = await site(t);
  const standalone = {
    runtime: { kind: 'dataverse-api' },
    projectRoot: root,
    stateDir: path.join(root, 'state'),
    packs: [path.join(root, 'pack.mjs')],
    preset: 'core',
    companionServices: [{ ...service, name: 'api' }],
  };
  const sim = await start(t, {
    ...standalone,
    companionOverrides: { api: { env: { MODE: 'one run' } } },
    pluginRules: { greeting: true, title: false },
  });
  assert.equal((await report(root)).MODE, 'one run');
  assert.deepEqual(await created(sim), ['Ada', undefined]);
  for (const [options, message] of [
    [
      { pluginRules: { titel: false } },
      /The option pluginRules names an unknown rule 'titel'\. Close matches: title\./,
    ],
    [
      { companionOverrides: { apu: {} } },
      /^TypeError: companionOverrides names an unknown companion service 'apu'\. Close matches: api\. Available companion services: api\.$/,
    ],
  ])
    await assert.rejects(createSimulator({ ...standalone, watch: false, ...options }), message);
});

test('an override passes the checks of the configuration, and its refusal shows no value', () => {
  const changed = (override, declared = {}) =>
    companionOptions({
      projectRoot: '/invented',
      startupProfile: { companionServices: [{ ...service, passEnv: ['FORWARDED'], ...declared }] },
      companionOverrides: { worker: override },
    }).startupProfile.companionServices[0];

  const replaced = changed({
    command: ['node', 'other.mjs'],
    args: ['--one'],
    env: { FORWARDED: 'stated' },
    environmentVariables: { x_Url: '${origin}/api', x_Count: 3 },
    timeoutMs: 5000,
    captureStderr: true,
    logFile: 'other.log',
  });
  assert.deepEqual(replaced.devServer.command, ['node', 'other.mjs', '--one']);
  assert.deepEqual(replaced.passEnv, [], 'the stated value takes the place of the forwarded one');
  assert.deepEqual(replaced.environmentVariables, { x_Url: '${origin}/api', x_Count: '3' });
  assert.deepEqual([replaced.devServer.timeoutMs, replaced.captureStderr, replaced.logFile], [5000, true, 'other.log']);
  assert.deepEqual(
    changed({ environmentVariables: { x_Url: null } }, { environmentVariables: { x_Url: '${origin}', x_Kept: 'a' } })
      .environmentVariables,
    { x_Kept: 'a' },
  );
  assert.deepEqual(changed({}), changed(undefined), 'an empty override changes nothing');

  for (const [override, message, declared] of [
    [{ enviroment: {} }, /^companionOverrides\.worker does not know the option 'enviroment'/],
    [{ env: { [SECRET]: 5 } }, /^companionOverrides\.worker\.env must map environment names/],
    [{ env: [SECRET] }, /^companionOverrides\.worker\.env must map names to values, or to null/],
    [{ args: SECRET }, /^companionOverrides\.worker\.args must be an array of strings/],
    [{ command: [] }, /^companionOverrides\.worker\.command must be a nonempty array/],
    [{ timeoutMs: 5 }, /^companionOverrides\.worker\.timeoutMs must be an integer/],
    [{ logFile: '../x.log' }, /^companionOverrides\.worker\.logFile must be true/],
    [{ passEnv: ['MIRAGE_CSRF'] }, /^companionOverrides\.worker\.passEnv requires valid, non-reserved/],
    [{ plainEnv: ['OTHER'] }, /^companionOverrides\.worker\.plainEnv names "OTHER"/],
    [{ environmentVariables: { x_Url: {} } }, /^companionOverrides\.worker\.environmentVariables\.x_Url must be/],
    [
      { env: { AZURE_CLIENT_ID: SECRET } },
      /^companionOverrides\.worker\.managedIdentity sets/,
      { managedIdentity: true },
    ],
  ])
    assert.throws(
      () => changed(override, declared),
      (error) => {
        assert.match(error.message, message);
        assert.doesNotMatch(error.message, new RegExp(SECRET));
        return true;
      },
    );
  assert.throws(
    () => companionOptions({ companionOverrides: { worker: {} } }),
    /names an unknown companion service 'worker'\. No companion services are configured\./,
  );
});

test('an entry of additionalPortals changes its own services', () => {
  const portal = { startupProfile: { companionServices: [service] } };
  const { startupProfile, additionalPortals } = companionOptions({
    ...portal,
    projectRoot: '/invented',
    additionalPortals: [{ ...portal, companionOverrides: { worker: { env: { MODE: 'second' } } } }],
    pluginRules: { greeting: true },
  });
  const [first, second] = [startupProfile, additionalPortals[0].startupProfile].map((it) => it.companionServices[0]);
  assert.deepEqual([first.devServer.env.MODE, second.devServer.env.MODE], ['configured', 'second']);
  assert.deepEqual([first.pluginRules, second.pluginRules], [{ greeting: true }, { greeting: true }]);
  assert.throws(
    () => companionOptions({ ...portal, additionalPortals: [{ ...portal, companionOverrides: { other: {} } }] }),
    /^TypeError: additionalPortals\[0\]\.companionOverrides names an unknown companion service 'other'/,
  );
});

test('loadCompanionServices shows what a configuration starts without starting it or showing a secret', async (t) => {
  const { root, selection } = await site(t);
  const load = (options) => loadCompanionServices({ ...selection, profile: 'functions', ...options });
  const [declared] = await load();
  assert.deepEqual(declared.command, service.command);
  assert.equal(declared.cwd, root);
  assert.deepEqual(declared.env, service.env, 'placeholders stay as they are written');
  assert.deepEqual(declared.pluginRules, { greeting: false });
  assert.equal(declared.readinessPath, '/');
  assert.equal(declared.devServer, undefined, 'the internal shape stays internal');
  const [changed] = await load({
    companionOverrides: { worker: { env: { API_TOKEN: SECRET, CLIENT_SECRET: '${clientSecret}' }, args: ['--x'] } },
    pluginRules: { greeting: true },
  });
  assert.equal(changed.env.API_TOKEN, '[redacted]');
  assert.equal(changed.env.CLIENT_SECRET, '${clientSecret}');
  assert.deepEqual([changed.command.at(-1), changed.pluginRules], ['--x', { greeting: true }]);
  assert.deepEqual(await load({ profile: 'quiet' }), []);
  await assert.rejects(fs.stat(path.join(root, 'report.json')), { code: 'ENOENT' });
  await assert.rejects(loadCompanionServices(), /requires config and site, or projectFile/);
});
