import { randomUUID } from 'node:crypto';
import { ENVIRONMENTS } from './ui/tools/connection-shape.mjs';
import { prismError, readJson, writeJson } from './state.mjs';

/** The environment variable that holds Prism's token broker key in the Refract daemon it starts. */
export const BROKER_KEY_VARIABLE = 'PAQVILO_PRISM_BROKER_KEY';
// Microsoft's public client that XrmToolBox and PPTB use for interactive Dataverse sign-in.
const DEFAULT_PUBLIC_CLIENT = '51f81489-12ee-4a9e-aaae-a2591f45987d';
const KINDS = new Set(['mirage', 'dataverse']);
const AUTH_TYPES = {
  mirage: ['mirage-application', 'client-secret'],
  dataverse: ['browser', 'device-code', 'client-secret'],
};
const GUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const TENANT_DOMAIN = /^[a-z0-9.-]+\.[a-z]{2,}$/i;
/** A tenant is a GUID, a well-known alias or a verified domain name. */
const TENANT = {
  test: (value) =>
    GUID.test(value) || ['organizations', 'common'].includes(value.toLowerCase()) || TENANT_DOMAIN.test(value),
};
const VARIABLE = /^[A-Za-z_]\w*$/;
const COLOR = /^#[0-9a-f]{6}$/i;
const BROWSERS = new Set(['default', 'edge', 'chrome']);
const ENTRA_HOSTS = new Set([
  'login.microsoftonline.com',
  'login.microsoftonline.us',
  'login.chinacloudapi.cn',
  'login.partner.microsoftonline.cn',
]);
const loopback = (hostname) => ['127.0.0.1', 'localhost', '[::1]'].includes(hostname);

const invalid = (message) => prismError(message, 'invalid_connection', 400);

/** An origin Refract accepts: HTTPS, or HTTP on a loopback host, with no credentials, path, query or fragment. */
function organizationOrigin(value, label = 'url') {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw invalid(`${label} must be an absolute URL.`);
  }
  if (url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname))
    throw invalid(`${label} must be an origin without credentials, path, query or fragment.`);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback(url.hostname)))
    throw invalid(`${label} must use HTTPS, or HTTP on a loopback host.`);
  return url.origin;
}

function text(value, label, { max = 120, optional = false } = {}) {
  const trimmed = typeof value === 'string' ? value.normalize('NFC').trim() : value;
  if (trimmed == null || trimmed === '') {
    if (optional) return null;
    throw invalid(`Enter ${label}.`);
  }
  if (typeof trimmed !== 'string' || trimmed.length > max)
    throw invalid(`${label} must be text of at most ${max} characters.`);
  return trimmed;
}

// Names compare as people read them: case and Unicode form do not make a second connection.
const sameName = (a, b) => a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();

function matching(value, pattern, label, { optional = false } = {}) {
  if (optional && (value == null || value === '')) return null;
  if (typeof value !== 'string' || !pattern.test(value)) throw invalid(`${label} is not valid.`);
  return value;
}

// An authority is an origin Refract accepts plus an optional tenant path, for example https://login.microsoftonline.com/<tenant>.
function authorityUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw invalid('authority must be an absolute URL.');
  }
  if (url.username || url.password || url.search || url.hash)
    throw invalid('authority must not have credentials, a query or a fragment.');
  // A client secret is only ever sent to a local authority or a Microsoft Entra sign-in host.
  if (!loopback(url.hostname) && !(url.protocol === 'https:' && ENTRA_HOSTS.has(url.hostname)))
    throw invalid(`authority must be a loopback authority or one of ${[...ENTRA_HOSTS].join(', ')}.`);
  return `${organizationOrigin(url.origin, 'authority')}${url.pathname.replace(/\/$/, '')}`;
}

