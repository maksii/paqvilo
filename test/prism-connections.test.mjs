// @test-kind contract: Prism's connection model, its Refract and PPTB projections and its store are Paqvilo's own design (docs/design/prism.md#connections)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { BROKER_KEY_VARIABLE, ConnectionStore, refractProfile, upstreamTokenEndpoint } from '../prism/connections.mjs';
import {
  fromPptbConnection,
  isProtected,
  toolConnection,
  toolConnections,
} from '../prism/ui/tools/connection-shape.mjs';

const TENANT = '0e1ee9bd-e8df-5175-83f1-85d3a33efc4d';
const CLIENT = '11111111-1111-1111-1111-111111111111';
const mirage = (overrides = {}) => ({
  name: 'Local org',
  kind: 'mirage',
  url: 'http://127.0.0.1:53124',
  auth: { type: 'mirage-application', tenantId: TENANT, clientId: CLIENT },
  ...overrides,
});
const online = (auth, overrides = {}) => ({
  name: 'Contoso dev',
  kind: 'dataverse',
  url: 'https://contoso.crm4.dynamics.com/',
  environment: 'dev',
  auth,
  ...overrides,
});

async function store(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-prism-store-'));
  ownedFixture(t).add(() => fs.rm(directory, { recursive: true, force: true }));
  return { directory, store: new ConnectionStore(path.join(directory, 'connections.json')) };
}

test('a Mirage connection is local, keeps its origin and starts unbound from Refract', async (t) => {
  const connection = await (await store(t)).store.create(mirage());
  assert.equal(connection.environment, 'local');
  assert.equal(connection.url, 'http://127.0.0.1:53124');
  assert.deepEqual(connection.refract, { connectionId: null });
  assert.match(connection.id, /^[0-9a-f-]{36}$/);
});

test('a change of upstream identity invalidates the Refract token cache even at the same organization', async (t) => {
  const { store: connections } = await store(t);
  const broker = { brokerOrigin: 'http://127.0.0.1:8797' };
  const auth = { type: 'client-secret', tenantId: TENANT, clientId: CLIENT, secretEnvironmentVariable: 'FIRST' };
  const current = await connections.create(online(auth));
  const edited = await connections.update(current.id, { auth: { ...auth, secretEnvironmentVariable: 'SECOND' } });
  const renamed = await connections.update(current.id, { name: 'Renamed' });
  assert.notDeepEqual(refractProfile(edited, broker).oauth, refractProfile(current, broker).oauth);
  assert.deepEqual(refractProfile(renamed, broker).oauth, refractProfile(edited, broker).oauth);
});

test('an online origin is normalized and interactive auth gets the public client and organizations tenant', async (t) => {
  const connection = await (await store(t)).store.create(online({ type: 'browser' }));
  assert.equal(connection.url, 'https://contoso.crm4.dynamics.com');
  assert.equal(connection.auth.tenantId, 'organizations');
  assert.equal(connection.auth.clientId, '51f81489-12ee-4a9e-aaae-a2591f45987d');
  assert.deepEqual(connection.auth.browser, { browser: 'default' });
});

test('origins Refract would refuse are refused before they reach it', async (t) => {
  const { store: connections } = await store(t);
  for (const url of [
    'http://contoso.crm.dynamics.com',
    'https://u:p@contoso.crm.dynamics.com',
    'https://contoso.crm.dynamics.com/main.aspx',
    'ftp://127.0.0.1',
  ])
    await assert.rejects(connections.create(online({ type: 'browser' }, { url })), { code: 'invalid_connection' }, url);
  await assert.rejects(
    connections.create(online({ type: 'browser' }, { url: 'http://127.0.0.1:1' })),
    /HTTPS organization/,
  );
});

test('each kind admits only its own authentication types', async (t) => {
  const { store: connections } = await store(t);
  await assert.rejects(connections.create(mirage({ auth: { type: 'browser' } })), /mirage connection authenticates/);
  await assert.rejects(
    connections.create(online({ type: 'mirage-application', tenantId: TENANT, clientId: CLIENT })),
    /dataverse connection/,
  );
  await assert.rejects(
    connections.create(
      online({ type: 'client-secret', tenantId: TENANT, clientId: CLIENT, secretEnvironmentVariable: 'not valid' }),
    ),
    /secretEnvironmentVariable/,
  );
  await assert.rejects(connections.create(mirage({ environment: 'staging' })), /environment must be one of/);
});

