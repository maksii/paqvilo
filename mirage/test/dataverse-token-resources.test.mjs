// @test-kind compatibility: Microsoft identity platform documentation, "Refresh the access token" (authorization code flow: a refresh token serves every resource, the first of several counts, id tokens need openid), "Redeem a code" (scope names the resource) and the v1.0 code grant flow (resource).
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { DataStore, emptyState } from '../lib/data.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { createAuthority, hashSecret, newClientSecret } from '../lib/dataverse-auth.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';

const ORIGIN = 'https://127.0.0.1:9443';
const TENANT = '7e1a2b3c-4d5e-4f60-8a71-92b3c4d5e6f7';
const APP = '5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d';
const API = '6b7c8d9e-0f1a-4b2c-9d3e-4f5a6b7c8d9e';
const OID = '0f1e2d3c-4b5a-4968-8778-6a5b4c3d2e1f';
const GRAPH = 'https://graph.microsoft.com';
const REDIRECT = 'https://app.example.test/callback';
const SECRET = newClientSecret();
const SECRET_RECORD = hashSecret(SECRET);
const KEYS = generateKeyPairSync('rsa', { modulusLength: 2048 });
const USER = {
  systemuserid: '2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f',
  azureactivedirectoryobjectid: OID,
  fullname: 'Alice Example',
  domainname: 'alice@example.test',
  isdisabled: false,
};
const users = {
  byObjectId: (oid) => (oid === OID ? USER : null),
  byDomainName: (name) => (name === USER.domainname ? USER : null),
  list: () => [USER],
  verifyPassword: (_row, password) => password === 'invented-password-1',
};
const SIGN_IN = `${ORIGIN}/user_impersonation openid profile offline_access`;

function fixture({ graph = false } = {}) {
  const applications = [
    { appId: APP, displayName: 'Invented client', secrets: [{ ...SECRET_RECORD }], redirectUris: [REDIRECT] },
    { appId: API, displayName: 'Invented API', secrets: [], redirectUris: [] },
  ];
  return createAuthority({
    tenantId: TENANT,
    applications: () => applications,
    users,
    signingKey: KEYS,
    graphEnabled: () => graph,
  });
}

const claimsOf = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
const token = (auth, form, version = 'v2.0') =>
  auth.handleToken({
    origin: ORIGIN,
    tenantSegment: TENANT,
    version,
    form: { client_id: APP, client_secret: SECRET, ...form },
  });
const refresh = (auth, refreshToken, extra = {}, version) =>
  token(auth, { grant_type: 'refresh_token', refresh_token: refreshToken, ...extra }, version);
const password = (auth, extra = { scope: SIGN_IN }, version) =>
  token(
    auth,
    { grant_type: 'password', username: USER.domainname, password: 'invented-password-1', ...extra },
    version,
  );
const signIn = (auth) => password(auth).body.refresh_token;
const granted = (res) => {
  assert.equal(res.status, 200, res.body.error_description);
  return claimsOf(res.body.access_token);
};
const refused = (res, code, error) => {
  assert.equal(res.status, 400);
  assert.deepEqual(res.body.error_codes, [code]);
  if (error) assert.equal(res.body.error, error);
  assert.equal(res.body.access_token, undefined);
};

const authorize = (auth, scope, { version = 'v2.0', fields = {} } = {}) => {
  const verifier = 'v'.repeat(64);
  const res = auth.handleAuthorize({
    origin: ORIGIN,
    tenantSegment: TENANT,
    method: 'POST',
    version,
    url: new URL(`${ORIGIN}/${TENANT}/oauth2/authorize`),
    form: {
      client_id: APP,
      response_type: 'code',
      redirect_uri: REDIRECT,
      ...(scope === undefined ? {} : { scope }),
      ...fields,
      oid: OID,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    },
  });
  if (res.status !== 302) return { page: res };
  const code = new URL(res.headers.location).searchParams.get('code');
  return {
    redeem: (extra = {}, version) =>
      token(
        auth,
        { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: verifier, ...extra },
        version,
      ),
  };
};

test('one refresh token serves two resources in turn, each answer for the resource it names', () => {
  const auth = fixture();
  let current = signIn(auth);
  for (const [scope, audience, permissions] of [
    [`api://${API}/access_as_user openid profile offline_access`, `api://${API}`, 'access_as_user'],
    [`${ORIGIN}/.default openid profile offline_access`, ORIGIN, 'user_impersonation'],
    [`api://${API}/.default`, `api://${API}`, 'user_impersonation'],
  ]) {
    const res = refresh(auth, current, { scope });
    const claims = granted(res);
    assert.equal(claims.aud, audience);
    assert.equal(claims.scp, permissions);
    assert.equal(res.body.scope, scope);
    assert.equal(res.body.id_token !== undefined, scope.includes('openid'));
    current = res.body.refresh_token;
  }
  // No scope, or only OpenID Connect scopes: the sign-in's, also after the token was used for another resource.
  for (const extra of [{}, { scope: 'openid profile offline_access' }]) {
    const res = refresh(auth, current, extra);
    assert.equal(granted(res).aud, ORIGIN);
    assert.equal(res.body.scope, SIGN_IN);
    assert.ok(res.body.id_token);
    current = res.body.refresh_token;
  }
});

