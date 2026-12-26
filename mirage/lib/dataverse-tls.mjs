import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { runSync } from '../../lense/child-output.mjs';
import { restrictToCurrentUser } from './flow-vault.mjs';
import { keepOriginal } from './start-writes.mjs';
import { waitOutSharingHold } from './record-file-lease.mjs';

// Self-signed loopback certificate for the Dataverse simulator. Node has no X.509 creation API,
// so the DER structure is encoded here. Trust it with NODE_EXTRA_CA_CERTS, the `ca` option or REQUESTS_CA_BUNDLE.
const DAY_MS = 86_400_000;
const RENEW_BEFORE_MS = 7 * DAY_MS;
const SHA256_WITH_RSA = '1.2.840.113549.1.1.11';
const DEFAULT_COMMON_NAME = 'Paqvilo Mirage Dataverse simulator';
const DEFAULT_HOSTS = ['127.0.0.1', '::1', 'localhost'];

// ---- DER encoding

function length(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag, body) {
  const content = Buffer.from(body);
  return Buffer.concat([Buffer.from([tag]), length(content.length), content]);
}

const seq = (...items) => tlv(0x30, Buffer.concat(items));
const set = (...items) => tlv(0x31, Buffer.concat(items));
const bool = (value) => tlv(0x01, [value ? 0xff : 0x00]);
const nul = () => tlv(0x05, []);
const octetString = (bytes) => tlv(0x04, bytes);
const utf8String = (text) => tlv(0x0c, Buffer.from(text, 'utf8'));
const bitString = (bytes, unusedBits = 0) => tlv(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]));
const contextTag = (n, bytes, constructed = true) => tlv((constructed ? 0xa0 : 0x80) | n, bytes);

// Minimal two's-complement INTEGER for a non-negative bigint, number or byte buffer.
function integer(value) {
  let bytes = value;
  if (!Buffer.isBuffer(value)) {
    if (BigInt(value) < 0n) throw new Error('negative INTEGER is not supported');
    const hex = BigInt(value).toString(16);
    bytes = Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex');
  }
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0 && bytes[start + 1] < 0x80) start += 1;
  bytes = bytes.subarray(start);
  if (bytes[0] & 0x80) bytes = Buffer.concat([Buffer.alloc(1), bytes]);
  return tlv(0x02, bytes);
}

function oid(dotted) {
  const [first, second, ...rest] = dotted.split('.').map(Number);
  const out = [40 * first + second];
  for (const arc of rest) {
    const groups = [arc % 128];
    for (let v = Math.floor(arc / 128); v > 0; v = Math.floor(v / 128)) groups.unshift((v % 128) | 0x80);
    out.push(...groups);
  }
  return tlv(0x06, out);
}

// UTCTime for years 1950-2049, GeneralizedTime otherwise (RFC 5280 section 4.1.2.5).
function time(date) {
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  const year = date.getUTCFullYear();
  const rest = [
    date.getUTCMonth() + 1,
    date.getUTCDate(),
    date.getUTCHours(),
    date.getUTCMinutes(),
    date.getUTCSeconds(),
  ]
    .map((n) => pad(n))
    .join('');
  return year >= 1950 && year < 2050
    ? tlv(0x17, Buffer.from(`${pad(year % 100)}${rest}Z`, 'ascii'))
    : tlv(0x18, Buffer.from(`${pad(year, 4)}${rest}Z`, 'ascii'));
}

// Named-bit BIT STRING: trailing unused bits are counted in the first byte, as DER requires.
function namedBits(bits) {
  const last = Math.max(...bits);
  const bytes = Buffer.alloc((last >> 3) + 1);
  for (const bit of bits) bytes[bit >> 3] |= 0x80 >> (bit & 7);
  return bitString(bytes, 7 - (last & 7));
}

const extension = (id, value, critical = false) => seq(oid(id), ...(critical ? [bool(true)] : []), octetString(value));

function ipv6Bytes(host) {
  const groups = (text) => (text ? text.split(':') : []);
  const [head, tail] = host.split('::');
  const words =
    tail === undefined
      ? groups(head)
      : [...groups(head), ...new Array(8 - groups(head).length - groups(tail).length).fill('0'), ...groups(tail)];
  return Buffer.from(words.flatMap((hex) => [Number.parseInt(hex, 16) >> 8, Number.parseInt(hex, 16) & 0xff]));
}

const ipBytes = (host) => (isIP(host) === 4 ? Buffer.from(host.split('.').map(Number)) : ipv6Bytes(host));

// GeneralName: [7] iPAddress for literal IPs, [2] dNSName otherwise (both IMPLICIT, so primitive tags).
function generalName(host) {
  if (isIP(host)) return contextTag(7, ipBytes(host), false);
  return contextTag(2, Buffer.from(host, 'ascii'), false);
}