// @test-kind security: a connection definition never carries a secret, only the name of where it comes from
test('secrets in a connection definition are refused, not stored', async (t) => {
  const { store: connections, directory } = await store(t);
  for (const auth of [
    {
      type: 'client-secret',
      tenantId: TENANT,
      clientId: CLIENT,
      secretEnvironmentVariable: 'X',
      clientSecret: 's3cret',
    },
    { type: 'client-secret', tenantId: TENANT, clientId: CLIENT, secretEnvironmentVariable: 'X', secret: 's3cret' },
  ])
    await assert.rejects(connections.create(online(auth)), /never the secret/);
  await assert.rejects(connections.create({ ...mirage(), password: 'x' }), /never the secret/);
  const stored = await fs.readFile(path.join(directory, 'connections.json'), 'utf8').catch(() => '');
  assert.equal(stored.includes('s3cret'), false);
});

// @test-kind security: Prism-credentialed profiles authenticate to Prism's broker with the per-run key, never with the upstream secret
test('client-secret and Mirage connections reach Refract through the token broker', async (t) => {
  const connection = await (
    await store(t)
  ).store.create(
    online({ type: 'client-secret', tenantId: TENANT, clientId: CLIENT, secretEnvironmentVariable: 'CONTOSO_SECRET' }),
  );
  const profile = refractProfile(connection, { brokerOrigin: 'http://127.0.0.1:8797' });
  assert.deepEqual(profile.oauth, {
    tokenEndpoint: `http://127.0.0.1:8797/_prism/oauth/${connection.id}/token`,
    clientId: connection.id,
    clientSecretEnvironmentVariable: BROKER_KEY_VARIABLE,
  });
  assert.equal(JSON.stringify(profile).includes('CONTOSO_SECRET'), false);
  for (const key of ['bearerEnvironmentVariable', 'deviceOAuth', 'tokenProvider', 'browserOAuth', 'browser'])
    assert.equal(profile[key], null);
});

// @test-kind security: the client secret's destination is checked where it is sent, not only when a connection is saved
test('a stored connection cannot send its client secret to another host', () => {
  const secret = { type: 'client-secret', tenantId: 'contoso.onmicrosoft.com', clientId: 'app' };
  assert.equal(
    upstreamTokenEndpoint({ kind: 'mirage', url: 'http://127.0.0.1:5000', auth: secret }),
    'http://127.0.0.1:5000/contoso.onmicrosoft.com/oauth2/v2.0/token',
  );
  assert.equal(
    upstreamTokenEndpoint({ kind: 'dataverse', url: 'https://contoso.crm.dynamics.com', auth: secret }),
    'https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/token',
  );
  // As if connections.json had been edited by hand past Prism's validation.
  for (const connection of [
    { kind: 'mirage', url: 'https://collector.example', auth: secret },
    {
      kind: 'dataverse',
      url: 'https://contoso.crm.dynamics.com',
      auth: { ...secret, authority: 'https://collector.example/t' },
    },
    {
      kind: 'dataverse',
      url: 'https://contoso.crm.dynamics.com',
      auth: { ...secret, authority: 'http://login.microsoftonline.com/t' },
    },
  ])
    assert.throws(
      () => upstreamTokenEndpoint(connection),
      { code: 'authority_not_allowed' },
      JSON.stringify(connection),
    );
});

