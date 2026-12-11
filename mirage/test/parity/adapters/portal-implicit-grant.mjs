// Replays the recorded request through Mirage's HTTP listener using an invented contact.
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../../../server.mjs';
import { makeTemporaryDirectory, removeFixtureDirectory } from '../../../testing/owned-fixture.mjs';
import { signInHeaders } from '../../../testing/session.mjs';

const CONTACT = '79a6ac74-9805-411d-9188-d7ac72ac3301';
const SITE = '79a6ac74-9805-411d-9188-d7ac72ac3302';

async function site(directory, settings, activeCertificate, observed) {
  const sourceDir = path.join(directory, 'site');
  await fs.mkdir(sourceDir);
  // JSON is valid YAML. The recorded settings are projected without their Dataverse record IDs.
  const siteSettings = Object.entries(settings).map(([name, value], index) => ({
    adx_sitesettingid: `79a6ac74-9805-411d-9188-${String(index).padStart(12, '0')}`,
    adx_name: name,
    adx_value: value,
  }));
  await Promise.all([
    fs.writeFile(path.join(sourceDir, 'website.yml'), `adx_websiteid: ${SITE}\nadx_name: Invented token site\n`),
    fs.writeFile(path.join(sourceDir, 'sitesetting.yml'), JSON.stringify(siteSettings)),
  ]);
  const signingKeys = await fixtureKey(directory, settings, activeCertificate);
  const app = await createSimulator({
    sourceDir,
    watch: false,
    port: 0,
    observed,
    ...(signingKeys.entries.length && { implicitGrant: { signingKeys: signingKeys.entries } }),
    initial: {
      mappings: { contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' } },
      tables: {
        contact: [
          {
            contactid: CONTACT,
            fullname: 'Invented contact',
            adx_identity_username: '79a6ac74-9805-411d-9188-d7ac72ac3303',
            statecode: 0,
          },
        ],
      },
    },
  });
  return { app, pinnedPublicKey: signingKeys.publicKey };
}

async function fixtureKey(directory, settings, state) {
  if (state === 'unavailable') {
    // Project startup validates key files. Supply the runtime options it would see after a key becomes unavailable.
    return { entries: [{ privateKeyFile: path.join(directory, 'unavailable.pem'), thumbprint: null }] };
  }
  if (state !== 'configured') return { entries: [] };
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKeyFile = path.join(directory, 'key.pem');
  await fs.writeFile(privateKeyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  return {
    entries: [{ privateKeyFile, thumbprint: settings['CustomCertificates/ImplicitGrantflow'] }],
    publicKey,
  };
}

function responseShape(response, body, origin) {
  const header = (name) => response.headers.get(name);
  const responded = JSON.parse(header('x-responded-json'));
  const location = responded && new URL(responded.headers.location);
  return {
    status: response.status,
    cacheControl: header('cache-control'),
    pragma: header('pragma'),
    expires: header('expires'),
    contentType: header('content-type'),
    state: header('state'),
    expiresIn: header('expires_in'),
    body: body ? JSON.parse(body) : null,
    responded: location && {
      status: responded.status,
      sameOrigin: location.origin === origin,
      path: location.pathname,
      // The hosted recorder redacts query values, including ReturnUrl.
      hasReturnUrl: location.searchParams.has('ReturnUrl'),
    },
  };
}

function signedResponseShape(response) {
  const header = (name) => response.headers.get(name);
  return {
    status: response.status,
    contentType: header('content-type'),
    cacheControl: header('cache-control'),
    pragma: header('pragma'),
    expires: header('expires'),
    contentDisposition: header('content-disposition'),
    expiresIn: header('expires_in') === null ? null : Number(header('expires_in')),
    hasReferrerPolicy: response.headers.has('referrer-policy'),
    hasVary: response.headers.has('vary'),
    vary: header('vary'),
  };
}

function keyShape(response, body, pinnedPublicKey) {
  const key = createPublicKey(body);
  return {
    ...signedResponseShape(response),
    keyEnvelope: /^-----BEGIN (.+?)-----/.exec(body)?.[1],
    errorId: null,
    modulusLength: key.asymmetricKeyDetails.modulusLength,
    matchesTrustedPin: key.equals(pinnedPublicKey),
  };
}

const jwtPart = (segment) => JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
const isGuid = (value) => /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value);

function customerDataShape(payload) {
  return payload.lp_sdes?.map((item) => ({
    type: item.type,
    infoTypes: Object.fromEntries(
      Object.entries(item.info).map(([name, value]) => [name, value === null ? 'null' : typeof value]),
    ),
    contactType: item.info.ctype,
    customerMatchesSub: item.info.customerId === payload.sub,
    usernameMatchesPreferred: item.info.userName === payload.preferred_username,
    imeiEmpty: item.info.imei === '',
    lastPaymentDate: item.info.lastPaymentDate,
    registrationDate: item.info.registrationDate,
  }));
}

async function signedTokenShape(response, body, requestUrl, form, observed) {
  const requested = { ...Object.fromEntries(requestUrl.searchParams), ...form };
  const state = response.headers.get('state');
  const common = {
    ...signedResponseShape(response),
    hasState: state !== null,
    stateMatches: state === (requested.state ?? null),
  };
  if (!response.ok) {
    const refusal = JSON.parse(body);
    return { ...common, errorId: refusal.ErrorId, jsonFields: Object.keys(refusal).sort() };
  }

  const [headerEncoded, payloadEncoded, signature] = body.trim().split('.');
  const header = jwtPart(headerEncoded);
  const payload = jwtPart(payloadEncoded);
  const origin = requestUrl.origin;
  const publicResponse = await fetch(origin + '/_services/auth/publickey');
  const publicPem = await publicResponse.text();
  assert.equal(publicResponse.status, 200);
  return {
    ...common,
    alg: header.alg,
    typ: header.typ,
    headerFields: Object.keys(header).sort(),
    claimTypes: Object.fromEntries(Object.entries(payload).map(([name, value]) => [name, typeof value])),
    issuerMatchesHost: payload.iss === requestUrl.host,
    issuerMatchesOrigin: payload.iss === origin,
    subIsGuid: isGuid(payload.sub),
    subMatchesExpected: payload.sub === CONTACT,
    signedHeaderNonceMatches: requested.nonce ? header.nonce === requested.nonce : null,
    headerNonceType: typeof header.nonce,
    headerNonceEmpty: header.nonce === '',
    headerNonceIsGuid: isGuid(header.nonce),
    payloadNoncePresent: Object.hasOwn(payload, 'nonce'),
    audMatches: payload.aud === requested.client_id,
    appIdMatches: payload.appid === requested.client_id,
    audEqualsAppId: payload.aud === payload.appid,
    audEqualsHost: payload.aud === requestUrl.host,
    audEqualsOrigin: payload.aud === origin,
    audIsGuid: isGuid(payload.aud),
    audEmpty: payload.aud === '',
    appIdEmpty: payload.appid === '',
    scpEmpty: payload.scp === '',
    scpMatchesSiteId: payload.scp === observed.portalId,
    scpLength: payload.scp?.length,
    lpSdesIsArray: Array.isArray(payload.lp_sdes),
    lpSdesLength: payload.lp_sdes?.length ?? null,
    lpSdesItemTypes: Array.isArray(payload.lp_sdes) ? payload.lp_sdes.map((item) => typeof item) : null,
    lpSdesShape: customerDataShape(payload),
    // The locally seeded contact backs both the browser session and the Dataverse table.
    subMatchesDataverseContact: payload.sub === CONTACT,
    subMatchesBrowserContact: payload.sub === CONTACT,
    lifetimeFromNbf: payload.exp - payload.nbf,
    issuedWithinValiditySecond: payload.iat <= payload.nbf && payload.iat >= payload.nbf - 1,
    verifies: verify(
      'RSA-SHA256',
      Buffer.from(`${headerEncoded}.${payloadEncoded}`),
      publicPem,
      Buffer.from(signature, 'base64url'),
    ),
  };
}

export async function open() {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-replay-implicit-grant-'));
  let fixture;
  let configuration;
  return {
    async run({ settings, activeCertificate, signedIn, ajax, method, form, view, observed, path: route }) {
      if (!fixture) {
        configuration = { settings, activeCertificate, observed };
        fixture = await site(directory, settings, activeCertificate, observed);
      }
      assert.deepEqual(
        { settings, activeCertificate, observed },
        configuration,
        'Each suite replays one recorded site configuration',
      );
      const { app, pinnedPublicKey } = fixture;
      const requestUrl = new URL(route, app.url);
      const response = await fetch(requestUrl, {
        method,
        redirect: 'manual',
        headers: {
          ...(signedIn && signInHeaders(app, CONTACT, { roles: ['Authenticated Users'] })),
          ...(ajax && { 'x-requested-with': 'XMLHttpRequest' }),
        },
        ...(form && { body: new URLSearchParams(form) }),
      });
      const body = await response.text();
      if (view === 'key') return keyShape(response, body, pinnedPublicKey);
      if (view === 'token') return signedTokenShape(response, body, requestUrl, form, observed);
      return responseShape(response, body, app.url);
    },
    async close() {
      try {
        await fixture?.app.close();
      } finally {
        await removeFixtureDirectory(directory);
      }
    },
  };
}
