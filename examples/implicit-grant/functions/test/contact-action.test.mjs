// @test-kind security: verify the contact decision requires a signed portal identity and active Dataverse entitlement.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { SignJWT } from 'jose';
import { createContactAction } from '../src/contact-action.mjs';

const PORTAL_ORIGIN = 'https://portal.test';
const DATAVERSE_ORIGIN = 'http://127.0.0.1:8789';
const CLIENT = 'demo-guide';
const TENANT = '30000000-0000-4000-8000-000000000001';
const APP = '30000000-0000-4000-8000-000000000002';
const CONTACT = '300000ab-0000-4000-8000-000000000003';
const OTHER_CONTACT = '30000000-0000-4000-8000-000000000004';
const NONCE = 'xbcdefghiJ1234567890';
const SECRET = 'test-only-app-secret';
const ACCESS_TOKEN = 'test-only-dataverse-access-token';
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const attacker = generateKeyPairSync('rsa', { modulusLength: 2048 });

function token(overrides = {}, key = keys.privateKey, alg = 'RS256', protectedHeader = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: new URL(PORTAL_ORIGIN).host,
    sub: CONTACT,
    aud: CLIENT,
    appid: CLIENT,
    iat: now,
    nbf: now,
    exp: now + 60,
    nonce: NONCE,
    ...overrides,
  })
    .setProtectedHeader({ typ: 'JWT', alg, ...protectedHeader })
    .sign(key);
}

