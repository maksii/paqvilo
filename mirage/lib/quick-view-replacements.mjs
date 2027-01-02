import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { sameSendReceipt } from './intentional-abort.mjs';
import { answerBy } from './page-watch.mjs';

const quickPath = /^\/_portal\/quickform-template-path\/[0-9a-f-]{36}\/?$/i;
const compatPath = '/xrm-adx/js/crmentityformview.js';
const localHeadAsset = /^\/_sim-local\/head\/\d+\.(?:css|js)$/;
const identityKeys = ['entityid', 'entityname', 'formname', 'controlid'];
const primaryKey = 'entityprimarykeyname';

export function localQuickViewUrl(value, origin) {
  try {
    const url = new URL(value, origin);
    return url.origin === origin && quickPath.test(url.pathname) ? url : null;
  } catch {
    return null;
  }
}

/** Identify the script executing the bound startup refresh. Lookup changes have a different stack. */
export function quickViewRefreshCaller(initiator, origin) {
  const calls = initiator?.stack?.callFrames;
  if (initiator?.type !== 'script' || !calls) return null;
  const compat = origin + compatPath;
  // Mirage's local-origin wrapper can appear above the compatibility call that sets the frame URL.
  const start = calls.findIndex((call) => call.functionName === 'refreshQuickView' && call.url === compat);
  if (start < 0) return null;
  const scriptId = calls[start].scriptId;
  const startup = ['refreshQuickViews', 'refreshBound'].every((name, index) => {
    const call = calls[start + index + 1];
    return call?.functionName === name && call.url === compat && call.scriptId === scriptId;
  });
  return startup ? scriptId : null;
}

// How long the browser gets to name the scripts of the page.
const ANSWER_MS = 5000;

/** Attribute startup frames to the executable compatibility asset installed with the runner. */
export function observeQuickViewCompatibility(cdp, origin) {
  const scripts = new Map();
  let ready;
  cdp.on('Debugger.scriptParsed', (script) => {
    if (
      script.url === origin + compatPath &&
      script.embedderName === script.url &&
      !script.hasSourceURL &&
      !script.isLiveEdit &&
      script.startLine === 0 &&
      script.startColumn === 0 &&
      script.executionContextAuxData?.isDefault
    )
      scripts.set(script.scriptId, script.hash);
  });
  return {
    consider(url) {
      if (url !== origin + compatPath) return;
      ready ??= Promise.all([
        // Both commands leave in this order, so an authored `debugger` statement never pauses the page.
        cdp.send('Debugger.setSkipAllPauses', { skip: true }),
        cdp.send('Debugger.enable'),
        readFile(new URL('./crmentityformview-compat.js', import.meta.url)),
      ])
        .then(([, , bytes]) => createHash('sha256').update(bytes).digest('hex'))
        .catch(() => null);
    },
    async verify(rows, deadline = Infinity) {
      // A page whose script never ends does not answer: its replacements stay unproven.
      const { value: digest } = await answerBy(Promise.resolve(ready), Math.min(Date.now() + ANSWER_MS, deadline));
      if (!digest) return;
      for (const row of rows) if (scripts.get(row.quickViewScriptId) === digest) row.quickViewRefresh = digest;
    },
  };
}

function bindings(url, withProfile) {
  const params = url.searchParams;
  const names = withProfile ? [...identityKeys, primaryKey, 'isprofilepage', 'lang'] : [...identityKeys, primaryKey];
  if (params.size !== names.length || names.some((name) => params.getAll(name).length !== 1)) return null;
  if (identityKeys.some((name) => !params.get(name))) return null;
  if (withProfile && (params.get('isprofilepage') !== 'false' || !params.get('lang'))) return null;
  return params;
}

function sameBinding(initial, replacement, origin) {
  const url = localQuickViewUrl(replacement.path, origin);
  if (url?.pathname !== initial.pathname) return false;
  const withProfile = initial.searchParams.has('isprofilepage');
  const before = bindings(initial, withProfile);
  const after = bindings(url, false);
  // The client leaves the primary key name empty when it rebuilds the URL.
  return (
    before &&
    after &&
    identityKeys.every((name) => before.get(name) === after.get(name)) &&
    (!after.get(primaryKey) || before.get(primaryKey) === after.get(primaryKey))
  );
}

/**
 * A response's send and header times on the browser's monotonic clock, relative to the request. The browser gives every
 * DevTools session the same values. Its wall clock reading of a request differs between sessions: it is taken for each.
 */