test('a refresh for an unknown resource answers invalid_scope (AADSTS70011) and leaves the refresh token usable', () => {
  const auth = fixture();
  const current = signIn(auth);
  for (const scope of ['https://other.example.test/.default', `${GRAPH}/.default`, 'User.Read openid'])
    refused(refresh(auth, current, { scope }), 70011, 'invalid_scope');
  assert.equal(granted(refresh(auth, current)).aud, ORIGIN);
});

test('a refresh naming several resources counts for the first one', () => {
  const auth = fixture();
  const res = refresh(auth, signIn(auth), {
    scope: `openid api://${API}/access_as_user ${ORIGIN}/user_impersonation email`,
  });
  assert.equal(granted(res).aud, `api://${API}`);
  assert.equal(res.body.scope, `openid api://${API}/access_as_user email`);
});

test('the v1 token endpoint refreshes for its resource parameter and ignores scope', () => {
  const auth = fixture();
  const current = signIn(auth);
  refused(refresh(auth, current, { resource: 'https://other.example.test' }, 'v1.0'), 500011, 'invalid_resource');
  const other = refresh(auth, current, { resource: `api://${API}` }, 'v1.0');
  assert.equal(granted(other).aud, `api://${API}`);
  assert.equal(other.body.resource, `api://${API}`);
  const same = refresh(auth, other.body.refresh_token, { scope: `api://${API}/.default` }, 'v1.0');
  assert.equal(granted(same).aud, ORIGIN);
});

test('a code is redeemed for the resource the token request names, and the refresh token keeps the sign-in', () => {
  const auth = fixture();
  const other = authorize(auth, SIGN_IN).redeem({ scope: `api://${API}/access_as_user` });
  assert.equal(granted(other).aud, `api://${API}`);
  assert.ok(other.body.id_token, 'the sign-in asked for openid');
  assert.equal(granted(refresh(auth, other.body.refresh_token)).aud, ORIGIN);

  const unnamed = authorize(auth, SIGN_IN).redeem();
  assert.equal(granted(unnamed).aud, ORIGIN);
  assert.equal(unnamed.body.scope, SIGN_IN);

  refused(authorize(auth, SIGN_IN).redeem({ scope: 'https://other.example.test/.default' }), 70011);
  const v1 = authorize(auth, SIGN_IN).redeem({ resource: `api://${API}` }, 'v1.0');
  assert.equal(granted(v1).aud, `api://${API}`);
});

test('the v1 password and on-behalf-of requests name their resource with resource', () => {
  const auth = fixture();
  assert.equal(granted(password(auth, { resource: ORIGIN }, 'v1.0')).aud, ORIGIN);
  refused(password(auth, { resource: 'https://other.example.test' }, 'v1.0'), 500011);
  const assertion = password(auth, { scope: `api://${APP}/access_as_user` }).body.access_token;
  const obo = token(
    auth,
    {
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      requested_token_use: 'on_behalf_of',
      assertion,
      resource: `api://${API}`,
    },
    'v1.0',
  );
  assert.equal(granted(obo).aud, `api://${API}`);
});

test('email is an OpenID Connect scope, as discovery lists it', () => {
  const auth = fixture();
  const res = authorize(auth, `openid email profile ${ORIGIN}/.default`).redeem();
  assert.equal(granted(res).aud, ORIGIN);
});

// @test-kind compatibility: Learn "Refresh tokens in the Microsoft identity platform": a used refresh token is not revoked, so two resources can be asked with it at the same time.
test('one refresh token serves two requests for two resources made at the same time', () => {
  const auth = fixture();
  const current = signIn(auth);
  const api = refresh(auth, current, { scope: `api://${API}/.default` });
  const environment = refresh(auth, current, { scope: `${ORIGIN}/.default` });
  assert.equal(granted(api).aud, `api://${API}`);
  assert.equal(granted(environment).aud, ORIGIN);
});

