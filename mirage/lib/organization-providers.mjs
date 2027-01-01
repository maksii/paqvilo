// Composition, ownership and reporting of the provider instances shared by one organization.
import path from 'node:path';
import { azureQueueConnectors } from './connector-azure-queues.mjs';
import { azureTableConnectors } from './connector-azure-tables.mjs';
import { azureBlobConnectors } from './connector-azure-blob.mjs';
import { createConnectorRuntime } from './connector-runtime.mjs';
import {
  assertProvider,
  createStorageRouter,
  guardProvider,
  preflightProvider,
  storageSettings,
} from './storage-provider.mjs';
import { createLocalDiskStorage } from './storage-local-disk.mjs';
import { createMemoryStorage } from './storage-memory.mjs';
import {
  createLocalMessageBus,
  createServiceBusEmulatorBus,
  mappedEntities,
  messagingSettings,
} from './message-bus.mjs';
import { messagingTopology } from './messaging-topology.mjs';
import { createAzuriteStorage } from './storage-azurite.mjs';
import { azureEndpointSettings } from './azure-endpoint-settings.mjs';
import { clearBlobs } from './azure-blob-store.mjs';
import { createAzureEndpoints } from './azure-endpoints.mjs';
import { createServiceBusBroker } from './service-bus-broker.mjs';
import { createOutbox } from './outbox.mjs';
import { createSecretResolver } from './secret-resolver.mjs';
import { createServiceFixtureRegistry } from './service-fixtures.mjs';
import { createPowerFxEvaluator } from './canvas-power-fx.mjs';
import { localServiceSettings, describeLocalServices } from './local-services.mjs';
import { collectPackExport } from './pack-exports.mjs';
import { clockFunction, systemClock, systemIds } from './runtime-clock.mjs';
import { stateDirectoryOf } from './simulation-settings.mjs';

// Instantiated pack providers per providers object: closed in reverse creation order by closeProviders, settled by settleProviders.
const lifecycles = new WeakMap();
const PACK_KIND = /^pack:([^/]+)\/(.+)$/;
const factoryFailure = (pack, kind, error) =>
  Object.assign(new Error(`Pack ${pack} ${kind} factory failed: ${error.message}`), {
    code: 'PROVIDER_FACTORY_FAILED',
    pack,
    cause: error,
  });

/**
 * Ownership of what a pack factory creates is registered before anything validates it, so a composition failure closes it
 * through closeCreated: adopt() registers the returned value (a promise is registered as its eventual value, settled and closed
 * once it resolves), and the factory's `own(resource)` registers a resource ({ settle?(), close?() }) it opened itself, so a
 * factory that throws after opening one still has it closed.
 */
function adopt(created, name, value) {
  if (value && typeof value.then === 'function') {
    const pending = Promise.resolve(value);
    pending.catch(() => {});
    created.push({
      name,
      item: {
        settle: async () => (await pending.catch(() => null))?.settle?.(),
        close: async () => (await pending.catch(() => null))?.close?.(),
      },
    });
  } else if (
    value &&
    (typeof value === 'object' || typeof value === 'function') &&
    !created.some((entry) => entry.item === value)
  )
    created.push({ name, item: value });
  return value;
}
// A resource is registered once: a factory that passes its returned instance through own() is closed once.
const owner = (created, name) => (resource) => {
  if (resource && !created.some((entry) => entry.item === resource))
    created.push({ name: `${name}/owned`, item: resource });
  return resource;
};

/**
 * The pack factory for a provider entry: `pack:<packId>/<name>` reads that pack's export entry `name`; any other kind reads
 * the export entry named after the kind in any pack (azurite storage never gets here: core instantiates it). null when none.
 */
function packFactory(packs, exportName, kind) {
  const match = PACK_KIND.exec(kind);
  const pack = match ? packs.find((item) => item?.id === match[1]) : null;
  let found;
  if (!match) found = collectPackExport(packs, exportName).get(kind);
  else found = pack ? collectPackExport([pack], exportName).get(match[2]) : null;
  return found ? { factory: found.value, pack: found.pack } : null;
}

