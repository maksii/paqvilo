// The observation of one Chromium page under the acceptance rules: what the page did wrong (console and page errors,
// failed requests and responses), and which of it is explained by browser evidence (replaced documents, superseded reads,
// authored aborts, expected entries). runAcceptance observes the page of a flow with it, observeContext every page of
// a project's own context. It never alters a request.
import { randomUUID } from 'node:crypto';
import { failureUrl, LOOPBACK_HOSTS, safeUrl, urlPath } from './acceptance-evidence.mjs';
import { auditQuery, hostMonotonicMs } from './audit-log.mjs';
import { compareBrowserPolicyDiagnostics, observeBrowserPolicyDiagnostics } from './browser-policy-diagnostics.mjs';
import { observeDocumentCommits } from './document-commits.mjs';
import { classifyPageErrors, topStackScript } from './expected-diagnostics.mjs';
import { observeReadAborts, oneProofPerRecord, reconcileIntentionalReadAbort } from './intentional-abort.mjs';
import { classifyNativeNetworkFailures } from './native-network-baseline.mjs';
import {
  availableDocumentTicks,
  cancelNavigationRequests,
  endedByNavigation,
  recordDocumentResponse,
  SAME_EVENT_MS,
} from './navigation-cancellations.mjs';
import { awaitNetworkQuiet, frameState } from './navigation-settle.mjs';
import { answerBy } from './page-watch.mjs';
import {
  localQuickViewUrl,
  observedQuickViewDocument,
  observeQuickViewCompatibility,
  quickViewRefreshCaller,
  reconcileQuickViewAssetReplacement,
  reconcileQuickViewLoadedAgain,
  reconcileQuickViewMove,
  reconcileQuickViewReload,
  reconcileQuickViewRemoval,
  reconcileQuickViewReplacement,
  responseTimingKey,
} from './quick-view-replacements.mjs';
import { correlateNetworkConsole, reconcileSupersededRead, recordCdpFailure } from './request-evidence.mjs';
import { simulatorBackgroundRequest } from './simulator-background-requests.mjs';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const ABORTED = 'net::ERR_ABORTED';
const MAX_SOURCE_ABORTS = 1000;
const PROOF_INTERVAL_MS = 750;
// How long a question to the page may take. A page whose script never ends does not answer at all.
const ANSWER_MS = 5000;
let answerMs = ANSWER_MS;
/**
 * For this package's tests of a page that never answers: the time such a page is given for one answer, in place of
 * ANSWER_MS, until it is set to undefined again. No part of an API.
 */
export const __testing = {
  set answerMs(ms) {
    answerMs = ms ?? ANSWER_MS;
  },
};

/** The request, response and error lists every page observation keeps. */
export const observedLists = () => ({
  consoleErrors: [],
  pageErrors: [],
  pageErrorDetails: [],
  failedRequests: [],
  failedResponses: [],
  blockedRequests: [],
  writes: [],
});

const frameOf = (request) => {
  try {
    return request.frame();
  } catch {
    return null;
  }
};
const headerOf = (headers, wanted) =>
  Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === wanted)?.[1];
const isLocalQuickView = (state, record) =>
  !state.isLive && record?.type === 'document' && Boolean(localQuickViewUrl(record.path, state.origin));

/** Resolves with `work`, or with undefined once the page has crashed: its renderer answers nothing any more. */
const unlessCrashed = (state, work) => Promise.race([work, state.crash.promise]);

// ---- documents and frames

/**
 * Releases the requests a removed frame, a replaced document or a closed page left behind. A request that already
 * failed counts only when the same event aborted it (Chromium can emit ERR_ABORTED just before it reports the event), or
 * the start of the navigation that replaced its document did; unrelated and older failures are kept.
 */
function cancelAbandoned(state, abandoned, reason, navigation) {
  const { pending, requestRecords, observation } = state;
  const requests = [...requestRecords.keys()].filter((request) => {
    const record = requestRecords.get(request);
    if (!abandoned(request, record)) return false;
    return (
      pending.has(request) ||
      (record.finished === false &&
        request.failure()?.errorText === ABORTED &&
        (navigation
          ? endedByNavigation(record, navigation.startedTicks, navigation.responseTicks)
          : performance.now() - record.endedTicks <= SAME_EVENT_MS))
    );
  });
  const cancelled = cancelNavigationRequests(requests, pending, requestRecords, { reason });
  if (!cancelled.length) return;
  observation.navigationCancelledRequests ??= [];
  observation.navigationCancelledRequests.push(...cancelled);
}

function recordDocument(state, frame, token) {
  // A document sends its first requests before its identity arrives.
  if (!state.frameDocuments.has(frame))
    for (const [request, record] of state.requestRecords)
      if (record.documentToken === undefined && frameOf(request) === frame) record.documentToken = token;
  state.frameDocuments.set(frame, token);
}

