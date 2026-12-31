// Managed identity token endpoints for the Dataverse simulator. Three shapes share one token issuer (authority.issueManagedIdentityToken):
// the App Service endpoint (/msi/token, header secret), the IMDS endpoint (/metadata/identity/oauth2/token, Metadata header) and,
// when a secret directory is given, the Arc challenge on that same IMDS path. Pure: no sockets; the server mounts handle() and reads env().
import { randomBytes as nodeRandomBytes } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { arcKeyFolder, privateKeyFolder } from './arc-key-folder.mjs';
import { uuidV5 } from './uuid-v5.mjs';
import { GUID_PATTERN } from './dataverse-values.mjs';
import { resourceKey } from './dataverse-settings.mjs';
import { mappingsChangedInPlace } from './metadata-version.mjs';

const APP_SERVICE_PATH = '/msi/token';
const IMDS_PATH = '/metadata/identity/oauth2/token';
// App Service names the resource selector mi_res_id; IMDS names it msi_res_id. Both are accepted.
const SELECTORS = [
  ['client_id', 'clientId'],
  ['principal_id', 'principalId'],
  ['object_id', 'principalId'],
  ['mi_res_id', 'resourceId'],
  ['msi_res_id', 'resourceId'],
];

const PENDING_LIMIT = 16;

// A client that goes through http_proxy drops the port of the organization's URL.
const PORTLESS_LOOPBACK = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])\/?$/i;
const reply = (status, body, headers = {}) => ({
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  body,
});
const failure = (status, error, errorDescription, headers) =>
  reply(status, { error, error_description: errorDescription }, headers);

