// @test-kind security: the CA Mirage creates for its loopback listener is constrained, renewed and private to the current user
import assert from 'node:assert/strict';
import childProcess, { spawnSync, execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { createSelfSignedCertificate, ensureCertificate } from '../lib/dataverse-tls.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { tlsTools } from './tls-tools-fixture.mjs';
import { HOLDS_ON_WINDOWS, holdFile } from './support/held-file.mjs';

// Taken before a test replaces it.
const { userInfo } = os;
const DAY = 86_400_000;
const HOUR = 3_600_000;
// A fixed issue time (whole seconds, as X.509 times are) so validity bounds are exact, not wall-clock dependent.
const ISSUED = Date.parse('2026-01-01T00:00:00.000Z');
const execFileAsync = promisify(execFile);
const { python, openssl } = tlsTools();
// DER of the nameConstraints OID (2.5.29.30).
const NAME_CONSTRAINTS_OID = Buffer.from('0603551d1e', 'hex');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function get(port, options = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({ host: '127.0.0.1', port, path: '/', method: 'GET', ...options }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function trustedHttpsFixture(t) {
  const dir = await makeTemporaryDirectory(join(tmpdir(), 'paqvilo-tls-'));
  ownedFixture(t).remove(() => rm(dir, { recursive: true, force: true }));
  const { key, cert } = createSelfSignedCertificate();
  const caFile = join(dir, 'ca.pem');
  await writeFile(caFile, cert);
  const server = https.createServer({ key, cert }, (req, res) => res.end('ok'));
  ownedFixture(t).add(() => new Promise((resolve) => server.close(resolve)));
  const port = await listen(server);
  return { caFile, port };
}

// @test-kind contract: the CA of every organization has a subject of its own, so one client can trust several of them
test('one client trusts the CAs of two organizations at the same time', async (t) => {
  const listeners = await Promise.all(
    [createSelfSignedCertificate(), createSelfSignedCertificate()].map(async ({ key, cert }) => {
      const server = https.createServer({ key, cert }, (req, res) => res.end('ok'));
      ownedFixture(t).add(() => new Promise((resolve) => server.close(resolve)));
      return { cert, port: await listen(server) };
    }),
  );
  const [first, second] = listeners.map(({ cert }) => new crypto.X509Certificate(cert));
  assert.notEqual(first.subject, second.subject);
  assert.equal(first.subject, first.issuer);
  const ca = listeners.map(({ cert }) => cert);
  for (const { port } of listeners)
    for (const trusted of [ca, ca.toReversed()])
      assert.deepEqual(await get(port, { ca: trusted, agent: false }), { status: 200, body: 'ok' });
  await assert.rejects(get(listeners[1].port, { ca: ca[0], agent: false }));
});

test('generated certificate is a CA-flagged self-signed loopback certificate', () => {
  const { key, cert, fingerprint256, notAfter } = createSelfSignedCertificate({ clock: () => ISSUED });
  const x509 = new crypto.X509Certificate(cert);

  assert.match(x509.subject, /CN=Paqvilo Mirage Dataverse simulator/);
  assert.equal(x509.checkIP('127.0.0.1'), '127.0.0.1');
  assert.equal(x509.checkIP('::1'), '::1');
  assert.equal(x509.checkHost('localhost'), 'localhost');
  assert.equal(x509.ca, true);
  assert.match(x509.subjectAltName, /DNS:localhost/);
  assert.equal(x509.verify(crypto.createPublicKey(cert)), true);
  assert.equal(x509.checkPrivateKey(crypto.createPrivateKey(key)), true);
  assert.match(x509.fingerprint256, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  assert.equal(fingerprint256, x509.fingerprint256);
  assert.equal(new Date(notAfter).getTime(), new Date(x509.validTo).getTime());
  // Valid for 825 days from issue, and from one hour before it (tolerates a client clock running behind).
  assert.equal(new Date(x509.validTo).getTime(), ISSUED + 825 * DAY);
  assert.equal(new Date(x509.validFrom).getTime(), ISSUED - HOUR);

  // Node does not expose keyUsage bits (its keyUsage is EKU), so check the DER: critical, BIT STRING 03 02 02 a4.
  const der = Buffer.from(cert.replace(/-----[^-]+-----|\s/g, ''), 'base64');
  const kuAt = der.indexOf(Buffer.from('0603551d0f', 'hex'));
  assert.ok(kuAt > 0, 'keyUsage OID present');
  assert.deepEqual([...der.subarray(kuAt + 5, kuAt + 14)], [0x01, 0x01, 0xff, 0x04, 0x04, 0x03, 0x02, 0x02, 0xa4]);
});

test('https server is trusted via ca option and rejected without it', async (t) => {
  const { key, cert } = createSelfSignedCertificate();
  const server = https.createServer({ key, cert }, (req, res) => res.end('ok'));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = await listen(server);

  const trusted = await get(port, { ca: cert });
  assert.deepEqual(trusted, { status: 200, body: 'ok' });

  await assert.rejects(get(port), (error) => {
    assert.ok(['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN'].includes(error.code), error.code);
    return true;
  });
});

test('global fetch trusts the certificate through NODE_EXTRA_CA_CERTS', async (t) => {
  const { caFile, port } = await trustedHttpsFixture(t);

  const script = 'fetch(process.env.TEST_URL).then((r) => r.text()).then((text) => process.stdout.write(text))';
  const { stdout } = await execFileAsync(process.execPath, ['-e', script], {
    env: { ...process.env, NODE_EXTRA_CA_CERTS: caFile, TEST_URL: `https://127.0.0.1:${port}/` },
  });
  assert.equal(stdout, 'ok');
});

test(
  'python ssl trusts the certificate as a CA bundle',
  { skip: python ? false : 'python is not installed' },
  async (t) => {
    const { caFile, port } = await trustedHttpsFixture(t);

    const code = [
      'import ssl, sys, urllib.request',
      'ctx = ssl.create_default_context(cafile=sys.argv[2])',
      'print(urllib.request.urlopen(sys.argv[1], context=ctx).read().decode())',
    ].join('\n');
    const { stdout } = await execFileAsync(python, ['-I', '-c', code, `https://127.0.0.1:${port}/`, caFile]);
    assert.equal(stdout.trim(), 'ok');
  },
);

test('ensureCertificate reuses a valid file and regenerates one that expires within 7 days', async (t) => {
  const dir = await makeTemporaryDirectory(join(tmpdir(), 'paqvilo-tls-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'nested', 'mirage.pem');

  const first = await ensureCertificate(file, { clock: () => ISSUED });
  assert.equal(first.file, file);
  assert.match(await readFile(file, 'utf8'), /-----BEGIN CERTIFICATE-----[\s\S]+-----BEGIN PRIVATE KEY-----/);
  const second = await ensureCertificate(file, { clock: () => ISSUED });
  assert.equal(second.fingerprint256, first.fingerprint256);
  assert.equal(second.key, first.key);

  // 825 days of validity: one second more than 7 days left is reused, exactly 7 days left is renewed.
  const renewAt = ISSUED + (825 - 7) * DAY;
  assert.equal((await ensureCertificate(file, { clock: () => renewAt - 1000 })).fingerprint256, first.fingerprint256);
  const nearExpiry = await ensureCertificate(file, { clock: () => renewAt });
  assert.notEqual(nearExpiry.fingerprint256, first.fingerprint256);
});

/** Runs icacls (Windows), which must succeed; answers what it printed. */
function icacls(...args) {
  const result = spawnSync(join(process.env.SystemRoot, 'System32', 'icacls.exe'), args, { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
const entries = (file) =>
  icacls(file)
    .replace(file, '')
    .split(/\r?\n\r?\n/)[0]
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
/** The one entry of the file's access list gives the current user full control and is the file's own. */
function restricted(file) {
  const found = entries(file);
  assert.equal(found.length, 1, found.join(' | '));
  assert.ok(found[0].toLowerCase().endsWith(`\\${userInfo().username.toLowerCase()}:(f)`), found[0]);
}

test(
  'the certificate file takes no permissions from its folder on Windows',
  { skip: process.platform === 'win32' ? false : 'POSIX modes apply' },
  async (t) => {
    const dir = await makeTemporaryDirectory(join(tmpdir(), 'paqvilo-tls-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    // Everyone (S-1-1-0) may read what is created in the folder.
    icacls(dir, '/grant', '*S-1-1-0:(OI)(CI)R');
    const file = join(dir, 'mirage.pem');
    const first = await ensureCertificate(file, { clock: () => ISSUED });
    restricted(file);
    // A file that an earlier version wrote has its folder's permissions: it is reused and restricted.
    icacls(file, '/reset');
    assert.ok(entries(file).length > 1);
    assert.equal((await ensureCertificate(file, { clock: () => ISSUED })).fingerprint256, first.fingerprint256);
    restricted(file);
    // The same permissions as entries of the file itself are no more private.
    icacls(file, '/reset');
    icacls(file, '/inheritance:d');
    assert.ok(entries(file).length > 1 && !icacls(file).includes('(I)'));
    await ensureCertificate(file, { clock: () => ISSUED });
    restricted(file);
    // Permissions that cannot be changed are reported.
    icacls(file, '/reset');
    const { SystemRoot } = process.env;
    const warned = once(process, 'warning', { signal: t.signal });
    process.env.SystemRoot = join(dir, 'no-such-folder');
    try {
      await ensureCertificate(file, { clock: () => ISSUED });
    } finally {
      process.env.SystemRoot = SystemRoot;
    }
    const [warning] = await warned;
    assert.equal(warning.code, 'PAQVILO_KEY_FILE_PERMISSIONS');
    assert.match(warning.message, /may be able to read .*mirage\.pem/);
  },
);

/** Replaces `object[name]`, also where the product imports it by name; answers how to undo that. */
function substitute(t, object, name, implementation) {
  const { mock } = t.mock.method(object, name, implementation);
  syncBuiltinESMExports();
  return () => {
    mock.restore();
    syncBuiltinESMExports();
  };
}

/** Has temporary files made in `folder`; answers how to undo that. */
function temporaryFilesIn(folder) {
  const before = ['TEMP', 'TMP'].map((name) => [name, process.env[name]]);
  for (const [name] of before) process.env[name] = folder;
  return () => {
    for (const [name, value] of before)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  };
}

// @test-kind security: a certificate file ends private to the current user also when the check for its present permissions cannot be made
for (const [obstacle, hinder] of [
  ['no temporary file can be made', (t, dir) => temporaryFilesIn(join(dir, 'no-such-folder'))],
  [
    'a temporary folder cannot be removed',
    (t, dir) => {
      // What stays goes with the folder of the test.
      const undo = [
        temporaryFilesIn(dir),
        substitute(t, fs, 'rmSync', (target) => {
          throw Object.assign(new Error(`EPERM: operation not permitted, rm '${target}'`), { code: 'EPERM' });
        }),
      ];
      return () => undo.forEach((restore) => restore());
    },
  ],
  [
    'the tools that read permissions do not start',
    (t) => {
      const { spawnSync: original } = childProcess;
      return substitute(t, childProcess, 'spawnSync', (command, ...rest) =>
        basename(command) === 'powershell.exe'
          ? original(command, ...rest)
          : { status: null, stdout: null, stderr: null, error: new Error('spawnSync EPERM') },
      );
    },
  ],
  [
    'Windows PowerShell starts and may not change permissions',
    (t) => {
      const { spawnSync: original } = childProcess;
      return substitute(t, childProcess, 'spawnSync', (command, ...rest) =>
        basename(command) === 'powershell.exe'
          ? {
              status: 1,
              stdout: '',
              stderr: 'Cannot create type. Only core types are supported in this language mode.',
            }
          : original(command, ...rest),
      );
    },
  ],
])
  test(
    `a new and a reused certificate file are private when ${obstacle}`,
    { skip: process.platform === 'win32' ? false : 'POSIX modes apply' },
    async (t) => {
      const dir = await makeTemporaryDirectory(join(tmpdir(), 'paqvilo-tls-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      icacls(dir, '/grant', '*S-1-1-0:(OI)(CI)R');
      const reused = join(dir, 'reused.pem'),
        created = join(dir, 'created.pem');
      const { fingerprint256 } = await ensureCertificate(reused, { clock: () => ISSUED });
      icacls(reused, '/reset');
      assert.ok(entries(reused).length > 1);
      const warnings = [],
        warn = ({ code }) => warnings.push(code);
      process.on('warning', warn);
      t.after(() => process.off('warning', warn));
      const undo = hinder(t, dir);
      try {
        assert.equal((await ensureCertificate(reused, { clock: () => ISSUED })).fingerprint256, fingerprint256);
        await ensureCertificate(created, { clock: () => ISSUED });
      } finally {
        undo();
      }
      for (const file of [reused, created]) {
        assert.match(await readFile(file, 'utf8'), /-----BEGIN PRIVATE KEY-----/);
        restricted(file);
      }
      assert.ok(!warnings.includes('PAQVILO_KEY_FILE_PERMISSIONS'), 'a private file needs no warning');
    },
  );

// @test-kind contract: a certificate file that is private already is recognised without PowerShell, whatever account runs Mirage and whatever letters its name has
test(
  'a private certificate file is recognised by the identifier of the account, not by its name',
  { skip: process.platform === 'win32' ? false : 'POSIX modes apply' },
  async (t) => {
    const dir = await makeTemporaryDirectory(join(tmpdir(), 'paqvilo-tls-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, 'mirage.pem');
    // The account that runs Mirage, and the file whose access list is read for it; null: this one's.
    let other = null;
    const started = [],
      { spawnSync: original } = childProcess;
    const undo = [
      substitute(t, childProcess, 'spawnSync', (command, args, options) => {
        const tool = basename(command).toLowerCase();
        started.push(tool);
        if (other && tool === 'whoami.exe') return { status: 0, stdout: `"contoso\\service","${other.account}"\r\n` };
        return original(command, other && tool === 'icacls.exe' ? [other.file, ...args.slice(1)] : args, options);
      }),
      // An account whose name the console code page cannot show, so the tools print another one.
      substitute(t, os, 'userInfo', () => ({ ...userInfo(), username: 'Łukasz-Олена' })),
    ];
    t.after(() => undo.forEach((restore) => restore()));
    const { fingerprint256 } = await ensureCertificate(file, { clock: () => ISSUED });
    assert.deepEqual(started, ['powershell.exe'], 'a new file is made private without a check');
    const startedFor = async (account) => {
      other = account;
      started.length = 0;
      assert.equal((await ensureCertificate(file, { clock: () => ISSUED })).fingerprint256, fingerprint256);
      return started.slice();
    };
    assert.deepEqual(await startedFor(null), ['icacls.exe', 'whoami.exe', 'icacls.exe']);
    // Local System, Local Service and Network Service, each with a file that only this account can use.
    for (const account of ['S-1-5-18', 'S-1-5-19', 'S-1-5-20']) {
      other = null;
      const own = join(dir, account, 'mirage.pem');
      await mkdir(join(dir, account));
      await writeFile(own, '');
      // An administrator's process gives a file entries of its own where the folder passes none on; the next line keeps them.
      icacls(own, '/reset');
      icacls(own, '/inheritance:r', '/grant', `*${account}:F`);
      try {
        assert.deepEqual(await startedFor({ account, file: own }), ['icacls.exe', 'whoami.exe', 'icacls.exe'], account);
        // The same file is not private to another account, such as the administrator of a domain.
        const domain = { account: 'S-1-5-21-1-2-3-500', file: own };
        assert.equal((await startedFor(domain)).at(-1), 'powershell.exe');
      } finally {
        // This account may remove the file again.
        icacls(own, '/reset');
      }
    }
  },
);

// @test-kind contract: a renewed certificate replaces the earlier file once another program has closed it
test(
  'a renewed certificate waits for a program that has the earlier file open for a moment',
  HOLDS_ON_WINDOWS,
  async (t) => {
    const dir = await makeTemporaryDirectory(join(tmpdir(), 'paqvilo-tls-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, 'mirage.pem');
    await writeFile(file, 'not a certificate');
    const held = holdFile(t, file);
    const { cert } = await ensureCertificate(file);
    assert.equal(held.refusals, 2);
    assert.ok((await readFile(file, 'utf8')).startsWith(cert));
  },
);

test(
  'the CA is path-length 0 and name-constrained, and a leaf for another name fails verification',
  { skip: openssl ? false : 'openssl is not installed' },
  async (t) => {
    const dir = await makeTemporaryDirectory(join(tmpdir(), 'paqvilo-tls-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const { key, cert } = createSelfSignedCertificate();
    const der = Buffer.from(cert.replace(/-----[^-]+-----|\s/g, ''), 'base64');
    assert.ok(der.includes(Buffer.from('30060101ff020100', 'hex')), 'basicConstraints CA:TRUE, pathLenConstraint 0');
    assert.ok(der.includes(NAME_CONSTRAINTS_OID), 'nameConstraints extension present');
    assert.equal(
      Buffer.from(
        createSelfSignedCertificate({ hosts: [] }).cert.replace(/-----[^-]+-----|\s/g, ''),
        'base64',
      ).includes(NAME_CONSTRAINTS_OID),
      false,
    );

    const ca = join(dir, 'ca.pem');
    await writeFile(ca, cert + key);
    const leaf = async (name) => {
      const base = join(dir, name);
      await execFileAsync(openssl, [
        'req',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        `${base}.key`,
        '-subj',
        `/CN=${name}`,
        '-out',
        `${base}.csr`,
      ]);
      await writeFile(`${base}.ext`, `subjectAltName=DNS:${name}\nbasicConstraints=CA:FALSE\n`);
      await execFileAsync(openssl, [
        'x509',
        '-req',
        '-in',
        `${base}.csr`,
        '-CA',
        ca,
        '-CAkey',
        ca,
        '-set_serial',
        '1',
        '-days',
        '1',
        '-extfile',
        `${base}.ext`,
        '-out',
        `${base}.pem`,
      ]);
      return `${base}.pem`;
    };
    const verify = (file) => spawnSync(openssl, ['verify', '-CAfile', ca, file]).status;
    assert.equal(verify(await leaf('localhost')), 0);
    assert.notEqual(verify(await leaf('login.microsoftonline.com')), 0);
  },
);

test(
  'a reused certificate without the name constraint is regenerated',
  { skip: openssl ? false : 'openssl is not installed' },
  async (t) => {
    const dir = await makeTemporaryDirectory(join(tmpdir(), 'paqvilo-tls-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const keyFile = join(dir, 'old.key');
    const certFile = join(dir, 'old.crt');
    await execFileAsync(openssl, [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyFile,
      '-out',
      certFile,
      '-days',
      '800',
      '-subj',
      '/CN=Unconstrained earlier CA',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-addext',
      'keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign',
      '-addext',
      'subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1',
    ]);
    const oldCert = await readFile(certFile, 'utf8');
    const file = join(dir, 'mirage.pem');
    await writeFile(file, oldCert + (await readFile(keyFile, 'utf8')));
    const replaced = await ensureCertificate(file);
    assert.notEqual(replaced.fingerprint256, new crypto.X509Certificate(oldCert).fingerprint256);
  },
);

test('a reused file is regenerated when it does not cover the requested hosts', async (t) => {
  const dir = await makeTemporaryDirectory(join(tmpdir(), 'paqvilo-tls-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'mirage.pem');
  const first = await ensureCertificate(file);
  const widened = await ensureCertificate(file, { hosts: ['127.0.0.1', 'localhost', 'mirage-extra.localhost'] });
  assert.notEqual(widened.fingerprint256, first.fingerprint256);
  assert.equal(new crypto.X509Certificate(widened.cert).checkHost('mirage-extra.localhost'), 'mirage-extra.localhost');
});

test('a reused file whose key does not match its certificate, or that does not parse, is regenerated', async (t) => {
  const dir = await makeTemporaryDirectory(join(tmpdir(), 'paqvilo-tls-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'mirage.pem');
  const one = createSelfSignedCertificate(),
    other = createSelfSignedCertificate();
  await writeFile(file, one.cert + other.key);
  const mismatched = await ensureCertificate(file);
  assert.notEqual(mismatched.fingerprint256, one.fingerprint256);
  assert.equal(
    new crypto.X509Certificate(mismatched.cert).checkPrivateKey(crypto.createPrivateKey(mismatched.key)),
    true,
  );
  assert.equal((await ensureCertificate(file)).fingerprint256, mismatched.fingerprint256, 'the replacement is reused');
  await writeFile(
    file,
    '-----BEGIN CERTIFICATE-----\nbm90IGEgY2VydGlmaWNhdGU=\n-----END CERTIFICATE-----\n' + other.key,
  );
  const unparsable = await ensureCertificate(file);
  assert.notEqual(unparsable.fingerprint256, mismatched.fingerprint256);
  assert.equal(await readFile(file, 'utf8'), unparsable.cert + unparsable.key, 'the replacement is written');
});

test('ensureCertificate(null) returns an in-memory CA with no file', async () => {
  const certificate = await ensureCertificate(null);
  assert.equal(certificate.file, null);
  assert.equal(new crypto.X509Certificate(certificate.cert).checkHost('localhost'), 'localhost');
});