function fixture({ pemType = 'spki', env = {}, publicKey, grant, contact } = {}) {
  const calls = [];
  const logs = [];
  const responses = {
    publicKey: publicKey ?? (() => new Response(keys.publicKey.export({ type: pemType, format: 'pem' }))),
    grant: grant ?? (() => Response.json({ access_token: ACCESS_TOKEN, token_type: 'Bearer', expires_in: 3600 })),
    contact: contact ?? (() => Response.json({ contactid: CONTACT, statecode: 0, pqdemo_allowaction: true })),
  };
  const handler = createContactAction(
    {
      PORTAL_ORIGIN,
      PORTAL_CLIENT_ID: CLIENT,
      DATAVERSE_ORIGIN,
      DATAVERSE_AUTHORITY_ORIGIN: DATAVERSE_ORIGIN,
      DATAVERSE_TENANT_ID: TENANT,
      DATAVERSE_CLIENT_ID: APP,
      DATAVERSE_CLIENT_SECRET: SECRET,
      ...env,
    },
    async (url, options) => {
      let endpoint;
      if (url.href === `${PORTAL_ORIGIN}/_services/auth/publickey`) endpoint = 'publicKey';
      if (url.href === `${DATAVERSE_ORIGIN}/${TENANT}/oauth2/v2.0/token`) endpoint = 'grant';
      if (url.href.startsWith(`${DATAVERSE_ORIGIN}/MSI/token?`)) endpoint = 'grant';
      if (url.href.startsWith(`${DATAVERSE_ORIGIN}/api/data/v9.2/contacts(`)) endpoint = 'contact';
      if (!endpoint) assert.fail(`Unexpected URL ${url}`);
      calls.push({ endpoint, url, options });
      return responses[endpoint]();
    },
  );
  const request = (
    jwt,
    { origin = PORTAL_ORIGIN, payload = { action: 'open-guide', nonce: NONCE }, ...headers } = {},
  ) => {
    const req = new Request('http://127.0.0.1:7071/api/contact-action', {
      method: 'POST',
      headers: {
        ...(origin && { Origin: origin }),
        ...(jwt && { Authorization: `Bearer ${jwt}` }),
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(payload),
    });
    return handler(req, { log: (line) => logs.push(line) });
  };
  const preflight = (origin, method) => {
    const req = new Request('http://127.0.0.1:7071/api/contact-action', {
      method: 'OPTIONS',
      headers: { Origin: origin, 'Access-Control-Request-Method': method },
    });
    return handler(req, { log: (line) => logs.push(line) });
  };
  return { calls, logs, request, preflight };
}

test('a signed contact gets the guide and the native API receives only an application credential and selected columns', async () => {
  const { calls, logs, request } = fixture();
  const jwt = await token({ sub: CONTACT.toUpperCase() });
  const response = await request(jwt, { payload: { action: 'open-guide', nonce: NONCE, contactId: OTHER_CONTACT } });
  const { correlationId } = response.jsonBody;
  assert.equal(response.status, 200);
  assert.equal(response.headers['Cache-Control'], 'no-store');
  assert.equal(response.headers['Access-Control-Allow-Origin'], PORTAL_ORIGIN);
  assert.equal(response.jsonBody.guide.title, 'Secure access guide');
  assert.equal(response.jsonBody.decision, 'allowed');
  assert.deepEqual(
    calls.map(({ endpoint }) => endpoint),
    ['publicKey', 'grant', 'contact'],
  );
  assert.ok(calls.every(({ options }) => options.redirect === 'error'));
  const [, grant, contact] = calls;
  assert.deepEqual(Object.fromEntries(grant.options.body), {
    grant_type: 'client_credentials',
    client_id: APP,
    client_secret: SECRET,
    scope: `${DATAVERSE_ORIGIN}/.default`,
  });
  assert.equal(contact.url.pathname, `/api/data/v9.2/contacts(${CONTACT})`);
  assert.equal(contact.url.searchParams.get('$select'), 'contactid,statecode,pqdemo_allowaction');
  assert.equal(contact.options.headers.Authorization, `Bearer ${ACCESS_TOKEN}`);
  assert.deepEqual(logs.map(JSON.parse), [{ event: 'contact_action', status: 200, code: 'allowed', correlationId }]);
  await request(jwt);
  assert.deepEqual(
    calls.slice(3).map(({ endpoint }) => endpoint),
    ['publicKey', 'contact'],
  );
});

test('accepts the RSA PUBLIC KEY encoding and a case-insensitive DNS issuer as in the Microsoft consumer', async () => {
  const { request } = fixture({ pemType: 'pkcs1' });
  const response = await request(await token({ iss: 'PORTAL.TEST' }), { origin: '' });
  assert.equal(response.status, 200);
  assert.equal(response.headers['Access-Control-Allow-Origin'], undefined);
});

test('binds the live Power Pages protected-header nonce to the request and rejects conflicting signed values', async () => {
  const { request, calls } = fixture();
  const sign = (claim, nonce) => token({ nonce: claim }, keys.privateKey, 'RS256', { nonce });
  assert.equal((await request(await sign(undefined, NONCE))).status, 200);
  assert.equal((await request(await sign(NONCE, NONCE))).status, 200);
  const checksBefore = calls.filter(({ endpoint }) => endpoint === 'contact').length;
  const other = 'another-nonce-value1';
  const mismatched = await sign(undefined, other);
  const [, payload, signature] = mismatched.split('.');
  const replacedHeader = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'RS256', nonce: NONCE })).toString('base64url');
  const tampered = `${replacedHeader}.${payload}.${signature}`;
  for (const jwt of [mismatched, await sign(other, NONCE), await sign(NONCE, other), tampered]) {
    const response = await request(jwt);
    assert.equal(response.status, 401);
    assert.equal(response.jsonBody.code, 'invalid_token');
  }
  assert.equal(calls.filter(({ endpoint }) => endpoint === 'contact').length, checksBefore);
});

test('a pinned public key works without discovery and never falls back to the live key endpoint', async () => {
  const publicPem = keys.publicKey.export({ type: 'spki', format: 'pem' });
  const privatePem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const { calls, request } = fixture({ env: { PORTAL_PUBLIC_KEY_PEM: publicPem } });
  assert.equal((await request(await token())).status, 200);
  assert.equal((await request(await token({}, attacker.privateKey))).status, 401);
  assert.deepEqual(
    calls.map(({ endpoint }) => endpoint),
    ['grant', 'contact'],
  );

  const jwt = await token();
  for (const pem of ['', privatePem, publicPem + privatePem]) {
    const { calls, request, logs } = fixture({ env: { PORTAL_PUBLIC_KEY_PEM: pem } });
    const response = await request(jwt);
    assert.equal(response.status, 503);
    assert.equal(response.jsonBody.code, 'configuration_error');
    const logged = JSON.parse(logs[0]);
    assert.equal(logged.setting, 'PORTAL_PUBLIC_KEY_PEM');
    assert.ok(!logs[0].includes('PRIVATE KEY'));
    assert.deepEqual(calls, []);
  }
});

