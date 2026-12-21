// @test-kind contract: real profile starts reserve separate loopback ports and keep temporary overrides out of checkpoints.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { workspace } from './mirage-stop-workspace.mjs';
import { runMirage } from './helpers/mirage-in-process.mjs';
import { createSimulator } from '../mirage/api.mjs';
import { environmentVariableFixture } from '../mirage/test/fixtures/source-site.mjs';
import { ownedClose } from '../mirage/testing/owned-fixture.mjs';
import { readStateFile } from '../mirage/lib/state-storage.mjs';
import { parseSetting } from '../mirage/lib/config-keys.mjs';

const clientId = '12345678-2222-4333-8444-555555555555';
const secret = 'local-synthetic-fixture-only';
const child = `
import http from 'node:http';
import fs from 'node:fs';
const {PORT, MIRAGE_COMPANION_ORIGIN, MIRAGE_ORIGIN, MIRAGE_CSRF, MIRAGE_CLIENT_ID, MIRAGE_CLIENT_SECRET,
 MIRAGE_AUTHORITY_URL, MIRAGE_DATAVERSE_ORIGIN, PEER, EXIT_EARLY} = process.env;
if (EXIT_EARLY) {
  console.error(MIRAGE_CLIENT_SECRET, MIRAGE_CSRF, "private child output");
  process.exit(1);
}
const admin = await (await fetch(MIRAGE_ORIGIN+'/_sim/api/state')).json();
const csrfMatches = Boolean(MIRAGE_CSRF && admin.csrf===MIRAGE_CSRF);
const grant = MIRAGE_CLIENT_ID && await fetch(MIRAGE_AUTHORITY_URL+'/oauth2/v2.0/token', {
 method:'POST', body:new URLSearchParams({grant_type:'client_credentials',client_id:MIRAGE_CLIENT_ID,
 client_secret:MIRAGE_CLIENT_SECRET, scope:MIRAGE_DATAVERSE_ORIGIN+'/.default'})});
const authenticated = Boolean(grant?.ok && (await grant.json()).access_token);
const isolated = !process.env.SAMPLE_LOCAL_SECRET && !process.env.UNRELATED_PRIVATE_VALUE;
const started = {origin:MIRAGE_COMPANION_ORIGIN,peer:PEER,authenticated,isolated,csrfMatches,hasSecret:Boolean(MIRAGE_CLIENT_SECRET)};
http.createServer((request,response) => {
 if(request.url==='/exit') return response.end('bye',()=>process.exit(1));
 response.writeHead(request.url==='/ready'||request.url==='/info'?200:404);
 response.end(JSON.stringify(started));
}).listen(Number(PORT),'127.0.0.1',()=>fs.writeFileSync(process.env.PAQVILO_CODE_APP+'.txt',MIRAGE_COMPANION_ORIGIN));`;

const service = { command: [process.execPath, 'service.mjs'], port: 0, readinessPath: '/ready' };
const relay = {
  ...service,
  name: 'relay',
  rewriteFrom: ['https://relay.example.test/'],
  environmentVariables: { sample_Relay: '${origin}/messages' },
};
const worker = {
  ...service,
  name: 'worker',
  entraAuthority: 'local',
  clientId,
  env: { PEER: '${relay.origin}' },
  pluginRules: { 'sample-rule': false },
  pluginOutbound: { rewrites: [{ from: 'https://worker.example.test/', to: '${origin}/api/' }] },
  environmentVariables: { sample_Worker: '${origin}', sample_Alias: '${relay.origin}' },
};
const environment = { SAMPLE_LOCAL_SECRET: secret, UNRELATED_PRIVATE_VALUE: 'not for children' };
const read = async (url, name) => (await fetch(url + '/_sim/api/' + name)).json();
async function write(url, endpoint, method, body, expected) {
  const { csrf } = await read(url, 'state');
  const result = await fetch(url + '/_sim/api/' + endpoint, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-sim-csrf': csrf },
    body: JSON.stringify(body),
  });
  if (expected) assert.equal(result.status, expected, await result.text());
  else assert.ok(result.ok, await result.text());
}
async function fixture(t) {
  const { directory, defaults, start, run } = await workspace(t);
  const config = path.join(directory, 'catalogue.json');
  const target = ['--config', config, '--site', 'portal'];
  const mirage = {
    port: 0,
    solutionRoots: ['./solution'],
    dataverse: {
      enabled: true,
      port: 0,
      applications: [
        { appId: clientId, displayName: 'Synthetic local app', secretEnvironmentVariable: 'SAMPLE_LOCAL_SECRET' },
      ],
    },
    profiles: {
      team: { companionServices: [relay, worker] },
      broken: { companionServices: [relay, { ...worker, env: { EXIT_EARLY: 'yes' } }] },
      unknown: { companionServices: [{ ...relay, environmentVariables: { sample_Missing: '${origin}' } }] },
    },
  };
  await fs.writeFile(
    config,
    JSON.stringify({
      sourceRoot: defaults,
      sites: { portal: { source: 'portal', environments: { dev: 'https://test.invalid' }, mirage } },
    }),
  );
  await fs.writeFile(path.join(directory, 'service.mjs'), child);
  for (const name of ['sample_Worker', 'sample_Relay', 'sample_Alias', 'sample_Persistent']) {
    const dir = path.join(defaults, 'solution', 'environmentvariabledefinitions', name);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, 'environmentvariabledefinition.xml'),
      '<environmentvariabledefinition schemaname="' +
        name +
        '"><defaultvalue>fallback</defaultvalue><type>100000000</type></environmentvariabledefinition>',
    );
  }
  const stop = async () => {
    const result = await run(['mirage', 'stop', ...target, '--json']);
    assert.equal(result.status, 0, result.stderr);
  };
  const { url, stateFile } = await start(target);
  await write(url, 'plugins', 'POST', {
    id: 'sample-rule',
    entity: 'contact',
    operations: ['create'],
    validate: [{ field: 'lastname', required: true, message: 'Required' }],
  });
  await write(url, 'environment/variables', 'PATCH', { values: { sample_Worker: 'existing' } });
  await stop();
  const launch = (profile) => run(['mirage', 'start', ...target, '--profile', profile, '--json'], environment);
  const origin = (service) => fs.readFile(path.join(directory, service + '.txt'), 'utf8');
  const status = () => runMirage(['mirage', 'status', ...target], { cwd: directory, host: { probeTimeout: null } });
  return { stateFile, launch, stop, origin, status };
}

