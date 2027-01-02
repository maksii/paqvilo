// @test-kind security: an organization takes the tokens of the one authority its settings name, and no others; each organization keeps its own rows, roles and audience.
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DataStore, emptyState } from '../lib/data.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { createSelfSignedCertificate } from '../lib/dataverse-tls.mjs';
import { createTrustedKeys } from '../lib/dataverse-trusted-keys.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import { byteGateway } from './support/byte-gateway.mjs';
import { freePorts } from './support/free-ports.mjs';
import { inventedSecret } from './support/signed-in-dataverse.mjs';
import { execute } from './support/soap-requests.mjs';
import { tdsLogin, tdsQuery, utf16 } from './support/tds-client.mjs';

const TENANT = '10000000-0000-4000-8000-0000000000e1';
const APP = '10000000-0000-4000-8000-0000000000e2';
const ADA = '10000000-0000-4000-8000-0000000000e3';
const BEN = '10000000-0000-4000-8000-0000000000e4';
const SECRET = 'PAQVILO_TRUSTED_AUTHORITY_TEST_SECRET';
const LOGIN = 'https://login.microsoftonline.com';
const SALES = 'https://sales.crm.example.com';
const SERVICE = 'https://service.crm.example.com';
const GRAPH = 'https://graph.microsoft.com';
const REDIRECT = 'http://localhost:1/callback';

const ada = { domainname: 'ada@contoso.example', fullname: 'Ada', objectId: ADA, roles: ['System Administrator'] };
const ben = { domainname: 'ben@contoso.example', fullname: 'Ben', objectId: BEN, roles: ['System Administrator'] };
const application = {
  appId: APP,
  displayName: 'Switcher',
  secretEnvironmentVariable: SECRET,
  roles: ['System Administrator'],
  redirectUris: [REDIRECT],
};

function stateWith(name) {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    userConfigured: true,
    fields: { x_name: { dataverseType: 'nvarchar' } },
    relationships: {},
  };
  state.tables.x_item = [{ x_itemid: '20000000-0000-4000-8000-0000000000e1', x_name: name }];
  return state;
}

/** One organization of the tenant with a row that names it; `stop` closes it before the end of the test. */
async function organization(t, name, { tls, ...settings }) {
  const logged = [];
  const api = await startDataverseApi({
    store: await new DataStore({ state: stateWith(name) }).init(),
    settings: dataverseSettings({
      uniqueName: name,
      tenantId: TENANT,
      applications: [application],
      users: [ada],
      ...settings,
    }),
    tls,
    log: (message, detail) => logged.push({ message, ...detail }),
  });
  let open = true;
  const stop = async () => {
    if (open) await api.close();
    open = false;
  };
  ownedFixture(t).add(stop);
  return { api, stop, logged };
}
const loopback = (port) => [`http://127.0.0.1:${port}`, `http://localhost:${port}`];

/** The authority `sales` and the organization `service`, at fixed ports; start(name, more) starts one of them. */
async function pair(t, { sales = {}, service = {} } = {}) {
  inventedSecret(t, SECRET);
  const [salesPort, servicePort] = await freePorts(2);
  const settings = {
    sales: {
      port: salesPort,
      authorityFor: { organizations: loopback(servicePort) },
      ...sales,
    },
    service: {
      port: servicePort,
      trustedAuthority: {
        issuers: loopback(salesPort),
        keysUrl: `http://127.0.0.1:${salesPort}/${TENANT}/discovery/v2.0/keys`,
      },
      ...service,
    },
  };
  return {
    sales: `http://127.0.0.1:${salesPort}`,
    service: `http://127.0.0.1:${servicePort}`,
    start: (name, more) => organization(t, name, { ...settings[name], ...more }),
  };
}

