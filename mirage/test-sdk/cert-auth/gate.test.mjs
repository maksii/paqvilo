// @test-kind compatibility: Microsoft Dataverse SDK wire contracts (https://learn.microsoft.com/power-apps/developer/data-platform/webapi/overview) and OAuth client assertions (RFC 7523).
// SDK verification gate: certificate client authentication (private_key_jwt) against the Mirage Dataverse simulator.
// A fresh RSA key pair and self-signed certificate are generated per run and registered for the gate application;
// @azure/msal-node and MSAL.NET (Microsoft.Identity.Client) each redeem their own client assertion over
// the TLS authority and call WhoAmI. Included in the full Windows verification gate; also runnable with `npm test` here.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate, constants, randomUUID, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDotnetProject, dotnetGateFiles, dotnetGateSkip, jsonLines, runSdkChild } from '../dotnet-gate.mjs';
import { createSelfSignedCertificate } from '../../lib/dataverse-tls.mjs';
import { registerCertificate, startGate } from '../harness.mjs';

const T = { timeout: 600_000 };
const here = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(here, 'msal-child.mjs');
const { project: PROJECT, exe: EXE } = dotnetGateFiles(here);
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

const dotnetSkip = dotnetGateSkip('MSAL.NET half of the gate');

const gate = await startGate({ tls: true });
after(() => gate.close());
const { tlsOrigin, tenantId, clientId } = gate;
const TOKEN_PATH = `/${tenantId}/oauth2/v2.0/token`;
const WHOAMI_PATH = '/api/data/v9.2/WhoAmI';

// Per-run client credential: never written to disk, never reused.
const credential = createSelfSignedCertificate({ commonName: 'cert-auth gate client', hosts: [] });
const x509 = new X509Certificate(credential.cert);
const thumbprints = await registerCertificate(gate, credential.cert);
const caFingerprint = new X509Certificate(gate.caPem).fingerprint256;

const recorded = () =>
  gate.requests().map((entry) => ({
    method: entry.method,
    path: entry.path,
    status: entry.status,
    grant: entry.grant,
    appId: entry.appId,
  }));

test("the registered thumbprints are the certificate's fingerprints", () => {
  assert.equal(thumbprints.thumbprint256, x509.fingerprint256.replaceAll(':', ''));
  assert.equal(thumbprints.thumbprint, x509.fingerprint.replaceAll(':', ''));
});

test('@azure/msal-node redeems a PS256 x5t#S256 certificate assertion over TLS and calls WhoAmI', T, async (t) => {
  const before = recorded().length;
  const result = await runSdkChild(process.execPath, [CHILD], {
    NODE_EXTRA_CA_CERTS: gate.caFile,
    SIM_TLS_ORIGIN: tlsOrigin,
    SIM_TENANT: tenantId,
    SIM_CLIENT_ID: clientId,
    SIM_THUMBPRINT_SHA256: thumbprints.thumbprint256,
    SIM_KEY_PEM: credential.key,
    SIM_CERT_PEM: credential.cert,
  });
  const [report] = jsonLines(result.stdout);
  t.diagnostic(JSON.stringify(report));
  assert.ok(report, `child printed nothing: exit ${result.status}\n${result.stderr.slice(-2000)}`);
  assert.equal(report.ok, true, report.error);
  assert.equal(report.appid.toLowerCase(), clientId.toLowerCase());
  assert.equal(report.appidacr, '2', 'appidacr 2 marks certificate authentication');
  assert.match(report.userId, GUID);
  assert.equal(report.organizationId.toLowerCase(), gate.organizationId.toLowerCase());

  const log = recorded().slice(before);
  assert.ok(
    log.some(
      (e) => e.method === 'POST' && e.path === TOKEN_PATH && e.status === 200 && e.grant === 'client_credentials',
    ),
    `token POST missing: ${JSON.stringify(log)}`,
  );
  assert.ok(
    log.some(
      (e) =>
        e.method === 'GET' &&
        e.path === WHOAMI_PATH &&
        e.status === 200 &&
        e.appId?.toLowerCase() === clientId.toLowerCase(),
    ),
    `WhoAmI missing: ${JSON.stringify(log)}`,
  );
});

test(
  'MSAL.NET WithCertificate redeems its assertion with instance discovery off and calls WhoAmI',
  { ...T, skip: dotnetSkip },
  async (t) => {
    const buildStarted = Date.now();
    buildDotnetProject(PROJECT);
    assert.ok(fs.existsSync(EXE), `built executable not found: ${EXE}`);
    t.diagnostic(`dotnet build: ${Date.now() - buildStarted} ms`);

    const before = recorded().length;
    const result = await runSdkChild(EXE, [], {
      SIM_TLS_ORIGIN: tlsOrigin,
      SIM_TENANT: tenantId,
      SIM_CLIENT_ID: clientId,
      SIM_CERT_PEM: credential.cert,
      SIM_KEY_PEM: credential.key,
      SIM_CA_FINGERPRINT: caFingerprint,
    });
    const steps = jsonLines(result.stdout);
    t.diagnostic(steps.map((s) => `${s.step}: ${s.ok ? 'ok' : 'FAIL'} ${s.detail}`).join('\n'));
    for (const name of ['token', 'whoami'])
      assert.ok(
        steps.some((s) => s.step === name),
        `step "${name}" missing; exit ${result.status}\n${result.stderr.slice(-2000)}`,
      );
    assert.deepEqual(
      steps.filter((s) => !s.ok),
      [],
      'every MSAL.NET step must succeed',
    );
    assert.equal(result.status, 0, `Gate exit code ${result.status}\n${result.stderr.slice(-2000)}`);

    const log = recorded().slice(before);
    assert.ok(
      log.some(
        (e) => e.method === 'POST' && e.path === TOKEN_PATH && e.status === 200 && e.grant === 'client_credentials',
      ),
      `token POST missing: ${JSON.stringify(log)}`,
    );
    assert.ok(
      log.some((e) => e.method === 'GET' && e.path === WHOAMI_PATH && e.status === 200),
      `WhoAmI missing: ${JSON.stringify(log)}`,
    );
  },
);

test('a tampered assertion is refused with AADSTS700027', T, async () => {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    aud: `${tlsOrigin}${TOKEN_PATH}`,
    iss: clientId,
    sub: clientId,
    nbf: now,
    exp: now + 600,
    jti: randomUUID(),
  };
  const head = b64({
    alg: 'PS256',
    typ: 'JWT',
    'x5t#S256': Buffer.from(thumbprints.thumbprint256, 'hex').toString('base64url'),
  });
  const body = b64(claims);
  const signature = sign('sha256', Buffer.from(`${head}.${body}`), {
    key: credential.key,
    padding: constants.RSA_PKCS1_PSS_PADDING,
    saltLength: 32,
  }).toString('base64url');
  // Genuine signature, claims altered afterwards: the signature no longer covers the body.
  const tampered = `${head}.${b64({ ...claims, sub: randomUUID() })}.${signature}`;
  const response = await fetch(`${gate.origin}${TOKEN_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      grant_type: 'client_credentials',
      scope: `${tlsOrigin}/.default`,
      client_assertion_type: ASSERTION_TYPE,
      client_assertion: tampered,
    }),
  });
  const error = await response.json();
  assert.equal(response.status, 400);
  assert.equal(error.error, 'invalid_client');
  assert.deepEqual(error.error_codes, [700027]);
  assert.match(error.error_description, /^AADSTS700027: /);
  assert.ok(
    recorded().some((e) => e.method === 'POST' && e.path === TOKEN_PATH && e.status === 400),
    'the refused POST is in the request log',
  );
});
