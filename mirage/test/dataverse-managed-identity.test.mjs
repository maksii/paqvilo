// @test-kind contract: managed identity endpoint shapes, selectors and Arc challenges are Paqvilo's designed simulator behaviour
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createAuthority } from '../lib/dataverse-auth.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { privateKeyFolder } from '../lib/arc-key-folder.mjs';
import { createManagedIdentityEndpoints, seedManagedIdentityRows } from '../lib/dataverse-managed-identity.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { asciiTemporaryFolder } from './support/ascii-folder.mjs';
import { simulatorAdmin } from './support/simulator-admin.mjs';
import { createSimulator } from '../server.mjs';
import { uuidV5 } from '../lib/dataverse-security.mjs';
import { ownedFixture, makeTemporaryDirectorySync } from '../testing/owned-fixture.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const ORIGIN = 'https://127.0.0.1:9443';
const TENANT = '7e1a2b3c-4d5e-4f60-8a71-92b3c4d5e6f7';
const APP_CLIENT = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f';
const APP_PRINCIPAL = '4d5e6f70-8b9c-4d0e-9f1a-2b3c4d5e6f70';
const OTHER_CLIENT = '5e6f7081-9c0d-4e1f-8a2b-3c4d5e6f7081';
const OTHER_PRINCIPAL = '6f708192-0d1e-4f2a-9b3c-4d5e6f708192';
const ORG = '0c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5';
const RESOURCE_ID = `/subscriptions/${TENANT}/resourceGroups/Fixture-RG/providers/Microsoft.ManagedIdentity/userAssignedIdentities/Fixture_02`;
const SETTINGS = {
  managedIdentities: [
    { clientId: APP_CLIENT, principalId: APP_PRINCIPAL, displayName: 'first', roles: ['Basic User'] },
    { clientId: OTHER_CLIENT, principalId: OTHER_PRINCIPAL, displayName: 'second', roles: ['Basic User'] },
  ],
};

const authority = () =>
  createAuthority({ tenantId: TENANT, applications: () => [], users: { byObjectId: () => null, list: () => [] } });
const query = (params) => new URLSearchParams(params);
const get = (endpoints, path, params, headers = {}) =>
  endpoints.handle({ method: 'GET', pathname: path, searchParams: query(params), headers });
const appService = (endpoints, params, headers = {}) =>
  get(
    endpoints,
    '/msi/token',
    { 'api-version': '2019-08-01', ...params },
    { 'x-identity-header': endpoints.env().IDENTITY_HEADER, ...headers },
  );
const IMDS = '/metadata/identity/oauth2/token';
const imds = (endpoints, params, headers = { metadata: 'true' }) =>
  get(endpoints, IMDS, { 'api-version': '2018-02-01', ...params }, headers);

test('App Service: token for the selected identity, with the documented fields', () => {
  const endpoints = createManagedIdentityEndpoints({ authority: authority(), settings: SETTINGS, origin: ORIGIN });
  const res = appService(endpoints, { resource: ORIGIN, 'api-version': '2019-08-01' });
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body).sort(), ['access_token', 'client_id', 'expires_on', 'resource', 'token_type']);
  assert.equal(res.body.client_id, APP_CLIENT);
  assert.equal(res.body.resource, ORIGIN);
  assert.equal(res.body.token_type, 'Bearer');
  assert.match(res.body.expires_on, /^\d+$/);
  assert.ok(res.body.access_token.length > 0);
});