// A connection of its own for each request: a kept one would fail after a restart of the listener.
const FRESH = { connection: 'close' };
const form = async (address, fields) => {
  const answer = await fetch(address, {
    method: 'POST',
    body: new URLSearchParams(fields),
    redirect: 'manual',
    headers: FRESH,
  });
  const text = await answer.text();
  return { status: answer.status, headers: answer.headers, text, json: text.startsWith('{') ? JSON.parse(text) : null };
};
const client = () => ({ client_id: APP, client_secret: process.env[SECRET] });
const appToken = async (authority, resource) =>
  (
    await form(`${authority}/${TENANT}/oauth2/v2.0/token`, {
      ...client(),
      grant_type: 'client_credentials',
      scope: `${resource}/.default`,
    })
  ).json;
const get = async (origin, route, token) => {
  const answer = await fetch(`${origin}/api/data/v9.2/${route}`, {
    headers: { ...FRESH, ...(token && { authorization: `Bearer ${token}` }) },
  });
  const text = await answer.text();
  return { status: answer.status, headers: answer.headers, text, json: text.startsWith('{') ? JSON.parse(text) : null };
};
const namesAt = async (origin, token) => (await get(origin, 'x_items', token)).json.value.map((row) => row.x_name);
const claimsOf = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());

/** The person signs in once, to one organization; its refresh token gives the application the tokens of the others. */
async function signInAt(send, authority, oid, scope) {
  const request = { client_id: APP, redirect_uri: REDIRECT, scope: `${scope} openid profile offline_access` };
  const picked = await send('POST', `${authority}/${TENANT}/oauth2/v2.0/authorize`, {
    body: new URLSearchParams({ ...request, response_type: 'code', oid }),
  });
  const code = new URL(picked.headers.location).searchParams.get('code');
  const redeem = async (fields) =>
    (
      await send('POST', `${authority}/${TENANT}/oauth2/v2.0/token`, {
        body: new URLSearchParams({ ...client(), ...fields }),
      })
    ).json;
  let last = await redeem({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT });
  return {
    first: last.access_token,
    refresh: async (next) => {
      const answer = await redeem({ grant_type: 'refresh_token', refresh_token: last.refresh_token, scope: next });
      if (answer.refresh_token) last = answer;
      return answer;
    },
  };
}

/** The person signs in once, for the application's own API; the application asks for each organization on their behalf. */
async function signInOnce(authority, oid) {
  const request = { client_id: APP, response_type: 'code', redirect_uri: REDIRECT, scope: `api://${APP}/access` };
  const picked = await form(`${authority}/${TENANT}/oauth2/v2.0/authorize`, { ...request, oid });
  const code = new URL(picked.headers.get('location')).searchParams.get('code');
  const token = `${authority}/${TENANT}/oauth2/v2.0/token`;
  const signedIn = await form(token, {
    ...client(),
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT,
  });
  return async (resource) =>
    (
      await form(token, {
        ...client(),
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        requested_token_use: 'on_behalf_of',
        assertion: signedIn.json.access_token,
        scope: `${resource}/user_impersonation`,
      })
    ).json.access_token;
}

test('one sign-in gives a token for each organization, and each refuses the token of the other', async (t) => {
  const { sales, service, start } = await pair(t, { service: { users: [{ ...ada, roles: ['Basic User'] }] } });
  await start('sales');
  await start('service');
  const tokenFor = await signInOnce(sales, ADA);
  const [forSales, forService] = [await tokenFor(sales), await tokenFor(service)];
  assert.deepEqual([claimsOf(forSales).aud, claimsOf(forService).aud], [sales, service]);
  assert.equal(claimsOf(forService).iss, `${sales}/${TENANT}/`);
  assert.deepEqual(await namesAt(sales, forSales), ['sales']);
  assert.equal((await get(sales, 'WhoAmI', forService)).status, 401);
  assert.equal((await get(service, 'WhoAmI', forSales)).status, 401);

  // The same person is another user row in each organization, found by the object id, with the roles it has there.
  const who = [await get(sales, 'WhoAmI', forSales), await get(service, 'WhoAmI', forService)];
  assert.notEqual(who[0].json.UserId, who[1].json.UserId);
  assert.notEqual(who[0].json.OrganizationId, who[1].json.OrganizationId);
  const forApp = (await appToken(sales, service)).access_token;
  const roles = await get(service, `systemusers(${who[1].json.UserId})/systemuserroles_association`, forApp);
  assert.deepEqual(
    roles.json.value.map((role) => role.name),
    ['Basic User'],
  );
  assert.deepEqual(await namesAt(service, forApp), ['service']);
  // A write in one organization is not seen in the other.
  const created = await fetch(`${service}/api/data/v9.2/x_items`, {
    method: 'POST',
    headers: { authorization: `Bearer ${forApp}`, 'content-type': 'application/json' },
    body: JSON.stringify({ x_name: 'only here' }),
  });
  assert.equal(created.status, 204);
  assert.deepEqual(await namesAt(sales, forSales), ['sales']);
  assert.equal((await appToken(sales, 'http://127.0.0.1:1')).error_codes[0], 70011);
});