// @test-kind compatibility: Learn, authorization code flow, "Request an authorization code": the scope of the authorization request can cover several resources; the code is redeemed for one.
test('a sign-in that consents to two resources redeems its code for the first one or the one asked for', () => {
  const auth = fixture();
  const consent = `openid profile offline_access api://${API}/access_as_user ${ORIGIN}/user_impersonation`;
  const unnamed = authorize(auth, consent).redeem();
  assert.equal(granted(unnamed).aud, `api://${API}`);
  assert.equal(granted(unnamed).scp, 'access_as_user');
  assert.equal(unnamed.body.scope, `openid profile offline_access api://${API}/access_as_user`);
  assert.ok(unnamed.body.id_token);
  assert.equal(granted(refresh(auth, unnamed.body.refresh_token)).aud, `api://${API}`);
  assert.equal(granted(authorize(auth, consent).redeem({ scope: `${ORIGIN}/.default` })).aud, ORIGIN);
  // A redemption names one resource.
  refused(authorize(auth, consent).redeem({ scope: consent }), 70011);
  for (const unknown of [`${consent} https://other.example.test/.default`, `${consent} ${GRAPH}/User.Read`]) {
    const { page } = authorize(auth, unknown);
    assert.equal(page.status, 400);
    assert.match(page.body, /AADSTS70011/);
  }
  const withGraph = fixture({ graph: true });
  assert.equal(granted(authorize(withGraph, `${consent} ${GRAPH}/User.Read`).redeem()).aud, `api://${API}`);
});

// @test-kind compatibility: Learn, v1.0 code grant flow: the authorization request names its resource with resource, scope is ignored, and resource in both requests must match.
test('the v1 authorization request names its resource with resource', () => {
  const auth = fixture();
  const signInFor = (fields) => authorize(auth, undefined, { version: 'v1.0', fields });
  const res = signInFor({ resource: `api://${API}` }).redeem({}, 'v1.0');
  assert.equal(granted(res).aud, `api://${API}`);
  assert.equal(res.body.resource, `api://${API}`);
  assert.ok(res.body.id_token);
  assert.equal(granted(refresh(auth, res.body.refresh_token, {}, 'v1.0')).aud, `api://${API}`);
  const ignored = authorize(auth, 'https://other.example.test/.default', {
    version: 'v1.0',
    fields: { resource: ORIGIN },
  });
  assert.equal(granted(ignored.redeem({ resource: ORIGIN }, 'v1.0')).aud, ORIGIN);
  refused(signInFor({ resource: ORIGIN }).redeem({ resource: `api://${API}` }, 'v1.0'), 9002313);
  const unknown = signInFor({ resource: 'https://other.example.test' }).page;
  assert.equal(unknown.status, 400);
  assert.match(unknown.body, /AADSTS500011/);
  // The v2 endpoint has no resource parameter.
  assert.equal(authorize(auth, undefined, { fields: { resource: ORIGIN } }).page.status, 400);
});

// @test-kind compatibility: Learn, v1.0 code grant flow: the authorization endpoint takes resource.
test('the listener takes resource on /oauth2/authorize, through its account picker', async () => {
  const store = await new DataStore({ state: emptyState() }).init();
  const settings = dataverseSettings({
    users: [{ domainname: 'alice@contoso.example', fullname: 'Alice Example' }],
    applications: [
      { appId: APP, displayName: 'Invented client', publicClient: true, redirectUris: ['http://localhost'] },
    ],
  });
  const api = await startDataverseApi({ store, settings, log: () => {} });
  try {
    const query = new URLSearchParams({
      client_id: APP,
      response_type: 'code',
      redirect_uri: 'http://localhost',
      resource: api.origin,
      code_challenge: 'c'.repeat(43),
    });
    const url = `${api.origin}/${api.tenantId}/oauth2/authorize?${query}`;
    const picker = await fetch(url);
    assert.equal(picker.status, 200);
    assert.match(await picker.text(), /name="resource"/);
    const posted = await fetch(url, {
      method: 'POST',
      redirect: 'manual',
      body: new URLSearchParams({ oid: settings.users[0].objectId }),
    });
    assert.equal(posted.status, 302);
    assert.ok(new URL(posted.headers.get('location')).searchParams.get('code'));
  } finally {
    await api.close();
  }
});