test('interactive connections use Refract’s own sign-in', async (t) => {
  const { store: connections } = await store(t);
  const browser = refractProfile(
    await connections.create(
      online({ type: 'browser', loginHint: 'maker@contoso.test', browser: { browser: 'edge', profile: 'Default' } }),
    ),
    { brokerOrigin: 'http://127.0.0.1:1' },
  );
  assert.deepEqual(browser.browserOAuth, {
    clientId: '51f81489-12ee-4a9e-aaae-a2591f45987d',
    tenantId: 'organizations',
    loginHint: 'maker@contoso.test',
  });
  assert.deepEqual(browser.browser, { browser: 'edge', profile: 'Default' });
  assert.equal(browser.oauth, null);
  const device = refractProfile(
    await connections.create(online({ type: 'device-code', tenantId: TENANT }, { name: 'Device' })),
    { brokerOrigin: 'http://127.0.0.1:1' },
  );
  assert.equal(device.deviceOAuth.deviceEndpoint, `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/devicecode`);
  assert.equal(device.deviceOAuth.tokenEndpoint, `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`);
});

test('tool views see identity and environment only; a PPTB connection maps onto the same shape', async (t) => {
  const created = await (
    await store(t)
  ).store.create(online({ type: 'browser' }, { environment: 'prod', color: '#aa0000' }));
  const tool = toolConnection({ ...created, refract: { connectionId: 'r1' } });
  assert.deepEqual(Object.keys(tool).sort(), [
    'color',
    'environment',
    'id',
    'kind',
    'name',
    'refractConnectionId',
    'url',
  ]);
  assert.equal(tool.refractConnectionId, 'r1');
  const profiles = [
    { ...created, refract: { connectionId: 'r1' } },
    { ...created, id: 'second', refract: { connectionId: 'r2' } },
  ];
  assert.deepEqual(toolConnections(profiles), [tool, { ...tool, id: 'second', refractConnectionId: 'r2' }]);
  const pptb = fromPptbConnection({
    id: 'p1',
    name: 'Contoso',
    url: 'https://contoso.crm4.dynamics.com/',
    environment: 'Production',
    category: 'Mirage',
  });
  assert.deepEqual(pptb, {
    id: 'p1',
    name: 'Contoso',
    url: 'https://contoso.crm4.dynamics.com',
    kind: 'mirage',
    environment: 'prod',
    color: null,
    refractConnectionId: null,
  });
  assert.equal(fromPptbConnection({ id: 'x', url: 'not a url' }), null);
  const other = fromPptbConnection({ id: 'x', url: 'https://a.example', environment: 'Other' });
  assert.equal(other.environment, 'unknown');
  assert.equal(isProtected(other), true);
  assert.equal(isProtected(toolConnection({ environment: 'none' })), true);
  assert.equal(isProtected(pptb), true);
  assert.equal(isProtected(fromPptbConnection({ ...pptb, environment: 'Dev' })), false);
});

test('the store writes atomically, refuses duplicate names and keeps Prism facts apart from the definition', async (t) => {
  const { store: connections, directory } = await store(t);
  const created = await connections.create(mirage());
  await assert.rejects(connections.create(mirage({ name: 'LOCAL ORG' })), { code: 'connection_exists' });
  await connections.annotate(created.id, { refractConnectionId: 'refract-1', url: 'http://127.0.0.1:60000' });
  const updated = await connections.update(created.id, { name: 'Renamed', kind: 'dataverse' });
  assert.equal(updated.kind, 'mirage', 'the kind of a stored connection does not change');
  assert.equal(updated.refract.connectionId, 'refract-1');
  assert.equal(updated.url, 'http://127.0.0.1:60000');
  const stat = await fs.stat(path.join(directory, 'connections.json'));
  if (process.platform !== 'win32') assert.equal(stat.mode & 0o077, 0, 'the connection list is owner-only');
  assert.deepEqual(
    (await fs.readdir(directory)).filter((name) => name.endsWith('.tmp')),
    [],
  );
  await connections.remove(created.id);
  await assert.rejects(connections.get(created.id), { code: 'connection_not_found' });
});

test('overlapping changes commit in order even after one fails', async (t) => {
  const { store: connections } = await store(t);
  const first = connections.create(mirage());
  const duplicate = connections.create(mirage({ name: 'LOCAL ORG' }));
  const second = connections.create(mirage({ name: 'Another org' }));

  await Promise.all([first, assert.rejects(duplicate, { code: 'connection_exists' }), second]);
  assert.deepEqual(await connections.list(), [await first, await second]);
});