function documentReplaced(state, frame, token, startedTicks, protocol) {
  const { frameDocuments } = state;
  cancelAbandoned(
    state,
    (request, record) =>
      frameOf(request) === frame && record.documentToken === token && request.resourceType() !== 'document',
    'document-replaced',
    { startedTicks, responseTicks: availableDocumentTicks(state.documentResponses, frame, startedTicks, protocol) },
  );
  // The next requests of the frame are those of the new document.
  if (frameDocuments.get(frame) === token) frameDocuments.delete(frame);
}

function recordQuickViewFailures(state, frame) {
  const failures = state.quickViewFailures.get(frame);
  if (!failures?.length) return;
  const unmatched = failures.filter(({ record, error }) => {
    const row = observedQuickViewDocument(record, state.cdpRecords.values());
    if (!row) return true;
    row.playwrightFailure = error;
    return false;
  });
  state.quickViewFailures.set(frame, unmatched);
}

// ---- Playwright page events

function recordConsole(state, message) {
  if (message.type() !== 'error') return;
  const { observation } = state;
  const text = state.text(message.text());
  const { url, lineNumber } = message.location();
  observation.consoleErrors.push(text);
  observation.consoleMessages ??= [];
  observation.consoleMessages.push({
    text,
    argumentCount: message.args().length,
    url: url ? failureUrl(url, state) : null,
    line: lineNumber,
  });
}

function recordPageError(state, error) {
  const { observation, page, text } = state;
  observation.pageErrors.push(text(error.stack || error.message));
  observation.pageErrorDetails.push({
    name: text(error.name),
    message: text(error.message),
    stack: text(error.stack || ''),
    page: urlPath(page.url()),
    ...topStackScript(error.stack),
  });
}

function recordRequest(state, request) {
  const { observation } = state;
  const frame = frameOf(request);
  const record = {
    order: observation.resources.length + 1,
    method: request.method(),
    url: safeUrl(request.url()),
    type: request.resourceType(),
    started: Date.now(),
  };
  Object.defineProperty(record, 'documentToken', { value: state.frameDocuments.get(frame), writable: true });
  Object.defineProperty(record, 'cdpFrameId', { get: () => state.cdpFrameIds.get(frame) });
  // The runner's monotonic clock, comparable with its receipt of the CDP send (lib/intentional-abort.mjs).
  Object.defineProperty(record, 'startedTicks', { value: performance.now() });
  state.pending.set(request, record);
  state.requestRecords.set(request, record);
  const url = new URL(request.url());
  const path = url.origin === state.pathOrigin ? url.pathname + url.search : url.href;
  Object.defineProperty(record, 'path', { value: path });
  state.proofInputs.set(request, {
    method: record.method,
    path,
    startedAt: new Date(record.started).toISOString(),
    startedTicks: record.startedTicks,
    // The host's monotonic clock, shared with the loopback server's audit entries (lib/audit-log.mjs).
    startedHostMs: hostMonotonicMs(),
    parentTrace: request.headers()['x-sim-parent-trace'],
    identity: state.identity(),
    stream: record.type === 'eventsource',
  });
  observation.resources.push(record);
  if (!READ_METHODS.has(request.method())) observation.writes.push({ method: request.method(), url: record.url });
}

/** A quick-view document's own response facts, which bind it to one of several requests of the same URL. */
function recordQuickViewResponse(record, response) {
  const timing = response.request().timing();
  Object.defineProperties(record, {
    responseTiming: { value: responseTimingKey(timing.requestStart, timing.responseStart) },
    serverTraceId: { value: response.headers()['x-sim-trace-id'] },
  });
}

async function readErrorBody(state, response, failure) {
  try {
    const { error } = await response.json();
    if (error) failure.error = { code: state.text(error.code), message: state.text(error.message) };
  } catch {
    /* A body that is not JSON, or that the browser no longer has, adds nothing. */
  }
}

function recordFailedResponse(state, response, record) {
  const failure = {
    kind: 'http',
    requestKey: String(record?.order ?? ''),
    method: response.request().method(),
    url: failureUrl(response.url(), state),
    status: response.status(),
  };
  state.observation.failedResponses.push(failure);
  if (!state.isLive && response.headers()['content-type']?.includes('application/json'))
    state.responseObservations.push(readErrorBody(state, response, failure));
}

function recordResponse(state, response) {
  const { observation, noContentRequests } = state;
  const request = response.request();
  const record = state.pending.get(request);
  if (record) {
    record.status = response.status();
    recordDocumentResponse(state.documentResponses, frameOf(request), record);
    if (isLocalQuickView(state, record)) recordQuickViewResponse(record, response);
  }
  // A 204/205 navigation keeps the current document. Chromium ends it with requestfailed (ERR_ABORTED) or
  // requestfinished depending on timing, so it is classified here, once, from its status.
  if (request.isNavigationRequest() && [204, 205].includes(response.status())) {
    noContentRequests.add(request);
    observation.noContentNavigations ??= [];
    observation.noContentNavigations.push({
      method: request.method(),
      url: failureUrl(response.url(), state),
      status: response.status(),
    });
  }
  if (response.status() >= 400) recordFailedResponse(state, response, record);
}