test('gets app-only Dataverse tokens using the Azure Functions managed identity endpoint without a client secret', async () => {
  const identityHeader = 'internal-test-identity-header';
  for (const identity of ['system', APP]) {
    const { request, calls, logs } = fixture({
      env: {
        DATAVERSE_MANAGED_IDENTITY: identity,
        DATAVERSE_CLIENT_SECRET: undefined,
        DATAVERSE_CLIENT_ID: undefined,
        DATAVERSE_TENANT_ID: undefined,
        DATAVERSE_AUTHORITY_ORIGIN: undefined,
        IDENTITY_ENDPOINT: `${DATAVERSE_ORIGIN}/MSI/token`,
        IDENTITY_HEADER: identityHeader,
      },
      grant: () =>
        Response.json({
          access_token: ACCESS_TOKEN,
          expires_on: String(Math.floor(Date.now() / 1000) + 3600),
          resource: DATAVERSE_ORIGIN,
          token_type: 'Bearer',
          client_id: APP,
        }),
    });
    const jwt = await token();
    assert.equal((await request(jwt)).status, 200);
    assert.equal((await request(jwt)).status, 200);
    const [, grant, contact] = calls;
    assert.equal(grant.url.pathname, '/MSI/token');
    assert.equal(grant.url.searchParams.get('api-version'), '2019-08-01');
    assert.equal(grant.url.searchParams.get('resource'), DATAVERSE_ORIGIN);
    assert.equal(grant.url.searchParams.get('client_id'), identity === 'system' ? null : identity);
    assert.equal(grant.options.headers['X-IDENTITY-HEADER'], identityHeader);
    assert.equal(grant.options.body, undefined);
    assert.equal(contact.options.headers.Authorization, `Bearer ${ACCESS_TOKEN}`);
    assert.equal(calls.filter(({ endpoint }) => endpoint === 'grant').length, 1);
    assert.ok(!logs.join('').includes(identityHeader));
  }
});

test('rejects tokens outside the issuer, audience, app ID, nonce, validity, or subject contract before querying Dataverse', async () => {
  const { calls, request } = fixture();
  const now = Math.floor(Date.now() / 1000);
  const rejected = [
    [await token({ iss: 'another-portal.test' }), 'issuer'],
    [await token({ iss: 'https://portal.test' }), 'issuer URL'],
    [await token({ aud: 'another-client' }), 'audience'],
    [await token({ aud: [CLIENT, 'another-client'] }), 'multiple audiences'],
    [await token({ appid: 'another-client' }), 'application'],
    [await token({ nonce: undefined }), 'required nonce'],
    [await token({ nonce: 'another-nonce' }), 'nonce'],
    [await token({ exp: undefined }), 'missing expiry'],
    [await token({ exp: now - 60, nbf: now - 120 }), 'expired'],
    [await token({ nbf: now + 120 }), 'not before'],
    [
      await token({ sub: 'not-a-contact-guid', lp_sdes: JSON.stringify([{ info: { customerId: CONTACT } }]) }),
      'subject',
    ],
    [await token({}, attacker.privateKey), 'signature'],
    [await token({}, keys.privateKey, 'RS384'), 'algorithm'],
    ['aaa.bbb.ccc', 'malformed token'],
  ];
  for (const [jwt, reason] of rejected) {
    const response = await request(jwt);
    assert.equal(response.status, 401, reason);
    assert.equal(response.jsonBody.code, 'invalid_token', reason);
    assert.equal(response.headers['WWW-Authenticate'], 'Bearer error="invalid_token"', reason);
  }
  assert.deepEqual(new Set(calls.map(({ endpoint }) => endpoint)), new Set(['publicKey']));
});

