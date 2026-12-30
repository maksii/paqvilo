import { AsyncLocalStorage } from 'node:async_hooks';
import v8 from 'node:v8';
import { Worker } from 'node:worker_threads';
import { globalMetadataVersion } from './metadata-version.mjs';
import { CORE } from './pack-exports.mjs';
import { currentRequest } from './request-context.mjs';
import { EXTENSIONS } from './dataverse-extensions.mjs';
import { decodeTrackedToken } from './dataverse-odata.mjs';
import { pagedRecordsOf } from './record-tables.mjs';
import { untracked } from './state-tracking.mjs';
import { COPY_REVISION } from './dataverse-read-cache.mjs';

// Record reads on more than one thread (dataverse.readWorkers). Each worker (dataverse-read-worker.mjs) holds a copy of the
// organization. A commit is sent to every worker before anything here can read it, and a worker takes its messages in order:
// a client that had its write confirmed sees it in its next read, whichever worker answers.
// Failure rules, sign-in, limits and the kept answers (dataverse.readCache) come before this step. A worker answers only a
// plain 200 for a request on the list below. Everything else, and every read that a worker hands back, runs here.
// The copies follow the revision of the organization (api.readRevision). A change that no commit named (a reload of the
// sources, a replaced state, another operation mode) makes them stale: reads run here until new copies are ready.

const ENTRY = new URL('./dataverse-read-worker.mjs', import.meta.url);
const READ_KINDS = new Set([
  'collection',
  'count',
  'entity',
  'property',
  'navigationCount',
  'navigationMember',
  'navigationPath',
  'member',
]);
// Extensions by name whose part in a record read a copy has as well: its own list, and the modules of the Solution sources,
// which take part in writes and messages only.
const SOURCE_EXTENSIONS = new Set([
  'customapi',
  'dataverse-plugin-registration-solution',
  'dataverse-workflows',
  'dataverse-addon-handlers',
]);
const STANDARD_EXTENSIONS = new Set(EXTENSIONS.map(({ name }) => name));
/** The hooks that take part in a record read (dataverse-records.mjs). A copy has to have the same number of each. */
export const READ_HOOKS = ['source', 'external', 'project', 'fetchedImages', 'stream'];
// The code of a data pack that no record read calls.
const PACK_CODE_WITHOUT_READS = new Set([
  ...CORE,
  'scenes',
  'serverLogics',
  'cloudFlows',
  'portalSearchSummary',
  'flowIdentities',
  'operationDefaults',
  'pluginSteps',
  'pluginTypes',
  'pluginRuntimes',
  'customApis',
  'workflows',
  'dataverseMessages',
  'portalDataSummary',
  'expressionOperators',
  'endpoints',
  'shell',
  'connectors',
  'connectorDefinitions',
  'httpFixtures',
  'connectionPrincipals',
  'storageProviders',
  'messageProviders',
  'outboxHandlers',
  'serviceFixtures',
  'businessRules',
  'capabilities',
  'rollups',
  'transitions',
  'flowActions',
  'flowTriggers',
]);
const COMPUTED_CODE = ['calculatedColumns', 'formulaColumns', 'powerFx'];
const TABLE_CODE = ['virtualTables', 'virtualTableProviders'];
// The tables besides the definitions from which the effective metadata is made (dataverse-solution-metadata.mjs).
const METADATA_TABLES = new Set(['systemform', 'savedquery', 'appmodule', 'sitemap']);

const MB = 1024 * 1024;
const DEFAULTS = {
  // Reads that wait for one worker; the next one runs here.
  mostWaiting: 64,
  // A worker that sends nothing for so long while it has work is replaced.
  silentMs: 60_000,
  // After so many ends of workers in the period no further one is started.
  mostRestarts: 5,
  restartPeriodMs: 10 * 60_000,
  // A copy is not made again sooner than this many times the time it took here.
  copyPause: 20,
  // The heap of a worker: a base, and what the copied state takes for each serialized byte.
  heapBaseMb: 512,
  heapPerByte: 12,
};

const share = (value) => {
  const bytes = v8.serialize(value);
  const shared = new Uint8Array(new SharedArrayBuffer(bytes.length));
  shared.set(bytes);
  return shared;
};
/** Settings as data: a limit read through a function belongs to the main thread. */
function plain(value) {
  if (Array.isArray(value)) return value.map(plain);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => typeof item !== 'function')
      .map(([name, item]) => [name, plain(item)]),
  );
}

