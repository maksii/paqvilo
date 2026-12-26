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
    async verify(rows) {
      // A page whose script never ends does not answer: its replacements stay unproven.
      const { value: digest } = await answerBy(Promise.resolve(ready), Date.now() + ANSWER_MS);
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
  // Bootstrap 5 leaves the primary key name empty when the client rebuilds the URL.
  return (
    before &&
    after &&
    identityKeys.every((name) => before.get(name) === after.get(name)) &&
    ((withProfile && !after.get(primaryKey)) || before.get(primaryKey) === after.get(primaryKey))
  );
}

/**
 * A response's send and header times on the browser's monotonic clock, relative to the request. The browser gives every
 * DevTools session the same values. Its wall clock reading of a request differs between sessions: it is taken for each.
 */
export const responseTimingKey = (sent, headers) => (sent >= 0 && headers >= 0 ? `${sent} ${headers}` : null);

export function observedQuickViewDocument(request, rows) {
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
  return sameResponse.length === 1 ? sameResponse[0] : null;
}

function predecessorOf(request, rows) {
  const row = observedQuickViewDocument(request, rows);
  if (!row) return null;
  if (row.redirected || row.quickViewRefresh || !row.frameId || !row.loaderId || row.finishedTimestamp !== undefined)
    return null;
  if (row.failure && row.failure !== 'net::ERR_ABORTED') return null;
  if (row.status !== undefined && (row.status !== 200 || row.mimeType !== 'text/html')) return null;
  if (
    rows.some(
      (prior) =>
        prior.type === 'Document' && prior.frameId === row.frameId && prior.startedTimestamp < row.startedTimestamp,
    )
  )
    return null;
  return row;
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

function completedReplacement(before, rows) {
  const next = rows.find(
    (row) =>
      row.type === 'Document' && row.frameId === before.frameId && row.startedTimestamp > before.startedTimestamp,
  );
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

function replacementCommit(before, next, request, rows, events) {
  const lifecycle = replacementLifecycle(before, next, rows, events);
  if (!lifecycle) return null;
  const { navigation, commit, priorCommits } = lifecycle;
  if (!priorCommits.length) return sameSendReceipt(request.endedTicks, navigation.observedTicks) ? commit : null;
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
    request.endedTicks >= next.observedTicks &&
    protocolAgrees &&
    sameSendReceipt(request.endedTicks, commit.observedTicks)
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

/** A quick-view document request that was given up: aborted, or replaced without a final browser event. */
const abandonedDocument = (row) =>
  row.method === 'GET' &&
  !row.redirected &&
  Boolean(row.frameId && row.loaderId) &&
  row.finishedTimestamp === undefined &&
  (!row.failure || row.failure === 'net::ERR_ABORTED') &&
  (row.status === undefined || (row.status === 200 && row.mimeType === 'text/html'));

/**
 * The documents that replaced `before` in its frame, up to the first completed one. A script can change the URL again
 * before its last change has loaded, so documents given up in between are allowed; every one loads the same control.
 */
function reloadsUntilComplete(before, initial, rows, origin) {
  const later = rows
    .filter(
      (row) =>
        row.type === 'Document' && row.frameId === before.frameId && row.startedTimestamp > before.startedTimestamp,
    )
    .sort((a, b) => a.startedTimestamp - b.startedTimestamp);
  const last = later.findIndex((row) => completedDocument(row, before));
  if (last < 0) return null;
  const reloads = later.slice(0, last + 1);
  return reloads.every((row) => sameControl(initial, row, origin)) && reloads.slice(0, -1).every(abandonedDocument)
    ? reloads
    : null;
}

/** The commit of the completed reload, when the frame stayed and the abort lies between the reload's start and it. */
function reloadCommit(before, reloads, request, events) {
  const [next] = reloads;
  const completed = reloads.at(-1);
  const frameEvents = events.filter(
    (event) => event.frameId === before.frameId && event.observedTicks >= before.observedTicks,
  );
  const navigation = frameEvents.find((event) => event.event === 'frameRequestedNavigation');
  if (
    !['scriptInitiated', 'reload'].includes(navigation?.reason) ||
    navigation.path !== next.path ||
    navigation.observedTicks > next.observedTicks
  )
    return null;
  const commit = frameEvents.find((event) => event.event === 'frameNavigated' && event.loaderId === completed.loaderId);
  if (!commit?.parentFrameId || commit.observedTicks < completed.observedTicks) return null;
  if (frameEvents.some((event) => event.event === 'frameDetached' && event.observedTicks <= commit.observedTicks))
    return null;
  const afterStart =
    request.endedTicks >= navigation.observedTicks || sameSendReceipt(request.endedTicks, navigation.observedTicks);
  const beforeCommit =
    request.endedTicks <= commit.observedTicks || sameSendReceipt(request.endedTicks, commit.observedTicks);
  return afterStart && beforeCommit ? commit : null;
}

/**
 * Opt-in proof for a page's own script: it gave the frame a new URL while the quick view was still loading. The abort is
 * reconciled only when the same frame then completed a quick view of the same control with HTTP 200.
 */
export function reconcileQuickViewReload(failure, { request, rows, events, origin }) {
  if (!abortedQuickView(failure, request)) return null;
  const initial = localQuickViewUrl(request.path, origin);
  const before = initial && observedQuickViewDocument(request, rows);
  if (!before || !abandonedDocument(before)) return null;
  const reloads = reloadsUntilComplete(before, initial, rows, origin);
  const commit = reloads && reloadCommit(before, reloads, request, events);
  if (!commit) return null;
  const completed = reloads.at(-1);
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

/** Retain the failure and give its verdict an exact same-frame replacement proof. */
export function reconcileQuickViewReplacement(failure, { request, rows, events, origin }) {
  if (!abortedQuickView(failure, request)) return null;
  const initial = localQuickViewUrl(request.path, origin);
  if (!initial) return null;
  const before = predecessorOf(request, rows);
  if (!before) return null;
  const next = completedReplacement(before, rows);
  if (!next || !sameBinding(initial, next, origin)) return null;
  const commit = replacementCommit(before, next, request, rows, events);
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

/** The verified refresh that replaced `before`, or with `pageReloads` the page's own reload of the same control. */
function assetReplacement(before, initial, rows, { origin, pageReloads }) {
  const refreshed = completedReplacement(before, rows);
  if (refreshed && sameBinding(initial, refreshed, origin)) return refreshed;
  const reloads = pageReloads ? reloadsUntilComplete(before, initial, rows, origin) : null;
  return reloads?.length === 1 ? reloads[0] : null;
}

/**
 * A completed initial frame can start a local head asset just before the verified refresh replaces its loader. The same
 * holds for a page's own reload (`pageReloads`, the opt-in of reconcileQuickViewReload).
 */
export function reconcileQuickViewAssetReplacement(failure, { request, rows, events, origin, pageReloads = false }) {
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
  const next = assetReplacement(before, initial, rows, { origin, pageReloads });
  // The cancel and replacement send share Chromium's clock. Chromium may cancel the old asset just before sending
  // the new document, or cancel it while that response is committing.
  if (!next || asset.failedTimestamp < next.startedTimestamp - 0.025) return null;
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
      ...(next.quickViewRefresh ? { compatibilitySha256: next.quickViewRefresh } : {}),
    },
  };
}
