// @test-kind security: a client that trusts the simulator's https listener gets the CA certificate only, never the CA's private key, and a dry run writes nothing where another local user could plant a certificate.
// The trust file beside a durable CA file, and GET /_sim/api/dataverse/certificate on both organization hosts.
import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { X509Certificate } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensureCertificate } from '../lib/dataverse-tls.mjs';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

// The documented trust file name: the CA file's name with .crt for .pem.
const trustFileOf = (file) => file.replace(/\.pem$/, '.crt');

const ISSUED = Date.parse('2026-01-01T00:00:00.000Z');
const DAY = 86_400_000;

async function directory(t, prefix) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), prefix));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function httpsStatus(url, ca) {
  return new Promise((resolve, reject) => {
    const request = https.request(url, { ca }, (response) => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    request.on('error', reject);
    request.end();
  });
}

test('a CA file gets a public trust file that holds its certificate only and follows a regenerated CA', async (t) => {
  const file = path.join(await directory(t, 'paqvilo-trust-'), 'dataverse-ca.pem');
  const first = await ensureCertificate(file, { clock: () => ISSUED });
  assert.equal(first.trustFile, trustFileOf(file));
  assert.equal(path.basename(first.trustFile), 'dataverse-ca.crt');
  const trust = await fs.readFile(first.trustFile, 'utf8');
  assert.equal(trust, first.cert);
  assert.doesNotMatch(trust, /PRIVATE KEY/);
  assert.equal(new X509Certificate(trust).fingerprint256, first.fingerprint256);
  if (process.platform !== 'win32')
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600, 'the key file stays private');

  // A reused CA leaves the trust file as it is; a regenerated one rewrites it.
  const reused = await ensureCertificate(file, { clock: () => ISSUED });
  assert.equal(reused.trustFile, first.trustFile);
  assert.equal(await fs.readFile(reused.trustFile, 'utf8'), first.cert);
  const renewed = await ensureCertificate(file, { clock: () => ISSUED + 825 * DAY });
  assert.notEqual(renewed.fingerprint256, first.fingerprint256);
  assert.equal(await fs.readFile(renewed.trustFile, 'utf8'), renewed.cert);

  // A trust file someone else replaced is rewritten with the CA's own certificate.
  await fs.writeFile(renewed.trustFile, 'not the CA');
  assert.equal(
    await fs.readFile((await ensureCertificate(file, { clock: () => ISSUED + 825 * DAY })).trustFile, 'utf8'),
    renewed.cert,
  );
});

// @test-kind contract: a reused CA in a folder Mirage cannot write still starts the listener, and reports no trust file rather than a missing or stale one.
test(
  'a reused CA in a read-only folder starts without a trust file',
  { skip: process.platform === 'win32' || process.getuid?.() === 0 ? 'POSIX folder modes do not bind here' : false },
  async (t) => {
    const dir = await directory(t, 'paqvilo-trust-readonly-');
    const file = path.join(dir, 'dataverse-ca.pem');
    const first = await ensureCertificate(file, { clock: () => ISSUED });
    await fs.rm(first.trustFile);
    await fs.chmod(dir, 0o555);
    try {
      const reused = await ensureCertificate(file, { clock: () => ISSUED });
      assert.equal(reused.fingerprint256, first.fingerprint256);
      assert.equal(reused.trustFile, null);
    } finally {
      await fs.chmod(dir, 0o755); // before the fixture removes the folder
    }
  },
);

test('an in-memory CA has no trust file', async () => {
  const certificate = await ensureCertificate(null);
  assert.equal(certificate.trustFile, null);
});

test('the Power Pages host reports the trust file and serves the CA certificate that the https listener presents', async (t) => {
  const root = await directory(t, 'paqvilo-trust-host-');
  await fs.writeFile(path.join(root, 'website.yml'), 'adx_websiteid: site\nadx_name: Trust certificate\n');
  const certificateFile = path.join(root, 'state', 'dataverse-ca.pem');
  const app = await createSimulator({
    sourceDir: root,
    watch: false,
    dataverse: { enabled: true, tls: true, tds: { enabled: false } },
    dataverseCertificateFile: certificateFile,
  });
  ownedFixture(t).add(() => app.close());

  const status = await (await fetch(`${app.url}/_sim/api/dataverse`)).json();
  assert.equal(status.certificateFile, certificateFile);
  assert.equal(status.trustCertificateFile, trustFileOf(certificateFile));

  const response = await fetch(`${app.url}/_sim/api/dataverse/certificate`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/x-pem-file');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const pem = await response.text();
  assert.doesNotMatch(pem, /PRIVATE KEY/);
  assert.equal(pem, await fs.readFile(status.trustCertificateFile, 'utf8'));
  assert.equal(new X509Certificate(pem).fingerprint256, status.certificateFingerprint);
  assert.equal(await httpsStatus(`${status.tlsOrigin}/api/data/v9.2/WhoAmI`, pem), 401, 'trusted without the key');
});

test('a dry-run standalone runtime writes no trust file and serves its in-memory CA certificate', async (t) => {
  const root = await directory(t, 'paqvilo-trust-standalone-');
  const sim = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    projectRoot: root,
    stateFile: path.join(root, 'must-not-be-written.json'),
    watch: false,
    simulation: { level: 'dry-run' },
    dataverse: { enabled: true, tls: true, tds: { enabled: false } },
  });
  ownedFixture(t).add(() => sim.close());

  const status = await (await fetch(`${sim.url}/_sim/api/dataverse`)).json();
  assert.equal(status.certificateFile, null);
  assert.equal(status.trustCertificateFile, null);
  const pem = await (await fetch(`${sim.url}/_sim/api/dataverse/certificate`)).text();
  assert.doesNotMatch(pem, /PRIVATE KEY/);
  assert.equal(new X509Certificate(pem).fingerprint256, status.certificateFingerprint);
  assert.equal(await httpsStatus(`${status.tlsOrigin}/api/data/v9.2/WhoAmI`, pem), 401);
  assert.deepEqual(
    (await fs.readdir(root, { recursive: true })).filter((name) => /\.(crt|pem)$/.test(name)),
    [],
    'nothing to trust is written in a dry run',
  );
});

test('the certificate route answers 404 without an https listener', async (t) => {
  const root = await directory(t, 'paqvilo-trust-plain-');
  await fs.writeFile(path.join(root, 'website.yml'), 'adx_websiteid: site\nadx_name: Plain listener\n');
  const app = await createSimulator({
    sourceDir: root,
    watch: false,
    dataverse: { enabled: true, tds: { enabled: false } },
  });
  ownedFixture(t).add(() => app.close());
  const response = await fetch(`${app.url}/_sim/api/dataverse/certificate`);
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error.code, 'DATAVERSE_TLS_DISABLED');
});