/**
 * Builds the providers object once from validated config and packs. Every key is present; a provider that is not
 * configured is null. config: { connections, secrets, providers, localServices }. stateDirectory anchors local storage; when it
 * is not given it is derived from { stateFile, simulation } (stateDirectoryOf). organizationUri() names the organization in bus
 * messages (the Dataverse origin, else the host's local origin).
 *
 * Pack factories (pack `storageProviders`, `messageProviders`, `outboxHandlers`) are called once here, synchronously:
 * - storage `pack:<packId>/<name>` (`azurite` is the core Blob REST transport, storage-azurite.mjs, reading its connection
 *   string from `env`):
 *   factory({ id, kind, settings, stateDirectory, clock, ids }) → a storage provider whose descriptor.id equals id;
 * - messaging `pack:<packId>/<name>` (`servicebus-emulator` is the core AMQP bus, message-bus.mjs createServiceBusEmulatorBus,
 *   unless a pack exports a `servicebus-emulator` factory):
 *   factory({ id, kind, settings, store, clock, ids, organizationUri }) → a bus with send() and an optional preflight()
 *   → { ready, reason? } (providerRequirements); it joins `messaging.buses[id]`;
 * - outbox `kind: 'pack:<packId>'`: each entry of that pack's `outboxHandlers` is factory({ name, clock, ids }) → an observer
 *   (a function, or { observe(entry), settle?(), close?() }) that sees every committed capture after it is captured.
 * Every factory input also carries `own(resource)`, which registers a resource the factory opened ({ settle?(), close?() }).
 * A factory that throws (or returns an invalid provider) fails composition with PROVIDER_FACTORY_FAILED naming the pack; the
 * instances created before it, the rejected instance itself and every resource it registered with own() are settled and
 * closed (closeCreated, reverse creation order) before the failure propagates; a rejected instance is never returned.
 * messageBusTimeoutMs, when given, is the core servicebus-emulator bus's per-wait bound (null: no wall-clock bound);
 * otherwise the bus keeps its own default.
 */
export async function composeProviders(options) {
  const created = [];
  try {
    return buildProviders(options, created);
  } catch (error) {
    await closeCreated(created).catch((error_) =>
      options.diagnostic?.({
        code: error_.code,
        severity: 'error',
        providers: error_.providers,
        message: error_.message,
      }),
    );
    throw error;
  }
}

