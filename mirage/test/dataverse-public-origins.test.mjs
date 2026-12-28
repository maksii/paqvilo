// @test-kind security: the Dataverse listener answers under the names the user listed and no other; loopback, CORS and the administration keep their rules.
// The invented gateway forwards bytes and rewrites nothing, so each public address in an answer comes from the listener.
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { emptyState } from '../lib/data.mjs';
import { createManagedIdentityEndpoints } from '../lib/dataverse-managed-identity.mjs';
import { createSelfSignedCertificate } from '../lib/dataverse-tls.mjs';
import { byteGateway } from './support/byte-gateway.mjs';
import { signedInDataverse } from './support/signed-in-dataverse.mjs';
import { execute } from './support/soap-requests.mjs';
import { tdsLogin } from './support/tds-client.mjs';

const ORG = 'https://contoso.crm.example.com';
const PORTED = 'https://contoso.crm.example.net:8443';
const LOGIN = 'https://login.microsoftonline.com';
const GRAPH = 'https://graph.microsoft.com';
const APP = '10000000-0000-4000-8000-0000000000d1';
const IDENTITY = '10000000-0000-4000-8000-0000000000d3';
const USER = '10000000-0000-4000-8000-0000000000d4';
const TENANT = '10000000-0000-4000-8000-0000000000d5';
const SECRET = 'PAQVILO_PUBLIC_ORIGINS_TEST_SECRET';
const ROW = '20000000-0000-4000-8000-0000000000d1';
const REDIRECT = 'http://localhost:1/callback';

function fixtureState() {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    userConfigured: true,
    fields: { x_name: { dataverseType: 'nvarchar' }, x_doc: { dataverseType: 'file', MaxSizeInKB: 64 } },
    relationships: {},
  };
  state.tables.x_item = [
    { x_itemid: ROW, x_name: 'alpha' },
    { x_itemid: ROW.replace(/1$/, '2'), x_name: 'beta' },
  ];
  return state;
}

async function start(t, settings = {}, options = {}) {
  let identity;
  const { api } = await signedInDataverse(t, {
    app: APP,
    secret: SECRET,
    state: fixtureState(),
    managedIdentity: (req) => identity?.handle(req) ?? null,
    ...options,
    settings: {
      tenantId: TENANT,
      publicOrigins: [ORG],
      users: [{ domainname: 'ada@example.test', fullname: 'Ada', objectId: USER, roles: ['System Administrator'] }],
      managedIdentities: [{ clientId: IDENTITY, displayName: 'Worker', roles: ['System Administrator'] }],
      ...settings,
    },
  });
  identity = createManagedIdentityEndpoints({
    authority: { issueManagedIdentityToken: api.issueManagedIdentityToken },
    settings: { managedIdentities: [{ clientId: IDENTITY }] },
    origin: api.origin,
  });
  const port = Number(new URL(api.origin).port);
  const names = [...(settings.publicOrigins ?? [ORG]), settings.publicAuthority ?? LOGIN, 'https://other.example.com'];
  const { send } = await byteGateway(t, Object.fromEntries(names.map((name) => [new URL(name).hostname, port])));
  const token = async (at, resource) => {
    const answer = await send('POST', `${at}/${TENANT}/oauth2/v2.0/token`, {
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: APP,
        client_secret: process.env[SECRET],
        scope: `${resource}/.default`,
      }),
    });
    return answer.json.access_token ?? answer.json.error_codes[0];
  };
  const local = (path, headers = {}) =>
    new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path, headers }, async (response) => {
          let text = '';
          for await (const chunk of response) text += chunk;
          resolve({ status: response.statusCode, headers: response.headers, text });
        })
        .on('error', reject);
    });
  return { api, send, token, local, port };
}
const claimsOf = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());

