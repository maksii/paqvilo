import { createPublicKey } from 'node:crypto';
import { jwtVerify } from 'jose';
import { ConfigurationError, GUID } from './config.mjs';

const MAX_KEY_BYTES = 16 * 1024;
const UPSTREAM_TIMEOUT_MS = 5_000;
const MAX_ERROR_BYTES = 8 * 1024;

export class DependencyError extends Error {
  constructor(service, failure, status, details = {}) {
    super(`${service} unavailable`);
    this.service = service;
    this.failure = failure;
    this.status = status;
    this.details = details;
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
        void reader.cancel().catch(() => {});
        throw new Error('Response exceeds the size limit');
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

async function dataverseErrorDetails(response) {
  const requestId = response.headers.get('x-ms-service-request-id');
  const retryAfter = response.headers.get('retry-after');
  let code;
  try {
    const data = JSON.parse(await readText(response.body, MAX_ERROR_BYTES));
    if (typeof data?.error?.code === 'string' && /^0x[a-f\d]{8}$/i.test(data.error.code)) code = data.error.code;
  } catch {
    // The upstream body can contain a contact record or diagnostic text. Only keep the validated code.
  }
  return {
    ...(requestId && GUID.test(requestId) && { upstreamRequestId: requestId }),
    ...(code && { upstreamCode: code }),
    ...(response.status === 429 && retryAfter && /^\d{1,9}$/.test(retryAfter) && { retryAfter }),
  };
}

async function call(fetcher, service, url, options, parse, maxBytes = 128 * 1024) {
  const signal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
  let response;
  try {
    response = await fetcher(url, { ...options, redirect: 'error', signal });
  } catch {
    throw new DependencyError(service, signal.aborted ? 'timeout' : 'network');
  }
  if (!response.ok) {
    const details = service === 'dataverse_contact' ? await dataverseErrorDetails(response) : {};
    if (service !== 'dataverse_contact') void response.body?.cancel().catch(() => {});
    throw new DependencyError(service, 'http', response.status, details);
  }
  try {
    const body = await readText(response.body, maxBytes);
    return parse(body);
  } catch {
    throw new DependencyError(service, signal.aborted ? 'timeout' : 'invalid_response', response.status);
  }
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
    // Discover the current key for each request, sharing only a fetch already in progress.
    pendingKey ??= call(fetcher, 'portal_public_key', config.keyUrl, {}, parseKey, MAX_KEY_BYTES).finally(() => {
      pendingKey = undefined;
    });
    return pendingKey;
  }
  return async (token, nonce) => {
    try {
      // jose checks the envelope and allowed algorithm before invoking the key resolver.
      const { payload, protectedHeader } = await jwtVerify(token, pinned ?? loadPublicKey, {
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
    } catch (error) {
      if (error instanceof DependencyError) throw error;
      // Invalid signatures, expired tokens, invalid registered claims and unsupported JOSE headers are client errors.
    }
    return null;
  };
}

function parseAccessToken(text) {
  const data = JSON.parse(text);
  if (
    typeof data?.access_token !== 'string' ||
    !/^[A-Za-z0-9._~+/-]+=*$/.test(data.access_token) ||
    typeof data.token_type !== 'string' ||
    !/^bearer$/i.test(data.token_type)
  ) {
    throw new Error('Expected an application access token');
  }
  return data;
}

export function dataversePermissions(config, fetcher) {
  let pendingGrant;
  let cached;

  async function accessToken() {
    if (cached?.usableUntil > Date.now()) return cached;
    const { url, options } = config.dataverseGrant;
    pendingGrant ??= call(fetcher, 'dataverse_token', url, options, parseAccessToken)
      .then(({ access_token, expires_in, expires_on }) => {
        const now = Date.now();
        const seconds = expires_on == null ? Number(expires_in) : Number(expires_on) - now / 1000;
        const usableUntil = now + (Number.isFinite(seconds) ? Math.max(0, Math.min(seconds, 3600) - 60) : 0) * 1000;
        cached = { token: access_token, usableUntil };
        return cached;
      })
      .finally(() => {
        pendingGrant = undefined;
      });
    return pendingGrant;
  }

  async function readContact(contactId, grant) {
    const url = new URL(`/api/data/v9.2/contacts(${contactId})`, config.dataverseOrigin);
    url.searchParams.set('$select', `contactid,statecode,${config.permissionColumn}`);
    try {
      const contact = await call(
        fetcher,
        'dataverse_contact',
        url,
        {
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${grant.token}`,
            'If-None-Match': 'null',
            'OData-MaxVersion': '4.0',
            'OData-Version': '4.0',
          },
        },
        JSON.parse,
      );
      if (typeof contact?.contactid !== 'string' || contact.contactid.toLowerCase() !== contactId) {
        throw new DependencyError('dataverse_contact', 'subject_mismatch', 200);
      }
      return contact.statecode === 0 && contact[config.permissionColumn] === true;
    } catch (error) {
      if (error.status === 404) return false;
      if (error.status === 401 && cached === grant) cached = undefined;
      throw error;
    }
  }

  return async (contactId, deadline) => {
    const wasCached = cached?.usableUntil > Date.now();
    const grant = await accessToken();
    try {
      return await readContact(contactId, grant);
    } catch (error) {
      // A cached grant can be revoked before expiry. Refresh once and only if both requests fit the action budget.
      if (error.status !== 401 || !wasCached || deadline - performance.now() < 2 * UPSTREAM_TIMEOUT_MS) throw error;
      return readContact(contactId, await accessToken());
    }
  };
}
