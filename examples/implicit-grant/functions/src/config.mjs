export const GUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

const ENTRA = 'https://login.microsoftonline.com';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

export class ConfigurationError extends Error {
  constructor(setting) {
    super(`Invalid or missing setting ${setting}`);
    this.setting = setting;
  }
}

function required(env, setting, pattern = /\S/, fallback) {
  const value = env[setting] ?? fallback;
  if (typeof value !== 'string' || !pattern.test(value)) throw new ConfigurationError(setting);
  return value;
}

function origin(env, setting) {
  const url = URL.parse(required(env, setting));
  if (
    !url ||
    url.username ||
    url.password ||
    url.href !== `${url.origin}/` ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname)))
  ) {
    throw new ConfigurationError(setting);
  }
  return url;
}

export function portalOrigin(env) {
  return origin(env, 'PORTAL_ORIGIN');
}

function clientCredentials(env, dataverse) {
  const local = LOOPBACK.has(dataverse.hostname);
  const authority = env.DATAVERSE_AUTHORITY_ORIGIN ? origin(env, 'DATAVERSE_AUTHORITY_ORIGIN').origin : ENTRA;
  if (authority !== (local ? dataverse.origin : ENTRA)) {
    throw new ConfigurationError('DATAVERSE_AUTHORITY_ORIGIN');
  }
  const tenant = required(env, 'DATAVERSE_TENANT_ID', GUID);
  return {
    url: new URL(`/${tenant}/oauth2/v2.0/token`, authority),
    options: {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: required(env, 'DATAVERSE_CLIENT_ID', GUID),
        client_secret: required(env, 'DATAVERSE_CLIENT_SECRET'),
        scope: `${dataverse.origin}/.default`,
      }),
    },
  };
}

function managedIdentity(env, dataverse) {
  const identity = env.DATAVERSE_MANAGED_IDENTITY;
  if (identity !== 'system' && !GUID.test(identity)) throw new ConfigurationError('DATAVERSE_MANAGED_IDENTITY');
  const endpoint = URL.parse(required(env, 'IDENTITY_ENDPOINT'));
  if (
    !endpoint ||
    !['http:', 'https:'].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.href !== `${endpoint.origin}${endpoint.pathname}` ||
    (LOOPBACK.has(dataverse.hostname) && endpoint.origin !== dataverse.origin)
  ) {
    throw new ConfigurationError('IDENTITY_ENDPOINT');
  }
  // This URL and header come from the Functions host, or from Mirage's App Service identity endpoint in development.
  endpoint.searchParams.set('resource', dataverse.origin);
  endpoint.searchParams.set('api-version', '2019-08-01');
  if (identity !== 'system') endpoint.searchParams.set('client_id', identity);
  return {
    url: endpoint,
    options: { headers: { 'X-IDENTITY-HEADER': required(env, 'IDENTITY_HEADER') } },
  };
}

export function verificationConfiguration(env, portal) {
  return {
    portalIssuer: portal.host,
    portalClient: required(env, 'PORTAL_CLIENT_ID', /^[A-Za-z0-9-]{1,36}$/),
    portalPublicKey: env.PORTAL_PUBLIC_KEY_PEM,
    keyUrl: new URL('/_services/auth/publickey', portal),
  };
}

export function configuration(env, portal) {
  const dataverse = origin(env, 'DATAVERSE_ORIGIN');
  return {
    ...verificationConfiguration(env, portal),
    dataverseOrigin: dataverse.origin,
    dataverseGrant: env.DATAVERSE_MANAGED_IDENTITY
      ? managedIdentity(env, dataverse)
      : clientCredentials(env, dataverse),
    permissionColumn: required(
      env,
      'DATAVERSE_PERMISSION_COLUMN',
      /^[a-z][a-z\d]*_[a-z][a-z\d_]*$/,
      'pqdemo_allowaction',
    ),
  };
}