export const responseTimingKey = (sent, headers) => (sent >= 0 && headers >= 0 ? `${sent} ${headers}` : null);

/**
 * The browser's own row of a document request. `requests` are all requests of the page: both lists follow the order of
 * the browser, so they also tell apart loads of one address that were given up before any of them had a response.
 */
export function observedQuickViewDocument(request, rows, requests = []) {
  const matching = [...rows].filter(
    (row) =>
      row.path === request.path &&
      row.method === request.method &&
      row.type === 'Document' &&
      (!request.cdpFrameId || row.frameId === request.cdpFrameId) &&
      sameSendReceipt(request.startedTicks, row.observedTicks),
  );
  if (matching.length === 1) return matching[0];
  // Bootstrap 3 may reissue the browser's exact URL after an encoded space in the markup
  // becomes literal in the iframe attribute. Bind repeated URLs by the response/send the two clients saw.
  const sameResponse = matching.filter(
    (row) =>
      row.status === request.status &&
      (request.serverTraceId
        ? row.serverTraceId === request.serverTraceId
        : request.status === undefined || (request.responseTiming && row.responseTiming === request.responseTiming)),
  );
  if (sameResponse.length < 2) return sameResponse[0] ?? null;
  const sameAddress = (load) =>
    load.path === request.path && load.method === request.method && load.type?.toLowerCase() === 'document';
  const asked = requests.filter(sameAddress);
  const sent = [...rows].filter(sameAddress);
  const row = asked.length === sent.length ? sent[asked.indexOf(request)] : null;
  return sameResponse.includes(row) ? row : null;
}

const documentsBefore = (row, rows) =>
  rows.filter(
    (prior) =>
      prior.type === 'Document' && prior.frameId === row.frameId && prior.startedTimestamp < row.startedTimestamp,
  );

/** The first load of the frame, or the last of several loads of that same address which the page started in a row. */
function predecessorOf(request, { rows, events, requests }) {
  const row = observedQuickViewDocument(request, rows, requests);
  if (!row) return null;
  if (row.redirected || row.quickViewRefresh || !row.frameId || !row.loaderId || row.finishedTimestamp !== undefined)
    return null;
  if (row.failure && row.failure !== 'net::ERR_ABORTED') return null;
  if (row.status !== undefined && (row.status !== 200 || row.mimeType !== 'text/html')) return null;
  return documentsBefore(row, rows).every(
    (prior) => abandonedDocument(prior) && documentLoadedAgain(prior, rows, events),
  )
    ? row
    : null;
}

/** A document of the frame that replaced `before` and was completely received: HTTP 200 HTML, without a redirect. */
const completedDocument = (row, before) =>
  row.method === 'GET' &&
  !row.redirected &&
  Boolean(row.loaderId) &&
  row.loaderId !== before.loaderId &&
  row.status === 200 &&
  row.mimeType === 'text/html' &&
  !row.failure &&
  !row.playwrightFailure &&
  Number.isFinite(row.finishedTimestamp) &&
  row.finishedTimestamp >= row.startedTimestamp;

const nextDocument = (before, rows) =>
  rows.find(
    (row) =>
      row.type === 'Document' && row.frameId === before.frameId && row.startedTimestamp > before.startedTimestamp,
  );

function completedReplacement(before, rows) {
  const next = nextDocument(before, rows);
  return next?.quickViewRefresh && completedDocument(next, before) ? next : null;
}

function replacementLifecycle(before, next, rows, events) {
  const frameEvents = events.filter(
    (event) => event.frameId === before.frameId && event.observedTicks >= before.observedTicks,
  );
  const navigation = frameEvents.find((event) => event.event === 'frameRequestedNavigation');
  if (
    navigation?.reason !== 'scriptInitiated' ||
    navigation.path !== next.path ||
    navigation.observedTicks > next.observedTicks
  )
    return null;
  const commit = frameEvents.find(
    (event) => event.event === 'frameNavigated' && event.observedTicks >= navigation.observedTicks,
  );
  if (commit?.loaderId !== next.loaderId || !commit.parentFrameId || commit.observedTicks < next.observedTicks)
    return null;
  if (
    frameEvents.some(
      (event) =>
        event.observedTicks <= commit.observedTicks &&
        (event.event === 'frameDetached' || (event.event === 'frameRequestedNavigation' && event !== navigation)),
    ) ||
    rows.some(
      (row) =>
        row !== before &&
        row !== next &&
        row.type === 'Document' &&
        row.frameId === before.frameId &&
        row.observedTicks >= navigation.observedTicks &&
        row.observedTicks <= commit.observedTicks,
    )
  )
    return null;
  const priorCommits = frameEvents.filter(
    (event) => event.event === 'frameNavigated' && event.observedTicks < navigation.observedTicks,
  );
  return { navigation, commit, priorCommits };
}

