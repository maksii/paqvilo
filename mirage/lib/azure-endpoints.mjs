// The loopback Azure endpoints of a runtime (providers.azureEndpoints): Blob, Queue, Table and Service Bus listeners for
// unmodified SDK clients, over the state that flows and web hooks use. This module owns the keys, the listeners' lifecycle and
// the connection strings. Keys leave it only through connectionStrings(), environment() and secrets().
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createBlobStore } from './azure-blob-store.mjs';
import { blobRoutes } from './azure-blob-endpoint.mjs';
import { DEVELOPMENT_ACCOUNT } from './azure-endpoint-settings.mjs';
import { queueRoutes } from './azure-queue-endpoint.mjs';
import { listenStorage, xmlError } from './azure-storage-http.mjs';
import { tableError, tableRoutes } from './azure-table-endpoint.mjs';
import { SERVICE_BUS_KEY_NAME, startServiceBusEndpoint } from './service-bus-endpoint.mjs';
import { keepOriginal } from './start-writes.mjs';
import { ProviderError } from './storage-provider.mjs';

const HOST = '127.0.0.1';
// The public keys of the Azure Storage and Service Bus emulators, for tools that only accept those.
// https://learn.microsoft.com/azure/storage/common/storage-use-azurite#well-known-storage-account-and-key
const DEVELOPMENT_KEYS = Object.freeze({
  storage: 'Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==',
  serviceBus: 'SAS_KEY_VALUE',
});
const REDACTED = '[redacted]';
const STORAGE_CONNECTIONS = new Set(['azure-blob', 'azure-queues', 'azure-tables']);

const validKeys = (keys) =>
  ['storage', 'serviceBus'].every((name) => /^[A-Za-z0-9+/]{40,}={0,2}$/.test(keys?.[name] ?? ''));
/** The text of the key file, or null when there is none. One that cannot be read counts as damaged. */
const keyFileText = (file) =>
  fs.readFile(file, 'utf8').catch((error) => (['ENOENT', 'ENOTDIR'].includes(error.code) ? null : ''));
function parsedKeys(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
/** The generated keys of a state directory, created once; without one they last as long as the runtime. */
async function generatedKeys(stateDirectory) {
  const fresh = { storage: randomBytes(64).toString('base64'), serviceBus: randomBytes(32).toString('base64') };
  if (!stateDirectory) return fresh;
  const file = path.join(stateDirectory, 'azure-endpoints', 'keys.json');
  let text = await keyFileText(file);
  if (text === null) {
    await keepOriginal(file);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(file, JSON.stringify(fresh), { flag: 'wx', mode: 0o600 });
      return fresh;
    } catch (error) {
      // Another runtime wrote it in the meantime.
      if (error.code !== 'EEXIST') throw error;
      text = await keyFileText(file);
    }
  }
  const kept = parsedKeys(text);
  if (!validKeys(kept))
    throw new ProviderError(
      'Unavailable',
      'The Azure endpoint key file is damaged. Delete azure-endpoints/keys.json in the state directory.',
    );
  return { storage: kept.storage, serviceBus: kept.serviceBus };
}

const connectionString = (parts) =>
  Object.entries(parts)
    .map(([name, value]) => `${name}=${value};`)
    .join('');

/**
 * settings: azureEndpointSettings(...). connections: the runtime's connections. providerOf(id): a guarded storage provider.
 * broker: createServiceBusBroker(...). Nothing listens until start().
 */