test('App Service: client_id, principal_id, object_id (alias) select; several selectors or an unknown identity fail', () => {
  const endpoints = createManagedIdentityEndpoints({ authority: authority(), settings: SETTINGS, origin: ORIGIN });
  assert.equal(appService(endpoints, { resource: ORIGIN, client_id: OTHER_CLIENT }).body.client_id, OTHER_CLIENT);
  assert.equal(appService(endpoints, { resource: ORIGIN, principal_id: OTHER_PRINCIPAL }).body.client_id, OTHER_CLIENT);
  assert.equal(
    appService(endpoints, { resource: ORIGIN, object_id: OTHER_PRINCIPAL.toUpperCase() }).body.client_id,
    OTHER_CLIENT,
  );
  assert.equal(
    appService(endpoints, { resource: ORIGIN, client_id: OTHER_CLIENT, principal_id: OTHER_PRINCIPAL }).status,
    400,
  );
  const unknown = appService(endpoints, { resource: ORIGIN, client_id: '00000000-0000-4000-8000-000000000000' });
  assert.equal(unknown.status, 401);
  assert.equal(unknown.body.error, 'unauthorized_client');
  assert.equal(
    appService(endpoints, { resource: ORIGIN, mi_res_id: '/subscriptions/x' }).body.error,
    'unauthorized_client',
  );
});

// @test-kind compatibility: Microsoft Learn managed identities in App Service (mi_res_id) and VM IMDS (msi_res_id).
test('an ARM resource ID selects the configured user-assigned identity in App Service and IMDS', () => {
  const [first, second] = SETTINGS.managedIdentities;
  const settings = dataverseSettings({ managedIdentities: [first, { ...second, resourceId: RESOURCE_ID }] });
  const selected = [];
  const endpoints = createManagedIdentityEndpoints({
    settings: dataverseSettings(settings),
    origin: ORIGIN,
    authority: {
      issueManagedIdentityToken: ({ clientId }) => {
        selected.push(clientId);
        return { client_id: clientId };
      },
    },
  });
  assert.equal(appService(endpoints, { resource: ORIGIN, mi_res_id: RESOURCE_ID.toUpperCase() }).status, 200);
  assert.equal(imds(endpoints, { resource: ORIGIN, msi_res_id: RESOURCE_ID }).status, 200);
  assert.equal(appService(endpoints, { resource: ORIGIN, mi_res_id: RESOURCE_ID, client_id: APP_CLIENT }).status, 400);
  assert.equal(imds(endpoints, { resource: ORIGIN, msi_res_id: RESOURCE_ID + '-other' }).status, 401);
  assert.deepEqual(selected, [OTHER_CLIENT, OTHER_CLIENT]);
});

test('managed identity ARM selectors require a distinct user-assigned identity resource ID', () => {
  const [first, second] = SETTINGS.managedIdentities;
  for (const resourceId of [
    42,
    '',
    '/subscriptions/x',
    RESOURCE_ID + '?query=1',
    RESOURCE_ID.replace('userAssignedIdentities', 'vaults'),
  ])
    assert.throws(() => dataverseSettings({ managedIdentities: [{ ...first, resourceId }] }), /resourceId/);
  assert.throws(
    () =>
      dataverseSettings({
        managedIdentities: [
          { ...first, resourceId: RESOURCE_ID },
          { ...second, resourceId: RESOURCE_ID.toLowerCase() },
        ],
      }),
    /resourceId/,
  );
});

// @test-kind security: the identity endpoint issues no token without the correct identity header
test('App Service: wrong or missing X-IDENTITY-HEADER is refused; a foreign resource is invalid_resource', () => {
  const endpoints = createManagedIdentityEndpoints({ authority: authority(), settings: SETTINGS, origin: ORIGIN });
  assert.equal(get(endpoints, '/msi/token', { resource: ORIGIN }, {}).status, 401);
  assert.equal(get(endpoints, '/msi/token', { resource: ORIGIN }, { 'x-identity-header': 'wrong' }).status, 401);
  const foreign = appService(endpoints, { resource: 'https://vault.example.test' });
  assert.equal(foreign.status, 400);
  assert.equal(foreign.body.error, 'invalid_resource');
  assert.equal(appService(endpoints, {}).body.error, 'invalid_request');
});

