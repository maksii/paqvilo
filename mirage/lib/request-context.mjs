// One request context per inbound call (Web API, model-driven, portal, code app) and per asynchronous run it starts.
// It lives in the organization ALS (dataverse-transaction-context.mjs), so the record pipeline, committed events and the
// runners read it without new parameters. A context with inBatch true owns the host change slot.
import { organizationContext } from './dataverse-transaction-context.mjs';
import { clockFunction, systemClock, systemIds } from './runtime-clock.mjs';

// A client correlation id is echoed into events and diagnostics: keep it to a GUID-like token.
const CORRELATION = /^[A-Za-z0-9._:-]{1,128}$/;
export const correlationOf = (value) => (typeof value === 'string' && CORRELATION.test(value) ? value : null);

// The order in which requests arrive, messages begin and transactions call out (data.mjs isolatePluginTransaction).
let moments = 0;
export const nextMoment = () => ++moments;

/**
 * initiator: who asked ({ kind: 'contact'|'staff'|'app'|'anonymous'|'system', id }); principal: who executes (the organization
 * principal context or a service profile); portal / connection: surface facts. organization (an organization runtime or its
 * api) supplies organizationId, clock and ids; clock / ids may be given directly. mode: 'sync' | 'async' | 'job'.
 * signal: aborted when the listener of the request closes. fromPage: a page in a browser sent it (fromPage()).
 * began: when the request arrived (nextMoment), for every part of it; a nested run has its own.
 * webOrigin: the public origin a client used (dataverse-names.mjs), for texts that name a page; null on loopback.
 * traceId / spanId: the trace-store span that roots this call (trace-store.mjs falls back to them when its own span stack is
 * empty); child() and with() keep them.
 */
export function createRequestContext({
  organization = null,
  initiator = null,
  principal = null,
  portal = null,
  connection = null,
  correlationId,
  requestId = null,
  parentId = null,
  traceId = null,
  spanId = null,
  depth = 0,
  signal = null,
  inBatch = false,
  fromPage: sentByPage = false,
  mode = 'sync',
  webOrigin = null,
  began = nextMoment(),
  clock = organization?.clock ?? systemClock,
  ids = organization?.ids ?? systemIds,
} = {}) {
  const fields = {
    organizationId: organization?.organizationId ?? null,
    initiator,
    principal,
    portal,
    connection,
    correlationId: correlationOf(correlationId) ?? ids.uuid(),
    requestId,
    parentId,
    traceId,
    spanId,
    depth,
    signal,
    inBatch,
    fromPage: sentByPage,
    mode,
    webOrigin,
    began,
    clock: { now: clockFunction(clock) },
    ids,
  };
  const context = {
    ...fields,
    /** A nested run (an async job, a child flow): same correlation, the parent's correlation as parentId, one level deeper. */
    child: (over = {}) =>
      createRequestContext({
        organization,
        ...fields,
        clock,
        parentId: fields.correlationId,
        depth: depth + 1,
        began: undefined,
        ...over,
      }),
    /** The same request with some facts replaced (the authenticated principal, the batch flag). */
    with: (over = {}) => createRequestContext({ organization, ...fields, clock, ...over }),
  };
  return Object.freeze(context);
}

/**
 * Says that a request came from a page in a browser, where the development proxy of a code app took the browser's own
 * headers away (code-apps-vite.mjs). Any client can send it: it decides only whether a write waits for a row, no right.
 */
export const PAGE_HEADER = 'x-mirage-page';

/** What the headers of an HTTP request say: a page in a browser sent it. A service that calls back is none. */
export const fromPage = (headers) =>
  headers['sec-fetch-site'] !== undefined || headers.origin !== undefined || headers[PAGE_HEADER] !== undefined;

/** The current request context, or null outside one (a legacy owned flag `true` is not a context). */
export const currentRequest = () => {
  const value = organizationContext.getStore();
  return value && typeof value === 'object' ? value : null;
};

export const runWithRequest = (context, fn) => organizationContext.run(context, fn);
