// Request interception on the DevTools protocol. Each paused request is answered by this module,
// including handler failures, without relying on another network event to complete the route.
import { watchFrameTargets } from './frame-targets.mjs';
import { refreshUrl, trackNavigations } from './navigation.mjs';
import { randomUUID } from 'node:crypto';
import { setMaxListeners } from 'node:events';
const RESOURCE_TYPES = {
  XHR: 'xhr',
  Fetch: 'fetch',
  Document: 'document',
  Stylesheet: 'stylesheet',
  Script: 'script',
  Image: 'image',
  Font: 'font',
  Media: 'media',
};

// set by the browser or recomputed for the body that is actually sent
const NOT_FORWARDED = new Set(['cookie', 'host', 'content-length', 'connection']);
const NOT_REPLAYED = new Set(['content-encoding', 'content-length', 'transfer-encoding']);
const STALE_AFTER_EDIT = new Set([
  'etag',
  'last-modified',
  'content-md5',
  'digest',
  'content-digest',
  'repr-digest',
  'cache-control',
  'expires',
]);
/**
 * The largest body `fulfill` answers with. The body is one base64 text in one DevTools message, and the browser closes
 * the connection, with every tab, on a message over 100 MB.
 */
export const MAX_ANSWER_BYTES = 72 * 1024 * 1024;
export const megabytes = (bytes) => `${Math.round(bytes / 1024 / 1024)} MB`;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
// Setup waits for each DevTools answer until its page closes or interception stops. This guard only ends a setup
// whose live renderer never answers; it is long compared with starting a renderer for a new tab on a loaded host.
const CDP_SETUP_HANG_MS = 30_000;
const CDP_RELEASE_MS = 5_000;

// Composed input events also cover controls inside closed shadow roots. Keep
// only a document-level boolean; no field contents or node references are stored.
// NOSONAR: window preserves the browser WindowProxy boundary when page code reassigns globalThis.
function installLateDraftTracker(slot, origins, binding) {
  if (window !== window.top || !origins.includes(location.origin) || window[slot]) return; // NOSONAR: preserve the page window receiver and binding
  let changed = false,
    cancelled = false,
    pending = null;
  const navigation = window.navigation;
  const nativeStop = window.stop;
  const stop =
    typeof nativeStop === 'function' &&
    Function.prototype.toString.call(nativeStop) === 'function stop() { [native code] }'
      ? nativeStop.bind(window) // NOSONAR: preserve the page window receiver and binding
      : null;
  let originalBinding = window[binding];
  let notify = typeof originalBinding === 'function' ? originalBinding.bind(window) : null; // NOSONAR: preserve the page window receiver and binding
  const clear = () => {
    const previous = pending;
    pending = null;
    previous?.signal?.removeEventListener('abort', previous.abort);
  };
  const navigate = (event) => {
    if (!pending || !event.isTrusted) return;
    if (!pending.started && event.destination?.url === pending.destination) {
      const owned = pending;
      owned.started = true;
      owned.signal = event.signal;
      owned.abort = () => {
        if (pending === owned) clear();
      };
      owned.signal.addEventListener('abort', owned.abort, { once: true });
    } else clear();
  };
  // Browser-initiated navigations can defer Navigation API events until their
  // response arrives. Their second unload attempt still supersedes our repair.
  const beforeUnload = (event) => {
    if (!pending || !event.isTrusted) return;
    if (pending.unloading) clear();
    else pending.unloading = true;
  };
  const input = () => {
    changed = true;
    if (!pending) return;
    clear();
    cancelled = true;
    // Abort the owned provisional navigation in this same browser turn before
    // the accepted edit can be replaced by its response. Let the edit proceed.
    stop();
    try {
      notify('cancelled');
    } catch {
      /* The owned target may be detaching. */
    }
  };
  document.addEventListener('beforeinput', input, true);
  document.addEventListener('input', input, true);
  window.addEventListener('beforeunload', beforeUnload, true);
  navigation?.addEventListener('navigate', navigate);
  navigation?.addEventListener('navigateerror', clear);
  navigation?.addEventListener('navigatesuccess', clear);
  Object.defineProperty(/* NOSONAR */ window, slot, {
    // NOSONAR: preserve the page window receiver and binding
    configurable: true,
    value: Object.freeze({
      dirty: () => changed,
      // An accepted edit cancelled the owned repair. Read over DevTools, because the notification can be lost.
      cancelled: () => cancelled,
      refreshBinding() {
        // A new execution context can initialize this early script before its
        // CDP binding is installed. Capture the admitted function before inspection,
        // rather than permanently retaining that earlier absence.
        originalBinding = window[binding];
        notify = typeof originalBinding === 'function' ? originalBinding.bind(window) : null; // NOSONAR: preserve the page window receiver and binding
      },
      repair(destination) {
        if (!stop || !notify || typeof navigation?.addEventListener !== 'function') return false;
        clear();
        pending = { destination, started: false };
        return true;
      },
      dispose() {
        clear();
        document.removeEventListener('beforeinput', input, true);
        document.removeEventListener('input', input, true);
        window.removeEventListener('beforeunload', beforeUnload, true);
        navigation?.removeEventListener('navigate', navigate);
        navigation?.removeEventListener('navigateerror', clear);
        navigation?.removeEventListener('navigatesuccess', clear);
        if (window[binding] === originalBinding) delete window[binding];
        delete window[slot];
      },
    }),
  });
}

