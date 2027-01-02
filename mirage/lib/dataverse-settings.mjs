import { uuidV5 } from './uuid-v5.mjs';
import { expectedKeys } from './close-matches.mjs';
import { faultRules as requestFaultRules } from './simulation-settings.mjs';

/** An organization's default start latency of an asynchronous job (dataverse asyncStartDelayMs). Native pickup
 * (startedon - createdon, whole seconds) was 0-6 s, median 1-2 s, across the asyncLoop, async and asyncDeletedRow
 * captures; a delete of the row or of the step sent right after the triggering response reached the queued job before
 * it started (native asyncDeletedRow Update lane 3/32, asyncStepDeleted 3/31 with no execution, both captures). One
 * second is the floor of the range, so such a follow-up write reaches the job locally as well. */
export const ASYNC_START_DELAY_MS = 1000;
// Each read worker has a copy of the data in memory, and the main thread still takes every request and write.
const MAX_READ_WORKERS = 8;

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
  'faults',
  'managedIdentity',
  'managedIdentities',
  'federatedIssuers',
  'publicOrigins',
  'publicAuthority',
  'authorityFor',
  'trustedAuthority',
  'auditing',
  'duplicateDetection',
  'pluginTimeoutSeconds',
  'asyncStartDelayMs',
  'readCache',
  'readWorkers',
  'requestLogSize',
  'currencyCode',
  'currencySymbol',
  'localeId',
  'languagePacks',
  'tds',
  'gitRemoteDirectory',
  'maxUploadSessions',
  'maxUploadBytes',
  'graphUsers',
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
const AUTHORITY_FOR_KEYS = ['organizations', 'keysFile'];
const TRUSTED_AUTHORITY_KEYS = ['issuers', 'keysUrl', 'keysFile'];
// What a dataverse.faults rule can name as its operation (dataverse-faults.mjs reads it from a request).
export const FAULT_OPERATIONS = [
  'read',
  'create',
  'update',
  'delete',
  'action',
  'batch',
  'createMultiple',
  'updateMultiple',
  'upsertMultiple',
  'deleteMultiple',
];
export const faultRules = (value, label = 'dataverse.faults') =>
  requestFaultRules(value, label, { operations: FAULT_OPERATIONS });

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

// The LCIDs of installed language packs: an array of different integers. Undefined stays undefined.
function lcids(value, label) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of language codes (LCIDs)`);
  for (const [at, lcid] of value.entries())
    if (!Number.isInteger(lcid) || lcid < 1 || lcid > 65535)
      throw new Error(`${label}[${at}] must be an integer from 1 to 65535`);
  if (new Set(value).size !== value.length) throw new Error(`${label} must not repeat a language code`);
  return [...value];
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

const LOOPBACK_HOST = /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;

/** Whether an origin or URL names this computer by a loopback name. */
export const isLoopbackOrigin = (value) => LOOPBACK_HOST.test(URL.parse(value)?.hostname ?? '');

/** An origin written exactly as clients send it: https, or http on a loopback name, and nothing after the port. */
function exactOrigin(value, label, { http = false } = {}) {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  const secure =
    url?.protocol === 'https:' || (url?.protocol === 'http:' && (http || LOOPBACK_HOST.test(url.hostname)));
  const rule = http
    ? 'http://backend:8080: http or https, ' // NOSONAR: sample in a message, the user lists the address
    : 'https://org.crm.example.com: https (http only on a loopback name), ';
  if (!secure || url.origin !== value || !/^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])$/.test(url.hostname))
    throw new Error(
      `${label} must be an exact origin such as ${rule}` +
        'lower case, without a path, query, credentials, wildcard or default port',
    );
  return value;
}

/**
 * A list of exact origins. A request is found by its host and port alone, so two entries cannot share both. `http` also
 * accepts http on other names than loopback, for addresses that Mirage calls.
 */
export function originList(value, label, options) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of origins`);
  const hosts = new Set();
  return value.map((item, index) => {
    const { host } = new URL(exactOrigin(item, `${label}[${index}]`, options));
    if (hosts.has(host)) throw new Error(`${label}[${index}] repeats the host ${host}`);
    hosts.add(host);
    return item;
  });
}

/** Microsoft Graph's own address: as a public origin it serves the user lookups (dataverse.graphUsers) and nothing else. */
export const GRAPH_ORIGIN = 'https://graph.microsoft.com';
const isGraphOrigin = (origin) => origin === GRAPH_ORIGIN;

function graphName(input, publicOrigins, label) {
  if (!publicOrigins.some(isGraphOrigin)) return;
  if (input.graphUsers !== true)
    throw new Error(`${label}.publicOrigins lists ${GRAPH_ORIGIN}, which needs ${label}.graphUsers: true`);
  if (input.trustedAuthority)
    throw new Error(`${label}.publicOrigins: list ${GRAPH_ORIGIN} at the runtime that is the authority of this tenant`);
}

