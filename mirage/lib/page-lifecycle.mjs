import { assertKnownOptions } from './known-options.mjs';
import { requiredArgument } from './required-argument.mjs';
import { observeDocumentCommits } from './document-commits.mjs';
import { availableDocumentTicks, endedByNavigation, recordDocumentResponse } from './navigation-cancellations.mjs';
import { UNANSWERED } from './page-watch.mjs';
import { simulatorBackgroundRequest } from './simulator-background-requests.mjs';

const defaultClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (timer) => clearTimeout(timer),
};

// A page whose script never ends answers nothing: how long its attachment and dispose() wait for it.
const ATTACH_MS = 15_000;
const DISPOSE_MS = 3000;
const SETTLE_OPTIONS = ['timeout', 'quietMs', 'pollMs'];
const read = (method) => method === 'GET' || method === 'HEAD';
const safeUrl = (value) => {
  try {
    const url = new URL(value);
    return url.origin + url.pathname;
  } catch {
    return '<invalid URL>';
  }
};

/**
 * Whether the navigation that replaced the read's document aborted it: after that navigation had started, at its start or
 * at its commit, which is being reported now. Chromium reports both aborts before the commit.
 */
const abortedByNavigation = (record, startedTicks, responseTicks) =>
  record.type !== 'document' &&
  read(record.method) &&
  record.outcome === 'network-failure' &&
  record.error === 'net::ERR_ABORTED' &&
  !(record.status >= 400) && // NOSONAR: status can be undefined, the negated test differs
  endedByNavigation(record, startedTicks, responseTicks);

/** Observe a project-owned Chromium page without intercepting or altering requests.
 * Attach before navigation. Cancellation is classified only from lifecycle evidence of the event that ended the read:
 * the removal of its frame or the navigation that replaced its document. A later navigation never repairs a failure. */