export function createAzureEndpoints({
  settings,
  connections = {},
  store,
  providerOf,
  broker,
  now,
  stateDirectory,
  diagnostic,
}) {
  const bound = Object.values(connections ?? {})
    .filter((entry) => STORAGE_CONNECTIONS.has(entry?.provider))
    .map((entry) => ({ provider: entry.provider, ...entry.settings.parameters }));
  const owners = [...new Set(bound.map(({ account }) => account))];
  // Without a setting, the account that the connections agree on, so a client sees the flows' data.
  const account = settings.storage?.account ?? (owners.length === 1 ? owners[0] : DEVELOPMENT_ACCOUNT);
  const accounts = new Set([account, ...owners]);
  const defaultStorage = settings.storage?.provider;
  if (settings.storage) providerOf(defaultStorage); // an unknown id fails here, before anything listens
  const blobs =
    settings.storage &&
    createBlobStore({
      store,
      bindings: bound.filter(({ provider }) => provider === 'azure-blob'),
      providerOf,
      defaultStorage,
    });
  const listeners = {};
  let keys = null,
    starting = null;

  const origin = (service) => (listeners[service] ? `http://${HOST}:${listeners[service].port}` : null);
  const failed = (service) => (error) =>
    diagnostic({
      code: 'AZURE_ENDPOINT_REQUEST_FAILED',
      severity: 'error',
      service,
      message: `The local ${service} endpoint failed to answer a request: ${error?.code ?? error?.name ?? 'unknown error'}.`,
    });
  async function listen() {
    keys = settings.key === 'development' ? DEVELOPMENT_KEYS : await generatedKeys(stateDirectory);
    const storage = (service, port, route, errorReply) =>
      listenStorage({
        service,
        accounts,
        key: keys.storage,
        clock: store.clock,
        host: HOST,
        port,
        route,
        errorReply,
        onError: failed(service),
      });
    if (settings.storage) {
      const { blobPort, queuePort, tablePort } = settings.storage;
      listeners.blob = await storage('blob', blobPort, blobRoutes({ blobs, origin: () => origin('blob') }), xmlError);
      listeners.queue = await storage(
        'queue',
        queuePort,
        queueRoutes({ store, origin: () => origin('queue') }),
        xmlError,
      );
      listeners.table = await storage(
        'table',
        tablePort,
        tableRoutes({ store, origin: () => origin('table') }),
        tableError,
      );
    }
    if (settings.serviceBus)
      listeners.serviceBus = await startServiceBusEndpoint({
        broker,
        key: keys.serviceBus,
        clock: { now },
        host: HOST,
        port: settings.serviceBus.port,
      });
  }
  async function close() {
    await starting?.catch(() => {});
    for (const name of Object.keys(listeners)) {
      await listeners[name].close();
      delete listeners[name];
    }
    starting = null;
  }

  const storageString = (key, name = account) =>
    connectionString({
      DefaultEndpointsProtocol: 'http',
      AccountName: name,
      AccountKey: key,
      BlobEndpoint: `${origin('blob')}/${name}`,
      QueueEndpoint: `${origin('queue')}/${name}`,
      TableEndpoint: `${origin('table')}/${name}`,
    });
  const serviceBusString = (key) =>
    connectionString({
      Endpoint: `sb://${HOST}:${listeners.serviceBus.port}`,
      SharedAccessKeyName: SERVICE_BUS_KEY_NAME,
      SharedAccessKey: key,
      UseDevelopmentEmulator: 'true',
    });
  const strings = (storageKey, serviceBusKey) => ({
    ...(listeners.table ? { storage: storageString(storageKey) } : {}),
    ...(listeners.serviceBus ? { serviceBus: serviceBusString(serviceBusKey) } : {}),
  });

  const usable = () => (keys ? strings(keys.storage, keys.serviceBus) : {});

  return {
    descriptor: Object.freeze({
      name: 'provider:azure-endpoints',
      kind: 'provider',
      version: '1',
      level: 'behaviour',
      operations: Object.freeze([
        ...(settings.storage ? ['blob', 'queue', 'table'] : []),
        ...(settings.serviceBus ? ['serviceBus'] : []),
      ]),
      requires: Object.freeze(['providers.storage', 'providers.messaging']),
      principal: 'shared-key',
      stateOwner: 'storage, state:simulator and messaging',
      lifecycle: 'runtime',
    }),
    /** Starts every configured listener once; a listener that cannot start closes the others and fails. */
    start() {
      starting ??= listen().catch(async (error) => {
        starting = null;
        await close();
        const { port, code } = error;
        if (code !== 'EADDRINUSE') throw error;
        throw new ProviderError('Unavailable', `providers.azureEndpoints cannot listen on port ${port}: it is in use.`);
      });
      return starting;
    },
    close,
    /** Endpoints and connection strings for status, without the keys. */
    describe: () => ({
      key: settings.key,
      listening: Object.keys(listeners).length > 0,
      storage: settings.storage && {
        accounts: [...accounts],
        account,
        blob: origin('blob'),
        queue: origin('queue'),
        table: origin('table'),
      },
      serviceBus: settings.serviceBus && {
        endpoint: listeners.serviceBus ? `sb://${HOST}:${listeners.serviceBus.port}` : null,
        entities: broker.entities().map(({ name, kind }) => ({ name, kind })),
      },
      connectionStrings: strings(REDACTED, REDACTED),
    }),
    /** { storage, serviceBus }: the usable connection strings, keys included. */
    connectionStrings: usable,
    /** The variables a companion service receives. */
    environment() {
      const { storage, serviceBus } = usable();
      return {
        ...(storage ? { MIRAGE_AZURE_STORAGE_CONNECTION_STRING: storage } : {}),
        ...(serviceBus ? { MIRAGE_SERVICEBUS_CONNECTION_STRING: serviceBus } : {}),
      };
    },
    /** Values that logs must not show. */
    secrets: () => (keys ? [keys.storage, keys.serviceBus, ...Object.values(usable())] : []),
    /** A data reset: removes the stored bytes of every blob, those of the `recorded` accounts of an earlier start too. */
    reset: (recorded = []) => blobs?.clear(new Set([...accounts, ...recorded])),
  };
}