// Runs on a retained document object. No field value leaves the browser, and
// checking drafts and starting the GET happen in the same JavaScript turn.
/* NOSONAR */ function repairLateDocument(expected, destination, slot) {
  if (this !== document || location.href !== expected) return 'superseded';
  // Keep cleanup ownership current even when an observed draft declines repair.
  window[slot]?.refreshBinding();
  if (window[slot]?.dirty()) return 'draft';
  for (const node of document.querySelectorAll('input, textarea, select, [contenteditable]')) {
    if (
      node.isContentEditable &&
      (node.contains(document.activeElement) || node.contains(document.getSelection()?.anchorNode))
    )
      return 'draft';
    if (!(node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement))
      continue;
    let prototype;
    if (node instanceof HTMLInputElement) prototype = HTMLInputElement.prototype;
    else if (node instanceof HTMLTextAreaElement) prototype = HTMLTextAreaElement.prototype;
    else prototype = HTMLSelectElement.prototype;
    // Cloning customized built-ins or custom select descendants can execute
    // application constructors. Preserve those controls without probing them.
    if (
      Object.getPrototypeOf(node) !== prototype ||
      node.hasAttribute('is') ||
      [...node.querySelectorAll('*')].some((child) => child.localName.includes('-') || child.hasAttribute('is'))
    )
      return 'draft';
    const form = document.createElement('form'),
      baseline = node.cloneNode(true);
    baseline.removeAttribute('form');
    form.appendChild(baseline);
    HTMLFormElement.prototype.reset.call(form);
    if (node instanceof HTMLInputElement) {
      if (node.files?.length || node.value !== baseline.value || node.checked !== baseline.checked) return 'draft';
    } else if (node instanceof HTMLTextAreaElement) {
      if (node.value !== baseline.value) return 'draft';
    } else if (node instanceof HTMLSelectElement) {
      if ([...node.options].some((option, index) => option.selected !== baseline.options[index].selected))
        return 'draft';
    }
  }
  if (!window[slot]?.repair(destination)) return 'draft';
  location.assign(destination);
  return 'reloading';
}

/** Resolves with true when `promise` settles within `ms` on `clock`, or false when it does not. */
function settlesWithin(promise, ms, clock) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).then(
      () => true,
      () => true,
    ),
    new Promise((resolve) => {
      timer = clock.setTimeout(resolve, ms, false);
    }),
  ]).finally(() => clock.clearTimeout(timer));
}

/**
 * Sends the portal requests of every tab of `context` through `handler`, which gets an object with
 * the parts of a Playwright Route it needs: request(), fetch(), fulfill(), fallback(), abort().
 * @param {import('playwright-core').BrowserContext} context
 * @param {string} origin only requests to this origin are intercepted
 * @param {(route: object) => Promise<void>} handler
 * @param {{bypassCSP?: boolean, ownsPage?: (page: object) => boolean, onError?: (error: Error) => void, clock?: {setTimeout: Function, clearTimeout: Function}}} [options] report failures on later tabs; ownership is checked before changing browser settings; clock arms the guards that end a setup (30 s) or release (5 s) command that never answers, and is passed to the attachment for its own command guards (default: the global timers)
 * @returns {Promise<() => Promise<void>>} releases this overlay's interception sessions
 */
export async function interceptOrigin(context, origin, handler, options = {}) {
  return interceptOrigins(context, [origin], handler, options);
}

