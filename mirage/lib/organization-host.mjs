// The organization composition both hosts share (server.mjs for Power Pages, standalone-runtime.mjs for Solution-only
// runtimes): pack handler maps, the memoised operation catalogues, the providers object, the organization runtime, its
// backend, the Dataverse API with managed identity, operation-mode selection (CLR prepared on demand), settle and close.
// Host-specific parts (portal renderer, personas, live bridge, watcher, status payloads) stay in the hosts.
import fs from 'node:fs';
import path from 'node:path';
import { immutableStatus } from './immutable-status.mjs';
import { pluginHandlers, pluginCatalogue } from './exported-plugins.mjs';
import {
  pluginRuntimeDescriptors,
  sharedClrRuntimePreparer,
  clrHostCount,
  releaseClrRuntime,
  settleClrReleases,
  canonicalClrDirectory,
} from './plugin-clr.mjs';
import { sweepClrDirectories } from './clr-cache-owner.mjs';
import { readSandboxAssemblies, releaseStaleUploadedRuntimes, releaseUploadedRuntime } from './plugin-uploaded.mjs';
import { overlayRegisteredSteps } from './dataverse-plugin-registration.mjs';
import { bulkMessageAvailabilityRecord } from './bulk-message-availability.mjs';
import { pluginBypassOwnership } from './plugin-bypass.mjs';
import { operationHandlers, describe as serverLogicDescribe } from './exported-operations.mjs';
import { flowGrants } from './flow-grants.mjs';
import { FlowIdentities } from './flow-identities.mjs';
import { operationLayers } from './operation-defaults.mjs';
import { operationCatalogue } from './operation-catalogue.mjs';
import { classicWorkflowReadiness, workflowHandlers, workflowsWithActivation } from './dataverse-workflows.mjs';
import { customApiHandlers, powerFxRequirements } from './dataverse-customapi.mjs';
import { isUnknownPluginType, withoutAnsweredApis } from './custom-api-plugin-type.mjs';
import { addonHandlers } from './dataverse-addon-common.mjs';
import { sourceOrganizationExtensions } from './source-organization-extensions.mjs';
import { createOrganizationRuntime, unsetApplicationSecrets } from './dataverse-organization.mjs';
import { createOrganizationBackend } from './organization-backend.mjs';
import { committedJobs } from './committed-work.mjs';
import {
  startDataverseApi,
  metadataRead,
  operationCall,
  dispatchTaggedRoute,
  isBuiltInFunction,
} from './dataverse-api.mjs';
import { createManagedIdentityEndpoints } from './dataverse-managed-identity.mjs';
import { azureQueueConnectors } from './connector-azure-queues.mjs';
import { azureTableConnectors } from './connector-azure-tables.mjs';
import { azureBlobConnectors } from './connector-azure-blob.mjs';
import { connectorOf, createConnectorRuntime, DATAVERSE_CONNECTOR } from './connector-runtime.mjs';
import { createHostFlowRuns } from './flow-runs.mjs';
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
  QUEUE_MESSAGE_TABLE,
  DEAD_LETTER_SUFFIX,
} from './message-bus.mjs';
import { messagingTopology } from './messaging-topology.mjs';
import { createAzuriteStorage } from './storage-azurite.mjs';
import { azureEndpointSettings } from './azure-endpoint-settings.mjs';
import { clearBlobs } from './azure-blob-store.mjs';
import { createAzureEndpoints } from './azure-endpoints.mjs';
import { createServiceBusBroker } from './service-bus-broker.mjs';
import { createOutbox, OUTBOX_TABLE } from './outbox.mjs';
import { createSecretResolver } from './secret-resolver.mjs';
import { createServiceFixtureRegistry } from './service-fixtures.mjs';
import { createPowerFxEvaluator } from './canvas-power-fx.mjs';
import { localServiceSettings, describeLocalServices, preflightLocalServices } from './local-services.mjs';
import { collectPackExport } from './pack-exports.mjs';
import { runWithPackRegistries } from './extensions.mjs';
import { runWithQueryResolvers } from './dataverse-conditions.mjs';
import { createCapabilityRegistry, describeExtension, packCapabilityRecords } from './capability-registry.mjs';
import { buildPreflightReport } from './capability-report.mjs';
import { attachmentBody as storedAttachmentBody } from './dataverse-storage-routing.mjs';
import { ATTACHMENT_COLUMNS, blobKeyOf } from './dataverse-files.mjs';
import { guidKey } from './dataverse-values.mjs';
import { organizationSetting } from './platform-settings.mjs';
import { clockFunction, isComputerClock, realNow, systemClock, systemIds } from './runtime-clock.mjs';
import { movedTimeFindings } from './server-clock.mjs';
import { packDirectory, presetLibrary } from './preset-registry.mjs';
import { presetChoices, presetRegistrations } from './presets.mjs';
import { DataError } from './data-error.mjs';
import {
  ASYNC_START_DELAY_MS,
  dataverseNameFindings,
  dataverseSettings,
  readWorkerFindings,
} from './dataverse-settings.mjs';
import { runtimeSettings } from './runtime-config.mjs';
import { resolveDeploymentProfiles, loadDeploymentProfiles } from './deployment-profiles.mjs';
import { readCanvasSources, canvasSourceCoverageGaps } from './canvas-source.mjs';
import { unsupportedControls } from './canvas-controls.mjs';
import { CANVAS_ASSETS } from './canvas-assets.mjs';
import { MODEL_DRIVEN_CAPABILITY_RECORDS } from './model-driven/catalogue.mjs';
import { customConnectorsOf } from './custom-connector.mjs';
import { describe as flowTriggersDescribe } from './flow-triggers.mjs';
import { DataStore, emptyState } from './data.mjs';
import {
  effectiveRewrites,
  pluginOutboundSettings,
  webhookOriginFindings,
  webhookOriginSettings,
} from './config-keys.mjs';
import { createTraceStore } from './trace-store.mjs';
import { buildSourceGraph, canvasRequirementRows } from './source-graph.mjs';
import { describeCanvasRuntime } from './canvas-runtime.mjs';
import { hostnameOf, isWebhookUrl } from './dataverse-webhooks.mjs';
const originOf = (text) => {
  try {
    return text ? new URL(String(text)).origin : null;
  } catch {
    return null;
  }
};
import { organizationPrincipalContext } from './dataverse-principal-context.mjs';
import { dataverseError, parseDataverseRoute, parsePrefer } from './dataverse-odata.mjs';
import { currentRequest } from './request-context.mjs';
import { initialOrganizationState } from './organization-bootstrap.mjs';

const canonical = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
// The reserved /_apps/ surfaces both hosts mount and their fidelity levels (canvas-http.mjs with canvas-runtime.mjs: the
// apps' logic runs headlessly, rendering is the canvas:rendering requirement; code-apps-http.mjs).
const APP_SURFACES = Object.freeze({ canvas: 'behaviour', codeApps: 'contract' });
const definitionOf = (workflow) => workflow?.definition?.properties?.definition ?? workflow?.definition?.definition;

// Preflight lists, per cloud flow with Dataverse steps, the backend grants its flow identity needs (flow-grants.mjs).
function withFlowGrants(c, store) {
  const workflows = c.workflows();
  return c.operations().map((item) => {
    if (item.kind !== 'cloud-flow') return item;
    const definition = definitionOf(workflows.get(canonical(item.processId)) ?? workflows.get(item.processId));
    if (!definition) return item;
    const needed = flowGrants(definition, { store, steps: item.configuration?.steps });
    return needed.grants.length || needed.unresolved.length ? { ...item, details: needed } : item;
  });
}

/**
 * Whether a simulation level keeps durable local files (state, blobs, caches, certificates). Only `dry-run` is memory-only;
 * `simulation`, `deep` and the legacy configuration without a level (null) persist. Both hosts decide through this helper.
 */
export const persistentLevel = (level) => level !== 'dry-run';
/** The private state directory of a runtime: the state file's folder at a persistent level, else null (memory only). */
export const stateDirectoryOf = ({ stateFile = null, simulation = null } = {}) =>
  stateFile && persistentLevel(simulation?.level ?? null) ? path.dirname(path.resolve(stateFile)) : null;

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
  lifecycles.set(providers, { created, storage: storageConfig });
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