function loopbackAdminUrl(value) {
  if (value == null || value === '') return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw invalid('mirage.adminUrl must be an absolute URL.');
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !loopback(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw invalid('mirage.adminUrl must be a loopback address.');
  return url.href;
}

function authFor(kind, auth = {}, url) {
  const type = auth.type;
  if (!AUTH_TYPES[kind].includes(type))
    throw invalid(`A ${kind} connection authenticates with ${AUTH_TYPES[kind].join(', ')}.`);
  if (type === 'mirage-application')
    return {
      type,
      tenantId: matching(auth.tenantId, TENANT, 'tenantId'),
      clientId: matching(auth.clientId, GUID, 'clientId'),
    };
  if (type === 'client-secret')
    return {
      type,
      tenantId: matching(auth.tenantId, TENANT, 'tenantId'),
      clientId: matching(auth.clientId, GUID, 'clientId'),
      secretEnvironmentVariable: matching(auth.secretEnvironmentVariable, VARIABLE, 'secretEnvironmentVariable'),
      authority: auth.authority == null ? null : authorityUrl(auth.authority),
    };
  if (type === 'browser' && new URL(url).protocol !== 'https:')
    throw invalid('Browser sign-in needs an HTTPS organization; use a client secret for a local organization.');
  const browser = auth.browser ?? { browser: 'default' };
  if (type === 'browser' && !BROWSERS.has(browser.browser)) throw invalid('Choose the system browser, Edge or Chrome.');
  return {
    type,
    tenantId: matching(auth.tenantId ?? 'organizations', TENANT, 'tenantId'),
    clientId: matching(auth.clientId ?? DEFAULT_PUBLIC_CLIENT, GUID, 'clientId'),
    ...(type === 'browser'
      ? {
          loginHint: text(auth.loginHint, 'loginHint', { optional: true, max: 254 }),
          browser: {
            browser: browser.browser,
            ...(browser.profile ? { profile: text(browser.profile, 'browser profile') } : {}),
          },
        }
      : {}),
  };
}

/** Validates and normalizes a connection definition; credentials themselves are refused, only their sources are kept. */
function normalizeConnection(input, existing = null) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Send a connection object.');
  for (const key of ['secret', 'clientSecret', 'password', 'accessToken', 'token'])
    if (Object.hasOwn(input, key) || Object.hasOwn(input.auth ?? {}, key))
      throw invalid('Prism stores where a secret comes from, never the secret. Use secretEnvironmentVariable.');
  const kind = input.kind ?? existing?.kind ?? 'dataverse';
  if (!KINDS.has(kind)) throw invalid('kind must be mirage or dataverse.');
  const url = organizationOrigin(input.url ?? existing?.url);
  if (kind === 'mirage' && !loopback(new URL(url).hostname))
    throw invalid('A Mirage organization runs on this computer: use its loopback address.');
  const environment = input.environment ?? existing?.environment ?? (kind === 'mirage' ? 'local' : 'dev');
  if (!ENVIRONMENTS.includes(environment)) throw invalid(`environment must be one of ${ENVIRONMENTS.join(', ')}.`);
  const now = new Date().toISOString();
  const mirage = kind === 'mirage' ? (input.mirage ?? existing?.mirage ?? {}) : null;
  const auth = authFor(kind, input.auth ?? existing?.auth, url);
  const refract = { ...existing?.refract, connectionId: existing?.refract?.connectionId ?? null };
  // Refract keys its token cache and active session binding on the projected OAuth credentials.
  // Rotate the broker client when the upstream identity changes at the same organization.
  if (
    existing &&
    (url !== existing.url ||
      environment !== existing.environment ||
      JSON.stringify(auth) !== JSON.stringify(existing.auth))
  )
    refract.brokerClientId = randomUUID();
  return {
    id: existing?.id ?? randomUUID(),
    name: text(input.name ?? existing?.name, 'a connection name', { max: 80 }),
    kind,
    environment,
    url,
    // `color: null` clears the colour; leaving it out keeps the current one.
    color: matching(Object.hasOwn(input, 'color') ? input.color : (existing?.color ?? null), COLOR, 'color', {
      optional: true,
    }),
    auth,
    ...(mirage
      ? {
          mirage: {
            adminUrl: loopbackAdminUrl(mirage.adminUrl),
            site: text(mirage.site, 'site', { optional: true }),
            stateFile: text(mirage.stateFile, 'stateFile', { optional: true, max: 4096 }),
            projectFolder: text(mirage.projectFolder, 'projectFolder', { optional: true, max: 4096 }),
            uniqueName: text(mirage.uniqueName, 'uniqueName', { optional: true }),
          },
        }
      : {}),
    refract,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    lastUsedAt: existing?.lastUsedAt ?? null,
  };
}

/** The token endpoint a connection's credentials are requested from: its configured authority, Mirage's or Entra's. */
export function upstreamTokenEndpoint(connection) {
  const { auth } = connection;
  const authority =
    auth.authority ??
    (connection.kind === 'mirage'
      ? `${connection.url}/${auth.tenantId}`
      : `https://login.microsoftonline.com/${auth.tenantId}`);
  const endpoint = new URL(`${authority}/oauth2/v2.0/token`);
  // Checked again where the secret leaves, so a hand-edited connections.json cannot redirect it.
  if (!loopback(endpoint.hostname) && !(endpoint.protocol === 'https:' && ENTRA_HOSTS.has(endpoint.hostname)))
    throw prismError(
      'Prism sends a client secret only to a loopback or Microsoft Entra authority.',
      'authority_not_allowed',
      400,
    );
  return endpoint.href;
}

/**
 * The Refract connection profile for a Prism connection. Prism-credentialed connections use Refract's client
 * credentials mode against Prism's token broker; interactive ones use Refract's own browser or device sign-in.
 */
