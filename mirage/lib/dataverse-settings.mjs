import { uuidV5 } from './uuid-v5.mjs';
import { expectedKeys } from './close-matches.mjs';

/** An organization's default start latency of an asynchronous job (dataverse asyncStartDelayMs). Native pickup
 * (startedon - createdon, whole seconds) was 0-6 s, median 1-2 s, across the asyncLoop, async and asyncDeletedRow
 * captures; a delete of the row or of the step sent right after the triggering response reached the queued job before
 * it started (native asyncDeletedRow Update lane 3/32, asyncStepDeleted 3/31 with no execution, both captures). One
 * second is the floor of the range, so such a follow-up write reaches the job locally as well. */
export const ASYNC_START_DELAY_MS = 1000;

export const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Setting names mapped to their wire form on the token endpoint (grant_type values).
export const GRANT_TYPES = {
  client_credentials: 'client_credentials',
  authorization_code: 'authorization_code',
  device_code: 'urn:ietf:params:oauth:grant-type:device_code',
  refresh_token: 'refresh_token',
  password: 'password',
  on_behalf_of: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
};
const GRANTS = Object.keys(GRANT_TYPES);
// Namespace for the default user objectId (the RFC 4122 DNS namespace).
const USER_NAMESPACE = '6ba7b811-9dad-11d1-80b4-00c04fd430c8';
// The audience a federated identity credential accepts (Microsoft Entra workload identity federation).
const TOKEN_EXCHANGE_AUDIENCE = 'api://AzureADTokenExchange';
const TOP_KEYS = [
  'enabled',
  'port',
  'tls',
  'tlsPort',
  'tenantId',
  'organizationId',
  'uniqueName',
  'friendlyName',
  'organizationUniqueName',
  'environmentId',
  'datacenterId',
  'geo',
  'clusterCategory',
  'version',
  'applications',
  'users',
  'serviceProtection',
  'managedIdentity',
  'managedIdentities',
  'federatedIssuers',
  'auditing',
  'duplicateDetection',
  'pluginTimeoutSeconds',
  'asyncStartDelayMs',
  'currencyCode',
  'currencySymbol',
  'localeId',
  'tds',
  'gitRemoteDirectory',
  'maxUploadSessions',
  'maxUploadBytes',
];
const APPLICATION_KEYS = [
  'appId',
  'displayName',
  'secretEnvironmentVariable',
  'roles',
  'publicClient',
  'redirectUris',
  'spaRedirectUris',
  'allowedGrants',
  'federatedCredentials',
];
const USER_KEYS = ['domainname', 'fullname', 'objectId', 'roles'];
const FEDERATED_CREDENTIAL_KEYS = ['issuer', 'subject', 'audiences'];
const MANAGED_IDENTITY_KEYS = ['clientId', 'principalId', 'resourceId', 'displayName', 'roles'];
const FEDERATED_ISSUER_KEYS = ['issuer', 'jwks'];
const SERVICE_PROTECTION_KEYS = [
  'requestsPer300s',
  'executionMsPer300s',
  'executionTimeMsPer300s',
  'concurrentRequests',
];
const TDS_KEYS = ['enabled', 'port'];

function plainObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value;
}

function knownKeys(value, keys, label) {
  for (const key of Object.keys(value))
    if (!keys.includes(key)) throw new Error(`Unknown ${label} key '${key}'${expectedKeys(keys)}`);
}

function required(value, label) {
  if (value === undefined || value === null) throw new Error(`${label} is required`);
  return value;
}

// The setting name for a grant given as its name or its URN wire form; null when unknown.
const grantName = (value) => GRANTS.find((name) => name === value || GRANT_TYPES[name] === value) ?? null;

// True when the application may use the grant (a missing allowedGrants list allows all); names and URN forms both match.
export function grantAllowed(app, grantType) {
  const wanted = grantName(grantType);
  if (wanted === null) return false;
  return (app.allowedGrants ?? GRANTS).some((grant) => grantName(grant) === wanted);
}

