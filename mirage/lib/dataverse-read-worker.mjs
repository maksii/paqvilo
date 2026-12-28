import v8 from 'node:v8';
import { isMainThread, parentPort } from 'node:worker_threads';
import { DataStore } from './data.mjs';
import { createRecordReader } from './dataverse-api.mjs';
import { ATTACHMENT_COLUMNS } from './dataverse-files.mjs';
import { createOrganizationRuntime } from './dataverse-organization.mjs';
import { organizationPrincipalContext } from './dataverse-principal-context.mjs';
import { EXTENSIONS } from './dataverse-extensions.mjs';
import { bindGlobalMetadataEpoch } from './metadata-version.mjs';
import { READ_HOOKS } from './dataverse-read-workers.mjs';
import { createRequestContext, runWithRequest } from './request-context.mjs';
import { createScheduler } from './runtime-clock.mjs';
import { createTraceStore } from './trace-store.mjs';

// One thread of dataverse.readWorkers: a copy of the organization that answers record reads (dataverse-read-workers.mjs). It
// opens no file, listener or timer and calls nothing outside. Its messages are taken in order, one at a time, so a read sees
// every commit that was sent before it. What the copy cannot answer as the main thread would is handed back.

const IMAGE_COLUMN = /image/i;

/** Thrown where a read reaches what only the main thread has. */
class HandedBack extends Error {}