export function createManagedIdentityEndpoints({
  authority,
  settings,
  origin,
  secretFile,
  mode,
  randomBytes = nodeRandomBytes,
  privateFolder = privateKeyFolder,
}) {
  const identityHeader = randomBytes(24).toString('hex'); // per-run X-IDENTITY-HEADER value, published through env()
  const pending = new Map(); // secret -> file path of the unused Arc challenges
  const keys = secretFile === undefined ? null : arcKeyFolder(secretFile, privateFolder, randomBytes);
  const identities = () => settings.managedIdentities ?? [];
  const aliases = new Set((settings.resourceAliases ?? []).map(resourceKey));
  const namesOrganization = (resource) => PORTLESS_LOOPBACK.test(resource) || aliases.has(resourceKey(resource));

  // The docs give no body for an unknown identity; 401 unauthorized_client is the documented error for a misconfigured one.
  const unknownIdentity = () => failure(401, 'unauthorized_client', 'Identity not found');

  // One selector at most. With none, the first configured identity stands in for the system-assigned one (ponytail: settings carry no system-assigned identity).
  const selectIdentity = (searchParams) => {
    const given = SELECTORS.filter(([name]) => searchParams.get(name) !== null);
    if (given.length > 1) return { error: failure(400, 'invalid_request', 'Only one identity selector may be given.') }; // native body shape is a guess
    if (given.length === 0) return identities()[0] ? { identity: identities()[0] } : { error: unknownIdentity() };
    const [name, field] = given[0];
    const value = searchParams.get(name).toLowerCase();
    const identity = identities().find((item) => item[field]?.toLowerCase() === value);
    return identity ? { identity } : { error: unknownIdentity() };
  };

  // Shared by all three shapes; shape() picks the fields the endpoint returns.
  const issue = (searchParams, shape) => {
    const resource = searchParams.get('resource');
    if (!resource)
      return failure(
        400,
        'invalid_request',
        'The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed.',
      );
    const picked = selectIdentity(searchParams);
    if (picked.error) return picked.error;
    // An alias answers with the organization's own audience, so its Web API accepts the token.
    const token = authority.issueManagedIdentityToken({
      origin,
      clientId: picked.identity.clientId,
      resource: namesOrganization(resource) ? origin : resource,
    });
    if (!token) return failure(400, 'invalid_resource', `AADSTS50001: The application named ${resource} wasn't found.`); // wording after the AADSTS code is a guess
    return reply(200, shape({ ...token, resource }));
  };

  // Checked before any side effect (the Arc challenge writes a file). Native wording is a guess.
  const missingApiVersion = () => failure(400, 'invalid_request', "Required query variable 'api-version' is missing");

  const appService = ({ searchParams, headers }) => {
    if (headers['x-identity-header'] !== identityHeader)
      return failure(401, 'unauthorized_client', 'Missing or wrong X-IDENTITY-HEADER.'); // native status and body are a guess
    if (!searchParams.has('api-version')) return missingApiVersion();
    return issue(searchParams, (token) => ({
      access_token: token.access_token,
      expires_on: token.expires_on,
      resource: token.resource,
      token_type: token.token_type,
      client_id: token.client_id,
    }));
  };

  // Arc: an unauthenticated call gets a challenge naming a fresh single-use secret file; the re-call presents the file's contents.
  // ponytail: Map lookup, not constant-time; loopback simulator only.
  const challenge = () => {
    const folder = keys.open();
    if (!folder) return failure(500, 'server_error', keys.problem());
    const secret = randomBytes(32).toString('hex');
    const path = join(folder, `identity-${randomBytes(6).toString('hex')}.key`);
    writeFileSync(path, secret, { mode: 0o600 });
    // ponytail: FIFO cap of 16 unused challenges, not expiry; a loopback simulator's clients redeem theirs at once.
    while (pending.size >= PENDING_LIMIT) {
      const [oldest, oldestPath] = pending.entries().next().value;
      pending.delete(oldest);
      rmSync(oldestPath, { force: true });
    }
    pending.set(secret, path);
    // The Arc docs give no 401 body; this one is a guess.
    return failure(401, 'unauthorized', 'Authorization required', { 'www-authenticate': `Basic realm=${path}` });
  };

  const imds = (req) => {
    // The docs list bad_request_102 as the error; the invalid_request body is a guess.
    if (req.headers.metadata !== 'true')
      return failure(400, 'invalid_request', 'Required metadata header not specified');
    if (!req.searchParams.has('api-version')) return missingApiVersion();
    if (keys) {
      const auth = req.headers.authorization ?? '';
      const secret = auth.startsWith('Basic ') ? auth.slice(6) : null;
      const path = secret === null ? undefined : pending.get(secret);
      if (path === undefined) return challenge();
      pending.delete(secret);
      rmSync(path, { force: true }); // single use
    }
    return issue(req.searchParams, (token) => ({
      access_token: token.access_token,
      refresh_token: '',
      expires_in: token.expires_in,
      expires_on: token.expires_on,
      not_before: token.not_before,
      resource: token.resource,
      token_type: token.token_type,
    }));
  };

  // The mode names one path: appservice answers /msi/token, imds and arc answer the IMDS path. Without a mode both answer.
  const modePath = mode === 'appservice' ? APP_SERVICE_PATH : IMDS_PATH;
  const pathServed = (pathname) => mode === undefined || pathname === modePath;

  // null when the request is not for a managed identity path (or uses a verb these endpoints do not take).
  const handle = (req) => {
    // @azure/msal-node ends the IMDS address it builds from AZURE_POD_IDENTITY_AUTHORITY_HOST with a slash.
    const pathname = req.pathname.replace(/\/$/, '');
    if (req.method !== 'GET' || !pathServed(pathname)) return null;
    if (pathname === APP_SERVICE_PATH) return appService(req);
    if (pathname === IMDS_PATH) return imds(req);
    return null;
  };

  const env = () => ({
    IDENTITY_ENDPOINT: `${origin}${APP_SERVICE_PATH}`,
    IDENTITY_HEADER: identityHeader,
    IMDS_ENDPOINT: origin,
  });

  /**
   * The variables that lead the identity libraries of one process to these endpoints: the mode's own, because the
   * libraries choose the endpoint shape by the names that are set. selected: true for the default identity, or a client id.
   */
  const processEnv = (selected) => {
    const clientId = selected === true ? null : selected.toLowerCase();
    if (!identities().some((item) => clientId === null || item.clientId.toLowerCase() === clientId))
      throw new Error('managedIdentity requires an identity of dataverse.managedIdentities.');
    const variables = {
      appservice: { IDENTITY_ENDPOINT: `${origin}${APP_SERVICE_PATH}`, IDENTITY_HEADER: identityHeader },
      imds: { IMDS_ENDPOINT: origin, AZURE_POD_IDENTITY_AUTHORITY_HOST: origin },
      arc: { IMDS_ENDPOINT: origin, IDENTITY_ENDPOINT: `${origin}${IMDS_PATH}` },
    }[mode ?? 'appservice'];
    return { ...variables, ...(clientId && { AZURE_CLIENT_ID: clientId }) };
  };

  const close = () => {
    for (const file of pending.values()) rmSync(file, { force: true });
    pending.clear();
    keys?.close();
  };
  /** Why no Arc challenge can be issued in this project; null when nothing stands in the way. */
  const problem = () => keys?.problem() ?? null;
  return { handle, env, processEnv, problem, close };
}