// A permitted subtree for one host: an IP address with an all-ones mask, or the DNS name.
const permittedSubtree = (host) =>
  seq(
    isIP(host)
      ? contextTag(7, Buffer.concat([ipBytes(host), Buffer.alloc(ipBytes(host).length, 0xff)]), false)
      : generalName(host),
  );

// DER of the nameConstraints OID (2.5.29.30): a reused certificate without it predates the constraint and is regenerated.
const NAME_CONSTRAINTS_OID = Buffer.from('0603551d1e', 'hex');

function pem(label, der) {
  return `-----BEGIN ${label}-----\n${der
    .toString('base64')
    .match(/.{1,64}/g)
    .join('\n')}\n-----END ${label}-----\n`;
}

// ---- certificate

export function createSelfSignedCertificate({
  commonName,
  hosts = DEFAULT_HOSTS,
  days = 825,
  modulusLength = 2048,
  clock = () => Date.now(),
} = {}) {
  const now = clock();
  const notBefore = new Date(Math.floor((now - 3_600_000) / 1000) * 1000);
  const notAfter = new Date(Math.floor((now + days * DAY_MS) / 1000) * 1000);
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  // For RSA the subjectPublicKey BIT STRING content is exactly the PKCS#1 RSAPublicKey DER.
  const keyIdentifier = createHash('sha1') // NOSONAR: non-security hash used for identity or checksums
    .update(publicKey.export({ type: 'pkcs1', format: 'der' }))
    .digest();
  const algorithm = seq(oid(SHA256_WITH_RSA), nul());
  // A client that trusts the CAs of several organizations finds the one to check by its subject, so each CA has its own.
  const subject = commonName ?? `${DEFAULT_COMMON_NAME} ${keyIdentifier.toString('hex', 0, 8)}`;
  const name = seq(set(seq(oid('2.5.4.3'), utf8String(subject))));
  const serial = randomBytes(16);
  serial[0] &= 0x7f;
  const extensions = seq(
    extension('2.5.29.19', seq(bool(true), integer(0)), true), // basicConstraints: CA:TRUE, pathLenConstraint 0 (no sub-CAs)
    extension('2.5.29.15', namedBits([0, 2, 5]), true), // keyUsage: digitalSignature, keyEncipherment, keyCertSign
    extension('2.5.29.17', seq(...hosts.map(generalName))), // subjectAltName
    extension('2.5.29.14', octetString(keyIdentifier)), // subjectKeyIdentifier
    // nameConstraints (critical): the CA can only vouch for the requested hosts, never login.microsoftonline.com or a live organisation.
    ...(hosts.length
      ? [extension('2.5.29.30', seq(contextTag(0, Buffer.concat(hosts.map(permittedSubtree)))), true)]
      : []),
  );
  const tbs = seq(
    contextTag(0, integer(2)), // v3
    integer(serial),
    algorithm,
    name,
    seq(time(notBefore), time(notAfter)),
    name,
    spki,
    contextTag(3, extensions),
  );
  const der = seq(tbs, algorithm, bitString(sign('sha256', tbs, privateKey)));
  const cert = pem('CERTIFICATE', der);
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert,
    fingerprint256: new X509Certificate(cert).fingerprint256,
    notAfter: notAfter.toISOString(),
  };
}

// Reuse the PEM file (cert + key) when it parses, matches its key, is valid for more than 7 days, names every
// requested host and carries the name constraint (certificates minted before it was added are replaced).
async function readUsable(file, clock, hosts) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const certPem = text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----\n?/)?.[0];
  const keyPem = text.match(/-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----\n?/)?.[0];
  if (!certPem || !keyPem) return null;
  try {
    const cert = new X509Certificate(certPem);
    const notAfter = new Date(cert.validTo);
    if (!cert.checkPrivateKey(createPrivateKey(keyPem))) return null;
    if (!(notAfter.getTime() - clock() > RENEW_BEFORE_MS)) return null; // NOSONAR: operand can be NaN or undefined, the negated test differs
    if (!hosts.every((host) => (isIP(host) ? cert.checkIP(host) : cert.checkHost(host)) !== undefined)) return null;
    if (hosts.length && !Buffer.from(cert.raw).includes(NAME_CONSTRAINTS_OID)) return null;
    return { key: keyPem, cert: certPem, fingerprint256: cert.fingerprint256, notAfter: notAfter.toISOString() };
  } catch {
    return null;
  }
}

/** The public trust file beside a CA file: its certificate only, for clients that take a CA bundle path. */
const trustCertificateFileOf = (file) => `${String(file).replace(/\.pem$/i, '')}.crt`;