/** `endedTicks`: when the load of `before` ended, or null when the browser did not report it. */
function replacementCommit(before, next, endedTicks, { rows, events }) {
  const lifecycle = replacementLifecycle(before, next, rows, events);
  if (!lifecycle) return null;
  const { navigation, commit, priorCommits } = lifecycle;
  const endedWith = (ticks) => endedTicks === null || sameSendReceipt(endedTicks, ticks);
  if (!priorCommits.length) return endedWith(navigation.observedTicks) ? commit : null;
  const [predecessorCommit] = priorCommits;
  // A committed document can stream until the successor commits. Correlate its abort with that
  // transition, since CDP can omit loadingFailed for the committed predecessor.
  const protocolAgrees =
    before.failure === undefined ||
    (before.failedTimestamp >= next.startedTimestamp &&
      sameSendReceipt(before.failedObservedTicks, commit.observedTicks));
  return priorCommits.length === 1 &&
    predecessorCommit.loaderId === before.loaderId &&
    predecessorCommit.parentFrameId === commit.parentFrameId &&
    before.status === 200 &&
    (endedTicks === null || endedTicks >= next.observedTicks) &&
    protocolAgrees &&
    endedWith(commit.observedTicks)
    ? commit
    : null;
}

const abortedQuickView = (failure, request) =>
  failure.method === 'GET' &&
  failure.errorText === 'net::ERR_ABORTED' &&
  (failure.status === undefined || failure.status === 200) &&
  request?.type === 'document' &&
  request.finished === false;

/** Whether `row` loads the same control of the same form path as `initial`; the record it shows may be another one. */
function sameControl(initial, row, origin) {
  const url = localQuickViewUrl(row.path, origin);
  const control = initial.searchParams.getAll('controlid');
  const reloaded = url?.searchParams.getAll('controlid') ?? [];
  return (
    url?.pathname === initial.pathname &&
    control.length === 1 &&
    reloaded.length === 1 &&
    control[0] !== '' &&
    control[0] === reloaded[0]
  );
}

/** The reasons the browser gives for a frame that a script navigates: a new address, or `location.reload()`. */
const pageNavigations = new Set(['scriptInitiated', 'reload']);

/** A quick-view document request that was given up: aborted, or replaced without a final browser event. */
const abandonedDocument = (row) =>
  row.method === 'GET' &&
  !row.redirected &&
  Boolean(row.frameId && row.loaderId) &&
  row.finishedTimestamp === undefined &&
  (!row.failure || row.failure === 'net::ERR_ABORTED') &&
  (row.status === undefined || (row.status === 200 && row.mimeType === 'text/html'));

/** A load of the quick view of `initial`'s control, at the address the server writes or the one the client sets. */
function quickViewLoad(initial, row, origin) {
  const url = localQuickViewUrl(row.path, origin);
  return Boolean(url && sameControl(initial, row, origin) && bindings(url, url.searchParams.has('isprofilepage')));
}

/**
 * The documents that the frame asked for after `before`: every one loads the same control, was given up or completed,
 * and the last one, the last address set for the frame, completed. No load of the frame failed before or after.
 */
function loadsAfter(before, initial, rows, origin) {
  const later = rows
    .filter(
      (row) =>
        row.type === 'Document' && row.frameId === before.frameId && row.startedTimestamp > before.startedTimestamp,
    )
    .sort((a, b) => a.startedTimestamp - b.startedTimestamp);
  const last = later.at(-1);
  if (!last || !completedDocument(last, before)) return null;
  const allowed = (row) =>
    quickViewLoad(initial, row, origin) && (abandonedDocument(row) || completedDocument(row, before));
  return later.every(allowed) && !documentsBefore(before, rows).some(failedByItself) ? later : null;
}

/**
 * The commit of the last load, when the frame stayed, only the page set its addresses, all of them quick view ones, the
 * last address it set is the one that completed and the abort lies between the first new address and that commit.
 */