/** One CDP attachment per tab, routing all configured origins without competing Fetch handlers. */
export async function interceptOrigins(
  context,
  origins,
  handler,
  {
    bypassCSP = false,
    ownsPage = () => true,
    onError = (error) => console.error(error.message),
    onTargetError,
    onAttach,
    clock = globalThis,
  } = {},
) {
  const allowed = new Set(origins.map((origin) => new URL(origin).origin));
  if (!allowed.size) throw new Error('At least one portal origin is required');
  const matches = (url) => {
    try {
      return allowed.has(new URL(url).origin);
    } catch {
      return false;
    }
  };
  const diagnose = (error) => {
    try {
      Promise.resolve(onError(error)).catch(() => {});
    } catch {
      /* A diagnostic callback cannot replace or close this document. */
    }
  };
  const reloadRequired = () =>
    diagnose(
      Object.assign(
        new Error(
          'The initial document opened before local interception was ready. Its draft was preserved; reload this tab when ready to apply local sources.',
        ),
        { code: 'reload_required', scope: 'target', phase: 'initial document' },
      ),
    );
  // An attachment reports evidence it could not deliver to its document; a reload delivers it again.
  // A reload delivers lost provenance again, except where a page script keeps it from being recorded.
  const provenanceIncomplete = (error) => {
    const reload = error.reloadHelps !== false;
    diagnose(
      Object.assign(
        new Error(
          `Local provenance for this tab is incomplete: ${error.message}.${reload ? ' Reload this tab to deliver it again.' : ''}`,
          { cause: error },
        ),
        { code: reload ? 'reload_required' : 'provenance_unrecorded', scope: 'target', phase: 'provenance' },
      ),
    );
  };
  const attached = new WeakSet();
  const sessions = new Map();
  const pendingAttachments = new Set();
  const pendingClosures = new Set();
  let stopped = false;
  let disposal;
  // Aborts when interception stops: a tab whose DevTools session has not been answered yet stops waiting for it.
  const stopping = new AbortController();
  setMaxListeners(0, stopping.signal);
  const disposeAttachment = async (attachment) =>
    typeof attachment === 'function' ? attachment() : attachment?.dispose?.();
  const release = (record) => {
    if (record.closing) return record.closing;
    record.closed = true;
    record.ending.abort();
    sessions.delete(record.cdp);
    if (record.onClose) record.page.off('close', record.onClose);
    if (record.onCrash) record.page.off('crash', record.onCrash);
    // The frame targets below this one go with it.
    for (const child of record.children ?? []) {
      if (record.crashed) child.crashed = true;
      release(child).catch(() => {});
    }
    if (record.late) record.page.off('domcontentloaded', record.late);
    record.cdp.off('Fetch.requestPaused', record.onPaused);
    if (record.onCancelled) record.cdp.off('Network.loadingFailed', record.onCancelled);
    record.navigations?.dispose();
    // A request whose response was asked for and has not arrived stops being waited for.
    for (const waiting of record.staged?.values() ?? []) waiting.reject(new Error('Browser page closed'));
    record.staged?.clear();
    if (record.onDraftSignal) record.cdp.off('Runtime.bindingCalled', record.onDraftSignal);
    for (const [name, listener] of record.repairListeners ?? []) record.cdp.off(name, listener);
    record.closing = (async () => {
      // Each DevTools answer is bounded: an unanswered command must not keep the release waiting.
      const step = async (label, action) => {
        if (!(await settlesWithin(Promise.resolve().then(action), CDP_RELEASE_MS, clock)))
          onError(
            Object.assign(
              new Error(`Releasing development interception: ${label} did not answer within ${CDP_RELEASE_MS} ms`),
              { scope: 'target', phase: label },
            ),
          );
      };
      // A crashed renderer or detached frame cannot answer DevTools. Retire its local hooks and requests
      // without trying to restore browser settings or resume a paused request.
      if (record.crashed) {
        for (const route of record.routes.keys()) {
          route.answered = true;
          route.disposeResponses().catch(() => {});
        }
        record.routes.clear();
        if (record.attachment) await step('attachment cleanup', () => disposeAttachment(record.attachment));
        return;
      }
      // Abort before disabling interception, so an in-flight POST cannot be resumed and repeated.
      await step('pending requests', () =>
        Promise.allSettled(
          [...record.routes.keys()].map(async (route) => {
            await route.abort();
            await route.disposeResponses();
          }),
        ),
      );
      record.routes.clear();
      // Nobody answers a request paused from here on, and while a document request stays paused the browser holds back
      // every command below that the page itself answers. This lets such a request go on.
      await step('Fetch.disable', () => record.cdp.send('Fetch.disable', {}));
      if (record.stopFrames) await step('frame targets', () => record.stopFrames());
      if (record.draftInstall) {
        // The answer names the registration, and the browser installs the tracker whether or not setup still waits
        // for that answer. A release that overtakes it waits for it, then removes the registration and the tracker.
        await step('draft tracker script', async () => {
          const script = await record.draftInstall;
          if (script?.identifier)
            await record.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: script.identifier });
        });
        await step('draft tracker cleanup', () =>
          record.cdp.send('Runtime.evaluate', { expression: `window[${JSON.stringify(record.draftSlot)}]?.dispose()` }),
        );
      }
      if (record.draftBindingRequested)
        await step('draft tracker binding', () =>
          record.cdp.send('Runtime.removeBinding', { name: record.draftBinding }),
        );
      if (record.attachment) await step('attachment cleanup', () => disposeAttachment(record.attachment));
      const restore = [
        ['Network.setCacheDisabled', { cacheDisabled: false }],
        ['Network.setBypassServiceWorker', { bypass: false }],
      ];
      if (bypassCSP) restore.push(['Page.setBypassCSP', { enabled: false }]);
      for (const [method, params] of restore) await step(method, () => record.cdp.send(method, params));
      await step('detach', () => record.cdp.detach?.());
    })();
    pendingClosures.add(record.closing);
    record.closing.finally(() => pendingClosures.delete(record.closing)).catch(() => {});
    return record.closing;
  };
  // Chromium names every request of a page and every navigation, but not a file it saves by itself (a link with the
  // `download` attribute, Save link as). It calls that request a document of the page as well, which it never opens.
  let namesRequests = false;
  const pausedListener = (record, mainDocument) => (paused) => {
    const { cdp, page } = record;
    namesRequests ||= Boolean(paused.networkId);
    const savedFile = namesRequests && !paused.networkId && paused.resourceType === 'Document';
    const event = savedFile ? { ...paused, resourceType: 'Other' } : paused;
    // The second pause of one request: its response, which route.response() asked to see. A response nobody waits
    // for any more (the wait ended) goes on to the browser as it is.
    if (event.responseStatusCode !== undefined || event.responseErrorReason !== undefined) {
      const waiting = record.staged.get(event.requestId);
      record.staged.delete(event.requestId);
      if (waiting) waiting.resolve(event);
      else cdp.send('Fetch.continueRequest', { requestId: event.requestId }).catch(() => {});
      return;
    }
    const isMainDocument = mainDocument(event);
    const { route, end } = makeRoute({
      command: (method, params) =>
        record.crashed ? Promise.reject(new Error('Browser target is gone')) : cdp.send(method, params),
      context,
      page,
      event,
      isMainDocument,
      navigation: isMainDocument ? record.navigations?.of(event.networkId) : undefined,
      stageResponse: () =>
        new Promise((resolve, reject) => {
          record.staged.set(event.requestId, { resolve, reject });
        }),
      unstageResponse: () => record.staged.delete(event.requestId),
      onFulfilled: (proof) => record.attachment?.publishProvenance?.(event, proof),
      onAnswerTooLarge: (size, released) =>
        diagnose(
          Object.assign(
            new Error(
              `The answer to a ${RESOURCE_TYPES[event.resourceType] ?? 'other'} request is ${megabytes(size)}, and Lense hands the browser at most ${megabytes(MAX_ANSWER_BYTES)} in one answer. ${released ? 'The portal answer went on without local changes.' : 'The request was failed and not sent again; choose Online in the Lense panel before you repeat it.'}`,
            ),
            { scope: 'target', phase: 'Fetch.fulfillRequest' },
          ),
        ),
      // A refusal while this tab is released is part of releasing it, not a tab failure.
      onAnswerRejected: (method, error) =>
        !stopped &&
        !record.closed &&
        diagnose(
          Object.assign(
            new Error(
              `The browser refused ${method} for a paused ${RESOURCE_TYPES[event.resourceType] ?? 'other'} request: ${error.message}. The request was failed so the tab does not wait for it.`,
              { cause: error },
            ),
            { scope: 'target', phase: method },
          ),
        ),
    });
    record.routes.set(route, { end, networkId: event.networkId, main: isMainDocument });
    // whatever the handler does or fails to do, the request is not left paused
    Promise.resolve()
      .then(() => {
        if (stopped || record.closed) return route.abort();
        if (matches(event.request.url)) return handler(route);
        return route.fallback();
      })
      .catch(() => {})
      .then(() => route.answered || route.fallback())
      .finally(async () => {
        record.routes.delete(route);
        await route.disposeResponses();
      })
      .catch(() => {});
  };
  // What asked for a request can give it up while it is paused or with the portal: a fetch is aborted, the page is
  // stopped, a frame is removed, a navigation is superseded. Chromium reports that as a cancelled load. It refuses an
  // answer for the request then or takes one to no effect, unless the request outlives its document (keepalive): that
  // one goes on. A document that is replaced reports nothing for its requests, and the browser may keep it with them
  // to show it again.
  const watchCancelled = (record) => {
    record.onCancelled = ({ requestId, errorText }) => {
      if (!requestId || errorText !== 'net::ERR_ABORTED') return;
      for (const paused of record.routes.values())
        if (paused.networkId === requestId)
          paused.end(new Error(paused.main ? 'Navigation cancelled' : 'Request cancelled'));
    };
    record.cdp.on('Network.loadingFailed', record.onCancelled);
  };
  // A tab or frame can disappear before any of its setup commands (even opening the session) answers.
  const setupFor = (signal) => async (phase, work) => {
    const closed = () => new Error('Browser page closed during interception setup');
    if (stopped || signal.aborted) throw closed();
    let timer, onEnd;
    try {
      return await new Promise((resolve, reject) => {
        onEnd = () => reject(closed());
        signal.addEventListener('abort', onEnd, { once: true });
        timer = clock.setTimeout(
          () => reject(Object.assign(new Error(`${phase} did not answer within ${CDP_SETUP_HANG_MS} ms`), { phase })),
          CDP_SETUP_HANG_MS,
        );
        Promise.resolve(work()).then(resolve, reject);
      });
    } finally {
      clock.clearTimeout(timer);
      signal.removeEventListener('abort', onEnd);
    }
  };
  const attachHooks = (record, step, configure) => {
    const { page, cdp, frame } = record;
    const report = (error) => {
      if (!stopped && !record.closed) provenanceIncomplete(error);
    };
    return step('interception attachment', () => {
      const opening = Promise.resolve(
        onAttach({ page, cdp, configure, report, clock, frame, isGone: () => record.crashed }),
      );
      opening
        .then((attachment) => {
          if (record.closed) return disposeAttachment(attachment);
          record.attachment = attachment;
        })
        .catch(() => {});
      return opening;
    });
  };
  const enableInterception = async (record, step, configure) => {
    // A file the browser has cached from the online site would not be asked for again when its
    // local version comes into play (scope 'changed': the moment you first edit it).
    await configure('Network.enable');
    await configure('Network.setCacheDisabled', { cacheDisabled: true });
    // Attached profiles can already have a worker serving cached resources before
    // Fetch sees them. Bypass it only in this admitted target; never unregister it.
    await configure('Network.setBypassServiceWorker', { bypass: true });
    if (onAttach) await attachHooks(record, step, configure);
    await configure('Fetch.enable', { patterns: [...allowed].map((origin) => ({ urlPattern: `${origin}/*` })) });
    record.fetchEnabled = true;
    // Out-of-process frames (lense/frame-targets.mjs): each is held while it is instrumented as this tab is.
    record.children = new Set();
    record.stopFrames = await watchFrameTargets(record.cdp, (child, info) => instrumentFrame(record, child, info), {
      clock,
      onError: (error) => {
        if (!stopped && !record.closed) diagnose(error);
      },
      rollback(child) {
        // A refused watch of nested frames leaves interception of the frame itself usable.
        const frame = sessions.get(child);
        if (frame && !frame.fetchEnabled) return release(frame);
      },
      configure,
      page: record.frame ? undefined : record.page,
    });
  };
  // Instruments an out-of-process frame target of `owner`'s tab while it waits to run: the portal origins' requests
  // it makes are intercepted (a portal page nested in it is served by Lense, local changes applied), and the provenance
  // attachment installs its registry bootstrap, which runs only in documents of a portal origin. Nothing else of a
  // frame of another origin is read or changed. Its own out-of-process frames are instrumented the same way. A frame
  // that navigates within its target keeps this setup; one that moves to another process is a new target.
  const instrumentFrame = async (owner, child, info) => {
    if (stopped || owner.closed) return;
    const record = {
      page: owner.page,
      cdp: child,
      frame: info,
      routes: new Map(),
      staged: new Map(),
      closed: false,
      ending: new AbortController(),
    };
    owner.children.add(record);
    sessions.set(child, record);
    child.on('paqvilo.closed', () => {
      owner.children.delete(record);
      // A detached target answers nothing: its release only drops what this process holds.
      record.crashed = true;
      release(record).catch(() => {});
    });
    record.onPaused = pausedListener(record, () => false);
    child.on('Fetch.requestPaused', record.onPaused);
    watchCancelled(record);
    const step = setupFor(record.ending.signal);
    const configure = (method, params) => step(method, () => child.send(method, params));
    await configure('Page.enable');
    await configure('Runtime.enable');
    await enableInterception(record, step, configure);
  };
  const attach = async (page) => {
    if (stopped || attached.has(page) || !ownsPage(page)) return;
    attached.add(page);
    const record = {
      page,
      // paused requests whose handler has not finished, with what a cancelled load is matched against
      routes: new Map(),
      // requests the browser sent itself whose response is to be paused (route.response()), by request id
      staged: new Map(),
      closed: false,
      ending: new AbortController(),
    };
    const setupStep = setupFor(record.ending.signal);
    const cancel = () => record.ending.abort();
    const cancelled = () => record.ending.signal.aborted || page.isClosed();
    record.onClose = () => {
      if (record.cdp) release(record).catch(() => {});
      else cancel();
    };
    record.onCrash = () => {
      record.crashed = true;
      record.onClose();
    };
    page.once('close', record.onClose);
    page.once('crash', record.onCrash);
    stopping.signal.addEventListener('abort', cancel, { once: true });
    let opening;
    try {
      const session = await setupStep('CDP attachment', () => (opening = Promise.resolve(context.newCDPSession(page))));
      if (cancelled()) return;
      record.cdp = session;
    } catch (error) {
      if (cancelled()) return;
      throw Object.assign(new Error(`Could not attach development interception: ${error.message}`, { cause: error }), {
        scope: 'target',
        phase: 'CDP attachment',
      });
    } finally {
      stopping.signal.removeEventListener('abort', cancel);
      if (!record.cdp) {
        page.off('close', record.onClose);
        page.off('crash', record.onCrash);
        // The browser can still deliver a session after shutdown, close or timeout.
        if (!record.crashed) opening?.then((late) => late.detach?.()).catch(() => {});
      }
    }
    const { cdp } = record;
    sessions.set(cdp, record);
    let mainFrameId = null;
    let sawDocument = false;
    record.onPaused = pausedListener(record, (event) => {
      const isMainDocument =
        event.resourceType === 'Document' && (mainFrameId === null || event.frameId === mainFrameId);
      if (isMainDocument) sawDocument = true;
      return isMainDocument;
    });
    cdp.on('Fetch.requestPaused', record.onPaused);
    record.navigations = trackNavigations(cdp);
    watchCancelled(record);
    const configure = (method, params) => setupStep(method, () => cdp.send(method, params));
    // Every initial-document warning of this tab goes through one latch: one tab, at most one warning.
    const warnOnce = () => {
      if (record.draftWarningSent) return;
      record.draftWarningSent = true;
      reloadRequired();
    };
    try {
      mainFrameId = (await configure('Page.getFrameTree')).frameTree.frame.id;
      record.draftSlot = '__paqviloLateDraft_' + randomUUID().replaceAll('-', '');
      record.draftBinding = record.draftSlot + 'Changed';
      // A cancellation reported after the repaired document committed belongs to a replaced document.
      const warnCancelled = () => {
        if (stopped || record.closed || record.repairCommitted || !matches(page.url())) return;
        warnOnce();
      };
      record.onDraftSignal = (event) => {
        if (event.name === record.draftBinding && event.payload === 'cancelled') warnCancelled();
      };
      cdp.on('Runtime.bindingCalled', record.onDraftSignal);
      // The cancellation notification and the navigation it cancels travel separately. While a cancelled repair
      // that has already been answered moves the DevTools session between documents, Chromium can drop the
      // notification. The tracker keeps the cancellation, and it is read once the repair stops loading or the
      // document's main context is reported again.
      const readCancellation = async () => {
        if (!record.repairPending || record.draftWarningSent || stopped || record.closed) return;
        const answer = await cdp
          .send('Runtime.evaluate', {
            expression: `window[${JSON.stringify(record.draftSlot)}]?.cancelled?.() === true`,
            returnByValue: true,
          })
          .catch(() => null);
        if (answer?.result?.value === true) warnCancelled();
      };
      record.repairListeners = [
        [
          'Page.frameStoppedLoading',
          ({ frameId }) => {
            if (frameId === mainFrameId) void readCancellation();
          },
        ],
        [
          'Runtime.executionContextCreated',
          ({ context }) => {
            if (context?.auxData?.isDefault && context.auxData.frameId === mainFrameId) void readCancellation();
          },
        ],
        [
          // A committed document replaces the tracker; its navigation was intercepted, so no warning is owed.
          'Page.frameNavigated',
          ({ frame }) => {
            if (frame?.id !== mainFrameId || !record.repairPending) return;
            record.repairPending = false;
            record.repairCommitted = true;
          },
        ],
      ];
      for (const [name, listener] of record.repairListeners) cdp.on(name, listener);
      const draftSource = `(${installLateDraftTracker.toString()})(${JSON.stringify(record.draftSlot)},${JSON.stringify([...allowed])},${JSON.stringify(record.draftBinding)})`;
      await configure('Page.enable');
      await configure('Runtime.enable');
      // Both commands are recorded when they are sent, not when they answer: the browser carries out a command whose
      // answer setup no longer waits for, and the release has to undo it.
      await setupStep('Runtime.addBinding', () => {
        record.draftBindingRequested = true;
        return cdp.send('Runtime.addBinding', { name: record.draftBinding });
      });
      // Register the tracker and install it in existing contexts in one CDP command.
      // A separate Runtime.evaluate can lose its context during a new-tab navigation,
      // falsely treating a healthy target as an interception failure.
      await setupStep(
        'Page.addScriptToEvaluateOnNewDocument',
        () =>
          (record.draftInstall = cdp.send('Page.addScriptToEvaluateOnNewDocument', {
            source: draftSource,
            runImmediately: true,
          })),
      );
      // CSP remains enforced unless explicitly disabled for this development session.
      if (bypassCSP) await configure('Page.setBypassCSP', { enabled: true });
      await enableInterception(record, setupStep, configure);
    } catch (error) {
      const pageClosed = cancelled();
      await release(record);
      if (pageClosed) return;
      throw Object.assign(new Error(`Could not enable development interception: ${error.message}`, { cause: error }), {
        scope: 'target',
        phase: error.phase ?? 'interception setup',
      });
    }
    if (cancelled()) {
      await release(record);
      return;
    }
    // A tab opened by the portal (target=_blank, window.open) may have asked for its page before
    // interception was on. Load that page once more so it gets the local sources too.
    let latePending = false,
      lateQueued = false,
      lateDone = false;
    const late = async () => {
      if (stopped || sawDocument || lateDone || page.isClosed() || !matches(page.url())) return;
      if (latePending) {
        lateQueued = true;
        return;
      }
      latePending = true;
      const address = page.url();
      let objectId, captured;
      const stillCurrent = async () => {
        if (stopped || record.closed || page.isClosed() || page.url() !== address) return false;
        const current = await configure('Page.getFrameTree').then(
          (value) => value.frameTree.frame,
          () => null,
        );
        return current && captured && current.id === captured.id && current.loaderId === captured.loaderId;
      };
      try {
        const before = (captured = (await configure('Page.getFrameTree')).frameTree.frame);
        objectId = (await configure('Runtime.evaluate', { expression: 'document', returnByValue: false })).result
          ?.objectId;
        const after = (await configure('Page.getFrameTree')).frameTree.frame;
        if (
          stopped ||
          record.closed ||
          page.isClosed() ||
          page.url() !== address ||
          before.id !== after.id ||
          before.loaderId !== after.loaderId
        )
          return;
        if (!objectId) {
          lateDone = true;
          return warnOnce();
        }
        // A loader admitted after the initial about:blank setup can have lost
        // its Runtime binding during the context transition. Re-establish this
        // owned capability in the current context before allowing a repair.
        await configure('Runtime.removeBinding', { name: record.draftBinding });
        await configure('Runtime.addBinding', { name: record.draftBinding });
        if (stopped || record.closed || sawDocument || page.isClosed()) return;
        // A late popup can be a POST result. Assign a new GET URL, never replay
        // that submission. A replaced loader cannot use this document handle.
        // Set before the call: an edit can cancel the repair before its answer arrives.
        record.repairPending = true;
        const result = await configure('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: repairLateDocument.toString(),
          arguments: [{ value: address }, { value: refreshUrl(address) }, { value: record.draftSlot }],
          returnByValue: true,
        });
        if (result.result?.value === 'reloading') lateDone = true;
        else record.repairPending = false;
        if (
          (result.exceptionDetails || !['reloading', 'superseded'].includes(result.result?.value)) &&
          (await stillCurrent())
        ) {
          lateDone = true;
          warnOnce();
        }
      } catch {
        if (await stillCurrent()) {
          lateDone = true;
          warnOnce();
        }
      } finally {
        if (objectId && !record.crashed) cdp.send('Runtime.releaseObject', { objectId }).catch(() => {});
        latePending = false;
        // A native navigation already in flight before Fetch.enable can finish
        // while the old loader is checked. Its DOMContentLoaded is admission
        // work for the latest document, not proof that any request was overlaid.
        if (lateQueued) {
          lateQueued = false;
          await late();
        }
      }
    };
    record.late = () => {
      late().catch(() => {});
    };
    page.on('domcontentloaded', record.late);
    if (matches(page.url())) await late();
  };
  const startAttachment = (page, initial = false) => {
    const pending = attach(page);
    pendingAttachments.add(pending);
    pending.then(
      () => pendingAttachments.delete(pending),
      (error) => {
        pendingAttachments.delete(pending);
        if (!initial && !stopped) {
          // EventEmitter does not await page handlers. Observe callback failures too, so a
          // reporting callback cannot turn a tab setup error into an unhandled rejection.
          Promise.resolve()
            .then(() => (onTargetError ? onTargetError(error, page) : onError(error)))
            .catch(() => {});
        }
      },
    );
    return pending;
  };
  const onPage = (page) => {
    void startAttachment(page);
  };
  const dispose = () => {
    if (disposal) return disposal;
    stopped = true;
    stopping.abort();
    for (const record of sessions.values()) record.ending.abort();
    context.off('page', onPage);
    disposal = (async () => {
      await Promise.allSettled(pendingAttachments);
      await Promise.allSettled([...sessions.values()].map(release));
      await Promise.allSettled(pendingClosures);
    })();
    return disposal;
  };
  context.on('page', onPage);
  try {
    await Promise.all(context.pages().map((page) => startAttachment(page, true)));
    return dispose;
  } catch (error) {
    await dispose();
    throw error;
  }
}