export function refractProfile(connection, { brokerOrigin }) {
  const base = {
    name: connection.name,
    organizationUrl: connection.url,
    bearerEnvironmentVariable: null,
    oauth: null,
    deviceOAuth: null,
    tokenProvider: null,
    browserOAuth: null,
    browser: null,
  };
  const { auth } = connection;
  if (auth.type === 'mirage-application' || auth.type === 'client-secret')
    return {
      ...base,
      oauth: {
        tokenEndpoint: `${brokerOrigin}/_prism/oauth/${connection.id}/token`,
        clientId: connection.refract?.brokerClientId ?? connection.id,
        clientSecretEnvironmentVariable: BROKER_KEY_VARIABLE,
      },
    };
  const authority =
    connection.kind === 'mirage'
      ? `${connection.url}/${auth.tenantId}`
      : `https://login.microsoftonline.com/${auth.tenantId}`;
  if (auth.type === 'device-code')
    return {
      ...base,
      deviceOAuth: {
        deviceEndpoint: `${authority}/oauth2/v2.0/devicecode`,
        tokenEndpoint: `${authority}/oauth2/v2.0/token`,
        clientId: auth.clientId,
      },
    };
  return {
    ...base,
    browserOAuth: {
      clientId: auth.clientId,
      tenantId: auth.tenantId,
      ...(auth.loginHint ? { loginHint: auth.loginHint } : {}),
    },
    browser: auth.browser,
  };
}

/** The connection list in `.paqvilo/prism/connections.json`. Writes are serialized and atomic. */
export class ConnectionStore {
  constructor(file) {
    this.file = file;
  }

  async list() {
    if (this.beforePublish) return structuredClone(this.beforePublish);
    const document = await readJson(this.file, { schemaVersion: 1, connections: [] });
    if (this.beforePublish) return structuredClone(this.beforePublish);
    if (document?.schemaVersion !== 1 || !Array.isArray(document.connections))
      throw prismError(`${this.file} is not a Prism connection list.`, 'prism_state_invalid', 500);
    return document.connections;
  }

  async get(id) {
    const connection = (await this.list()).find((item) => item.id === id);
    if (!connection) throw prismError('Connection was not found.', 'connection_not_found', 404);
    return connection;
  }

  change(operation, publish) {
    const next = Promise.resolve(this.queue).then(async () => {
      const connections = await this.list();
      const previous = publish && structuredClone(connections);
      const result = await operation(connections);
      // Retire the old profile only after a successful disk write. Readers, including the token broker,
      // keep seeing the previous definition until Refract accepts the retirement.
      this.beforePublish = previous;
      try {
        await writeJson(this.file, { schemaVersion: 1, connections });
        if (publish)
          await publish(result).catch(async (error) => {
            await writeJson(this.file, { schemaVersion: 1, connections: previous });
            throw error;
          });
      } finally {
        this.beforePublish = null;
      }
      return result;
    });
    this.queue = next.catch(() => {});
    return next;
  }

  create(input) {
    return this.change((connections) => {
      const connection = normalizeConnection(input);
      if (connections.some((item) => sameName(item.name, connection.name)))
        throw prismError(`A connection named ${connection.name} exists.`, 'connection_exists', 409);
      connections.push(connection);
      return connection;
    });
  }

  update(id, patch, bind, publish) {
    return this.change(async (connections) => {
      const index = connections.findIndex((item) => item.id === id);
      if (index === -1) throw prismError('Connection was not found.', 'connection_not_found', 404);
      const connection = normalizeConnection({ ...patch, kind: connections[index].kind }, connections[index]);
      if (connections.some((item, other) => other !== index && sameName(item.name, connection.name)))
        throw prismError(`A connection named ${connection.name} exists.`, 'connection_exists', 409);
      if (bind) connection.refract.connectionId = await bind(connection, connections[index]);
      connections[index] = connection;
      return connection;
    }, publish);
  }

  /** Puts a stored connection back exactly as it was, after a change Refract refused. */
  restore(previous) {
    return this.change((connections) => {
      const index = connections.findIndex((item) => item.id === previous.id);
      if (index === -1) connections.push(previous);
      else connections[index] = previous;
      return previous;
    });
  }

  /** Records Prism-internal facts (Refract binding, last use) without revalidating the user's definition. */
  annotate(id, facts) {
    return this.change((connections) => {
      const connection = connections.find((item) => item.id === id);
      if (!connection) throw prismError('Connection was not found.', 'connection_not_found', 404);
      if (facts.refractConnectionId !== undefined)
        connection.refract = { ...connection.refract, connectionId: facts.refractConnectionId };
      if (facts.rotateBroker) connection.refract.brokerClientId = randomUUID();
      if (facts.lastUsedAt) connection.lastUsedAt = facts.lastUsedAt;
      if (facts.url) connection.url = organizationOrigin(facts.url);
      if (facts.mirage) connection.mirage = { ...connection.mirage, ...facts.mirage };
      return connection;
    });
  }

  remove(id, publish) {
    return this.change((connections) => {
      const index = connections.findIndex((item) => item.id === id);
      if (index === -1) throw prismError('Connection was not found.', 'connection_not_found', 404);
      return connections.splice(index, 1)[0];
    }, publish);
  }
}