/** A local page's request to another host, which the refusing proxy of an acceptance run (or the host) ended. */
function recordBlockedRequest(state, request) {
  let target;
  try {
    target = new URL(request.url());
  } catch {
    return;
  }
  // Match the proxy's exact bypass hosts. A different loopback origin can
  // fail or be abandoned by its document without being refused by the proxy.
  if (/^(https?|wss?):$/.test(target.protocol) && !LOOPBACK_HOSTS.includes(target.hostname))
    state.observation.blockedRequests.push({ method: request.method(), url: safeUrl(request.url()) });
}

function recordFailure(state, request) {
  const { observation, quickViewFailures } = state;
  const record = state.requestRecords.get(request);
  const requestKey = String(record?.order ?? '');
  const error = state.text(request.failure()?.errorText);
  const frame = isLocalQuickView(state, record) ? frameOf(request) : null;
  if (frame) {
    quickViewFailures.set(frame, [...(quickViewFailures.get(frame) ?? []), { record, error }]);
    recordQuickViewFailures(state, frame);
  }
  if (!state.isLive) recordBlockedRequest(state, request);
  const response = observation.failedResponses.find((item) => item.requestKey === requestKey);
  // The response already recorded it; Chromium aborts the navigation that has no document to commit.
  if (state.noContentRequests.has(request) && request.failure()?.errorText === ABORTED) return;
  observation.failedRequests.push({
    kind: 'network',
    requestKey,
    method: request.method(),
    url: failureUrl(request.url(), state),
    status: record?.status,
    error,
    errorText: error,
    ...(response
      ? {
          correlatedResponse: {
            requestKey,
            method: response.method,
            url: response.url,
            status: response.status,
          },
        }
      : {}),
  });
}

function recordEnd(state, request, finished) {
  const record = state.requestRecords.get(request);
  if (!record) return;
  // The receipt of the end, on the runner's monotonic clock. The removal of the frame can be reported first, which
  // releases the request (cancelAbandoned): the proof of a given-up quick view still needs this receipt.
  Object.defineProperty(record, 'endedTicks', { value: performance.now() });
  if (!state.pending.has(request)) return;
  // endedAt stays the reported wall timestamp.
  record.durationMs = Math.round(record.endedTicks - record.startedTicks);
  record.endedAt = Date.now();
  record.finished = finished;
  state.pending.delete(request);
}