function publicNames(input, label) {
  const publicOrigins =
    input.publicOrigins === undefined ? [] : originList(input.publicOrigins, `${label}.publicOrigins`);
  const publicAuthority =
    input.publicAuthority == null ? null : exactOrigin(input.publicAuthority, `${label}.publicAuthority`);
  if (publicAuthority && publicOrigins.some((origin) => new URL(origin).host === new URL(publicAuthority).host))
    throw new Error(
      `${label}.publicAuthority must have a host of its own: an organization listed in publicOrigins signs its users in under its own name when publicAuthority is not set`,
    );
  graphName(input, publicOrigins, label);
  // Emitted when stated, so a runtime without public names keeps its settings and status as they are.
  return { ...(publicOrigins.length && { publicOrigins }), ...(publicAuthority && { publicAuthority }) };
}

function organizationList(value, label) {
  const organizations = originList(required(value, label), label);
  if (organizations.some(isGraphOrigin)) throw new Error(`${label}: ${GRAPH_ORIGIN} is not an organization`);
  return organizations;
}

// The organizations of other runtimes that this authority issues tokens for.
function authorityFor(value, label) {
  if (value == null) return null;
  plainObject(value, label);
  knownKeys(value, AUTHORITY_FOR_KEYS, label);
  return {
    organizations: organizationList(value.organizations, `${label}.organizations`),
    keysFile: optionalText(value.keysFile, `${label}.keysFile`),
  };
}

// The authority of another runtime that signs the users of this organization in.
function trustedAuthority(value, label) {
  if (value == null) return null;
  plainObject(value, label);
  knownKeys(value, TRUSTED_AUTHORITY_KEYS, label);
  const issuers = originList(required(value.issuers, `${label}.issuers`), `${label}.issuers`);
  if (!issuers.length) throw new Error(`${label}.issuers must name at least one origin of the authority`);
  const keysUrl = optionalText(value.keysUrl, `${label}.keysUrl`);
  const keysFile = optionalText(value.keysFile, `${label}.keysFile`);
  if ((keysUrl === null) === (keysFile === null))
    throw new Error(`${label} needs exactly one of keysUrl and keysFile: where the public keys of the authority are`);
  const url = keysUrl && URL.parse(keysUrl);
  if (keysUrl && (url?.protocol !== 'http:' || !isLoopbackOrigin(keysUrl) || url.username || url.password))
    throw new Error(`${label}.keysUrl must be an http URL on a loopback name; use keysFile for an authority elsewhere`);
  return { issuers, keysUrl, keysFile };
}

/** The settings of one authority for several organizations, and the rules between them. */
function linkedAuthority(input, label) {
  const linked = {
    authorityFor: authorityFor(input.authorityFor, `${label}.authorityFor`),
    trustedAuthority: trustedAuthority(input.trustedAuthority, `${label}.trustedAuthority`),
  };
  const used = Object.keys(linked).find((key) => linked[key]);
  if (!used) return {};
  if (linked.authorityFor && linked.trustedAuthority)
    throw new Error(
      `${label}.authorityFor and ${label}.trustedAuthority exclude each other: a tenant has one authority`,
    );
  if (input.tenantId == null)
    throw new Error(`${label}.${used} requires ${label}.tenantId, the same one in every organization of the tenant`);
  if (linked.trustedAuthority && input.publicAuthority != null)
    throw new Error(
      `${label}.publicAuthority belongs to the runtime that is the authority; list it in ${label}.trustedAuthority.issuers here`,
    );
  return { [used]: linked[used] };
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
    // Simulated failures of the Web API listener (dataverse-faults.mjs). Present only when configured: off by default.
    ...(input.faults === undefined || input.faults === null
      ? {}
      : { faults: faultRules(input.faults, `${label}.faults`) }),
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
    ...publicNames(input, label),
    ...linkedAuthority(input, label),
    // The Microsoft Graph user lookups over dataverse.users (dataverse-graph.mjs); off and absent unless configured.
    ...(input.graphUsers === undefined ? {} : { graphUsers: boolean(input.graphUsers, `${label}.graphUsers`, false) }),
    // organization.isauditenabled, organization.isduplicatedetectionenabled and the base currency and locale of the organization.
    auditing: boolean(input.auditing, `${label}.auditing`, false),
    duplicateDetection: boolean(input.duplicateDetection, `${label}.duplicateDetection`, true),
    // The plug-in execution limit of a custom API's handler; the platform's sandbox limit is 2 minutes.
    pluginTimeoutSeconds: integer(input.pluginTimeoutSeconds, `${label}.pluginTimeoutSeconds`, 120, 1, 3600),
    // How long an asynchronous plug-in or web hook job waits before it may start (ASYNC_START_DELAY_MS: the native
    // floor); 0 starts it on the next scheduler turn. A job regarding a row deleted meanwhile never runs.
    asyncStartDelayMs: integer(input.asyncStartDelayMs, `${label}.asyncStartDelayMs`, ASYNC_START_DELAY_MS, 0, 600000),
    // Whether the Web API keeps the answers of repeated record reads until the next change (dataverse-read-cache.mjs).
    readCache: boolean(input.readCache, `${label}.readCache`, false),
    // How many threads besides the main one answer record reads, each with a copy of the data (dataverse-read-workers.mjs).
    readWorkers: integer(input.readWorkers, `${label}.readWorkers`, 0, 0, MAX_READ_WORKERS),
    // How many finished requests the listener keeps for the administration (dataverse-request-log.mjs).
    requestLogSize: integer(input.requestLogSize, `${label}.requestLogSize`, 5000, 100, 50000),
    currencyCode: text(input.currencyCode, `${label}.currencyCode`, 'USD', /^[A-Z]{3}$/),
    currencySymbol: text(input.currencySymbol, `${label}.currencySymbol`, '$'),
    localeId: integer(input.localeId, `${label}.localeId`, 1033, 1, 65535),
    // The language packs installed beside the base language (dataverse-metadata-messages.mjs); present only when configured.
    ...(input.languagePacks === undefined
      ? {}
      : { languagePacks: lcids(input.languagePacks, `${label}.languagePacks`) }),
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
    // The names besides loopback under which a gateway may reach the listener, and the authority of another runtime.
    ...(settings.publicOrigins && { publicOrigins: settings.publicOrigins }),
    ...(settings.publicAuthority && { publicAuthority: settings.publicAuthority }),
    ...(settings.trustedAuthority && { trustedAuthority: settings.trustedAuthority.issuers }),
    ...(settings.authorityFor && { authorityFor: settings.authorityFor.organizations }),
    // The listening TDS port (null when the endpoint is disabled).
    tdsPort: runtime.tdsPort ?? null,
  };
}