function reloadCommit(before, loads, { request, events, origin }) {
  const completed = loads.at(-1);
  const frameEvents = events.filter(
    (event) => event.frameId === before.frameId && event.observedTicks >= before.observedTicks,
  );
  const commit = frameEvents.find((event) => event.event === 'frameNavigated' && event.loaderId === completed.loaderId);
  if (!commit?.parentFrameId || commit.observedTicks < completed.observedTicks) return null;
  const until = frameEvents.filter((event) => event.observedTicks <= commit.observedTicks);
  const navigations = until.filter((event) => event.event === 'frameRequestedNavigation');
  if (
    frameEvents.some((event) => event.event === 'frameDetached') ||
    !navigations.length ||
    !navigations.every(({ reason, path }) => pageNavigations.has(reason) && localQuickViewUrl(path, origin)) ||
    navigations.at(-1).path !== completed.path
  )
    return null;
  const { observedTicks } = navigations[0];
  const afterStart = request.endedTicks >= observedTicks || sameSendReceipt(request.endedTicks, observedTicks);
  const beforeCommit =
    request.endedTicks <= commit.observedTicks || sameSendReceipt(request.endedTicks, commit.observedTicks);
  return afterStart && beforeCommit ? commit : null;
}

/**
 * Proof for a page's own script that gave the frame of a quick view another address while it still loaded, as a hosted
 * page does (recorded 2027-01-01 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site): the same frame
 * then completed the last address set for it with HTTP 200. How far the given-up load had come is a matter of timing:
 * it had no answer, or the HTTP 200 of a document that was still arriving. A frame that only loaded its own address again,
 * or that the startup refresh loaded for the same record, was given no other address: reconcileQuickViewLoadedAgain and
 * reconcileQuickViewReplacement judge that, with the time at which the load ended.
 */
export function reconcileQuickViewReload(failure, { request, rows, events, origin, requests }) {
  if (!abortedQuickView(failure, request)) return null;
  const initial = localQuickViewUrl(request.path, origin);
  const before = initial && observedQuickViewDocument(request, rows, requests);
  if (!before || !abandonedDocument(before) || !quickViewLoad(initial, before, origin)) return null;
  const loads = loadsAfter(before, initial, rows, origin);
  const sameAddress = (row) =>
    row.path === before.path ||
    (row.quickViewRefresh && sameBinding(localQuickViewUrl(before.path, origin), row, origin));
  if (loads?.every(sameAddress)) return null;
  const commit = loads && reloadCommit(before, loads, { request, events, origin });
  if (!commit) return null;
  const completed = loads.at(-1);
  const shown = localQuickViewUrl(completed.path, origin).searchParams;
  return {
    classification: 'page-quick-view-reloaded',
    requestKey: failure.requestKey,
    path: initial.pathname,
    frameId: commit.frameId,
    parentFrameId: commit.parentFrameId,
    entity: initial.searchParams.get('entityname'),
    record: initial.searchParams.get('entityid'),
    form: initial.searchParams.get('formname'),
    control: initial.searchParams.get('controlid'),
    requestId: before.requestId,
    loaderId: before.loaderId,
    status: before.status ?? failure.status ?? null,
    replacement: {
      requestId: completed.requestId,
      loaderId: completed.loaderId,
      status: completed.status,
      committedAt: commit.observedAt,
      entity: shown.get('entityname'),
      record: shown.get('entityid'),
      form: shown.get('formname'),
    },
  };
}

/** The frame that held `frameId`. The browser names it when the frame is attached, not when it is removed. */
const parentOf = (frameId, events) =>
  events.find((event) => event.event === 'frameAttached' && event.frameId === frameId)?.parentFrameId;

/**
 * The document that took the place of the one that the frame of `removed` loaded from `path`, or undefined. One new frame
 * replaces one removed frame. Two iframes can load the same address, so the removals in a row are paired in turn with
 * the new frames that follow them. With fewer new frames than removals nothing tells which iframe moved: none is proven.
 */