test('the organization has no sign-in of its own and names its authority', async (t) => {
  const { sales, service, start } = await pair(t);
  const { api } = await start('service');
  assert.equal(api.authority, `${sales}/${TENANT}`);
  for (const route of ['oauth2/v2.0/token', 'oauth2/v2.0/authorize', 'discovery/v2.0/keys']) {
    const answer = await form(`${service}/${TENANT}/${route}`, client());
    assert.equal(answer.status, 404, route);
    assert.ok(answer.text.includes(`${sales}/${TENANT}`), answer.text);
  }
  const challenge = await get(service, 'WhoAmI');
  assert.equal(
    challenge.headers.get('www-authenticate'),
    `Bearer authorization_uri=${sales}/${TENANT}/oauth2/authorize, resource_id=${service}/`,
  );
});

test('a token of any other authority or key is refused', async (t) => {
  const { sales, service, start } = await pair(t);
  await start('sales');
  await start('service');
  // Another runtime with the same tenant id and application, which says that it issues for this organization.
  const other = await organization(t, 'other', { authorityFor: { organizations: loopback(new URL(service).port) } });
  const foreign = (await appToken(other.api.origin, service)).access_token;
  assert.equal(claimsOf(foreign).aud, service);
  assert.equal((await get(service, 'WhoAmI', foreign)).status, 401);

  // The right claims, signed with a key of its own under its own or the authority's key id, with a header that names keys.
  const good = (await appToken(sales, service)).access_token;
  assert.equal((await get(service, 'WhoAmI', good)).status, 200);
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const [head, claims] = good.split('.');
  const known = JSON.parse(Buffer.from(head, 'base64url').toString());
  const signed = (header) => {
    const data = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${claims}`;
    return `${data}.${sign('sha256', Buffer.from(data), privateKey).toString('base64url')}`;
  };
  const keysAddress = `${other.api.authority}/discovery/v2.0/keys`;
  for (const header of [known, { ...known, kid: 'mine', x5t: 'mine' }, { ...known, kid: 'mine', jku: keysAddress }])
    assert.equal((await get(service, 'WhoAmI', signed(header))).status, 401, JSON.stringify(header));
  assert.equal((await get(service, 'WhoAmI', `${head}.${claims}.`)).status, 401);
  assert.equal((await get(service, 'WhoAmI', good)).status, 200);
});

test('without its authority the organization says so, and known keys keep working', async (t) => {
  const { sales, service, start } = await pair(t);
  const first = await start('sales');
  const token = (await appToken(sales, service)).access_token;
  await first.stop();
  const member = await start('service');
  const refused = await get(service, 'WhoAmI', token);
  assert.equal(refused.status, 503, refused.text);
  assert.match(refused.json.error.message, /Start the runtime that is the authority of this tenant/);
  assert.ok(refused.json.error.message.includes(sales));
  assert.ok(member.logged.some(({ message }) => message === 'dataverse authority keys unavailable'));
  // Without a token there is nothing to check: the usual challenge.
  assert.equal((await get(service, 'WhoAmI')).status, 401);

  const second = await start('sales');
  const next = (await appToken(sales, service)).access_token;
  assert.equal((await get(service, 'WhoAmI', next)).status, 200);
  await second.stop();
  assert.equal((await get(service, 'WhoAmI', next)).status, 200, 'the key is known');
});

test('an authority that does not answer in time is named as the reason', async (t) => {
  // Reads the request, so that it sees the client leave, and never answers.
  const silent = net.createServer((socket) => socket.on('error', () => {}).resume());
  await new Promise((resolve) => silent.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(() => new Promise((resolve) => silent.close(resolve)));
  const { timeout } = AbortSignal;
  t.mock.method(AbortSignal, 'timeout', () => timeout.call(AbortSignal, 50));
  const issuer = 'http://127.0.0.1:9';
  const keys = createTrustedKeys(
    { issuers: [issuer], keysUrl: `http://127.0.0.1:${silent.address().port}/keys` },
    { tenantId: TENANT },
  );
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const token = `${part({ alg: 'RS256', kid: 'new' })}.${part({ iss: `${issuer}/${TENANT}/` })}.x`;
  await assert.rejects(keys.prepare(`Bearer ${token}`), /\(The operation was aborted due to timeout\)/);
});