test('only an exact origin can use CORS, and malformed action requests never reach an upstream service', async () => {
  const { calls, request, preflight } = fixture();
  const allowed = await preflight(PORTAL_ORIGIN, 'POST');
  assert.deepEqual(allowed, {
    status: 204,
    headers: {
      'Cache-Control': 'no-store',
      Vary: 'Origin',
      'Access-Control-Allow-Origin': PORTAL_ORIGIN,
      'Access-Control-Allow-Methods': 'POST',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    },
  });
  const jwt = await token();
  for (const origin of ['https://portal.test:9000', 'https://portal.test.example.org', 'null']) {
    for (const response of [await preflight(origin, 'POST'), await request(jwt, { origin })]) {
      assert.equal(response.status, 403);
      assert.equal(response.jsonBody.code, 'origin_denied');
      assert.equal(response.headers['Access-Control-Allow-Origin'], undefined);
    }
  }
  assert.equal((await preflight(PORTAL_ORIGIN, 'GET')).status, 400);
  assert.equal((await request()).status, 401);
  for (const payload of [
    { action: 'unknown', nonce: NONCE },
    { action: 'open-guide', nonce: 'short' },
    'x'.repeat(4096),
  ]) {
    assert.equal((await request(jwt, { payload })).status, 400);
  }
  assert.deepEqual(calls, []);
});

test('reads the current entitlement for every action and denies inactive, missing, and unentitled contacts', async () => {
  const jwt = await token();
  const cases = [
    Response.json({ contactid: CONTACT, statecode: 1, pqdemo_allowaction: true }),
    Response.json({ contactid: CONTACT, statecode: 0, pqdemo_allowaction: false }),
    Response.json({ contactid: CONTACT, statecode: 0, pqdemo_allowaction: 'true' }),
    Response.json({ contactid: CONTACT, statecode: 0 }),
    Response.json({ error: { message: 'Contact not found' } }, { status: 404 }),
  ];
  const { request, calls } = fixture({ contact: () => cases.shift() });
  const count = cases.length;
  for (let index = 0; index < count; index++) {
    const response = await request(jwt);
    assert.equal(response.status, 403);
    assert.deepEqual(response.jsonBody, {
      action: 'open-guide',
      decision: 'denied',
      correlationId: response.jsonBody.correlationId,
    });
  }
  assert.equal(calls.filter(({ endpoint }) => endpoint === 'contact').length, count);
  assert.equal(calls.filter(({ endpoint }) => endpoint === 'grant').length, 1);
});

test('fails closed on invalid configuration and dependency errors without logging credentials or data', async () => {
  const jwt = await token();
  const badAuthority = fixture({ env: { DATAVERSE_AUTHORITY_ORIGIN: 'http://127.0.0.1:8080' } });
  const configurationError = await badAuthority.request(jwt);
  assert.equal(configurationError.status, 503);
  assert.equal(JSON.parse(badAuthority.logs[0]).setting, 'DATAVERSE_AUTHORITY_ORIGIN');
  assert.deepEqual(badAuthority.calls, []);

  const invalidKey = fixture({ publicKey: () => new Response('Unexpected public key') });
  const deniedGrant = fixture({ grant: () => Response.json({ error_description: SECRET }, { status: 401 }) });
  const wrongContact = fixture({
    contact: () => Response.json({ contactid: OTHER_CONTACT, statecode: 0, pqdemo_allowaction: true }),
  });
  const deniedRead = fixture({ contact: () => Response.json({ error: { message: ACCESS_TOKEN } }, { status: 403 }) });
  for (const [sample, service] of [
    [invalidKey, 'portal_public_key'],
    [deniedGrant, 'dataverse_token'],
    [wrongContact, 'dataverse_contact'],
    [deniedRead, 'dataverse_contact'],
  ]) {
    const response = await sample.request(jwt);
    assert.equal(response.status, 502);
    assert.equal(response.jsonBody.code, 'dependency_unavailable');
    assert.equal(JSON.parse(sample.logs[0]).service, service);
    for (const secret of [jwt, SECRET, ACCESS_TOKEN, CONTACT, OTHER_CONTACT]) {
      assert.ok(!sample.logs[0].includes(secret));
      assert.ok(!JSON.stringify(response).includes(secret));
    }
  }
});