function documentInPlaceOf(removed, { path, parentFrameId }, rows, events) {
  const documents = (frameId) => rows.filter((row) => row.type === 'Document' && row.frameId === frameId);
  const isRemoval = (event) => event?.event === 'frameDetached';
  const inOneTask = (a, b) => sameSendReceipt(a.observedTicks, b.observedTicks);
  const steps = events.filter((event) =>
    isRemoval(event)
      ? event.reason === 'remove' &&
        parentOf(event.frameId, events) === parentFrameId &&
        documents(event.frameId).some((row) => row.path === path)
      : event.event === 'frameAttached' &&
        event.parentFrameId === parentFrameId &&
        documents(event.frameId)[0]?.path === path,
  );
  const at = steps.indexOf(removed);
  let first = at;
  while (isRemoval(steps[first - 1]) && inOneTask(steps[first - 1], steps[first])) first -= 1;
  let last = at;
  while (isRemoval(steps[last + 1]) && inOneTask(steps[last], steps[last + 1])) last += 1;
  const turns = last - first + 1;
  const attached = steps.slice(last + 1, last + 1 + turns);
  if (attached.length < turns || attached.some((event) => isRemoval(event) || !inOneTask(steps[last], event)))
    return undefined;
  const next = attached[at - first];
  return inOneTask(removed, next) ? documents(next.frameId)[0] : undefined;
}

/**
 * The document of the frame that `before`'s iframe got when a script moved it to another place of the same page: the
 * browser removes the frame and loads the same address in a new one, within one task.
 */
function movedDocument(before, rows, events) {
  const removed = events.find((event) => event.event === 'frameDetached' && event.frameId === before.frameId);
  const parentFrameId = parentOf(before.frameId, events);
  // A frame that loaded something else first did not take this load along.
  if (!parentFrameId || removed?.reason !== 'remove' || nextDocument(before, rows)) return null;
  const next = documentInPlaceOf(removed, { path: before.path, parentFrameId }, rows, events);
  return next ? { removed, parentFrameId, next } : null;
}

/**
 * The next document of the frame when a script loaded the address of `before` in it again. Everything that happened to
 * the frame between the two requests is that one navigation, and at most the commit of `before` itself.
 */
function documentLoadedAgain(before, rows, events) {
  const next = nextDocument(before, rows);
  if (!next || next.quickViewRefresh || next.path !== before.path || next.loaderId === before.loaderId) return null;
  return navigatedByScript(before, next, events);
}

/** The one navigation which a script asked for between the loads `before` and `next` of a frame, or null. */
function navigatedByScript(before, next, events) {
  const between = events.filter(
    (event) =>
      event.frameId === before.frameId &&
      event.observedTicks >= before.observedTicks &&
      event.observedTicks <= next.observedTicks,
  );
  const others = between.filter((event) => event.event !== 'frameNavigated' || event.loaderId !== before.loaderId);
  const [navigation] = others;
  return others.length === 1 &&
    navigation.event === 'frameRequestedNavigation' &&
    pageNavigations.has(navigation.reason) &&
    navigation.path === next.path
    ? { navigation, next }
    : null;
}

/** Whether the load of `before` ended with the navigation, or once it had committed, with the end of its document. */
function endedByLoadingAgain(before, { navigation, next }, { endedTicks }, events) {
  const frameEvents = events.filter((event) => event.frameId === before.frameId);
  const shownAt = frameEvents.findIndex(
    (event) => event.event === 'frameNavigated' && event.loaderId === before.loaderId,
  );
  if (shownAt < 0) return sameSendReceipt(endedTicks, navigation.observedTicks);
  const left = frameEvents
    .slice(shownAt + 1)
    .find((event) => event.event === 'frameNavigated' || event.event === 'frameDetached');
  return before.status === 200 && endedTicks >= next.observedTicks && sameSendReceipt(endedTicks, left?.observedTicks);
}

/** The commit of a completed document, when nothing else happened to its frame since the request. */
function completedCommit(shown, events) {
  const first = events.find((event) => event.frameId === shown.frameId && event.observedTicks >= shown.observedTicks);
  return first?.event === 'frameNavigated' && first.loaderId === shown.loaderId ? first : null;
}

/** The document that ended the loads of an address in the frame of `shown`: its own, or the verified refresh of it. */
function shownInTheEnd(shown, before, initial, evidence) {
  if (completedDocument(shown, before)) return { last: shown, commit: completedCommit(shown, evidence.events) };
  const last = abandonedDocument(shown) ? completedReplacement(shown, evidence.rows) : null;
  if (!last || !sameBinding(initial, last, evidence.origin)) return null;
  return { last, commit: replacementCommit(shown, last, shown.failedObservedTicks ?? null, evidence) };
}