test('after a restart of the authority its new key replaces the old one', async (t) => {
  const { sales, service, start } = await pair(t);
  const first = await start('sales');
  await start('service');
  const old = (await appToken(sales, service)).access_token;
  assert.equal((await get(service, 'WhoAmI', old)).status, 200);
  await first.stop();
  await start('sales');
  const fresh = (await appToken(sales, service)).access_token;
  assert.equal((await get(service, 'WhoAmI', fresh)).status, 200);
  assert.equal((await get(service, 'WhoAmI', old)).status, 401);
  // Requests that arrive together share one reading of the keys.
  const all = await Promise.all(Array.from({ length: 5 }, () => get(service, 'WhoAmI', fresh)));
  assert.deepEqual([...new Set(all.map(({ status }) => status))], [200]);
});

test('a person of the tenant whom the organization does not have is not a member there', async (t) => {
  const { sales, service, start } = await pair(t, { sales: { users: [ada, ben] } });
  await start('sales');
  await start('service');
  const tokenFor = await signInOnce(sales, BEN);
  assert.equal((await get(sales, 'WhoAmI', await tokenFor(sales))).status, 200);
  const answer = await get(service, 'WhoAmI', await tokenFor(service));
  assert.equal(answer.status, 401);
  assert.equal(answer.json.error.message, 'The user is not a member of the organization.');
});

async function temporary(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-tenant-keys-'));
  ownedFixture(t).add(() => removeFixtureDirectory(directory));
  return directory;
}

test('the keys can come from a file that the authority writes at its start', async (t) => {
  const keysFile = path.join(await temporary(t), 'keys', 'tenant.json');
  const [salesPort] = await freePorts(1);
  const trusted = { trustedAuthority: { issuers: loopback(salesPort), keysFile } };
  const { sales, service, start } = await pair(t, { service: trusted });
  const servicePort = new URL(service).port;
  await start('service');
  const authorityFor = { organizations: loopback(servicePort), keysFile };
  assert.notEqual(new URL(sales).port, String(salesPort));
  await start('sales', { port: salesPort, authorityFor });
  const token = (await appToken(`http://127.0.0.1:${salesPort}`, service)).access_token;
  assert.equal((await get(service, 'WhoAmI', token)).status, 200);
  const written = JSON.parse(await readFile(keysFile, 'utf8'));
  assert.deepEqual(Object.keys(written.keys[0]).sort(), ['alg', 'e', 'kid', 'kty', 'n', 'use']);
  // A file that holds a private key is not a list of public ones.
  await writeFile(keysFile, JSON.stringify({ keys: [{ ...written.keys[0], d: 'x' }] }));
  const issuer = `http://127.0.0.1:${salesPort}`;
  const reader = createTrustedKeys({ issuers: [issuer], keysFile }, { tenantId: TENANT });
  await assert.rejects(reader.prepare(`Bearer ${token}`), /private key/);
  await writeFile(keysFile, JSON.stringify(written));
  // A second start on the same port fails and leaves the keys of the running authority alone.
  await assert.rejects(start('sales', { port: salesPort, authorityFor }), { code: 'EADDRINUSE' });
  assert.deepEqual(JSON.parse(await readFile(keysFile, 'utf8')), written);
  await writeFile(keysFile, '{"keys":[]}');
  assert.equal((await get(service, 'WhoAmI', token)).status, 200, 'the file is read only for a key that is not known');
});

