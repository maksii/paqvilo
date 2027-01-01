// @test-kind contract: real profile starts reserve separate loopback ports and keep temporary overrides out of checkpoints.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { companionOrigin, workspace } from './mirage-stop-workspace.mjs';
import { runMirage } from './helpers/mirage-in-process.mjs';
import { createSimulator } from '../mirage/api.mjs';
import { environmentVariableFixture } from '../mirage/test/fixtures/source-site.mjs';
import { ownedClose } from '../mirage/testing/owned-fixture.mjs';
import { readStateFile } from '../mirage/lib/state-storage.mjs';
import { attachCompanionOverrides } from '../mirage/lib/companion-overrides.mjs';
import { parseSetting } from '../mirage/lib/config-keys.mjs';
import { pluginFixture, pluginId } from '../mirage/test/plugin-fixture.mjs';
import {
  bindCompanionCredentials,
  companionApplications,
  companionCredentials,
  companionReader,
} from '../mirage/lib/companion-credentials.mjs';

const clientId = '12345678-2222-4333-8444-555555555555';
const otherId = '12345678-2222-4333-8444-666666666666';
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
if (PEER) started.bound = Boolean(process.env.MIRAGE_TENANT_ID &&
 process.env.APP_SECRET === 'prefix:' + MIRAGE_CLIENT_SECRET &&
 process.env.APP_ID === MIRAGE_CLIENT_ID &&
 process.env.SIGN_IN === MIRAGE_AUTHORITY_URL + '/token' &&
 process.env.TENANT === process.env.MIRAGE_TENANT_ID &&
 MIRAGE_AUTHORITY_URL === MIRAGE_DATAVERSE_ORIGIN + '/' + process.env.TENANT);