function buildProviders(
  {
    store,
    packs = [],
    config = {},
    stateDirectory,
    stateFile = null,
    simulation = null,
    clock = systemClock,
    ids = systemIds,
    diagnostic = () => {},
    organizationUri = () => null,
    env = process.env,
    messageBusTimeoutMs,
  },
  created,
) {
  if (stateDirectory === undefined) stateDirectory = stateDirectoryOf({ stateFile, simulation });
  const now = clockFunction(clock);
  const instantiate = (exportName, id, entry, input, check) => {
    const found = packFactory(packs, exportName, entry.kind);
    if (!found) return null;
    let instance;
    try {
      instance = adopt(
        created,
        `${exportName}/${id}`,
        found.factory({ ...input, own: owner(created, `${exportName}/${id}`) }),
      );
      if (instance && typeof instance.then === 'function') {
        // ponytail: factories are synchronous; a provider opens connections lazily on first use.
        throw new TypeError('the factory returned a promise; return the provider and open connections on first use');
      }
      check(instance);
    } catch (error) {
      const failure = factoryFailure(found.pack, exportName, error);
      diagnostic({
        code: 'PROVIDER_FACTORY_FAILED',
        severity: 'error',
        pack: found.pack,
        provider: id,
        message: failure.message,
      });
      throw failure;
    }
    return instance;
  };
  const storageConfig = storageSettings(config.providers ?? {}, 'providers', {
    stateDirectory: stateDirectory ?? undefined,
  });
  // Local-disk providers live under the state directory (<stateDir>/blobs); a runtime without one (dry-run, in-memory) gets
  // the in-memory provider (storage-memory.mjs) under the same id, so its routes are ready and bytes are lost on restart.
  const instances = buildStorageInstances({
    storageConfig,
    stateDirectory,
    ids,
    env,
    clock,
    now,
    store,
    instantiate,
    created,
    diagnostic,
  });
  const storage = createStorageRouter({
    config: storageConfig,
    providers: instances,
    counters: () => store?.counters ?? null,
  });
  let annotations;
  try {
    annotations = storage.forRoute('annotations');
  } catch {
    annotations = null;
  }
  const powerFxAdapter = collectPackExport(packs, 'powerFx').get('adapter')?.value;
  const localServices = config.localServices ? localServiceSettings(config.localServices) : null;
  // providers.messaging: the local bus with the validated settings (endpoint mappings, retry), the other declared buses by id
  // (local-queue ids share the local table; pack and emulator kinds come from pack factories) and the organization URI that
  // service endpoint messages carry (dataverse-webhooks.mjs messagingOf, serviceEndpointTarget).
  const messagingConfig = messagingSettings(config.providers?.messaging);
  const buses = buildMessageBuses({
    messagingConfig,
    messageBusTimeoutMs,
    store,
    now,
    ids,
    instantiate,
    organizationUri,
    created,
    diagnostic,
  });
  const bus = buses.local;
  // The in-process broker over the local bus: named entities, consumers and the Service Bus endpoint.
  const broker = createServiceBusBroker({
    bus,
    entities: Object.entries(messagingConfig).flatMap(([id, entry]) =>
      entry.kind === 'local-queue' ? mappedEntities(messagingConfig, id) : [],
    ),
    onError: (error, entity) =>
      diagnostic({
        code: 'MESSAGE_RECEIVE_FAILED',
        severity: 'error',
        entity,
        message: `Receiving from '${entity}' failed: ${error?.code ?? error?.name ?? 'unknown error'}.`,
      }),
  });
  created.push({ name: 'messaging/broker', item: broker });
  const endpointConfig = azureEndpointSettings(config.providers?.azureEndpoints);
  const azureEndpoints =
    endpointConfig &&
    createAzureEndpoints({
      settings: endpointConfig,
      connections: config.connections,
      store,
      providerOf: storageProviderOf(instances, () => store?.counters ?? null),
      broker,
      now,
      stateDirectory,
      diagnostic,
    });
  if (azureEndpoints) created.push({ name: 'azure-endpoints', item: azureEndpoints });
  const messaging = Object.freeze({
    bus,
    broker,
    buses: Object.freeze(buses),
    settings: messagingConfig,
    get organizationUri() {
      return organizationUri();
    },
  });
  const outbox = composeOutbox({ store, packs, config, now, ids, storage: annotations, diagnostic, created });
  const connectors = createConnectorRuntime({
    store,
    connections: config.connections ?? {},
    packs,
    diagnostic,
    clock: { now },
    messaging: () => bus,
    providers: [
      ...azureBlobConnectors(config.connections, instances, () => store?.counters ?? null),
      ...azureQueueConnectors(config.connections, store),
      ...azureTableConnectors(config.connections, store),
    ],
    stateDirectory,
    trustedScripts: config.connectorScripts ?? [],
    outbox,
  });
  created.push({ name: 'connectors', item: connectors });
  const providers = Object.freeze({
    storage,
    messaging,
    azureEndpoints,
    /** Removes the blobs of these accounts in a data reset. An earlier start may have stored them with the endpoints on. */
    async resetBlobs(accounts) {
      if (endpointConfig?.storage) return azureEndpoints.reset(accounts);
      const providerOf = storageProviderOf(instances, () => store?.counters ?? null);
      const local = Object.entries(storageConfig.storage).filter(([, { kind }]) => kind === 'local-disk');
      await clearBlobs(
        local.map(([id]) => providerOf(id)),
        accounts,
      );
    },
    outbox,
    connectors,
    // The secret spans go to the host's trace store (store.traces is set once the host composes, so read per call).
    secrets: config.secrets
      ? createSecretResolver({ secrets: config.secrets, clock: now, diagnostic, traces: () => store.traces })
      : null,
    serviceFixtures: createServiceFixtureRegistry({ packs, diagnostic }),
    powerFx: createPowerFxEvaluator(powerFxAdapter === undefined ? {} : { adapter: powerFxAdapter }),
    localServices:
      localServices && Object.freeze({ settings: localServices, describe: () => describeLocalServices(localServices) }),
  });
  lifecycles.set(providers, created);
  return providers;
}

// Guarded providers by id, one wrapper each.
function storageProviderOf(instances, counters) {
  const guarded = new Map();
  return (id) => {
    if (!Object.hasOwn(instances, id))
      throw new Error(`providers.azureEndpoints.storage.provider names unknown storage id '${id}'`);
    if (!guarded.has(id)) guarded.set(id, guardProvider(instances[id], { counters }));
    return guarded.get(id);
  };
}

