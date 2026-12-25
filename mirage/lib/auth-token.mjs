import { createPrivateKey, createPublicKey, createSign, generateKeyPair, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseCookies } from './auth-session.mjs';
import { normalizeThumbprint } from './implicit-grant-settings.mjs';
import { CONTEXT_LANGUAGE_COOKIE } from './portal-languages.mjs';
import { respondedJson } from './private-site-challenge.mjs';
import { uuidV5 } from './uuid-v5.mjs';

/*
 * OAuth 2.0 implicit grant endpoints of the portal:
 * POST /_services/auth/token issues an ID token (RS256 JWT) for the signed-in contact and
 * GET /_services/auth/publickey returns the key that validates it. Contract: optional client_id
 * (registered in ImplicitGrantFlow/RegisteredClientId, added as aud and appid), state
 * (returned as a response header), nonce (signed JWT header) and response_type=token; expires_in
 * header; validity ImplicitGrantFlow/TokenExpirationTime seconds (default 900, 60..3600);
 * Connector/ImplicitGrantFlowEnabled=False turns the flow off; errors are JSON documents
 * with ErrorId, ErrorMessage, Timestamp and CorrelationId. client_id is at most 36 letters,
 * digits and hyphens; state and nonce are at most 20 characters each
 * (https://learn.microsoft.com/power-pages/security/oauth-implicit-grant-flow#token-endpoint-details).
 * The platform signs with its site certificate, or with the uploaded custom certificate that
 * CustomCertificates/ImplicitGrantflow names by thumbprint. Locally, the implicitGrant.signingKeys setting
 * (implicit-grant-settings.mjs) supplies private key files; without one, the site has a generated key
 * (site-signing-key.mjs).
 */

const base64Url = (value) => Buffer.from(value).toString('base64url');
const setting = (portal, name) =>
  Object.entries(portal?.settings ?? {}).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
const enabled = (portal) =>
  !/^false$/i.test(String(setting(portal, 'Connector/ImplicitGrantFlowEnabled') ?? 'true').trim());

function tokenLifetime(portal) {
  const value = String(setting(portal, 'ImplicitGrantFlow/TokenExpirationTime') ?? '').trim();
  if (!/^\d+$/.test(value)) return 900;
  return Math.min(Math.max(Number(value), 60), 3600);
}

// Custom certificates hold an RSA private key of at least 2048 bits
// (https://learn.microsoft.com/power-apps/maker/portals/admin/manage-custom-certificates#add-new-certificate).
const MINIMUM_KEY_BITS = 2048;
export const keyFileError = (file, reason) =>
  Object.assign(new Error(`The implicit grant signing key file ${file} ${reason}`), {
    code: 'IMPLICIT_GRANT_SIGNING_KEY_INVALID',
    file,
    reason,
  });

const generatePair = promisify(generateKeyPair);
/** A new key as { privateKey, publicKeyPem }. */
export async function generateSigningKey() {
  const { publicKey, privateKey } = await generatePair('rsa', { modulusLength: MINIMUM_KEY_BITS });
  return { privateKey, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) };
}

/**
 * Reads a PEM RSA private key file and returns { privateKey, publicKeyPem }. A failure is an
 * IMPLICIT_GRANT_SIGNING_KEY_INVALID error that names the file and the reason, never the file's content.
 */
export function readSigningKey(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw keyFileError(
      file,
      error.code === 'ENOENT' ? 'does not exist.' : `cannot be read (${error.code ?? 'error'}).`,
    );
  }
  if (/-----BEGIN ENCRYPTED PRIVATE KEY-----|Proc-Type:\s*4,ENCRYPTED/.test(text))
    throw keyFileError(file, 'is encrypted; supply an unencrypted PEM private key file kept outside the export.');
  let privateKey;
  try {
    privateKey = createPrivateKey({ key: text, format: 'pem' });
  } catch {
    throw keyFileError(file, 'is not a PEM private key (PKCS#8 or PKCS#1).');
  }
  if (privateKey.asymmetricKeyType !== 'rsa') throw keyFileError(file, 'does not hold an RSA key, which RS256 needs.');
  if (privateKey.asymmetricKeyDetails.modulusLength < MINIMUM_KEY_BITS)
    throw keyFileError(file, `holds a key shorter than ${MINIMUM_KEY_BITS} bits.`);
  return { privateKey, publicKeyPem: createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }) };
}