test('a registered application resource and an alias of the organization get a token, a foreign one none', () => {
  const app = '7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d';
  const apps = createAuthority({
    tenantId: TENANT,
    applications: () => [{ appId: app }],
    users: { byObjectId: () => null, list: () => [] },
  });
  const settings = { ...SETTINGS, resourceAliases: ['https://Contoso.example.test/'] };
  const endpoints = createManagedIdentityEndpoints({ authority: apps, settings, origin: ORIGIN });
  const claims = (resource) => {
    const { status, body } = appService(endpoints, { resource });
    assert.equal(status, 200, resource);
    assert.equal(body.resource, resource);
    const { aud, appid } = JSON.parse(Buffer.from(body.access_token.split('.')[1], 'base64url'));
    return { aud, appid };
  };
  for (const resource of [`api://${app}`, app])
    assert.deepEqual(claims(resource), { aud: resource, appid: APP_CLIENT });
  // A client behind http_proxy drops the port of a loopback origin.
  for (const resource of ['http://127.0.0.1/', 'http://127.0.0.1', 'https://localhost/', 'http://[::1]/'])
    assert.deepEqual(claims(resource), { aud: ORIGIN, appid: APP_CLIENT });
  for (const resource of ['https://contoso.example.test', 'https://contoso.example.test:443/'])
    assert.deepEqual(claims(resource), { aud: ORIGIN, appid: APP_CLIENT });
  for (const resource of [
    'http://127.0.0.1:9/',
    'http://127.0.0.1/api',
    'http://127.0.0.1.example.test/',
    'https://contoso.example.test/api',
    'https://contoso.example.test:8443',
    'api://7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0e',
    'contoso',
  ])
    assert.equal(appService(endpoints, { resource }).body.error, 'invalid_resource', resource);
});

// @test-kind compatibility: @azure/msal-node 7 requests <AZURE_POD_IDENTITY_AUTHORITY_HOST>/metadata/identity/oauth2/token/
test('the IMDS endpoint takes the trailing slash of the client library', () => {
  const endpoints = createManagedIdentityEndpoints({
    authority: authority(),
    settings: SETTINGS,
    origin: ORIGIN,
    mode: 'imds',
  });
  const params = { resource: ORIGIN, 'api-version': '2018-02-01' };
  assert.equal(get(endpoints, `${IMDS}/`, params, { metadata: 'true' }).status, 200);
  assert.equal(get(endpoints, `${IMDS}//`, params, { metadata: 'true' }), null);
});

test('App Service: no identities configured means no token', () => {
  const endpoints = createManagedIdentityEndpoints({ authority: authority(), settings: {}, origin: ORIGIN });
  assert.equal(appService(endpoints, { resource: ORIGIN }).status, 401);
});

test('IMDS: a missing or differently cased Metadata header is a 400', () => {
  const endpoints = createManagedIdentityEndpoints({ authority: authority(), settings: SETTINGS, origin: ORIGIN });
  const missing = imds(endpoints, { resource: ORIGIN }, {});
  assert.equal(missing.status, 400);
  assert.deepEqual(missing.body, {
    error: 'invalid_request',
    error_description: 'Required metadata header not specified',
  });
  assert.equal(imds(endpoints, { resource: ORIGIN }, { metadata: 'True' }).status, 400);
});

test('IMDS: string-valued token body with an empty refresh token and selectors msi_res_id / object_id', () => {
  const endpoints = createManagedIdentityEndpoints({ authority: authority(), settings: SETTINGS, origin: ORIGIN });
  const res = imds(endpoints, { resource: ORIGIN, object_id: APP_PRINCIPAL });
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body).sort(), [
    'access_token',
    'expires_in',
    'expires_on',
    'not_before',
    'refresh_token',
    'resource',
    'token_type',
  ]);
  for (const key of Object.keys(res.body)) assert.equal(typeof res.body[key], 'string', key);
  assert.equal(res.body.refresh_token, '');
  assert.equal(res.body.expires_in, '3599');
  assert.equal(res.body.resource, ORIGIN);
  assert.equal(imds(endpoints, { resource: ORIGIN, client_id: OTHER_CLIENT }).status, 200);
  assert.equal(imds(endpoints, { resource: ORIGIN, msi_res_id: '/subscriptions/x' }).body.error, 'unauthorized_client');
  assert.equal(imds(endpoints, { resource: ORIGIN, client_id: APP_CLIENT, object_id: APP_PRINCIPAL }).status, 400);
});