function localStorageInstance({ id, root, stateDirectory, now, ids }) {
  if (!stateDirectory) return createMemoryStorage({ id, clock: now, ids });
  return createLocalDiskStorage({
    root: root ?? path.join(stateDirectory, 'blobs', ...(id === 'local' ? [] : [id])),
    id,
    clock: now,
    ids: () => ids.uuid(),
  });
}

function buildStorageInstances({
  storageConfig,
  stateDirectory,
  ids,
  env,
  clock,
  now,
  store,
  instantiate,
  created,
  diagnostic,
}) {
  const instances = {};
  for (const [id, entry] of Object.entries(storageConfig.storage)) {
    if (entry.kind === 'local-disk') {
      instances[id] = localStorageInstance({ id, root: entry.root, stateDirectory, now, ids });
    } else if (entry.kind === 'azurite') {
      // Blob requests are http-out spans of the host trace store (set once the host composes, so read per request).
      instances[id] = createAzuriteStorage({ id, settings: entry, env, clock, traces: () => store?.traces });
    } else {
      // The pack factory registers ownership before it validates the provider.
      const provider = buildPackStorageProvider({ id, entry, stateDirectory, now, ids, instantiate, diagnostic });
      if (provider) instances[id] = provider;
      continue;
    }
    created.push({ name: `storage/${id}`, item: instances[id] });
  }
  return instances;
}

function buildPackStorageProvider({ id, entry, stateDirectory, now, ids, instantiate, diagnostic }) {
  const provider = instantiate(
    'storageProviders',
    id,
    entry,
    { id, kind: entry.kind, settings: structuredClone(entry), stateDirectory, clock: now, ids },
    (value) => {
      assertProvider(value);
      if (value.descriptor.id !== id)
        throw new TypeError(`the provider declares id '${value.descriptor.id}', expected '${id}'`);
    },
  );
  if (provider) return provider;
  diagnostic({
    code: 'PROVIDER_NOT_REGISTERED',
    severity: 'warning',
    provider: id,
    kind: entry.kind,
    message: `Storage provider '${id}' (${entry.kind}) has no pack storageProviders factory; its routes answer PROVIDER_NOT_READY.`,
  });
  return null;
}

function buildMessageBuses({
  messagingConfig,
  messageBusTimeoutMs,
  store,
  now,
  ids,
  instantiate,
  organizationUri,
  created,
  diagnostic,
}) {
  const topology = messagingTopology(messagingConfig);
  const localBus = (id, entry) =>
    createLocalMessageBus({
      store,
      topology,
      clock: { now },
      ids,
      retry: entry.retry,
      id,
      ...(entry.lockDurationMs ? { lockDurationMs: entry.lockDurationMs } : {}),
    });
  const bus = localBus('local', messagingConfig.local);
  const buses = { local: bus };
  for (const [id, entry] of Object.entries(messagingConfig)) {
    if (id === 'local' || id === 'endpoints') continue;
    if (entry.kind === 'local-queue') {
      buses[id] = localBus(id, entry);
      continue;
    }
    const instance = buildMessageProvider({
      id,
      entry,
      messagingConfig,
      messageBusTimeoutMs,
      store,
      now,
      ids,
      organizationUri,
      instantiate,
      created,
      diagnostic,
    });
    if (instance) buses[id] = instance;
  }
  return buses;
}

function buildMessageProvider({
  id,
  entry,
  messagingConfig,
  messageBusTimeoutMs,
  store,
  now,
  ids,
  organizationUri,
  instantiate,
  created,
  diagnostic,
}) {
  let instance = instantiate(
    'messageProviders',
    id,
    entry,
    { id, kind: entry.kind, settings: structuredClone(entry), store, clock: { now }, ids, organizationUri },
    (value) => {
      if (!value || typeof value.send !== 'function')
        throw new TypeError('the bus has no send(entity, message) function');
      if (value.preflight !== undefined && typeof value.preflight !== 'function')
        throw new TypeError('the bus preflight must be a function when present');
    },
  );
  // servicebus-emulator without a pack factory: the core AMQP transport, linked to the entities the endpoints map to it.
  if (!instance && entry.kind === 'servicebus-emulator') {
    instance = createServiceBusEmulatorBus({
      id,
      settings: entry,
      entities: mappedEntities(messagingConfig, id),
      ...(messageBusTimeoutMs === undefined ? {} : { timeoutMs: messageBusTimeoutMs }),
    });
    created.push({ name: `messageProviders/${id}`, item: instance });
  }
  if (instance) return instance;
  diagnostic({
    code: 'PROVIDER_NOT_REGISTERED',
    severity: 'warning',
    provider: id,
    kind: entry.kind,
    message: `Messaging provider '${id}' (${entry.kind}) has no pack messageProviders factory; endpoints mapped to it are not delivered.`,
  });
  return null;
}

