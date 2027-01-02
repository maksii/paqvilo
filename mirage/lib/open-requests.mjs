// The requests that a portal has not answered yet, and what each of them waits for: the evidence of a wait that reached its
// limit. Nothing is measured or polled for it. Locks and queues note their own waits here, and the trace store knows the
// plug-in steps, flows and calls that run.
import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { currentRequest } from './request-context.mjs';

const serving = new AsyncLocalStorage();
const nothing = () => {};
const FINISHED = 5;

/** Notes that the request under way waits for `what`, until the returned function is called. */
export function requestWaits(what) {
  const entry = serving.getStore();
  // Background work that the request started does not hold its answer back.
  if (!entry || (currentRequest()?.mode ?? 'sync') !== 'sync') return nothing;
  const wait = { what };
  entry.waits.add(wait);
  return () => entry.waits.delete(wait);
}

// The kinds of spans that other code or another service answers. The others are work of the runtime itself.
const AWAITED = new Map([
  ['plugin-step', 'plug-in step'],
  ['custom-api', 'custom API'],
  ['workflow', 'workflow'],
  ['server-logic', 'server logic'],
  ['flow-run', 'flow'],
  ['flow-action', 'flow action'],
  ['connector', 'connector'],
  ['http-out', 'answer of'],
  ['servicebus', 'message service'],
  ['eventhub', 'message service'],
  ['eventgrid', 'message service'],
]);
const chainText = (chain) =>
  chain
    .filter(({ kind }) => AWAITED.has(kind))
    .map(({ kind, name }) => `${AWAITED.get(kind)} ${name.split('?', 1)[0]}`)
    .join(' > ');

/** The open requests of one portal. `traces` is the trace store that holds their spans. */
export function createOpenRequests({ traces, now = () => performance.now() }) {
  const open = new Set();
  return {
    /** Registers a request until its response has closed. `spanId()` names its root span, if it has one. */
    begin({ method, path, res, spanId }) {
      const entry = { method, path, spanId, began: now(), handler: 'not started', waits: new Set() };
      open.add(entry);
      res.once('close', () => open.delete(entry));
      return {
        run: (fn) => serving.run(entry, fn),
        handling: () => (entry.handler = 'running'),
        handled: () => (entry.handler = 'ended'),
      };
    },
    /** The open requests, oldest first, and the last of the `finished` ones. */
    report: (finished) => ({
      open: [...open].map(({ method, path, spanId, began, handler, waits }) => ({
        method,
        path,
        ageMs: Math.round(now() - began),
        handler,
        waitsFor: [
          ...new Set(
            [...[...waits].map(({ what }) => what), ...traces.running(spanId()).map(chainText)].filter(Boolean),
          ),
        ],
      })),
      finished: finished
        .slice(-FINISHED)
        .map(({ method, path, status, durationMs }) => ({ method, path, status, durationMs })),
    }),
  };
}

/** What `GET /_sim/api/requests` answered, or null when it is no such report. */
export const requestReport = (value) => (Array.isArray(value?.open) && Array.isArray(value.finished) ? value : null);

const openText = ({ method, path, ageMs, handler, waitsFor }) => {
  const waits = waitsFor.length ? `, waits for ${waitsFor.join(' and ')}` : '';
  return `${method} ${path} (open for ${ageMs} ms, handler ${handler}${waits})`;
};

const finishedText = (row) => `${row.method} ${row.path} ${row.status} in ${row.durationMs} ms`;

/** A report of createOpenRequests() in words. */
export function requestsText({ open, finished }) {
  const parts = [
    open.length ? `Open in the runtime: ${open.map(openText).join('; ')}.` : 'The runtime has no open portal request.',
  ];
  if (finished.length) parts.push(`Last finished: ${finished.map(finishedText).join('; ')}.`);
  return parts.join(' ');
}

/** Gives the error of a settle() that reached its limit the portal requests that are open, if there are any. */
export function withOpenRequests(error, report) {
  if (error.code !== 'SettleTimeout') return error;
  const requests = report();
  if (requests.open.length) {
    error.requests = requests;
    error.message += ` ${requestsText(requests)}`;
  }
  return error;
}
