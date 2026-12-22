// The `providers.azureEndpoints` settings contract: validation only, no listener. settings-contracts.mjs registers it on the
// config-load path.

export const DEVELOPMENT_ACCOUNT = 'devstoreaccount1';
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const PROVIDER_ID = /^[a-z][a-z0-9-]{0,63}$/;

function known(value, keys, label) {
  if (!plain(value)) throw new Error(`${label} must be true, false or an object`);
  for (const key of Object.keys(value))
    if (!keys.includes(key)) throw new Error(`Unknown ${label} key '${key}'; expected ${keys.join(', ')}`);
}
function port(value, label) {
  if (value === undefined) return 0;
  if (!Number.isInteger(value) || value < 0 || value > 65535)
    throw new Error(`${label} must be a port from 0 through 65535 (0 picks a free one)`);
  return value;
}
// A part is on unless it is false; null is how a normalised setting says so.
function part(value, parse) {
  if (value === false || value === null) return null;
  return parse(value === true || value === undefined ? {} : value);
}

function storageSettings(value, label) {
  known(value, ['account', 'provider', 'blobPort', 'queuePort', 'tablePort'], label);
  const { account, provider = 'local' } = value;
  if (account !== undefined && !/^[a-z0-9]{3,24}$/.test(account))
    throw new Error(`${label}.account must be 3-24 lower-case letters and digits`);
  if (typeof provider !== 'string' || !PROVIDER_ID.test(provider))
    throw new Error(`${label}.provider must name a storage provider of providers.storage`);
  return {
    ...(account === undefined ? {} : { account }),
    provider,
    blobPort: port(value.blobPort, `${label}.blobPort`),
    queuePort: port(value.queuePort, `${label}.queuePort`),
    tablePort: port(value.tablePort, `${label}.tablePort`),
  };
}
function serviceBusSettings(value, label) {
  known(value, ['port'], label);
  return { port: port(value.port, `${label}.port`) };
}

/** Normalises `providers.azureEndpoints` → null (off) or { key, storage, serviceBus }, where a part that is off is null. */
export function azureEndpointSettings(value, label = 'providers.azureEndpoints') {
  if (value === undefined || value === null || value === false) return null;
  const settings = value === true ? {} : value;
  known(settings, ['key', 'storage', 'serviceBus'], label);
  const key = settings.key ?? 'generated';
  // Never a literal key: the well-known development keys are public, any other key is generated on this machine.
  if (key !== 'generated' && key !== 'development') throw new Error(`${label}.key must be generated or development`);
  return {
    key,
    storage: part(settings.storage, (item) => storageSettings(item, `${label}.storage`)),
    serviceBus: part(settings.serviceBus, (item) => serviceBusSettings(item, `${label}.serviceBus`)),
  };
}