http.createServer((request,response) => {
 if(request.url==='/exit') return response.end('bye',()=>process.exit(1));
 response.writeHead(request.url==='/ready'||request.url==='/info'?200:404);
 response.end(JSON.stringify(started));
}).listen(Number(PORT),'127.0.0.1',()=>fs.writeFileSync(process.env.PAQVILO_CODE_APP+'.txt',PORT));`;

// @test-kind security: a service readiness file can select only a numeric port on the fixed loopback host.
test('companion fixtures reject URLs and malformed port files', async (t) => {
  const { directory } = await workspace(t);
  const file = path.join(directory, 'sample.txt');
  for (const invalid of ['https://other.invalid/', 'http://127.0.0.1:1234', '0', '65536', '1e3', '1234/path']) {
    await fs.writeFile(file, invalid);
    await assert.rejects(companionOrigin(directory, 'sample'), /decimal companion port/);
  }
  await fs.writeFile(file, '43210');
  assert.equal(await companionOrigin(directory, 'sample'), 'http://127.0.0.1:43210');
});

const service = { command: [process.execPath, 'service.mjs'], port: 0, readinessPath: '/ready' };
const relay = {
  ...service,
  name: 'relay',
  rewriteFrom: ['https://relay.example.test/'],
  environmentVariables: { sample_Relay: '${origin}/messages' },
};
const bindings = {
  sample_Client: '${clientId}',
  sample_Secret: 'prefix:${clientSecret}',
  sample_Tenant: '${tenantId}',
  sample_Authority: '${authorityUrl}',
};
const worker = {
  ...service,
  name: 'worker',
  entraAuthority: 'local',
  clientId,
  env: {
    PEER: '${relay.origin}',
    APP_ID: '${clientId}',
    APP_SECRET: 'prefix:${clientSecret}',
    TENANT: '${tenantId}',
    SIGN_IN: '${authorityUrl}/token',
  },
  pluginRules: { 'sample-rule': false },
  pluginOutbound: { rewrites: [{ from: 'https://worker.example.test/', to: '${origin}/api/' }] },
  environmentVariables: { ...bindings, sample_Worker: '${origin}', sample_Alias: '${relay.origin}' },
};
const environment = {
  SAMPLE_LOCAL_SECRET: secret,
  SAMPLE_SHORT_SECRET: 'x+?',
  UNRELATED_PRIVATE_VALUE: 'not for children',
};
const read = async (url, name) => (await fetch(url + '/_sim/api/' + name)).json();
async function write(url, endpoint, method, body, expected) {
  const { csrf } = await read(url, 'state');
  const result = await fetch(url + '/_sim/api/' + endpoint, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-sim-csrf': csrf },
    body: JSON.stringify(body),
  });
  await result.arrayBuffer();
  if (expected) assert.equal(result.status, expected, endpoint);
  else assert.ok(result.ok, endpoint + ' returned HTTP ' + result.status);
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
        { appId: otherId, displayName: 'Short synthetic fixture', secretEnvironmentVariable: 'SAMPLE_SHORT_SECRET' },
      ],
    },
    profiles: {
      team: { companionServices: [relay, worker] },
      broken: { companionServices: [relay, { ...worker, env: { EXIT_EARLY: 'yes' } }] },
      unknown: { companionServices: [{ ...relay, environmentVariables: { sample_Missing: '${origin}' } }] },
      unbound: { companionServices: [{ ...relay, env: { MISSING: '${clientSecret}' } }] },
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
  for (const name of ['sample_Worker', 'sample_Relay', 'sample_Alias', 'sample_Persistent', ...Object.keys(bindings)]) {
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
  const origin = (service) => companionOrigin(directory, service);
  const status = () => runMirage(['mirage', 'status', ...target], { cwd: directory, host: { probeTimeout: null } });
  return { stateFile, launch, stop, origin, status };
}

async function persisted(stateFile, origins) {
  const state = await readStateFile(stateFile);
  const serialized = JSON.stringify(state);
  for (const origin of [...origins, secret]) assert.equal(serialized.includes(origin), false);
  const registration = state.dataverse.applications.find((app) => app.appId === otherId);
  assert.equal(registration.secrets.length, 1);
  assert.equal(registration.secrets[0].hint === environment.SAMPLE_SHORT_SECRET, false);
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
    bound: true,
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
  assert.equal(effective('sample_Client'), clientId);
  assert.equal(effective('sample_Authority'), state.links.dataverseAuthority);
  assert.equal(effective('sample_Tenant'), new URL(state.links.dataverseAuthority).pathname.slice(1));
  assert.equal(JSON.stringify([variables, state, await read(url, 'status')]).includes(secret), false);
  assert.equal(effective('sample_Secret'), '[companion secret]');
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
  await write(url, 'presets', 'POST', {
    id: 'keep-rules',
    name: 'Keep rules',
    settings: { permissionMode: 'permissive' },
  });
  await write(url, 'presets/keep-rules/apply', 'POST', {});
  await write(url, 'presets', 'POST', { id: 'clear-rules', name: 'Clear rules', plugins: [] });
  await write(url, 'presets/clear-rules/apply', 'POST', {}, 409);
  await write(url, 'scenarios', 'POST', { id: 'clear', name: 'Clear', preset: 'clear-rules' });
  await write(url, 'scenarios/clear/apply', 'POST', {}, 409);
  const exported = await read(url, 'state/export');
  assert.equal(JSON.stringify(exported).includes(secret), false);
  assert.equal(exported.simulator.environmentVariables.sample_Worker, 'existing');
  for (const origin of origins) assert.equal(JSON.stringify(exported).includes(origin), false);
  await write(url, 'state/import', 'POST', exported, 409);
  await write(url, 'reset', 'POST', {}, 409);
  const untouched = (await read(url, 'environment')).environmentVariables.definitions;
  assert.equal(
    untouched.find((entry) => entry.schemaName === 'sample_Relay').effectiveValue,
    relayOrigin + '/messages',
  );
  assert.equal((await read(url, 'state')).config.plugins.find((rule) => rule.id === 'sample-rule').enabled, false);
  assert.equal((await fetch(relayOrigin + '/info')).status, 200);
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
  // Which of the services stopped, how, and where to look; never its command, its settings or its output.
  const exits = (await read(url, 'diagnostics')).diagnostics.filter(({ code }) => code === 'COMPANION_SERVICE_EXITED');
  assert.deepEqual(
    exits.map(({ message }) => message),
    [
      'A companion service stopped unexpectedly. Companion service worker exited (1). Set logFile: true on the service ' +
        'to keep its output, or captureStderr: true to see its last error lines when a start fails.',
    ],
  );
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
  const unbound = await runtime.launch('unbound');
  assert.notEqual(unbound.status, 0);
  assert.match(unbound.stderr + unbound.stdout, /unavailable companion identity/i);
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
  assert.throws(() => parse({ admin: 'yes' }), /boolean/);
  assert.throws(() => parse({ operations: [] }), /mapping/);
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
      projectRoot: dir,
      solutionRoots: [solution],
      stateFile,
      port: 0,
      watch: false,
      persistence: { journalThresholdBytes: 0 },
      startupProfile,
    }),
  );
  const origin = await companionOrigin(dir, 'relay');
  assert.equal(app.store.state.simulator.environmentVariables.sample_Relay, origin + '/messages');
  await write(app.url, 'reset', 'POST', {}, 409);
  assert.equal(app.store.state.simulator.environmentVariables.sample_Relay, origin + '/messages');
  const valueId = app.store.state.tables.environmentvariablevalue.find(
    (row) => row.schemaname === 'sample_Relay',
  ).environmentvariablevalueid;
  await assert.rejects(
    app.store.update('environmentvariablevalue', valueId, { description: 'blocked' }, { admin: true }),
    {
      code: 'COMPANION_SETTING_IN_USE',
    },
  );
  await assert.rejects(app.store.update('environmentvariablevalue', valueId, { value: 'blocked' }, { admin: true }), {
    code: 'COMPANION_SETTING_IN_USE',
  });
  assert.equal(
    app.store.state.tables.environmentvariablevalue.find((row) => row.schemaname === 'sample_Relay').value,
    origin + '/messages',
  );
  const contactid = 'aaaaaaaa-2222-4333-8444-555555555555';
  await app.store.create('contact', { contactid, fullname: 'Saved' }, { admin: true });
  assert.equal(app.store.lastSave.mode, 'journal');
  assert.equal((await fs.readFile(stateFile)).includes(origin), false);
  assert.ok((await readStateFile(stateFile)).tables.contact.some((row) => row.contactid === contactid));
  await app.close();
  assert.equal((await fs.readFile(stateFile)).includes(origin), false);
});

// @test-kind security: ephemeral app grants exist only in the owning local authority and are revoked on detach.
test('an automatic credential cannot outlive or cross its owning organization', () => {
  const organization = {},
    revocations = [],
    applications = [{ appId: clientId, secrets: [] }];
  const context = { dataverse: { organization }, applications };
  const credentials = companionCredentials(worker, context, revocations);
  assert.ok(credentials.MIRAGE_CLIENT_SECRET);
  assert.equal(companionApplications(organization, applications)[0].secrets.length, 1);
  assert.equal(companionApplications({}, applications)[0].secrets.length, 0);
  assert.throws(() => companionCredentials({ ...worker, clientId: pluginId(7) }, context, revocations), /seeded local/);
  for (const revoke of revocations) revoke();
  assert.equal(companionApplications(organization, applications)[0].secrets.length, 0);
  assert.equal(applications[0].secrets.length, 0);
});

// @test-kind security: CLR bindings resolve only the projected column and scrub echoed values without rewriting protocol fields.
test('a configured companion secret cannot change SDK identifiers or reveal other rows', () => {
  const scope = {};
  const valueId = pluginId(1);
  const marker = '[companion secret]';
  bindCompanionCredentials(scope, new Map([['sample_Id', { secret: 'id', value: 'prefix:id' }]]), [
    { schemaName: 'sample_Id', valueId },
  ]);
  const reader = companionReader(scope);
  assert.equal(companionReader({}), undefined);
  const row = { $type: 'Entity', logicalName: 'environmentvariablevalue', id: valueId, attributes: { value: marker } };
  const get = { method: 'Retrieve' };
  assert.equal(reader.sdkValue(get, row).attributes.value, 'prefix:id');
  assert.equal(row.attributes.value, marker);
  assert.equal(reader.sdkValue(get, { ...row, id: pluginId(2) }).attributes.value, marker);
  assert.equal(reader.sdkValue(get, { ...row, attributes: {} }).attributes.value, undefined);
  assert.equal(reader.sdkValue(get, { ...row, logicalName: 'contact' }).attributes.value, marker);
  const packet = {
    kind: 'rpc',
    method: 'Update',
    arguments: [
      {
        $type: 'Entity',
        logicalName: 'sample_widget',
        attributes: {
          sample_id: { $type: 'Guid', value: valueId },
          note: 'prefix:id',
        },
      },
    ],
  };
  const expected = structuredClone(packet);
  expected.arguments[0].attributes.note = 'prefix:' + marker;
  assert.deepEqual(reader.redact(packet), expected);
  assert.equal(reader.redact({ kind: 'trace', message: 'value=id' }).message, 'value=' + marker);
});

// @test-kind security: CLR diagnostics must omit even encoded application secrets and dynamically assigned listener URLs.
test('companion traces and faults mask encoded credentials and temporary origins without any variable bindings', () => {
  const scope = {};
  const env = {
    MIRAGE_CLIENT_SECRET: 'synthetic+/ value',
    MIRAGE_AUTHORITY_URL: 'http://127.0.0.1:1111/tenant',
    MIRAGE_COMPANION_ORIGIN: 'http://127.0.0.1:2222',
  };
  bindCompanionCredentials(scope, new Map(), [], [{ devServer: { env } }]);
  const reader = companionReader(scope);
  const query = [{ $type: 'QueryByAttribute', values: [env.MIRAGE_CLIENT_SECRET] }];
  const captured = reader.traceInput(query);
  assert.equal(captured[0].values[0], '[companion secret]');
  assert.equal(query[0].values[0] === env.MIRAGE_CLIENT_SECRET, true);
  for (const value of Object.values(env)) {
    for (const text of [value, encodeURIComponent(value), new URLSearchParams({ v: value }).toString().slice(2)]) {
      const fault = { kind: 'failure', message: 'failed: ' + text, exceptionDetails: { reason: text } };
      assert.equal(JSON.stringify(reader.redact(fault)).includes(text), false);
    }
  }
});

// @test-kind security: even failed checkpoint restoration must revoke CLR reads and keep the prior projection guarded.
test('a failed companion detach revokes previously acquired readers and keeps the checkpoint guarded', async () => {
  const marker = '[companion secret]';
  const store = {
    state: {
      simulator: {},
      plugins: [],
      tables: {
        environmentvariabledefinition: [{ environmentvariabledefinitionid: pluginId(1), schemaname: 'sample_Secret' }],
        environmentvariablevalue: [],
      },
    },
    resolveMapping: (logicalName) => ({ logicalName, idColumn: logicalName + 'id' }),
    snapshot() {
      return structuredClone(this.state);
    },
  };
  const detach = await attachCompanionOverrides(
    {
      values: { sample_Secret: marker },
      rules: {},
      operations: {},
      rewrites: [],
      secretBindings: new Map([['sample_Secret', { secret, value: secret }]]),
    },
    {
      store,
      change: (fn) => fn(),
      error: (message) => new Error(message),
      saveState: async (state) => {
        if (!state.simulator.environmentVariables?.sample_Secret) throw new Error('test storage failure');
        store.state = state;
      },
    },
  );
  const reader = companionReader(store.companionScope);
  const row = {
    $type: 'Entity',
    logicalName: 'environmentvariablevalue',
    id: store.state.tables.environmentvariablevalue[0].environmentvariablevalueid,
    attributes: { value: marker },
  };
  const readValue = () => reader.sdkValue({ method: 'Retrieve' }, row).attributes.value;
  assert.equal(readValue() === secret, true);
  await assert.rejects(detach(), /test storage failure/);
  assert.equal(readValue() === marker, true);
  assert.equal(reader.redact({ kind: 'trace', message: secret }).message === marker, true);
  const checkpoint = store.companionScope.project(store.state);
  assert.deepEqual(checkpoint.tables.environmentvariablevalue, []);
  assert.throws(() => store.companionScope.assertState(checkpoint), /Stop the startup profile/);
});

test('a companion with automatic local credentials owns only its selected operations until teardown', async (t) => {
  const { app: initial, dir, portal, solution } = await pluginFixture(t, { stateFile: true });
  const stateFile = path.join(dir, 'state.json');
  const key = 'plugin-step:' + pluginId(3),
    other = 'plugin-step:' + pluginId(4);
  const endpoint = (name) => 'operations/' + encodeURIComponent(name);
  await write(initial.url, endpoint(key), 'PATCH', { mode: 'disabled' });
  await initial.close();
  await fs.writeFile(path.join(dir, 'service.mjs'), child);
  const companion = {
    ...service,
    name: 'temporary',
    readinessPath: undefined,
    readinessUrl: '${origin}/ready',
    admin: false,
    entraAuthority: 'local',
    clientId,
    operations: { [key]: { mode: 'mock', body: { error: { message: '${origin}/message' } } } },
  };
  const startupProfile = parseSetting('profiles', { team: { companionServices: [companion] } }, { base: dir }).team;
  const app = ownedClose(
    t,
    await createSimulator({
      sourceDir: portal,
      projectRoot: dir,
      solutionRoots: [solution],
      stateFile,
      port: 0,
      watch: false,
      startupProfile,
      dataverse: { enabled: true, port: 0, applications: [{ appId: clientId, displayName: 'Automatic client' }] },
    }),
  );
  const origin = await companionOrigin(dir, 'temporary');
  const info = await (await fetch(origin + '/info')).json();
  assert.equal(info.csrfMatches, false);
  assert.equal(info.authenticated, true);
  assert.equal(info.isolated, true);
  const mode = async () => (await read(app.url, 'operations')).items.find((item) => item.key === key).mode;
  assert.equal(await mode(), 'mock');
  assert.equal(app.store.state.simulator.operations[key].body.error.message, origin + '/message');
  await write(app.url, 'reset', 'POST', {}, 409);
  assert.equal(await mode(), 'mock');
  await write(app.url, endpoint(key), 'DELETE', undefined, 409);
  await write(app.url, 'config', 'PATCH', { operations: {} }, 409);
  await write(app.url, endpoint(other), 'PATCH', { mode: 'disabled' });
  const check = async () => {
    const saved = await readStateFile(stateFile);
    assert.deepEqual(saved.simulator.operations, { [key]: { mode: 'disabled' }, [other]: { mode: 'disabled' } });
    assert.equal(saved.dataverse.applications.find((app) => app.appId === clientId).secrets.length, 0);
    assert.equal((await fs.readFile(stateFile)).includes(origin), false);
  };
  await check();
  await app.close();
  assert.equal(app.store.state.simulator.operations[key].mode, 'disabled');
  await check();
});
