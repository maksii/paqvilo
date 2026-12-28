// @test-kind compatibility: Microsoft Graph documentation for user-list, user-get, advanced query parameters and error responses; the fixture's limits (what it does not have) are Paqvilo's own.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { DataStore, emptyState } from '../lib/data.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { ensureCertificate } from '../lib/dataverse-tls.mjs';

const APP = '33333333-3333-4333-8333-333333333333';
const SECRET_VARIABLE = 'PAQVILO_GRAPH_FIXTURE_SECRET';
const SECRET = 'invented-graph-fixture-secret';
const GRAPH = 'https://graph.microsoft.com';
const ALICE = '44444444-4444-4444-8444-444444444444';
const PEOPLE = [
  { domainname: 'alice@contoso.example', fullname: 'Alice Van Example', objectId: ALICE },
  { domainname: 'bob@contoso.example', fullname: "Bob O'Example" },
  { domainname: 'carol@contoso.example', fullname: 'Carol' },
];
process.env[SECRET_VARIABLE] = SECRET;

const settingsFor = (extra) =>
  dataverseSettings({
    users: PEOPLE,
    applications: [{ appId: APP, displayName: 'Invented client', secretEnvironmentVariable: SECRET_VARIABLE }],
    ...extra,
  });

async function start(extra, tls = null) {
  const store = await new DataStore({ state: emptyState() }).init();
  return startDataverseApi({ store, settings: settingsFor(extra), tls, log: () => {} });
}

let api;
let folder;
before(async () => {
  folder = await fs.mkdtemp(path.join(os.tmpdir(), 'paqvilo-graph-'));
  const { key, cert } = await ensureCertificate(path.join(folder, 'ca.pem'));
  api = await start({ graphUsers: true, tls: true }, { key, cert });
});
after(async () => {
  await api?.close();
  await fs.rm(folder, { recursive: true, force: true });
});

const token = async (server, scope) => {
  const res = await fetch(`${server.origin}/${server.tenantId}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: APP, client_secret: SECRET, scope }),
  });
  return (await res.json()).access_token;
};
const userToken = (audience, origin = api.origin) =>
  api.issueAccessToken({
    origin,
    appId: APP,
    audience,
    user: { azureactivedirectoryobjectid: ALICE, domainname: PEOPLE[0].domainname },
  });
let shared;
const appToken = async () => (shared ??= await token(api, `${GRAPH}/.default`));
const get = async (target, { bearer, headers = {}, method = 'GET', server = api } = {}) => {
  const authorization = bearer === null ? {} : { authorization: `Bearer ${bearer ?? (await appToken())}` };
  const res = await fetch(new URL(target, server.origin), { method, headers: { ...authorization, ...headers } });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : undefined };
};
const mails = (res) => res.body.value.map((user) => user.mail.split('@')[0]);
const filtered = async (filter, query = '') => {
  const res = await get(`/v1.0/users?$filter=${encodeURIComponent(filter)}${query}`);
  assert.equal(res.status, 200, res.body?.error?.message);
  return mails(res);
};

test('a user is read by id and by userPrincipalName with the default properties', async () => {
  for (const key of [ALICE, 'ALICE@contoso.example', encodeURIComponent('alice@contoso.example')]) {
    const res = await get(`/v1.0/users/${key}`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      '@odata.context': `${api.origin}/v1.0/$metadata#users/$entity`,
      businessPhones: [],
      displayName: 'Alice Van Example',
      givenName: 'Alice',
      jobTitle: null,
      mail: 'alice@contoso.example',
      mobilePhone: null,
      officeLocation: null,
      preferredLanguage: null,
      surname: 'Van Example',
      userPrincipalName: 'alice@contoso.example',
      id: ALICE,
    });
    assert.equal(res.headers.get('odata-version'), null);
  }
  const selected = await get(`/v1.0/users/${ALICE}?$select=displayName,Mail`);
  assert.deepEqual(selected.body, {
    '@odata.context': `${api.origin}/v1.0/$metadata#users(displayName,mail)/$entity`,
    displayName: 'Alice Van Example',
    mail: 'alice@contoso.example',
  });
});

test('users are filtered with eq, startswith and or', async () => {
  assert.deepEqual(await filtered("mail eq 'BOB@contoso.example'"), ['bob']);
  assert.deepEqual(await filtered(`id eq '${ALICE}'`), ['alice']);
  assert.deepEqual(await filtered("surname eq 'O''Example'"), ['bob']);
  assert.deepEqual(await filtered("startswith(displayName,'al') or startswith(givenName, 'Car')"), ['alice', 'carol']);
  assert.deepEqual(await filtered("(userPrincipalName eq 'carol@contoso.example') or (surname eq 'x')"), ['carol']);
  assert.deepEqual(await filtered("displayName eq 'Nobody'"), []);
});

