// @test-kind security: verify the contact decision requires a signed portal identity and active Dataverse entitlement.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { SignJWT } from 'jose';
import { createContactAction, registerPortalFunctions } from '../src/contact-action.mjs';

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

function registered(env, fetcher) {
  const routes = new Map();
  registerPortalFunctions({ http: (name, options) => routes.set(options.route, { name, ...options }) }, env, fetcher);
  return routes;
}

const portalSettings = { PORTAL_ORIGIN, PORTAL_CLIENT_ID: CLIENT };

test('the portal-only deployment registers verification without the Dataverse guide endpoint', () => {
  assert.equal(registered({}).size, 0);
  for (const env of [portalSettings, { ...portalSettings, DATAVERSE_ORIGIN }]) {
    const routes = registered(env);
    assert.deepEqual([...routes.keys()], ['verify-token']);
    const route = routes.get('verify-token');
    assert.deepEqual(route.methods, ['POST', 'OPTIONS']);
    assert.equal(route.name, 'verifyToken');
    assert.equal(route.authLevel, 'anonymous');
  }
  for (const credentials of [
    { DATAVERSE_MANAGED_IDENTITY: 'system' },
    { DATAVERSE_TENANT_ID: TENANT, DATAVERSE_CLIENT_ID: APP, DATAVERSE_CLIENT_SECRET: SECRET },
  ]) {
    const routes = registered({ ...portalSettings, DATAVERSE_ORIGIN, ...credentials });
    assert.equal(routes.get('contact-action').name, 'contactAction');
    assert.equal(routes.has('verify-token'), true);
  }
});