/** Whether a request is one that a copy can answer. */
function onTheList({ method, route, url, headers, embedded }) {
  if (method !== 'GET' || embedded || !READ_KINDS.has(route.kind)) return false;
  if (/track-changes|respond-async/i.test(headers.prefer ?? '')) return false;
  if (/odata\.metadata=full/i.test(`${headers.accept ?? ''} ${url.searchParams.get('$format') ?? ''}`)) return false;
  return ![...url.searchParams].some(
    ([name, value]) => name === '$deltatoken' || (name === '$skiptoken' && decodeTrackedToken(value)),
  );
}

/** What a copy has to know of the organization besides its state; `reason` says why there can be none. */
function describe({ api, extensions = [], packs = [] }, { observed, metadataDocument }) {
  const { store } = api;
  const packKeys = new Set(packs.flatMap((pack) => Object.keys(pack)));
  const unknownCode = [...packKeys].find(
    (key) => ![...COMPUTED_CODE, ...TABLE_CODE, 'hierarchies'].includes(key) && !PACK_CODE_WITHOUT_READS.has(key),
  );
  if (unknownCode) return { reason: `a data pack exports ${unknownCode}` };
  const foreign = extensions.find(({ name }) => !STANDARD_EXTENSIONS.has(name) && !SOURCE_EXTENSIONS.has(name));
  if (foreign) return { reason: `the extension ${foreign.name ?? 'without a name'} brings its own code` };
  if (!api.metadataSnapshot) return { reason: 'the host gives no metadata to copy' };
  const site = store.virtualTables?.() ?? null;
  const siteTables = site && {
    relationships: site.relationships ?? {},
    mappings: Object.fromEntries(Object.entries(site.tables ?? {}).map(([table, { mapping }]) => [table, mapping])),
  };
  const state = untracked(store.state);
  const byProvider = Object.keys(state.mappings).filter((table) => {
    const status = api.virtualProviders?.status(table);
    return status?.virtual || status?.provider;
  });
  const paged = Object.keys(state.tables).filter((table) => pagedRecordsOf(state.tables[table]));
  const perRead = [...(store.requestRowTables ?? []), ...(store.tableReadGuards?.keys() ?? [])];
  return {
    facts: {
      settings: plain(api.settings),
      schema: api.schema(),
      entities: api.metadataSnapshot() ?? null,
      observed: observed ?? store.observed ?? null,
      metadataDocument: metadataDocument ?? null,
      extensions: extensions.map(({ name }) => name).filter((name) => STANDARD_EXTENSIONS.has(name)),
      siteTables,
      mainTables: [...new Set([...byProvider, ...paged, ...perRead])],
      computedByCode: COMPUTED_CODE.some((key) => packKeys.has(key)),
      hierarchyByCode: packKeys.has('hierarchies'),
      bytesElsewhere: Boolean(api.providers?.storage),
    },
  };
}

/**
 * The workers of one listener. `read(request, here)` gives the answer of a record read, `here` runs it in this thread.
 * `status()` names the workers, their memory and what they did.
 */