test('IMDS: a missing resource is invalid_request', () => {
  const endpoints = createManagedIdentityEndpoints({ authority: authority(), settings: SETTINGS, origin: ORIGIN });
  assert.equal(imds(endpoints, {}).body.error, 'invalid_request');
});

// @test-kind security: the Arc endpoint issues a token only after a single-use secret challenge
test('Arc: the first call is challenged with a single-use secret file; the re-call with its contents succeeds once', () => {
  const dir = makeTemporaryDirectorySync(join(asciiTemporaryFolder(), 'paqvilo-mi-'));
  try {
    const endpoints = createManagedIdentityEndpoints({
      authority: authority(),
      settings: SETTINGS,
      origin: ORIGIN,
      secretFile: dir,
    });
    const challenged = imds(endpoints, { resource: ORIGIN });
    assert.equal(challenged.status, 401);
    const realm = /^Basic realm=(.+)$/.exec(challenged.headers['www-authenticate'])?.[1];
    assert.ok(realm, 'challenge names the secret file');
    assert.equal(realm.startsWith(dir), true);
    const secret = readFileSync(realm, 'utf8');
    const ok = imds(endpoints, { resource: ORIGIN }, { metadata: 'true', authorization: `Basic ${secret}` });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.resource, ORIGIN);
    assert.equal(existsSync(realm), false, 'the secret file is removed after use');
    const reused = imds(endpoints, { resource: ORIGIN }, { metadata: 'true', authorization: `Basic ${secret}` });
    assert.equal(reused.status, 401, 'a used secret is refused and a fresh challenge is issued');
    assert.match(reused.headers['www-authenticate'], /^Basic realm=/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handle() returns null for other paths and other verbs; env() publishes the endpoint and the header', () => {
  const endpoints = createManagedIdentityEndpoints({ authority: authority(), settings: SETTINGS, origin: ORIGIN });
  assert.equal(
    endpoints.handle({ method: 'GET', pathname: '/api/data/v9.2/accounts', searchParams: query({}), headers: {} }),
    null,
  );
  assert.equal(
    endpoints.handle({ method: 'POST', pathname: '/msi/token', searchParams: query({}), headers: {} }),
    null,
  );
  const env = endpoints.env();
  assert.equal(env.IDENTITY_ENDPOINT, `${ORIGIN}/msi/token`);
  assert.match(env.IDENTITY_HEADER, /^[0-9a-f]{48}$/);
  assert.equal(env.IMDS_ENDPOINT, ORIGIN);
});

test('IMDS and App Service refuse a request without api-version before any side effect', () => {
  const dir = makeTemporaryDirectorySync(join(asciiTemporaryFolder(), 'paqvilo-mi-'));
  try {
    const endpoints = createManagedIdentityEndpoints({
      authority: authority(),
      settings: SETTINGS,
      origin: ORIGIN,
      secretFile: dir,
    });
    const noVersion = get(endpoints, IMDS, { resource: ORIGIN }, { metadata: 'true' });
    assert.equal(noVersion.status, 400);
    assert.equal(noVersion.body.error, 'invalid_request');
    assert.match(noVersion.body.error_description, /api-version/);
    assert.deepEqual(readdirSync(dir), [], 'no Arc challenge file is written for an invalid request');
    assert.equal(
      get(endpoints, '/msi/token', { resource: ORIGIN }, { 'x-identity-header': endpoints.env().IDENTITY_HEADER }).body
        .error,
      'invalid_request',
    );
    assert.equal(imds(endpoints, { resource: ORIGIN }).status, 401, 'with api-version the Arc challenge is issued');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unauthenticated Arc calls keep at most 16 unused challenge files; the oldest is removed and the newest still redeems', () => {
  const dir = makeTemporaryDirectorySync(join(asciiTemporaryFolder(), 'paqvilo-mi-'));
  try {
    const endpoints = createManagedIdentityEndpoints({
      authority: authority(),
      settings: SETTINGS,
      origin: ORIGIN,
      secretFile: dir,
    });
    const challenges = [];
    for (let i = 0; i < 20; i++)
      challenges.push(/^Basic realm=(.+)$/.exec(imds(endpoints, { resource: ORIGIN }).headers['www-authenticate'])[1]);
    const files = readdirSync(dir).filter((name) => /^identity-.+\.key$/.test(name));
    assert.equal(files.length, 16);
    assert.equal(existsSync(challenges[0]), false, 'the first challenge was evicted');
    assert.equal(existsSync(challenges[19]), true);
    const redeemed = imds(
      endpoints,
      { resource: ORIGIN },
      { metadata: 'true', authorization: `Basic ${readFileSync(challenges[19], 'utf8')}` },
    );
    assert.equal(redeemed.status, 200);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const temporaryFolder = (t, name) => {
  const folder = makeTemporaryDirectorySync(join(asciiTemporaryFolder(), 'paqvilo-mi-'));
  ownedFixture(t).remove(() => rmSync(folder, { recursive: true, force: true }));
  return name ? join(folder, name) : folder;
};
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;
const realmOf = (header) => /^Basic realm=(.+)$/.exec(header)?.[1];

// @test-kind security: outside the project the key files stay in a folder that only this account can enter, and they stay single-use
test('Arc: a project path that a header cannot carry keeps its key files in a private ASCII folder until close', (t) => {
  // The first is inside Latin-1, which a client reads wrongly; the second is outside it, which Node refuses.
  for (const name of ['José', 'проєкт']) {
    const project = temporaryFolder(t, name);
    const shared = temporaryFolder(t);
    const endpoints = createManagedIdentityEndpoints({
      authority: authority(),
      settings: SETTINGS,
      origin: ORIGIN,
      secretFile: project,
      privateFolder: () => shared,
    });
    assert.equal(endpoints.problem(), null);
    assert.deepEqual(readdirSync(shared), [], 'nothing is created before the first challenge');
    const challenge = () => realmOf(imds(endpoints, { resource: ORIGIN }).headers['www-authenticate']);
    const realms = Array.from({ length: 20 }, challenge);
    const file = realms.at(-1);
    assert.match(file, PRINTABLE_ASCII);
    assert.equal(dirname(dirname(file)), shared);
    assert.equal(readdirSync(dirname(file)).length, 16, 'the limit of unused challenges holds there too');
    if (process.platform !== 'win32')
      assert.deepEqual([statSync(dirname(file)).mode & 0o777, statSync(file).mode & 0o777], [0o700, 0o600]);
    assert.equal(existsSync(project), false, 'the project folder is not used');
    const authorization = `Basic ${readFileSync(file, 'utf8')}`;
    assert.equal(imds(endpoints, { resource: ORIGIN }, { metadata: 'true', authorization }).status, 200);
    assert.equal(existsSync(file), false);
    assert.equal(imds(endpoints, { resource: ORIGIN }, { metadata: 'true', authorization }).status, 401);
    endpoints.close();
    assert.deepEqual(readdirSync(shared), [], 'close removes the folder');
  }
});

test('Arc: without a private ASCII folder the token request and the finding name the path, and no key is written', (t) => {
  const project = temporaryFolder(t, 'José');
  const endpoints = createManagedIdentityEndpoints({
    authority: authority(),
    settings: SETTINGS,
    origin: ORIGIN,
    secretFile: project,
    privateFolder: () => null,
  });
  const refused = imds(endpoints, { resource: ORIGIN });
  assert.equal(refused.status, 500);
  assert.equal(refused.headers['www-authenticate'], undefined);
  assert.equal(refused.body.error_description, endpoints.problem());
  assert.ok(endpoints.problem().includes(project));
  assert.match(endpoints.problem(), /managedIdentity\.mode to appservice or imds/);
  assert.match(
    endpoints.problem(),
    process.platform === 'win32' ? /TEMP nor LOCALAPPDATA/ : /\/tmp\/paqvilo-\d+ .*mode 700/,
  );
  assert.equal(existsSync(project), false);
});

// @test-kind security: a folder that other accounts can read never receives a key file
test('the private key folder is this account’s own: a folder of the Windows profile, or the closed one in /tmp', (t) => {
  const home = temporaryFolder(t);
  const outside = temporaryFolder(t);
  const [local, foreign] = [join(home, 'Local'), join(home, 'Zoë')];
  for (const folder of [local, foreign]) mkdirSync(folder);
  const windows = (...folders) => privateKeyFolder({ platform: 'win32', home, folders });
  assert.equal(windows(foreign, outside, undefined, local), local);
  assert.equal(windows(foreign, outside, home, join(home, 'missing')), null);
  assert.equal(privateKeyFolder({ platform: 'linux', shared: () => '/tmp/paqvilo-1' }), '/tmp/paqvilo-1');
  const unsafe = () => {
    throw new Error('owned by another account');
  };
  assert.equal(privateKeyFolder({ platform: 'linux', shared: unsafe }), null);
});

/** Starts a portal or a standalone organization in `project` with the Arc mode. */
async function arcRuntime(t, kind, project) {
  mkdirSync(project, { recursive: true });
  const site = temporaryFolder(t);
  writeFileSync(join(site, 'website.yml'), 'adx_websiteid: site\nadx_name: Arc identity\n');
  const app = await createSimulator({
    ...(kind === 'portal' ? { sourceDir: site } : { runtime: { kind } }),
    projectRoot: project,
    watch: false,
    dataverse: {
      enabled: true,
      tls: false,
      tds: { enabled: false },
      managedIdentity: { mode: 'arc' },
      managedIdentities: [{ clientId: APP_CLIENT, displayName: 'Worker', roles: ['System Administrator'] }],
    },
  });
  ownedFixture(t).add(() => app.close());
  const token = (headers) =>
    fetch(`${app.dataverse.origin}${IMDS}?${query({ resource: app.dataverse.origin, 'api-version': '2020-06-01' })}`, {
      headers: { metadata: 'true', ...headers },
    });
  const { diagnostics } = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
  return { app, token, finding: diagnostics.find((item) => item.code === 'MANAGED_IDENTITY_KEY_FOLDER') };
}

for (const kind of ['portal', 'dataverse-api']) {
  for (const name of ['plain', 'with space', 'José', 'проєкт'])
    test(
      `Arc: a client of a ${kind} runtime gets a token in the project folder "${name}"`,
      { timeout: SCENARIO_HANG_GUARD_MS },
      async (t) => {
        const project = temporaryFolder(t, name);
        const { app, token, finding } = await arcRuntime(t, kind, project);
        assert.equal(finding, undefined);
        const challenged = await token({});
        assert.equal(challenged.status, 401);
        const file = realmOf(challenged.headers.get('www-authenticate'));
        assert.equal(dirname(file) === join(project, '.paqvilo', 'mirage'), PRINTABLE_ASCII.test(name), file);
        const issued = await token({ authorization: `Basic ${readFileSync(file, 'utf8')}` });
        assert.equal(issued.status, 200);
        const { access_token: bearer } = await issued.json();
        const who = await fetch(`${app.dataverse.origin}/api/data/v9.2/WhoAmI`, {
          headers: { authorization: `Bearer ${bearer}` },
        });
        assert.equal(who.status, 200);
        const unused = realmOf((await token({})).headers.get('www-authenticate'));
        assert.equal(existsSync(unused), true);
        await app.close();
        assert.equal(existsSync(unused), false);
      },
    );

  test(
    `Arc: a ${kind} runtime without a usable key folder starts, reports it and explains the refused token`,
    { timeout: SCENARIO_HANG_GUARD_MS },
    async (t) => {
      const project = temporaryFolder(t, 'José');
      mkdirSync(project);
      if (process.platform === 'win32') {
        for (const variable of ['TEMP', 'TMP', 'LOCALAPPDATA']) {
          const previous = process.env[variable];
          t.after(() => (previous === undefined ? delete process.env[variable] : (process.env[variable] = previous)));
          process.env[variable] = project;
        }
      } else t.mock.method(process, 'getuid', () => undefined);
      const { token, finding } = await arcRuntime(t, kind, project);
      assert.equal(finding?.severity, 'warning');
      assert.ok(finding.message.includes(join(project, '.paqvilo', 'mirage')));
      const refused = await token({});
      assert.equal(refused.status, 500);
      assert.equal((await refused.json()).error_description, finding.message);
    },
  );
}

// Dataverse-side helpers: a router over the identities, and the same identities' token issuer.
const dataverseFor = (identities) =>
  dataverseSettings({ enabled: true, organizationId: ORG, managedIdentities: identities });
const startWithIdentities = async (identities) => {
  const store = await new DataStore({ state: emptyState() }).init();
  const settings = dataverseFor(identities);
  const router = await startDataverseApi({ store, settings, log: () => {} });
  const endpoints = createManagedIdentityEndpoints({
    authority: { issueManagedIdentityToken: router.issueManagedIdentityToken },
    settings,
    origin: router.origin,
  });
  return { store, router, endpoints };
};

// Hang guard only: it drives a runtime, the CLI or child processes through this file's fixtures; on a loaded slow host that is slow, not hung.
test(
  'a settings managed identity is an application user with a managedidentity row; its App Service token reaches WhoAmI and $metadata lists the set',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async () => {
    const { store, router, endpoints } = await startWithIdentities([
      { clientId: APP_CLIENT, principalId: APP_PRINCIPAL, displayName: 'first', roles: ['System Administrator'] },
    ]);
    try {
      const token = endpoints.handle({
        method: 'GET',
        pathname: '/msi/token',
        searchParams: query({ resource: router.origin, client_id: APP_CLIENT, 'api-version': '2019-08-01' }),
        headers: { 'x-identity-header': endpoints.env().IDENTITY_HEADER },
      }).body.access_token;
      const who = await fetch(`${router.origin}/api/data/v9.2/WhoAmI`, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      });
      assert.equal(who.status, 200);
      assert.equal((await who.json()).UserId, uuidV5(router.organizationId, `systemuser:app:${APP_CLIENT}`));

      const mapping = store.state.mappings.managedidentity;
      assert.equal(mapping.entitySet, 'managedidentities');
      assert.equal(mapping.idColumn, 'managedidentityid');
      assert.equal(mapping.dataverseOnly, true);
      const [row] = store.state.tables.managedidentity;
      assert.equal(row.managedidentityid, uuidV5(router.tenantId, `managedidentity:${APP_CLIENT}`));
      assert.equal(row.applicationid, APP_CLIENT);
      assert.equal(row.name, 'first');
      assert.equal(row.tenantid, router.tenantId);
      assert.equal(row.statecode, 0);

      const metadata = await fetch(`${router.origin}/api/data/v9.2/$metadata`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(metadata.status, 200);
      assert.match(await metadata.text(), /EntitySet Name="managedidentities"/);
    } finally {
      await router.close();
    }
  },
);

test('seedManagedIdentityRows upserts by clientId and drops rows of identities no longer configured', async () => {
  const store = await new DataStore({ state: emptyState() }).init();
  const tenantId = TENANT;
  const both = [
    { clientId: APP_CLIENT, displayName: 'first' },
    { clientId: OTHER_CLIENT, displayName: 'second' },
  ];
  await store.transact(() => seedManagedIdentityRows(store, { tenantId, identities: both }));
  await store.transact(() => seedManagedIdentityRows(store, { tenantId, identities: both }));
  assert.equal(store.state.tables.managedidentity.length, 2, 'a second registration adds no duplicates');
  await store.transact(() =>
    seedManagedIdentityRows(store, {
      tenantId,
      identities: [{ clientId: OTHER_CLIENT.toUpperCase(), displayName: 'renamed' }],
    }),
  );
  assert.deepEqual(
    store.state.tables.managedidentity.map((row) => [row.applicationid, row.name]),
    [[OTHER_CLIENT, 'renamed']],
  );
});

test('a runtime identity selected by client ID or ARM resource ID reaches the same WhoAmI and managedidentity row', async (t) => {
  const directory = makeTemporaryDirectorySync(join(tmpdir(), 'pp-runtime-mi-'));
  ownedFixture(t).remove(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'website.yml'), 'adx_websiteid: site\nadx_name: Runtime identity\n');
  // An ignored selector would resolve this default identity instead of the runtime registration.
  const app = await createSimulator({
    sourceDir: directory,
    watch: false,
    dataverse: { enabled: true, managedIdentities: [{ clientId: APP_CLIENT, displayName: 'Default identity' }] },
  });
  ownedFixture(t).add(() => app.close());
  const origin = app.dataverse.origin;
  const admin = simulatorAdmin(app);
  // The identity header is shown by the first admin status read after start.
  const header = (await admin('/dataverse')).body.managedIdentity.header;
  const clientId = '77777777-7777-4777-8777-777777777777';
  const created = await admin('/dataverse/managed-identities', {
    method: 'POST',
    body: { clientId, displayName: 'Runtime app', roles: ['System Administrator'], resourceId: RESOURCE_ID },
  });
  assert.equal(created.status, 201);
  const listed = (await admin('/dataverse')).body.managedIdentities;
  assert.equal(listed.find((item) => item.clientId === clientId).resourceId, RESOURCE_ID);
  for (const [resourceId, expected] of [
    [RESOURCE_ID.toUpperCase(), 409],
    ['/subscriptions/incomplete', 400],
  ]) {
    const rejected = await admin('/dataverse/managed-identities', {
      method: 'POST',
      body: { clientId: OTHER_CLIENT, displayName: 'Rejected', resourceId },
    });
    assert.equal(rejected.status, expected);
  }
  for (const selector of [{ client_id: clientId }, { mi_res_id: RESOURCE_ID }]) {
    const params = query({ resource: origin, 'api-version': '2019-08-01', ...selector });
    const response = await fetch(`${origin}/msi/token?${params}`, { headers: { 'x-identity-header': header } });
    assert.equal(response.status, 200);
    const token = await response.json();
    assert.equal(token.client_id, clientId);
    const headers = { authorization: `Bearer ${token.access_token}`, accept: 'application/json' };
    const who = await fetch(`${origin}/api/data/v9.2/WhoAmI`, { headers });
    assert.equal(who.status, 200);
    assert.equal((await who.json()).UserId, created.body.systemuserid);
    const rows = await fetch(`${origin}/api/data/v9.2/managedidentities`, { headers });
    assert.equal(rows.status, 200);
    const row = (await rows.json()).value.find((item) => item.applicationid === clientId);
    assert.ok(row, 'the runtime identity has a managedidentity row');
    assert.equal(row.name, 'Runtime app');
    assert.equal(row.statecode, 0);
  }
});

// @test-kind security: the configured mode is the only token endpoint that answers, so the App Service secret cannot be bypassed through IMDS
test('a configured mode answers only its own endpoint path; without a mode both paths answer', () => {
  const appService = createManagedIdentityEndpoints({
    authority: authority(),
    settings: SETTINGS,
    origin: ORIGIN,
    mode: 'appservice',
  });
  const secret = appService.env().IDENTITY_HEADER;
  assert.equal(
    get(appService, '/msi/token', { resource: ORIGIN, 'api-version': '2019-08-01' }, { 'x-identity-header': secret })
      .status,
    200,
  );
  assert.equal(get(appService, IMDS, { resource: ORIGIN, 'api-version': '2018-02-01' }, { metadata: 'true' }), null);

  const imdsOnly = createManagedIdentityEndpoints({
    authority: authority(),
    settings: SETTINGS,
    origin: ORIGIN,
    mode: 'imds',
  });
  assert.equal(
    get(imdsOnly, IMDS, { resource: ORIGIN, 'api-version': '2018-02-01' }, { metadata: 'true' }).status,
    200,
  );
  assert.equal(
    get(
      imdsOnly,
      '/msi/token',
      { resource: ORIGIN, 'api-version': '2019-08-01' },
      { 'x-identity-header': imdsOnly.env().IDENTITY_HEADER },
    ),
    null,
  );

  const unmoded = createManagedIdentityEndpoints({ authority: authority(), settings: SETTINGS, origin: ORIGIN });
  assert.equal(get(unmoded, IMDS, { resource: ORIGIN, 'api-version': '2018-02-01' }, { metadata: 'true' }).status, 200);
});