test('every address of an answer names the public origin, and loopback keeps its own at the same time', async (t) => {
  const { api, send, token, local, port } = await start(t);
  const bearer = await token(ORG, ORG);
  assert.equal(claimsOf(bearer).iss, `${ORG}/${TENANT}/`);
  assert.equal(claimsOf(bearer).aud, ORG);
  const call = (method, path, options) => send(method, `${ORG}/api/data/v9.2/${path}`, { token: bearer, ...options });

  const page = await call('GET', 'x_items?$select=x_name', {
    headers: { prefer: 'odata.maxpagesize=1', accept: 'application/json;odata.metadata=full' },
  });
  assert.equal(page.status, 200, page.text);
  assert.ok(page.json['@odata.context'].startsWith(`${ORG}/api/data/v9.2/$metadata#x_items`));
  assert.ok(page.json['@odata.nextLink'].startsWith(`${ORG}/api/data/v9.2/x_items?`));
  assert.ok(page.json.value[0]['@odata.id'].startsWith(`${ORG}/api/data/v9.2/x_items(`));

  const created = await call('POST', 'x_items', { body: { x_name: 'gamma' } });
  assert.equal(created.status, 204, created.text);
  assert.ok(created.headers['odata-entityid'].startsWith(`${ORG}/api/data/v9.2/x_items(`));
  assert.equal(created.headers.location, created.headers['odata-entityid']);

  const batch = await call('POST', '$batch', {
    headers: { 'content-type': 'multipart/mixed;boundary=b' },
    body: '--b\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\nGET /api/data/v9.2/x_items HTTP/1.1\r\n\r\n\r\n--b--\r\n',
  });
  assert.match(batch.text, /"@odata\.context":"https:\/\/contoso\.crm\.example\.com\/api\/data/);

  const upload = await call('PATCH', `x_items(${ROW})/x_doc?x-ms-file-name=a.txt`, {
    headers: { 'x-ms-transfer-mode': 'chunked' },
  });
  assert.ok(upload.headers.location.startsWith(`${ORG}/api/data/v9.2/x_items(${ROW})/x_doc?`), upload.text);

  const organization = await call(
    'GET',
    "RetrieveCurrentOrganization(AccessType=Microsoft.Dynamics.CRM.EndpointAccessType'Default')",
  );
  assert.deepEqual(organization.json.Detail.Endpoints.Values, [
    `${ORG}/`,
    `${ORG}/XRMServices/2011/Organization.svc`,
    `${ORG}/XRMServices/2011/OrganizationData.svc`,
  ]);
  const instances = await send('GET', `${ORG}/api/discovery/v2.0/Instances`, { token: bearer });
  assert.deepEqual([instances.json.value[0].Url, instances.json.value[0].ApiUrl], [ORG, ORG]);
  assert.ok(instances.json['@odata.context'].startsWith(`${ORG}/api/discovery/`));

  const challenge = await send('GET', `${ORG}/api/data/v9.2/WhoAmI`);
  assert.equal(challenge.status, 401);
  assert.equal(
    challenge.headers['www-authenticate'],
    `Bearer authorization_uri=${ORG}/${TENANT}/oauth2/authorize, resource_id=${ORG}/`,
  );
  const soap = await send('POST', `${ORG}/XRMServices/2011/Organization.svc/web`, { body: '<a/>' });
  assert.equal(soap.headers['www-authenticate'], `Bearer authorization_uri="${ORG}/${TENANT}", resource_id="${ORG}"`);

  const answers = [page, created, batch, upload, organization, instances, challenge, soap];
  for (const { text, headers } of answers)
    assert.doesNotMatch(text + JSON.stringify(headers), new RegExp(String.raw`127\.0\.0\.1|localhost|:${port}\b`));

  const own = await local('/api/data/v9.2/WhoAmI');
  assert.ok(own.headers['www-authenticate'].endsWith(`resource_id=${api.origin}/`));
  const metadata = JSON.parse((await local(`/${TENANT}/v2.0/.well-known/openid-configuration`)).text);
  assert.equal(metadata.issuer, `${api.origin}/${TENANT}/v2.0`);
  const refused = await local('/api/data/v9.2/WhoAmI', { authorization: `Bearer ${bearer}` });
  assert.equal(refused.status, 401);
});

test('a name that is not listed, another port and a forwarded header stay refused or without effect', async (t) => {
  const { send, local } = await start(t, { publicOrigins: [ORG, PORTED] });
  const metadata = `/${TENANT}/v2.0/.well-known/openid-configuration`;
  for (const host of [
    'other.example.com',
    'contoso.crm.example.com:8443',
    'contoso.crm.example.com:80',
    'contoso.crm.example.com.',
    'x.contoso.crm.example.com',
    'contoso.crm.example.net',
    'contoso.crm.example.net:443',
    'user@contoso.crm.example.com',
    'login.microsoftonline.com',
  ]) {
    const answer = await local(metadata, { host });
    assert.equal(answer.status, 403, host);
    assert.equal(answer.text, 'Forbidden - Host name is not served by this simulator.');
  }
  const issuerAt = async (host, headers = {}) =>
    JSON.parse((await local(metadata, { host, ...headers })).text).issuer.replace(`/${TENANT}/v2.0`, '');
  assert.equal(await issuerAt('contoso.crm.example.com'), ORG);
  assert.equal(await issuerAt('CONTOSO.crm.example.com:443'), ORG);
  assert.equal(await issuerAt('contoso.crm.example.net:8443'), PORTED);
  const forwarded = { 'x-forwarded-host': 'other.example.com', 'x-forwarded-proto': 'http', forwarded: 'proto=http' };
  assert.equal(await issuerAt('contoso.crm.example.com', forwarded), ORG);
  const named = await local(metadata, { host: 'other.example.com', 'x-forwarded-host': 'contoso.crm.example.com' });
  assert.equal(named.status, 403);
  // The client's own http address, as a request through a proxy setting carries it, is not the listed https origin.
  const proxied = await local(`http://contoso.crm.example.com${metadata}`, { host: 'contoso.crm.example.com' });
  assert.equal(proxied.status, 403);
  // Another page may not submit the sign-in page of a public name.
  const forged = await send('POST', `${ORG}/${TENANT}/oauth2/v2.0/authorize`, {
    body: new URLSearchParams({ client_id: APP }),
    headers: { origin: 'https://other.example.com' },
  });
  assert.equal(forged.status, 403);
});

test('without the setting a public name is refused as before', async (t) => {
  const { local } = await start(t, { publicOrigins: undefined });
  const answer = await local('/api/data/v9.2/WhoAmI', { host: 'contoso.crm.example.com' });
  assert.equal(answer.status, 403);
});

test('a public name opens neither the administration nor the managed identity endpoint', async (t) => {
  const { api, send, local } = await start(t, { publicAuthority: LOGIN });
  const query = `/metadata/identity/oauth2/token?api-version=2018-02-01&resource=${encodeURIComponent(ORG)}`;
  const own = await local(query, { metadata: 'true' });
  assert.equal(own.status, 200, own.text);
  for (const origin of [ORG, LOGIN]) {
    for (const path of ['/_sim/', '/_sim/api/state', query]) {
      const answer = await send('GET', origin + path, { headers: { metadata: 'true' } });
      assert.equal(answer.status, 404, origin + path);
      assert.doesNotMatch(answer.text, /access_token/);
    }
  }
  // A local program gets its identity token for the public address from the loopback endpoint.
  const token = JSON.parse(own.text).access_token;
  assert.equal(claimsOf(token).aud, ORG);
  assert.equal((await send('GET', `${ORG}/api/data/v9.2/WhoAmI`, { token })).status, 200);
  assert.ok(api.origin.startsWith('http://127.0.0.1:'));
});

test('the public authority signs in for the listed organization and serves nothing else', async (t) => {
  const { api, send, token, local } = await start(t, { publicAuthority: LOGIN });
  const discovery = await send(
    'GET',
    `${LOGIN}/common/discovery/instance?api-version=1.1&authorization_endpoint=${encodeURIComponent(`${LOGIN}/${TENANT}/oauth2/v2.0/authorize`)}`,
  );
  assert.deepEqual(discovery.json, {
    tenant_discovery_endpoint: `${LOGIN}/${TENANT}/v2.0/.well-known/openid-configuration`,
    'api-version': '1.1',
    metadata: [
      {
        preferred_network: 'login.microsoftonline.com',
        preferred_cache: 'login.microsoftonline.com',
        aliases: ['login.microsoftonline.com'],
      },
    ],
  });
  const metadata = (await send('GET', discovery.json.tenant_discovery_endpoint)).json;
  assert.equal(metadata.issuer, `${LOGIN}/${TENANT}/v2.0`);
  for (const [name, value] of Object.entries(metadata))
    if (/_endpoint$|_uri$/.test(name)) assert.ok(value.startsWith(`${LOGIN}/`), name);
  const device = await send('POST', metadata.device_authorization_endpoint, {
    body: new URLSearchParams({ client_id: APP, scope: `${ORG}/.default` }),
  });
  assert.equal(device.json.verification_uri, `${LOGIN}/common/oauth2/deviceauth`);

  const bearer = await token(LOGIN, ORG);
  assert.equal(claimsOf(bearer).iss, `${LOGIN}/${TENANT}/`);
  assert.equal((await send('GET', `${ORG}/api/data/v9.2/WhoAmI`, { token: bearer })).status, 200);
  assert.equal(await token(LOGIN, 'https://other.example.com'), 70011);
  assert.equal(await token(LOGIN, LOGIN), 70011);

  // An application that keeps the loopback address of the organization can still need the well-known authority name.
  const forLoopback = await token(LOGIN, api.origin);
  const own = await local('/api/data/v9.2/WhoAmI', { authorization: `Bearer ${forLoopback}` });
  assert.equal(own.status, 200, own.text);
  assert.equal((await send('GET', `${ORG}/api/data/v9.2/WhoAmI`, { token: forLoopback })).status, 401);

  assert.equal((await send('GET', `${LOGIN}/api/data/v9.2/WhoAmI`, { token: bearer })).status, 404);
  const elsewhere = await send('POST', `${ORG}/${TENANT}/oauth2/v2.0/token`, { body: new URLSearchParams({}) });
  assert.equal(elsewhere.status, 404);
  assert.match(elsewhere.text, /sign in at https:\/\/login\.microsoftonline\.com\//);
  const challenge = await send('GET', `${ORG}/api/data/v9.2/WhoAmI`);
  assert.ok(challenge.headers['www-authenticate'].includes(`authorization_uri=${LOGIN}/${TENANT}/`));
});

test('two listed names share a token only when they are the web and .api address of one environment', async (t) => {
  const web = 'https://contoso.crm4.dynamics.com';
  const service = 'https://contoso.api.crm4.dynamics.com';
  const { send, token } = await start(t, { publicOrigins: [web, service, ORG], publicAuthority: LOGIN });
  const statusOf = async (origin, resource) =>
    (await send('GET', `${origin}/api/data/v9.2/WhoAmI`, { token: await token(LOGIN, resource) })).status;
  assert.equal(await statusOf(service, web), 200);
  assert.equal(await statusOf(web, service), 200);
  assert.equal(await statusOf(ORG, web), 401);
  assert.equal(await statusOf(web, ORG), 401);
  const bearer = await token(LOGIN, web);
  const instance = (await send('GET', `${service}/api/discovery/v2.0/Instances`, { token: bearer })).json.value[0];
  assert.deepEqual([instance.Url, instance.ApiUrl], [web, service]);
  const soap = await send('POST', `${service}/XRMServices/2011/Organization.svc/web`, {
    token: bearer,
    headers: {
      'content-type': 'text/xml; charset=utf-8',
      soapaction: '"http://schemas.microsoft.com/xrm/2011/Contracts/Services/IOrganizationService/Execute"',
    },
    body: execute('RetrieveCurrentOrganizationRequest', 'RetrieveCurrentOrganization'),
  });
  const endpoint = (type) => new RegExp(`key>${type}</[^>]+><[^>]+>([^<]+)<`).exec(soap.text)?.[1];
  assert.equal(endpoint('WebApplication'), `${web}/`, soap.text);
  assert.equal(new URL(endpoint('OrganizationService')).origin, service);
});

test('an .api address that is not listed is not named: it would lead a client to the hosted service', async (t) => {
  const web = 'https://contoso.crm4.dynamics.com';
  const { send, token } = await start(t, { publicOrigins: [web] });
  const answer = await send(
    'GET',
    `${web}/api/data/v9.2/RetrieveCurrentOrganization(AccessType=Microsoft.Dynamics.CRM.EndpointAccessType'Default')`,
    { token: await token(web, web) },
  );
  assert.doesNotMatch(answer.text, /\.api\.crm4/);
});

test('a user signs in on the page of the public authority and calls the organization', async (t) => {
  const { send } = await start(t, { publicAuthority: LOGIN, redirectUris: [REDIRECT] });
  const request = {
    client_id: APP,
    response_type: 'code',
    redirect_uri: REDIRECT,
    scope: `openid ${ORG}/user_impersonation`,
    state: 'kept',
  };
  const address = `${LOGIN}/${TENANT}/oauth2/v2.0/authorize`;
  const page = await send('GET', `${address}?${new URLSearchParams(request)}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /Pick an account/);
  const picked = await send('POST', address, {
    body: new URLSearchParams({ ...request, oid: USER }),
    headers: { origin: LOGIN, 'sec-fetch-site': 'same-origin' },
  });
  const target = new URL(picked.headers.location);
  const tokens = await send('POST', `${LOGIN}/${TENANT}/oauth2/v2.0/token`, {
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: APP,
      client_secret: process.env[SECRET],
      redirect_uri: REDIRECT,
      code: target.searchParams.get('code'),
    }),
  });
  assert.equal(claimsOf(tokens.json.id_token).iss, `${LOGIN}/${TENANT}/v2.0`);
  const who = await send('GET', `${ORG}/api/data/v9.2/WhoAmI`, { token: tokens.json.access_token });
  assert.equal(who.status, 200, who.text);
});

test('a text that names a record page uses the address the client called', async (t) => {
  // The organization's webOrigin is what an access refusal names (dataverse-security.mjs accessDenied).
  const page = {
    name: 'page-address',
    install: (host) =>
      host.addRoute(
        (path) => path === '/api/page-address',
        () => ({ status: 200, body: { page: host.webOrigin } }),
        { anonymous: true },
      ),
  };
  const { api, send, local } = await start(t, {}, { extensions: [page] });
  assert.equal((await send('GET', `${ORG}/api/page-address`)).json.page, ORG);
  assert.equal(JSON.parse((await local('/api/page-address')).text).page, api.origin);
});

test('configured failures leave the names that serve no organization data alone', async (t) => {
  const settings = { publicOrigins: [ORG, GRAPH], graphUsers: true, publicAuthority: LOGIN };
  const { send, token } = await start(t, { ...settings, faults: [{ answer: 503, times: 1 }] });
  const data = '/api/data/v9.2/x_items';
  for (const name of [LOGIN, GRAPH]) assert.equal((await send('GET', `${name}${data}`)).status, 404, name);
  const bearer = await token(LOGIN, ORG);
  assert.equal((await send('GET', `${ORG}${data}`, { token: bearer })).status, 503, 'the one failure is still there');
  assert.equal((await send('GET', `${ORG}${data}`, { token: bearer })).status, 200);
});

test('a Microsoft Graph token opens neither the Web API nor the SQL endpoint', async (t) => {
  const tls = createSelfSignedCertificate();
  const settings = { publicOrigins: [ORG, GRAPH], graphUsers: true, publicAuthority: LOGIN };
  const { api, send, token } = await start(t, settings, { tls });
  const login = async (bearer) => {
    const { client, reply } = await tdsLogin(api.tdsPort, bearer, tls.cert);
    t.after(() => client.close());
    return reply[0];
  };
  const graph = await token(LOGIN, GRAPH);
  assert.equal((await send('GET', `${ORG}/api/data/v9.2/x_items`, { token: graph })).status, 401);
  assert.equal(await login(graph), 0xaa, 'the login is refused');
  assert.equal(await login(await token(LOGIN, ORG)), 0xe3, 'the login is accepted');
});

test('configured failures act the same under a public name', async (t) => {
  const { send, token, local } = await start(t, { faults: [{ operation: 'create', answer: 503, retryAfter: 5 }] });
  const bearer = await token(ORG, ORG);
  const created = await send('POST', `${ORG}/api/data/v9.2/x_items`, { token: bearer, body: { x_name: 'gamma' } });
  assert.deepEqual([created.status, created.headers['retry-after']], [503, '5']);
  const rows = await send('GET', `${ORG}/api/data/v9.2/x_items`, { token: bearer });
  assert.equal(rows.json.value.length, 2);
  const unlisted = await send('POST', 'https://other.example.com/api/data/v9.2/x_items', { token: bearer, body: {} });
  assert.equal(unlisted.status, 403);
  assert.equal((await local('/api/data/v9.2/x_items', { host: 'other.example.com' })).status, 403);
});