// For a caller that names no site.
let processKey = null;
const processSigningKey = () => (processKey ??= generateSigningKey());

const inside = (root, file) => {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
/**
 * Refuses a configured key file that cannot be used, or that is inside one of `sources` (portal exports and Solution
 * folders), so a source checkout or a pac upload never carries it. The error names the setting, the file and the reason only.
 */
export async function assertSigningKeyFiles(implicitGrant, sources, setting = 'implicitGrant') {
  const keys = implicitGrant?.signingKeys ?? [];
  if (!keys.length) return;
  const roots = await Promise.all(sources.map((root) => fs.promises.realpath(root).catch(() => path.resolve(root))));
  for (const [index, { privateKeyFile }] of keys.entries()) {
    const refuse = (reason) =>
      Object.assign(new Error(`${setting}.signingKeys[${index}].privateKeyFile: ${reason}`), {
        code: 'IMPLICIT_GRANT_SIGNING_KEY_INVALID',
      });
    try {
      readSigningKey(privateKeyFile);
    } catch (error) {
      throw refuse(error.message);
    }
    const file = await fs.promises.realpath(privateKeyFile);
    if (roots.some((root) => inside(root, file)))
      throw refuse(
        `${privateKeyFile} is inside a portal export or Solution folder; keep signing keys outside the sources.`,
      );
  }
}

// Configured keys by file, read again when the file's size or modification time changes.
const configuredKeys = new Map();
function configuredKey(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    configuredKeys.delete(file);
    return readSigningKey(file);
  }
  const stamp = `${stat.size}:${stat.mtimeMs}`;
  const cached = configuredKeys.get(file);
  if (cached?.stamp === stamp) return cached.key;
  const key = readSigningKey(file);
  configuredKeys.set(file, { stamp, key });
  return key;
}

/**
 * The key that signs this site's tokens: the configured key whose thumbprint CustomCertificates/ImplicitGrantflow
 * names, else the configured key without a thumbprint, else the site's generated key.
 */
async function signingKeyOf({ portal, signingKeys, generatedKey = processSigningKey }) {
  const keys = Array.isArray(signingKeys) ? signingKeys : [];
  const named = normalizeThumbprint(setting(portal, 'CustomCertificates/ImplicitGrantflow'));
  const entry = (named && keys.find((key) => key.thumbprint === named)) ?? keys.find((key) => !key.thumbprint);
  return entry ? configuredKey(entry.privateKeyFile) : generatedKey();
}

/** Sign a compact RS256 JWT with the given private key. */
function signIdToken(claims, privateKey, nonce) {
  const header = base64Url(JSON.stringify({ typ: 'JWT', alg: 'RS256', ...(nonce !== undefined ? { nonce } : {}) }));
  const payload = base64Url(JSON.stringify(claims));
  const signature = createSign('RSA-SHA256').update(`${header}.${payload}`).sign(privateKey, 'base64url');
  return `${header}.${payload}.${signature}`;
}

// The cache headers of refusals (hosted session F4, paqvilo-developer hosted-f4 implicit runs a
// and b).
const NO_CACHE = Object.freeze({
  'cache-control': 'no-cache, no-store, must-revalidate',
  pragma: 'no-cache',
  expires: '-1',
});

// .NET's general date/time formats for a UTC instant: 11/27/2026 5:59:29 AM and 27.11.2026 05:59:29.
function dotNetTimestamp(milliseconds, locale) {
  const time = new Date(milliseconds);
  const hours = time.getUTCHours();
  const pad = (value) => String(value).padStart(2, '0');
  const month = time.getUTCMonth() + 1;
  const day = time.getUTCDate();
  const year = time.getUTCFullYear();
  const minutesSeconds = `${pad(time.getUTCMinutes())}:${pad(time.getUTCSeconds())}`;
  if (locale === 'de-DE') return `${pad(day)}.${pad(month)}.${year} ${pad(hours)}:${minutesSeconds}`;
  return `${month}/${day}/${year} ${hours % 12 || 12}:${minutesSeconds} ${hours < 12 ? 'AM' : 'PM'}`;
}