function createCopy() {
  // The read that runs now: { now, metadataVersion, retrieveSteps, handedBack, outside }.
  let job = null;
  let at = 0;
  let held = null;
  const clock = { now: () => job?.now ?? at };

  const handBack = (reason) => {
    if (!job) return;
    job.handedBack ??= reason;
    throw new HandedBack(reason);
  };
  // A finding belongs to the main thread, which makes it when it runs the read itself.
  const note = (reason) => {
    if (job) job.handedBack ??= reason;
  };

  /** Rows that only the main thread has: any use of them hands the read back. */
  function closeTable(tables, table) {
    delete tables[table];
    Object.defineProperty(tables, table, {
      configurable: true,
      enumerable: false,
      get: () => handBack(`table ${table}`),
      set(value) {
        Object.defineProperty(tables, table, { value, configurable: true, enumerable: true, writable: true });
      },
    });
  }

  function guard(store, api, facts) {
    const mainTables = new Set(facts.mainTables);
    const { tableRows, computedColumns } = store;
    store.tableRows = (logical, options) =>
      job && mainTables.has(logical) ? handBack(`table ${logical}`) : tableRows.call(store, logical, options);
    if (facts.siteTables)
      store.setSiteTables(() => ({
        relationships: facts.siteTables.relationships,
        tables: Object.fromEntries(
          Object.entries(facts.siteTables.mappings).map(([table, mapping]) => [
            table,
            {
              mapping,
              get rows() {
                handBack(`table ${table}`);
                return [];
              },
            },
          ]),
        ),
      }));
    if (facts.computedByCode)
      store.computedColumns = (logical) => {
        const columns = computedColumns.call(store, logical);
        return columns && job ? handBack(`computed columns of ${logical}`) : columns;
      };
    if (facts.hierarchyByCode) store.hierarchyResolver = () => handBack('a hierarchy of a data pack');
    // Plug-in steps run on the main thread. A read asks for them by table and message.
    store.pluginPipelineActive = ({ entity, operation = '' } = {}) => {
      const tables = String(operation).startsWith('retrieve') ? job?.retrieveSteps : null;
      return tables?.some((table) => table === null || table === entity) ? handBack(`a step on ${entity}`) : false;
    };
    const { noteOutsideRead } = store;
    store.noteOutsideRead = () => {
      if (job) job.outside = true;
      noteOutsideRead.call(store);
    };
    store.onFinding = () => note('a finding');
    // Bytes in a storage provider are read on the main thread.
    if (facts.bytesElsewhere)
      api.recordHooks.add('project', (c, mapping, formatted) => {
        const image = ([name, value]) => value != null && IMAGE_COLUMN.test(name);
        if (ATTACHMENT_COLUMNS[mapping.logicalName] || Object.entries(formatted ?? {}).some(image))
          handBack('bytes in a storage provider');
      });
  }

  async function compose({ facts: described, state, now }) {
    at = now;
    // An organization that is not closed stays in memory.
    await held?.organization.close();
    held = null;
    const facts = v8.deserialize(described);
    const store = new DataStore({ state: v8.deserialize(state), ownedState: true, clock });
    store.setObserved(facts.observed);
    store.traces = createTraceStore({ settings: { level: 'off' } });
    const organization = await createOrganizationRuntime({
      store,
      settings: facts.settings,
      schema: () => facts.schema,
      metadataFields: (logical) => facts.entities?.[logical]?.fields,
      metadataSnapshot: () => facts.entities ?? undefined,
      sourcesKey: () => [facts],
      extensions: EXTENSIONS.filter(({ name }) => facts.extensions.includes(name)),
      scheduler: createScheduler({ clock, manual: true }),
      resume: false,
      log: () => note('a log entry'),
      diagnostic: () => note('a finding'),
    });
    const { api } = organization;
    const hooks = READ_HOOKS.map((name) => api.recordHooks.list(name).length);
    // The composition seeds what a new organization lacks. The copy holds what the main thread holds, no more.
    store.state = v8.deserialize(state);
    store.rowIndexes = null;
    for (const table of facts.mainTables) closeTable(store.state.tables, table);
    store.committed();
    guard(store, api, facts);
    // The main thread names the version of the metadata: it is the one its earlier answers had.
    bindGlobalMetadataEpoch(store, () => job?.metadataVersion);
    held = {
      facts,
      store,
      organization,
      read: createRecordReader({
        store,
        recordHandlers: organization.records,
        operations: organization.registry,
        observed: facts.observed,
        metadataDocument: facts.metadataDocument,
      }),
    };
    return hooks;
  }

  const rowsOf = (store, table) => (store.state.tables[table] ??= []);
  const APPLY = {
    set: (store, { table, index, row }) => store.writeRow(table, rowsOf(store, table), index, row),
    insert: (store, { table, index, row }) => store.insertRowAt(table, rowsOf(store, table), index, row),
    delete: (store, { table, index }) => store.removeRow(table, rowsOf(store, table), index),
    rows: (store, { entries }) => entries.forEach((entry) => APPLY[entry.op](store, entry)),
    table: (store, { table }) => (store.state.tables[table] = []),
    'replace-table': (store, { table, rows }) => (store.state.tables[table] = rows),
    'remove-table': (store, { table }) => delete store.state.tables[table],
    section: (store, { key, value }) => (store.state[key] = value),
    'remove-section': (store, { key }) => delete store.state[key],
  };
  function commit({ bytes, now }) {
    at = now;
    const { changes, tables, onlyRows, entities } = v8.deserialize(bytes);
    if (entities !== undefined) held.facts.entities = entities;
    for (const change of changes) APPLY[change.op](held.store, change);
    held.store.committed(tables, { onlyRows });
  }

  async function answer(request) {
    const { store, organization, read } = held;
    const { principals } = organization;
    const caller = principals.byId(request.callerId);
    const target = request.userId === request.callerId ? caller : principals.byId(request.userId);
    if (!caller || !target) return null;
    const user = target === caller ? caller : principals.effectivePrincipal(caller, target);
    const { identity } = organizationPrincipalContext(store, user, { ...request.client, caller });
    const common = { ...request.common, url: new URL(request.url), user, caller, identity };
    const context = createRequestContext({
      organization,
      requestId: common.requestId,
      webOrigin: request.webOrigin,
      clock,
    });
    return runWithRequest(context, () => read(request.route, common));
  }

  /** One read: { answer, spans, counters, outside, tookMs }, or { handedBack } with the reason. */
  async function run(request) {
    const { store } = held;
    const { traces, counters } = store;
    const { now, metadataVersion, retrieveSteps } = request;
    job = { now, metadataVersion, retrieveSteps, handedBack: null, outside: false };
    const started = performance.now();
    const before = counters.snapshot();
    traces.configure({ level: request.spans ? 'summary' : 'off' });
    const root = request.spans ? traces.start({ kind: 'http', name: 'read' }) : null;
    try {
      const { result, spans } = await traces.run(root, async () => {
        const mark = root ? traces.mark() : 0;
        const result = await answer(request);
        return { result, spans: root ? traces.recorded(mark) : [] };
      });
      const reason = job.handedBack ?? (result && spans ? null : 'not a plain answer');
      if (reason) return { handedBack: reason };
      const counted = Object.entries(counters.snapshot())
        .map(([name, value]) => [name, value - (before[name] ?? 0)])
        .filter(([, by]) => by);
      return { ...result, spans, counted, outside: job.outside, tookMs: performance.now() - started };
    } catch {
      return { handedBack: job.handedBack ?? 'an error' };
    } finally {
      job = null;
      if (root) traces.clear();
    }
  }
  return { compose, commit, run };
}

/** Takes the messages of `port` in order. */
function serve(port) {
  const copy = createCopy();
  const queue = [];
  const gone = new Set();
  let busy = false;
  const memory = () => v8.getHeapStatistics().used_heap_size;
  const HANDLE = {
    sync: async (message) => port.postMessage({ type: 'ready', hooks: await copy.compose(message), memory: memory() }),
    commit: async (message) => copy.commit(message),
    read: async ({ id, request }) => {
      if (gone.delete(id)) return port.postMessage({ type: 'answer', id, handedBack: 'gone' });
      port.postMessage({ type: 'answer', id, ...(await copy.run(request)), memory: memory() });
    },
  };
  async function work() {
    if (busy) return;
    busy = true;
    while (queue.length) {
      const message = queue.shift();
      await HANDLE[message.type](message);
      // A turn between two messages: a client that is gone is heard before its read begins.
      await new Promise((resolve) => setImmediate(resolve));
    }
    busy = false;
  }
  port.on('message', (message) => {
    if (message.type === 'gone') {
      if (queue.some(({ id }) => id === message.id)) gone.add(message.id);
      return;
    }
    queue.push(message);
    void work();
  });
}

if (!isMainThread) serve(parentPort);