/**
 * The outbox: capture-only (outbox.mjs). `providers.outbox.kind: 'pack:<packId>'` adds that pack's `outboxHandlers` as
 * post-capture observers: each sees every captured entry once the capture's transaction has committed (a capture rolled back
 * with its caller is never observed). An observer cannot replace or veto capture; its failure is OUTBOX_HANDLER_FAILED.
 */
function composeOutbox({ store, packs, config, now, ids, storage, diagnostic, created }) {
  const settings = config.providers?.outbox ?? {};
  const base = createOutbox({
    store,
    clock: { now },
    ids,
    storage,
    ...(settings.retention ? { retention: settings.retention } : {}),
  });
  const kind = settings.kind ?? 'local';
  if (kind === 'local') return base;
  const packId = kind.slice('pack:'.length),
    pack = packs.find((item) => item?.id === packId);
  const handlers = pack ? [...collectPackExport([pack], 'outboxHandlers')] : [];
  if (!handlers.length) {
    const failure = Object.assign(new Error(`providers.outbox.kind ${kind} names no pack with outboxHandlers.`), {
      code: 'PROVIDER_NOT_REGISTERED',
      pack: packId,
    });
    diagnostic({
      code: 'PROVIDER_NOT_REGISTERED',
      severity: 'error',
      pack: packId,
      provider: 'outbox',
      message: failure.message,
    });
    throw failure;
  }
  const observers = handlers.map(([name, { value: factory }]) => {
    let observer;
    try {
      observer = adopt(
        created,
        `outboxHandlers/${name}`,
        factory({ name, clock: { now }, ids, own: owner(created, `outboxHandlers/${name}`) }),
      );
      if (typeof observer === 'function') observer = { observe: observer };
      if (!observer || typeof observer.observe !== 'function')
        throw new TypeError('the handler returned neither a function nor { observe }');
    } catch (error) {
      const failure = factoryFailure(packId, 'outboxHandlers', error);
      diagnostic({
        code: 'PROVIDER_FACTORY_FAILED',
        severity: 'error',
        pack: packId,
        provider: 'outbox',
        message: failure.message,
      });
      throw failure;
    }
    return { name, observer };
  });
  const pending = new Set();
  // After the capture's transaction settles (store.queue: its outermost transaction, nested or not), observe the entry if
  // its row was committed. ponytail: an entry that retention drops before the queue settles is not observed.
  const observe = (entry) => {
    const task = store.queue
      .then(async () => {
        const committed = base.get(entry.id);
        if (!committed) return;
        for (const { name, observer } of observers) {
          try {
            await observer.observe(structuredClone(committed));
          } catch (error) {
            diagnostic({
              code: 'OUTBOX_HANDLER_FAILED',
              severity: 'warning',
              pack: packId,
              handler: name,
              entry: entry.id,
              message: error.message,
            });
          }
        }
      })
      .finally(() => pending.delete(task));
    pending.add(task);
  };
  const outbox = Object.create(base);
  outbox.descriptor = Object.freeze({
    ...base.descriptor,
    observers: Object.freeze(observers.map(({ name }) => `${packId}/${name}`)),
  });
  outbox.capture = async (...args) => {
    const entry = await base.capture(...args);
    observe(entry);
    return entry;
  };
  outbox.settle = async () => {
    while (pending.size) await Promise.all(pending);
  };
  created.push({ name: 'outbox', item: { settle: outbox.settle } });
  return outbox;
}