test('public names of both organizations sign in at the public authority through a gateway that rewrites nothing', async (t) => {
  const { sales, service, start } = await pair(t);
  const [salesPort, servicePort] = [sales, service].map((origin) => Number(new URL(origin).port));
  await start('sales', {
    publicOrigins: [SALES],
    publicAuthority: LOGIN,
    authorityFor: { organizations: [...loopback(servicePort), SERVICE] },
  });
  await start('service', {
    publicOrigins: [SERVICE],
    trustedAuthority: {
      issuers: [...loopback(salesPort), LOGIN],
      keysUrl: `${sales}/${TENANT}/discovery/v2.0/keys`,
    },
  });
  const { send } = await byteGateway(t, {
    'login.microsoftonline.com': salesPort,
    'sales.crm.example.com': salesPort,
    'service.crm.example.com': servicePort,
  });
  const token = async (resource) =>
    (
      await send('POST', `${LOGIN}/${TENANT}/oauth2/v2.0/token`, {
        body: new URLSearchParams({ ...client(), grant_type: 'client_credentials', scope: `${resource}/.default` }),
      })
    ).json.access_token;
  const [forSales, forService] = [await token(SALES), await token(SERVICE)];
  const statusOf = async (origin, bearer) =>
    (await send('GET', `${origin}/api/data/v9.2/WhoAmI`, { token: bearer })).status;
  assert.equal(await statusOf(SALES, forSales), 200);
  assert.equal(await statusOf(SERVICE, forService), 200);
  assert.equal(await statusOf(SERVICE, forSales), 401);
  assert.equal(await statusOf(SALES, forService), 401);
  const challenge = await send('GET', `${SERVICE}/api/data/v9.2/WhoAmI`);
  assert.ok(challenge.headers['www-authenticate'].includes(`authorization_uri=${LOGIN}/${TENANT}/`));
  // At the same time a local client of the organization keeps the loopback authority.
  const own = await get(service, 'WhoAmI');
  assert.ok(own.headers.get('www-authenticate').includes(`authorization_uri=${sales}/${TENANT}/`));
  assert.equal((await get(service, 'WhoAmI', (await appToken(sales, service)).access_token)).status, 200);
});

