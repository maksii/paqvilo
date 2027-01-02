// Authenticated, loopback-only control of the browser owned by `paqvilo dev`.
// This deliberately exposes bounded inspections, never arbitrary JavaScript or form actions.
import path from 'node:path';
import http from '../mirage/lib/node-builtins.mjs';
import crypto from 'node:crypto';
import { refreshUrl } from './navigation.mjs';
import { consoleLocation } from './console-location.mjs';
import { discoveryOwner, prepareOwnedDiscovery, sweepStaleDiscovery } from './agent-discovery.mjs';
import { piercedSnapshot, SNAPSHOT_ATTRIBUTES, SNAPSHOT_PANEL_IDS, SNAPSHOT_TEXT_BLOCKED } from './dom-pierce.mjs';
import { identitySummary } from './mirage-identity.mjs';
import { expectedKeys } from '../mirage/lib/close-matches.mjs';

const MAX_EVENTS = 500;
const MAX_BODY = 32 * 1024;
const MAX_TEXT = 2000;
const MAX_ITEMS = 200;
const MAX_IMAGE = 8 * 1024 * 1024;
const MAX_JSON = 4 * 1024 * 1024;
const DEFAULT_STYLES = ['display', 'visibility', 'position', 'color', 'background-color', 'font-size'];
const SUSPENDED_MESSAGE = 'The owned tab is outside the target origin; it resumes when the tab returns';
// Hang guard for one page operation when the caller sends no timeoutMs: a page paused in the debugger never answers.
const BROWSER_OPERATION_TIMEOUT_MS = 60_000;
// The page snapshot's selectors, from the lists the pierced snapshot shares (lense/dom-pierce.mjs).
const PANEL_SELECTOR = SNAPSHOT_PANEL_IDS.map((id) => `#${id}`).join(',');
const TEXT_BLOCKED_SELECTOR = [
  ...SNAPSHOT_TEXT_BLOCKED,
  PANEL_SELECTOR,
  '[contenteditable]:not([contenteditable="false"])',
].join(',');

export function redactUrl(value) {
  try {
    const url = new URL(String(value));
    if (!['http:', 'https:'].includes(url.protocol)) return '[non-HTTP URL]';
    url.username = '';
    url.password = '';
    url.hash = '';
    // Mutating URL.searchParams repeatedly reparses/serializes the entire URL each time.
    // Build once so a query-heavy portal request cannot stall browser interception/logging.
    const query = new URLSearchParams();
    for (const key of new Set(url.searchParams.keys())) query.append(key, '[redacted]');
    url.search = query.toString();
    return url.href.slice(0, MAX_TEXT);
  } catch {
    return '[invalid URL]';
  }
}

/**
 * Redacts one snapshot element in place (agent snapshot, Inspect's pierced read): its text, attributes, styles and frame
 * URL; links resolve against `pageBase` and keep no query values.
 */
export function redactSnapshotElement(element, pageBase) {
  if (element.scope?.frame) element.scope.frame.url = redactUrl(element.scope.frame.url);
  element.text = redactText(element.text);
  for (const [name, value] of Object.entries(element.attributes)) {
    if (!['href', 'src'].includes(name)) element.attributes[name] = redactText(value, 500);
    else {
      try {
        element.attributes[name] = redactUrl(new URL(value, pageBase).href);
      } catch {
        element.attributes[name] = '[invalid URL]';
      }
    }
  }
  for (const [name, value] of Object.entries(element.style)) element.style[name] = redactText(value, 500);
  return element;
}

/**
 * Best-effort secret redaction; arbitrary application text can still contain business data. A Digest value is a list
 * and is redacted to the end of its line, a cookie list with every entry, and a quoted value that never ends (a text
 * cut short) to the end of the text.
 */
