// Dashboard state for one organization. Only committed reads may populate the shared snapshot.
import path from 'node:path';
import { QUEUE_MESSAGE_TABLE, DEAD_LETTER_SUFFIX } from './service-state.mjs';
import { OUTBOX_TABLE } from './organization-tables.mjs';
import { organizationSetting } from './platform-settings.mjs';
import { isComputerClock, systemClock } from './runtime-clock.mjs';
import { packDirectory } from './pack-data-files.mjs';
import { hostnameOf, isWebhookUrl } from './dataverse-webhooks.mjs';
import { possibleModes } from './operation-keys.mjs';

const originOf = (text) => {
  try {
    return text ? new URL(String(text)).origin : null;
  } catch {
    return null;
  }
};

// The dashboard's word for a clock.
function clockKind(clock) {
  if (!isComputerClock(clock)) return 'fixed';
  if (clock.frozen) return 'frozen';
  return clock.moved ? 'moved' : 'system';
}

/** The dashboard's graph and counts, refreshed on writes, configuration changes and a five-second time bucket. */
export function createTopologyReader({ store, version, read }) {
  let memo;
  return () => {
    const key = [
      store.revision,
      store.clock?.version ?? 0,
      store.counters?.tick ?? 0,
      ...version(),
      Math.floor((store.clock ?? systemClock).now() / 5000),
    ];
    const isolated = store.isolatedCount && store.inTransaction() && !store.readsCommitted();
    let snapshot = memo;
    if (isolated || !snapshot || key.some((part, index) => part !== snapshot.key[index])) {
      snapshot = { key, value: organizationTopology({ store, ...read() }) };
      if (!isolated) memo = snapshot;
    }
    const value = structuredClone(snapshot.value);
    // Every traced request moves the trace counters without a store write or counter tick, so they are read per call.
    const trace = store.traces ? attempt(() => store.traces.status(), null) : null;
    if (trace) {
      const { retained, spans, running, dropped, droppedSpans, latestSequence } = trace;
      value.activity.trace = { retained, spans, running, dropped, droppedSpans, latestSequence };
    }
    return value;
  };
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
  const executable = steps.filter(
    (item) => possibleModes(item).some((mode) => !['placeholder', 'disabled'].includes(mode)) && !item.unsupported,
  );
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
      byMode: tally(steps, (item) => (item.cases ? 'by record' : item.mode)),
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