/** What the page's script did with the load of `before`: it loaded the address again, or it moved the iframe. */
function nextLoad(before, { rows, events }) {
  const again = documentLoadedAgain(before, rows, events);
  if (again) return { step: 'again', ...again };
  const move = movedDocument(before, rows, events);
  return move && { step: 'moved', ...move };
}

const endedBy = (load, before, request, events) =>
  load.step === 'moved'
    ? sameSendReceipt(request.endedTicks, load.removed.observedTicks)
    : endedByLoadingAgain(before, load, request, events);

/**
 * Follows a load that the page's own script gave up to the document that took its place: `step` is what the script did
 * first. It may move the iframe or load the address again once more before a load completes.
 */
function followPageScript(before, initial, { request, ...evidence }) {
  const first = nextLoad(before, evidence);
  if (!first || !endedBy(first, before, request, evidence.events)) return null;
  const seen = new Set();
  let shown = before;
  let parentFrameId;
  for (let load = first; load; load = nextLoad(shown, evidence)) {
    if (seen.has(shown) || !abandonedDocument(shown)) return null;
    seen.add(shown);
    shown = load.next;
    parentFrameId = load.parentFrameId ?? parentFrameId;
    const end = shownInTheEnd(shown, before, initial, evidence);
    if (!end) continue;
    const parent = end.commit?.parentFrameId;
    return parent && parent === (parentFrameId ?? parent) ? { ...end, step: first.step } : null;
  }
  return null;
}

function pageScriptProof(failure, evidence, step, classification) {
  const { request, rows, origin, requests } = evidence;
  if (!abortedQuickView(failure, request)) return null;
  const initial = localQuickViewUrl(request.path, origin);
  const before = initial && observedQuickViewDocument(request, rows, requests);
  const end = before && followPageScript(before, initial, evidence);
  if (end?.step !== step) return null;
  const { last, commit } = end;
  return {
    classification,
    requestKey: failure.requestKey,
    path: initial.pathname,
    frameId: before.frameId,
    parentFrameId: commit.parentFrameId,
    entity: initial.searchParams.get('entityname'),
    record: initial.searchParams.get('entityid'),
    form: initial.searchParams.get('formname'),
    control: initial.searchParams.get('controlid'),
    requestId: before.requestId,
    loaderId: before.loaderId,
    status: before.status ?? failure.status ?? null,
    replacement: {
      requestId: last.requestId,
      frameId: last.frameId,
      loaderId: last.loaderId,
      status: last.status,
      committedAt: commit.observedAt,
      ...(last.quickViewRefresh ? { compatibilitySha256: last.quickViewRefresh } : {}),
    },
  };
}

/**
 * Proof for a page's own script that moved the iframe of a quick view while it loaded: the browser gave the load up with
 * the frame, and the same address then completed with HTTP 200 in the frame that took its place, by itself or through
 * the verified startup refresh. It may be moved or loaded again before that.
 */
export const reconcileQuickViewMove = (failure, evidence) =>
  pageScriptProof(failure, evidence, 'moved', 'page-quick-view-moved');

/**
 * Proof for a page's own script that loaded the address of a quick view again while the frame still loaded it: the exact
 * same address, in the same frame, then completed with HTTP 200, by itself or through the verified startup refresh.
 */
export const reconcileQuickViewLoadedAgain = (failure, evidence) =>
  pageScriptProof(failure, evidence, 'again', 'page-quick-view-loaded-again');

/** Whether another frame of the page shows the control of `before` when `removed` happens, or takes its place with it. */
function controlStaysShown(before, removed, { rows, events, origin }) {
  const initial = localQuickViewUrl(before.path, origin);
  const removedAt = events.indexOf(removed);
  const gone = new Set(
    events.slice(0, removedAt + 1).flatMap((event) => (event.event === 'frameDetached' ? [event.frameId] : [])),
  );
  return events.some(
    (event, index) =>
      event.event === 'frameAttached' &&
      (index < removedAt ? !gone.has(event.frameId) : sameSendReceipt(removed.observedTicks, event.observedTicks)) &&
      rows.some((row) => row.type === 'Document' && row.frameId === event.frameId && sameControl(initial, row, origin)),
  );
}

/** A document of the frame that the server or the network refused, whatever happened to the frame afterwards. */
const failedByItself = (row) => row.status >= 400 || Boolean(row.failure && row.failure !== 'net::ERR_ABORTED');

