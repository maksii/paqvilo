// The public signing keys of the authority in another runtime (dataverse.trustedAuthority), and the file in which an
// authority publishes its own (dataverse.authorityFor.keysFile). The address of the keys comes from the settings alone:
// nothing in a token (iss, jku, x5u) can name another one.
import { createPublicKey, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import http from './node-builtins.mjs';
import path from 'node:path';
import { TOKEN_TIME_HEADER, watchAuthorityTime } from './authority-time.mjs';
import { DataError } from './data-error.mjs';
import { readRawBody } from './http-body.mjs';

const TIMEOUT_MS = 5000;
const MAX_BYTES = 256 * 1024;
const MIN_RSA_BITS = 2048;

const decoded = (part) => {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
};
/** The header and claims of a bearer value, unverified: they only choose what the token is checked against. */
export function readBearer(header) {
  const parts = (/^Bearer\s+(\S+)$/i.exec(header ?? '')?.[1] ?? '').split('.');
  return parts.length === 3 ? { head: decoded(parts[0]), claims: decoded(parts[1]) } : null;
}

/** kid -> KeyObject of a JWKS document. A document with a private key or without a usable key is refused. */
export function publicKeys(document) {
  const keys = Array.isArray(document?.keys) ? document.keys : [];
  if (keys.some((key) => key && typeof key === 'object' && 'd' in key)) throw new Error('it holds a private key');
  const found = new Map();
  for (const { kty, kid, n, e } of keys.filter((key) => key?.kty === 'RSA' && typeof key.kid === 'string')) {
    const key = createPublicKey({ key: { kty, n, e }, format: 'jwk' });
    if (key.asymmetricKeyDetails.modulusLength >= MIN_RSA_BITS) found.set(kid, key);
  }
  if (!found.size) throw new Error('it holds no RSA signing key');
  return found;
}

/** `{ document, time }`: the keys, and the time in the authority's tokens (null: the time of the computer). */
export async function readKeys({ keysUrl, keysFile }) {
  if (keysFile) return { document: JSON.parse(await readFile(keysFile, 'utf8')) };
  // A connection of its own: one kept from before a restart of the authority would fail. A redirect is not followed.
  const response = await new Promise((resolve, reject) => {
    http.get(keysUrl, { agent: false, signal: AbortSignal.timeout(TIMEOUT_MS) }, resolve).on('error', reject);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw new Error(`it answered ${response.statusCode}`);
  }
  const tooLarge = () => new Error('its answer is too large');
  const document = JSON.parse((await readRawBody(response, { maximum: MAX_BYTES, tooLarge })).toString('utf8'));
  const time = Date.parse(response.headers[TOKEN_TIME_HEADER] ?? '');
  return { document, time: Number.isNaN(time) ? null : time };
}

/**
 * settings: dataverse.trustedAuthority. The keys are read when a token of a listed issuer names a key that is not known:
 * at the first token, and after the authority was started again with a new key. What was read replaces what was known, so
 * the key of an authority that is gone is not trusted any longer. Reads that overlap are one read.
 */
export function createTrustedKeys({ issuers, keysUrl, keysFile }, { tenantId, log = () => {}, clock, report }) {
  const issuerOf = new Map(issuers.map((origin) => [`${origin}/${tenantId}/`, origin]));
  let keys = new Map();
  let reading = null;
  const source = { keysUrl, keysFile };
  // A file of keys does not tell the time of its authority.
  const watch =
    clock && report && keysUrl
      ? watchAuthorityTime({ clock, authority: issuers[0], read: () => readKeys(source), report })
      : null;
  const refresh = () =>
    (reading ??= readKeys(source)
      .then(({ document, time }) => {
        keys = publicKeys(document);
        watch?.compare(time);
      })
      .finally(() => {
        reading = null;
      }));
  const issuerIn = (header) => {
    const claims = readBearer(header)?.claims;
    return (typeof claims?.iss === 'string' && issuerOf.get(claims.iss)) || null;
  };
  return {
    /** The listed origin that a bearer names as its issuer, or null. */
    issuerIn,
    keyOf: (kid) => keys.get(kid),
    watch,
    /** Reads the keys that a bearer needs, before the synchronous check. Throws a 503 when they cannot be read. */
    async prepare(header) {
      if (!issuerIn(header)) return;
      const { kid } = readBearer(header).head ?? {};
      if (typeof kid !== 'string' || keys.has(kid)) return;
      try {
        await refresh();
      } catch (error) {
        // The code of a DOMException such as a timeout is a number that says nothing.
        const { code, message: text } = error?.cause ?? error ?? {};
        const reason = typeof code === 'string' ? code : text;
        const message =
          `The keys of the trusted authority ${issuers[0]} cannot be read from ${keysUrl ?? keysFile} (${reason}). ` +
          'Start the runtime that is the authority of this tenant.';
        log('dataverse authority keys unavailable', { hint: message });
        throw new DataError(message, 503, 'ServiceUnavailable');
      }
    },
  };
}

/** Writes the public keys where another runtime reads them; a reader never sees half a file. */
export async function publishKeys(file, jwks) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await mkdir(path.dirname(file), { recursive: true });
  try {
    await writeFile(temporary, `${JSON.stringify(jwks, null, 2)}\n`);
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}