export async function observePageLifecycle(
  page = requiredArgument('observePageLifecycle(page, { origin })', 'a Playwright page'),
  { origin, maxRecords = 10000, clock = defaultClock, ...unknown } = {},
) {
  assertKnownOptions('observePageLifecycle(page, options)', unknown, ['origin', 'maxRecords', 'clock']);
  if (!origin || !['http:', 'https:'].includes(new URL(origin).protocol))
    throw new Error('A valid HTTP origin is required.');
  if (!Number.isSafeInteger(maxRecords) || maxRecords < 1) throw new Error('maxRecords must be a positive integer.');
  if (![clock?.now, clock?.setTimeout, clock?.clearTimeout].every((fn) => typeof fn === 'function'))
    throw new Error('Lifecycle clocks require now, setTimeout and clearTimeout functions.');
  const documents = new WeakMap(),
    documentResponses = new WeakMap(),
    records = new Map(),
    listeners = [];
  let lastActivity = clock.now(),
    overflow = false,
    disposed = false,
    closed = false;
  const frameOf = (request) => {
    try {
      return request.frame();
    } catch {
      return null;
    }
  };
  const on = (event, handler) => {
    page.on(event, handler);
    listeners.push([event, handler]);
  };
  const documentReplaced = (frame, token, startedTicks, protocol) => {
    const responseTicks = availableDocumentTicks(documentResponses, frame, startedTicks, protocol);
    for (const [request, record] of records)
      if (
        frameOf(request) === frame &&
        record.documentToken === token &&
        abortedByNavigation(record, startedTicks, responseTicks)
      ) {
        record.lifecycle = { reason: 'document-replaced', observedAt: new Date().toISOString() };
        record.outcome = 'superseded-read';
      }
    retire(frame, token, 'document-replaced');
    // The next requests of the frame are those of the new document.
    if (documents.get(frame) === token) documents.delete(frame);
  };
  const identified = (frame, token) => {
    // A document sends its first requests before its identity arrives.
    if (!documents.has(frame))
      for (const [request, record] of records)
        if (record.documentToken === undefined && frameOf(request) === frame) record.documentToken = token;
    documents.set(frame, token);
  };
  const retire = (frame, token, reason) => {
    for (const [request, record] of records) {
      if (
        record.outcome !== 'pending' ||
        frameOf(request) !== frame ||
        (reason === 'document-replaced' && record.documentToken !== token) ||
        (reason === 'document-replaced' && record.type === 'document')
      )
        continue;
      record.lifecycle = { reason, observedAt: new Date().toISOString() };
      if (record.status >= 400) record.outcome = 'http-failure';
      else record.outcome = read(record.method) ? 'superseded-read' : 'cancelled-write';
      record.browserCompletionObserved = false;
    }
    lastActivity = clock.now();
  };
  on('request', (request) => {
    if (records.size >= maxRecords) {
      overflow = true;
      return;
    }
    const record = {
      requestKey: String(records.size + 1),
      method: request.method(),
      url: safeUrl(request.url()),
      type: request.resourceType(),
      startedAt: new Date().toISOString(),
      outcome: 'pending',
      // Only exact owned read paths are excluded; writes to those paths still count.
      ownedBackground: read(request.method()) && simulatorBackgroundRequest(request.url(), origin),
    };
    Object.defineProperty(record, 'documentToken', { value: documents.get(frameOf(request)), writable: true });
    Object.defineProperty(record, 'startedTicks', { value: performance.now() });
    records.set(request, record);
    if (!record.ownedBackground) lastActivity = clock.now();
  });
  on('response', (response) => {
    const record = records.get(response.request());
    if (!record) return;
    record.status = response.status();
    recordDocumentResponse(documentResponses, frameOf(response.request()), record);
  });
  on('requestfinished', (request) => {
    const record = records.get(request);
    if (!record) return;
    record.outcome = record.status >= 400 ? 'http-failure' : 'finished';
    record.browserCompletionObserved = true;
    record.endedAt = new Date().toISOString();
    if (!record.ownedBackground) lastActivity = clock.now();
  });
  on('requestfailed', (request) => {
    const record = records.get(request);
    if (!record) return;
    record.error = request.failure()?.errorText ?? 'Unknown request failure';
    if (read(record.method) && record.error === 'net::ERR_ABORTED' && frameOf(request)?.isDetached())
      record.lifecycle ??= { reason: 'frame-detached', observedAt: new Date().toISOString(), detachedAtFailure: true };
    // A failed live read followed by an unrelated commit remains failed forever. Only an abort after independently
    // observed document removal is superseded, or one that the navigation itself caused (documentReplaced).
    record.outcome =
      read(record.method) && record.lifecycle && record.error === 'net::ERR_ABORTED' && !(record.status >= 400) // NOSONAR: operand can be NaN or undefined, the negated test differs
        ? 'superseded-read'
        : 'network-failure';
    record.browserCompletionObserved = false;
    record.endedAt = new Date().toISOString();
    Object.defineProperty(record, 'endedTicks', { value: performance.now() });
    if (!record.ownedBackground) lastActivity = clock.now();
  });
  on('framedetached', (frame) => retire(frame, null, 'frame-detached'));
  on('close', () => {
    closed = true;
    for (const record of records.values())
      if (record.outcome === 'pending') {
        record.outcome = 'network-failure';
        record.error = 'Page closed before request completed';
        record.browserCompletionObserved = false;
      }
  });
  let cdp, stopDocuments;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    for (const [event, handler] of listeners) page.off(event, handler);
    stopDocuments?.();
    if (cdp) await withinDeadline(endSession(), clock, clock.now() + DISPOSE_MS);
  };
  const endSession = () => cdp.detach().catch(() => {});
  const attach = async () => {
    cdp = await page.context().newCDPSession(page);
    // An answer after dispose() leaves nothing behind.
    if (disposed) return endSession();
    const stop = await observeDocumentCommits(page, cdp, {
      document: identified,
      commit: documentReplaced,
      commitUnidentified: (frame, startedTicks, protocol) =>
        documentReplaced(frame, documents.get(frame), startedTicks, protocol),
    });
    if (disposed) stop();
    else stopDocuments = stop;
  };
  try {
    if ((await withinDeadline(attach(), clock, clock.now() + ATTACH_MS)).timedOut) throw new Error(UNANSWERED);
  } catch (error) {
    await dispose();
    throw error;
  }
  const snapshot = () => {
    const requests = [...records.values()].map((record) => ({
      ...record,
      ...(record.lifecycle ? { lifecycle: { ...record.lifecycle } } : {}),
    }));
    const portal = requests.filter((record) => !record.ownedBackground);
    return {
      requests,
      overflow,
      disposed,
      closed,
      pendingRequests: portal.filter((record) => record.outcome === 'pending'),
      supersededReads: portal.filter((record) => record.outcome === 'superseded-read'),
      failures: portal.filter((record) =>
        ['http-failure', 'network-failure', 'cancelled-write'].includes(record.outcome),
      ),
    };
  };
  const settle = async ({ timeout = 5000, quietMs = 100, pollMs = 25, ...extra } = {}) => {
    assertKnownOptions('observer.settle(options)', extra, SETTLE_OPTIONS);
    if (![timeout, quietMs, pollMs].every(Number.isFinite) || timeout < 0 || quietMs < 0 || pollMs <= 0)
      throw new Error('Settling requires non-negative finite timeout/quietMs and positive pollMs.');
    const started = clock.now(),
      deadline = started + timeout;
    for (;;) {
      const state = snapshot(),
        now = clock.now();
      const settled =
        !state.overflow && !state.disposed && !state.pendingRequests.length && now - lastActivity >= quietMs;
      if (settled || now >= deadline || state.disposed)
        return { ...state, settled, passed: settled && !state.failures.length, waitedMs: now - started };
      await new Promise((resolve) => clock.setTimeout(resolve, Math.min(pollMs, deadline - now)));
    }
  };
  return { snapshot, settle, dispose };
}