const isBlank = (url) => url === '' || /^about:blank(?:[?#]|$)/i.test(url);

const pageHandlers = (state) => ({
  framenavigated: (frame) => {
    if (frame === state.page.mainFrame() && !isBlank(frame.url())) state.showedDocument = true;
  },
  console: (message) => recordConsole(state, message),
  pageerror: (error) => recordPageError(state, error),
  request: (request) => recordRequest(state, request),
  response: (response) => recordResponse(state, response),
  requestfinished: (request) => recordEnd(state, request, true),
  requestfailed: (request) => {
    recordFailure(state, request);
    recordEnd(state, request, false);
  },
  framedetached: (frame) => cancelAbandoned(state, (request) => frameOf(request) === frame, 'frame-detached'),
  // Requests of a crashed page never end. The crash itself fails the page.
  crash: () => {
    state.crash.happened = true;
    state.crash.resolve();
    cancelAbandoned(state, () => true, 'page-crashed');
  },
  // A page the project opened can close itself: its open requests end with it, as those of a removed frame do.
  ...(state.opened ? { close: () => cancelAbandoned(state, () => true, 'page-closed') } : {}),
});

// ---- CDP events of the observer's own session

function recordCdpRequest(state, event) {
  const { origin, isLive } = state;
  if (event.type === 'Script') state.quickViewCompatibility?.consider(event.request.url);
  let url;
  try {
    url = new URL(event.request.url);
  } catch {
    return;
  }
  state.holds?.sent(event);
  const record = {
    requestId: event.requestId,
    loaderId: event.loaderId,
    frameId: event.frameId,
    type: event.type,
    path: url.origin === state.pathOrigin ? url.pathname + url.search : url.href,
    method: event.request.method,
    ...(event.redirectResponse ? { redirected: true } : {}),
    startedAt: new Date(event.wallTime * 1000).toISOString(),
    startedTimestamp: event.timestamp,
    // The runner's receipt on its monotonic clock, comparable with its Playwright request events (lib/request-evidence.mjs).
    observedTicks: performance.now(),
    parentTrace: headerOf(event.request.headers, 'x-sim-parent-trace'),
  };
  Object.defineProperty(record, 'quickViewScriptId', {
    value: !isLive && event.type === 'Document' ? quickViewRefreshCaller(event.initiator, origin) : null,
  });
  state.cdpRecords.set(event.requestId, record);
}

function recordCdpResponse(state, event) {
  state.holds?.answered(event);
  const record = state.cdpRecords.get(event.requestId);
  if (!record) return;
  const { status, mimeType, timing, headers } = event.response;
  record.status = status;
  record.mimeType = mimeType;
  if (!state.isLive && event.type === 'Document' && localQuickViewUrl(record.path, state.origin))
    record.responseTiming = responseTimingKey(timing?.sendStart, timing?.receiveHeadersEnd);
  record.serverTraceId = headerOf(headers, 'x-sim-trace-id');
}

// Edge isolates a cross-origin loopback child into its own renderer: this session sees its document
// request, then a "swap" detach, and the request's end reaches only the child's own target.
function recordHandOff(state, { frameId, reason }) {
  if (reason !== 'swap') return;
  for (const record of state.cdpRecords.values())
    if (record.frameId === frameId && record.type === 'Document' && record.finishedTimestamp === undefined)
      record.handedOff = true;
}

const recordFrameEvent = (state, event, identity) =>
  state.frameEvents.push({
    event,
    observedAt: new Date().toISOString(),
    observedTicks: performance.now(),
    ...identity,
  });

function recordRequestedNavigation(state, { frameId, reason, url }) {
  const event = { event: 'frameRequestedNavigation', frameId, reason, observedTicks: performance.now() };
  const quickView = localQuickViewUrl(url, state.origin);
  Object.defineProperty(event, 'path', { value: quickView ? quickView.pathname + quickView.search : null });
  state.frameEvents.push(event);
}

const cdpHandlers = (state) => ({
  'Page.frameAttached': ({ frameId, parentFrameId, reason }) =>
    recordFrameEvent(state, 'frameAttached', { frameId, parentFrameId, reason }),
  'Page.frameDetached': (event) => {
    recordHandOff(state, event);
    const { frameId, parentFrameId, reason } = event;
    recordFrameEvent(state, 'frameDetached', { frameId, parentFrameId, reason });
  },
  'Page.frameNavigated': ({ frame }) =>
    recordFrameEvent(state, 'frameNavigated', {
      frameId: frame.id,
      parentFrameId: frame.parentId,
      loaderId: frame.loaderId,
    }),
  ...(state.isLive ? {} : { 'Page.frameRequestedNavigation': (event) => recordRequestedNavigation(state, event) }),
  'Network.requestWillBeSent': (event) => recordCdpRequest(state, event),
  'Network.responseReceived': (event) => recordCdpResponse(state, event),
  'Network.loadingFinished': ({ requestId, timestamp }) => {
    const record = state.cdpRecords.get(requestId);
    if (record) record.finishedTimestamp = timestamp;
    state.holds?.ended(requestId);
  },
  'Network.loadingFailed': (event) => {
    state.holds?.ended(event.requestId);
    recordCdpFailure(state.cdpRecords.get(event.requestId), event);
  },
});

function listen(state, emitter, handlers) {
  for (const [event, handler] of Object.entries(handlers)) {
    emitter.on(event, handler);
    state.listeners.push([emitter, event, handler]);
  }
}

// ---- attachment

async function observeAuthoredAborts(state) {
  const { page, sourceAborts, text, opened } = state;
  // A project's page can be observed more than once, and Playwright refuses a second binding of one name.
  const binding = '__simObserveReadAbort' + (opened ? randomUUID().replaceAll('-', '') : '');
  const report = (_source, value) => {
    if (sourceAborts.length >= MAX_SOURCE_ABORTS) return;
    if (value && typeof value.url === 'string' && typeof value.stack === 'string')
      sourceAborts.push({ ...value, url: failureUrl(value.url), stack: text(value.stack).slice(0, 10000) });
  };
  state.disposables.push(await page.exposeBinding(binding, report));
  state.disposables.unshift(await page.addInitScript(observeReadAborts, binding));
  if (opened) for (const frame of page.frames()) void frame.evaluate(observeReadAborts, binding).catch(() => {});
}

async function attach(state) {
  const { page, origin, isLive, policyBaseline } = state;
  if (!isLive) await observeAuthoredAborts(state);
  const cdp = await page.context().newCDPSession(page);
  state.cdp = cdp;
  state.quickViewCompatibility = isLive ? null : observeQuickViewCompatibility(cdp, origin);
  if (!isLive && policyBaseline) state.policyObserver = await observeBrowserPolicyDiagnostics(page, { origin });
  listen(state, cdp, cdpHandlers(state));
  await cdp.send('Network.enable');
  await cdp.send('Page.enable');
  state.stopDocuments = await observeDocumentCommits(page, cdp, {
    document: (frame, token) => recordDocument(state, frame, token),
    ready: (frame, _token, frameId) => {
      state.cdpFrameIds.set(frame, frameId);
      recordQuickViewFailures(state, frame);
    },
    commit: (frame, token, startedTicks, protocol) => documentReplaced(state, frame, token, startedTicks, protocol),
    commitUnidentified: (frame, startedTicks, protocol) =>
      documentReplaced(state, frame, state.frameDocuments.get(frame), startedTicks, protocol),
    current: state.opened,
  });
  await state.holds?.attach(state);
}

/**
 * Removes everything attach() added; false when the page did not answer within `ms` and keeps its page scripts. What cannot
 * be removed does not stop the rest: the first such error is thrown at the end.
 */
async function detach(state, ms) {
  for (const [emitter, event, handler] of state.listeners.splice(0)) emitter.off(event, handler);
  const errors = [];
  const attempt = async (work) => {
    try {
      await work();
    } catch (error) {
      errors.push(error);
    }
  };
  const removeScripts = async () => {
    errors.push(...((await state.stopDocuments?.()) ?? []));
    for (const disposable of state.disposables.splice(0)) await attempt(() => disposable?.dispose?.());
  };
  const endSessions = async () => {
    // A second detach() finds only what an attachment added after the first.
    const { policyObserver, cdp } = state;
    state.policyObserver = state.cdp = null;
    await attempt(() => policyObserver?.dispose());
    await attempt(() => cdp?.detach());
  };
  const deadline = Date.now() + ms;
  const scripts = await answerBy(removeScripts(), deadline);
  // Also for a page that keeps its scripts: the browser ends the session as soon as the page answers.
  const sessions = await answerBy(endSessions(), deadline);
  if (errors.length) throw errors[0];
  return !scripts.late && !sessions.late;
}

// ---- settling

// Every task (and, in a visible document, animation frame) the page had queued has run. A hidden document runs no
// animation frames, so it waits for a task only. `until` bounds the turn: a page that never answers ends at it, with
// false. A new window that only saved a file never gets a document: it has no address, runs nothing and would never
// answer.
function pageTurn({ page }, until = Infinity) {
  if (page.url() === '') return Promise.resolve();
  const turn = page.evaluate(
    () =>
      new Promise((resolve) =>
        document.visibilityState === 'hidden'
          ? setTimeout(resolve, 0)
          : requestAnimationFrame(() => setTimeout(resolve, 0)),
      ),
  );
  if (!Number.isFinite(until)) return turn;
  let timer;
  return Promise.race([
    turn,
    new Promise((resolve) => (timer = setTimeout(() => resolve(false), Math.max(0, until - Date.now())))),
  ]).finally(() => clearTimeout(timer));
}

const activeRequests = (state) =>
  [...state.pending.values()].filter(
    (record) => record.type !== 'eventsource' && !simulatorBackgroundRequest(record.url, state.origin),
  );

/** Waits for the page's requests to end and for the work their callbacks queue; false when `deadline` came first. */
async function quiet(state, deadline) {
  let lastProofCheck = 0;
  // Native save callbacks can schedule a subgrid refresh after the modal
  // closes. Observe that work before initiating another navigation.
  for (;;) {
    while (activeRequests(state).length && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, deadline - Date.now())));
      if (!state.isLive && Date.now() < deadline && Date.now() - lastProofCheck > PROOF_INTERVAL_MS) {
        lastProofCheck = Date.now();
        await reconcilePending(state, deadline);
      }
    }
    if (Date.now() >= deadline) return !activeRequests(state).length;
    const count = state.pending.size;
    if ((await pageTurn(state, deadline).catch(() => {})) === false) return false;
    if (state.pending.size === count && !activeRequests(state).length) return true;
  }
}