test('one sign-in with a refresh token serves both organizations and Microsoft Graph under their public names', async (t) => {
  const { sales, service, start } = await pair(t);
  const [salesPort, servicePort] = [sales, service].map((origin) => Number(new URL(origin).port));
  await start('sales', {
    publicOrigins: [SALES, GRAPH],
    publicAuthority: LOGIN,
    graphUsers: true,
    users: [ada, ben],
    authorityFor: { organizations: [...loopback(servicePort), SERVICE] },
  });
  await start('service', {
    publicOrigins: [SERVICE],
    trustedAuthority: { issuers: [...loopback(salesPort), LOGIN], keysUrl: `${sales}/${TENANT}/discovery/v2.0/keys` },
  });
  const { send } = await byteGateway(t, {
    'login.microsoftonline.com': salesPort,
    'sales.crm.example.com': salesPort,
    'graph.microsoft.com': salesPort,
    'service.crm.example.com': servicePort,
  });
  const read = (address, token) => send('GET', address, { token });
  const items = (origin, token) => read(`${origin}/api/data/v9.2/x_items?$select=x_name`, token);

  const session = await signInAt(send, LOGIN, ADA, `${SALES}/user_impersonation`);
  const forService = (await session.refresh(`${SERVICE}/user_impersonation`)).access_token;
  const forGraph = (await session.refresh('User.Read')).access_token;
  const forSales = (await session.refresh(`${SALES}/.default`)).access_token;
  assert.deepEqual(
    [session.first, forService, forGraph, forSales].map((token) => [claimsOf(token).iss, claimsOf(token).aud]),
    [SALES, SERVICE, GRAPH, SALES].map((audience) => [`${LOGIN}/${TENANT}/`, audience]),
  );
  assert.equal((await items(SALES, forSales)).json.value[0].x_name, 'sales');
  assert.equal((await items(SERVICE, forService)).json.value[0].x_name, 'service');

  // Graph under its own name and under the organization's; each address of the answer is the one that was called.
  for (const origin of [GRAPH, SALES]) {
    const page = await read(`${origin}/v1.0/users?$top=1&$select=id`, forGraph);
    assert.equal(page.status, 200, page.text);
    assert.deepEqual(page.json.value, [{ id: ADA }]);
    assert.ok(page.json['@odata.context'].startsWith(`${origin}/v1.0/$metadata#users`));
    assert.ok(page.json['@odata.nextLink'].startsWith(`${origin}/v1.0/users?`));
    assert.equal((await read(`${origin}/v1.0/me`, forGraph)).json.id, ADA);
  }
  // Graph's name opens nothing else, and no token crosses over.
  for (const token of [forGraph, forSales]) {
    assert.equal((await items(GRAPH, token)).status, 404);
    assert.equal((await read(`${GRAPH}/_sim/`, token)).status, 404);
  }
  assert.equal((await read(`${GRAPH}/${TENANT}/v2.0/.well-known/openid-configuration`)).status, 404);
  assert.equal((await read(`${GRAPH}/v1.0/me`, forSales)).status, 401);
  assert.equal((await items(SALES, forGraph)).status, 401);
  assert.equal((await items(SERVICE, forGraph)).status, 401);
  // A resource that is no organization of the tenant is refused, and the refresh token stays usable.
  assert.equal((await session.refresh('https://other.crm.example.com/user_impersonation')).error_codes[0], 70011);
  assert.ok((await session.refresh(`${SERVICE}/.default`)).access_token);
});

test('a sign-in with only OpenID scopes opens no organization, and its refresh token serves each of them', async (t) => {
  const { sales, service, start } = await pair(t);
  await start('sales');
  await start('service');
  const token = `${sales}/${TENANT}/oauth2/v2.0/token`;
  const picked = await form(`${sales}/${TENANT}/oauth2/v2.0/authorize`, {
    client_id: APP,
    response_type: 'code',
    redirect_uri: REDIRECT,
    scope: 'openid profile offline_access',
    oid: ADA,
  });
  assert.equal(picked.status, 302, picked.text);
  const code = new URL(picked.headers.get('location')).searchParams.get('code');
  const signedIn = await form(token, { ...client(), grant_type: 'authorization_code', code, redirect_uri: REDIRECT });
  assert.equal(signedIn.status, 200, signedIn.text);
  assert.equal(claimsOf(signedIn.json.id_token).oid, ADA);
  for (const [name, origin] of Object.entries({ sales, service })) {
    assert.equal((await get(origin, 'WhoAmI', signedIn.json.access_token)).status, 401, name);
    const refreshed = await form(token, {
      ...client(),
      grant_type: 'refresh_token',
      refresh_token: signedIn.json.refresh_token,
      scope: `${origin}/user_impersonation`,
    });
    assert.deepEqual(await namesAt(origin, refreshed.json.access_token), [name]);
  }
});