// The managedidentity table: one row per configured identity; an identity's application user is created by the security
// seeding (dataverse-security.mjs applicationUser).
// credentialsource 2 (IsManaged) and subjectscope 1 are the docs' example values; version 0 is a placeholder.
const MANAGED_IDENTITY_FIELDS = {
  managedidentityid: { dataverseType: 'uniqueidentifier' },
  name: { dataverseType: 'nvarchar' },
  applicationid: { dataverseType: 'uniqueidentifier' },
  tenantid: { dataverseType: 'uniqueidentifier' },
  credentialsource: {
    dataverseType: 'picklist',
    options: [
      { value: 0, label: 'ClientSecret' },
      { value: 1, label: 'KeyVault' },
      { value: 2, label: 'IsManaged' },
      { value: 3, label: 'MicrosoftFirstPartyCertificate' },
    ],
  },
  // The table reference spells value 1 "EnviornmentScope"; the configure-app article says "EnvironmentScope".
  subjectscope: {
    dataverseType: 'picklist',
    options: [
      { value: 0, label: 'GlobalScope' },
      { value: 1, label: 'EnviornmentScope' },
      { value: 2, label: 'DevOnlyScope' },
    ],
  },
  version: { dataverseType: 'int' },
  statecode: {
    dataverseType: 'state',
    options: [
      { value: 0, label: 'Active' },
      { value: 1, label: 'Inactive' },
    ],
  },
  statuscode: {
    dataverseType: 'status',
    statuses: [
      { value: 1, label: 'Active', state: 0 },
      { value: 2, label: 'Inactive', state: 1 },
    ],
  },
  ownerid: { dataverseType: 'lookup' },
};

const lowerGuid = (value) => String(value ?? '').toLowerCase();

const seededId = (tenantId, applicationId) => uuidV5(tenantId, `managedidentity:${lowerGuid(applicationId)}`);

// Older stores have no ownership list. Infer it once, before the next PATCH can change applicationid or tenantid.
function legacySeedIds(rows, pending) {
  return rows
    .filter((row) => {
      const id = lowerGuid(row.managedidentityid);
      return pending.has(id) || (GUID_PATTERN.test(row.tenantid) && id === seededId(row.tenantid, row.applicationid));
    })
    .map((row) => lowerGuid(row.managedidentityid));
}

/** The table's mapping with its columns. A Solution's own mapping of the table gets the columns it lacks. */
export function seedManagedIdentityMapping(store) {
  const known = store.state.mappings.managedidentity,
    columns = known && JSON.stringify(known.fields);
  const mapping = (store.state.mappings.managedidentity ??= {
    logicalName: 'managedidentity',
    entitySet: 'managedidentities',
    idColumn: 'managedidentityid',
    nameColumn: 'name',
    userConfigured: true,
    dataverseOnly: true,
    fields: {},
    relationships: {},
  });
  mapping.fields ??= {};
  for (const [name, type] of Object.entries(MANAGED_IDENTITY_FIELDS)) mapping.fields[name] ??= structuredClone(type);
  // Upgrade the previous local default in persisted simulator tables without rewriting solution metadata.
  const options = mapping.fields.subjectscope.options;
  if (mapping.dataverseOnly && !mapping.dataverseMetadata && Array.isArray(options)) {
    const scope = options.find((option) => option.value === 1);
    if (scope?.label === 'EnvironmentScope') scope.label = 'EnviornmentScope';
  }
  // A mapping that was there got columns or the label where it is, and nothing is logged.
  if (known && JSON.stringify(mapping.fields) !== columns) mappingsChangedInPlace(store);
}

// Synchronize only simulator-owned ids. Dataverse plug-ins bind to independently created rows by managedidentityid,
// and more than one such record can use the same application. Runs inside the caller's store.transact.
export function seedManagedIdentityRows(store, { tenantId, identities = [] }) {
  seedManagedIdentityMapping(store);
  const rows = (store.state.tables.managedidentity ??= []);
  const pending = new Map(identities.map((identity) => [seededId(tenantId, identity.clientId), identity]));
  const dataverse = (store.state.dataverse ??= {});
  const previous = new Set(dataverse.seededManagedIdentityIds ?? legacySeedIds(rows, pending));
  const owned = new Set(pending.keys());
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    const id = lowerGuid(row.managedidentityid);
    if (!previous.has(id)) {
      // A caller can reuse a retired id. Do not overwrite or claim that record on re-registration.
      pending.delete(id);
      owned.delete(id);
      continue;
    }
    const identity = pending.get(id);
    if (identity) {
      // Keep state, federation version, scope and ownership set through Dataverse.
      Object.assign(row, {
        name: identity.displayName,
        applicationid: lowerGuid(identity.clientId),
        tenantid: tenantId,
      });
      pending.delete(id);
    } else rows.splice(i, 1);
  }
  for (const [managedidentityid, identity] of pending) {
    rows.push({
      managedidentityid,
      name: identity.displayName,
      applicationid: lowerGuid(identity.clientId),
      tenantid: tenantId,
      credentialsource: 2,
      subjectscope: 1,
      version: 0,
      statecode: 0,
      statuscode: 1,
    });
  }
  dataverse.seededManagedIdentityIds = [...owned];
  return rows;
}