/** Records how long the page's load-time work took (bounded by `timeout`); it never fails the caller. */
async function loadQuiet(state, timeout) {
  const { page, observation, cdpRecords, frameEvents, origin } = state;
  const waited = await awaitNetworkQuiet(() => [...cdpRecords.values()], {
    frames: () => frameState(frameEvents),
    timeout,
    ignore: (row) => row.playwrightFailure || simulatorBackgroundRequest(row.url ?? row.path, origin),
    roundTrip: (until) => pageTurn(state, until),
  });
  observation.loadWaits ??= [];
  observation.loadWaits.push({ url: safeUrl(page.url()), ...waited });
}

const flattenFrameTree = (node) => [node.frame, ...(node.childFrames ?? []).flatMap(flattenFrameTree)];

/**
 * Reconciles the pending reads with the simulator's audit export and the page's frame tree. A failed export leaves
 * them as they are; the next check asks again. The runtime and the page are given until `deadline` for their answers, and
 * the page never longer than one answer may take: a wait with its own limit ends at that limit, whoever does not answer,
 * and nothing is asked after it.
 */
async function reconcilePending(state, deadline = Infinity) {
  const { cdp, observation, pending, proofInputs, cdpRecords, frameEvents } = state;
  const before = hostMonotonicMs();
  const audit = await state.readAudit(deadline);
  if (!audit || !cdp || Date.now() >= deadline) return;
  // The server read its host clock while serving: inside this bracket it is the runner's clock (not another VM's).
  const sharedHostClock = audit.hostMs >= before && audit.hostMs <= hostMonotonicMs();
  const answer = cdp.send('Page.getFrameTree').catch((error) => {
    // A page the project owns can close at any time; its reads then stay unexplained.
    if (!state.opened) throw error;
  });
  // The answer comes from the page, which may be busy: the next check asks again.
  const { value: tree } = await answerBy(unlessCrashed(state, answer), Math.min(deadline, Date.now() + answerMs));
  if (!tree) return;
  const currentFrames = flattenFrameTree(tree.frameTree);
  observation.finalFrameTree = currentFrames.map(({ id, parentId, loaderId }) => ({ id, parentId, loaderId }));
  const identity = await state.currentIdentity(deadline);
  if (Date.now() >= deadline) return;
  const found = [];
  for (const [request, record] of pending) {
    const proof = reconcileSupersededRead(proofInputs.get(request), {
      cdpRecords: [...cdpRecords.values()],
      audit,
      origin: state.origin,
      identity,
      frameEvents,
      currentFrames,
      sharedHostClock,
    });
    if (proof) found.push({ request, record, proof });
  }
  releaseProvenReads(state, found);
}