// @test-kind compatibility: Learn, "Scopes and permissions" (https://learn.microsoft.com/entra/identity-platform/scopes-oidc#openid-connect-scopes) and "UserInfo endpoint": OpenID scopes alone give an ID token and a token for the UserInfo endpoint, which Microsoft Graph hosts. The claims of that access token are not recorded.
test('a sign-in with only OpenID scopes gives an id token and an access token that Dataverse refuses', () => {
  const scope = 'openid profile email offline_access';
  for (const graph of [false, true]) {
    const auth = fixture({ graph });
    const device = auth.handleDeviceCode({
      origin: ORIGIN,
      tenantSegment: TENANT,
      form: { client_id: APP, scope },
    });
    assert.equal(device.status, 200, device.body.error_description);
    auth.handleDeviceVerification({
      origin: ORIGIN,
      url: new URL(`${ORIGIN}/common/oauth2/deviceauth`),
      method: 'POST',
      form: { otc: device.body.user_code, oid: OID },
    });
    for (const [path, res] of Object.entries({
      code: authorize(auth, scope).redeem(),
      'code with scope': authorize(auth, scope).redeem({ scope }),
      device: token(auth, {
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: device.body.device_code,
      }),
      password: password(auth, { scope }),
    })) {
      const claims = granted(res);
      assert.deepEqual([claims.aud, claims.scp], [GRAPH, 'openid profile email'], path);
      assert.equal(res.body.scope, scope, path);
      assert.equal(claimsOf(res.body.id_token).preferred_username, USER.domainname, path);
      const verdict = auth.verifyBearer(`Bearer ${res.body.access_token}`, { origin: ORIGIN });
      assert.deepEqual(verdict, { ok: false, reason: 'audience' }, path);
      // The client's next step: the refresh token of the sign-in gives the Dataverse token.
      assert.equal(granted(refresh(auth, res.body.refresh_token, { scope: `${ORIGIN}/.default` })).aud, ORIGIN, path);
      assert.equal(granted(refresh(auth, res.body.refresh_token)).aud, GRAPH, path);
    }
    assert.equal(authorize(auth, 'profile').redeem().body.id_token, undefined, 'an id token needs openid');
    // An application signs no user in, and an empty scope names nothing.
    refused(token(auth, { grant_type: 'client_credentials', scope: 'openid' }), 70011);
    assert.equal(authorize(auth, ' ').page.status, 400);
  }
});

// Every way to a token, asked for Microsoft Graph.
function graphRequests(auth) {
  const signedIn = signIn(auth);
  const assertion = password(auth, { scope: `api://${APP}/access_as_user` }).body.access_token;
  const obo = { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', requested_token_use: 'on_behalf_of' };
  return {
    code: () => authorize(auth, `openid ${ORIGIN}/.default`).redeem({ scope: `${GRAPH}/User.Read` }),
    refresh: () => refresh(auth, signedIn, { scope: `${GRAPH}/.default openid` }),
    'refresh v1': () => refresh(auth, signIn(auth), { resource: GRAPH }, 'v1.0'),
    'client credentials': () => token(auth, { grant_type: 'client_credentials', scope: `${GRAPH}/.default` }),
    'client credentials v1': () => token(auth, { grant_type: 'client_credentials', resource: GRAPH }, 'v1.0'),
    'on behalf of': () => token(auth, { ...obo, assertion, scope: `${GRAPH}/.default` }),
    password: () => password(auth, { scope: 'User.Read' }),
  };
}

// @test-kind contract: the Graph resource exists only while dataverse.graphUsers is on; off is the default.
test('without the Graph fixture no grant issues a token for Graph', () => {
  const auth = fixture();
  for (const [path, request] of Object.entries(graphRequests(auth))) {
    const res = request();
    assert.equal(res.status, 400, path);
    assert.ok([70011, 500011].includes(res.body.error_codes[0]), path);
  }
  for (const scope of [`${GRAPH}/User.Read`, 'User.Read']) assert.equal(authorize(auth, scope).page.status, 400);
  const device = auth.handleDeviceCode({
    origin: ORIGIN,
    tenantSegment: TENANT,
    form: { client_id: APP, scope: `${GRAPH}/User.Read` },
  });
  assert.deepEqual(device.body.error_codes, [70011]);
  assert.equal(auth.issueManagedIdentityToken({ origin: ORIGIN, clientId: APP, resource: GRAPH }), null);
});

// @test-kind contract: with dataverse.graphUsers on, every grant and the authorization request take the Graph resource.
test('with the Graph fixture every grant issues a token for Graph', () => {
  const auth = fixture({ graph: true });
  for (const [path, request] of Object.entries(graphRequests(auth))) {
    const claims = granted(request());
    assert.equal(claims.aud, GRAPH, path);
    if (claims.idtyp === 'user') assert.equal(claims.scp, 'User.Read', path);
  }
  const bare = authorize(auth, 'openid User.Read User.ReadBasic.All').redeem();
  assert.equal(granted(bare).scp, 'User.Read User.ReadBasic.All');
  assert.equal(
    claimsOf(auth.issueManagedIdentityToken({ origin: ORIGIN, clientId: APP, resource: GRAPH }).access_token).aud,
    GRAPH,
  );
});