/**
 * The event with which the page's script removed the frame that still loaded `shown`. Since the request nothing else
 * happened to the frame than the commit of this document, and no other frame shows the control instead.
 */
function removalOf(shown, endedTicks, evidence) {
  const { rows, events } = evidence;
  const removed = events.find(
    (event) =>
      event.frameId === shown.frameId &&
      event.observedTicks >= shown.observedTicks &&
      (event.event !== 'frameNavigated' || event.loaderId !== shown.loaderId),
  );
  return removed?.event === 'frameDetached' &&
    removed.reason === 'remove' &&
    Boolean(parentOf(shown.frameId, events)) &&
    (endedTicks === undefined || sameSendReceipt(endedTicks, removed.observedTicks)) &&
    !nextDocument(shown, rows) &&
    !documentsBefore(shown, rows).some(failedByItself) &&
    !controlStaysShown(shown, removed, evidence)
    ? removed
    : null;
}

/** The next document of the frame when the verified startup refresh replaced `before`, completed or not. */
function refreshedLoad(before, { rows, events, origin }) {
  const next = nextDocument(before, rows);
  if (!next?.quickViewRefresh || !sameBinding(localQuickViewUrl(before.path, origin), next, origin)) return null;
  const navigated = navigatedByScript(before, next, events);
  return navigated && { step: 'refreshed', ...navigated };
}

/**
 * Follows a given-up load through what the page's script did with it, and through the startup refresh, to the removal of
 * the frame that loaded it last.
 */
function followToRemoval(before, { request, ...evidence }) {
  const seen = new Set();
  let shown = before;
  let step = 'removed';
  const following = (load) => nextLoad(load, evidence) ?? refreshedLoad(load, evidence);
  const first = following(before);
  if (first) {
    if (!endedBy(first, before, request, evidence.events)) return null;
    step = first.step;
  }
  for (let load = first; load; load = following(shown)) {
    if (seen.has(shown) || !abandonedDocument(shown)) return null;
    seen.add(shown);
    shown = load.next;
  }
  if (!abandonedDocument(shown)) return null;
  const removed = removalOf(shown, shown === before ? request.endedTicks : shown.failedObservedTicks, evidence);
  return removed && { step, removed, last: shown };
}

const REMOVAL_STEPS = {
  removed: 'page-quick-view-removed',
  refreshed: 'page-quick-view-removed',
  moved: 'page-quick-view-moved',
  again: 'page-quick-view-loaded-again',
};

/**
 * Proof for a page's own script that removed the iframe of a quick view while it loaded, with nothing in its place. The
 * hosted page gives the load up in the same way (recorded 2027-01-01 on a hosted Bootstrap 3 site, standard data model:
 * a script moves the iframe and removes its container about 50 ms later). Loads given up before, by the script moving the
 * iframe or loading the address again or by the verified startup refresh, have their own proof, which names the same
 * removal.
 */
export function reconcileQuickViewRemoval(failure, evidence) {
  const { request, rows, origin, requests } = evidence;
  if (!abortedQuickView(failure, request)) return null;
  const initial = localQuickViewUrl(request.path, origin);
  const before = initial && observedQuickViewDocument(request, rows, requests);
  const end = before && followToRemoval(before, evidence);
  if (!end) return null;
  const { step, removed, last } = end;
  return {
    classification: REMOVAL_STEPS[step],
    requestKey: failure.requestKey,
    path: initial.pathname,
    frameId: before.frameId,
    parentFrameId: parentOf(last.frameId, evidence.events),
    entity: initial.searchParams.get('entityname'),
    record: initial.searchParams.get('entityid'),
    form: initial.searchParams.get('formname'),
    control: initial.searchParams.get('controlid'),
    requestId: before.requestId,
    loaderId: before.loaderId,
    status: before.status ?? failure.status ?? null,
    removal: { requestId: last.requestId, frameId: last.frameId, removedAt: removed.observedAt },
  };
}