export function createReadWorkers({
  organization,
  count,
  observed,
  metadataDocument,
  traces = () => null,
  ...options
}) {
  const limits = { ...DEFAULTS, ...options };
  const { api } = organization;
  const { store } = api;
  const outside = AsyncLocalStorage.snapshot(); // no request and no transaction: the pool belongs to none
  const revision = () => outside(api.readRevision);
  const workers = new Set();
  const restarts = [];
  const counted = { answered: 0, handedBack: 0, copies: 0, restarts: 0 };
  let nextRead = 0;
  let stopped = null; // why there are no workers, once there are none for good
  let closed = false;
  // The revision that the copies have, or get with what was sent to them; null while they are stale.
  let sent = null;
  let sentRevision = null;
  let sources = null; // the sources that the copies were made with
  let facts = null;
  let copying = null;
  let copyAgainAt = 0;

  const report = (code, severity, message) => outside(() => api.diagnostic({ code, severity, message }));
  function giveUp(reason) {
    if (stopped || closed) return;
    stopped = reason;
    report(
      'READ_WORKERS_STOPPED',
      'warning',
      `dataverse.readWorkers: ${reason}. All record reads are answered by the main thread.`,
    );
    for (const worker of workers) end(worker);
  }

  /** Ends a worker. The reads it still had are answered here. */
  function end(worker) {
    if (!workers.delete(worker)) return worker.ended;
    clearTimeout(worker.silence);
    for (const { resolve } of worker.waiting.values()) resolve(null);
    worker.waiting.clear();
    worker.ended = worker.thread.terminate();
    return worker.ended;
  }
  function lost(worker, reason) {
    if (!workers.has(worker)) return;
    void end(worker);
    if (closed || stopped) return;
    const now = performance.now();
    while (restarts.length && now - restarts[0] > limits.restartPeriodMs) restarts.shift();
    if (restarts.length >= limits.mostRestarts)
      return giveUp(`a worker ended (${reason}) after ${restarts.length} restarts`);
    restarts.push(now);
    counted.restarts++;
    report(
      'READ_WORKER_RESTARTED',
      'warning',
      `A worker of dataverse.readWorkers ended (${reason}). Its reads were answered by the main thread, and a new worker was started.`,
    );
    sent = null;
    copyAgainAt = 0;
    void copy();
  }
  /** A worker has to answer something in time while it has work. */
  function listen(worker) {
    clearTimeout(worker.silence);
    if (!worker.waiting.size && worker.ready) return;
    worker.silence = setTimeout(() => lost(worker, `no answer for ${limits.silentMs / 1000} s`), limits.silentMs);
    worker.silence.unref();
  }

  function start(heapMb) {
    const thread = new Worker(ENTRY, {
      name: 'dataverse-read',
      // Nothing of the start of this process belongs to a worker: no inspector port, no test runner, no loader.
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: heapMb },
    });
    const worker = { thread, waiting: new Map(), ready: false, memory: 0, silence: null, ended: null };
    workers.add(worker);
    thread.unref();
    thread.on('message', (message) => outside(() => heard(worker, message)));
    thread.on('error', (error) =>
      lost(worker, error?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'out of memory' : (error?.message ?? 'an error')),
    );
    thread.on('exit', (code) => lost(worker, `exit code ${code}`));
    return worker;
  }
  function heard(worker, message) {
    if (!workers.has(worker)) return;
    worker.memory = message.memory ?? worker.memory;
    if (message.type === 'ready') {
      worker.ready = true;
      const missing = READ_HOOKS.find((name, index) => message.hooks[index] !== hooksHere(name));
      if (missing) giveUp(`code that takes part in reads (${missing}) was added to the organization`);
    } else {
      const read = worker.waiting.get(message.id);
      worker.waiting.delete(message.id);
      read?.resolve(message);
    }
    listen(worker);
  }
  // The bytes in a storage provider come through one more hook, which a copy replaces (dataverse-read-worker.mjs).
  const hooksHere = (name) =>
    api.recordHooks.list(name).filter((hook) => api.recordHooks.moduleOf(hook) !== 'dataverse-storage-routing').length;

  /** Sends every worker the committed state as it is now, and starts those that are missing. */
  function copy() {
    if (closed || stopped || copying || performance.now() < copyAgainAt) return copying;
    copying = outside(() =>
      store.transact(sendCopy, { skipSaveIfUnchanged: true, cloneResult: false, lazyReadSnapshot: true }),
    )
      .catch((error) => giveUp(`the organization cannot be copied (${error.message})`))
      .finally(() => (copying = null));
    return copying;
  }
  // Runs as a transaction that changes nothing, so no other one has uncommitted rows in the state meanwhile.
  function sendCopy() {
    if (closed || stopped) return;
    const started = performance.now();
    const described = describe(organization, { observed, metadataDocument });
    if (described.reason) return giveUp(described.reason);
    const state = untracked(store.state);
    const { mainTables } = described.facts;
    const tables = Object.fromEntries(Object.entries(state.tables).filter(([table]) => !mainTables.includes(table)));
    const shared = share({ ...state, tables });
    ({ facts } = described);
    const sharedFacts = share(facts);
    follow();
    sources = outside(api.sourcesRevision);
    const heapMb = limits.heapMb ?? limits.heapBaseMb + Math.ceil((shared.length * limits.heapPerByte) / MB);
    while (workers.size < count) start(heapMb);
    for (const worker of workers) {
      worker.ready = false;
      worker.thread.postMessage({ type: 'sync', facts: sharedFacts, state: shared, now: store.clock.now() });
      listen(worker);
    }
    counted.copies++;
    const ended = performance.now();
    copyAgainAt = ended + limits.copyPause * (ended - started);
  }

  /** Sends the changes of one commit to every worker; false when a copy cannot follow them. */
  function sendCommit({ changes, tables, onlyRows }) {
    const main = new Set(facts.mainTables);
    const state = untracked(store.state);
    const own = changes.filter(({ table }) => table === undefined || !main.has(table));
    // A table that has grown onto the disk is the main thread's from now on.
    if (own.some(({ table }) => table !== undefined && pagedRecordsOf(state.tables[table]))) return false;
    const update = { changes: own, tables, onlyRows };
    const definesMore = ({ op, key, table }) =>
      (op.endsWith('section') && key !== 'rowVersion') || METADATA_TABLES.has(table);
    if (own.some(definesMore)) {
      const entities = outside(() => api.metadataSnapshot()) ?? null;
      if (entities !== facts.entities) {
        facts.entities = entities;
        update.entities = entities;
      }
    }
    const bytes = share(update);
    for (const { thread } of workers) thread.postMessage({ type: 'commit', bytes, now: store.clock.now() });
    return true;
  }
  /** The copies have, or get with what was sent, the state as it is now. */
  function follow() {
    sent = revision();
    sentRevision = store.revision;
  }
  const unfollow = store.followCommits({
    wanted: () => sent !== null && !closed && !stopped,
    committed(commit) {
      if (sent === null) return;
      // A change that no commit named came first, or a reload replaced the sources with this commit: only a new copy has it.
      const known = store.revision === sentRevision + 1 && outside(api.sourcesRevision) === sources;
      try {
        if (known && sendCommit(commit)) return follow();
      } catch {
        // what cannot be sent is in a new copy as well
      }
      sent = null;
    },
  });

  // The tables with a plug-in step on reads, for one revision: null names a step on every table.
  let steps = { at: null, tables: [] };
  function retrieveSteps(at) {
    if (steps.at !== at) {
      const read = (store.pluginPipeline?.steps?.() ?? []).filter(
        ({ enabled, message }) => enabled && /^retrieve/i.test(String(message)),
      );
      const table = ({ entity }) => (!entity || /^(?:none|any)$/i.test(entity) ? null : String(entity).toLowerCase());
      steps = { at, tables: [...new Set(read.map(table))] };
    }
    return steps.tables;
  }

  function freeWorker() {
    let free = null;
    for (const worker of workers) if (worker.ready && (!free || worker.waiting.size < free.waiting.size)) free = worker;
    return free && free.waiting.size < limits.mostWaiting ? free : null;
  }

  function ask(worker, at, spans, request) {
    const { route, url, headers, method, origin, requestId, prefer, user, caller, identity } = request;
    const { appId, userAgent, acceptLanguage } = identity.dataverse;
    const id = ++nextRead;
    return new Promise((resolve) => {
      worker.waiting.set(id, { resolve });
      worker.thread.postMessage({
        type: 'read',
        id,
        request: {
          route,
          url: url.href,
          now: store.clock.now(),
          metadataVersion: globalMetadataVersion(store),
          spans,
          retrieveSteps: retrieveSteps(at),
          userId: user.systemuserid,
          callerId: caller.systemuserid,
          client: { appId, userAgent, acceptLanguage },
          webOrigin: currentRequest()?.webOrigin ?? api.webOrigin ?? null,
          common: {
            req: { method, headers },
            method,
            origin,
            requestId,
            prefer,
            bypassCustomPlugins: request.bypassCustomPlugins,
            bypassCustomAsync: request.bypassCustomAsync,
            bypassStepIds: request.bypassStepIds,
            systemParameters: request.systemParameters,
          },
        },
      });
      listen(worker);
      // A client that is gone frees its place: the worker drops a read that has not begun.
      request.onGone?.(() => {
        if (!worker.waiting.delete(id)) return;
        worker.thread.postMessage({ type: 'gone', id });
        listen(worker);
        resolve({ gone: true });
      });
    });
  }

  async function read(request, here) {
    if (closed || stopped || !onTheList(request)) return here();
    const at = api.readRevision();
    // Inside a transaction a read sees the changes of that transaction, which no copy has.
    if (at === null) return here();
    if (at !== sent) {
      // An open transaction may be about to say what it changed.
      if (!store.transactionPending() || sent === null) {
        sent = null;
        void copy();
      }
      return here();
    }
    const log = traces();
    const spans = log?.enabled === true;
    if (spans && log.mark() === null) return here(); // level full keeps what each step received
    const worker = freeWorker();
    if (!worker) return here();
    const answer = await ask(worker, at, spans, request);
    if (answer?.gone) return { status: 204 };
    if (!answer || answer.handedBack) {
      counted.handedBack++;
      return here();
    }
    counted.answered++;
    for (const [name, by] of answer.counted) store.counters?.increment(name, by);
    if (spans) log.replay(answer.spans, { tookMs: answer.tookMs });
    if (answer.outside) store.noteOutsideRead();
    const { status, headers, body } = answer;
    return { status, headers, body, [COPY_REVISION]: answer.outside ? null : at };
  }

  void copy();
  return {
    read,
    status: () => ({
      workers: count,
      ready: [...workers].filter(({ ready }) => ready).length,
      memoryBytes: [...workers].reduce((sum, { memory }) => sum + memory, 0),
      waiting: [...workers].reduce((sum, { waiting }) => sum + waiting.size, 0),
      ...counted,
      ...(stopped ? { stopped } : {}),
    }),
    async close() {
      closed = true;
      unfollow();
      await Promise.all([...workers].map(end));
    },
  };
}