/** Observe existing and future pages in a project-owned Chromium context.
 * Await ready() after creating a page and before navigating it. */
export async function observeContextLifecycle(
  context = requiredArgument('observeContextLifecycle(context)', 'a Playwright browser context'),
  options = {},
) {
  assertKnownOptions('observeContextLifecycle(context, options)', options, ['origin', 'maxRecords', 'clock']);
  const clock = options.clock ?? defaultClock;
  const pages = new Map(),
    observers = new Map(),
    attaching = new Set(),
    errors = [];
  let disposed = false,
    revision = 0;
  const attach = (page) => {
    if (disposed || pages.has(page)) return;
    const pending = observePageLifecycle(page, options);
    pages.set(page, pending);
    attaching.add(pending);
    revision++;
    void pending
      .then(
        (observer) => {
          observers.set(page, observer);
          if (disposed) return observer.dispose();
        },
        (error) => errors.push(error),
      )
      .finally(() => attaching.delete(pending));
  };
  context.on('page', attach);
  for (const page of context.pages()) attach(page);
  const ready = async () => {
    while (attaching.size) await Promise.all(attaching);
    if (errors.length) throw errors[0];
  };
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    context.off('page', attach);
    const ended = Promise.allSettled([...pages.values()].map(async (pending) => (await pending).dispose()));
    // The attachment of a page that answers nothing may never end; attach() disposes it when it does.
    await withinDeadline(ended, clock, clock.now() + DISPOSE_MS);
  };
  try {
    await ready();
  } catch (error) {
    await dispose();
    throw error;
  }
  return {
    ready,
    /* NOSONAR */ async settle({ timeout = 5000, quietMs = 100, pollMs = 25, ...extra } = {}) {
      assertKnownOptions('observer.settle(options)', extra, SETTLE_OPTIONS);
      if (![timeout, quietMs, pollMs].every(Number.isFinite) || timeout < 0 || quietMs < 0 || pollMs <= 0)
        throw new Error('Settling requires non-negative finite timeout/quietMs and positive pollMs.');
      const started = clock.now(),
        deadline = started + timeout;
      const incomplete = () => incompleteContextSettle(observers, attaching, started, clock, quietMs, pollMs);
      for (;;) {
        if (disposed) return incomplete();
        // Attachment and page settling share one deadline. New pages created while
        // another page is settling must join this observation before it can pass.
        if ((await withinDeadline(ready(), clock, deadline)).timedOut) return incomplete();
        if (disposed) return incomplete();
        if (attaching.size) {
          if (clock.now() >= deadline) return incomplete();
          continue;
        }
        const generation = revision;
        const result = await withinDeadline(
          Promise.all(
            [...observers.values()].map((observer) =>
              observer.settle({ timeout: Math.max(0, deadline - clock.now()), quietMs, pollMs }),
            ),
          ),
          clock,
          deadline,
        );
        if (result.timedOut) return incomplete();
        if (errors.length) throw errors[0];
        // A page can become busy again after its own settle completed while a
        // different page was still waiting. Never return those earlier snapshots.
        const current = await Promise.all(
          [...observers.values()].map((observer) => observer.settle({ timeout: 0, quietMs, pollMs })),
        );
        if (generation === revision && !attaching.size && current.every((row) => row.settled))
          return {
            pages: current,
            pendingAttachments: 0,
            waitedMs: clock.now() - started,
            settled: !disposed,
            passed: !disposed && current.every((row) => row.passed),
          };
        if (clock.now() >= deadline) return incomplete();
      }
    },
    dispose,
  };
}

async function withinDeadline(promise, clock, deadline) {
  let timer;
  try {
    return await Promise.race([
      promise.then((value) => ({ value })),
      new Promise((resolve) => {
        timer = clock.setTimeout(() => resolve({ timedOut: true }), Math.max(0, deadline - clock.now()));
      }),
    ]);
  } finally {
    clock.clearTimeout(timer);
  }
}

async function incompleteContextSettle(observers, attaching, started, clock, quietMs, pollMs) {
  return {
    pages: await Promise.all(
      [...observers.values()].map((observer) => observer.settle({ timeout: 0, quietMs, pollMs })),
    ),
    pendingAttachments: attaching.size,
    waitedMs: clock.now() - started,
    settled: false,
    passed: false,
  };
}