function verification(env = {}) {
  const calls = [];
  const logs = [];
  const routes = registered({ ...portalSettings, ...env }, async (url) => {
    calls.push(url.href);
    return new Response(keys.publicKey.export({ type: 'spki', format: 'pem' }));
  });
  const verify = (jwt, body = { nonce: NONCE }, origin = PORTAL_ORIGIN) => {
    const req = new Request('https://functions.example.test/api/verify-token', {
      method: 'POST',
      headers: {
        Origin: origin,
        ...(jwt && { Authorization: 'Bearer ' + jwt }),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    return routes.get('verify-token').handler(req, { log: (line) => logs.push(JSON.parse(line)) });
  };
  return { verify, calls, logs };
}

test('verification checks the signed portal nonce and returns only a decision and a request reference', async () => {
  const jwt = await token({ nonce: undefined }, keys.privateKey, 'RS256', { nonce: NONCE });
  const { verify, calls, logs } = verification();
  const response = await verify(jwt);
  const correlationId = response.headers['X-Correlation-Id'];
  assert.equal(response.status, 200);
  assert.equal(response.headers['Cache-Control'], 'no-store');
  assert.equal(response.headers['Access-Control-Allow-Origin'], PORTAL_ORIGIN);
  assert.deepEqual(response.jsonBody, { verified: true, correlationId });
  assert.deepEqual(calls, [PORTAL_ORIGIN + '/_services/auth/publickey']);
  assert.deepEqual(logs, [
    { event: 'token_verification', status: 200, code: 'verified', correlationId, durationMs: logs[0].durationMs },
  ]);
  const pinned = verification({ PORTAL_PUBLIC_KEY_PEM: keys.publicKey.export({ type: 'spki', format: 'pem' }) });
  assert.equal((await pinned.verify(await token())).status, 200);
  assert.deepEqual(pinned.calls, []);
});

test('verification rejects invalid requests and claims without returning or logging their contents', async () => {
  const { verify, calls, logs } = verification();
  const jwt = await token();
  assert.equal((await verify()).status, 401);
  assert.equal((await verify(jwt, { nonce: 'short' })).status, 400);
  assert.equal((await verify(jwt, { nonce: NONCE, action: 'open-guide' })).status, 400);
  assert.equal((await verify(jwt, undefined, 'https://other.test')).status, 403);
  assert.deepEqual(calls, []);
  for (const invalid of [
    await token({ iss: 'different.test' }),
    await token({ aud: 'different' }),
    await token({ appid: 'different' }),
    await token({ exp: Math.floor(Date.now() / 1000) - 10 }),
    await token({ nonce: undefined }),
    await token({ nonce: 'other-nonce' }),
    await token({}, attacker.privateKey),
  ]) {
    const response = await verify(invalid);
    assert.equal(response.status, 401);
    assert.equal(response.jsonBody.code, 'invalid_token');
    const diagnostic = JSON.stringify({ response, logs });
    for (const omitted of [invalid, jwt, NONCE, CONTACT]) assert.ok(!diagnostic.includes(omitted));
  }
  assert.ok(calls.every((url) => url === PORTAL_ORIGIN + '/_services/auth/publickey'));
});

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
      return responses[endpoint](options);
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
  assert.equal(response.headers['Content-Language'], 'en-US');
  assert.equal(response.headers['X-Correlation-Id'], correlationId);
  assert.match(response.headers['Access-Control-Expose-Headers'], /\bX-Correlation-Id\b/i);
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
  assert.equal(contact.options.headers['If-None-Match'], 'null');
  const [{ durationMs, ...event }] = logs.map(JSON.parse);
  assert.ok(Number.isInteger(durationMs) && durationMs >= 0);
  assert.deepEqual(event, { event: 'contact_action', status: 200, code: 'allowed', correlationId });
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

test('discovers a rotated signing key and stops accepting tokens from the retired key', async () => {
  let pem = keys.publicKey.export({ type: 'spki', format: 'pem' });
  const { request } = fixture({ publicKey: () => new Response(pem) });
  const retired = await token();
  const rotated = await token({}, attacker.privateKey);
  assert.equal((await request(retired)).status, 200);
  pem = attacker.publicKey.export({ type: 'spki', format: 'pem' });
  assert.equal((await request(rotated)).status, 200);
  assert.equal((await request(retired)).status, 401);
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

test('malformed JWT and unsupported algorithms do not fetch the portal public key', async () => {
  const { calls, request } = fixture({ publicKey: () => assert.fail('key endpoint must not be used') });
  for (const candidate of ['aaa.bbb.ccc', await token({}, keys.privateKey, 'RS384')]) {
    assert.equal((await request(candidate)).status, 401);
  }
  assert.deepEqual(calls, []);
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

test('localizes the authorized guide without changing the authorization decision', async () => {
  const jwt = await token();
  const { request } = fixture();
  const payload = { action: 'open-guide', nonce: NONCE, locale: 'de-DE' };
  const german = await request(jwt, { payload });
  assert.equal(german.status, 200);
  assert.equal(german.headers['Content-Language'], 'de-DE');
  assert.equal(german.jsonBody.guide.title, 'Leitfaden für den sicheren Zugriff');
  for (const locale of ['en-US', 'unsupported', '__proto__', { key: 'de-DE' }]) {
    const fallback = await request(jwt, { payload: { ...payload, locale } });
    assert.equal(fallback.headers['Content-Language'], 'en-US');
    assert.equal(fallback.jsonBody.guide.title, 'Secure access guide');
  }
  const denied = fixture({ contact: () => new Response(null, { status: 404 }) });
  const result = await denied.request(jwt, { payload });
  assert.equal(result.status, 403);
  assert.equal(result.jsonBody.guide, undefined);
});

test('fails closed on invalid configuration and dependency errors without logging credentials or data', async () => {
  const jwt = await token();
  const badAuthority = fixture({ env: { DATAVERSE_AUTHORITY_ORIGIN: 'http://127.0.0.1:8080' } });
  assert.equal((await badAuthority.request()).status, 401);
  const configurationError = await badAuthority.request(jwt);
  assert.equal(configurationError.status, 503);
  assert.equal(JSON.parse(badAuthority.logs[1]).setting, 'DATAVERSE_AUTHORITY_ORIGIN');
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

test('refreshes a rejected cached Dataverse grant once and keeps a new grant failure visible', async () => {
  const jwt = await token();
  const replacement = 'new-dataverse-grant';
  const previous = () => Response.json({ access_token: ACCESS_TOKEN, token_type: 'Bearer', expires_in: 3600 });
  const refreshed = () => Response.json({ access_token: replacement, token_type: 'Bearer', expires_in: 3600 });
  const allowed = () => Response.json({ contactid: CONTACT, statecode: 0, pqdemo_allowaction: true });
  const unauthorized = () => new Response(null, { status: 401 });
  const grants = [previous, refreshed];
  const reads = [allowed, unauthorized, allowed, unauthorized, unauthorized];
  const { calls, request } = fixture({
    grant: () => (grants.shift() ?? refreshed)(),
    contact: () => reads.shift()(),
  });
  assert.equal((await request(jwt)).status, 200);
  assert.equal((await request(jwt)).status, 200);
  assert.deepEqual(
    calls.filter(({ endpoint }) => endpoint === 'contact').map(({ options }) => options.headers.Authorization),
    [`Bearer ${ACCESS_TOKEN}`, `Bearer ${ACCESS_TOKEN}`, `Bearer ${replacement}`],
  );
  assert.equal((await request(jwt)).status, 502);
  assert.equal(calls.filter(({ endpoint }) => endpoint === 'grant').length, 3);
  assert.equal(calls.filter(({ endpoint }) => endpoint === 'contact').length, 5);

  const unavailable = fixture({ contact: unauthorized });
  assert.equal((await unavailable.request(jwt)).status, 502);
  assert.equal(unavailable.calls.filter(({ endpoint }) => endpoint === 'grant').length, 1);
  assert.equal(unavailable.calls.filter(({ endpoint }) => endpoint === 'contact').length, 1);
});

test('concurrent refusals of the same cached grant share the refreshed grant', { timeout: 5_000 }, async () => {
  const jwt = await token();
  const replacement = 'renewed-dataverse-grant';
  const grantResponse = (access_token) => Response.json({ access_token, token_type: 'Bearer', expires_in: 3600 });
  const bothStaleReadsReceived = Promise.withResolvers();
  const releaseRefresh = Promise.withResolvers();
  const newGrantRequested = Promise.withResolvers();
  let issued = 0;
  let staleReads = 0;
  let revoked = false;
  const { calls, request } = fixture({
    grant: async () => {
      if (++issued === 1) return grantResponse(ACCESS_TOKEN);
      newGrantRequested.resolve();
      await releaseRefresh.promise;
      return grantResponse(replacement);
    },
    contact: async ({ headers }) => {
      if (revoked && headers.Authorization === `Bearer ${ACCESS_TOKEN}`) {
        if (++staleReads === 2) bothStaleReadsReceived.resolve();
        await bothStaleReadsReceived.promise;
        return new Response(null, { status: 401 });
      }
      return Response.json({ contactid: CONTACT, statecode: 0, pqdemo_allowaction: true });
    },
  });
  assert.equal((await request(jwt)).status, 200);
  revoked = true;
  const concurrentActions = Promise.all([request(jwt), request(jwt)]);
  await newGrantRequested.promise;
  releaseRefresh.resolve();
  assert.deepEqual(
    (await concurrentActions).map(({ status }) => status),
    [200, 200],
  );
  assert.equal(staleReads, 2);
  assert.equal(calls.filter(({ endpoint }) => endpoint === 'grant').length, 2);
});

test('logs only allowlisted Dataverse diagnostics and forwards the retry time for throttled requests', async () => {
  const upstreamRequestId = 'c4040000-0000-4000-8000-000000000001';
  const { calls, request, logs } = fixture({
    contact: () =>
      Response.json(
        { error: { code: '0x80040299', message: SECRET, innererror: { message: CONTACT } } },
        { status: 429, headers: { 'x-ms-service-request-id': upstreamRequestId, 'Retry-After': '17' } },
      ),
  });
  const response = await request(await token());
  assert.equal(response.status, 502);
  assert.equal(response.headers['Retry-After'], '17');
  assert.match(response.headers['Access-Control-Expose-Headers'], /\bRetry-After\b/i);
  assert.deepEqual(Object.keys(response.jsonBody).sort(), ['code', 'correlationId']);
  const { durationMs, ...event } = JSON.parse(logs[0]);
  assert.deepEqual(event, {
    event: 'contact_action',
    status: 502,
    code: 'dependency_unavailable',
    correlationId: response.jsonBody.correlationId,
    service: 'dataverse_contact',
    upstreamStatus: 429,
    failure: 'http',
    upstreamCode: '0x80040299',
    upstreamRequestId,
    retryAfter: '17',
  });
  assert.ok(durationMs >= 0);
  assert.ok([CONTACT, SECRET].every((value) => !logs[0].includes(value)));
  assert.equal(calls.filter(({ endpoint }) => endpoint === 'contact').length, 1);
});

test('bounded error handling drops arbitrary metadata and classifies malformed and interrupted responses', async (t) => {
  const jwt = await token();
  const cases = [
    {
      response: () =>
        Response.json(
          { error: { code: SECRET } },
          { status: 429, headers: { 'x-ms-service-request-id': SECRET, 'Retry-After': '0.5' } },
        ),
      failure: 'http',
    },
    { response: () => new Response('x'.repeat(128 * 1024 + 1)), failure: 'invalid_response' },
    {
      response: () => {
        throw new Error(SECRET);
      },
      failure: 'network',
    },
  ];
  for (const { response, failure } of cases) {
    const { logs, request } = fixture({ contact: response });
    const result = await request(jwt);
    assert.equal(result.status, 502);
    assert.equal(result.headers['Retry-After'], undefined);
    const event = JSON.parse(logs[0]);
    assert.equal(event.failure, failure);
    for (const key of ['upstreamCode', 'upstreamRequestId', 'retryAfter']) assert.equal(event[key], undefined);
    assert.ok(!logs[0].includes(SECRET));
  }

  const timeout = new DOMException('deadline elapsed', 'TimeoutError');
  t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort(timeout));
  const timed = fixture({ contact: ({ signal }) => signal.throwIfAborted() });
  assert.equal((await timed.request(jwt)).status, 502);
  assert.equal(JSON.parse(timed.logs[0]).failure, 'timeout');
});

test('Dataverse credentials must be a well-formed HTTP bearer token', async () => {
  const jwt = await token();
  for (const body of [
    { access_token: 'token\nother', token_type: 'Bearer' },
    { access_token: ACCESS_TOKEN, token_type: ['Bearer'] },
  ]) {
    const { calls, logs, request } = fixture({ grant: () => Response.json(body) });
    assert.equal((await request(jwt)).status, 502);
    assert.equal(JSON.parse(logs[0]).service, 'dataverse_token');
    assert.equal(JSON.parse(logs[0]).failure, 'invalid_response');
    assert.equal(
      calls.some(({ endpoint }) => endpoint === 'contact'),
      false,
    );
  }
});