// Captured on the native signed-in endpoint twice with the demo's German website language enabled.
const GERMAN_ERROR_MESSAGES = Object.freeze({
  PortalSTS0001:
    'Die in der Anforderung genannte Client-ID ist keine in diesem Portal registrierte gültige Client-ID. Überprüfen Sie den Parameter, und versuchen Sie es erneut.',
  PortalSTS0005: 'Die Länge des Statusparameters überschreitet die zulässige Höchstlänge von 20\u00a0Zeichen.',
  PortalSTS0006: 'Die Länge des Nonce-Parameters überschreitet die zulässige Höchstlänge von 20\u00a0Zeichen.',
  PortalSTS0007:
    'Der für den Parameter des Antworttyps angegebene Wert wird nicht unterstützt. Überprüfen Sie den Wert, und versuchen Sie es erneut.',
  PortalSTS0010:
    'Die in der Anforderung angegebene Client-ID überschreitet die für Client-IDs zulässige Höchstlänge. Verwenden Sie eine Client-ID mit weniger als 36\u00a0Zeichen.',
});

function tokenErrorLocale(req, portal) {
  const requested = parseCookies(req.headers.cookie)[CONTEXT_LANGUAGE_COOKIE]?.toLowerCase();
  const languages = (portal?.websiteLanguages ?? []).filter(
    (language) => language.code && language.published !== false,
  );
  const selected = languages.find((language) => language.code.toLowerCase() === requested);
  const code = selected?.code ?? languages.find((language) => language.isDefault)?.code ?? portal?.language?.code;
  return code?.toLowerCase() === 'de-de' ? 'de-DE' : 'en-US';
}

function tokenError(res, status, errorId, message, clock, locale) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...NO_CACHE });
  res.end(
    JSON.stringify({
      ErrorId: errorId,
      ErrorMessage: locale === 'de-DE' ? (GERMAN_ERROR_MESSAGES[errorId] ?? message) : message,
      Timestamp: dotNetTimestamp(clock(), locale),
      CorrelationId: randomUUID(),
    }),
  );
  return true;
}

// The hosted answers (hosted session F4, paqvilo-developer hosted-f4 implicit runs a and b); the platform reached
// PortalSTS0018 once every other check passed and no certificate was uploaded.
const ERRORS = Object.freeze({
  client: [
    'PortalSTS0001',
    'Client Id provided in the request is not a valid client Id registered for this portal. Please check the parameter and try again.',
  ],
  state: ['PortalSTS0005', 'Length of the state parameter exceeds the maximum allowed length of 20 characters'],
  nonce: ['PortalSTS0006', 'Length of the nonce parameter exceeds the maximum allowed length of 20 characters.'],
  responseType: [
    'PortalSTS0007',
    'Value provided for the response type parameter is not a supported value. Please check the value and try again.',
  ],
  clientLength: [
    'PortalSTS0010',
    'Client Id provided in the request is more than the maximum length for the Client Id parameter. Please use a client Id of length less than 36 characters.',
  ],
  certificate: [
    'PortalSTS0018',
    'The Implicit Grant certificate was not found. Please upload it from the Admin Centre. ',
  ],
});

// Cookie authentication's answer to an anonymous AJAX call: 200 with X-Responded-JSON (status 401 and the sign-in
// location, written as .NET's JavaScriptSerializer writes it, "/" as "\/") and no body; a navigation is redirected.
function respondAnonymous(req, res, url, origin) {
  const location = `${origin}/SignIn?ReturnUrl=${encodeURIComponent(url.pathname + url.search)}`;
  if (/xmlhttprequest/i.test(req.headers['x-requested-with'] ?? '')) {
    res.writeHead(200, {
      ...NO_CACHE,
      'content-length': '0',
      'x-responded-json': respondedJson(401, location),
    });
    res.end();
  } else {
    res.writeHead(302, { location, ...NO_CACHE });
    res.end();
  }
}

