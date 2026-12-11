import { createPublicKey } from 'node:crypto';
import { jwtVerify } from 'jose';
import { ConfigurationError, GUID } from './config.mjs';

const MAX_KEY_BYTES = 16 * 1024;

export class DependencyError extends Error {
  constructor(service, status) {
    super(`${service} unavailable`);
    this.service = service;
    this.status = status;
  }
}

export async function readText(body, maxBytes) {
  if (!body) return '';
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        throw new Error('Response exceeds the size limit');
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

async function call(fetcher, service, url, options, parse, maxBytes = 128 * 1024) {
  let status;
  try {
    const response = await fetcher(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(5000) });
    status = response.status;
    if (response.ok) return parse(await readText(response.body, maxBytes));
    await response.body?.cancel();
  } catch {
    // The upstream error can include a credential, a contact record, or a raw response body.
  }
  throw new DependencyError(service, status);
}

function parseKey(pem) {
  if (
    Buffer.byteLength(pem) > MAX_KEY_BYTES ||
    !/^-----BEGIN ((?:RSA )?PUBLIC KEY)-----\r?\n(?:[A-Za-z0-9+/=]+\r?\n)+-----END \1-----$/.test(pem.trim())
  ) {
    throw new Error('Expected one PEM public key');
  }
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength < 2048) {
    throw new Error('Expected an RSA key of at least 2048 bits');
  }
  return key;
}

function pinnedKey(pem) {
  if (pem === undefined) return null;
  try {
    return parseKey(pem);
  } catch {
    throw new ConfigurationError('PORTAL_PUBLIC_KEY_PEM');
  }
}

export function portalVerifier(config, fetcher) {
  const pinned = pinnedKey(config.portalPublicKey);
  let pendingKey;
  function loadPublicKey() {
    // The public key endpoint is no-store. Share only a fetch already in progress so rotations can take effect.
    pendingKey ??= call(fetcher, 'portal_public_key', config.keyUrl, {}, parseKey, MAX_KEY_BYTES).finally(() => {
      pendingKey = undefined;
    });
    return pendingKey;
  }
  return async (token, nonce) => {
    const key = pinned ?? (await loadPublicKey());
    try {
      const { payload, protectedHeader } = await jwtVerify(token, key, {
        algorithms: ['RS256'],
        audience: config.portalClient,
        requiredClaims: ['iss', 'sub', 'aud', 'appid', 'exp'],
      });
      // Hosted Power Pages signs the nonce in the protected header; older Mirage releases used the payload.
      const { nonce: signedNonce = payload.nonce } = protectedHeader;
      if (
        typeof payload.iss === 'string' &&
        payload.iss.toLowerCase() === config.portalIssuer &&
        payload.aud === config.portalClient &&
        payload.appid === config.portalClient &&
        signedNonce === nonce &&
        (payload.nonce === undefined || payload.nonce === nonce) &&
        typeof payload.sub === 'string' &&
        GUID.test(payload.sub)
      ) {
        return payload.sub.toLowerCase();
      }
    } catch {
      // Invalid signatures, expired tokens, invalid registered claims and unsupported JOSE headers are client errors.
    }
    return null;
  };
}

function parseAccessToken(text) {
  const data = JSON.parse(text);
  if (typeof data?.access_token !== 'string' || !data.access_token || !/^bearer$/i.test(data.token_type)) {
    throw new Error('Expected an application access token');
  }
  return data;
}

export function dataversePermissions(config, fetcher) {
  let pendingGrant;
  let cached;

  async function accessToken() {
    if (cached?.usableUntil > Date.now()) return cached.token;
    const { url, options } = config.dataverseGrant;
    pendingGrant ??= call(fetcher, 'dataverse_token', url, options, parseAccessToken)
      .then(({ access_token, expires_in, expires_on }) => {
        const now = Date.now();
        const seconds = expires_on == null ? Number(expires_in) : Number(expires_on) - now / 1000;
        const usableUntil = now + (Number.isFinite(seconds) ? Math.max(0, Math.min(seconds, 3600) - 60) : 0) * 1000;
        cached = { token: access_token, usableUntil };
        return access_token;
      })
      .finally(() => {
        pendingGrant = undefined;
      });
    return pendingGrant;
  }

  return async (contactId) => {
    const url = new URL(`/api/data/v9.2/contacts(${contactId})`, config.dataverseOrigin);
    url.searchParams.set('$select', `contactid,statecode,${config.permissionColumn}`);
    const token = await accessToken();
    try {
      const contact = await call(
        fetcher,
        'dataverse_contact',
        url,
        {
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${token}`,
            'OData-MaxVersion': '4.0',
            'OData-Version': '4.0',
          },
        },
        JSON.parse,
      );
      if (typeof contact?.contactid !== 'string' || contact.contactid.toLowerCase() !== contactId) {
        throw new DependencyError('dataverse_contact');
      }
      return contact.statecode === 0 && contact[config.permissionColumn] === true;
    } catch (error) {
      if (error.status === 404) return false;
      if (error.status === 401 && cached?.token === token) cached = undefined;
      throw error;
    }
  };
}