function releaseProvenReads({ observation, pending }, found) {
  // A browser record proves one pending read at most, also across checks.
  const claimed = new Set((observation.supersededReads ?? []).map((proof) => proof.requestId));
  const proofs = found.map((row) => row.proof);
  const proven = new Set(oneProofPerRecord(proofs, claimed));
  for (const { request, record, proof } of found) {
    if (!proven.has(proof)) continue;
    record.navigationObservation = proof;
    observation.supersededReads ??= [];
    observation.supersededReads.push(proof);
    pending.delete(request);
  }
}

// ---- classification

function unexplainedFailures(state, target) {
  const cancelled = target.navigationCancelledRequests ?? [];
  // The browser ends the request of a document that it saves as a file: its page keeps the document it shows.
  const saved = new Set([...state.downloads].map((request) => String(state.requestRecords.get(request)?.order)));
  const downloads = target.failedRequests.filter(
    (failure) => failure.errorText === ABORTED && saved.has(failure.requestKey),
  );
  if (downloads.length) target.downloads = downloads.map(({ requestKey, url }) => ({ requestKey, url }));
  return target.failedRequests.filter((failure) => {
    if (downloads.includes(failure)) return false;
    if (isLocalQuickView(state, target.resources[Number(failure.requestKey) - 1])) return true;
    if (simulatorBackgroundRequest(failure.url, state.origin)) return false;
    return !(failure.errorText === ABORTED && cancelled.some(({ requestKey }) => requestKey === failure.requestKey));
  });
}

function quickViewProof(state, target, failure) {
  const request = target.resources[Number(failure.requestKey) - 1];
  const evidence = {
    request,
    requests: target.resources,
    rows: [...state.cdpRecords.values()],
    events: state.frameEvents,
    origin: state.origin,
  };
  if (!isLocalQuickView(state, request)) return reconcileQuickViewAssetReplacement(failure, evidence);
  return (
    reconcileQuickViewReplacement(failure, evidence) ??
    reconcileQuickViewMove(failure, evidence) ??
    reconcileQuickViewLoadedAgain(failure, evidence) ??
    reconcileQuickViewReload(failure, evidence) ??
    reconcileQuickViewRemoval(failure, evidence)
  );
}

/** The failed requests no browser evidence explains; the proofs of the others are recorded in `target`. */
async function classifyRequests(state, target, deadline) {
  let unexpected = unexplainedFailures(state, target);
  target.sourceAborts = state.sourceAborts;
  target.sourceCancelledReads = [];
  if (state.isLive) return unexpected;
  const rows = [...state.cdpRecords.values()];
  await state.quickViewCompatibility?.verify(rows, deadline);
  const quickViews = unexpected.map((failure) => quickViewProof(state, target, failure));
  const quickViewProofs = oneProofPerRecord(quickViews.filter(Boolean));
  if (quickViewProofs.length) {
    const removals = quickViewProofs.filter(({ removal }) => removal);
    const replacements = quickViewProofs.filter(({ removal }) => !removal);
    if (replacements.length) target.quickViewReplacements = replacements;
    if (removals.length) target.quickViewRemovals = removals;
    const provenKeys = new Set(quickViewProofs.map((proof) => proof.requestKey));
    unexpected = unexpected.filter((failure) => !provenKeys.has(failure.requestKey));
  }
  const proofs = unexpected.map((failure) =>
    reconcileIntentionalReadAbort(failure, {
      resources: target.resources,
      cdpRecords: rows,
      sourceAborts: state.sourceAborts,
      origin: state.origin,
    }),
  );
  const proven = new Set(oneProofPerRecord(proofs.filter(Boolean)));
  target.sourceCancelledReads.push(...proven);
  return unexpected.filter((_failure, index) => !proven.has(proofs[index]));
}