// The client_id check: at most 36 characters (PortalSTS0010), then registered and of letters, digits and hyphens
// (PortalSTS0001). A request without one passes.
function clientRefusal(portal, clientId) {
  if (clientId == null || clientId === '') return null;
  if (clientId.length > 36) return ERRORS.clientLength;
  const registered = String(setting(portal, 'ImplicitGrantFlow/RegisteredClientId') ?? '')
    .split(';')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  return /^[A-Za-z0-9-]{1,36}$/.test(clientId) && registered.includes(clientId.toLowerCase()) ? null : ERRORS.client;
}

// A form body larger than this is refused with 413; the rest of it is read and discarded, never buffered.
const MAX_FORM_BYTES = 64 * 1024;
// Preserve Unicode state as UTF-8 bytes in the header, as Power Pages does. Keep control characters
// other than horizontal tab out of the header.
const STATE_CONTROL = /\p{Cc}/u;
// Documented maximum lengths of state and nonce, in characters (UTF-16 code units, as .NET counts string length).
const MAX_STATE_LENGTH = 20;
const MAX_NONCE_LENGTH = 20;
const TOKEN_PARAMETER_NAMES = new Set(['client_id', 'state', 'nonce', 'response_type']);

async function readForm(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= MAX_FORM_BYTES) chunks.push(chunk);
  }
  return size <= MAX_FORM_BYTES ? Buffer.concat(chunks).toString('utf8') : null;
}

function firstParameters(...sources) {
  const values = new Map();
  for (const source of sources)
    for (const [name, value] of source) {
      const key = name.toLowerCase();
      if (TOKEN_PARAMETER_NAMES.has(key) && !values.has(key)) values.set(key, value);
    }
  return {
    client_id: values.get('client_id'),
    state: values.get('state'),
    nonce: values.get('nonce'),
    response_type: values.get('response_type'),
  };
}

// Name matching ignores case. Power Pages takes the first occurrence within each source and prefers form to query.
async function parameters(req, url) {
  if (req.method === 'POST' && /application\/x-www-form-urlencoded/i.test(req.headers['content-type'] ?? '')) {
    const body = await readForm(req);
    return body === null ? null : firstParameters(new URLSearchParams(body), url.searchParams);
  }
  return firstParameters(url.searchParams);
}

function trimStateHeader(value) {
  const isWhitespace = (char) => char === ' ' || char === '\t';
  let start = 0;
  let end = value.length;
  while (isWhitespace(value[start])) start += 1;
  while (end > start && isWhitespace(value[end - 1])) end -= 1;
  return value.slice(start, end);
}

// Answers a request that cannot be served as given and returns true, or returns false, in the hosted order: state,
// nonce, client_id, response_type (hosted session F4: a state and a nonce both too long answer the state's error). The
// body limit is Mirage's own (413 PortalSTS0003).
function refuseInput(res, portal, params, clock, locale) {
  if (!params) return tokenError(res, 413, 'PortalSTS0003', 'The request body is too large.', clock, locale);
  const refusal =
    (params.state && params.state.length > MAX_STATE_LENGTH && ERRORS.state) ||
    (params.nonce && params.nonce.length > MAX_NONCE_LENGTH && ERRORS.nonce) ||
    clientRefusal(portal, params.client_id) ||
    (params.response_type !== undefined && params.response_type.toLowerCase() !== 'token' && ERRORS.responseType) ||
    // The state is echoed as a response header, so a control character cannot be issued: hosted session F4 answered
    // such a state, which passed every check, with the certificate error, and so does Mirage.
    (params.state && STATE_CONTROL.test(params.state.replaceAll('\t', '')) && ERRORS.certificate);
  return refusal ? tokenError(res, 400, ...refusal, clock, locale) : false;
}