test('$top pages with a nextLink, and $count needs ConsistencyLevel: eventual', async () => {
  const first = await get('/v1.0/users?$top=2&$count=true&$select=mail', { headers: { consistencylevel: 'eventual' } });
  assert.equal(first.body['@odata.count'], 3);
  assert.deepEqual(mails(first), ['alice', 'bob']);
  const next = await get(first.body['@odata.nextLink']);
  assert.deepEqual(mails(next), ['carol']);
  assert.equal(next.body['@odata.nextLink'], undefined);
  const uncounted = await get('/v1.0/users?$count=true');
  assert.equal(uncounted.body['@odata.count'], undefined);
  assert.equal(uncounted.body.value.length, 3);
});

test('/me answers the signed-in user of a delegated token only', async () => {
  const me = await get('/v1.0/me?$select=id', { bearer: userToken(GRAPH) });
  assert.equal(me.body.id, ALICE);
  const app = await get('/v1.0/me');
  assert.equal(app.status, 400);
  assert.equal(app.body.error.message, '/me request is only valid with delegated authentication flow.');
});

test('a token of either listener is taken', async () => {
  const res = await get('/v1.0/me', { bearer: userToken(GRAPH, api.tlsOrigin) });
  assert.equal(res.status, 200);
});

test('what the fixture does not have is a Graph error, never an empty result', async () => {
  const expected = [
    ['/v1.0/users/nobody@contoso.example', 404, 'Request_ResourceNotFound'],
    ['/v1.0/groups', 501, 'notImplemented'],
    ['/v1.0/users/' + ALICE + '/memberOf', 501, 'notImplemented'],
    ['/v1.0/users/$count', 501, 'notImplemented'],
    ['/v1.0/users/delta', 501, 'notImplemented'],
    ['/beta/users', 501, 'notImplemented'],
    ['/v1.0/users?$orderby=displayName', 501, 'notImplemented'],
    ['/v1.0/users?$search="displayName:al"', 501, 'notImplemented'],
    ['/v1.0/users?$select=accountEnabled', 501, 'notImplemented'],
    ["/v1.0/users?$filter=endswith(mail,'x')", 400, 'Request_UnsupportedQuery'],
    ["/v1.0/users?$filter=accountEnabled eq 'x'", 400, 'Request_UnsupportedQuery'],
    ["/v1.0/users?$filter=startswith(id,'4')", 400, 'Request_UnsupportedQuery'],
    ["/v1.0/users?$filter=mail eq 'a' and mail eq 'b'", 400, 'Request_UnsupportedQuery'],
    ['/v1.0/users?$filter=', 400, 'Request_UnsupportedQuery'],
    ['/v1.0/users?$top=1000', 400, 'BadRequest'],
    ['/v1.0/users?$count=yes', 400, 'BadRequest'],
  ];
  for (const [target, status, code] of expected) {
    const res = await get(target);
    assert.equal(res.status, status, target);
    assert.equal(res.body.error.code, code, target);
    assert.ok(res.body.error.message, target);
    assert.equal(res.body.value, undefined, target);
    assert.equal(res.body.error.innerError['request-id'], res.headers.get('request-id'), target);
  }
  const write = await get('/v1.0/users', { method: 'POST' });
  assert.equal(write.status, 501);
});

// @test-kind security: the Graph fixture takes only a valid token of this authority for Graph, and a Graph token opens nothing else.
test('tokens for Graph and for Dataverse do not open each other', async () => {
  for (const [bearer, message] of [
    [null, 'Access token is empty.'],
    [await token(api, `${api.origin}/.default`), 'Access token validation failure. Invalid audience.'],
    ['not.a.token', 'Access token validation failure.'],
    [`${(await appToken()).slice(0, -8)}AAAAAAAA`, 'Access token validation failure.'],
    [userToken(GRAPH, 'https://login.example.test'), 'Access token validation failure.'],
  ]) {
    const res = await get('/v1.0/users', { bearer });
    assert.equal(res.status, 401, message);
    assert.equal(res.body.error.code, 'InvalidAuthenticationToken');
    assert.equal(res.body.error.message, message);
    assert.equal(res.headers.get('www-authenticate'), 'Bearer');
  }
  const webApi = await get('/api/data/v9.2/WhoAmI', { bearer: await appToken() });
  assert.equal(webApi.status, 401);
});

// @test-kind contract: the fixture is off unless dataverse.graphUsers is true, and then the listener answers as before.
test('the fixture is off by default', async () => {
  const off = await start({});
  try {
    const res = await get('/v1.0/users', { server: off });
    assert.equal(res.status, 404);
    assert.equal(res.body.error.innerError, undefined);
    assert.equal(await token(off, `${GRAPH}/.default`), undefined);
  } finally {
    await off.close();
  }
  assert.equal(dataverseSettings({}).graphUsers, undefined);
  assert.throws(() => dataverseSettings({ graphUsers: 'yes' }), /dataverse\.graphUsers must be true or false/);
  assert.throws(() => dataverseSettings({ graphUser: true }), /Unknown dataverse key 'graphUser'/);
});