async function compareNativeNetwork(target, failures, baseline) {
  const compared = await classifyNativeNetworkFailures(failures, baseline);
  target.nativeNetworkComparison = compared;
  if (!compared.validation.valid)
    throw new Error(
      'Native network observation became invalid: ' +
        compared.validation.diagnostics.map((item) => item.code).join(', '),
    );
  return compared.unexpectedFailures;
}

async function expectedPolicyMessages(state, target, messages) {
  if (!state.policyObserver) return new Set();
  const local = await state.policyObserver.report();
  const comparison = compareBrowserPolicyDiagnostics(messages, local, state.policyBaseline);
  target.nativeBrowserDiagnosticComparison = { valid: comparison.valid, local, classified: comparison.proof };
  return comparison.expected;
}

/**
 * The browser's own request (CDP type Other, such as /favicon.ico) a console message reports. It is not a page
 * request; its HTTP console diagnostic is recorded but is not a flow failure.
 */
function browserRequestOf(state, message) {
  if (message.argumentCount !== 0 || !message.url) return undefined;
  const status = Number(/status of (\d{3})/.exec(message.text ?? '')?.[1]);
  const matched = [...state.cdpRecords.values()].some((candidate) => {
    try {
      return (
        candidate.type === 'Other' &&
        candidate.status === status &&
        failureUrl(new URL(candidate.path, state.origin).href, state) === message.url
      );
    } catch {
      return false;
    }
  });
  if (!matched) return undefined;
  // The CDP record keeps the original query for matching. Only the redacted address belongs in the report.
  const path = message.url.startsWith(state.pathOrigin + '/')
    ? message.url.slice(state.pathOrigin.length)
    : message.url;
  return { console: message, path, status };
}

function classifyConsoleMessage(state, target, message, expectedConsole) {
  const entry = expectedConsole.get(message.text);
  if (entry) {
    entry.matched += 1;
    target.expectedConsole ??= [];
    target.expectedConsole.push({ text: message.text, url: message.url, id: entry.id, evidence: entry.evidence });
    return;
  }
  const duplicate = correlateNetworkConsole(message, target.failedResponses);
  if (duplicate) {
    target.duplicateNetworkConsole.push(duplicate);
    return;
  }
  const own = browserRequestOf(state, message);
  if (own) {
    target.browserRequestConsole ??= [];
    target.browserRequestConsole.push(own);
  } else target.unexpectedConsoleErrors.push(message);
}

async function classifyConsole(state, target, expectedConsole) {
  target.duplicateNetworkConsole = [];
  target.unexpectedConsoleErrors = [];
  const messages = target.consoleMessages ?? [];
  const policy = await expectedPolicyMessages(state, target, messages);
  for (const message of messages)
    if (!policy.has(message)) classifyConsoleMessage(state, target, message, expectedConsole);
}

/**
 * Applies the pass rules to the lists observed so far and records the explanations in `target` (the observation itself,
 * or a copy of it for a report that can be asked for again). Matched expectations count in the entries passed in.
 * The page is asked nothing that it has to answer after `deadline`.
 * @returns the names of the lists that fail the page, with the unexplained requests and responses.
 */
async function classify(
  state,
  target,
  { expectedConsole, expectedPageErrors, flow, allowedHttpStatuses = [], networkBaseline, deadline },
) {
  let requests = await classifyRequests(state, target, deadline);
  let responses = target.failedResponses;
  if (!state.isLive && networkBaseline) {
    const unexpected = await compareNativeNetwork(target, [...requests, ...responses], networkBaseline);
    requests = unexpected.filter((item) => item.kind === 'network');
    responses = unexpected.filter((item) => item.kind === 'http');
  }
  // Only the responses: Chromium also aborts a script or stylesheet that answers with an error status, and that failed
  // request still tells a missing asset of the page from an answer the caller allows.
  responses = responses.filter((response) => !allowedHttpStatuses.includes(response.status));
  await classifyConsole(state, target, expectedConsole);
  classifyPageErrors(target, expectedPageErrors, { flow, text: state.expectedText });
  const failures = [
    ['crashed', state.crash.happened ? [true] : []],
    ['pageErrors', target.unexpectedPageErrors],
    ['blockedRequests', target.blockedRequests],
    ['popups', target.popups],
    ['consoleErrors', target.unexpectedConsoleErrors],
    ['failedRequests', requests],
    ['failedResponses', responses],
  ]
    .filter(([, rows]) => rows?.length)
    .map(([name]) => name);
  return { failures, requests, responses };
}