// An instantiated provider is satisfied only when its preflight() answers ready; without preflight() it is declared: status
// placeholder (resolution by 'declared'), never satisfied.
const instantiatedRow = (id, label, probe) => {
  if (!probe)
    return {
      id,
      reachable: false,
      status: 'placeholder',
      resolution: { by: 'declared' },
      message: `${label} is instantiated but declares no preflight(); its reachability is not probed.`,
    };
  if (probe.ready) return { id, reachable: true, message: null };
  // A caller's timeout that expired is an unknown answer, not a refused connection.
  if (probe.timedOut)
    return {
      id,
      reachable: false,
      status: 'unknown',
      reason: 'PROVIDER_PREFLIGHT_TIMEOUT',
      message: `${label} did not answer its readiness probe: ${probe.reason}`,
    };
  return { id, reachable: false, message: `${label} is not ready: ${probe.reason}` };
};

/** A readiness probe bounded by the caller's optional timeoutMs; timedOut tells an expired timeout from a refused connection. */
async function probeWithin(probe, timeoutMs) {
  let timedOut = false;
  const answer = await probe({
    timeoutMs,
    onTimeout: () => {
      timedOut = true;
    },
  });
  return answer ? { ...answer, timedOut } : null;
}

/**
 * Preflight provider rows ({ id, reachable, message, status? }) of a providers object: an instantiated storage or messaging
 * provider is reachable when its optional preflight() answers { ready: true } (within the caller's timeoutMs, when it gives one;
 * an expired timeout is status unknown, PROVIDER_PREFLIGHT_TIMEOUT), and declared (status placeholder,
 * never satisfied) when it has no preflight() (Azurite storage is always instantiated by core and probes with an authorized
 * List Containers; the Service Bus emulator bus is instantiated by core and probes with a SASL connection and a link per mapped
 * entity, reading its variable from `env`; variables are named, never their values); any other declared provider that is not
 * instantiated is missing. Both the running host's preflight and composeHostDescription use it.
 */
export async function providerRequirements({ providers, env = process.env, timeoutMs }) {
  const rows = [];
  for (const entry of providers?.storage?.describe?.().providers ?? []) {
    const id = `provider:storage/${entry.id}`;
    if (entry.ready) {
      const probe = await probeWithin((options) => providers.storage.preflight?.(entry.id, options), timeoutMs);
      rows.push(instantiatedRow(id, `Storage provider '${entry.id}'`, probe));
      continue;
    }
    rows.push({ id, reachable: false, message: `Storage provider '${entry.id}' is declared but not available.` });
  }
  for (const [providerId, entry] of Object.entries(providers?.messaging?.settings ?? {})) {
    if (providerId === 'local' || providerId === 'endpoints' || entry.kind === 'local-queue') continue;
    const id = `provider:messaging/${providerId}`;
    const bus = providers.messaging.buses?.[providerId];
    // preflight({ env }): the core emulator bus reads its connection string variable from this environment for the probe.
    if (bus) {
      rows.push(
        instantiatedRow(
          id,
          `Messaging provider '${providerId}'`,
          await probeWithin(
            (options) =>
              preflightProvider(
                typeof bus.preflight === 'function'
                  ? { preflight: (context) => bus.preflight({ env, ...context }) }
                  : bus,
                options,
              ),
            timeoutMs,
          ),
        ),
      );
      continue;
    }
    rows.push({ id, reachable: false, message: `Messaging provider '${providerId}' is declared but not available.` });
  }
  return rows;
}

const failureDetail = (failures) =>
  failures.map(({ name, step, error }) => `${name} ${step}: ${error.message}`).join('; ');
const closeFailure = (failures, verb) =>
  Object.assign(
    new AggregateError(
      failures.map(({ error }) => error),
      `Provider ${verb} failed: ${failureDetail(failures)}`,
    ),
    {
      code: verb === 'close' ? 'PROVIDER_CLOSE_FAILED' : 'PROVIDER_SETTLE_FAILED',
      providers: [...new Set(failures.map(({ name }) => name))],
    },
  );

/**
 * Settles then closes created instances ({ name, item }) in reverse creation order, settle and close attempted separately per
 * instance. Instances whose close failed stay in `created` for a retry; failures aggregate into one PROVIDER_CLOSE_FAILED.
 */
async function closeCreated(created) {
  const failures = [],
    kept = [];
  for (const entry of created.splice(0).reverse()) {
    // A provider kept after a failed close was already settled; a retry only closes it.
    for (const step of entry.settled ? ['close'] : ['settle', 'close']) {
      try {
        await entry.item?.[step]?.();
        entry.settled = true;
      } catch (error) {
        failures.push({ name: entry.name, step, error });
        if (step === 'close') kept.unshift(entry);
      }
    }
  }
  created.push(...kept);
  if (failures.length) throw closeFailure(failures, 'close');
}