/** Retain the failure and give its verdict an exact same-frame replacement proof. */
export function reconcileQuickViewReplacement(failure, evidence) {
  const { request, rows, origin } = evidence;
  if (!abortedQuickView(failure, request)) return null;
  const initial = localQuickViewUrl(request.path, origin);
  if (!initial) return null;
  const before = predecessorOf(request, evidence);
  if (!before) return null;
  const next = completedReplacement(before, rows);
  if (!next || !sameBinding(initial, next, origin)) return null;
  const commit = replacementCommit(before, next, request.endedTicks, evidence);
  if (!commit) return null;
  return {
    classification: 'bound-quick-view-replaced',
    requestKey: failure.requestKey,
    path: initial.pathname,
    frameId: commit.frameId,
    parentFrameId: commit.parentFrameId,
    entity: initial.searchParams.get('entityname'),
    record: initial.searchParams.get('entityid'),
    form: initial.searchParams.get('formname'),
    control: initial.searchParams.get('controlid'),
    requestId: before.requestId,
    loaderId: before.loaderId,
    status: before.status ?? failure.status ?? null,
    replacement: {
      requestId: next.requestId,
      loaderId: next.loaderId,
      status: next.status,
      committedAt: commit.observedAt,
      compatibilitySha256: next.quickViewRefresh,
    },
  };
}

/** A completed initial frame can start a local head asset just before the verified refresh replaces its loader. */
export function reconcileQuickViewAssetReplacement(failure, { request, rows, events, origin }) {
  if (
    failure.method !== 'GET' ||
    failure.errorText !== 'net::ERR_ABORTED' ||
    (failure.status !== undefined && failure.status !== 200) ||
    request?.finished !== false ||
    !['script', 'stylesheet'].includes(request.type) ||
    !localHeadAsset.test(request.path)
  )
    return null;
  const candidates = rows.filter(
    (row) =>
      row.path === request.path &&
      row.method === 'GET' &&
      row.type?.toLowerCase() === request.type &&
      row.frameId === request.cdpFrameId &&
      row.failure === failure.errorText &&
      sameSendReceipt(request.startedTicks, row.observedTicks),
  );
  if (candidates.length !== 1) return null;
  const [asset] = candidates;
  if (
    asset.redirected ||
    asset.finishedTimestamp !== undefined ||
    (asset.status !== undefined && asset.status !== 200) ||
    !Number.isFinite(asset.failedTimestamp) ||
    asset.failedTimestamp < asset.startedTimestamp ||
    !sameSendReceipt(request.endedTicks, asset.failedObservedTicks)
  )
    return null;
  const before = rows.find((row) => row.type === 'Document' && row.frameId === asset.frameId);
  const initial = before && localQuickViewUrl(before.path, origin);
  if (
    !initial ||
    before.loaderId !== asset.loaderId ||
    before.status !== 200 ||
    before.mimeType !== 'text/html' ||
    before.redirected ||
    before.failure ||
    before.quickViewRefresh ||
    !Number.isFinite(before.finishedTimestamp) ||
    before.finishedTimestamp > asset.startedTimestamp
  )
    return null;
  const next = completedReplacement(before, rows);
  // The cancel and replacement send share Chromium's clock. Chromium may cancel the old asset just before sending
  // the new document, or cancel it while that response is committing.
  if (!next || !sameBinding(initial, next, origin) || asset.failedTimestamp < next.startedTimestamp - 0.025)
    return null;
  const lifecycle = replacementLifecycle(before, next, rows, events);
  if (
    lifecycle?.priorCommits.length !== 1 ||
    lifecycle.priorCommits[0].loaderId !== before.loaderId ||
    lifecycle.priorCommits[0].parentFrameId !== lifecycle.commit.parentFrameId ||
    asset.failedObservedTicks > lifecycle.commit.observedTicks
  )
    return null;
  const reloaded = rows.filter(
    (row) =>
      row.method === asset.method &&
      row.type === asset.type &&
      row.path === asset.path &&
      row.frameId === next.frameId &&
      row.loaderId === next.loaderId &&
      row.startedTimestamp >= next.startedTimestamp,
  );
  if (
    reloaded.length !== 1 ||
    reloaded[0].status !== 200 ||
    reloaded[0].redirected ||
    reloaded[0].failure ||
    !Number.isFinite(reloaded[0].finishedTimestamp) ||
    reloaded[0].finishedTimestamp < reloaded[0].startedTimestamp
  )
    return null;
  return {
    classification: 'bound-quick-view-asset-reloaded',
    requestKey: failure.requestKey,
    requestId: asset.requestId,
    path: asset.path,
    frameId: asset.frameId,
    loaderId: asset.loaderId,
    replacement: {
      requestId: reloaded[0].requestId,
      loaderId: next.loaderId,
      status: reloaded[0].status,
      committedAt: lifecycle.commit.observedAt,
      compatibilitySha256: next.quickViewRefresh,
    },
  };
}