function guid(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !GUID_PATTERN.test(value)) throw new Error(`${label} must be a GUID`);
  return value.toLowerCase();
}

function integer(value, label, fallback, min, max) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max)
    throw new Error(`${label} must be an integer from ${min} to ${max}`);
  return value;
}

function boolean(value, label, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new Error(`${label} must be true or false`);
  return value;
}

function text(value, label, fallback, pattern = null) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be non-empty text`);
  if (pattern && !pattern.test(value)) throw new Error(`${label} must match ${pattern}`);
  return value;
}

// Optional fields emit null when unset, so their normalized representation is
// also a valid input when a project passes settings into a runtime host.
const optionalText = (value, label, pattern = null) => (value === null ? null : text(value, label, null, pattern));
const optionalLimit = (value, label) =>
  value === null ? null : integer(value, label, null, 1, Number.MAX_SAFE_INTEGER);

function textList(value, label, fallback) {
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim()))
    throw new Error(`${label} must be an array of non-empty text`);
  return [...value];
}

// An http(s) URL, returned unchanged: issuers are compared with the token's iss claim exactly.
function httpUrl(value, label) {
  try {
    if (['http:', 'https:'].includes(new URL(value).protocol)) return value;
  } catch {
    // reported below
  }
  throw new Error(`${label} must be an http(s) URL`);
}

// Single-page application redirect URIs: http(s) URLs without a fragment or a wildcard. Only a public client has them,
// since a single-page application holds no secret. The administration routes validate with this function too.
export function spaRedirectUris(value, publicClient, label = 'spaRedirectUris') {
  const uris = value === undefined ? [] : value;
  if (!Array.isArray(uris)) throw new Error(`${label} must be an array of http(s) URLs`);
  uris.forEach((uri, index) => {
    const item = `${label}[${index}]`;
    if (typeof uri !== 'string') throw new Error(`${item} must be an http(s) URL`);
    httpUrl(uri, item);
    if (uri.includes('#')) throw new Error(`${item} must not contain a fragment`);
    if (uri.includes('*')) throw new Error(`${item} must not contain a wildcard`);
  });
  if (uris.length && !publicClient) throw new Error(`${label} requires publicClient: true`);
  return [...uris];
}

function application(value, label) {
  plainObject(value, label);
  for (const key of ['secret', 'clientSecret'])
    if (key in value)
      throw new Error(`${label}.${key}: secrets must come from secretEnvironmentVariable, never from configuration`);
  knownKeys(value, APPLICATION_KEYS, label);
  const redirectUris = value.redirectUris === undefined ? [] : value.redirectUris;
  if (!Array.isArray(redirectUris)) throw new Error(`${label}.redirectUris must be an array of http(s) URLs`);
  redirectUris.forEach((uri, index) => {
    let url;
    try {
      url = new URL(uri);
    } catch {
      throw new Error(`${label}.redirectUris[${index}] must be an http(s) URL`);
    }
    if (!['http:', 'https:'].includes(url.protocol))
      throw new Error(`${label}.redirectUris[${index}] must be an http(s) URL`);
  });
  const publicClient = boolean(value.publicClient, `${label}.publicClient`, false);
  const spaRedirects = spaRedirectUris(value.spaRedirectUris, publicClient, `${label}.spaRedirectUris`);
  const allowedGrants = value.allowedGrants === undefined ? [...GRANTS] : value.allowedGrants;
  if (!Array.isArray(allowedGrants) || allowedGrants.some((grant) => grantName(grant) === null))
    throw new Error(`${label}.allowedGrants must be a subset of ${GRANTS.join(', ')}`);
  const secretEnvironmentVariable = optionalText(
    value.secretEnvironmentVariable,
    `${label}.secretEnvironmentVariable`,
    /^[A-Z_][A-Z0-9_]*$/,
  );
  const federated = value.federatedCredentials === undefined ? [] : value.federatedCredentials;
  if (!Array.isArray(federated)) throw new Error(`${label}.federatedCredentials must be an array`);
  return {
    appId: guid(required(value.appId, `${label}.appId`), `${label}.appId`),
    displayName: text(required(value.displayName, `${label}.displayName`), `${label}.displayName`, null),
    secretEnvironmentVariable,
    // Entra application users hold no roles until they are assigned, so an application without roles has none.
    roles: textList(value.roles, `${label}.roles`, []),
    publicClient,
    redirectUris: [...redirectUris],
    spaRedirectUris: spaRedirects,
    allowedGrants: [...new Set(allowedGrants.map(grantName))],
    federatedCredentials: federated.map((item, index) =>
      federatedCredential(item, `${label}.federatedCredentials[${index}]`),
    ),
  };
}

// Entra workload identity federation: an external issuer's subject, trusted for one audience.
function federatedCredential(value, label) {
  plainObject(value, label);
  knownKeys(value, FEDERATED_CREDENTIAL_KEYS, label);
  const audiences = textList(value.audiences, `${label}.audiences`, [TOKEN_EXCHANGE_AUDIENCE]);
  if (audiences.length !== 1) throw new Error(`${label}.audiences must contain exactly one audience`);
  return {
    issuer: httpUrl(required(value.issuer, `${label}.issuer`), `${label}.issuer`),
    subject: text(required(value.subject, `${label}.subject`), `${label}.subject`, null),
    audiences,
  };
}

// An external issuer whose public keys (JWKS) verify federated client assertions.
function federatedIssuer(value, label) {
  plainObject(value, label);
  knownKeys(value, FEDERATED_ISSUER_KEYS, label);
  const jwks = plainObject(required(value.jwks, `${label}.jwks`), `${label}.jwks`);
  knownKeys(jwks, ['keys'], `${label}.jwks`);
  if (!Array.isArray(jwks.keys) || jwks.keys.some((key) => !key || typeof key !== 'object' || Array.isArray(key)))
    throw new Error(`${label}.jwks.keys must be an array of JSON Web Keys`);
  if (jwks.keys.some((key) => 'd' in key)) throw new Error(`${label}.jwks.keys must hold public keys only`);
  return {
    issuer: httpUrl(required(value.issuer, `${label}.issuer`), `${label}.issuer`),
    jwks: { keys: jwks.keys.map((key) => ({ ...key })) },
  };
}

// A user-assigned identity's ARM path is a local selector, separate from the requested resource.
export function isManagedIdentityResourceId(value) {
  if (typeof value !== 'string') return false;
  const parts = value.split('/');
  return (
    parts.length === 9 &&
    parts[0] === '' &&
    parts[1].toLowerCase() === 'subscriptions' &&
    GUID_PATTERN.test(parts[2]) &&
    parts[3].toLowerCase() === 'resourcegroups' &&
    /^[\p{L}\p{Nd}_.()-]{1,90}$/u.test(parts[4]) &&
    !parts[4].endsWith('.') &&
    parts[5].toLowerCase() === 'providers' &&
    parts[6].toLowerCase() === 'microsoft.managedidentity' &&
    parts[7].toLowerCase() === 'userassignedidentities' &&
    /^[a-z0-9][a-z0-9_-]{2,127}$/i.test(parts[8])
  );
}

// A managed identity becomes an application user; its clientId is the token's appid.
function managedIdentity(value, label, resourceIds) {
  plainObject(value, label);
  knownKeys(value, MANAGED_IDENTITY_KEYS, label);
  if (value.resourceId != null) {
    if (!isManagedIdentityResourceId(value.resourceId))
      throw new Error(`${label}.resourceId must be a user-assigned managed identity ARM resource ID`);
    const key = value.resourceId.toLowerCase();
    if (resourceIds.has(key)) throw new Error(`${label}.resourceId must be unique`);
    resourceIds.add(key);
  }
  return {
    clientId: guid(required(value.clientId, `${label}.clientId`), `${label}.clientId`),
    ...(value.resourceId == null ? {} : { resourceId: value.resourceId }),
    principalId: guid(value.principalId, `${label}.principalId`),
    displayName: text(required(value.displayName, `${label}.displayName`), `${label}.displayName`, null),
    roles: textList(value.roles, `${label}.roles`, ['Basic User']),
  };
}

function user(value, label) {
  plainObject(value, label);
  knownKeys(value, USER_KEYS, label);
  const domainname = text(
    required(value.domainname, `${label}.domainname`),
    `${label}.domainname`,
    null,
    /^[^\s@]+@[^\s@]+$/,
  );
  return {
    domainname,
    fullname: text(required(value.fullname, `${label}.fullname`), `${label}.fullname`, null),
    // Deterministic per domain name, so the same configuration always yields the same Entra object id.
    objectId:
      guid(value.objectId, `${label}.objectId`) ??
      uuidV5(USER_NAMESPACE, `paqvilo-dataverse-user:${domainname.toLowerCase()}`),
    roles: textList(value.roles, `${label}.roles`, ['Basic User']),
  };
}

// Limits use the key names of dataverse-limits.mjs; executionTimeMsPer300s is accepted as an alias of executionMsPer300s.
function serviceProtection(value) {
  if (value === undefined || value === null) return null;
  plainObject(value, 'dataverse.serviceProtection');
  knownKeys(value, SERVICE_PROTECTION_KEYS, 'dataverse.serviceProtection');
  const bound = 'dataverse.serviceProtection';
  const { executionMsPer300s, executionTimeMsPer300s } = value;
  if (
    executionMsPer300s !== undefined &&
    executionTimeMsPer300s !== undefined &&
    executionMsPer300s !== executionTimeMsPer300s
  )
    throw new Error(`${bound}.executionTimeMsPer300s must equal executionMsPer300s when both are set`);
  const executionKey = executionMsPer300s !== undefined ? 'executionMsPer300s' : 'executionTimeMsPer300s';
  return {
    requestsPer300s: optionalLimit(value.requestsPer300s, `${bound}.requestsPer300s`),
    executionMsPer300s: optionalLimit(executionMsPer300s ?? executionTimeMsPer300s, `${bound}.${executionKey}`),
    concurrentRequests: optionalLimit(value.concurrentRequests, `${bound}.concurrentRequests`),
  };
}

// "Enable TDS endpoint" is on by default in Dataverse. Port 0 is ephemeral; 1433 and 5558 are opt-in.
function tds(value, label) {
  if (value === undefined) return { enabled: true, port: 0 };
  plainObject(value, label);
  knownKeys(value, TDS_KEYS, label);
  return {
    enabled: boolean(value.enabled, `${label}.enabled`, true),
    port: integer(value.port, `${label}.port`, 0, 0, 65535),
  };
}

/**
 * The Dataverse HTTP API settings of a standalone runtime (runtime kind model-driven or dataverse-api): on by default for
 * dataverse-api, which refuses it switched off. serve (standalone-runtime.mjs) and inspect validate with this one function.
 */
export function standaloneDataverseSettings(kind, value, extra = {}) {
  const settings = dataverseSettings({ enabled: kind === 'dataverse-api', ...value, ...extra });
  if (kind === 'dataverse-api' && !settings.enabled)
    throw new Error('A dataverse-api runtime requires its HTTP API to be enabled: remove dataverse.enabled: false.');
  return settings;
}

// Host casing, a default port and a trailing slash do not tell two resources apart.
export const resourceKey = (value) => URL.parse(value)?.href.replace(/\/$/, '');

// managedIdentity.resourceAliases: http(s) URLs that name the local organization in a token request.
function managedIdentityResourceAliases(value, label) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  const seen = new Set();
  return value.map((item, index) => {
    const url = typeof item === 'string' ? URL.parse(item) : null;
    if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || /[?#]/.test(item))
      throw new Error(`${label}[${index}] must be an http(s) URL without credentials, a query or a fragment`);
    if (seen.has(resourceKey(item))) throw new Error(`${label}[${index}] must be unique`);
    seen.add(resourceKey(item));
    return item;
  });
}

export function dataverseSettings(value, label = 'dataverse') {
  if (value === undefined || value === false) return { enabled: false };
  const input = value === true ? {} : plainObject(value, label);
  knownKeys(input, TOP_KEYS, label);
  if (input.managedIdentity !== undefined) {
    plainObject(input.managedIdentity, `${label}.managedIdentity`);
    knownKeys(input.managedIdentity, ['mode', 'resourceAliases'], `${label}.managedIdentity`);
    if (!['appservice', 'imds', 'arc'].includes(input.managedIdentity.mode ?? 'appservice'))
      throw new Error(`${label}.managedIdentity.mode must be appservice, imds or arc`);
  }
  const resourceIds = new Set();
  const list = (items, name) => {
    if (items === undefined) return [];
    if (!Array.isArray(items)) throw new Error(`${label}.${name} must be an array`);
    return items;
  };
  return {
    enabled: boolean(input.enabled, `${label}.enabled`, true),
    port: integer(input.port, `${label}.port`, 0, 0, 65535),
    tls: boolean(input.tls, `${label}.tls`, false),
    tlsPort: integer(input.tlsPort, `${label}.tlsPort`, 0, 0, 65535),
    tenantId: guid(input.tenantId, `${label}.tenantId`),
    organizationId: guid(input.organizationId, `${label}.organizationId`),
    uniqueName: text(input.uniqueName, `${label}.uniqueName`, 'orgsim', /^[a-z][a-z0-9]{1,23}$/),
    friendlyName: text(input.friendlyName, `${label}.friendlyName`, 'Simulated environment'),
    // The organization's facts RetrieveCurrentOrganization names: its UniqueName (the URL name when unset), environment
    // (Default-<tenantId> when unset), datacenter (the empty GUID when unset) and geography (NA when unset).
    organizationUniqueName: optionalText(input.organizationUniqueName, `${label}.organizationUniqueName`),
    environmentId: optionalText(input.environmentId, `${label}.environmentId`),
    datacenterId: guid(input.datacenterId, `${label}.datacenterId`),
    geo: optionalText(input.geo, `${label}.geo`),
    // The service cluster the organization runs in (feature-control settings and RetrieveConnectorSettings name it; prod
    // when unset).
    clusterCategory: optionalText(
      input.clusterCategory,
      `${label}.clusterCategory`,
      /^(dev|test|preprod|gov|high|dod|mooncake|local|exp|prv|firstrelease|prod|ex|rx)$/,
    ),
    version: text(input.version, `${label}.version`, '9.2.25041.00000', /^\d+\.\d+\.\d+\.\d+$/),
    applications: list(input.applications, 'applications').map((item, index) =>
      application(item, `${label}.applications[${index}]`),
    ),
    users: list(input.users, 'users').map((item, index) => user(item, `${label}.users[${index}]`)),
    serviceProtection: serviceProtection(input.serviceProtection),
    ...(input.managedIdentity !== undefined
      ? {
          managedIdentity: {
            mode: input.managedIdentity.mode ?? 'appservice',
            ...(input.managedIdentity.resourceAliases !== undefined && {
              resourceAliases: managedIdentityResourceAliases(
                input.managedIdentity.resourceAliases,
                `${label}.managedIdentity.resourceAliases`,
              ),
            }),
          },
        }
      : {}),
    managedIdentities: list(input.managedIdentities, 'managedIdentities').map((item, index) =>
      managedIdentity(item, `${label}.managedIdentities[${index}]`, resourceIds),
    ),
    federatedIssuers: list(input.federatedIssuers, 'federatedIssuers').map((item, index) =>
      federatedIssuer(item, `${label}.federatedIssuers[${index}]`),
    ),
    // organization.isauditenabled, organization.isduplicatedetectionenabled and the base currency and locale of the organization.
    auditing: boolean(input.auditing, `${label}.auditing`, false),
    duplicateDetection: boolean(input.duplicateDetection, `${label}.duplicateDetection`, true),
    // The plug-in execution limit of a custom API's handler; the platform's sandbox limit is 2 minutes.
    pluginTimeoutSeconds: integer(input.pluginTimeoutSeconds, `${label}.pluginTimeoutSeconds`, 120, 1, 3600),
    // How long an asynchronous plug-in or web hook job waits before it may start (ASYNC_START_DELAY_MS: the native
    // floor); 0 starts it on the next scheduler turn. A job regarding a row deleted meanwhile never runs.
    asyncStartDelayMs: integer(input.asyncStartDelayMs, `${label}.asyncStartDelayMs`, ASYNC_START_DELAY_MS, 0, 600000),
    currencyCode: text(input.currencyCode, `${label}.currencyCode`, 'USD', /^[A-Z]{3}$/),
    currencySymbol: text(input.currencySymbol, `${label}.currencySymbol`, '$'),
    localeId: integer(input.localeId, `${label}.localeId`, 1033, 1, 65535),
    tds: tds(input.tds, `${label}.tds`),
    // A local directory standing in for the Git remote of source control (dataverse-addon-git.mjs); resolved by server.mjs.
    gitRemoteDirectory: optionalText(input.gitRemoteDirectory, `${label}.gitRemoteDirectory`),
    // Simulator memory bounds for in-flight file uploads (dataverse-files.mjs): open upload sessions, and bytes buffered across
    // them plus inline note/attachment SAS copies. Present only when configured; the module applies the defaults.
    ...(input.maxUploadSessions !== undefined
      ? {
          maxUploadSessions: integer(
            input.maxUploadSessions,
            `${label}.maxUploadSessions`,
            MAX_UPLOAD_SESSIONS,
            1,
            4096,
          ),
        }
      : {}),
    ...(input.maxUploadBytes !== undefined
      ? { maxUploadBytes: integer(input.maxUploadBytes, `${label}.maxUploadBytes`, MAX_UPLOAD_BYTES, 1, 8 * 1024 ** 3) }
      : {}),
  };
}

export const MAX_UPLOAD_SESSIONS = 32;
export const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;

export function dataverseStatus(settings, runtime = {}) {
  return {
    enabled: settings.enabled === true,
    origin: runtime.origin ?? null,
    tlsOrigin: runtime.tlsOrigin ?? null,
    authority: runtime.authority ?? null,
    tenantId: settings.tenantId ?? runtime.tenantId ?? null,
    organizationId: settings.organizationId ?? runtime.organizationId ?? null,
    uniqueName: settings.uniqueName ?? null,
    version: settings.version ?? null,
    // The listening TDS port (null when the endpoint is disabled).
    tdsPort: runtime.tdsPort ?? null,
  };
}

// The Dataverse status both hosts (server.mjs and standalone-runtime.mjs) return from GET /_sim/api/dataverse and in
// their state's dataverse section, so the two shapes cannot drift.
export function dataverseHostStatus(settings, runtime, { organizationAvailable, certificate, managedIdentity }) {
  return {
    ...dataverseStatus(settings, runtime),
    organizationAvailable: Boolean(organizationAvailable),
    certificateFile: certificate?.file ?? null,
    // The CA certificate without its key: the file to give a client's CA bundle setting (null without a state file).
    trustCertificateFile: certificate?.trustFile ?? null,
    certificateFingerprint: certificate?.fingerprint256 ?? null,
    managedIdentity,
  };
}

// The managed identity part of that status. The App Service identity header is shown once, as secrets are: only the
// first read with reveal (the admin status GET) carries it; every other read carries null.
export function managedIdentityStatusReader(identity, mode) {
  let headerShown = false;
  return ({ reveal = false } = {}) => {
    const current = identity();
    if (!current) return { enabled: false, mode: null, endpoint: null, header: null };
    const env = current.env(),
      appService = mode() === 'appservice';
    const shown = appService && reveal && !headerShown;
    if (shown) headerShown = true;
    return {
      enabled: true,
      mode: mode(),
      endpoint: appService ? env.IDENTITY_ENDPOINT : env.IMDS_ENDPOINT,
      header: shown ? env.IDENTITY_HEADER : null,
    };
  };
}