export function redactText(value, limit = MAX_TEXT) {
  return String(value ?? '')
    .slice(0, 16_000)
    .replace(/https?:\/\/[^\s<>"']+/gi, redactUrl)
    .replace(/\bBearer\s+[\w.+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, '[redacted JWT]')
    .replace(/\bDigest +[\w-]+=.*/gi, 'Digest [redacted]')
    .replace(/(\bcookie\s*[:=]\s*)[^\s,;"'\\=]+=[^\s,;"'\\]*(?:;\s*[^\s,;"'\\=]+=[^\s,;"'\\]*)*/gi, '$1[redacted]')
    .replace(
      /((?:["']?)(?:password|passwd|secret|token|access_token|refresh_token|id_token|authorization|cookie|api[_-]?key)(?:\\*["']?)\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*(?:"|\\?$)|'(?:[^'\\]|\\.)*(?:'|\\?$)|\\"(?:[^"\\]|\\\\(?:\\.|[^\\]))*\\"|\\+"[^"]*(?:"|$)|\\+'[^']*(?:'|$)|(?:Basic|Digest|Negotiate|NTLM)\s+[^\s,;]+|[^\s,;]+)/gi, // NOSONAR: regex kept: a rewrite would change matches or captures
      '$1[redacted]',
    )
    .slice(0, limit);
}

const sameOrigin = (url, origin) => {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
};
const fault = (status, code, message) => Object.assign(new Error(message), { status, code });
const integer = (value, fallback, maximum, minimum = 1) => {
  if (value === undefined || value === null) return fallback;
  if (
    !/^\d+$/.test(String(value)) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) < minimum ||
    Number(value) > maximum
  )
    throw fault(400, 'invalid_argument', `Expected an integer from ${minimum} to ${maximum}`);
  return Number(value);
};
const fields = (body, allowed) => {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw fault(400, 'invalid_argument', 'Expected a JSON object');
  for (const key of Object.keys(body))
    if (!allowed.includes(key)) throw fault(400, 'invalid_argument', `Unknown field: ${key}${expectedKeys(allowed)}`);
};

function json(response, status, body) {
  if (response.destroyed || response.writableEnded) return;
  let serialized = JSON.stringify(body);
  if (Buffer.byteLength(serialized) > MAX_JSON) {
    status = 413;
    serialized = JSON.stringify({
      error: {
        code: 'response_too_large',
        message: 'Response exceeds 4 MiB; request fewer elements/events or shorter text',
      },
    });
  }
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(serialized);
}

async function readBody(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? ''))
    throw fault(415, 'content_type', 'Send application/json');
  if (Number(request.headers['content-length']) > MAX_BODY)
    throw fault(413, 'body_too_large', 'Request body exceeds 32 KiB');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw fault(413, 'body_too_large', 'Request body exceeds 32 KiB');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw fault(400, 'invalid_json', 'Request body is not valid JSON');
  }
}

// Runs only this fixed inspection program. The client supplies CSS selectors and property names.
function inspectDom({ origin, selector, limit, textLimit, styles, names, blocked, panels }) {
  if (location.origin !== origin) return { denied: true };
  let nodes;
  try {
    nodes = document.querySelectorAll(selector);
  } catch {
    return { invalidSelector: true };
  }
  const elements = [];
  let total = 0;
  const textOf = (node) => {
    if (node.matches(blocked)) return '';
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    let text = '';
    let inspected = 0;
    for (;;) {
      const child = walker.nextNode();
      if (!child || text.length >= textLimit || inspected++ >= 300) break;
      if (!child.parentElement?.closest(blocked)) text += child.data.slice(0, textLimit - text.length) + ' ';
    }
    return text.replace(/\s+/g, ' ').trim().slice(0, textLimit);
  };
  for (let index = 0; index < nodes.length; index++) {
    const node = nodes[index];
    if (node.closest(panels)) continue;
    total++;
    if (elements.length >= limit) continue;
    const rect = node.getBoundingClientRect();
    const computed = getComputedStyle(node);
    const attributes = {};
    for (const name of names) {
      const value = node.getAttribute(name);
      if (value !== null) attributes[name] = value.slice(0, 500);
    }
    elements.push({
      index,
      tag: node.localName,
      attributes,
      text: textOf(node),
      visible: rect.width > 0 && rect.height > 0 && computed.visibility !== 'hidden' && computed.display !== 'none',
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      style: Object.fromEntries(styles.map((name) => [name, computed.getPropertyValue(name).slice(0, 500)])),
    });
  }
  return { url: location.href, title: document.title.slice(0, 500), total, truncated: total > limit, elements };
}

/** Start for an owned browser only. No server or discovery file is created when disabled/attached. */
export async function startAgentServer({
  session,
  context,
  panel,
  attached = false,
  stop = () => {},
  runtime = {},
  options = {},
}) {
  if (attached || session.cfg.agent?.enabled === false) return null;
  const { cfg } = session;
  const id = crypto.randomBytes(12).toString('hex');
  const token = crypto.randomBytes(32).toString('hex');
  const authorization = Buffer.from(`Bearer ${token}`);
  const maxEvents = integer(options.maxEvents, MAX_EVENTS, MAX_EVENTS);
  const directory = path.join(cfg.stateDir, 'agents');
  const discoveryFile = path.join(directory, `${id}.json`);
  const startedAt = new Date().toISOString();
  const events = [];
  const eventSizes = new WeakMap();
  let eventBytes = 0;
  const pages = new Map();
  const pageIds = new WeakMap();
  const requests = new WeakMap();
  const responses = new WeakSet();
  const documents = new WeakMap();
  const pendingNavigations = new WeakMap();
  const currentDocuments = new WeakMap();
  const documentRevisions = new WeakMap();
  const busy = new WeakSet();
  const removers = new Set();
  const sockets = new Set();
  let sequence = 0;
  let requestNumber = 0;
  let pageNumber = 0;
  let stopped = false;
  let operations = 0;
  // Playwright calls with their own deadline (page.screenshot, page.goto) that have started and not settled. close()
  // removes the discovery file first and waits for these after the HTTP server stops. Calls without a deadline of their own (page reads and viewport
  // resizes) are not tracked: they end with the page, which the session owns, so close() never waits on a page that
  // does not answer.
  const operationsRunning = new Set();
  const owned = (promise) => {
    operationsRunning.add(promise);
    promise.finally(() => operationsRunning.delete(promise)).catch(() => {});
    return promise;
  };
  let closing;
  let discovery;
  // Removes the discovery file and gives up its ownership; a no-op until the file is written.
  let releaseDiscovery = () => {};
  const on = (target, name, handler, local) => {
    target.on(name, handler);
    const remove = () => {
      target.off(name, handler);
      removers.delete(remove);
    };
    removers.add(remove);
    local?.push(remove);
    return remove;
  };
  const push = (event) => {
    if (stopped) return;
    let entry = { sequence: ++sequence, at: new Date().toISOString(), ...event };
    let bytes = Buffer.byteLength(JSON.stringify(entry));
    if (bytes > 32 * 1024) {
      entry = { sequence, at: entry.at, type: 'truncated', originalType: event.type, reason: 'Event exceeds 32 KiB' };
      bytes = Buffer.byteLength(JSON.stringify(entry));
    }
    events.push(entry);
    eventSizes.set(entry, bytes);
    eventBytes += bytes;
    while (events.length > maxEvents || eventBytes > 1024 * 1024) eventBytes -= eventSizes.get(events.shift());
  };
  const location = (value) => {
    try {
      return redactUrl(new URL(value, cfg.origin).href);
    } catch {
      return '[invalid URL]';
    }
  };
  const ownsPage = options.ownsPage ?? (() => true);
  // The agent is bound to cfg.origin for its whole life. The attached inspector serves page routes; while none
  // is attached, the bound origin still classifies the owned tab's requests and navigations.
  let inspector = options.deferred ? null : { origin: cfg.origin };
  const inOrigin = (url) => sameOrigin(url, cfg.origin);
  const inspectable = (page, address) =>
    Boolean(inspector) && ownsPage(page) && sameOrigin(address ?? page.url(), inspector.origin);
  const active = (page) => !page.isClosed() && inspectable(page);
  const documentUrl = (url) => {
    try {
      const value = new URL(url);
      value.hash = '';
      return value.href;
    } catch {
      return null;
    }
  };
  const nextDocument = (page) => {
    const revision = (documentRevisions.get(page) ?? 0) + 1;
    documentRevisions.set(page, revision);
    return `${pageIds.get(page)}:${revision}`;
  };
  const reloadAllowed = (page, address) =>
    documents.get(page)?.method === 'GET' &&
    !pendingNavigations.has(page) &&
    documents.get(page).url === documentUrl(address ?? page.url());
  // Use the same observed URL for the origin check, redaction, reload eligibility and tab counts.
  const tabSnapshot = () => {
    const listed = [];
    let externalTabCount = 0,
      blankTabCount = 0;
    for (const [pageId, page] of pages) {
      if (page.isClosed()) continue;
      const address = page.url();
      if (address === 'about:blank') blankTabCount++;
      else if (!inspectable(page, address)) externalTabCount++;
      else
        listed.push({
          id: pageId,
          documentId: currentDocuments.get(page)?.id,
          url: redactUrl(address),
          viewport: page.viewportSize?.() ?? null,
          reloadAllowed: reloadAllowed(page, address),
          documentMethod: documents.get(page)?.method ?? null,
        });
    }
    return { access: { portalPageCount: listed.length, externalTabCount, blankTabCount }, pages: listed };
  };
  const recordRequest = (request, page) => {
    if (requests.has(request)) return;
    let pending;
    try {
      if (page && request.isNavigationRequest?.() && request.frame() === page.mainFrame?.()) {
        pending = {
          request,
          method: request.method(),
          url: documentUrl(request.url()),
          documentId: nextDocument(page),
        };
        pendingNavigations.set(page, pending);
      }
    } catch {
      /* a popup's initial navigation can have no public frame */
    }
    if (
      page
        ? !active(page) &&
          !(inOrigin(request.url()) && (page.url() === 'about:blank' || request.isNavigationRequest?.()))
        : !inOrigin(request.url())
    )
      return;
    const record = {
      requestId: String(++requestNumber),
      ...(page
        ? { pageId: pageIds.get(page), documentId: pending?.documentId ?? currentDocuments.get(page)?.id }
        : { unattributed: true }),
      method: request.method(),
      url: redactUrl(request.url()),
      resourceType: request.resourceType(),
      started: Date.now(),
    };
    requests.set(request, record);
    const { started, ...publicRecord } = record;
    push({ type: 'request', ...publicRecord });
  };
  const recordResponse = (response) => {
    const record = requests.get(response.request());
    if (!record || responses.has(response)) return;
    responses.add(response);
    const { started, ...publicRecord } = record;
    const headers = response.headers?.() ?? {};
    const length = Number(headers['content-length']);
    push({
      type: 'response',
      ...publicRecord,
      status: response.status(),
      durationMs: Date.now() - started,
      ...(headers['content-type'] ? { contentType: redactText(headers['content-type'], 120) } : {}),
      ...(Number.isSafeInteger(length) && length >= 0 ? { advertisedBytes: length } : {}),
    });
  };
  const finishRequest = (request, failed = false) => {
    const record = requests.get(request);
    if (!record) return;
    requests.delete(request);
    const { started, ...publicRecord } = record;
    if (failed)
      return push({
        type: 'requestfailed',
        ...publicRecord,
        durationMs: Date.now() - started,
        error: redactText(request.failure()?.errorText),
      });
    const raw = request.timing?.() ?? {};
    const timing = Object.fromEntries(
      [
        'domainLookupStart',
        'domainLookupEnd',
        'connectStart',
        'secureConnectionStart',
        'connectEnd',
        'requestStart',
        'responseStart',
        'responseEnd',
      ]
        .filter((name) => Number.isFinite(raw[name]) && raw[name] >= 0)
        .map((name) => [name, raw[name]]),
    );
    push({ type: 'requestfinished', ...publicRecord, durationMs: Date.now() - started, timing });
  };
  const listenPage = (page) => {
    if (stopped || pageIds.has(page) || !ownsPage(page)) return;
    const pageId = String(++pageNumber);
    pageIds.set(page, pageId);
    pages.set(pageId, page);
    currentDocuments.set(page, { id: nextDocument(page), url: page.url() });
    const local = [];
    on(
      page,
      'close',
      () => {
        pages.delete(pageId);
        for (const remove of local) remove();
        push({ type: 'page-closed', pageId });
      },
      local,
    );
    on(
      page,
      'framenavigated',
      (frame) => {
        if (frame !== page.mainFrame?.()) return;
        const pending = pendingNavigations.get(page);
        pendingNavigations.delete(page);
        // History restoration and documents already present at startup have no observed request.
        // Treat them as unknown instead of assuming the current document was loaded with GET.
        if (pending?.url === documentUrl(frame.url()))
          documents.set(page, { method: pending.method, url: pending.url });
        else documents.delete(page);
        const previous = currentDocuments.get(page);
        const wasInOrigin = inOrigin(previous?.url);
        const address = frame.url();
        // Fragment-only changes retain current errors. New documents and SPA route changes
        // get distinct diagnostic revisions, including history restoration without a request.
        const fragmentOnly =
          !pending && previous?.url !== address && documentUrl(previous?.url) === documentUrl(address);
        if (!fragmentOnly) currentDocuments.set(page, { id: pending?.documentId ?? nextDocument(page), url: address });
        else previous.url = address;
        if (!inOrigin(address)) push({ type: 'page-left-origin', pageId });
        else
          push({
            type: wasInOrigin ? 'navigation' : 'page-entered-origin',
            pageId,
            documentId: currentDocuments.get(page).id,
            url: redactUrl(address),
            method: documents.get(page)?.method ?? null,
          });
      },
      local,
    );
    on(
      page,
      'console',
      (message) => {
        if (!active(page)) return;
        const location = message.location?.() ?? {};
        const place = consoleLocation(message, page.url());
        push({
          type: 'console',
          pageId,
          documentId: currentDocuments.get(page).id,
          level: message.type(),
          text: redactText(message.text()),
          ...(location.url ? { url: redactUrl(location.url), line: place.line, column: place.column } : {}),
        });
      },
      local,
    );
    on(
      page,
      'pageerror',
      (error) => {
        if (active(page))
          push({
            type: 'pageerror',
            pageId,
            documentId: currentDocuments.get(page).id,
            text: redactText(error.message),
          });
      },
      local,
    );
    on(page, 'request', (request) => recordRequest(request, page), local);
    on(page, 'response', recordResponse, local);
    on(page, 'requestfinished', (request) => finishRequest(request), local);
    on(
      page,
      'requestfailed',
      (request) => {
        if (pendingNavigations.get(page)?.request === request) {
          pendingNavigations.delete(page);
          // A download, a 204 answer or a stopped navigation leaves the document it was asked from in place.
          if (request.failure?.()?.errorText !== 'net::ERR_ABORTED') documents.delete(page);
        }
        finishRequest(request, true);
      },
      local,
    );
  };
  context.pages().forEach(listenPage);
  on(context, 'page', listenPage);
  // The page ledgers (session.requestSummary) also hold requests interception never pauses.
  if (typeof session.observeRequests === 'function') removers.add(session.observeRequests(context));
  // Playwright emits a popup's first request/response before its Page exists. Its public
  // Request.frame() remains unavailable; never guess a page from its URL (popups can share it).
  on(context, 'request', (request) => {
    if (options.ownsPage) return; // An unowned popup cannot be attributed to a dedicated app tab.
    if (!request.isNavigationRequest?.()) return;
    try {
      request.frame();
    } catch {
      recordRequest(request);
    }
  });
  on(context, 'response', (response) => {
    if (requests.get(response.request())?.unattributed) recordResponse(response);
  });
  on(context, 'requestfinished', (request) => {
    if (requests.get(request)?.unattributed) finishRequest(request);
  });
  on(context, 'requestfailed', (request) => {
    if (requests.get(request)?.unattributed) finishRequest(request, true);
  });
  on(session, 'fault', (error, url) =>
    push({ type: 'overlay-error', text: redactText(error.message), ...(url ? { url: location(url) } : {}) }),
  );
  on(session, 'dialog', (entry) => {
    if (!['dismissed', 'accepted'].includes(entry.disposition) || !entry.page || !active(entry.page)) return;
    push({
      type: 'dialog',
      pageId: pageIds.get(entry.page),
      documentId: currentDocuments.get(entry.page)?.id,
      dialogType: redactText(entry.type, 80),
      text: redactText(entry.message),
      disposition: entry.disposition,
    });
  });
  on(session, 'refreshed', ({ files = [], how, baselineChanged = false } = {}) =>
    push({
      type: 'refresh',
      files: files.slice(0, MAX_ITEMS).map((file) => session.rel(file)),
      truncated: files.length > MAX_ITEMS,
      how,
      baselineChanged,
    }),
  );
  on(session, 'hit', (hit) =>
    push({
      type: 'overlay',
      pageId: hit.page ? pageIds.get(hit.page) : undefined,
      url: location(hit.url),
      kind: hit.type,
      sources: (hit.sources ?? []).slice(0, 30).map(({ rel, kind, action }) => ({ rel, kind, action })),
    }),
  );

  /* NOSONAR: mixed return values are part of the contract */ const textRowValue = (key, value) => {
    if (typeof value === 'string') {
      if (key === 'url') return location(value);
      return redactText(value);
    }
    if (typeof value === 'boolean' || typeof value === 'number') return value;
    return null;
  };
  const textRows = (rows, keys) =>
    (rows ?? [])
      .slice(0, MAX_ITEMS)
      .map((row) =>
        Object.fromEntries(
          keys.filter((key) => row[key] !== undefined).map((key) => [key, textRowValue(key, row[key])]),
        ),
      );
  const header = () => ({
    id,
    session: {
      ...discovery,
      token: undefined,
      ...(cfg.sourceSelection ? { sourceSelection: cfg.sourceSelection } : {}),
    },
    readiness: { browser: true, watcher: Boolean(runtime.watching), stopping: stopped },
    // CDP lists no clients, and target `attached` flags include Paqvilo's own connection, so an external
    // debugger's presence cannot be reported truthfully: report only the port.
    debugger: { port: runtime.debugPort ?? null },
  });
  const suspendedState = () => ({
    ...header(),
    inspection: { suspended: true, reason: 'non-target-origin' },
    ...tabSnapshot(),
  });
  const attachedState = () => {
    const state = inspector.sessionState();
    return { ...header(), ...state, inspection: { ...state.inspection, suspended: false }, pages: tabSnapshot().pages };
  };
  const servedVersion = () => {
    // `suppressed`: in front of the site's own local Mirage, which renders the working copy (set by the panel).
    if (cfg.mirage || !session.served || session.served.suppressed) return null;
    const snapshot = session.served.snapshot();
    return {
      baseline: snapshot.baseline,
      differs: snapshot.differs,
      deployed: snapshot.deployed,
      search: snapshot.search ?? null,
      files: snapshot.files.map((file) => ({
        rel: file.rel,
        kind: file.kind,
        name: file.name,
        state: file.state,
        changed: file.changed,
        places: file.places,
        versions: file.versions ?? null,
        pages: file.pages.map((page) => ({
          url: page.url,
          count: page.count,
          places: page.places.map((place) => ({
            ...place,
            local: redactText(place.local),
            served: redactText(place.served),
          })),
        })),
      })),
    };
  };

  const portalState = () => ({
    ...header(),
    browserScope: {
      mode: cfg.portals ?? 'selected',
      stopScope: 'browser',
      targets: (cfg.devTargets ?? [{ siteName: cfg.siteName, envName: cfg.envName, origin: cfg.origin }]).map(
        ({ siteName, envName, origin }) => ({ site: siteName, environment: envName, origin }),
      ),
    },
    // The Mirage that served this target when the session started (mirage-identity.mjs), or null.
    mirage: cfg.mirageIdentity ? identitySummary(cfg.mirageIdentity) : null,
    // How many local corrections the hosted site has, none of which Lense applies (hosted-corrections.mjs).
    ...(cfg.localCorrections ? { corrections: cfg.localCorrections } : {}),
    baseline: {
      spec: session.baseline.spec,
      requested: cfg.site.markup?.requestedBaseline ?? session.baseline.spec,
      commit: session.baseline.commit,
      available: session.baseline.available,
      ...(session.baseline.error ? { error: redactText(session.baseline.error) } : {}),
    },
    git: session.head
      ? {
          branch: session.head.branch,
          commit: session.head.commit,
          detached: Boolean(session.head.detached),
          headMoved: Boolean(session.baseline.available && session.head.commit !== session.baseline.commit),
        }
      : null,
    // Files the pages opened show in another version than the baseline holds (the checkout is ahead of the portal
    // or behind it), the places, and the Git refs whose versions explain those pages.
    served: servedVersion(),
    overlay: {
      scope: cfg.site.scope,
      bypass: session.bypass,
      liveReload: session.liveReload,
      stats: {
        webFiles: session.model.webFileByUrl.size,
        inlineBlocks: session.rewriter.activeBlocks,
        patches: session.rewriter.patches.length,
      },
      changedFiles: [...session.changedFiles].slice(0, MAX_ITEMS).map((file) => session.rel(file)),
      changedCount: session.changedFiles.size,
      disabledSources: [...(session.disabled ?? [])].slice(0, MAX_ITEMS),
      disabledCount: session.disabled?.size ?? 0,
      needsDeploy: textRows(session.rewriter.unsupported, ['rel', 'reason']),
      warnings: (session.model.warnings ?? []).slice(0, MAX_ITEMS).map((value) => redactText(value)),
    },
    truncated: {
      changedFiles: session.changedFiles.size > MAX_ITEMS,
      disabledSources: (session.disabled?.size ?? 0) > MAX_ITEMS,
      needsDeploy: session.rewriter.unsupported.length > MAX_ITEMS,
      warnings: (session.model.warnings?.length ?? 0) > MAX_ITEMS,
    },
    ...tabSnapshot(),
  });
  const sessionState = () => {
    if (!inspector) return suspendedState();
    return inspector.sessionState ? attachedState() : portalState();
  };
  const pageState = (page, pageId) => {
    if (inspector?.pageState)
      return {
        ...inspector.pageState(page),
        page: {
          id: pageId,
          documentId: currentDocuments.get(page)?.id,
          url: redactUrl(page.url()),
          reloadAllowed: reloadAllowed(page),
          documentMethod: documents.get(page)?.method ?? null,
        },
        runtime: {
          events: events
            .filter(
              (event) =>
                event.pageId === pageId &&
                event.documentId === currentDocuments.get(page)?.id &&
                ['pageerror', 'console', 'requestfailed'].includes(event.type),
            )
            .slice(-100),
          retention: {
            oldestSequence: events[0]?.sequence ?? sequence + 1,
            latestSequence: sequence,
            retained: events.length,
            dropped: Math.max(0, sequence - events.length),
          },
        },
      };
    const state = panel?.stateFor(page);
    const hits = session.pageHits?.get(page) ?? [];
    const documentId = currentDocuments.get(page)?.id;
    // The panel's lists (overridden, same as deployed, differs but not applied, paused), or the recorded sources.
    const resourceRows = state
      ? [...(state.items ?? []), ...(state.insync ?? []), ...(state.notApplied ?? []), ...(state.paused ?? [])]
      : hits.flatMap((hit) => hit.sources ?? []);
    const hitsTrimmed = session.pageHitsTrimmed?.get(page) ?? 0;
    // The panel already summarized this document. Its row limit is higher than the agent's.
    const ledger = state?.requests ?? session.requestSummary?.(page, { limit: MAX_ITEMS }) ?? null;
    const requestsTruncated = Boolean(ledger && (ledger.truncated || ledger.items.length > MAX_ITEMS));
    const runtimeEvents = events.filter(
      (event) =>
        event.pageId === pageId &&
        event.documentId === documentId &&
        ['pageerror', 'console', 'requestfailed'].includes(event.type),
    );
    return {
      page: {
        id: pageId,
        documentId,
        url: redactUrl(page.url()),
        reloadAllowed: reloadAllowed(page),
        documentMethod: documents.get(page)?.method ?? null,
      },
      overlay: { online: session.bypass, live: session.liveReload, scope: cfg.site.scope },
      resources: textRows(resourceRows, [
        'rel',
        'kind',
        'group',
        'url',
        'action',
        'note',
        'edited',
        'count',
        'differs',
        'isNew',
        'paused',
        'state',
        'reason',
      ]),
      pageFiles: textRows(state?.page?.sources, ['rel', 'kind', 'label', 'empty']),
      // Every request of the current document and where it came from (request-classes.mjs).
      requests: ledger && {
        total: ledger.total,
        truncated: requestsTruncated,
        counts: ledger.counts,
        items: ledger.items.slice(0, MAX_ITEMS).map((item) => ({
          ...item,
          url: item.class === 'external' ? item.url : location(item.url),
          ...(item.note ? { note: redactText(item.note) } : {}),
        })),
      },
      diagnostics: {
        problems: textRows(state?.problems, ['type', 'text', 'rel', 'where', 'line', 'col', 'count']),
        notes: textRows(state?.notes, ['rel', 'reason']),
        needsDeploy: textRows(state?.needsDeploy ?? session.rewriter.unsupported, ['rel', 'reason']),
      },
      runtime: {
        panelDiagnosticsAvailable: Boolean(state),
        events: runtimeEvents.slice(-100),
        retention: {
          oldestSequence: events[0]?.sequence ?? sequence + 1,
          latestSequence: sequence,
          retained: events.length,
          dropped: Math.max(0, sequence - events.length),
        },
      },
      limits: {
        maxItems: MAX_ITEMS,
        resourcesTruncated: resourceRows.length > MAX_ITEMS || hitsTrimmed > 0,
        // Hits of this document dropped by the session's 500-hit bound: their rows are missing above.
        hitsTrimmed,
        pageFilesTruncated: (state?.page?.sources?.length ?? 0) > MAX_ITEMS,
        requestsTruncated,
        problemsTruncated: (state?.problems?.length ?? 0) > MAX_ITEMS,
        notesTruncated: (state?.notes?.length ?? 0) > MAX_ITEMS,
        needsDeployTruncated: (state?.needsDeploy ?? session.rewriter.unsupported).length > MAX_ITEMS,
        runtimeEventsTruncated: runtimeEvents.length > 100,
      },
    };
  };
  const withPage = async (page, timeoutMs, action) => {
    if (busy.has(page))
      throw fault(
        409,
        'page_busy',
        'A previous browser operation is still running; resume a paused debugger or wait for it to finish',
      );
    if (operations >= 4) throw fault(409, 'session_busy', 'Four browser operations are already running');
    busy.add(page);
    operations++;
    let timer;
    const running = Promise.resolve()
      .then(action)
      .finally(() => {
        busy.delete(page);
        operations--;
      });
    try {
      const result = await Promise.race([
        running,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(fault(504, 'action_timeout', 'The browser operation timed out')), timeoutMs);
        }),
      ]);
      if (!active(page))
        throw fault(403, 'origin_changed', 'The page left the configured portal origin during the operation');
      return result;
    } finally {
      clearTimeout(timer);
    }
  };
  /* NOSONAR */ const server = http.createServer(async (request, response) => {
    try {
      if (stopped) throw fault(503, 'stopping', 'Development session is stopping');
      if (
        request.headers.host !== new URL(discovery.endpoint).host ||
        request.headers.origin !== undefined ||
        request.headers['sec-fetch-site'] !== undefined
      )
        throw fault(403, 'browser_request', 'This endpoint accepts local agent requests only');
      const supplied = Buffer.from(request.headers.authorization ?? '');
      if (supplied.length !== authorization.length || !crypto.timingSafeEqual(supplied, authorization))
        throw fault(401, 'unauthorized', 'A valid session bearer token is required');
      const url = new URL(request.url, discovery.endpoint);
      if (url.origin !== discovery.endpoint) throw fault(400, 'invalid_url', 'Expected a relative API path');
      if (request.method === 'GET') {
        if (url.pathname === '/v1/session') return json(response, 200, sessionState());
        if (url.pathname === '/v1/pages') return json(response, 200, { pages: tabSnapshot().pages });
        if (url.pathname === '/v1/events') {
          const after = integer(url.searchParams.get('after'), 0, Number.MAX_SAFE_INTEGER, 0);
          const limit = integer(url.searchParams.get('limit'), 100, MAX_EVENTS);
          const selected = events.filter((event) => event.sequence > after).slice(0, limit);
          return json(response, 200, {
            sessionId: id,
            latestSequence: sequence,
            cursorAhead: after > sequence,
            events: selected,
            oldestSequence: events[0]?.sequence ?? sequence + 1,
            nextSequence: selected.at(-1)?.sequence ?? Math.min(after, sequence),
            dropped: Math.max(0, (events[0]?.sequence ?? 1) - after - 1),
            hasMore: Boolean(selected.length && selected.at(-1).sequence < sequence),
          });
        }
      }
      if (request.method === 'POST' && url.pathname === '/v1/stop') {
        fields(await readBody(request), []);
        json(response, 200, { stopping: true });
        setImmediate(stop);
        return;
      }
      const match = /^\/v1\/pages\/(\d+)\/(state|dom|screenshot|navigate|reload|viewport|coverage)$/.exec(url.pathname);
      const requestedPage = /^\/v1\/pages\/([^/]+)\//.exec(url.pathname)?.[1];
      if (requestedPage !== undefined) integer(requestedPage, undefined, Number.MAX_SAFE_INTEGER);
      if (!match) throw fault(404, 'not_found', 'Unknown agent API endpoint');
      const scope = inspector;
      if (!scope) throw fault(409, 'session_suspended', SUSPENDED_MESSAGE);
      const [, pageId, action] = match;
      const page = pages.get(pageId);
      if (!page || !active(page))
        throw fault(404, 'page_not_found', 'The page is closed or outside the configured portal origin');
      if (action === 'state' && request.method === 'GET') return json(response, 200, pageState(page, pageId));
      if (request.method !== 'POST' || action === 'state')
        throw fault(405, 'method_not_allowed', 'Unsupported HTTP method');
      const body = await readBody(request);
      if (action === 'coverage') {
        fields(body, ['limit', 'samples', 'timeoutMs']);
        if (typeof panel?.coverageFor !== 'function')
          throw fault(409, 'coverage_unavailable', 'Identification coverage needs the dev panel of a portal session');
        const timeout = integer(body.timeoutMs, BROWSER_OPERATION_TIMEOUT_MS, 120_000);
        const coverage = await withPage(page, timeout, () =>
          panel.coverageFor(page, {
            limit: integer(body.limit, 20_000, 50_000, 1),
            samples: integer(body.samples, 40, MAX_ITEMS, 0),
          }),
        );
        if (!coverage.available) throw fault(409, 'coverage_unavailable', coverage.reason);
        const result = { ...coverage };
        delete result.available;
        return json(response, 200, { page: { id: pageId, url: redactUrl(page.url()) }, coverage: result });
      }
      if (action === 'viewport') {
        fields(body, ['width', 'height', 'timeoutMs']);
        if (body.width == null || body.height == null)
          throw fault(400, 'invalid_argument', 'width and height are required');
        const viewport = {
          width: integer(body.width, undefined, 4096, 320),
          height: integer(body.height, undefined, 4096, 240),
        };
        const timeout = integer(body.timeoutMs, BROWSER_OPERATION_TIMEOUT_MS, 120_000);
        await withPage(page, timeout, () => page.setViewportSize(viewport));
        return json(response, 200, { page: { id: pageId, url: redactUrl(page.url()) }, viewport });
      }
      if (action === 'dom') {
        fields(body, ['selector', 'limit', 'textLimit', 'styles', 'pierce', 'timeoutMs']);
        if (body.pierce !== undefined && typeof body.pierce !== 'boolean')
          throw fault(400, 'invalid_argument', 'pierce must be true or false');
        const selector = body.selector ?? 'body *';
        if (typeof selector !== 'string' || selector.length > 1000 || !selector.trim())
          throw fault(400, 'invalid_argument', 'selector must be a non-empty CSS selector of at most 1000 characters');
        const styles = body.styles ?? DEFAULT_STYLES;
        if (
          !Array.isArray(styles) ||
          styles.length > 20 ||
          styles.some((name) => typeof name !== 'string' || name.length > 80 || !/^(?:[a-z-]+|--[\w-]+)$/.test(name))
        )
          throw fault(400, 'invalid_argument', 'styles must contain at most 20 CSS property names');
        const timeout = integer(body.timeoutMs, BROWSER_OPERATION_TIMEOUT_MS, 120_000);
        const read = {
          origin: scope.origin,
          selector,
          limit: integer(body.limit, 100, MAX_ITEMS),
          textLimit: integer(body.textLimit, 500, 2000, 0),
          styles,
        };
        // pierce reads closed shadow roots and cross-origin frames through the DevTools protocol (lense/dom-pierce.mjs).
        const result = await withPage(page, timeout, () =>
          body.pierce
            ? piercedSnapshot({ context, page, ...read })
            : page.evaluate(inspectDom, {
                ...read,
                names: SNAPSHOT_ATTRIBUTES,
                blocked: TEXT_BLOCKED_SELECTOR,
                panels: PANEL_SELECTOR,
              }),
        );
        if (result.invalidSelector) throw fault(400, 'invalid_selector', 'Invalid CSS selector');
        if (result.denied) throw fault(403, 'origin_changed', 'The page left the configured portal origin');
        const pageBase = result.url;
        result.url = redactUrl(result.url);
        result.title = redactText(result.title, 500);
        for (const element of result.elements) redactSnapshotElement(element, pageBase);
        return json(response, 200, result);
      }
      if (action === 'screenshot') {
        fields(body, ['fullPage', 'includePanel', 'timeoutMs']);
        if (body.fullPage !== undefined && typeof body.fullPage !== 'boolean')
          throw fault(400, 'invalid_argument', 'fullPage must be true or false');
        if (body.includePanel !== undefined && typeof body.includePanel !== 'boolean')
          throw fault(400, 'invalid_argument', 'includePanel must be true or false');
        const timeout = integer(body.timeoutMs, BROWSER_OPERATION_TIMEOUT_MS, 120_000);
        const image = await withPage(page, timeout, async () => {
          const dimensions = await page.evaluate(
            ({ origin, full }) =>
              location.origin !== origin
                ? null
                : {
                    width: full ? Math.max(document.documentElement.scrollWidth, innerWidth) : innerWidth,
                    height: full ? Math.max(document.documentElement.scrollHeight, innerHeight) : innerHeight,
                  },
            { origin: scope.origin, full: Boolean(body.fullPage) },
          );
          if (!dimensions) throw fault(403, 'origin_changed', 'The page left the configured portal origin');
          const { width, height } = dimensions;
          if (width < 1 || height < 1 || width > 8192 || height > 8192 || width * height > 8_388_608)
            throw fault(
              413,
              'image_too_large',
              'Screenshot is limited to 8 megapixels and 8192 pixels per side; use the viewport',
            );
          const bytes = await owned(
            page.screenshot({
              type: 'png',
              scale: 'css',
              fullPage: Boolean(body.fullPage),
              ...(body.includePanel
                ? {}
                : {
                    style: '#paqvilo-panel,#paqvilo-xray,#paqvilo-model-inspector { visibility: hidden !important; }',
                  }),
              ...(body.fullPage ? { clip: { x: 0, y: 0, width, height } } : {}),
              timeout,
            }),
          );
          if (bytes.length > MAX_IMAGE) throw fault(413, 'image_too_large', 'Screenshot exceeds 8 MiB');
          return bytes;
        });
        response.writeHead(200, {
          'content-type': 'image/png',
          'content-length': image.length,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        response.end(image);
        return;
      }
      fields(body, action === 'navigate' ? ['url', 'waitUntil', 'timeoutMs'] : ['waitUntil', 'timeoutMs']);
      const timeout = integer(body.timeoutMs, 30_000, 60_000);
      const waitUntil = body.waitUntil ?? 'domcontentloaded';
      if (!['commit', 'domcontentloaded', 'load'].includes(waitUntil))
        throw fault(400, 'invalid_argument', 'waitUntil must be commit, domcontentloaded or load');
      let target;
      if (action === 'navigate') {
        // eslint-disable-next-line no-control-regex -- Control-character matching is deliberate validation or redaction at this boundary.
        if (typeof body.url !== 'string' || body.url.length > 4096 || /[\\\x00-\x20]/.test(body.url))
          throw fault(400, 'invalid_argument', 'url must be a portal URL or path without whitespace/backslashes');
        try {
          target = new URL(body.url, scope.origin);
        } catch {
          throw fault(400, 'invalid_argument', 'Invalid navigation URL');
        }
        if (target.origin !== scope.origin || target.username || target.password)
          throw fault(403, 'foreign_origin', 'Navigation must start on the configured portal origin');
      }
      if (action === 'reload' && !reloadAllowed(page))
        throw fault(
          409,
          'unsafe_reload',
          'Reload requires an observed GET document with no navigation pending; use navigate for an explicitly authorized GET URL',
        );
      // An explicit GET also closes the race where a user submits a form after the guard.
      // Browser reload() can silently repeat the POST that produced the current document.
      const destination = action === 'navigate' ? target.href : refreshUrl(page.url());
      let navigated;
      try {
        navigated = await withPage(page, timeout + 50, () => owned(page.goto(destination, { waitUntil, timeout })));
      } catch (cause) {
        if (cause.name === 'TimeoutError' || cause.code === 'action_timeout') {
          try {
            const cdp = await context.newCDPSession(page);
            try {
              await cdp.send('Page.stopLoading');
            } finally {
              await cdp.detach();
            }
          } catch {
            /* Optional inspection or cleanup failure must not interrupt the owning operation. */
          }
          throw fault(504, 'action_timeout', 'The browser navigation timed out');
        }
        throw cause;
      }
      json(response, 200, { page: { id: pageId, url: redactUrl(page.url()) }, status: navigated?.status?.() ?? null });
    } catch (error) {
      const message = redactText(error.message)
        // eslint-disable-next-line no-control-regex -- Control-character matching is deliberate validation or redaction at this boundary.
        .replace(/\x1b\[[0-9;]*m/g, '')
        .split(/\r?\n/)[0]
        // eslint-disable-next-line no-control-regex -- Control-character matching is deliberate validation or redaction at this boundary.
        .replace(/[\x00-\x1f\x7f]/g, ' ')
        .slice(0, 1000);
      let status = error.status;
      if (status === null || status === undefined) {
        if (error.name === 'TimeoutError') status = 504;
        else if (/(?:not a valid selector|querySelectorAll.*not valid)/i.test(error.message)) status = 400;
        else status = 500;
      }
      if (status >= 500) push({ type: 'action-error', code: error.code ?? 'action_failed', text: message });
      if (!request.complete) response.setHeader('connection', 'close');
      let code = error.code;
      if (code === null || code === undefined) {
        if (status === 504) code = 'action_timeout';
        else if (status === 400 && /selector/i.test(message)) code = 'invalid_selector';
        else code = 'action_failed';
      }
      json(response, status, {
        error: {
          code,
          message,
        },
      });
    }
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 5000;
  // Not keepIdleConnections: idle connections would hold the capped slots for good. Node announces the timeout, and
  // Node's fetch, which `lense agent` uses, does not reuse a connection this short-lived, so no request races the close.
  server.keepAliveTimeout = 1000;
  server.maxRequestsPerSocket = 100;
  server.maxConnections = 32;
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  // The state adapter is { origin, sessionState(), pageState(page) }; null suspends page-scoped routes.
  // An agent serves one target origin. Attaching an inspector for another origin is refused; the owner opens
  // a separate agent for that target instead.
  const setInspector = (next) => {
    if (next && next.origin !== cfg.origin)
      throw new Error('An agent API serves one target origin; open a separate agent for the other target');
    inspector = next ?? null;
  };
  const close = () =>
    (closing ??= (async () => {
      stopped = true;
      // The discovery file holds the bearer token. It is removed before anything is awaited, so a process that is
      // ended while close waits for its server or for a page operation leaves no token behind. A removal failure is
      // reported once the rest of the close has run.
      let removalFailure;
      try {
        releaseDiscovery();
      } catch (error) {
        removalFailure = error;
      }
      for (const remove of removers) remove();
      pages.clear();
      events.length = 0;
      eventBytes = 0;
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          for (const socket of sockets) socket.destroy();
        }, 250);
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
        server.closeIdleConnections();
      });
      await Promise.allSettled(operationsRunning);
      if (removalFailure) throw removalFailure;
    })());
  try {
    // Owns the discovery name, and on Windows starts restricting its still empty file to the current user. That takes
    // a Windows PowerShell start and runs beside the rest of this start instead of stopping the process for it.
    const ownedDiscovery = prepareOwnedDiscovery(discoveryFile);
    releaseDiscovery = ownedDiscovery.release;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    discovery = {
      schemaVersion: 1,
      id,
      // The owner of this file: a reader rejects it once that process is gone (agent-discovery.mjs).
      ...discoveryOwner(),
      startedAt,
      site: cfg.siteName,
      environment: cfg.envName,
      portalOrigin: cfg.origin,
      sourceDir: cfg.sourceDir,
      endpoint: `http://127.0.0.1:${server.address().port}`,
      token,
      capabilities: {
        events: true,
        state: true,
        dom: true,
        screenshot: true,
        viewport: true,
        navigate: true,
        reload: true,
        stop: true,
        evaluate: false,
        formActions: false,
      },
    };
    // A process that was ended without notice could not remove its file: the next start in the state folder does.
    sweepStaleDiscovery(directory);
    // Before the wait below, so a context that closes meanwhile still closes this server (the write then rejects).
    on(context, 'close', () => {
      close().catch(() => {});
    });
    // The token is written only once the file is restricted, and the start answers (and is announced) only after it.
    await ownedDiscovery.write(discovery);
    return { discoveryFile, endpoint: discovery.endpoint, close, setInspector };
  } catch (error) {
    await close();
    throw error;
  }
}