/**
 * Observes `page`. Its Playwright events are recorded from this call on; attach() adds the browser evidence that
 * explains failures and is awaited before the page is driven.
 *
 * - `origin`: the portal; `isLive`: it is not a local runtime, so URLs keep parameter names only and nothing is read
 *   from it. `pathOrigin`: the origin whose requests are recorded by path (default `origin`).
 * - `observation`: the object the lists are kept in. `text`: the redaction of messages; `expectedText`: the same for
 *   the messages of expected page errors, where the caller's entries hold the original text.
 * - `opened`: a page the project owns. It may show a document already, and it may close itself.
 * - `identity()`: the visitor at the time of a request; `currentIdentity(deadline)`: the visitor now;
 *   `readAudit(deadline)`: the simulator's audit export, or null. Neither asks or waits after `deadline`.
 * - `downloads`: the requests of the documents the browser context saved as files (page-watch.mjs collects them).
 * - `holds`: the runner's navigation holds (navigation-holds.mjs); an observer without them never pauses a request.
 */
export function createPageObserver(
  page,
  {
    origin,
    isLive = false,
    pathOrigin = origin,
    observation,
    text,
    expectedText = (message) => message,
    opened = false,
    identity = () => undefined,
    currentIdentity = async () => identity(),
    readAudit,
    policyBaseline = null,
    downloads = new Set(),
    holds = null,
  },
) {
  const state = {
    page,
    origin,
    isLive,
    pathOrigin,
    observation,
    text,
    expectedText,
    opened,
    identity,
    currentIdentity,
    readAudit,
    policyBaseline,
    downloads,
    holds,
    cdp: null,
    quickViewCompatibility: null,
    policyObserver: null,
    stopDocuments: null,
    showedDocument: !isBlank(page.url()),
    crash: { happened: false, ...Promise.withResolvers() },
    pending: new Map(),
    requestRecords: new Map(),
    proofInputs: new Map(),
    cdpRecords: new Map(),
    frameEvents: [],
    sourceAborts: [],
    /** @type {Promise<unknown>[]} */
    responseObservations: [],
    noContentRequests: new WeakSet(),
    frameDocuments: new WeakMap(),
    documentResponses: new WeakMap(),
    cdpFrameIds: new WeakMap(),
    quickViewFailures: new WeakMap(),
    listeners: [],
    disposables: [],
  };
  const handlers = pageHandlers(state);
  listen(state, page, handlers);
  const pendingRequests = (records) =>
    records.map((record) => ({ ...record, elapsedMs: Math.round(performance.now() - record.startedTicks) }));
  return {
    page,
    observation,
    attach: () => unlessCrashed(state, attach(state)),
    /** Hands over an event of this page that was observed before the page was known. */
    replay: (event, value) => handlers[event](value),
    active: () => activeRequests(state),
    crashed: () => state.crash.happened,
    /** Whether the page ever showed something else than the empty document it opens with. */
    showedDocument: () => state.showedDocument || !isBlank(page.url()),
    /** Grows with every request that starts or ends, so two equal readings enclose no request event. */
    activity: () => 2 * observation.resources.length - state.pending.size,
    pendingRequests: () => pendingRequests([...state.pending.values()]),
    activePending: () => pendingRequests(activeRequests(state)),
    quiet: (deadline) => quiet(state, deadline),
    loadQuiet: (timeout) => loadQuiet(state, timeout),
    reconcilePending: (deadline) => reconcilePending(state, deadline),
    /** Waits for the error bodies the page received; one that a stopped page never hands over is left out. */
    responsesRead: (deadline = Date.now() + ANSWER_MS) =>
      answerBy(Promise.allSettled(state.responseObservations), deadline),
    /** Resolves the policy queries of the current document before the next action can replace it. */
    policyReport: () => state.policyObserver?.report(),
    classify: (target, rules) => classify(state, target, rules),
    /** The browser's own network records of the page, with the query values an audit entry may hold. */
    networkEvidence: () => ({
      records: [...state.cdpRecords.values()].map((record) => {
        const url = new URL(record.path, origin);
        return { ...record, path: url.pathname, query: auditQuery(url.searchParams) };
      }),
      frameEvents: state.frameEvents,
    }),
    disposePolicyObserver: () => state.policyObserver?.dispose(),
    /** Ends the observation; resolves with false when the page did not answer within `ms`. */
    detach: (ms = ANSWER_MS) => unlessCrashed(state, detach(state, ms)),
  };
}