async function persisted(stateFile, origins) {
  const state = await readStateFile(stateFile);
  const serialized = JSON.stringify(state);
  for (const origin of [...origins, secret]) assert.equal(serialized.includes(origin), false);
  assert.deepEqual(state.simulator.environmentVariables, { sample_Worker: 'existing', sample_Persistent: 'kept' });
  assert.equal(
    Object.hasOwn(
      state.plugins.find((rule) => rule.id === 'sample-rule'),
      'enabled',
    ),
    false,
  );
  assert.equal(
    state.tables.environmentvariablevalue.find((row) => row.schemaname === 'sample_Worker').value,
    'existing',
  );
}

async function checkLaunch(runtime) {
  const result = await runtime.launch('team');
  assert.equal(result.stdout.includes(secret) || result.stderr.includes(secret), false);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const { url } = JSON.parse(result.stdout);
  const state = await read(url, 'state');
  const relayOrigin = await runtime.origin('relay'),
    workerOrigin = await runtime.origin('worker');
  const origins = [relayOrigin, workerOrigin];
  const [one, two] = await Promise.all(origins.map(async (origin) => (await fetch(origin + '/info')).json()));
  assert.deepEqual(one, {
    origin: relayOrigin,
    authenticated: false,
    isolated: true,
    csrfMatches: true,
    hasSecret: false,
  });
  assert.deepEqual(two, {
    origin: workerOrigin,
    peer: relayOrigin,
    authenticated: true,
    isolated: true,
    csrfMatches: true,
    hasSecret: true,
  });
  const variables = (await read(url, 'environment')).environmentVariables.definitions;
  const effective = (name) => variables.find((entry) => entry.schemaName === name).effectiveValue;
  assert.equal(effective('sample_Relay'), relayOrigin + '/messages');
  assert.equal(effective('sample_Worker'), workerOrigin);
  assert.equal(effective('sample_Alias'), relayOrigin);
  assert.equal(state.config.plugins.find((rule) => rule.id === 'sample-rule').enabled, false);
  assert.equal(state.config.pluginOutbound.entraAuthority, 'local');
  assert.deepEqual(state.config.pluginOutbound.rewrites, [
    { from: 'https://relay.example.test/', to: relayOrigin + '/' },
    { from: 'https://worker.example.test/', to: workerOrigin + '/api/' },
  ]);
  await write(
    url,
    'environment/variables',
    'PATCH',
    { values: { sample_Worker: 'blocked', sample_Persistent: 'blocked' } },
    409,
  );
  await write(url, 'plugins', 'PATCH', { rules: { 'sample-rule': true } }, 409);
  await write(url, 'plugins/sample-rule', 'DELETE', undefined, 409);
  await write(url, 'config', 'PATCH', { pluginOutbound: null }, 409);
  const untouched = (await read(url, 'environment')).environmentVariables.definitions;
  assert.equal(untouched.find((entry) => entry.schemaName === 'sample_Persistent').effectiveValue, 'fallback');
  await write(url, 'environment/variables', 'PATCH', { values: { sample_Persistent: 'kept' } });
  await persisted(runtime.stateFile, origins);
  return { url, origins };
}