/** Settles every instantiated pack provider (pending outbox observations, provider settle()); failures aggregate. */
export async function settleProviders(providers) {
  const failures = [];
  for (const { name, item } of lifecycles.get(providers) ?? []) {
    try {
      await item?.settle?.();
    } catch (error) {
      failures.push({ name, step: 'settle', error });
    }
  }
  if (failures.length) throw closeFailure(failures, 'settle');
}

/** Closes every instantiated provider in reverse creation order (closeCreated); a failed close is retried by the next call. */
export async function closeProviders(providers) {
  const created = lifecycles.get(providers);
  if (created) await closeCreated(created);
}

/** Descriptors of a providers object for status payloads: what is configured and its level, never a value or secret. */
export function providerDescriptors(providers) {
  if (!providers) return {};
  const safe = (fn) => {
    try {
      return fn();
    } catch (error) {
      return { error: error.code ?? 'ProviderDescribeFailed' };
    }
  };
  return {
    storage: providers.storage ? safe(() => providers.storage.describe()) : null,
    messaging: providers.messaging
      ? {
          ...(providers.messaging.bus?.descriptor ?? { id: 'local' }),
          endpoints: Object.keys(providers.messaging.settings?.endpoints ?? {}).length,
          buses: Object.keys(providers.messaging.buses ?? {}),
        }
      : null,
    azureEndpoints: providers.azureEndpoints ? safe(() => providers.azureEndpoints.describe()) : null,
    outbox: providers.outbox?.descriptor ?? null,
    connectors: providers.connectors ? safe(() => providers.connectors.providers()) : null,
    secrets: providers.secrets ? { keys: providers.secrets.keys().length } : null,
    serviceFixtures: providers.serviceFixtures ? safe(() => providers.serviceFixtures.describe()) : null,
    powerFx: providers.powerFx ? safe(() => providers.powerFx.describe()) : null,
    localServices: providers.localServices ? safe(() => providers.localServices.describe()) : null,
  };
}

/** Capability records of the configured storage, messaging, outbox, Power Fx and local-service providers. */
export function providerRecords(providers) {
  const records = [];
  addStorageRecords(records, providers);
  addMessagingRecords(records, providers);
  addOtherProviderRecords(records, providers);
  return records;
}

function addStorageRecords(records, providers) {
  for (const entry of providers.storage?.describe?.().providers ?? [])
    records.push({
      name: `provider:storage/${entry.id}`,
      kind: 'provider',
      providerKind: entry.kind,
      level: entry.ready ? entry.level : 'inventory',
      operations: entry.ready ? entry.operations : [],
      requires: entry.requires ?? [],
      ...(entry.stateOwner ? { stateOwner: entry.stateOwner } : {}),
      ...(entry.ready ? {} : { reason: 'Declared but not available in this runtime.' }),
    });
}

function addMessagingRecords(records, providers) {
  if (providers.messaging?.bus?.descriptor) records.push({ ...providers.messaging.bus.descriptor, kind: 'provider' });
  // Every other declared messaging provider: its instantiated bus descriptor, else the declared kind at inventory.
  for (const [id, entry] of Object.entries(providers.messaging?.settings ?? {})) {
    if (id === 'local' || id === 'endpoints') continue;
    const instance = providers.messaging.buses?.[id],
      descriptor = instance?.descriptor;
    records.push(
      instance
        ? {
            level: 'behaviour',
            operations: [],
            requires: [],
            ...descriptor,
            name: `provider:messaging/${id}`,
            kind: 'provider',
            providerKind: entry.kind,
          }
        : {
            name: `provider:messaging/${id}`,
            kind: 'provider',
            providerKind: entry.kind,
            level: 'inventory',
            operations: [],
            requires: [],
            reason: 'Declared but not available in this runtime.',
          },
    );
  }
}

function addOtherProviderRecords(records, providers) {
  if (providers.outbox?.descriptor) records.push({ ...providers.outbox.descriptor, kind: 'provider' });
  if (providers.azureEndpoints) records.push(providers.azureEndpoints.descriptor);
  if (providers.powerFx?.describe) records.push(providers.powerFx.describe());
  if (providers.localServices?.describe) records.push(...providers.localServices.describe());
}
