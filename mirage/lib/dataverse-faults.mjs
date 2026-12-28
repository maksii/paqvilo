// The Dataverse Web API's adapter of request-faults.mjs (setting dataverse.faults): what a request's operation and table
// are, and the error bodies. A local model for testing a client, not recorded behaviour of the service.
import { createRequestFaults } from './request-faults.mjs';
import { BULK_ACTIONS, JSON_CONTENT_TYPE, baseHeaders, parseDataverseRoute } from './dataverse-odata.mjs';
import { entitySetOwner } from './dataverse-values.mjs';

// A DELETE of these removes a value or a link of a row, not the row.
const ROW_PARTS = new Set(['property', 'value', 'ref', 'navigationRef']);
const ERRORS = {
  // The request-count code from dataverse-limits.mjs. A simulated throttle has no sliding window.
  429: ['0x80072322', 'Too many requests.'],
  // Learn documents the 503 status and the error envelope, whose code is often empty; the message is local.
  503: ['', 'Service Unavailable.'],
  // Learn, web service error codes: 0x80040216 UnExpected.
  500: ['0x80040216', 'An unexpected error occurred.'],
};

/** The operation a rule can name for a Web API request (dataverse-settings.mjs FAULT_OPERATIONS), or null. */
function operationOf(method, route, table) {
  if (!route || ['unknown', 'invalid', 'service'].includes(route.kind)) return null;
  // A $batch is one request, whatever its parts do.
  if (route.kind === 'batch') return 'batch';
  if (method === 'GET') return 'read';
  if (method === 'PATCH' || method === 'PUT') return 'update';
  if (method === 'DELETE') return ROW_PARTS.has(route.kind) ? 'update' : 'delete';
  if (method !== 'POST') return null;
  // A POST to $ref links two rows; a POST below a row's navigation property creates one.
  if (route.kind === 'ref') return 'update';
  if (route.kind === 'boundAction' && route.key == null && BULK_ACTIONS.includes(route.name))
    return `${route.name[0].toLowerCase()}${route.name.slice(1)}`;
  if (['boundAction', 'boundFunction', 'function'].includes(route.kind)) return 'action';
  // One segment without a key is a table's collection or the name of an unbound action.
  return route.kind === 'collection' && !table && route.candidate ? 'action' : 'create';
}

// The table is the one the URL starts with, named by its logical name or its entity set name.
function subjectOf(store, method, pathname) {
  const route = parseDataverseRoute(pathname);
  const set = route?.set;
  const { mappings } = store.state;
  const owner = set ? entitySetOwner(mappings, set) : undefined;
  // A mapping without a logicalName is the one of the table it is stored under.
  const table =
    owner === undefined
      ? set && store.virtualTable?.(set)?.mapping?.logicalName
      : (mappings[owner].logicalName ?? owner);
  return { operation: operationOf(method, route, table), tables: table ? [table, set] : [] };
}

const errorAnswer = ({ status, retryAfter, reason, requestId }) => {
  const [code, message] = ERRORS[status];
  if (status === 429) retryAfter ??= 1;
  return {
    status,
    headers: {
      ...baseHeaders(requestId),
      'Content-Type': JSON_CONTENT_TYPE,
      ...(retryAfter === undefined ? {} : { 'Retry-After': String(retryAfter) }),
    },
    body: { error: { code, message: `${message} (${reason})` } },
  };
};

/** The failures of one Web API listener; `rules`, `holdMs` and `log` as createRequestFaults takes them. */
export function createDataverseFaults({ rules, store, holdMs, log }) {
  const faults = createRequestFaults({
    rules,
    holdMs,
    log,
    setting: 'dataverse.faults',
    surface: 'The Dataverse Web API',
    code: 'DATAVERSE_FAULTS_ACTIVE',
    clear: 'PATCH /_sim/api/dataverse/environment {"faults": []}',
    answer: errorAnswer,
  });
  return {
    ...faults,
    intercept: ({ method, pathname, requestId, span }, res) =>
      faults.intercept(
        { method, path: pathname, requestId, span, subject: () => subjectOf(store, method, pathname) },
        res,
      ),
  };
}