function makeRoute({
  command,
  context,
  page,
  event,
  isMainDocument,
  navigation,
  stageResponse,
  unstageResponse,
  onFulfilled,
  onAnswerRejected,
  onAnswerTooLarge,
}) {
  const { requestId, request } = event;
  let fetched = false,
    staged = false,
    headersChanged = false;
  // Why nothing waits for this request any more, and the wait of this route that ends with it.
  let over = null,
    interrupt = null;
  const interruption = () => {
    const ended = new Promise((_, reject) => {
      interrupt = reject;
    });
    ended.catch(() => {});
    return ended;
  };
  /**
   * The browser reports the request cancelled. Chromium does not pause its response then, unless the request outlives
   * its document: the wait for it ends here, and a response that still arrives goes on untouched. The request is
   * answered as after any wait that failed: the browser refuses the answer or takes it, and a request that goes on
   * needs it.
   */
  const end = (error) => {
    if (route.answered || over) return;
    over = error;
    if (staged) unstageResponse?.();
    interrupt?.(error);
  };
  const responses = new Set();
  const headers = Object.fromEntries(Object.entries(request.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const send = (method, params) => {
    if (route.answered) return Promise.resolve(false);
    route.answered = true;
    return command(method, { requestId, ...params }).then(
      () => true,
      async (error) => {
        // The tab may have moved on or closed; nothing is waiting for the answer then. A request that still
        // exists would stay paused until interception stops: fail it, and report it only when it was still there.
        if (method !== 'Fetch.failRequest') {
          const failed = await command('Fetch.failRequest', { requestId, errorReason: 'Failed' }).then(
            () => true,
            () => false,
          );
          if (failed) onAnswerRejected?.(method, error);
        }
        return false;
      },
    );
  };
  /** The body the browser sends with the request, or undefined. */
  const postData = async () => {
    if (request.postDataEntries?.length && request.postDataEntries.every((entry) => typeof entry.bytes === 'string')) {
      return Buffer.concat(request.postDataEntries.map((entry) => Buffer.from(entry.bytes, 'base64')));
    }
    if (request.postData != null) return request.postData;
    if (!request.hasPostData) return undefined;
    if (!event.networkId) throw new Error('Cannot read the paused request body without its network ID');
    const body = await command('Network.getRequestPostData', { requestId: event.networkId });
    if (typeof body.postData !== 'string') throw new Error('The browser did not provide the request body');
    return body.base64Encoded ? Buffer.from(body.postData, 'base64') : body.postData;
  };
  const route = {
    answered: false,
    /** For a document of the tab itself: how its navigation ends (navigation.mjs trackNavigations). */
    navigation,
    /** An opt-in owned developer tool may add a validated request header. */
    setRequestHeader(name, value) {
      if (route.answered || fetched) throw new Error('Request headers are already sent');
      if (!/^[!#$%&'*+.^`|~\w-]+$/.test(name) || typeof value !== 'string' || /[\r\n\0]/.test(value))
        throw new Error('Invalid request header');
      headers[name.toLowerCase()] = value;
      headersChanged = true;
    },
    /** Remove an internal owned-tool header before continuing the native request. */
    removeRequestHeader(name) {
      if (route.answered || fetched) throw new Error('Request headers are already sent');
      if (typeof name !== 'string' || !/^[!#$%&'*+.^`|~\w-]+$/.test(name)) throw new Error('Invalid request header');
      delete headers[name.toLowerCase()];
      headersChanged = true;
    },
    request: () => ({
      postData,
      url: () => request.url + (request.urlFragment ?? ''),
      method: () => request.method,
      resourceType: () => RESOURCE_TYPES[event.resourceType] ?? 'other',
      headers: () => headers,
      isNavigationRequest: () => event.resourceType === 'Document',
      frame: () => ({
        page: () => page,
        parentFrame: () => (isMainDocument || event.resourceType !== 'Document' ? null : {}),
      }),
    }),
    /** Asks the online portal, with the cookies of the browser. Redirects are not followed unless asked. */
    async fetch({ url, maxRedirects = 0, timeout = 120_000 } = {}) {
      if (route.answered) throw new Error('Request already answered');
      const data = await postData().catch((error) => {
        throw over ?? error;
      });
      // A request cancelled before this is not asked of the portal.
      if (over) throw over;
      if (route.answered) throw new Error('Request already answered');
      const forwarded = Object.fromEntries(Object.entries(headers).filter(([name]) => !NOT_FORWARDED.has(name)));
      fetched = true;
      const asked = context.request.fetch(url ?? request.url, {
        method: request.method,
        headers: forwarded,
        data,
        maxRedirects,
        timeout,
        failOnStatusCode: false,
      });
      let response;
      try {
        response = await Promise.race([asked, interruption()]);
      } catch (error) {
        // The portal's answer is not waited for any more; it is released when it arrives.
        if (error === over) asked.then((late) => late.dispose?.()).catch(() => {});
        throw error;
      } finally {
        interrupt = null;
      }
      if (route.answered) {
        try {
          await response.dispose?.();
        } catch {
          /* response already released */
        }
        throw new Error('Request finished after the browser stopped waiting');
      }
      responses.add(response);
      // Playwright copies the decoded bytes when body() is requested. Reuse that snapshot for
      // text inspection and an unchanged fulfill instead of fetching/copying the body twice.
      let bytes;
      let text;
      const readBody = () => (bytes ??= Promise.resolve().then(() => response.body()));
      const readText = () => (text ??= readBody().then((body) => body.toString('utf8')));
      return new Proxy(response, {
        get(target, property) {
          if (property === 'body') return readBody;
          if (property === 'text') return readText;
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
    /**
     * Lets the browser send the request itself, once, and pauses its response. Nothing is sent a second time, so a
     * request that must not be repeated (a file upload, any POST) can still have its response read and replaced.
     * The result answers like what fetch() returns: status(), headers(), headersArray(), body(), text().
     */
    async response({ timeout = 120_000 } = {}) {
      if (route.answered || fetched || staged) throw new Error('Request already answered');
      if (!stageResponse) throw new Error('This request cannot be paused at its response');
      staged = true;
      const arrival = stageResponse();
      // Observed here so an arrival that loses the race below is not an unhandled rejection.
      arrival.catch(() => {});
      const ended = interruption();
      // A request cancelled before this is sent on all the same, since one that outlives its document would stay
      // paused. Its response is not waited for.
      if (over) interrupt(over);
      try {
        await command('Fetch.continueRequest', {
          requestId,
          interceptResponse: true,
          ...(headersChanged
            ? { headers: Object.entries(headers).map(([name, value]) => ({ name, value: String(value) })) }
            : {}),
        });
      } catch (error) {
        unstageResponse?.();
        interrupt = null;
        // The browser refuses a request that was cancelled; the report of that is the reason.
        throw over ?? error;
      }
      let timer;
      let stage;
      try {
        stage = await Promise.race([
          arrival,
          ended,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('The response did not arrive in time')), timeout);
            timer.unref?.();
          }),
        ]);
      } catch (error) {
        // The request is with the portal; when its response arrives it goes on to the browser untouched.
        unstageResponse?.();
        route.answered = true;
        throw error;
      } finally {
        clearTimeout(timer);
        interrupt = null;
      }
      const names = Object.fromEntries((stage.responseHeaders ?? []).map((h) => [h.name.toLowerCase(), h.value]));
      let bytes;
      const readBody = () =>
        (bytes ??= command('Fetch.getResponseBody', { requestId }).then((answer) =>
          Buffer.from(answer.body ?? '', answer.base64Encoded ? 'base64' : 'utf8'),
        ));
      return {
        staged: true,
        error: stage.responseErrorReason ?? null,
        status: () => stage.responseStatusCode ?? 0,
        headers: () => names,
        headersArray: () => stage.responseHeaders ?? [],
        body: readBody,
        text: () => readBody().then((body) => body.toString('utf8')),
      };
    },
    /** Answers from `response` (what fetch() returned), optionally with another body, or from status/headers/body. */
    /* NOSONAR */ async fulfill({ response, status, headers: given, body, provenance } = {}) {
      if (route.answered) return false;
      let responseHeaders;
      let payload = body;
      const code = status ?? (response ? response.status() : 200);
      const noBody = request.method === 'HEAD' || code === 204 || code === 205 || code === 304;
      if (response) {
        if (payload == null && !noBody) payload = await response.body();
        // the body arrives decoded, so its encoding and length no longer apply
        responseHeaders = response.headersArray().filter((h) => !NOT_REPLAYED.has(h.name.toLowerCase()));
        if (given) {
          const names = new Set(Object.keys(given).map((name) => name.toLowerCase()));
          responseHeaders = responseHeaders.filter((h) => !names.has(h.name.toLowerCase()));
          responseHeaders.push(...Object.entries(given).map(([name, value]) => ({ name, value: String(value) })));
        }
      } else {
        responseHeaders = Object.entries(given ?? {}).map(([name, value]) => ({ name, value: String(value) }));
      }
      responseHeaders = responseHeaders.filter((h) => !NOT_REPLAYED.has(h.name.toLowerCase()));
      if (response && body != null) {
        responseHeaders = responseHeaders.filter((h) => !STALE_AFTER_EDIT.has(h.name.toLowerCase()));
        responseHeaders.push({ name: 'cache-control', value: 'no-store' });
      }
      let bytes;
      if (noBody) bytes = Buffer.alloc(0);
      else if (Buffer.isBuffer(payload)) bytes = payload;
      else bytes = Buffer.from(payload ?? '', 'utf8');
      if (bytes.length > MAX_ANSWER_BYTES) {
        onAnswerTooLarge?.(bytes.length, staged);
        // A response the browser already holds goes on as the portal sent it. Nothing is asked a second time.
        return staged ? send('Fetch.continueRequest', {}).then(() => false) : route.abort().then(() => false);
      }
      if (!noBody) responseHeaders.push({ name: 'content-length', value: String(bytes.length) });
      // A local HEAD answer announces the length its GET would send.
      else if (request.method === 'HEAD' && !response && /^\d+$/.test(String(given?.['content-length'] ?? '')))
        responseHeaders.push({ name: 'content-length', value: String(given['content-length']) });
      const acknowledged = await send('Fetch.fulfillRequest', {
        responseCode: code,
        responseHeaders,
        body: bytes.toString('base64'),
      });
      if (acknowledged && provenance)
        await Promise.resolve()
          .then(() => onFulfilled?.(provenance))
          .catch(() => {});
      return acknowledged;
    },
    /** Lets the request go to the online portal untouched. */
    fallback: () => {
      if (fetched && !SAFE_METHODS.has(request.method)) return route.abort();
      // A request paused at its response: the response goes on as the portal sent it.
      if (staged) return send('Fetch.continueRequest', {});
      return send(
        'Fetch.continueRequest',
        headersChanged
          ? { headers: Object.entries(headers).map(([name, value]) => ({ name, value: String(value) })) }
          : {},
      );
    },
    abort: () => send('Fetch.failRequest', { errorReason: 'Aborted' }),
    disposeResponses: async () => {
      const owned = [...responses];
      responses.clear();
      await Promise.allSettled(owned.map(async (response) => response.dispose?.()));
    },
  };
  return { route, end };
}
