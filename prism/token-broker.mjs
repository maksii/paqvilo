import { timingSafeEqual } from 'node:crypto';
import { prismError } from './state.mjs';
import { upstreamTokenEndpoint } from './connections.mjs';
import { matchesMirageAuthority, mirageDataverse } from './mirage-targets.mjs';

const ROUTE = /^\/_prism\/oauth\/([0-9a-f-]{36})\/token$/;
const MAX_FORM = 16 * 1024;

/**
 * Credentials Prism holds in memory for this run: secrets it issued through a Mirage administration API. They are
 * never written to disk or returned to a browser.
 */
export class SecretVault {
  constructor() {
    this.entries = new Map();
  }
  set(connectionId, entry) {
    this.entries.set(connectionId, entry);
  }
  get(connectionId) {
    return this.entries.get(connectionId) ?? null;
  }
  delete(connectionId) {
    this.entries.delete(connectionId);
  }
  values() {
    return [...this.entries.entries()];
  }
}

/** The client secret for a Prism-credentialed connection: issued by Mirage (vault) or read from a named variable. */
function secretFor(connection, vault, env) {
  if (connection.auth.type === 'mirage-application') {
    const entry = vault.get(connection.id);
    if (!entry || entry.appId !== connection.auth.clientId)
      throw prismError(
        'Prism holds no secret for this Mirage connection in this run. Reconnect it from Connections.',
        'connection_secret_missing',
        401,
      );
    return entry.secret;
  }
  if (connection.auth.type === 'client-secret') {
    const secret = env[connection.auth.secretEnvironmentVariable];
    if (typeof secret !== 'string' || !secret)
      throw prismError(
        `Set ${connection.auth.secretEnvironmentVariable} in the environment that runs Prism.`,
        'connection_secret_missing',
        401,
      );
    return secret;
  }
  throw prismError('This connection signs in through Refract, not through Prism.', 'connection_not_brokered', 400);
}

/** Requests an organization token with client credentials from the connection's own authority. */
async function acquireToken(connection, { vault, env = process.env, signal } = {}) {
  // A running tool may refresh a token before the next discovery poll. Recheck the pinned runtime first.
  if (connection.mirage?.adminUrl) {
    const { adminUrl, stateFile } = connection.mirage;
    const runtime = await mirageDataverse(adminUrl, { stateFile, signal }).catch(() => null);
    if (runtime?.origin !== connection.url || !matchesMirageAuthority(runtime, connection.auth))
      throw prismError(
        'The Mirage runtime or its sign-in authority changed. Reconnect in Prism.',
        'mirage_state_changed',
        401,
      );
  }
  const response = await fetch(upstreamTokenEndpoint(connection), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: connection.auth.clientId,
      client_secret: secretFor(connection, vault, env),
      scope: `${connection.url}/.default`,
    }),
    redirect: 'error',
    signal: signal ?? AbortSignal.timeout(30_000),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || typeof body?.access_token !== 'string' || !body.access_token) {
    throw prismError(
      'The authority refused the token request.',
      'token_request_failed',
      response.status === 400 || response.status === 401 ? 401 : 502,
    );
  }
  // Match Refract's bearer-token contract. In particular, never turn an absent or expired lifetime into a fresh hour.
  const lifetime = body.expires_in;
  const expiresIn = typeof lifetime === 'string' && /^\d+$/.test(lifetime) ? Number(lifetime) : lifetime;
  if (
    typeof body.token_type !== 'string' ||
    body.token_type.toLowerCase() !== 'bearer' ||
    !Number.isSafeInteger(expiresIn) ||
    expiresIn <= 0 ||
    /[\s\p{Cc}]/u.test(body.access_token)
  )
    throw prismError('The authority did not return a valid bearer token and expiry.', 'token_invalid_response', 502);
  return { accessToken: body.access_token, expiresIn };
}

const oauthError = (res, status, error, description) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error, error_description: description }));
};

async function form(req) {
  if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers['content-type'] ?? '')) return null;
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_FORM) return null;
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

// Compared as bytes: a value with as many characters but more bytes (non-ASCII) must not reach timingSafeEqual.
const sameKey = (value, key) => {
  if (typeof value !== 'string') return false;
  const given = Buffer.from(value);
  const expected = Buffer.from(key);
  return given.length === expected.length && timingSafeEqual(given, expected);
};

/**
 * The OAuth token endpoint Refract calls for Prism-credentialed connections: `POST /_prism/oauth/<id>/token` with
 * client credentials, where the client id tracks the connection's current sign-in and the secret is this run's broker key.
 * Returns false for any other route so the server can continue routing.
 */
export function tokenBroker({ store, vault, key, env = process.env }) {
  return async (req, res, pathname) => {
    const match = ROUTE.exec(pathname);
    if (!match) return false;
    if (req.method !== 'POST') {
      oauthError(res, 405, 'invalid_request', 'Use POST.');
      return true;
    }
    // Refract calls from its own process; a browser page has no business with this endpoint.
    if (req.headers.origin || req.headers['sec-fetch-site']) {
      oauthError(res, 403, 'invalid_request', 'Browser requests are refused.');
      return true;
    }
    const values = await form(req);
    if (values?.get('grant_type') !== 'client_credentials') {
      oauthError(res, 400, 'unsupported_grant_type', 'Send a client_credentials form.');
      return true;
    }
    if (!sameKey(values.get('client_secret'), key)) {
      oauthError(res, 401, 'invalid_client', 'Unknown client or secret.');
      return true;
    }
    let connection;
    try {
      connection = await store.get(match[1]);
    } catch {
      oauthError(res, 401, 'invalid_client', 'Unknown client or secret.');
      return true;
    }
    if (values.get('client_id') !== (connection.refract?.brokerClientId ?? connection.id)) {
      oauthError(res, 401, 'invalid_client', 'Unknown client or secret.');
      return true;
    }
    if (values.get('scope') !== `${connection.url}/.default`) {
      oauthError(res, 400, 'invalid_scope', 'The scope does not match the connection organization.');
      return true;
    }
    try {
      const token = await acquireToken(connection, { vault, env });
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', pragma: 'no-cache' });
      res.end(JSON.stringify({ token_type: 'Bearer', access_token: token.accessToken, expires_in: token.expiresIn }));
    } catch (error) {
      oauthError(res, error.status === 401 ? 401 : 502, 'invalid_client', error.message);
    }
    return true;
  };
}