// The key that signs, or null after answering the certificate error (PortalSTS0018). A key file that cannot be used goes
// to onKeyError with its path and reason; the response names neither.
async function requestSigningKey(res, context, clock, locale) {
  try {
    return await signingKeyOf(context);
  } catch (error) {
    if (error.code !== 'IMPLICIT_GRANT_SIGNING_KEY_INVALID') throw error;
    context.onKeyError?.({ code: error.code, file: error.file, message: error.message });
    tokenError(res, 400, ...ERRORS.certificate, clock, locale);
    return null;
  }
}

// The public key of the signing key for GET or HEAD /_services/auth/publickey; another method is not handled.
async function handlePublicKey(req, res, context, clock, locale) {
  if (!['GET', 'HEAD'].includes(req.method)) return false;
  const key = await requestSigningKey(res, context, clock, locale);
  if (!key) return true;
  res.writeHead(200, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'private',
    vary: 'Accept-Encoding',
  });
  res.end(req.method === 'HEAD' ? undefined : key.publicKeyPem);
  return true;
}

// The profile claims of the signed-in contact, read from the contact row, else the session identity.
function profileClaims({ contact, identity }) {
  const field = (name) => contact?.[name] ?? identity?.[name] ?? '';
  return {
    phone_number: String(field('mobilephone') || field('telephone1')),
    given_name: String(field('firstname')),
    family_name: String(field('lastname')),
    email: String(field('emailaddress1')),
  };
}

// The ID token claims of the signed-in contact.
function idTokenClaims({ contactId, contact, identity, clientId, now, lifetime, origin, scope }) {
  const field = (name) => contact?.[name] ?? identity?.[name] ?? '';
  const username = String(field('adx_identity_username') || field('emailaddress1') || field('fullname') || contactId);
  return {
    sub: contactId,
    preferred_username: username,
    ...profileClaims({ contact, identity }),
    aud: clientId ?? '',
    appid: clientId ?? '',
    scp: scope,
    lp_sdes: [
      {
        type: 'ctmrinfo',
        info: {
          cstatus: null,
          ctype: 'contact',
          customerId: contactId,
          balance: null,
          socialId: null,
          imei: '',
          userName: username,
          companySize: null,
          accountName: null,
          role: null,
          lastPaymentDate: { day: 0, month: 0, year: 0 },
          registrationDate: { day: 0, month: 0, year: 0 },
        },
      },
    ],
    iat: now,
    nbf: now,
    exp: now + lifetime,
    iss: new URL(origin).host,
  };
}

// Recorded: exp is one hour after nbf. The token service at /_services/auth/token has a default of 15 minutes.
const PORTAL_USER_TOKEN_LIFETIME = 3600;
// Namespace of the invented identifiers below; no hosted site has them.
const LOCAL_IDENTIFIERS = '6f0c1a52-3d0e-4b57-9c1e-2a7d5be0f3c4';

/**
 * The claims of a signed-in contact's portal user token, in the recorded order (paqvilo-developer list-aj-webapi W10, two
 * runs on one site). The export holds no preferred_username, userid, application or scope of the hosted site, so they are
 * invented, stable per website; so is the tenant unless the project's Dataverse settings name one.
 */
function portalUserClaims({ contactId, contact, identity, portal, tenantId }) {
  const site = String(portal?.website?.id ?? '').toLowerCase();
  const local = (name) => uuidV5(LOCAL_IDENTIFIERS, `${name}:${site}`);
  const profile = profileClaims({ contact, identity });
  const application = local('appid');
  return {
    sub: contactId,
    preferred_username: local(`preferred_username:${contactId}`),
    ...profile,
    oid: contactId,
    name: `${profile.given_name} ${profile.family_name}`.trim(),
    userid: 'local-portal-user',
    aud: application,
    appid: application,
    tid: tenantId ?? local('tid'),
    scp: local('scp'),
  };
}

/**
 * POST /_services/auth/portalusertoken: the portal user token, 200 application/jwt for anonymous and signed-in visitors
 * alike (hosted session F3, summary-F3.md API-05b), without an anti-forgery token (list-aj-webapi W10, signed in). Mirage
 * signs it with the implicit grant key. The claims of an anonymous visitor are not recorded: issuer and times only.
 * It always answers: the token, or the signing key error that requestSigningKey wrote.
 */
