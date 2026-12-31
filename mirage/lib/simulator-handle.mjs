// The methods of a simulator handle that take options, and its trace methods. Both hosts build their handle with them,
// so a misspelt option is refused as in createSimulator itself, before the method reads or starts anything.
import { queryNames } from './admin-routes.mjs';
import { assertKnownOptions } from './known-options.mjs';

/** Pack metadata can contain raw JSON numbers. When a structured copy cannot represent them,
 * use the same exact-number representation as the admin endpoint. */
export function copyReportData(value) {
  try {
    return structuredClone(value);
  } catch (error) {
    if (error?.name !== 'DataCloneError') throw error;
    return JSON.parse(JSON.stringify(value), (key, item, { source }) =>
      typeof item === 'number' && source !== JSON.stringify(item) ? JSON.rawJSON(source) : item,
    );
  }
}

/**
 * What simulator.sourcesSettled() waits for, on both hosts. `idle()` says whether no change that the watcher reported
 * waits for its reload, no reload runs and none that failed is tried again. The host calls `passEnded(files, error)`
 * when a reload pass ended, with the files the watcher had reported for it and the error it failed with (none when it
 * published), then `check()` once `idle()` can have changed, and `close()` when the runtime ends.
 *
 * A wait with `after` asks whether the sources changed since then are in force: it rejects with the error of the last
 * pass when that failed. Without `after` the answer is the count alone, however the last pass ended.
 */
export function sourceSettlement({ idle, ended }) {
  let reloads = 0,
    changed = [],
    failure = null;
  const waiting = new Set();
  const due = (after) => reloads > after && idle();
  const settle = ({ asked, resolve, reject }) =>
    asked && failure ? reject(failure) : resolve({ reloads, changed: [...changed] });
  return {
    passEnded(files, error = null) {
      reloads++;
      changed = [...files];
      failure = error;
    },
    check() {
      for (const waiter of waiting)
        if (due(waiter.after)) {
          waiting.delete(waiter);
          settle(waiter);
        }
    },
    close() {
      for (const waiter of waiting) waiter.reject(ended());
      waiting.clear();
    },
    async settled({ after } = {}) {
      const asked = after !== undefined;
      if (asked && (!Number.isInteger(after) || after < -1))
        throw new TypeError('simulator.sourcesSettled(options): after must be the reloads of an earlier answer.');
      const closed = ended();
      if (closed) throw closed;
      return new Promise((resolve, reject) => {
        const waiter = { after: asked ? after : -1, asked, resolve, reject };
        if (due(waiter.after)) settle(waiter);
        else waiting.add(waiter);
      });
    },
  };
}

export const handleMethods = ({ state, preflight, reload, sourcesSettled }) => ({
  // Resolves once the source watcher has nothing left to apply: { reloads, changed }. With `after` it rejects when the
  // reload of what changed since then failed (docs/public-api.md).
  async sourcesSettled(options) {
    assertKnownOptions('simulator.sourcesSettled(options)', options, ['after']);
    return sourcesSettled(options);
  },
  state(options) {
    assertKnownOptions('simulator.state(options)', options, ['summary']);
    return state(options);
  },
  // The preflight report of this running simulator (GET /_sim/api/preflight).
  async preflight(request) {
    assertKnownOptions('simulator.preflight(request)', request, ['scenario', 'strict']);
    return preflight(request);
  },
  async reload(options) {
    assertKnownOptions('simulator.reload(options)', options, ['settle']);
    return reload(options);
  },
});

const FILTERS = queryNames('/trace');

/**
 * The trace store's read and settings methods, frozen: the `trace` of a simulator handle on every host
 * (docs/design/tracing.md), as the testing client exposes them. The filters are those of GET /_sim/api/trace.
 */
export const traceMethods = (traces) =>
  Object.freeze({
    query(filters) {
      assertKnownOptions('simulator.trace.query(filters)', filters, FILTERS);
      return traces.query(filters);
    },
    spans(filters) {
      assertKnownOptions('simulator.trace.spans(filters)', filters, FILTERS);
      return traces.spans(filters);
    },
    stats(filters) {
      assertKnownOptions('simulator.trace.stats(filters)', filters, FILTERS);
      return traces.stats(filters);
    },
    export(filters) {
      assertKnownOptions('simulator.trace.export(filters)', filters, FILTERS);
      return traces.export(filters, { applyLimit: true });
    },
    subscribe(listener, options) {
      assertKnownOptions('simulator.trace.subscribe(listener, options)', options, [
        'payloads',
        'flush',
        'events',
        'traceId',
      ]);
      return traces.subscribe(listener, options);
    },
    // An unknown setting is refused by the store, which names it.
    configure: traces.configure,
    tree: traces.tree,
    span: traces.span,
    ancestry: traces.ancestry,
    clear: traces.clear,
    settings: traces.settings,
    status: traces.status,
    flush: traces.flush,
  });