async function verifyUnexpectedExit({ url, origins }) {
  const events = await fetch(url + '/__sim/events', { signal: AbortSignal.timeout(30000) });
  assert.equal(await (await fetch(origins[1] + '/exit')).text(), 'bye');
  let received = '';
  for await (const part of events.body.pipeThrough(new TextDecoderStream())) {
    received += part;
    if (received.includes('event: reload')) break;
  }
  assert.match(received, /event: reload/);
  const state = await read(url, 'state');
  assert.deepEqual(state.config.pluginOutbound, { allow: 'loopback', rewrites: [] });
  assert.equal(
    Object.hasOwn(
      state.config.plugins.find((rule) => rule.id === 'sample-rule'),
      'enabled',
    ),
    false,
  );
  const env = (await read(url, 'environment')).environmentVariables.definitions;
  assert.equal(env.find((item) => item.schemaName === 'sample_Worker').effectiveValue, 'existing');
  assert.equal(env.find((item) => item.schemaName === 'sample_Relay').effectiveValue, 'fallback');
  for (const origin of origins) await assert.rejects(fetch(origin + '/ready'), /fetch failed/);
}

test('two parallel CLI starts each own two ephemeral services, authenticate locally and restore the prior checkpoint', async (t) => {
  const fixtures = await Promise.all([fixture(t), fixture(t)]);
  const runs = await Promise.all(fixtures.map(checkLaunch));
  const origins = runs.flatMap((item) => item.origins);
  assert.equal(new Set(origins).size, 4);
  assert.equal((await read(runs[0].url, 'status')).startupPreset.companionServices, 'ready');
  await verifyUnexpectedExit(runs[0]);
  assert.equal((await read(runs[0].url, 'status')).startupPreset.companionServices, 'stopped');
  assert.match((await fixtures[0].status()).stdout, /companion stopped/);
  const again = await fixtures[0].launch('team');
  assert.notEqual(again.status, 0);
  assert.match(again.stderr + again.stdout, /companion service stopped unexpectedly/);
  await Promise.all(fixtures.map((runtime) => runtime.stop()));
  for (const origin of origins) await assert.rejects(fetch(origin + '/ready'), /fetch failed/);
  for (const runtime of fixtures) await persisted(runtime.stateFile, origins);
});

// @test-kind security: even failed child output is private, and invalid startup settings leave no live service or override.
test('a failed companion or invalid scope rolls back earlier companions and never relays output', async (t) => {
  const runtime = await fixture(t);
  for (const profile of ['broken', 'unknown']) {
    const result = await runtime.launch(profile);
    const output = result.stderr + result.stdout;
    assert.notEqual(result.status, 0);
    assert.equal(output.includes(secret) || output.includes('private child output'), false);
    assert.match(
      output,
      profile === 'broken' ? /Companion service worker exited/ : /Environment variable definition not found/,
    );
    const origin = await runtime.origin('relay');
    await assert.rejects(fetch(origin + '/ready'), /fetch failed/);
    assert.equal(JSON.stringify(await readStateFile(runtime.stateFile)).includes(origin), false);
  }
});

// @test-kind security: companion credentials and runtime rewrites are confined to local registrations and listeners.
test('dynamic service settings reject unsafe destinations and embedded credentials', () => {
  const parse = (override) => parseSetting('profiles', { team: { companionServices: [{ ...worker, ...override }] } });
  assert.throws(() => parse({ readinessPath: '//remote.invalid/ready' }), /loopback/);
  assert.throws(
    () => parse({ pluginOutbound: { rewrites: [{ from: 'https://example.test/', to: 'https://remote.invalid/' }] } }),
    /loopback/,
  );
  assert.throws(() => parse({ clientSecret: 'plain' }), /Unknown setting/);
  assert.throws(() => parse({ entraAuthority: 'https://remote.invalid/' }), /must be local/);
  assert.throws(() => parse({ pluginRules: { rule: 1 } }), /booleans/);
});

test('a journaled row commit retains the business row without persisting the temporary service URL', async (t) => {
  const { dir, portal, solution } = await environmentVariableFixture(t, 'mirage-journal-companion-');
  const definition = path.join(solution, 'environmentvariabledefinitions', 'sample_Relay');
  await fs.mkdir(definition, { recursive: true });
  await fs.writeFile(
    path.join(definition, 'environmentvariabledefinition.xml'),
    '<environmentvariabledefinition schemaname="sample_Relay"><type>100000000</type></environmentvariabledefinition>',
  );
  await fs.writeFile(path.join(dir, 'service.mjs'), child);
  const stateFile = path.join(dir, 'state.json');
  const startupProfile = parseSetting('profiles', { team: { companionServices: [relay] } }, { base: dir }).team;
  const app = ownedClose(
    t,
    await createSimulator({
      sourceDir: portal,
      solutionRoots: [solution],
      stateFile,
      port: 0,
      watch: false,
      persistence: { journalThresholdBytes: 0 },
      startupProfile,
    }),
  );
  const origin = await fs.readFile(path.join(dir, 'relay.txt'), 'utf8');
  assert.equal(app.store.state.simulator.environmentVariables.sample_Relay, origin + '/messages');
  const contactid = 'aaaaaaaa-2222-4333-8444-555555555555';
  await app.store.create('contact', { contactid, fullname: 'Saved' }, { admin: true });
  assert.equal(app.store.lastSave.mode, 'journal');
  assert.equal((await fs.readFile(stateFile)).includes(origin), false);
  assert.ok((await readStateFile(stateFile)).tables.contact.some((row) => row.contactid === contactid));
  await app.close();
  assert.equal((await fs.readFile(stateFile)).includes(origin), false);
});