async function portalUserToken(res, context, clock) {
  const { identity, origin } = context;
  const key = await requestSigningKey(res, context, clock);
  if (!key) return;
  const now = Math.floor(clock() / 1000);
  const contactId = identity?.contactId ?? identity?.id ?? null;
  const claims = {
    ...(contactId ? portalUserClaims({ ...context, contactId }) : {}),
    iat: now,
    nbf: now,
    exp: now + PORTAL_USER_TOKEN_LIFETIME,
    iss: new URL(origin).host,
  };
  res.writeHead(200, {
    'content-type': 'application/jwt; charset=utf-8',
    'cache-control': 'private, no-cache, no-store, must-revalidate',
  });
  res.end(signIdToken(claims, key.privateKey, ''));
}

// Recorded for GET at both token addresses: 404 without a body.
function refuseTokenRead(res) {
  res.writeHead(404, { ...NO_CACHE, 'content-length': '0' });
  res.end();
}

/**
 * Handle /_services/auth/token, /_services/auth/publickey and /_services/auth/portalusertoken. `contact` is the
 * signed-in contact row (or null), `origin` the site origin used as the issuer, `signingKeys` the
 * resolved implicitGrant.signingKeys (paths only), `tenantId` the tenant of the project's local Dataverse. `generatedKey`
 * answers the key of a site without a configured one (site-signing-key.mjs) and `onKeyError` and
 * `reportRepeated(finding, path)` are diagnostic sinks.
 */
export async function handleImplicitGrant(req, res, url, context) {
  const { portal, identity, contact, origin, portalId, clock = () => Date.now() } = context;
  const route = /^\/_services\/auth\/(token|publickey|portalusertoken)\/?$/i.exec(url.pathname)?.[1]?.toLowerCase();
  if (!route) return false;
  if (route === 'portalusertoken') {
    if (['GET', 'HEAD'].includes(req.method)) refuseTokenRead(res);
    else if (req.method === 'POST') await portalUserToken(res, context, clock);
    else return false;
    return true;
  }
  if (!enabled(portal)) return false;
  const locale = tokenErrorLocale(req, portal);
  if (route === 'publickey') return handlePublicKey(req, res, context, clock, locale);
  if (req.method !== 'POST') {
    // Hosted session F4 (paqvilo-developer hosted-f4 implicit runs a and b).
    refuseTokenRead(res);
    return true;
  }
  const contactId = identity?.contactId ?? identity?.id ?? null;
  if (!contactId) {
    // Cookie authentication answers an anonymous AJAX call with 200 and X-Responded-JSON
    // (status 401 and the sign-in location); a navigation is redirected to sign-in.
    respondAnonymous(req, res, url, origin);
    return true;
  }
  const params = await parameters(req, url);
  if (refuseInput(res, portal, params, clock, locale)) return true;
  const clientId = params.client_id;
  const key = await requestSigningKey(res, context, clock, locale);
  if (!key) return true;
  const now = Math.floor(clock() / 1000);
  const lifetime = tokenLifetime(portal);
  const scope = String(portalId ?? portal?.website?.id ?? '').toLowerCase();
  if (!portalId)
    context.reportRepeated?.(
      {
        code: 'IMPLICIT_GRANT_SCOPE_WEBSITE_ID',
        severity: 'info',
        message:
          'The scp claim of the token is the website ID. A live site writes its portal ID there, and an export does not contain that ID. When an API checks scp, set observed.portalId to the portal ID from the admin center.',
      },
      url.pathname,
    );
  const claims = idTokenClaims({ contactId, contact, identity, clientId, now, lifetime, origin, scope });
  const headers = {
    'content-type': 'application/jwt; charset=utf-8',
    'cache-control': 'private, no-cache, no-store, must-revalidate',
    pragma: 'no-cache',
    expires_in: String(lifetime),
  };
  if (params.state) {
    const state = trimStateHeader(params.state);
    headers.state = Buffer.from(state, 'utf8').toString('latin1');
  }
  res.writeHead(200, headers);
  res.end(signIdToken(claims, key.privateKey, params.nonce ?? ''));
  return true;
}
