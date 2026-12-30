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

export const handleMethods = ({ state, preflight, reload }) => ({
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