// The certificate alone, without the key: a client trusts this file and never holds the CA's private key.
async function writeTrustCertificate(file, cert, beside) {
  const trust = trustCertificateFileOf(file);
  const current = await readFile(trust, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (current !== cert) {
    if (beside) await keepOriginal(trust, { inMemory: true });
    await writeFile(trust, cert, { mode: 0o644 });
  }
  return trust;
}

// A reused CA may sit in a folder Mirage cannot write (a read-only mount): the listener still starts, with no trust
// file reported, rather than naming a stale one.
async function writeTrustCertificateIfAllowed(file, cert, beside) {
  try {
    return await writeTrustCertificate(file, cert, beside);
  } catch (error) {
    if (['EACCES', 'EPERM', 'EROFS'].includes(error.code)) return null;
    throw error;
  }
}

// The CA's private key is for the current user only. Windows ignores POSIX modes and gives a new file its folder's
// permissions, so the file gets an access list of its own there. A folder without permissions (FAT, some shares) or a
// read-only one keeps what it has, with a warning.
export async function restrictKeyFile(file) {
  try {
    if (process.platform !== 'win32') await chmod(file, 0o600);
    else restrictToCurrentUser(file);
  } catch (error) {
    if (process.platform === 'win32' && restrictWithIcacls(file)) return;
    process.emitWarning(
      `Other users of this computer may be able to read ${file}: its permissions cannot be changed.`,
      {
        code: 'PAQVILO_KEY_FILE_PERMISSIONS',
        detail: error.message,
      },
    );
  }
}

const systemTool = (name, ...args) =>
  runSync(join(process.env.SystemRoot ?? String.raw`C:\Windows`, 'System32', name), args, {
    encoding: 'utf8',
    windowsHide: true,
  });

/** The security identifier of the account that runs Mirage on Windows; undefined when it cannot be found out. */
const currentAccount = () => /"(S-[\d-]+)"/.exec(systemTool('whoami.exe', '/user', '/fo', 'csv', '/nh').stdout)?.[1];

// The same as restrictToCurrentUser, for a session in which Windows PowerShell does not run or may not change access lists.
// The file counts as private only when its access list then says so.
function restrictWithIcacls(file) {
  const account = currentAccount();
  if (account) systemTool('icacls.exe', resolve(file), '/inheritance:r', '/grant:r', `*${account}:F`);
  return isRestricted(file);
}

// Whether the one entry of a Windows file's access list is the current user's, set on the file with full access. The
// account is compared by its security identifier: icacls prints names in the console's code page, which has no
// characters for many of them. Whatever cannot be found out counts as not private, so the file is restricted then.
function isRestricted(file) {
  try {
    const target = resolve(file),
      listed = systemTool('icacls.exe', target),
      [entry, ...others] = listed.stdout
        .trim()
        .split(/\r?\n\s*\r?\n/)[0]
        .split('\n');
    // An entry taken from the folder has (I) before its rights.
    if (listed.status !== 0 || others.length || !entry.trim().endsWith(':(F)')) return false;
    const account = currentAccount();
    if (!account) return false;
    // The answer names the file only when an entry of its access list is this account's.
    const found = systemTool('icacls.exe', target, '/findsid', `*${account}`);
    return found.status === 0 && found.stdout.includes(sep + basename(target));
  } catch {
    return false;
  }
}

// A null file keeps the CA in memory only: nothing is written where another local user could plant a key or a
// certificate to trust. A file also gets its public trust file (trustCertificateFileOf), rewritten when the CA changes.
// A `shared` file is one several runtimes use: a start that fails afterwards leaves it, as another may have read it.
export async function ensureCertificate(file, options = {}) {
  const clock = options.clock ?? (() => Date.now()),
    beside = !options.shared;
  if (!file) return { ...createSelfSignedCertificate(options), file: null, trustFile: null };
  const reused = await readUsable(file, clock, options.hosts ?? DEFAULT_HOSTS);
  // A new file is always restricted; only a reused one can be private already.
  if (reused && (process.platform !== 'win32' || !isRestricted(file))) await restrictKeyFile(file);
  if (reused) return { ...reused, file, trustFile: await writeTrustCertificateIfAllowed(file, reused.cert, beside) };
  const generated = createSelfSignedCertificate(options);
  if (beside) await keepOriginal(file);
  await mkdir(dirname(file), { recursive: true });
  // Written under a temporary name: the key exists only in a file that is already private, and a reader never sees a part.
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, '', { mode: 0o600 });
    await restrictKeyFile(temporary);
    await writeFile(temporary, `${generated.cert}${generated.key}`);
    await waitOutSharingHold(file, () => rename(temporary, file));
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return { ...generated, file, trustFile: await writeTrustCertificate(file, generated.cert, beside) };
}
