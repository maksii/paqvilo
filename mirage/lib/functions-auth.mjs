// The opt-in authentication gate of the local Functions host, after App Service authentication with "Require authentication"
// and HTTP 401 for unauthenticated requests. It takes access tokens of the local authority only.
import { verify } from 'node:crypto';
import { TOKEN_SKEW_MS } from './authority-time.mjs';
import { publicKeys, readBearer, readKeys } from './dataverse-trusted-keys.mjs';

const PROVIDER = 'aad';
// The two names of the platform's claim mapping that Microsoft documents for this header; the others keep the token's name.
const CLAIM_TYPES = {
  tid: 'http://schemas.microsoft.com/identity/claims/tenantid',
  oid: 'http://schemas.microsoft.com/identity/claims/objectidentifier',
};

class Refusal extends Error {}
const requireThat = (condition, reason) => {
  if (!condition) throw new Refusal(reason);
};

// Set by the platform only: with the gate on, a caller must not state an identity itself.
const RESERVED = /^x-ms-(?:client-principal|token-)/;
/** The headers of a request without those that state an identity. */
export const withoutIdentity = (headers) =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => !RESERVED.test(name)));

const text = (value) => (typeof value === 'string' ? value : JSON.stringify(value));
/** The identity headers of a checked token. An application has no user name, so it gets no name header. */
export function identityHeaders(claims) {
  const principal = {
    auth_typ: PROVIDER,
    claims: Object.entries(claims).flatMap(([name, value]) =>
      [value]
        .flat()
        .map((item) => ({ typ: Object.hasOwn(CLAIM_TYPES, name) ? CLAIM_TYPES[name] : name, val: text(item) })),
    ),
    name_typ: 'name',
    role_typ: 'roles',
  };
  const id = claims.oid ?? claims.sub;
  const name = claims.upn ?? claims.name;
  return {
    'x-ms-client-principal': Buffer.from(JSON.stringify(principal), 'utf8').toString('base64'),
    ...(id !== undefined && { 'x-ms-client-principal-id': text(id) }),
    ...(name !== undefined && { 'x-ms-client-principal-name': text(name) }),
    'x-ms-client-principal-idp': PROVIDER,
  };
}

/**
 * `authority`: the address of the local authority with its tenant, where the keys are read. `issuers`: other origins under
 * which it issues tokens. `audiences`: the accepted `aud` values; none accepts every audience.
 * → `check(header)`: `{ claims }`, or `{ refused }` with the reason, which is null when there is no bearer token.
 */
export function createTokenCheck({ authority, issuers = [], audiences = [] }, { log = () => {} } = {}) {
  const { origin, pathname } = new URL(authority);
  const tenant = pathname.replaceAll('/', '');
  const accepted = new Set([origin, ...issuers].map((item) => `${item}/${tenant}/`));
  const keysUrl = `${origin}/${tenant}/discovery/v2.0/keys`;

  /** Read for each token: the authority can restart with another key, and its server time can move at any moment. */
  async function signing() {
    try {
      const { document, time } = await readKeys({ keysUrl });
      return { keys: publicKeys(document), now: time ?? Date.now() };
    } catch (error) {
      log(
        'warn',
        `Authentication refuses requests: the keys at ${keysUrl} cannot be read (${error.code ?? error.message}).`,
      );
      throw new Refusal('The signing keys of the local authority cannot be read');
    }
  }

  async function validate(header) {
    const { head, claims } = readBearer(header) ?? {};
    requireThat(
      claims && typeof claims === 'object' && head?.alg === 'RS256',
      'The token is not an RS256 JSON Web Token',
    );
    const { keys, now } = await signing();
    const [signed, signature] = /^Bearer\s+(\S+)\.([^.\s]*)$/i.exec(header).slice(1);
    const key = keys.get(head.kid);
    requireThat(
      key && verify('sha256', Buffer.from(signed), key, Buffer.from(signature, 'base64url')),
      'The signature is not of the local authority',
    );
    requireThat(accepted.has(claims.iss), 'The issuer is not the local authority');
    requireThat(Number.isFinite(claims.exp), 'The token has no expiry');
    requireThat(claims.exp * 1000 + TOKEN_SKEW_MS > now, 'The token is expired');
    requireThat(claims.nbf === undefined || claims.nbf * 1000 - TOKEN_SKEW_MS <= now, 'The token is not valid yet');
    requireThat(
      !audiences.length || [claims.aud].flat().some((item) => audiences.includes(item)),
      'The audience is not allowed',
    );
    return claims;
  }

  return async function check(header) {
    if (!/^Bearer\s/i.test(header ?? '')) return { refused: null };
    try {
      return { claims: await validate(header) };
    } catch (error) {
      if (error instanceof Refusal) return { refused: error.message };
      throw error;
    }
  };
}

/** The 401 with its challenge (RFC 6750). Its empty body is a local choice: what the platform sends is not recorded. */
export function challenge(response, refused) {
  const reason = refused ? ` error="invalid_token", error_description="${refused}"` : '';
  return response.writeHead(401, { 'www-authenticate': `Bearer${reason}`, 'content-length': '0' }).end();
}
