// The `localServices` settings contract: validation only, no probe. local-services.mjs re-exports localServiceSettings;
// settings-contracts.mjs registers the parser on the config-load path. Every URL is loopback only.
import { isLoopbackUrl } from './loopback-url.mjs';
import { expectedKeys } from './close-matches.mjs';

const ID = /^[a-z][a-z0-9-]{0,63}$/i;
const VARIABLE = /^[A-Za-z_]\w{0,127}$/;
const KINDS = {
  http: { url: 'baseUrl', keys: ['kind', 'baseUrl', 'probe', 'required', 'description', 'browserAccess'] },
  'azure-storage': { url: 'blob', keys: ['kind', 'blob', 'probe', 'required', 'description'] },
  'service-bus': { url: null, keys: ['kind', 'connectionStringVariable', 'required', 'description'] },
};
const plainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Validates and normalises `localServices`: { <id>: { kind: http|azure-storage|service-bus, ... } }. */
function serviceBase(id, entry, label) {
  const at = `${label}.${id}`;
  if (!ID.test(id)) throw new Error(`${at}: service ids are letters, digits and hyphens`);
  if (!plainObject(entry)) throw new Error(`${at} must be an object`);
  const shape = KINDS[entry.kind];
  if (!shape) throw new Error(`${at}.kind must be one of ${Object.keys(KINDS).join(', ')}`);
  if (Object.hasOwn(entry, 'connectionString'))
    throw new Error(
      `${at}: connection strings never live in config; name an environment variable (connectionStringVariable)`,
    );
  for (const key of Object.keys(entry))
    if (!shape.keys.includes(key)) throw new Error(`Unknown ${at} key '${key}'${expectedKeys(shape.keys)}`);
  const normal = { kind: entry.kind, required: entry.required ?? false };
  if (typeof normal.required !== 'boolean') throw new Error(`${at}.required must be a boolean`);
  if (entry.description !== undefined) normal.description = String(entry.description);
  return { at, shape, normal };
}

function applyUrlService(entry, at, shape, normal) {
  const base = entry[shape.url];
  if (typeof base !== 'string' || !isLoopbackUrl(base))
    throw new Error(`${at}.${shape.url} must be an http(s) URL on localhost, 127.0.0.0/8 or ::1`);
  // Same rule as connectionSettings rewrites: credentials and query strings never live in config.
  const url = new URL(base);
  if (url.username || url.password || url.search || url.hash)
    throw new Error(`${at}.${shape.url} must be a plain http(s) URL without credentials, query or fragment`);
  normal[shape.url] = base;
  if (entry.probe === undefined) return;
  // An absolute path on the same origin; "//host" would name another host.
  if (typeof entry.probe !== 'string' || !entry.probe.startsWith('/') || entry.probe.startsWith('//'))
    throw new Error(`${at}.probe must be a path starting with /`);
  if (!isLoopbackUrl(new URL(entry.probe, base).href)) throw new Error(`${at}.probe must stay on loopback`);
  normal.probe = entry.probe;
}

function applyBusService(entry, at, normal) {
  if (typeof entry.connectionStringVariable !== 'string' || !VARIABLE.test(entry.connectionStringVariable))
    throw new Error(`${at}.connectionStringVariable must name an environment variable`);
  normal.connectionStringVariable = entry.connectionStringVariable;
}

function normalizeService(id, entry, label) {
  const { at, shape, normal } = serviceBase(id, entry, label);
  if (shape.url) applyUrlService(entry, at, shape, normal);
  else applyBusService(entry, at, normal);
  if (entry.browserAccess !== undefined) {
    if (typeof entry.browserAccess !== 'boolean') throw new Error(`${at}.browserAccess must be a boolean`);
    if (entry.browserAccess && new URL(normal.baseUrl).hostname === '[::1]')
      throw new Error(`${at}.baseUrl must use localhost instead of [::1] when browserAccess is enabled`);
    normal.browserAccess = entry.browserAccess;
  }
  return normal;
}

export function localServiceSettings(value, label = 'localServices') {
  if (value === undefined || value === null) return {};
  if (!plainObject(value)) throw new Error(`${label} must be an object keyed by service id`);
  const result = {};
  for (const [id, entry] of Object.entries(value)) result[id] = normalizeService(id, entry, label);
  return result;
}

/** The parser the config-key registry holds for `localServices`: an absent key stays absent. */
export const localServicesSettingParser = (value, label) =>
  value == null ? value : localServiceSettings(value, label);