/** The names besides loopback that these settings open: for a status, and to say what a gateway may reach. */
export const openedOrigins = ({ publicOrigins = [], publicAuthority = null } = {}) => [
  ...publicOrigins,
  ...(publicAuthority ? [publicAuthority] : []),
];

/** What a preflight names about the listener's public origins and its authority. */
export function dataverseNameFindings(value) {
  if (!value || typeof value !== 'object' || value.enabled === false) return [];
  const { publicAuthority, trustedAuthority, authorityFor } = value;
  const publicOrigins = (value.publicOrigins ?? []).filter((origin) => origin !== GRAPH_ORIGIN);
  const graph = publicOrigins.length !== (value.publicOrigins ?? []).length;
  const finding = (code, message) => ({ code, severity: 'info', message });
  return [
    ...(publicOrigins.length
      ? [
          finding(
            'DATAVERSE_PUBLIC_ORIGINS',
            `The Dataverse API also answers under ${publicOrigins.join(', ')}. Your gateway has to forward these names to the loopback listener.`,
          ),
        ]
      : []),
    ...(graph ? [finding('DATAVERSE_PUBLIC_GRAPH', `The Graph user lookups also answer under ${GRAPH_ORIGIN}.`)] : []),
    ...(publicAuthority
      ? [
          finding(
            'DATAVERSE_PUBLIC_AUTHORITY',
            `Users also sign in under ${publicAuthority}. That name answers the sign-in and token endpoints only.`,
          ),
        ]
      : []),
    ...(trustedAuthority
      ? [
          finding(
            'DATAVERSE_TRUSTED_AUTHORITY',
            `Users of this organization sign in at the authority of another runtime, ${trustedAuthority.issuers.join(', ')}. Its public keys are read from ${trustedAuthority.keysUrl ?? trustedAuthority.keysFile}.`,
          ),
        ]
      : []),
    ...(authorityFor
      ? [
          finding(
            'DATAVERSE_AUTHORITY_FOR',
            `This authority also issues tokens for ${authorityFor.organizations.join(', ')}.`,
          ),
        ]
      : []),
  ];
}

/** What a preflight names about the threads of record reads: `status` is that of a running listener. */
export function readWorkerFindings(value, status = null) {
  const workers = status?.workers ?? (value?.enabled === false ? 0 : (value?.readWorkers ?? 0));
  if (!workers) return [];
  const megabytes = Math.round((status?.memoryBytes ?? 0) / 1024 / 1024);
  const cost = 'Each one holds a copy of the organization, about five times the size of the saved state';
  const use = status ? `; ${status.ready} of them are ready and use ${megabytes} MB together` : '';
  const message = status?.stopped
    ? `dataverse.readWorkers: ${status.stopped}. The main thread answers all record reads.`
    : `${workers} worker threads answer record reads${use}. ${cost}.`;
  return [{ code: 'DATAVERSE_READ_WORKERS', severity: 'info', message }];
}

// The Dataverse status both hosts (server.mjs and standalone-runtime.mjs) return from GET /_sim/api/dataverse and in
// their state's dataverse section, so the two shapes cannot drift.
export function dataverseHostStatus(settings, runtime, { organizationAvailable, certificate, managedIdentity }) {
  // The failure rules in force, with their counters (dataverse-faults.mjs): absent when there are none.
  const faults = runtime.faults?.report() ?? [];
  return {
    ...dataverseStatus(settings, runtime),
    ...(faults.length ? { faults } : {}),
    // The threads that answer record reads, with their memory (dataverse.readWorkers): absent when there are none.
    ...(runtime.readWorkers ? { readWorkers: runtime.readWorkers.status() } : {}),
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