/* NOSONAR: single-pass routine, splitting it would change shared state */ function buildStorageInstances({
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
      let root = entry.root ?? null;
      if (root == null && stateDirectory) root = path.join(stateDirectory, 'blobs', ...(id === 'local' ? [] : [id]));
      instances[id] = root
        ? createLocalDiskStorage({ root, id, clock: now, ids: () => ids.uuid() })
        : createMemoryStorage({ id, clock: now, ids });
      created.push({ name: `storage/${id}`, item: instances[id] });
      continue;
    }
    // Core Blob REST transport (storage-azurite.mjs); its connection string is read from env here, never stored.
    if (entry.kind === 'azurite') {
      // Blob requests are http-out spans of the host trace store (set once the host composes, so read per request).
      instances[id] = createAzuriteStorage({ id, settings: entry, env, clock, traces: () => store?.traces });
      created.push({ name: `storage/${id}`, item: instances[id] });
      continue;
    }
    const provider = buildPackStorageProvider({ id, entry, stateDirectory, now, ids, instantiate, diagnostic });
    if (provider) instances[id] = provider;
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

// The operation modes by content: they are part of the state, and a commit can copy them as they are.
const modesTexts = new WeakMap();
function modesText(modes) {
  if (!modes) return '';
  if (!modesTexts.has(modes)) modesTexts.set(modes, JSON.stringify(modes));
  return modesTexts.get(modes);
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
  for (const { name, item } of lifecycles.get(providers)?.created ?? []) {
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
  const created = lifecycles.get(providers)?.created;
  if (created) await closeCreated(created);
}

// Shown in a debugger's process picker: which project and runtime port a plug-in host belongs to.
const clrHostLabel = (root, origin) =>
  `${path.basename(root ?? process.cwd())}@${origin ? new URL(origin).port : '0'}`
    .replace(/[^\w.@-]+/g, '-')
    .slice(0, 80);

// Every runtime the host's preparer returns is recorded: the host closes the ones it or its custom API prepared, and a
// runtime the caller mapped itself is not among them.
function recordedPreparer(prepareRuntime, prepared, hostLabel) {
  return async (descriptor) => {
    const runtime = await prepareRuntime(descriptor);
    runtime.hostLabel ??= hostLabel;
    prepared.add(runtime);
    return runtime;
  };
}

/**
 * Runs the pending close steps of a host context in order, every step even after one fails. A step that succeeded leaves
 * c.closeSteps and is not run again; a failed one stays for the next close(). Failures aggregate into one AggregateError.
 */
async function runCloseSteps(c) {
  const failures = [];
  const pending = [];
  for (const step of c.closeSteps) {
    try {
      await step();
    } catch (error) {
      failures.push(error);
      pending.push(step);
    }
  }
  c.closeSteps = pending;
  if (failures.length) throw new AggregateError(failures, 'Organization host cleanup failed.');
}

// The details the Dataverse API logs with a message (request path and status, the refused client id and its hint), as
// diagnostic fields; the error text becomes `reason` so the message stays the logged one. The path is reported as
// `requestPath`, because `path` names a portal page in the administration UI, and carries no query string. `reason` is
// the error's own message, which may quote a query's filter text. Nothing logged here carries a token or secret.
const DATAVERSE_LOG_FIELDS = {
  requestId: 'requestId',
  path: 'requestPath',
  status: 'status',
  clientId: 'clientId',
  grant: 'grant',
  error: 'error',
  hint: 'hint',
  // A query that passed the local join limit (fetchxml-engine.mjs refuseJoin).
  link: 'link',
  table: 'table',
  joinRows: 'joinRows',
  linkRows: 'linkRows',
  limit: 'limit',
  setting: 'setting',
};
function dataverseLogDetail(detail) {
  if (detail instanceof Error) return { reason: detail.message };
  if (!detail || typeof detail !== 'object') return {};
  const fields = Object.fromEntries(
    Object.entries(DATAVERSE_LOG_FIELDS)
      .filter(([key]) => detail[key] != null)
      .map(([key, field]) => [field, detail[key]]),
  );
  return detail.message == null ? fields : { ...fields, reason: String(detail.message) };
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

/** Counts of Solution inventory records per component and level (sources.inventory). */
export function inventorySummary(records = []) {
  const components = {};
  for (const record of records) {
    const entry = (components[record.component] ??= { count: 0, levels: {} });
    entry.count += 1;
    entry.levels[record.level ?? 'inventory'] = (entry.levels[record.level ?? 'inventory'] ?? 0) + 1;
  }
  return { total: records.length, components };
}

/**
 * The host surfaces of a runtime under their legacy status keys (capability registry summary()). One rule for both hosts
 * and composeHostDescription: the Power Pages host serves personas, the live bridge and portal rendering; the standalone host
 * does not. dataverseApi is the validated Dataverse HTTP API switch of that host.
 */
export function hostSurfaces({ host = 'standalone', dataverseApi = false, modelDriven = true } = {}) {
  const portal = host === 'power-pages';
  return {
    // modelDriven.enabled false switches the model-driven host off on either host (the runtime kind sets it otherwise).
    ...(modelDriven === false ? { modelDriven: false } : {}),
    dataverseApi: Boolean(dataverseApi),
    setup: true,
    records: true,
    staff: true,
    personas: portal,
    liveBridge: portal,
    portalRendering: portal,
  };
}

/** Whether a host's Dataverse HTTP API is enabled, from the raw `dataverse` option, as each host validates it.
 * @param {{host?: string, runtime?: any, dataverse?: any}} [options]
 */
function dataverseApiEnabled({ host = 'standalone', runtime, dataverse = null } = {}) {
  const input = dataverse && typeof dataverse === 'object' && !Array.isArray(dataverse) ? dataverse : null;
  if (host === 'power-pages')
    return dataverseSettings({ ...(input ?? (dataverse === true ? {} : { enabled: false })) }).enabled;
  return dataverseSettings({ enabled: runtimeSettings(runtime).kind === 'dataverse-api', ...input }).enabled;
}

/**
 * The source graph bindings (source-graph.mjs) of a runtime: the active deployment profile's environment variable values and
 * connection reference bindings (deployment-profiles.mjs loadDeploymentProfiles output, or null), with the configured
 * environmentVariables winning. All three graph builders (Power Pages, standalone, offline preflight) use it.
 */
export function graphBindings({ environmentVariables = {}, profile = null, connectors, references = [] } = {}) {
  const connectionReferences = [...(profile?.connectionReferences ?? [])];
  // A local reference binds flows without changing the exported connectionreference row.
  const deployed = new Set(connectionReferences.map((row) => row.logicalName.toLowerCase()));
  for (const { logicalName, connectorId } of references) {
    if (deployed.has(logicalName.toLowerCase()) || connectorOf(connectorId) !== DATAVERSE_CONNECTOR) continue;
    const binding = attempt(
      () =>
        connectors.resolve({
          connectorId: DATAVERSE_CONNECTOR,
          connectionName: logicalName,
          connectionReferences: { [logicalName]: { connectionReferenceLogicalName: logicalName } },
        }),
      null,
    );
    if (binding?.bound) connectionReferences.push({ logicalName, connectionId: binding.connectionId, connectorId });
  }
  return {
    environmentVariables: { ...profile?.environmentVariables, ...environmentVariables },
    connectionReferences,
  };
}

/** Loads the deployment profile a runtime starts with (the configured default, or the pinned one); null when none is configured. */
export async function activeDeploymentProfile({
  deploymentProfiles,
  projectRoot = process.cwd(),
  sourceDir,
  pin = null,
  pinStateFile = null,
} = {}) {
  if (!deploymentProfiles?.profiles || !Object.keys(deploymentProfiles.profiles).length) return null;
  const config = resolveDeploymentProfiles(deploymentProfiles, projectRoot, {
    sourceDir: sourceDir ?? projectRoot,
    sourceRoot: projectRoot,
  });
  return Object.assign(await loadDeploymentProfiles(config, pin, { pinStateFile }), { config });
}

/** Status `routes`: the /_sim/api prefixes of the routers a host mounts (each router's `routes` export), in mounting order, unique. */
export const simApiRoutes = (...lists) => [...new Set(lists.flat())];

/**
 * The trace host and module of an app surface path (D-R3-3): `/_apps/canvas*` and `/_apps/api/canvas/*` are canvas apps,
 * `/_apps/code*` code apps, `/main.aspx` and every other `/_apps*` path the model-driven shell and its API; null otherwise.
 */
export function appTraceSurface(pathname) {
  if (/^\/_apps\/(?:canvas(?:\/|$)|api\/canvas\/)/.test(pathname)) return { host: 'canvas', module: 'canvas' };
  if (/^\/_apps\/code(?:\/|$)/.test(pathname)) return { host: 'code-app', module: 'code-apps' };
  if (pathname === '/main.aspx' || /^\/_apps(?:\/|$)/.test(pathname))
    return { host: 'model-driven', module: 'model-driven' };
  return null;
}

/**
 * The trace actor of a staff principal ({ kind: 'staff' | 'local-admin', principalId }, staff-session.mjs) with the
 * user's display name; null for any other principal (a portal visitor keeps its root's contact actor).
 */
export function staffActor(organization, principal) {
  if (!principal?.principalId || !['staff', 'local-admin'].includes(principal.kind)) return null;
  const user = organization?.principals?.byId(principal.principalId);
  const name = principal.kind === 'local-admin' ? 'Local administrator' : (user?.fullname ?? user?.domainname ?? null);
  return { kind: 'staff', id: principal.principalId, name };
}
/** Status `modelDrivenApps`: the imported model-driven apps of the Solution metadata as { id, uniqueName, name }. */
export const modelDrivenAppsOf = (metadata) =>
  (metadata?.modelDrivenApps ?? []).map(({ id, uniqueName, name }) => ({ id, uniqueName, name }));

/**
 * Canvas apps for /_apps/canvas/ (canvas-http.mjs) from the inventory's canvasapp records; `tree` (canvas-source.mjs
 * canvasTree: screens and components with their controls) is what canvas-runtime.mjs hosts.
 */
function canvasAppsOf(records = [], projectRoot = process.cwd()) {
  // A file path is served relative to the project, with / separators.
  const originPath = (file) =>
    typeof file === 'string' && path.isAbsolute(file)
      ? path.relative(projectRoot, file).split(path.sep).join('/')
      : (file ?? null);
  return records
    .filter((record) => record.component === 'canvasapp' && record.name)
    .map((record) => ({
      uniqueName: record.name,
      source: {
        app: {
          name: record.displayName ?? record.name,
          version: record.version ?? null,
          schemaVersion: record.canvas?.schemaVersion ?? null,
          // A configured source's format is directory or msapp; a Solution record carries its layer format (xml or yaml).
          origin: ['directory', 'msapp'].includes(record.format)
            ? { kind: 'canvas.sources', path: originPath(record.source), format: record.format }
            : { kind: 'solution', path: originPath(record.sources?.[0] ?? record.source) },
          ...(record.canvas?.display ? { display: record.canvas.display } : {}),
        },
        screens: record.tree?.screens ?? (record.canvas?.screens ?? []).map((name) => ({ name })),
        components: record.tree?.components ?? (record.canvas?.components ?? []).map((name) => ({ name })),
        tree: record.tree ?? null,
        dataSources: record.canvas?.dataSources ?? [],
        ...(record.canvas?.enums ? { enums: record.canvas.enums } : {}),
        formulas: record.canvas?.formulas ?? [],
        diagnostics: record.canvas?.diagnostics ?? record.diagnostics ?? [],
        ...(record.canvas?.assetDiagnostics?.length ? { assetDiagnostics: record.canvas.assetDiagnostics } : {}),
        ...(record[CANVAS_ASSETS] ? { [CANVAS_ASSETS]: record[CANVAS_ASSETS] } : {}),
      },
    }));
}

/**
 * The code-app Dataverse proxy (code-apps-http.mjs `dataverse`): one Web API call through the organization record
 * handlers as the selected staff user. Reads run in a read transaction; writes take the host change slot atomically.
 */
export function codeAppDataverse({ organization, change, origin }) {
  // The Web API dispatcher's dependencies, as the model-driven transport passes them (dataverse-model-driven.mjs).
  const webApi = () => ({
    store: organization.store,
    settings: organization.settings,
    operations: organization.registry,
    routes: organization.routes,
    api: organization.api,
    principals: organization.principals,
    metadata: organization.metadata,
    recordHandlers: organization.records,
    changes: organization.changes,
    tenantId: organization.tenantId,
    organizationId: organization.organizationId,
    environmentId: organization.environmentId,
    clock: organization.clock,
    limits: organization.limits,
  });
  return async ({ method, path: pathname, search = '', headers = {}, body, principal }) => {
    const url = new URL(pathname + search, origin() ?? 'http://organization.local'); // NOSONAR: reserved or loopback placeholder host, not a real transport
    const route = parseDataverseRoute(url.pathname);
    if (!route) throw new DataError('Resource not found.', 404, 'NotFound');
    const user = organization.principals.byId(principal.principalId);
    const principalContext = organizationPrincipalContext(organization.store, user);
    const call = async () => {
      if (route.kind === 'metadataEntity' && method === 'GET')
        return metadataRead({ url, origin: url.origin }, organization.metadata, route);
      const context = {
        method,
        url,
        origin: url.origin,
        version: route.version ?? 'v9.2',
        route,
        prefer: parsePrefer(headers.prefer),
        headers,
        body: Buffer.isBuffer(body) ? undefined : body,
        bodyBuffer: Buffer.isBuffer(body) ? body : Buffer.alloc(0),
        ...principalContext,
        requestId: currentRequest()?.correlationId ?? organization.ids.uuid(),
      };
      // Unbound and bound functions (WhoAmI and the other built-ins, share actions) go through the Web API's own
      // dispatcher as the bridge session's user; entity routes keep the record handlers below.
      // callUrl carries the @alias parameter values of a function written in the alias form.
      const webApiCall = (target, verb = method, callUrl = url) =>
        dispatchTaggedRoute(
          webApi(),
          {
            req: { method: verb, headers },
            method: verb,
            url: callUrl,
            origin: url.origin,
            prefer: context.prefer,
            meta: {},
          },
          target,
          { ...context, url: callUrl, method: verb, route: target, req: { method: verb, headers } },
          context.body,
        );
      // The SDK customapi request does not carry a verb. Use the registry only for an unambiguous,
      // unbound function. Bound operations need source binding metadata and target identification.
      const customApi = codeAppFunctionCall({ organization, route, method, headers, body, context, webApiCall });
      if (customApi.handled) return customApi.value;
      const extension = organization.routes.find((entry) => !entry.anonymous && entry.match(url.pathname, method));
      if (extension) return extension.handler({ ...context, req: { headers } });
      const operated = await operationCall(
        { operations: organization.registry, store: organization.store, api: organization.api },
        route,
        { ...context, req: { headers } },
      );
      if (operated) return operated;
      return ['function', 'boundFunction'].includes(route.kind)
        ? webApiCall(route)
        : organization.records.handle(context);
    };
    try {
      return await (method === 'GET'
        ? organization.read(call)
        : change(() => organization.runOwned(() => organization.runAtomic(call))));
    } catch (error) {
      // A refusal carries the status and Dataverse code the Web API answers that user, not the store's own code. It is
      // still thrown, so the bridge answers it and keeps a plug-in fault's trace identity (traceError) on the root.
      if (!(error instanceof DataError)) throw error;
      const { status, body } = dataverseError(error, { origin: url.origin, tenantId: organization.tenantId, method });
      const answered = new DataError(body?.error?.message ?? error.message, status, body?.error?.code ?? error.code);
      if (error.traceError) Object.defineProperty(answered, 'traceError', { value: error.traceError });
      throw answered;
    }
  };
}

// Function parameters as the Web API URL alias form: the params text and a copy of url with one @pN query value each
// (strings quoted, objects and arrays as JSON), which parseFunctionParameters reads back.
function aliasForm(url, parameters) {
  const aliased = new URL(url);
  const params = Object.entries(parameters).map(([name, value], index) => {
    if (!/^[A-Za-z_]\w*$/.test(name))
      throw new DataError(`${name} is not a valid parameter name.`, 400, 'InvalidRequest');
    let text = String(value);
    if (typeof value === 'string') text = `'${value.replaceAll("'", "''")}'`;
    else if (value !== null && typeof value === 'object') text = JSON.stringify(value);
    aliased.searchParams.set(`@p${index}`, text);
    return `${name}=@p${index}`;
  });
  return { params: params.join(','), url: aliased };
}

function codeAppFunctionCall({ organization, route, method, headers, body, context, webApiCall }) {
  const candidate = route.candidate?.name ?? (route.kind === 'function' ? route.name : null);
  const noParameters = body == null || (typeof body === 'object' && !Array.isArray(body) && !Object.keys(body).length);
  if (
    method !== 'POST' ||
    headers['x-sim-code-app-operation'] !== 'customapi' ||
    !candidate ||
    !(noParameters || (body && typeof body === 'object' && !Array.isArray(body) && !Buffer.isBuffer(body)))
  )
    return { handled: false };
  const fn = organization.registry.find({ name: candidate, kind: 'function', binding: 'unbound' }); // NOSONAR: custom registry lookup, not Array#find
  const action = organization.registry.find({ name: candidate, kind: 'action', binding: 'unbound' }); // NOSONAR: custom registry lookup, not Array#find
  // A built-in Web API function (WhoAmI, RetrieveTotalRecordCount, ...) runs as its GET, the body's parameters written
  // in the URL alias form: Name(P=@p0)?@p0=<literal>.
  if (!fn && !action && isBuiltInFunction(candidate)) {
    const { params, url } = aliasForm(context.url, noParameters ? {} : body);
    return {
      handled: true,
      value: webApiCall({ kind: 'function', name: candidate, params, version: route.version ?? 'v9.2' }, 'GET', url),
    };
  }
  if (!fn || action) return { handled: false };
  const functionRoute = { kind: 'function', name: candidate, params: '', version: route.version ?? 'v9.2' };
  return {
    handled: true,
    value: operationCall(
      { operations: organization.registry, store: organization.store, api: organization.api },
      functionRoute,
      { ...context, method: 'GET', route: functionRoute, functionParameters: body ?? {}, req: { headers } },
    ),
  };
}

/**
 * The code-app connector call (code-apps-http.mjs `connectors`): the power.config.json reference key binds a project
 * connection of the same id, else the connector's built-in provider. undefined (answered 501) when nothing implements it.
 * `caller` names the calling surface in the connector context (canvas-runtime.mjs passes 'canvas'). `signal` (optional)
 * cancels the call; code-apps-http.mjs aborts it when the client connection closes before the answer.
 */
export function codeAppConnectors(connectors, connections = {}) {
  return async ({ reference, operationId, body, principal, caller = 'code-app', signal }) => {
    const connectorId = connectorOf(reference.apiId ?? reference.key);
    const connectionId = Object.hasOwn(connections, reference.key) ? reference.key : null;
    connectors.validateOperation?.(connectorId, { operationId, parameters: body ?? {} });
    // An undeclared connector with no default implementation is an unsupported operation, not a failed resolution.
    if (
      connectionId === null &&
      !Object.hasOwn(connections, connectorId) &&
      !connectors.supports(connectorId, operationId)
    )
      return undefined;
    const connection = connectors.resolve({ connectorId, connectionId, operationId });
    if (!connectors.supports(connectorId, operationId, connection.provider)) return undefined;
    return connectors.invoke({
      connectorId,
      operationId,
      parameters: body ?? {},
      connection,
      context: {
        caller,
        initiatingUserId: principal?.principalId ?? null,
        correlationId: currentRequest()?.correlationId ?? null,
        signal,
      },
    });
  };
}

/**
 * composeOrganizationHost(options) → Promise<host> (a composition failure closes the providers it created first). Options:
 *   store, packs (discoverPacks result), config ({ connections, secrets, providers, localServices }), stateDirectory,
 *   sources: { plugins(), workflows(), layers() } closures over the current Solution sources; sourcesKey(): a value whose
 *   identity changes when sources reload (an array is compared item by item); overrides(): the operations overrides (a
 *   stable object between commits); portalOperations(): portal or null;
 *   workflowOverrides(), timeoutMs(), diagnostic, clock, ids, scheduler, prepareRuntime (default sharedClrRuntimePreparer());
 *   runtime (runtimeSettings output), surfaces(): the host surfaces as { legacyKey: enabled } (capability summary keys),
 *   inventory(): the Solution inventory records, localOrigin(): the host's own origin once it listens, codeApps(): the loaded
 *   code app records (code-apps-config.mjs loadCodeApps) that topology() counts; projectRoot: the base of the relative pack paths it reports.
 *   trace: the mirage.trace settings (trace-settings.mjs) of the one trace store (docs/design/tracing.md) the host creates,
 *   exposes as host.traces and sets as store.traces; every host of the runtime shares it. traces: an existing trace store to
 *   share instead (a persona runtime records into its parent's store; trace is then ignored, and close leaves it open).
 * The host builds handler maps and providers at once; createBackend, createOrganization and startApi run when the host is
 * ready for them (the portal host creates its backend before its organization). The steps below share one context `c`:
 * hostContext (inputs, handler maps, providers, canvas, flow runs, lifecycle state), hostCatalogues, hostRegistry,
 * hostLifecycle and hostReports.
 */
export async function composeOrganizationHost(options) {
  const c = await hostContext(options);
  try {
    return assembleOrganizationHost(c, options);
  } catch (error) {
    await closeProviders(c.providers).catch((error_) =>
      c.diagnostic({ code: error_.code, severity: 'error', providers: error_.providers, message: error_.message }),
    );
    throw error;
  }
}

// The dashboard's word for a clock.
function clockKind(clock) {
  if (!isComputerClock(clock)) return 'fixed';
  if (clock.frozen) return 'frozen';
  return clock.moved ? 'moved' : 'system';
}

/**
 * The trace store's clock options for a runtime clock: spans are dated by the runtime's clock, as its startedAt is. The
 * time of the computer, also when a person moved the server time, keeps the store's own defaults (wall dates, monotonic
 * durations); durations stay on performance.now(), so a frozen or stepped runtime clock still shows the real time a step
 * took (as plug-in trace logs do).
 */
function traceClockOptions(clock) {
  return isComputerClock(clock)
    ? { serverTime: () => (clock.moved ? new Date(clock.now()).toISOString() : null) }
    : { now: clockFunction(clock), elapsed: () => performance.now() };
}

// Rewrites belong to the running organization. An ephemeral listener port must never enter a saved checkpoint.
// The host sends store.pluginOutbound to the CLR process afresh for every invocation, even on a pooled host.
function applyPluginOutbound(c, policy) {
  c.pluginOutbound = policy;
  c.store.pluginOutbound = { ...policy, rewrites: effectiveRewrites(policy, c.dataverse?.authorityOrigin) };
}

/** The steps after the providers are composed; composeOrganizationHost closes those providers when one of them throws. */
function assembleOrganizationHost(c, options) {
  // One trace store per organization host; deep layers reach it as store.traces. Persisted traces go under the state folder;
  // a memory-only runtime (dry-run, no state file) passes null and the store reports why it writes nothing.
  // A host given its store (a persona runtime) does not own it: closing this host leaves the store open for its owner.
  c.ownsTraces = !options.traces;
  c.traces =
    options.traces ??
    createTraceStore({
      settings: options.trace ?? {},
      stateDirectory: () => c.stateDirectory ?? null,
      // A table filter names the logical or the entity set name.
      entityNames: (name) => options.store.entityNames?.(name) ?? [name],
      ...traceClockOptions(options.store.clock ?? systemClock),
    });
  const startupPolicy = pluginOutboundSettings(c.config.pluginOutbound ?? {});
  applyPluginOutbound(c, startupPolicy);
  options.store.webhookOrigins = webhookOriginSettings(c.config.webhookOrigins);
  options.store.traces = c.traces;
  // Findings of a write or a read that succeeds, for the diagnostics list (DataStore onFinding).
  options.store.onFinding = c.diagnostic;
  hostCatalogues(c);
  installPluginStepExecutes(c, options.store);
  c.registry = hostRegistry(c);
  const host = {
    // When this organization runtime started (epoch milliseconds on its clock): the dashboard's runtime.startedAt/uptimeMs.
    startedAt: realNow(options.store.clock ?? systemClock),
    pluginOutbound: () => structuredClone(c.pluginOutbound),
    // Validate before saving other settings, then publish only after the whole request succeeds.
    stagePluginOutbound(patch, fail) {
      if (!Object.hasOwn(patch, 'pluginOutbound')) return null;
      let next;
      try {
        next = pluginOutboundSettings(patch.pluginOutbound, undefined, { origin: c.localOrigin?.() }) ?? startupPolicy;
      } catch (error) {
        throw fail(error.message, 400);
      }
      if (next.entraAuthority && !c.dataverse)
        throw fail('pluginOutbound.entraAuthority requires the local Dataverse API listener.', 400);
      return () => applyPluginOutbound(c, next);
    },
    packs: c.packs,
    handlers: c.handlers,
    descriptors: c.descriptors,
    runtimes: c.runtimes,
    providers: c.providers,
    connectors: c.connectors,
    pluginSteps: c.pluginSteps,
    workflows: c.workflows,
    operations: c.operations,
    /** The findings of the Solution import without those that a row or a pack of this organization settles. */
    sourceFindings: (diagnostics) =>
      withoutAnsweredApis(diagnostics, { types: c.store.tableRows('plugintype'), handlers: c.handlers.customApis }),
    cloudFlow: c.cloudFlow,
    traces: c.traces,
    /**
     * Runs fn with this runtime's pack registries (expression operators, shell conventions) and query resolvers in scope:
     * hierarchy operators of portal FetchXML, Liquid and Web API queries resolve through this store's hierarchy module.
     */
    run: (fn) =>
      runWithQueryResolvers(c.queryResolvers, () =>
        c.packs.registries ? runWithPackRegistries(c.packs.registries, fn) : fn(),
      ),
    /** Project canvas state: { enabled, records, diagnostics }. */
    canvas: c.canvas,
    /** Canvas apps for /_apps/canvas/: Solution inventory and project canvas.sources records. */
    canvasApps: () => canvasAppsOf(c.allInventory(), c.projectRoot ?? process.cwd()),
    /** The host's capability registry (memoised with the catalogues). */
    capabilities: () => {
      const current = c.registry();
      // Once exposed, callers may add records or edit add()'s returned record.
      // That registry must keep fresh reports even without a store revision.
      c.exposedRegistries ??= new WeakSet();
      c.exposedRegistries.add(current);
      return current;
    },
    ...hostLifecycle(c),
    ...hostReports(c),
  };
  for (const name of ['organization', 'backend', 'dataverse', 'managedIdentity'])
    Object.defineProperty(host, name, { get: () => c[name], enumerable: true });
  return host;
}

const flowUsers = (operations, store) => ({
  ...operations,
  flowIdentities: new FlowIdentities(operations.flowIdentities, store),
});

/** Step 1: the shared context: inputs, handler maps, providers (pack factories called once), canvas, flow runs and state. */
async function hostContext({
  store,
  packs = [],
  config = {},
  stateDirectory,
  stateFile = null,
  simulation = null,
  sources,
  sourcesKey = () => null,
  overrides = () => ({}),
  overrideSource = () => null,
  portalOperations = () => null,
  workflowOverrides = () => ({}),
  timeoutMs = () => 120000,
  diagnostic = () => {},
  clock = null,
  ids = null,
  scheduler = null,
  prepareRuntime = sharedClrRuntimePreparer(),
  runtime,
  surfaces = () => ({}),
  inventory = () => [],
  localOrigin = () => null,
  codeApps = () => [],
  projectRoot = null,
  env = process.env,
}) {
  if (stateDirectory === undefined) stateDirectory = stateDirectoryOf({ stateFile, simulation });
  const preparedRuntimes = new WeakSet();
  const c = {
    store,
    packs,
    config,
    stateDirectory,
    simulation,
    sources,
    sourcesKey,
    overrides,
    overrideSource,
    portalOperations,
    workflowOverrides,
    timeoutMs,
    diagnostic,
    clock,
    ids,
    scheduler,
    prepareRuntime: recordedPreparer(prepareRuntime, preparedRuntimes, () => clrHostLabel(projectRoot, localOrigin())),
    preparedRuntimes,
    runtime,
    surfaces,
    codeApps,
    projectRoot,
    handlers: {
      operations: flowUsers(operationHandlers(packs), store),
      plugins: pluginHandlers(packs),
      workflows: workflowHandlers(packs),
      customApis: customApiHandlers(packs),
      addons: addonHandlers(packs),
    },
    descriptors: projectClrDescriptors(packs, projectRoot),
    runtimes: new Map(),
    organization: null,
    backend: null,
    dataverse: null,
    managedIdentity: null,
    epoch: 0,
    closing: null,
    installed: [],
    topologyMemo: null,
    extensions: null,
    // Project canvas configuration (canvas-source.mjs canvasSettings): enabled (default true) and the records of canvas.sources,
    // read once by loadCanvas(); a missing path is CANVAS_SOURCE_MISSING and a missing preflight requirement.
    canvas: {
      enabled: config.canvas?.enabled !== false,
      codeComponents: config.canvas?.codeComponents === true,
      records: [],
      diagnostics: [],
    },
  };
  c.providers = await composeProviders({
    store,
    packs,
    config,
    stateDirectory,
    clock: clock ?? store.clock ?? systemClock,
    ids: ids ?? store.ids ?? systemIds,
    diagnostic,
    env,
    organizationUri: () => c.dataverse?.origin ?? localOrigin() ?? null,
  });
  // The host's own origin once it listens (the Send Invitation email links to it).
  c.localOrigin = localOrigin;
  // The composed providers are closed when the rest of the context fails to build, so a failed host leaks none.
  try {
    return hostContextRest(c, { store, clock, ids, scheduler, diagnostic, inventory });
  } catch (error) {
    await closeProviders(c.providers).catch((error_) =>
      diagnostic({ code: error_.code, severity: 'error', providers: error_.providers, message: error_.message }),
    );
    throw error;
  }
}
function hostContextRest(c, { store, clock, ids, scheduler, diagnostic, inventory }) {
  // A configured Canvas source replaces the Solution's packed app of the same unique name: the folder is the editable source.
  c.allInventory = () => {
    const solution = inventory() ?? [];
    const own = new Map(c.canvas.records.map((record) => [String(record.name).toLowerCase(), record]));
    const packed = new Map(
      solution
        .filter((record) => record.component === 'canvasapp')
        .map((record) => [String(record.name).toLowerCase(), record]),
    );
    return [
      ...solution.filter((record) => !(record.component === 'canvasapp' && own.has(String(record.name).toLowerCase()))),
      ...c.canvas.records.map((record) => {
        const same = packed.get(String(record.name).toLowerCase());
        return same
          ? { ...record, displayName: record.displayName ?? same.displayName, id: record.id ?? same.id }
          : record;
      }),
    ];
  };
  c.connectors = c.providers.connectors;
  // Solution custom connectors (custom-connector.mjs) follow the current inventory (memoised on its identity, so the
  // connector registry re-registers only after a sources reload); canvas records never carry a connector.
  let customKey, customValue;
  c.connectors.useCustomConnectors(() => {
    const records = inventory();
    if (records !== customKey) {
      customKey = records;
      customValue = customConnectorsOf(records ?? []);
    }
    return customValue;
  });
  // Cloud flow runs (flow-runs.mjs): attached to the organization api once it exists; waits replay through cloudFlow.
  c.flowRuns = createHostFlowRuns({
    store,
    clock,
    ids,
    scheduler,
    diagnostic,
    approvals: c.connectors.approvals,
    flowOf: (id) => c.cloudFlow(id),
    stateDirectory: c.stateDirectory,
  });
  // store.hierarchyResolver is set by the organization runtime once its hierarchy module is installed; until then none.
  c.queryResolvers = {
    get hierarchy() {
      const resolve = store.hierarchyResolver;
      return resolve ? (table, attribute, id, mode) => resolve(table, id, mode) : null;
    },
  };
  return c;
}

/**
 * Step 2: the catalogues, memoised on the committed store revision, the sources and overrides identities and the CLR runtimes
 * epoch; inside an isolated transaction they are rebuilt, since its uncommitted writes are not in the revision.
 */
function hostCatalogues(c) {
  const { store, sources, handlers, overrides } = c;
  // Names the startup profile, setting or pack that chose the mode of an item; an administration choice has no mark.
  const withSource = (items) => {
    for (const item of items) {
      const source = item.configuration && c.overrideSource(item.key);
      if (source) item.configurationSource = source;
    }
    return items;
  };
  c.memo = (build) => {
    let key = null,
      value;
    return () => {
      const next = [store.revision, overrides(), Boolean(c.organization), c.epoch, ...[c.sourcesKey()].flat()];
      // Requests outside the isolated transaction read the committed state, which the revision identifies.
      const isolated = store.isolatedCount && store.inTransaction() && !store.readsCommitted();
      if (isolated) return build();
      if (!key || next.some((part, index) => part !== key[index])) {
        value = build();
        key = next;
      }
      return value;
    };
  };
  c.pluginSteps = c.memo(() => {
    const steps = pluginCatalogue({
      plugins: c.organization ? overlayRegisteredSteps(sources.plugins(), store) : sources.plugins(),
      handlers: handlers.plugins,
      runtimes: c.runtimes,
      descriptors: c.descriptors,
      overrides: overrides() ?? {},
      uploadedAssemblies: c.config.uploadedAssemblies,
    });
    // A deleted step or assembly, or changed uploaded content, closes the uploaded runtime it prepared.
    if (!store.isolatedCount) releaseStaleUploadedRuntimes(store, c.runtimes, steps, c.diagnostic);
    return withSource(steps);
  });
  c.workflows = () => workflowsWithActivation(sources.workflows(), c.organization ? store : null);
  c.operations = c.memo(() => [
    ...withSource(
      operationCatalogue({
        portal: c.portalOperations() ?? undefined,
        workflows: c.workflows(),
        handlers: handlers.operations,
        overrides: overrides() ?? {},
        connectors: c.connectors,
        diagnostic: c.diagnostic,
      }),
    ),
    ...c.pluginSteps(),
  ]);
  // The exported cloud flow an ExecuteWorkflow call or a trigger runs; one canonical process id rule for both hosts.
  c.cloudFlow = (id) => {
    const workflow = c.workflows().get(canonical(id)) ?? c.workflows().get(id);
    if (!workflow) return null;
    const item = c
      .operations()
      .find((entry) => entry.kind === 'cloud-flow' && canonical(entry.processId) === canonical(id));
    return {
      // The flow's display name (the flow-run span name, docs/design/tracing.md).
      name: workflow.name ?? null,
      definition: definitionOf(workflow),
      mode: item?.mode ?? 'placeholder',
      steps: item?.configuration?.steps,
      serviceProfile: handlers.operations.flowIdentities.get(canonical(id)),
      connectors: c.connectors,
      secrets: c.providers.secrets,
      connectionReferences: workflow.definition?.properties?.connectionReferences,
    };
  };
}

/**
 * The store hook declarative rules with `pluginSteps` ask (data.mjs applyPlugins): whether a registered step runs an
 * implementation of its own now, that is enabled, supported and in a mode other than placeholder or disabled. Without an
 * organization no step runs. The id set follows the memoised catalogue, so a /_sim/ mode choice counts at once.
 */
function installPluginStepExecutes(c, store) {
  let cached = { steps: null, ids: null };
  store.pluginStepExecutes = (id) => {
    if (!c.organization) return false;
    const steps = c.pluginSteps();
    if (cached.steps !== steps)
      cached = {
        steps,
        ids: new Set(
          steps
            .filter(
              (item) =>
                item.kind === 'plugin-step' &&
                item.enabled &&
                !item.unsupported &&
                !['placeholder', 'disabled'].includes(item.mode),
            )
            .map((item) => canonical(item.id)),
        ),
      };
    return cached.ids.has(canonical(id));
  };
}

/**
 * Step 3: the one capability registry of this host, rebuilt with the catalogues: host surfaces, the installed modules
 * (describe(api) sees what this runtime wired), operations, providers, services, inventory and pack records. A record
 * name another source already used is kept once (first wins), so a pack cannot shadow a module.
 */
function hostRegistry(c) {
  const { providers, diagnostic } = c;
  return c.memo(() => {
    const result = createCapabilityRegistry({ runtime: c.runtime });
    const seen = new Set();
    const add = (record) => {
      if (!record?.name || seen.has(record.name)) return;
      try {
        result.add(record);
        seen.add(record.name);
      } catch (error) {
        diagnostic({ code: 'CAPABILITY_RECORD_INVALID', name: record.name, message: error.message });
      }
    };
    registerSurfaceCapabilities(c, add, providers);
    const api = c.organization?.api ?? null;
    const connectors = providers.connectors.describe();
    registerSharedCapabilities(c, add, providers, api, connectors);
    registerOperationCapabilities(c, result, seen, diagnostic);
    registerRemainingCapabilities(c, add, providers, api, connectors);
    return result;
  });
}

function registerSurfaceCapabilities(c, add, providers) {
  for (const [name, enabled] of Object.entries(c.surfaces()))
    add({ name, kind: 'host-surface', level: 'behaviour', enabled: enabled !== false, operations: [] });
  for (const [name, level] of Object.entries(APP_SURFACES))
    add({
      name,
      kind: 'host-surface',
      level,
      operations: [],
      ...(name === 'canvas' && !c.canvas.enabled ? { enabled: false, reason: 'CANVAS_DISABLED' } : {}),
    });
  if (c.canvas.enabled) add(describeCanvasRuntime({ evaluatorLevel: providers.powerFx?.describe?.().level }));
  for (const record of MODEL_DRIVEN_CAPABILITY_RECORDS) add(record);
}

function registerSharedCapabilities(c, add, providers, api, connectors) {
  if (c.store) add({ name: 'store', kind: 'provider', level: 'behaviour', stateOwner: 'DataStore', operations: [] });
  if (c.store)
    add(
      bulkMessageAvailabilityRecord({
        store: c.store,
        plugins: c.sources.plugins?.(),
        profiles: [...c.descriptors.values()].map((descriptor) => descriptor.serviceProfile),
      }),
    );
  const ownership = c.pluginSteps().map((item) => {
    const classified = pluginBypassOwnership(item);
    return {
      id: item.id,
      kind: classified.kind,
      qualification: classified.qualification,
      customizationLevel: item.customizationLevel ?? null,
      evidencePresent: classified.kind !== 'unknown',
    };
  });
  const unknownOwnership = ownership.filter((item) => item.kind === 'unknown').length;
  add({
    name: 'source-plugin-bypass-ownership',
    kind: 'inventory',
    level: 'contract',
    operations: [],
    reason: `${unknownOwnership}/${ownership.length} source plug-in ownership classifications are unqualified. Unknown source extensions retain the explicit local custom-adapter bypass contract; system/Microsoft ownership is stated in observed.businessLogicOwnership.`,
    seams: {
      diagnostic: unknownOwnership ? 'PLUGIN_BYPASS_OWNERSHIP_UNKNOWN' : null,
      steps: ownership,
      managedBaseEditGuard: {
        level: 'contract',
        condition: 'ismanaged=true and customizationlevel=0',
        nativeQualified: false,
        ownershipProof: false,
      },
    },
  });
  if (api?.scheduler)
    add({ name: 'scheduler', kind: 'provider', level: 'behaviour', operations: [], stateOwner: 'organization' });
  if (connectors.some((record) => record.name === 'http'))
    add({
      name: 'loopback-network',
      kind: 'provider',
      level: 'behaviour',
      operations: [],
      reason: 'Loopback-only HTTP transport; remote addresses require an explicit local rewrite.',
    });
  if (providers.messaging?.bus)
    add({
      name: 'providers.messaging',
      kind: 'provider',
      level: 'behaviour',
      operations: [],
      requires: [providers.messaging.bus.descriptor.name],
    });
  for (const entry of c.installed) add(describeExtension(entry, api));
}

function registerOperationCapabilities(c, result, seen, diagnostic) {
  for (const item of c.operations())
    if (!seen.has(item.key)) {
      try {
        result.fromOperations([item]);
        seen.add(item.key);
      } catch (error) {
        diagnostic({ code: 'CAPABILITY_RECORD_INVALID', name: item.key, message: error.message });
      }
    }
}

function registerRemainingCapabilities(c, add, providers, api, connectors) {
  for (const record of connectors) add({ ...record, name: `connector:${record.name}`, kind: 'provider' });
  for (const record of providerRecords(providers)) add(record);
  for (const record of providers.serviceFixtures?.describe?.() ?? []) add({ ...record, kind: 'service' });
  if (api?.flowRuns?.describe) add(api.flowRuns.describe());
  add(serverLogicDescribe());
  add(flowTriggersDescribe());
  const records = c.allInventory();
  for (const [name, item] of new Map(records.map((item) => [`${item.component}:${item.name}`, item])))
    add({
      name,
      kind: 'inventory',
      component: item.component,
      level: item.level ?? 'inventory',
      ...(item.reason ? { reason: item.reason } : {}),
    });
  for (const record of packCapabilityRecords(c.packs)) add(record);
}

/** The pluginSandboxAssemblies folder (relative to the project root when not absolute) and its diagnostics, reported. */
function sandboxAssemblies(c) {
  const sandbox = readSandboxAssemblies(path.resolve(c.projectRoot ?? process.cwd(), c.config.pluginSandboxAssemblies));
  for (const entry of sandbox.diagnostics) c.diagnostic(entry);
  return sandbox;
}

// The project's folder of prepared CLR assemblies and their running copies (plugin-clr.mjs).
const uploadedClrFolder = (c) =>
  inRealProject(c.projectRoot, path.join(c.projectRoot ?? process.cwd(), '.paqvilo', 'plugin-assemblies'));

/**
 * A folder of the project below the project's real path. The CLR cache refuses every link in its path; a project that is
 * itself reached through one (a Windows junction) is the user's own choice, a link inside the project is still refused.
 */
function inRealProject(projectRoot, folder) {
  const project = path.resolve(projectRoot ?? process.cwd());
  const relative = path.relative(project, folder);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return folder;
  try {
    return path.join(fs.realpathSync(project), relative);
  } catch {
    return folder; // A project folder that does not exist yet has no link.
  }
}

/** The packs' CLR descriptors, with a cache folder inside the project below its real path. */
function projectClrDescriptors(packs, projectRoot) {
  const descriptors = pluginRuntimeDescriptors(packs);
  for (const [id, descriptor] of descriptors) {
    // An invalid one is refused where the descriptor is validated.
    if (typeof descriptor?.cacheRoot !== 'string' || !path.isAbsolute(descriptor.cacheRoot)) continue;
    const cacheRoot = inRealProject(projectRoot, descriptor.cacheRoot);
    if (path.resolve(cacheRoot) !== path.resolve(descriptor.cacheRoot))
      descriptors.set(id, { ...descriptor, cacheRoot });
  }
  return descriptors;
}

/** The CLR folders of an older version that stay because a live process may use them, with their paths. */
function keptClrFolders(root, kept) {
  const pids = [...new Set(kept.flatMap((folder) => folder.pids))].sort((a, b) => a - b);
  const reason = pids.length
    ? `Process ${pids.join(', ')} started before them and may use them.`
    : 'A process that is not listed here, for example in a container or on another computer, may use them.';
  return {
    code: 'PLUGIN_CLR_FOLDERS_KEPT',
    severity: 'info',
    folders: kept.map((folder) => path.join(root, folder.name)),
    message:
      `${kept.length} CLR folder(s) in ${root} do not name the process that made them. ${reason} ` +
      'A start after that process ended removes them. You can delete them when no older Mirage runs.',
  };
}

// How long a close waits for a folder removal that is in progress.
const CLR_SWEEP_STOP_MS = 2000;

/**
 * Starts sweepClrFolders. `stop()` abandons it: nobody needs its result any more, and the next start sweeps again. The
 * reads of processes end at once and no further folder is begun. A removal in progress gets a moment, so that it does not
 * work in a project folder that the caller deletes next, but no sweep that does not end holds up a close.
 */
function startClrSweep(c) {
  const stopped = new AbortController();
  // A sweep that failed is repeated by the next start too.
  const swept = sweepClrFolders(c, stopped.signal).catch(() => {});
  return {
    stop() {
      stopped.abort();
      const { promise, resolve } = Promise.withResolvers();
      const timer = setTimeout(resolve, CLR_SWEEP_STOP_MS);
      void swept.then(() => {
        clearTimeout(timer);
        resolve();
      });
      return promise;
    },
  };
}

/** Removes the CLR folders that killed runtimes left in the cache folders this host uses. */
async function sweepClrFolders(c, signal) {
  const roots = [uploadedClrFolder(c), ...[...c.descriptors.values()].map((descriptor) => descriptor.cacheRoot)];
  for (const root of new Set(roots.filter(Boolean).map((folder) => path.resolve(folder)))) {
    if (signal.aborted) return;
    // A folder that does not exist yet, or one reached through a link, has nothing this host may remove.
    const canonical = await canonicalClrDirectory(root).catch(() => null);
    if (!canonical) continue;
    const { held, kept } = await sweepClrDirectories(canonical, { signal });
    if (signal.aborted) return;
    if (kept.length) c.diagnostic(keptClrFolders(canonical, kept));
    if (held.length)
      c.diagnostic({
        code: 'PLUGIN_CLR_CLEANUP_HELD',
        severity: 'info',
        message: `${held.length} CLR folder(s) of an ended runtime are still held by another process. The next start removes them.`,
      });
  }
}

/** Step 4: the lifecycle methods: backend, extensions, canvas sources, source refresh, organization, API, overrides, close. */
function hostLifecycle(c) {
  const { store, handlers, providers, diagnostic, runtimes } = c;
  // Committed jobs start only when the steps, the runners and the flow run store all exist, whichever a host creates first.
  // A job that ran earlier would find its CLR step without a handler, or its flow without a run store, and be lost.
  let runsAttached = false;
  const ready = () => runsAttached && Boolean(c.backend);
  const lifecycle = {
    async createBackend() {
      // Beside the start, which does not wait for it; close() abandons it.
      c.clrSweep ??= startClrSweep(c);
      c.backend = await createOrganizationBackend({
        store,
        items: c.pluginSteps,
        handlers: handlers.plugins,
        runtimes,
        descriptors: c.descriptors,
        prepareRuntime: c.prepareRuntime,
        // Registered uploaded assemblies are prepared under the project's ignored .paqvilo cache (plugin-uploaded.mjs), with
        // the pluginSandboxAssemblies folder read once here: a changed folder applies on the next start.
        clrUploads: {
          cacheRoot: uploadedClrFolder(c),
          ...(c.config.pluginSandboxAssemblies ? { sandbox: sandboxAssemblies(c) } : {}),
        },
        operations: c.operations,
        workflows: c.workflows,
        identities: () => handlers.operations.flowIdentities,
        diagnostic,
        scheduler: c.scheduler,
        systemJobs: () => Boolean(c.organization),
        ready,
        asyncStartDelayMs: () => c.organization?.settings?.asyncStartDelayMs ?? ASYNC_START_DELAY_MS,
        connectors: c.connectors,
        secrets: providers.secrets,
        // Queue and topic service endpoints (contracts 2, 5, 6) deliver through providers.messaging (= api.providers.messaging).
        messaging: () => c.organization?.api?.providers?.messaging ?? providers.messaging ?? null,
      });
      if (ready()) committedJobs(store).start();
      return c.backend;
    },
    /**
     * The organization extension list (EXTENSIONS plus the Solution source modules), read from the current sources without
     * installing anything. createOrganization installs this list; composeHostDescription describes it.
     */
    async loadExtensions() {
      c.extensions ??= await sourceOrganizationExtensions({
        layers: () => c.sources.layers?.() ?? [],
        plugins: () => c.sources.plugins?.(),
        customApis: handlers.customApis,
        pluginHandlers: handlers.plugins,
        pluginRuntimes: c.descriptors,
        pluginRuntimeCache: c.runtimes,
        prepareRuntime: c.prepareRuntime,
        workflowHandlers: handlers.workflows,
        workflowOverrides: c.workflowOverrides,
        cloudFlow: c.cloudFlow,
        diagnostic,
        addonHandlers: handlers.addons,
        timeoutMs: c.timeoutMs,
        uploadedAssemblies: c.config.uploadedAssemblies,
        portalOrigin: () => c.localOrigin?.() ?? null,
      });
      if (!c.organization) {
        c.installed = c.extensions;
        c.epoch++;
      }
      return c.extensions;
    },
    /** Reads the project canvas.sources once (canvas-source.mjs readCanvasSources); their records join the inventory. */
    /** `publish` puts the read sources in use: at once by default, at its commit for a reload's transaction. */
    async loadCanvas({ publish = (use) => use() } = {}) {
      const result = await readCanvasSources(c.config.canvas?.sources ?? [], {
        projectRoot: c.projectRoot ?? process.cwd(),
      });
      publish(() => {
        Object.assign(c.canvas, result);
        c.epoch++;
      });
      for (const entry of result.diagnostics) diagnostic(entry);
      return c.canvas;
    },
    /** Throws when refreshSources() could not read the custom APIs or duplicate rules of these Solution layers. */
    checkSources(layers) {
      if (c.organization) c.installed.check?.(layers);
    },
    /**
     * Re-registers the Solution source modules (custom APIs, duplicate rules, classic workflow definitions and activations,
     * plug-in registrations) from the current sources in one store transaction (source-organization-extensions.mjs
     * refresh), and applies the changed roles, column security profiles and masking rules of `schema`, the schema of these
     * sources. Both hosts call it in their reload change slot right after the Solution data is applied; a no-op before
     * the organization exists. Returns the change summary.
     */
    async refreshSources(schema) {
      if (!c.organization || !c.installed.refresh) return null;
      await c.organization.refreshSecurity(schema);
      const result = await c.installed.refresh();
      c.epoch++;
      return result;
    },
    async createOrganization({
      settings,
      change,
      schema,
      metadataFields,
      metadataSnapshot,
      reloadSources,
      // The Dataverse API log (refused tokens, listener errors) becomes a DATAVERSE_API finding of this host on both hosts.
      log = (...args) =>
        diagnostic({
          code: 'DATAVERSE_API',
          ...dataverseLogDetail(args[1]),
          message: String(args[0]?.message ?? args[0]),
        }),
      initializing = false,
      deferSave = false,
    }) {
      if (c.pluginOutbound.entraAuthority && !settings.enabled)
        throw new Error('pluginOutbound.entraAuthority requires the local Dataverse API listener.');
      await lifecycle.loadExtensions();
      c.installed = c.extensions;
      // The extensions register job runners before a host that creates its backend later could hold them.
      committedJobs(store).holdUntil(ready);
      c.organization = await createOrganizationRuntime({
        store,
        initializing,
        deferSave,
        resume: false,
        settings,
        change,
        schema,
        metadataFields,
        metadataSnapshot,
        reloadSources,
        readMetadata: c.sources.readMetadata,
        sourcesKey: () => [modesText(c.overrides()), c.epoch, ...[c.sourcesKey()].flat()],
        log,
        extensions: c.extensions,
        providers,
        packs: c.packs,
        diagnostic,
        ...(c.clock ? { clock: c.clock } : {}),
        ...(c.ids ? { ids: c.ids } : {}),
        ...(c.scheduler ? { scheduler: c.scheduler } : {}),
      });
      c.flowRuns.attach(c.organization.api, { rearm: false });
      runsAttached = true;
      for (const { flow, message } of c.handlers.operations.flowIdentities.unresolved())
        diagnostic({ code: 'FLOW_IDENTITY_USER_MISSING', severity: 'warning', processId: flow, message });
      if (ready()) committedJobs(store).start();
      return c.organization;
    },
    /** Starts the Dataverse API (and managed identity endpoints) over the organization. */
    async startApi({
      host: listenHost,
      observed,
      errorTemplates,
      metadataDocument,
      tls = null,
      beforeListen,
      managedIdentities = () => [],
      managedIdentityMode = 'appservice',
      secretDirectory,
    }) {
      c.dataverse = await startDataverseApi({
        organization: c.organization,
        observed,
        errorTemplates,
        metadataDocument,
        traces: c.traces,
        diagnostic,
        host: listenHost,
        tls,
        beforeListen,
        managedIdentity: (req) => c.managedIdentity?.handle(req) ?? null,
      });
      applyPluginOutbound(c, c.pluginOutbound);
      c.managedIdentity = createManagedIdentityEndpoints({
        authority: { issueManagedIdentityToken: c.dataverse.issueManagedIdentityToken },
        settings: {
          get managedIdentities() {
            return managedIdentities();
          },
          resourceAliases: c.organization.settings.managedIdentity?.resourceAliases,
        },
        origin: c.dataverse.origin,
        mode: managedIdentityMode,
        secretFile: managedIdentityMode === 'arc' ? secretDirectory : undefined,
      });
      const problem = c.managedIdentity.problem();
      if (problem) diagnostic({ code: 'MANAGED_IDENTITY_KEY_FOLDER', severity: 'warning', message: problem });
      return c.dataverse;
    },
    applyOperationOverrides: (next, commit) => applyOperationOverrides(c, next, commit),
    settle: async () => {
      await c.backend?.settle();
      await settleProviders(providers);
    },
    /**
     * Continues the work an earlier process left: committed jobs, bulk deletes and flow waits. Both hosts call it once, at
     * the end of their start, when the listeners and companion services that this work may call are ready too.
     */
    resume() {
      if (c.closing) return;
      c.organization.resume();
      c.flowRuns.rearm();
    },
    /** What a close still waits for, by kind (lense/stop-progress.mjs). The scheduler counts the job it runs as well. */
    pendingWork: () => ({
      jobs: Math.max(store.committedJobs?.pending() ?? 0, store.scheduler?.status().pending ?? 0),
      saves: store.transactionsQueued ?? 0,
      pluginHosts: clrHostCount(c.runtimes.values()),
    }),
    /**
     * One close order: backend (drains committed work, closes CLR hosts), the host's own CLR runtimes, flow run wait timers,
     * organization, API, managed identity, the writes that nobody awaits, open trace captures (the trace store's close, only
     * when the host created the store; a store it was given stays open for its owner), then providers.
     */
    // A close that failed is not memoised: the next close() runs only the steps that failed, never a step that succeeded.
    close: () =>
      (c.closing ??= (async () => {
        c.closeSteps ??= [
          () => providers.azureEndpoints?.close(), // no client request reaches a closing store
          () => c.clrSweep?.stop(),
          () => c.backend?.close(),
          () => releaseHostRuntimes(c),
          () => c.flowRuns.close(),
          () => c.organization?.close(),
          () => c.dataverse?.close(),
          () => c.managedIdentity?.close(),
          () => finishWrites(c),
          () => (c.ownsTraces ? c.traces?.close() : undefined),
          () => closeProviders(providers),
        ];
        await runCloseSteps(c);
      })().catch((error) => {
        c.closing = null;
        throw error;
      })),
  };
  return lifecycle;
}

// The last writes of a closing host: the log row of a refused write, and what a request whose client is gone still does.
async function finishWrites({ store, diagnostic }) {
  if (await store.finishWrites()) return;
  diagnostic({
    code: 'STATE_WRITES_UNFINISHED',
    severity: 'warning',
    message:
      'The runtime stopped while a write of its state still waited for something else. That write and those behind it are not saved.',
  });
}

/**
 * Applies an operations overrides map: CLR runtimes the new map selects are prepared first (refused when the item has
 * no trusted descriptor), commit() stores the map, and runtimes it no longer selects are closed. A failed commit
 * closes what was prepared. Both hosts go through here, so a runtime switch to clr always prepares.
 */
async function applyOperationOverrides(c, next, commit) {
  const { runtimes, diagnostic } = c;
  const steps = c.pluginSteps().filter((item) => item.kind === 'plugin-step'),
    prepared = new Map(),
    selected = (item) => next?.[item.key]?.mode ?? item.defaultMode;
  try {
    for (const item of steps) {
      // An uploaded assembly without a trusted descriptor is prepared when its step first runs (plugin-uploaded.mjs).
      if (selected(item) !== 'clr' || runtimes.has(item.id) || (item.uploadedAssemblyId && !c.descriptors.has(item.id)))
        continue;
      if (!item.clrAvailable)
        throw new DataError(
          'No explicitly trusted CLR descriptor is registered for this exact exported plugin step/type.',
          409,
          'LocalPluginClrUnavailable',
        );
      if (item.unsupported) throw new DataError(item.unsupported, 409, 'LocalPluginUnsupported');
      prepared.set(item.id, await c.prepareRuntime(c.descriptors.get(item.id)));
    }
    for (const [id, runtime] of prepared) runtimes.set(id, runtime);
    c.epoch++;
    await commit();
  } catch (error) {
    closePreparedOverrides(prepared, runtimes, diagnostic);
    c.epoch++;
    throw error;
  }
  closeDeselectedOverrides(steps, runtimes, selected, diagnostic);
  c.epoch++;
  // Recurrence and connector trigger hosts follow the new operation modes (flow-triggers.mjs syncTriggers).
  await c.backend?.triggerRunner?.syncTriggers?.();
}

/**
 * Releases the CLR runtimes the host or its custom API prepared that are still mapped after the backend closed. A runtime the
 * caller mapped and an uploaded runtime stay: their owners release them. An entry leaves the map only after its release, so
 * a directory shared with another entry stays until that entry is released too, and a failed release is retried by the next close.
 */
// The release functions below change the runtime map and stop hosts before they return. A request (an operations-override
// change) does not wait for a directory removal: each removal is owned by the runtime map, and the host close awaits the
// map's removals, the ones synchronous callers (the plug-in pipeline and catalogue) started included.
function releaseHostRuntimes(c) {
  const entries = [...c.runtimes],
    removals = [];
  for (const [id, runtime] of entries) {
    if (runtime.uploaded || !c.preparedRuntimes.has(runtime)) continue;
    const others = [...c.runtimes].filter(([key]) => key !== id).map(([, other]) => other);
    removals.push(releaseClrRuntime(runtime, { liveRuntimes: others, diagnostic: c.diagnostic }));
    c.runtimes.delete(id);
  }
  return Promise.all([...removals, settleClrReleases(c.runtimes)]);
}

function closePreparedOverrides(prepared, runtimes, diagnostic) {
  for (const [id, runtime] of prepared) {
    runtimes.delete(id);
    releaseClrRuntime(runtime, { liveRuntimes: [...runtimes.values()], diagnostic, owner: runtimes });
  }
}

/* NOSONAR */ function closeDeselectedOverrides(steps, runtimes, selected, diagnostic) {
  for (const item of steps) {
    const runtime = runtimes.get(item.id);
    if (runtime && selected(item) !== 'clr') {
      if (runtime.uploaded) releaseUploadedRuntime(runtimes, item.id, diagnostic);
      else {
        runtimes.delete(item.id);
        // Steps of one assembly share a runtime and its hosts: they stop only when no remaining step uses it, and a host
        // still running a queued job stops after it.
        releaseClrRuntime(runtime, { liveRuntimes: [...runtimes.values()], diagnostic, owner: runtimes });
      }
    }
  }
}

/** Step 5: the read-side reports: simulation report, dashboard topology, capability status, preflight and note bodies. */
function hostReports(c) {
  const { store, providers, canvas } = c;
  let statusRegistry, statusSnapshot;
  const locateAttachmentRow = (row, logical) => {
    const idColumn = `${logical}id`;
    const id = guidKey(row[idColumn]);
    return store.tableRows(logical).find((item) => guidKey(item[idColumn]) === id);
  };
  const storedAttachmentRow = (row, logical) => locateAttachmentRow(row, logical) ?? row;
  return {
    /**
     * A simulation report (simulation-persistence.mjs report) with the private blob directory listed as a target when an
     * explicit persistent level keeps file and note bytes under <stateDir>/blobs.
     */
    simulationReport(report) {
      if (!report || !c.simulation || !persistentLevel(c.simulation.level) || !c.stateDirectory) return report;
      return {
        ...report,
        targets: [
          ...(report.targets ?? []),
          { kind: 'blobs', packId: null, file: path.join(c.stateDirectory, 'blobs'), tables: [] },
        ],
      };
    },
    /**
     * The shared part of GET /_sim/api/dashboard (sim-dashboard-routes.mjs): { runtime, nodes, edges, activity } from the
     * registry, providers, configuration, the Dataverse listener and cheap table counts. Memoised on the store revision, the
     * counters tick and a 5-second time bucket, except activity.trace, which is read per call; never reads a secret value,
     * connection settings or a service endpoint URL beyond its hostname.
     */
    topology: () => {
      // A 5-second time bucket refreshes counts that change with time alone (message locks and schedules, overdue waits).
      const key = [
        store.revision,
        store.clock?.version ?? 0,
        store.counters?.tick ?? 0,
        c.organization,
        c.dataverse,
        c.epoch,
        Math.floor((store.clock ?? systemClock).now() / 5000),
      ];
      if (store.isolatedCount || !c.topologyMemo || key.some((part, index) => part !== c.topologyMemo.key[index]))
        c.topologyMemo = {
          key,
          value: organizationTopology({
            store,
            runtime: c.runtime,
            registry: c.registry(),
            providers,
            config: c.config,
            organization: c.organization,
            dataverse: c.dataverse,
            managedIdentity: c.managedIdentity,
            pluginSteps: c.pluginSteps(),
            operations: c.operations(),
            inventory: c.allInventory(),
            canvasEnabled: canvas.enabled,
            codeApps: c.codeApps() ?? [],
            packs: c.packs,
            layers: c.sources.layers?.() ?? [],
            projectRoot: c.projectRoot,
          }),
        };
      const value = structuredClone(c.topologyMemo.value);
      // Every traced request moves the trace counters without a store write or counter tick, so they are read per call.
      const trace = store.traces ? attempt(() => store.traces.status(), null) : null;
      if (trace) {
        const { retained, spans, running, dropped, droppedSpans, latestSequence } = trace;
        value.activity.trace = { retained, spans, running, dropped, droppedSpans, latestSequence };
      }
      return value;
    },
    /** Status payload fields: the legacy boolean summary and the registry report. */
    capabilityStatus: ({ reuse = false } = {}) =>
      (c.sources.readMetadata ?? ((fn) => fn()))(() => {
        const current = c.registry();
        const exposed = c.exposedRegistries?.has(current);
        if (current === statusRegistry && !exposed) return reuse ? statusSnapshot : structuredClone(statusSnapshot);
        const capabilities = current.summary();
        // The app surfaces report their fidelity level under their legacy keys, not a boolean.
        // A surface switched off in the configuration (canvas.enabled false) reports 'disabled'.
        for (const name of Object.keys(APP_SURFACES)) {
          const record = current.get(name);
          capabilities[name] = record?.enabled === false ? 'disabled' : (record?.level ?? capabilities[name]);
        }
        const result = { capabilities, capabilityReport: current.report() };
        if (exposed) return result;
        if (!immutableStatus(result.capabilities) || !immutableStatus(result.capabilityReport)) return result;
        statusRegistry = current;
        statusSnapshot = Object.freeze(result);
        return reuse ? result : structuredClone(result);
      }),
    /**
     * The preflight report (capability-report.mjs) of this running host: its live operations (with /_sim/ overrides), packs,
     * registry, local-service probes and storage readiness. graph: the source graph rebuilt with the active profile bindings.
     */
    async preflight({
      simulation: level = c.simulation,
      graph = null,
      portal = null,
      scenario = null,
      strict = false,
      diagnostics = [],
      preparedCanvas = null,
      env = process.env,
    } = {}) {
      const localServices = c.config.localServices ? await preflightLocalServices(c.config.localServices, { env }) : [];
      // Missing project canvas sources are requirements of the source graph (kind canvas-source).
      // Project canvas apps get the canvas:app/<name> rows Solution apps get (source-graph.mjs canvasRequirementRows), once each.
      const preparedRows = preparedCanvas
        ? canvasRequirementRows(
            preparedCanvas.map(({ uniqueName, source }) => ({
              ...source,
              component: 'canvasapp',
              name: uniqueName,
              level: source.screens?.length ? 'behaviour' : 'inventory',
              sourceDiagnostics: canvasSourceCoverageGaps(source),
              unsupported: [
                ...unsupportedControls(source),
                ...Object.entries(source.codeComponents ?? {})
                  .filter(([, definition]) => !definition.admitted)
                  .map(([name]) => ({ name, screen: '', control: 'CodeComponent' })),
              ],
            })),
          )
        : null;
      const graphRows = (graph?.requirements?.() ?? []).map(
        (row) => preparedRows?.find((prepared) => prepared.id === row.id) ?? row,
      );
      const known = new Set(graphRows.map((row) => row.id));
      const projectCanvasRows = preparedRows ?? canvasRequirementRows(canvas.records);
      const projectRendering = projectCanvasRows.find((row) => row.id === 'canvas:rendering');
      // Rendering is a shared requirement across both Solution and project apps.
      // A satisfied Solution row must not hide an unsupported project app.
      const combinedGraphRows = graphRows.map((row) =>
        row.id === 'canvas:rendering' && projectRendering?.status === 'unsupported' ? projectRendering : row,
      );
      const missing = [
        ...canvas.diagnostics
          .filter((entry) => entry.code === 'CANVAS_SOURCE_MISSING')
          .map((entry) => ({
            id: `canvas-source:${entry.source}`,
            kind: 'canvas-source',
            source: entry.source,
            status: 'missing',
            reason: entry.code,
          })),
        ...projectCanvasRows.filter((row) => !known.has(row.id)),
      ];
      const sourceGraph =
        preparedRows || missing.length || combinedGraphRows.some((row, index) => row !== graphRows[index])
          ? Object.create(graph ?? null, {
              requirements: { value: () => [...combinedGraphRows, ...missing] },
            })
          : graph;
      return buildPreflightReport({
        runtime: c.runtime,
        simulation: level,
        registry: c.registry(),
        graph: sourceGraph,
        operations: [
          ...withFlowGrants(c, store),
          ...classicWorkflowReadiness(store, {
            handlers: c.handlers.workflows,
            overrides: c.workflowOverrides,
            uploadedAssemblies: c.config.uploadedAssemblies ?? 'clr',
          }),
        ],
        plugins: c.sources.plugins?.(),
        pluginAssemblyBuilds: c.config.pluginAssemblyBuilds ?? null,
        packs: c.packs,
        localServices,
        portal,
        scenario,
        strict,
        diagnostics: [
          ...diagnostics,
          // A running listener knows its settings; before a start the configuration tells them.
          ...(c.dataverse?.nameFindings ?? dataverseNameFindings(c.config.dataverse)),
          ...webhookOriginFindings(c.config.webhookOrigins),
          ...readWorkerFindings(c.config.dataverse, c.dataverse?.readWorkers?.status()),
          ...canvas.diagnostics,
          ...movedTimeFindings(store?.clock),
        ],
        providers: [
          ...(await providerRequirements({ providers, env })),
          ...powerFxRequirements(store, providers.powerFx),
        ],
      });
    },
    /**
     * A note's or attachment's body as base64 for portal readers: the stored row (by id) inline, else read from its storage
     * provider (dataverse-storage-routing.mjs). row needs only its id; null when the row has no body. options.strict: a
     * missing stored object throws 404 STORAGE_OBJECT_MISSING (a $value read) instead of reading as null.
     */
    async attachmentBody(logical, row, options = {}) {
      const column = ATTACHMENT_COLUMNS[logical];
      if (!column || !row) return null;
      const stored = storedAttachmentRow(row, logical);
      return c.organization
        ? storedAttachmentBody(c.organization.api, logical, stored, options)
        : (stored[column] ?? null);
    },
    /** Capture the authorized version while its reader holds the store, then load its provider bytes outside that read. */
    captureAttachmentBody(logical, row) {
      const column = ATTACHMENT_COLUMNS[logical];
      if (!column || !row) return null;
      const idColumn = `${logical}id`;
      const stored = storedAttachmentRow(row, logical);
      const inline = stored[column];
      if (inline != null) return () => inline;
      const key = blobKeyOf(logical, stored);
      if (!key || !c.organization) return null;
      const snapshot = { [idColumn]: stored[idColumn], __blobkey: key };
      const version = JSON.stringify(stored);
      return async () => {
        const body = await storedAttachmentBody(c.organization.api, logical, snapshot);
        if (body == null) return null;
        // A deleted and re-created row can reuse its provider key (annotations/<id>/1), and a lane commit rewrites a row in
        // place. Keep the bytes only while the id still resolves to the admitted row object, key and content: writes to
        // other rows of the table leave them valid.
        const unchanged = () => {
          const current = locateAttachmentRow(stored, logical);
          return current === stored && blobKeyOf(logical, current) === key && JSON.stringify(current) === version;
        };
        // A read lease orders the check after earlier transactions without opening another audited read operation.
        const current = store.inTransaction() ? unchanged() : await store.readLease(unchanged);
        return current ? body : null;
      };
    },
  };
}

// An exported step whose handler neither the Solutions nor their registrations name (exported-plugins.mjs): a row of the
// organization can still name it.
const isPendingHandler = (step) => Boolean(step.eventHandlerId) && !step.serviceEndpointId && !step.assemblyId;

/**
 * The rows of the startup preset that decide what runs on a step. A preset is data, often a whole generated data set, so
 * its factory runs only when an exported step waits for a handler, or a custom API for a plug-in type, that nothing else
 * names. `presets` is the library that the caller has already listed; without one the packs are asked for their presets
 * in that case alone.
 */
function startupRegistrations({ preset, presets, packs, portal, sources }) {
  const none = { tables: {}, diagnostics: [] };
  if (!preset) return none;
  const run =
    (sources.metadata?.plugins?.steps ?? []).some(isPendingHandler) ||
    withoutAnsweredApis(sources.metadata?.diagnostics ?? [], { handlers: customApiHandlers(packs) }).some(
      isUnknownPluginType,
    );
  if (!run && !presets) return none;
  const library = presets ?? presetLibrary({ packs, portal, metadata: sources.solutionData });
  if (!Object.hasOwn(library, preset))
    throw new Error(`Unknown preset '${preset}'. ${presetChoices(preset, { library })}`);
  const { tables, generated } = presetRegistrations(library, preset, { run });
  const diagnostics =
    generated && !run
      ? [
          {
            code: 'PRESET_REGISTRATIONS_NOT_READ',
            severity: 'info',
            preset,
            message: `The startup preset ${preset} generates its data when a start applies it. Plug-in steps, assemblies, service endpoints and custom APIs that it adds are not in this report.`,
          },
        ]
      : [];
  return { tables, diagnostics };
}

/**
 * composeHostDescription(options) → description: the listener-free composition the offline preflight shares with the running
 * hosts. It installs the organization over an in-memory store (no state directory, backend or listener), so the host
 * surfaces, organization modules, operations, connectors, providers (pack factories included), outbox,
 * service fixtures, inventory (with project canvas.sources) and storage readiness are the facts a running host of the same
 * configuration reports. Options:
 *   sources: loadOrganizationSources output ({ scan, metadata, solutionData, workflows, inventory, ... }); portal: the imported
 *   portal or null; operationPortal: the portal with Solution operations (operation-catalogue.mjs withSolutionOperations) or null;
 *   config: { connections, secrets, providers, localServices, canvas, environmentVariables, dataverse }; packs: discoverPacks
 *   output; deploymentProfile: the active profile (activeDeploymentProfile / loadDeploymentProfiles output) or null;
 *   host: 'power-pages' | 'standalone' (default from runtime.kind); runtime; simulation (simulationSettings output);
 *   projectRoot; diagnostic; preset: the startup preset, read for its registrations and never applied (startupRegistrations);
 *   presets: the preset library, when the caller has listed it.
 * Returns { runtime, host, surfaces, registry, operations, providers, bindings, graph, canvas, preflight({ scenario, strict,
 * env, diagnostics }), close() }. A pack provider factory that throws rejects with PROVIDER_FACTORY_FAILED. The caller closes it.
 * The one difference from GET /_sim/api/preflight: operation modes are the source defaults (no /_sim/ overrides).
 */
export async function composeHostDescription({
  sources = {},
  config = {},
  packs = [],
  deploymentProfile = null,
  host,
  runtime,
  simulation = null,
  projectRoot = process.cwd(),
  portal = null,
  operationPortal = null,
  diagnostic = () => {},
  env = process.env,
  preset = null,
  presets = null,
} = {}) {
  const settings = runtimeSettings(runtime);
  host ??= settings.kind === 'power-pages' ? 'power-pages' : 'standalone';
  const surfaces = hostSurfaces({
    host,
    dataverseApi: dataverseApiEnabled({ host, runtime: settings, dataverse: config.dataverse }),
    modelDriven: config.modelDriven?.enabled !== false,
  });
  // The state a running host starts with (standalone-runtime.mjs). The packs only add their preset libraries to it.
  const bootState = () =>
    initialOrganizationState({
      solutionData: sources.solutionData,
      packs: [],
      environmentVariables: config.environmentVariables,
    }).state;
  const registrations = startupRegistrations({ preset, presets, packs, portal, sources });
  const state = preset && sources.solutionData ? bootState() : emptyState();
  Object.assign(state.tables, registrations.tables);
  const store = await new DataStore({ state }).init();
  const operationModes = operationLayers({ packs, setting: config.operations, profile: config.profileOperations });
  const modes = operationModes.effective({});
  const composed = await composeOrganizationHost({
    store,
    packs,
    overrides: () => modes,
    overrideSource: operationModes.source,
    runtime: settings,
    config,
    stateDirectory: null,
    projectRoot,
    diagnostic,
    env,
    surfaces: () => surfaces,
    inventory: () => sources.inventory ?? [],
    portalOperations: () => operationPortal,
    sources: {
      plugins: () => sources.metadata?.plugins,
      workflows: () => sources.workflows ?? new Map(),
      layers: () => sources.solutionData?.layers ?? [],
    },
  });
  let organization;
  try {
    await composed.loadExtensions();
    await composed.loadCanvas();
    // The organization modules install over the in-memory store as on a running host (no backend, no listener), so each
    // module's describe(api) reports the level the running host of this configuration reports.
    const input =
      config.dataverse && typeof config.dataverse === 'object' && !Array.isArray(config.dataverse)
        ? config.dataverse
        : {};
    organization = await composed.createOrganization({
      settings: dataverseSettings({ ...input, enabled: surfaces.dataverseApi }),
      change: (fn) => fn(),
      schema: () => sources.schema,
      metadataFields: (logical) => sources.metadata?.entities?.[logical]?.fields,
    });
    operationModes.check({
      setting: config.operations,
      operations: composed.operations,
      error: (message, status) => new DataError(message, status, 'InvalidOperationConfiguration'),
      diagnostic,
    });
  } catch (error) {
    await composed.close().catch(() => {});
    throw error;
  }
  const bindings = graphBindings({
    environmentVariables: config.environmentVariables,
    profile: deploymentProfile,
    connectors: composed.connectors,
    references: sources.solutionData?.connectionReferences,
  });
  // The boot mappings a running host starts its store with (standalone-runtime.mjs), so dashboard rows see the catalogue's tables.
  let graph;
  const sourceGraph = () => {
    if (graph === undefined) {
      const mappings = sources.solutionData ? { ...bootState().mappings, ...config.initial?.mappings } : null;
      graph = sources.scan ? buildSourceGraph({ ...sources, portal, bindings, mappings }) : null;
    }
    return graph;
  };
  return {
    runtime: settings,
    host,
    surfaces,
    bindings,
    // Built for the callers that read it: a step verdict needs none.
    get graph() {
      return sourceGraph();
    },
    canvas: composed.canvas,
    registry: composed.capabilities(),
    operations: composed.operations(),
    sourceFindings: composed.sourceFindings,
    providers: providerDescriptors(composed.providers),
    // The state of this description is empty, so the caller passes the `dataverse` section of the saved state.
    unsetSecrets: (dataverse) => unsetApplicationSecrets(organization.settings, dataverse),
    preflight: ({ scenario = null, strict = false, env = process.env, diagnostics = [] } = {}) =>
      composed.preflight({
        simulation,
        graph: sourceGraph(),
        portal,
        scenario,
        strict,
        env,
        diagnostics: [...(deploymentProfile?.diagnostics ?? []), ...registrations.diagnostics, ...diagnostics],
      }),
    close: () => composed.close(),
  };
}

/** Capability records of the configured storage, messaging, outbox, Power Fx and local-service providers. */
function providerRecords(providers) {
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

const ASYNC_STATES = ['ready', 'suspended', 'locked', 'completed'];
const tally = (items, keyOf) => {
  const result = {};
  for (const item of items) {
    const key = keyOf(item);
    result[key] = (result[key] ?? 0) + 1;
  }
  return result;
};
const portOf = (text) => {
  try {
    return text ? Number(new URL(text).port) || null : null;
  } catch {
    return null;
  }
};
const attempt = (fn, fallback) => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};

/**
 * The shared dashboard topology: Dataverse listener, organization core and modules, providers, connections,
 * web hook targets, local services, fixtures and apps, plus activity from cheap counters and single passes over the bus,
 * outbox, flow run and asyncoperation tables. Safe facts only: counts, names, levels, ports and hostnames. Each builder
 * below adds its nodes and edges to the shared graph and returns the facts `activity` needs.
 */
function organizationTopology(input) {
  const { store, runtime } = input;
  const nodes = [],
    edges = [],
    ids = new Set();
  const counters = store.counters?.snapshot() ?? {};
  const context = {
    ...input,
    nodes,
    clock: store.clock ?? systemClock,
    counters,
    node: (id, kind, label, status, detail = {}, extra = {}) => {
      if (ids.has(id)) return;
      ids.add(id);
      nodes.push({ id, kind, label, status, ...extra, detail });
    },
    edge: (from, to, kind, status, label = '') => edges.push({ from, to, kind, status, label }),
    rows: (name) => store.state?.tables?.[name] ?? [],
    count: (name) => counters[name] ?? 0,
  };
  hostNodes(context);
  const org = orgNodes(context),
    providers = providerNodes(context);
  externalNodes(context);
  moduleEdges(context);
  return {
    runtime: {
      kind: runtime?.kind ?? null,
      clock: clockKind(context.clock),
      storeRevision: store.revision,
    },
    nodes,
    edges,
    configuration: topologyConfiguration(context),
    activity: topologyActivity(context, { ...org, ...providers }),
  };
}

/** Dataverse Web API listener, TDS (it listens even when logins are refused) and managed identity (reveal-free). */
function hostNodes({ node, edge, organization, dataverse, managedIdentity }) {
  const tdsSetting = organization?.settings?.tds?.enabled;
  const tdsLogins = typeof tdsSetting === 'function' ? Boolean(tdsSetting()) : tdsSetting !== false;
  if (!dataverse) {
    node(
      'host:dataverse-api',
      'host',
      'Dataverse Web API',
      'disabled',
      { reason: 'The Dataverse HTTP API is not enabled for this runtime.' },
      { link: '#dataverse' },
    );
    return;
  }
  node(
    'client:api',
    'client',
    'Web API clients',
    'ready',
    { note: 'Applications that call the Web API through the local authority.' },
    { link: '#dataverse' },
  );
  node(
    'host:dataverse-api',
    'host',
    'Dataverse Web API',
    'listening',
    {
      origin: dataverse.origin,
      tlsOrigin: dataverse.tlsOrigin ?? null,
      managedIdentity: { enabled: Boolean(managedIdentity) },
    },
    { link: '#dataverse' },
  );
  const tdsState = dataverse.tdsPort == null || !tdsLogins ? 'disabled' : 'listening';
  node(
    'host:tds',
    'host',
    'TDS endpoint',
    tdsState,
    { port: dataverse.tdsPort ?? null, loginsAccepted: dataverse.tdsPort != null && tdsLogins },
    { link: '#dataverse' },
  );
  edge('client:api', 'host:dataverse-api', 'http', 'listening', 'Web API');
  if (dataverse.tdsPort != null) edge('client:api', 'host:tds', 'http', tdsLogins ? 'listening' : 'disabled', 'TDS');
  if (dataverse.tdsPort != null)
    edge('host:tds', 'org:store', 'process', tdsLogins ? 'ready' : 'disabled', 'records as the caller');
  edge('host:dataverse-api', 'org:store', 'process', 'ready', 'records');
}

// Parts with no connection at runtime, and why (the map shows them unconnected on purpose).
const STARTUP_ONLY = Object.freeze({
  'dataverse-addon-handlers': 'Wires pack message handlers in at startup; nothing calls it while the runtime runs.',
  'dataverse-plugin-registration-solution':
    'Seeds plug-in registrations from the Solutions at startup and refresh; nothing calls it while the runtime runs.',
});
const UNCALLED_FIXTURES = Object.freeze({
  aiBuilder: 'Registered, but nothing calls it: AI Builder messages are answered by pack handlers.',
  copilot: 'Registered, but nothing calls it: Copilot Studio messages are answered by pack handlers.',
  powerBi: 'Called only by the powerbi Liquid tag of a Power Pages site.',
});

/** Organization core: the store, the fixed pipeline nodes and every installed organization module. */
function orgNodes({
  node,
  edge,
  nodes,
  rows,
  count,
  store,
  clock,
  organization,
  registry,
  pluginSteps,
  operations,
  dataverse: _dataverse,
}) {
  addOrganizationStorePluginNodes({ node, count, store, clock, organization, pluginSteps });
  const activity = addOrganizationOperationNodes({ node, rows, store, organization, operations });
  const { flows, runs, overdueWaits, jobs, asyncRows } = activity;
  addOrganizationEdgesAndModules({ edge, node, registry }, flows);
  addOrganizationSecurityNodes({ node, edge, nodes, rows, store, organization });
  return { runs, overdueWaits, jobs, asyncRows };
}

function addOrganizationStorePluginNodes({ node, count, store, clock, organization, pluginSteps }) {
  node(
    'org:store',
    'org',
    'Organization store',
    organization ? 'ready' : 'declared',
    {
      revision: store.revision,
      tables: Object.keys(store.state?.tables ?? {}).length,
      clock: clockKind(clock),
    },
    { link: '#capabilities' },
  );
  const steps = pluginSteps.filter((item) => item.kind === 'plugin-step');
  const executable = steps.filter((item) => !['placeholder', 'disabled'].includes(item.mode) && !item.unsupported);
  let pluginsState = 'placeholder';
  if (!steps.length) pluginsState = 'disabled';
  else if (executable.length) pluginsState = 'ready';
  node(
    'org:plugins',
    'org',
    'Plug-in steps',
    pluginsState,
    {
      steps: steps.length,
      byMode: tally(steps, (item) => item.mode),
      executions: count('plugins.executions'),
      failures: count('plugins.failures'),
    },
    { link: '#operations' },
  );
}

function addOrganizationOperationNodes({ node, rows, store, organization, operations }) {
  const classic = rows('workflow').filter((row) => Number(row.category) === 0 && Number(row.type ?? 1) === 1);
  node(
    'org:workflows',
    'org',
    'Classic workflows',
    classic.length ? 'ready' : 'disabled',
    { definitions: classic.length, activated: classic.filter((row) => Number(row.statecode) === 1).length },
    { link: '#operations' },
  );
  const flows = operations.filter((item) => item.kind === 'cloud-flow');
  const runs = tally(rows('flowrun'), (row) => row.status ?? 'Unknown');
  const overdueWaits = attempt(() => organization?.api?.flowRuns?.waits({ state: 'overdue' }).length ?? 0, 0);
  let flowsState = 'placeholder';
  if (!flows.length) flowsState = 'disabled';
  else if (flows.some((item) => item.mode !== 'placeholder')) flowsState = 'ready';
  node(
    'org:flows',
    'org',
    'Cloud flows',
    flowsState,
    { flows: flows.length, byMode: tally(flows, (item) => item.mode), runs },
    { link: '#flows' },
  );
  const scheduler = attempt(() => store.scheduler?.status?.() ?? null, null);
  const asyncRows = rows('asyncoperation');
  const poisoned = asyncRows.filter((row) => Number(row.statecode) === 3 && Number(row.statuscode) === 31).length;
  const jobs = {
    pending: attempt(() => store.committedJobs?.pending?.() ?? 0, 0),
    scheduled: scheduler?.scheduled ?? 0,
    running: scheduler?.running ?? 0,
    failures: store.committedJobErrors?.length ?? 0,
    poisoned,
  };
  node(
    'org:jobs',
    'org',
    'Background jobs',
    store.committedJobs || scheduler ? 'ready' : 'declared',
    {
      ...jobs,
      scheduler: scheduler && {
        manual: scheduler.manual,
        closed: scheduler.closed,
        executed: scheduler.executed,
        faults: scheduler.faults,
        failures: scheduler.failures,
      },
      recentErrors: (store.committedJobErrors ?? []).slice(-5).map(({ kind, code }) => ({ kind, code })),
    },
    { link: '#flows' },
  );
  // The trace store of this host (docs/design/tracing.md): its level and persistence, linking to the trace view. What it
  // retains changes with every traced request, so those counters are activity.trace (topology()), not node detail.
  const trace = store.traces ? attempt(() => store.traces.status(), null) : null;
  if (trace)
    node(
      'org:trace',
      'org',
      'Tracing',
      trace.enabled ? 'ready' : 'disabled',
      {
        level: trace.level,
        persist: trace.persist?.enabled ?? false,
        persistError: trace.persist?.lastError ?? null,
      },
      { link: '#activity' },
    );
  return { runs, overdueWaits, jobs, asyncRows, flows };
}

function addOrganizationEdgesAndModules({ edge, node, registry }, flows) {
  edge('org:store', 'org:plugins', 'process', 'ready', 'pipeline');
  edge('org:plugins', 'org:store', 'process', 'ready', 'SDK calls');
  edge('org:plugins', 'org:jobs', 'process', 'ready', 'async steps');
  edge('org:jobs', 'org:flows', 'process', flows.length ? 'ready' : 'disabled', 'row triggers');
  // Classic workflows (dataverse-workflows.mjs): real-time ones run in the save hook, background ones as committed jobs.
  edge('org:store', 'org:workflows', 'process', 'ready', 'runs on save');
  edge('org:workflows', 'org:jobs', 'process', 'ready', 'background');
  for (const record of registry.list({ kind: 'organization-module' }))
    node(
      `org:${record.name}`,
      'org-module',
      record.name,
      record.level === 'inventory' ? 'placeholder' : 'ready',
      {
        stateOwner: record.stateOwner ?? null,
        operations: record.operations?.length ?? 0,
        ...(STARTUP_ONLY[record.name] ? { note: STARTUP_ONLY[record.name] } : {}),
      },
      { level: record.level, link: '#capabilities' },
    );
}

function addOrganizationSecurityNodes({ node, edge, nodes, rows, store, organization }) {
  // Security: every record read and write checks the caller's roles and row access (dataverse-security.mjs principals) and
  // column security (dataverse-fls.mjs); audited tables write audit rows while the organization has auditing turned on.
  const has = (id) => nodes.some((item) => item.id === id),
    audited = organizationSetting(store, 'IsAuditEnabled');
  const auditing = (audited && typeof audited === 'object' ? audited.Value : audited) === true;
  node(
    'org:security',
    'org',
    'Security roles',
    organization ? 'ready' : 'declared',
    { roles: rows('role').length, users: rows('systemuser').length, teams: rows('team').length },
    { link: '#dataverse' },
  );
  edge('org:store', 'org:security', 'process', 'ready', 'access checks');
  if (has('org:dataverse-fls')) edge('org:store', 'org:dataverse-fls', 'process', 'ready', 'column security');
  if (has('org:dataverse-audit'))
    edge(
      'org:store',
      'org:dataverse-audit',
      'process',
      auditing ? 'ready' : 'disabled',
      auditing ? 'audit rows' : 'auditing off',
    );
}

/** Storage routes, the message bus (one pass over its table) and the outbox. Storage counts are writes since start. */
function providerNodes({ node, edge, rows, count, clock, providers, store, config = {} }) {
  const storage = attempt(() => providers.storage?.describe?.() ?? null, null);
  const storageActivity = (storage?.providers ?? []).map((entry) => ({
    id: entry.id,
    writes: count(`storage.${entry.id}.writes`),
    deletes: count(`storage.${entry.id}.deletes`),
    bytesWritten: count(`storage.${entry.id}.bytesWritten`),
  }));
  addStorageTopology(storage, storageActivity, node, edge);
  const messages = messageTopology(rows, clock, providers, config, node, edge);
  const outboxStates = tally(rows(OUTBOX_TABLE), (row) => row.state ?? 'unknown');
  const outbox = {
    queued: outboxStates.queued ?? 0,
    delivered: outboxStates.delivered ?? 0,
    failed: outboxStates.failed ?? 0,
    pendingDeletes: store.state?.simulator?.outboxPendingDeletes?.length ?? 0,
  };
  if (providers.outbox) {
    node('provider:outbox', 'provider', 'Outbox', 'ready', outbox, {
      level: providers.outbox.descriptor?.level,
      link: '#services',
    });
  }
  return { storageActivity, messages, outbox };
}

function addStorageTopology(storage, storageActivity, node, edge) {
  if (!storage) return;
  node(
    'provider:storage',
    'provider',
    'Storage',
    storage.providers.some((entry) => entry.ready) ? 'ready' : 'declared',
    {
      providers: storage.providers.map(({ id, kind, level, ready, routes }) => ({
        id,
        kind,
        level: level ?? null,
        ready,
        routes,
        ...storageActivity.find((item) => item.id === id),
      })),
    },
    { link: '#services' },
  );
  for (const [route, target] of Object.entries(storage.routes ?? {})) {
    const entry = storage.providers.find((item) => item.id === target);
    const ready =
      target === 'export' ||
      (entry?.ready && (entry.kind !== 'azurite' || (entry.level === 'behaviour' && entry.health?.ready !== false)));
    let routeState = 'missing';
    if (ready) routeState = 'ready';
    else if (entry) routeState = 'declared';
    node(
      `provider:storage-route:${route}`,
      'provider',
      route,
      routeState,
      { provider: target, kind: target === 'export' ? 'export' : (entry?.kind ?? null) },
      { link: '#services' },
    );
    edge('provider:storage', `provider:storage-route:${route}`, 'storage', ready ? 'ready' : 'declared', target);
  }
  addAzuriteTopology(storage, node, edge);
}

function addAzuriteTopology(storage, node, edge) {
  // Core Blob REST transport (storage-azurite.mjs): level behaviour with a usable connection string, contract (declared only) without.
  // Status from each provider's health() (last request or preflight): ready, error (endpoint failed or refused the key),
  // missing (no usable connection string) or declared (not contacted yet); the reasons go in the detail.
  const azurite = storage.providers.filter((entry) => entry.kind === 'azurite');
  if (!azurite.length) return;
  const states = azurite.map((entry) => ({
    id: entry.id,
    ready: entry.health?.ready ?? null,
    reason: entry.health?.reason ?? null,
  }));
  let status = 'declared';
  if (states.some((state) => state.ready === false)) {
    status = azurite.some((entry) => entry.level !== 'behaviour') ? 'missing' : 'error';
  } else if (states.every((state) => state.ready === true)) status = 'ready';
  node(
    'external:azurite',
    'external',
    'Azurite',
    status,
    { providers: states.map((state) => state.id), health: states },
    { link: '#services' },
  );
  const used = Object.entries(storage.routes ?? {}).filter(([, target]) => azurite.some((item) => item.id === target));
  for (const [route, target] of used) {
    const entry = azurite.find((item) => item.id === target);
    edge(
      `provider:storage-route:${route}`,
      'external:azurite',
      'storage',
      entry.level === 'behaviour' ? status : 'missing',
      entry.level === 'behaviour' ? 'Blob REST' : 'no connection string',
    );
  }
  if (!used.length) edge('provider:storage', 'external:azurite', 'storage', 'declared', 'configured, no route uses it');
}

function entityStats(messageStats, entity) {
  if (!messageStats.has(entity)) messageStats.set(entity, { active: 0, locked: 0, scheduled: 0, deadLettered: 0 });
  return messageStats.get(entity);
}

function messageTopology(rows, clock, providers, config, node, edge) {
  // The local bus finds a declared entity whatever the case of the name that leads to it.
  const nameOf = providers.messaging?.bus?.nameOf ?? String;
  const at = clock.now(),
    // A Map: an entity can carry any name, `__proto__` included.
    messageStats = new Map(),
    messages = { active: 0, locked: 0, scheduled: 0, deadLettered: 0, entities: 0 };
  for (const row of rows(QUEUE_MESSAGE_TABLE)) {
    const entity = String(row.entity ?? ''),
      dead = entity.endsWith(DEAD_LETTER_SUFFIX);
    let state = 'active';
    if (dead) state = 'deadLettered';
    else if (row.locktoken != null && row.lockeduntil > at) state = 'locked';
    else if (row.deferred) state = 'deferred';
    else if (row.visibleat > at) state = 'scheduled';
    const stats = entityStats(messageStats, nameOf(dead ? entity.slice(0, -DEAD_LETTER_SUFFIX.length) : entity));
    stats[state] = (stats[state] ?? 0) + 1;
    messages[state] = (messages[state] ?? 0) + 1;
  }
  addMessagingTopology(providers, config, { messageStats, nameOf }, node, edge);
  messages.entities = messageStats.size;
  return messages;
}

function addMessagingTopology(providers, config, { messageStats, nameOf }, node, edge) {
  if (!providers.messaging) return;
  const descriptor = providers.messaging.bus?.descriptor ?? { id: 'local' };
  const endpoints = providers.messaging.settings?.endpoints ?? {};
  node(
    'provider:messaging',
    'provider',
    'Message bus',
    'ready',
    { id: descriptor.id ?? null, kind: descriptor.kind ?? null, endpoints: Object.keys(endpoints).length },
    { level: descriptor.level, link: '#services' },
  );
  for (const target of new Set(Object.values(endpoints).map(String))) {
    const entity = target.slice(target.indexOf('/') + 1);
    node(
      `provider:messaging-endpoint:${entity}`,
      'provider',
      entity,
      'ready',
      { provider: target.slice(0, target.indexOf('/')), ...entityStats(messageStats, nameOf(entity)) },
      { link: '#services' },
    );
    edge('provider:messaging', `provider:messaging-endpoint:${entity}`, 'bus', 'ready', entity);
  }
  if (Object.keys(endpoints).length) edge('org:plugins', 'provider:messaging', 'bus', 'ready', 'service endpoints');
  if (
    descriptor.kind === 'servicebus-emulator' ||
    Object.values(providers.messaging.settings?.providers ?? config.providers?.messaging ?? {}).some(
      (entry) => entry?.kind === 'servicebus-emulator',
    )
  ) {
    node('external:servicebus-emulator', 'external', 'Service Bus emulator', 'declared', {}, { link: '#services' });
    edge('provider:messaging', 'external:servicebus-emulator', 'bus', 'declared', 'AMQP');
  }
}

/**
 * Web hook targets (one node per hostname; listening only when the delivery rule isWebhookUrl contacts it), connectors and
 * connections (id, provider, principal kind; never settings), secrets (count only), local services, fixtures, Power Fx and apps.
 */
function externalNodes({
  node,
  edge,
  nodes,
  rows,
  config,
  providers,
  inventory,
  codeApps,
  operations,
  dataverse,
  canvasEnabled = true,
}) {
  const context = { node, edge, nodes, rows, config, providers, operations };
  addWebhookNodes(context);
  addConnectorNodes(context);
  addConnectionNodes(context);
  addSecretNodes(providers, node, edge);
  addLocalServiceNodes(providers, config, nodes, node, edge);
  addFixtureNodes(providers, node);
  const powerFx = attempt(() => providers.powerFx?.describe?.() ?? null, null);
  if (powerFx) addPowerFxNode(powerFx, node);
  addAppNodes({ inventory, codeApps, canvasEnabled, config, dataverse, powerFx, node, edge });
}

function addSecretNodes(providers, node, edge) {
  node(
    'provider:secrets',
    'provider',
    'Secret references',
    providers.secrets ? 'ready' : 'disabled',
    { keys: providers.secrets ? attempt(() => providers.secrets.keys().length, 0) : 0 },
    { link: '#environment' },
  );
  edge('org:flows', 'provider:secrets', 'reads', 'ready', 'secret parameters');
  if (providers.secrets) {
    node(
      'external:keyvault',
      'external',
      'Key Vault',
      'placeholder',
      { note: 'References resolve locally; no vault is contacted.' },
      { link: '#environment' },
    );
    edge('provider:secrets', 'external:keyvault', 'reads', 'placeholder', 'not contacted');
  }
}

function addLocalServiceNodes(providers, config, nodes, node, edge) {
  for (const record of attempt(() => providers.localServices?.describe?.() ?? [], [])) {
    const id = record.name.slice('local-service:'.length);
    node(
      `provider:local-service:${id}`,
      'provider',
      id,
      'declared',
      { service: record.service ?? null, required: record.required ?? false },
      { level: record.level, link: '#services' },
    );
    edge('host:admin', `provider:local-service:${id}`, 'http', 'declared', 'preflight probe');
    const external = localServiceTarget(record, id, config, nodes);
    if (!external) continue;
    if (external[1]) node(external[0], 'external', external[1], 'declared', {}, { link: '#services' });
    edge(
      `provider:local-service:${id}`,
      external[0],
      record.service === 'service-bus' ? 'bus' : 'http',
      'declared',
      'health probe',
    );
  }
}

function localServiceTarget(record, id, config, nodes) {
  if (record.service === 'service-bus') return ['external:servicebus-emulator', 'Service Bus emulator'];
  if (record.service === 'azure-storage') return ['external:azurite', 'Azurite'];
  if (nodes.some((item) => item.id === `external:webhook:${hostnameOf(config.localServices?.[id]?.baseUrl)}`))
    return [`external:webhook:${hostnameOf(config.localServices[id].baseUrl)}`];
  return null;
}

function addFixtureNodes(providers, node) {
  for (const record of attempt(() => providers.serviceFixtures?.describe?.() ?? [], [])) {
    const service = record.name.replace(/^service:/, ''),
      levels = tally(record.operations ?? [], (item) => item.level);
    node(
      `provider:service-fixture:${service}`,
      'provider',
      service,
      levels.behaviour || levels.fixture ? 'ready' : 'disabled',
      { operations: levels, ...(UNCALLED_FIXTURES[service] ? { note: UNCALLED_FIXTURES[service] } : {}) },
      { link: '#services' },
    );
  }
}

function addPowerFxNode(powerFx, node) {
  node(
    'provider:powerfx',
    'provider',
    'Power Fx',
    'ready',
    { name: powerFx.name ?? null },
    { level: powerFx.level, link: '#services' },
  );
}

function addAppNodes({ inventory, codeApps, canvasEnabled, config, dataverse, powerFx, node, edge }) {
  const canvas = inventory.filter((record) => record.component === 'canvasapp');
  node(
    'app:canvas',
    'app',
    'Canvas apps',
    canvas.length && canvasEnabled ? 'ready' : 'disabled',
    { apps: canvas.length, enabled: canvasEnabled },
    { level: 'inventory', link: '#capabilities' },
  );
  node(
    'app:code',
    'app',
    'Code apps',
    codeApps.length ? 'ready' : 'disabled',
    { apps: codeApps.length },
    { level: 'contract', link: '#capabilities' },
  );
  addCanvasAppEdges(canvas, canvasEnabled, config, powerFx, edge);
  addCodeAppEdges(codeApps, config, dataverse, edge);
}

function addCanvasAppEdges(canvas, canvasEnabled, config, powerFx, edge) {
  const bound = (names) => [...new Set(names)].filter((name) => Object.hasOwn(config.connections ?? {}, name));
  const on = canvas.length && canvasEnabled ? 'ready' : 'disabled',
    needs = (component) =>
      !canvas.length ||
      canvas.some((record) => (record.dependencies ?? []).some((item) => item.component === component));
  edge('client:staff', 'app:canvas', 'http', on, 'staff session');
  if (needs('table')) edge('app:canvas', 'org:store', 'process', on, 'records as the user');
  if (powerFx) edge('app:canvas', 'provider:powerfx', 'process', on, 'formulas');
  if (needs('connector')) edge('app:canvas', 'provider:connectors', 'process', on, 'connector calls');
  for (const id of bound(canvas.flatMap((record) => (record.canvas?.dataSources ?? []).map((item) => item.name))))
    edge('app:canvas', `connection:${id}`, 'reads', on, 'data source');
}

function addCodeAppEdges(codeApps, config, dataverse, edge) {
  const bound = (names) => [...new Set(names)].filter((name) => Object.hasOwn(config.connections ?? {}, name));
  const references = codeApps.flatMap((app) => app.connectionReferences ?? []),
    code = codeApps.length ? 'ready' : 'disabled';
  edge('client:staff', 'app:code', 'http', code, 'staff session');
  edge('app:code', 'org:store', 'process', code, 'records as the user');
  edge(
    'app:code',
    'host:dataverse-api',
    'http',
    codeApps.length && dataverse ? 'ready' : 'disabled',
    dataverse ? 'tokens' : 'tokens need the Web API',
  );
  if (references.length || !codeApps.length)
    edge('app:code', 'provider:connectors', 'process', code, 'connector calls');
  for (const key of bound(references.map((item) => item.key)))
    edge('app:code', `connection:${key}`, 'reads', code, 'connection reference');
}

function addWebhookNodes({ rows, nodes, node, edge, config }) {
  const webhooks = rows('serviceendpoint')
    .filter((row) => Number(row.contract) === 8)
    .map((row) => ({ name: row.name ?? null, host: hostnameOf(row.url), loopback: isWebhookUrl(config, row.url) }));
  if (webhooks.length) Object.assign(nodes.find((item) => item.id === 'org:plugins').detail, { webhooks });
  for (const host of new Set(webhooks.map((item) => item.host).filter(Boolean))) {
    const targets = webhooks.filter((item) => item.host === host),
      loopback = targets.some((item) => item.loopback);
    node(
      `external:webhook:${host}`,
      'external',
      host,
      loopback ? 'listening' : 'declared',
      { endpoints: targets.length, loopback },
      { link: '#flows' },
    );
    edge(
      'org:plugins',
      `external:webhook:${host}`,
      'webhook',
      loopback ? 'listening' : 'declared',
      loopback ? 'web hook' : 'not contacted',
    );
  }
}

function addConnectorNodes({ providers, operations, node, edge }) {
  const connectorProviders = attempt(() => providers.connectors?.providers?.() ?? [], []);
  node(
    'provider:connectors',
    'provider',
    'Connectors',
    connectorProviders.length ? 'ready' : 'disabled',
    {
      providers: connectorProviders.map((item) => ({
        id: item.id,
        level: item.level ?? null,
        operations: Array.isArray(item.operations) ? item.operations.length : (item.operations ?? 0),
      })),
    },
    { link: '#services' },
  );
  edge(
    'org:flows',
    'provider:connectors',
    'process',
    operations.some((item) => item.kind === 'cloud-flow') ? 'ready' : 'disabled',
    'actions',
  );
  edge('provider:connectors', 'org:store', 'process', 'ready', 'Dataverse connector');
  if (providers.messaging) edge('provider:connectors', 'provider:messaging', 'bus', 'ready', 'Service Bus connector');
}

function addConnectionNodes({ config, node, edge }) {
  for (const [id, connection] of Object.entries(config.connections ?? {})) {
    let principal = 'inline';
    if (connection?.principal == null) principal = 'none';
    else if (typeof connection.principal === 'string') principal = 'named';
    node(
      `connection:${id}`,
      'connection',
      id,
      'declared',
      { provider: connection?.provider ?? null, connector: connection?.connector ?? null, principal },
      { link: '#services' },
    );
    edge('provider:connectors', `connection:${id}`, 'reads', 'declared', connection?.provider ?? '');
    const targets = new Set(
      Object.values(connection?.settings?.rewrites ?? {})
        .map(originOf)
        .filter(Boolean),
    );
    for (const [service, settings] of Object.entries(config.localServices ?? {}))
      if (targets.has(originOf(settings?.baseUrl ?? settings?.blob)))
        edge(`connection:${id}`, `provider:local-service:${service}`, 'http', 'declared', 'rewritten URL');
  }
}

// What each organization module is reached from and what it calls, traced to its module: `store` hooks run inside the
// records layer on save or query (recordHooks), `api` messages and routes are dispatched by the Web API host itself
// (dataverse-api.mjs operationCall and addRoute, not records.handle), and `jobs` is api.systemJob or the store scheduler.
// [from, to, label]; short names: store, api, jobs, admin, powerfx, secrets, outbox, flows, plugins, messaging, route:<name>;
// anything else is a module name (org:<name>). An edge is drawn only when both ends exist.
const MODULE_EDGES = Object.freeze([
  ['store', 'dataverse-standard', 'defaults on create'],
  ['store', 'dataverse-predefined', 'saved and user views'],
  ['api', 'dataverse-predefined', 'Web API message'],
  ['api', 'dataverse-activitypointer', 'activity view'],
  ['api', 'activity-messages', 'Web API message'],
  ['activity-messages', 'outbox', 'SendEmail'],
  ['api', 'record-messages', 'Web API message'],
  ['record-messages', 'dataverse-rollup', 'CalculateRollupField'],
  ['record-messages', 'dataverse-state-transitions', 'IsValidStateTransition'],
  ['api', 'dataverse-files', 'file upload'],
  ['store', 'dataverse-files', 'runs on save'],
  ['store', 'dataverse-storage-routing', 'files and notes'],
  ['dataverse-storage-routing', 'route:dataverseFiles', 'file columns'],
  ['dataverse-storage-routing', 'route:annotations', 'note bodies'],
  ['sharepoint-documents', 'route:sharepointDocuments', 'documents'],
  ['store', 'dataverse-elastic', 'table rules'],
  ['api', 'dataverse-elastic', 'Web API message'],
  ['api', 'dataverse-search', 'search'],
  ['store', 'dataverse-virtual-providers', 'virtual rows'],
  ['store', 'dataverse-data-messages', 'recycle bin'],
  ['api', 'dataverse-data-messages', 'Web API message'],
  ['dataverse-data-messages', 'jobs', 'imports'],
  ['api', 'dataverse-misc-messages', 'Web API message'],
  ['store', 'dataverse-misc-messages', 'virtual entity events'],
  ['store', 'dataverse-currency', 'runs on save'],
  ['store', 'dataverse-hierarchy', 'hierarchy queries'],
  ['api', 'dataverse-fls', 'Web API message'],
  ['api', 'dataverse-audit', 'change history'],
  ['store', 'dataverse-security-messages', 'runs on save'],
  ['api', 'dataverse-security-messages', 'sharing messages'],
  ['api', 'dataverse-security-messages2', 'team messages'],
  ['dataverse-security-messages2', 'jobs', 'background'],
  ['api', 'dataverse-customapi', 'custom API'],
  ['store', 'dataverse-customapi', 'low-code plug-ins'],
  ['dataverse-customapi', 'powerfx', 'Power Fx functions'],
  ['dataverse-customapi', 'plugins', 'plug-in type'],
  ['store', 'dataverse-business-rules', 'runs on save'],
  ['store', 'dataverse-calculated', 'runs on save'],
  ['store', 'dataverse-formula', 'runs on save'],
  ['dataverse-formula', 'powerfx', 'formula columns'],
  ['store', 'dataverse-rollup', 'runs on save'],
  ['dataverse-rollup', 'jobs', 'hourly recalculation'],
  ['store', 'dataverse-cascade', 'cascades'],
  ['store', 'dataverse-bpf', 'process instances'],
  ['store', 'dataverse-state-transitions', 'runs on save'],
  ['store', 'dataverse-duplicates', 'runs on save'],
  ['api', 'dataverse-duplicates', 'Web API message'],
  ['dataverse-duplicates', 'jobs', 'bulk detection'],
  ['store', 'dataverse-plugin-registration', 'checks registrations'],
  ['api', 'dataverse-plugin-registration', 'Web API message'],
  ['dataverse-plugin-registration', 'messaging', 'endpoint check'],
  ['api', 'dataverse-workflows', 'ExecuteWorkflow'],
  ['dataverse-workflows', 'flows', 'run flow'],
  ['api', 'dataverse-addon-ai', 'Web API message'],
  ['api', 'dataverse-addon-pva', 'Web API message'],
  ['api', 'dataverse-addon-d365', 'Web API message'],
  ['dataverse-addon-d365', 'jobs', 'bulk mail'],
  ['dataverse-addon-d365', 'activity-messages', 'SendEmail per recipient'],
  ['api', 'dataverse-addon-flows', 'Web API message'],
  ['dataverse-addon-flows', 'flow-runs', 'cancel runs'],
  ['store', 'flow-triggers', 'row changes'],
  ['flow-triggers', 'jobs', 'queued triggers'],
  ['flow-triggers', 'connectors', 'connector triggers'],
  ['flow-triggers', 'flows', 'starts'],
  ['admin', 'flow-triggers', 'HTTP trigger'],
  ['flows', 'flow-runs', 'run history'],
  ['flow-runs', 'jobs', 'wait timers'],
  ['admin', 'flow-runs', 'runs and waits'],
  ['api', 'dataverse-async', 'Web API message'],
  ['store', 'dataverse-async', 'job rules'],
  ['dataverse-async', 'jobs', 'system jobs'],
  ['api', 'dataverse-addon-workqueues', 'Web API message'],
  ['api', 'dataverse-calendar-messages', 'Web API message'],
  ['api', 'dataverse-solutions', 'Web API message'],
  ['dataverse-solutions', 'jobs', 'import'],
  ['api', 'dataverse-metadata-tables', 'metadata changes'],
  ['dataverse-metadata-tables', 'jobs', 'key index'],
  ['api', 'dataverse-metadata-relationships', 'metadata changes'],
  ['api', 'dataverse-metadata-messages', 'Web API message'],
  ['dataverse-metadata-messages', 'jobs', 'background'],
  ['api', 'dataverse-customization-messages', 'Web API message'],
  ['api', 'dataverse-org-messages', 'Web API message'],
  ['dataverse-org-messages', 'secrets', 'secret environment variables'],
  ['dataverse-org-messages', 'powerfx', 'ExecuteFxExpression'],
  ['api', 'dataverse-app-messages', 'Web API message'],
  ['api', 'dataverse-addon-git', 'Web API message'],
  ['dataverse-addon-git', 'jobs', 'background'],
  ['api', 'dataverse-addon-featurecontrol', 'Web API message'],
  ['api', 'usersettings', 'user settings'],
  // Administration (runtime-admin.mjs, sim-messaging-routes.mjs) and setup (lense/setup/server.mjs relays its status views).
  ['admin', 'store', 'records and state'],
  ['admin', 'outbox', 'outbox'],
  ['admin', 'messaging', 'queue messages'],
  ['setup', 'admin', 'reads status'],
  ['admin', 'connectors', 'connection sign-in and approvals'],
  ['admin', 'webapi-listener', 'request log'],
  ['outbox', 'route:annotations', 'email attachments'],
]);
const SHORT = Object.freeze({
  store: 'org:store',
  api: 'host:dataverse-api',
  'webapi-listener': 'host:dataverse-api',
  connectors: 'provider:connectors',
  jobs: 'org:jobs',
  admin: 'host:admin',
  setup: 'host:setup',
  powerfx: 'provider:powerfx',
  secrets: 'provider:secrets',
  outbox: 'provider:outbox',
  flows: 'org:flows',
  plugins: 'org:plugins',
  messaging: 'provider:messaging',
});
const moduleId = (name) =>
  SHORT[name] ?? (name.startsWith('route:') ? `provider:storage-route:${name.slice(6)}` : `org:${name}`);
function moduleEdges({ edge, nodes, dataverse }) {
  const ids = new Set(nodes.map((item) => item.id));
  // Web API messages run in every Web API handler (dataverse-model-driven.mjs builds one over the same registry): from the
  // listener when it runs, else from the model-driven apps' in-app Web API.
  const messages = dataverse ? 'host:dataverse-api' : 'host:model-driven';
  for (const [from, to, label] of MODULE_EDGES) {
    const a = from === 'api' ? messages : moduleId(from),
      b = moduleId(to);
    // Host nodes (administration, setup) are added by the host; the dashboard route drops edges whose ends are absent.
    if ((ids.has(a) || a.startsWith('host:')) && (ids.has(b) || b.startsWith('host:')))
      edge(a, b, 'process', 'ready', label);
  }
  // TriggerServiceEndpointCheck posts to loopback web hooks (dataverse-plugin-registration.mjs).
  for (const hook of nodes)
    if (
      hook.id.startsWith('external:webhook:') &&
      hook.status === 'listening' &&
      ids.has('org:dataverse-plugin-registration')
    )
      edge('org:dataverse-plugin-registration', hook.id, 'webhook', 'listening', 'endpoint check');
}

/**
 * Configuration summary: pack ids with their module directory relative to the project root, Solution layers and the
 * Dataverse listener ports. The host adds settingsKeys (names only) and its own ports.
 */
function topologyConfiguration({ packs, layers, projectRoot, dataverse }) {
  return {
    packs: packs.map((pack) => {
      const directory = packDirectory(pack);
      return {
        id: pack.id,
        module:
          directory && projectRoot ? path.relative(projectRoot, directory).split(path.sep).join('/') || '.' : null,
      };
    }),
    solutionLayers: layers.map((layer) => ({
      solution:
        typeof layer.solution === 'string' ? layer.solution : (layer.name ?? layer.solution?.uniqueName ?? null),
      version: layer.version ?? layer.solution?.version ?? null,
      type: layer.type ?? null,
    })),
    ports: {
      dataverseApi: portOf(dataverse?.origin),
      dataverseTls: portOf(dataverse?.tlsOrigin),
      tds: dataverse?.tdsPort ?? null,
    },
  };
}

/** Activity: counters since start plus the table passes the builders made. dataverseRequests counts data-plane requests only. */
function topologyActivity(
  { count, counters, dataverse },
  { runs, overdueWaits, jobs, asyncRows, storageActivity, messages, outbox },
) {
  return {
    dataverseRequests: {
      total: count('dataverseRequests'),
      failed: count('dataverseRequests.failed'),
      other: count('dataverseRequests.other'),
      recent: dataverse
        ? dataverse
            .requests()
            .slice(-20)
            .map(({ at, method, path: route, status, ms }) => ({
              at: typeof at === 'number' ? new Date(at).toISOString() : (at ?? null),
              method,
              path: route,
              status,
              ms,
            }))
        : [],
    },
    plugins: { executions: count('plugins.executions'), failures: count('plugins.failures') },
    flows: {
      running: runs.Running ?? 0,
      succeeded: runs.Succeeded ?? 0,
      failed: (runs.Failed ?? 0) + (runs.TimedOut ?? 0),
      cancelled: runs.Cancelled ?? 0,
      waiting: runs.Waiting ?? 0,
      overdueWaits,
    },
    jobs,
    asyncOperations: { byState: tally(asyncRows, (row) => ASYNC_STATES[Number(row.statecode)] ?? 'unknown') },
    messages,
    outbox,
    webhooks: {
      delivered: count('webhooks.delivered'),
      failed: count('webhooks.failed'),
      notContacted: count('webhooks.notContacted'),
    },
    storage: { byProvider: storageActivity },
    counters,
  };
}