// @test-kind contract: a managed identity of the authority's site gets tokens for the other organizations of the tenant; one of another site gets them for its own organization only, since it has no key that the others trust.
test('a managed identity reaches another organization of the tenant from the site of the authority only', async (t) => {
  const { sales, service, start } = await pair(t);
  const clientId = '10000000-0000-4000-8000-0000000000e5';
  const managedIdentities = [{ clientId, displayName: 'Worker', roles: ['System Administrator'] }];
  const authority = (await start('sales', { managedIdentities })).api;
  const member = (await start('service', { managedIdentities })).api;
  const forService = authority.issueManagedIdentityToken({ origin: sales, clientId, resource: service });
  assert.deepEqual(await namesAt(service, forService.access_token), ['service']);
  assert.equal((await get(sales, 'WhoAmI', forService.access_token)).status, 401);
  assert.equal(member.issueManagedIdentityToken({ origin: service, clientId, resource: sales }), null);
  assert.equal(authority.issueManagedIdentityToken({ origin: sales, clientId, resource: 'http://127.0.0.1:1' }), null);
  const own = member.issueManagedIdentityToken({ origin: service, clientId, resource: service });
  assert.deepEqual(await namesAt(service, own.access_token), ['service']);
});

test('the organization service and the SQL endpoint take the same tokens as the Web API', async (t) => {
  const tls = createSelfSignedCertificate();
  const { sales, service, start } = await pair(t);
  await start('sales');
  const { api } = await start('service', { tls });
  const [forSales, forService] = [await appToken(sales, sales), await appToken(sales, service)].map(
    (answer) => answer.access_token,
  );
  const soap = async (token) => {
    const answer = await fetch(`${service}/XRMServices/2011/Organization.svc/web`, {
      method: 'POST',
      headers: {
        ...FRESH,
        ...(token && { authorization: `Bearer ${token}` }),
        'content-type': 'text/xml; charset=utf-8',
        soapaction: '"http://schemas.microsoft.com/xrm/2011/Contracts/Services/IOrganizationService/Execute"',
      },
      body: execute('OrganizationRequest', 'WhoAmI'),
    });
    return { status: answer.status, challenge: answer.headers.get('www-authenticate'), text: await answer.text() };
  };
  const answer = await soap(forService);
  assert.equal(answer.status, 200, answer.text);
  assert.ok(answer.text.includes(api.organizationId));
  assert.equal((await soap(forSales)).status, 401);
  assert.ok((await soap()).challenge.includes(`authorization_uri="${sales}/${TENANT}"`));

  const rows = await tdsLogin(api.tdsPort, forService, tls.cert);
  t.after(() => rows.client.close());
  assert.equal(rows.reply[0], 0xe3, 'the login is accepted');
  assert.ok((await tdsQuery(rows.client, 'SELECT x_name FROM x_item')).includes(utf16('service')));
  const refused = await tdsLogin(api.tdsPort, forSales, tls.cert);
  t.after(() => refused.client.close());
  assert.equal(refused.reply[0], 0xaa, 'the login is refused');
});

test('a runtime that trusts another authority gives no application token of its own', async (t) => {
  const folder = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-trusted-token-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(folder));
  const keysFile = path.join(folder, 'keys.json');
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  await writeFile(
    keysFile,
    JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'one', use: 'sig' }] }),
  );
  const hosts = await pair(t);
  const issuers = [hosts.sales];
  const { api: authority } = await hosts.start('sales');
  assert.match(authority.applicationToken({ appId: APP }).authorizationHeader, /^Bearer /);
  for (const keys of [{ keysUrl: `${hosts.sales}/${TENANT}/discovery/v2.0/keys` }, { keysFile }]) {
    const { api, stop } = await hosts.start('service', { trustedAuthority: { issuers, ...keys } });
    assert.throws(() => api.applicationToken({ appId: APP }), {
      code: 'DATAVERSE_TRUSTED_AUTHORITY',
      message: /come from the authority of another runtime/,
    });
    await stop();
  }
});
