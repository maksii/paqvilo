import { printableText } from '../lense/printable.mjs';
import { reportResult } from '../lense/cli-contract.mjs';
import { startedAsProgram } from './cli-output.mjs';
import { requiredArgument } from './lib/required-argument.mjs';
import fs from 'node:fs/promises';
import { simulatorBackgroundRequest } from './lib/simulator-background-requests.mjs';
import { cancelNavigationRequests } from './lib/navigation-cancellations.mjs';
import { observeDocumentCommits } from './lib/document-commits.mjs';
import { navigationCommitBudget } from './lib/navigation-budget.mjs';
import net from 'node:net';
import path from 'node:path';
import { parseToolArgs } from './tool-options.mjs';
import { assertToolOptions, toolArguments } from './tool-registry.mjs';
import { createCapabilityRegistry } from './lib/capability-registry.mjs';
import { chromium } from 'playwright-core';
import { BROWSER_HANG_GUARD_MS, windowsLaunchOptions } from './lib/browser-launch.mjs';
import { editRichText, assertRichText } from './lib/richtext-actions.mjs';
import { reconcileSupersededRead, correlateNetworkConsole, recordCdpFailure } from './lib/request-evidence.mjs';
import { auditQuery, hostMonotonicMs } from './lib/audit-log.mjs';
import { redactUrl } from './parity-suite.mjs';
import {
  awaitWritesBeforeDocument,
  DOCUMENT_REQUEST_PATTERN,
  awaitNetworkQuiet,
  frameState,
} from './lib/navigation-settle.mjs';
import { classifyNativeNetworkFailures } from './lib/native-network-baseline.mjs';
import { compareBrowserPolicyDiagnostics, observeBrowserPolicyDiagnostics } from './lib/browser-policy-diagnostics.mjs';
import {
  localQuickViewUrl,
  observeQuickViewCompatibility,
  observedQuickViewDocument,
  quickViewRefreshCaller,
  reconcileQuickViewAssetReplacement,
  responseTimingKey,
  reconcileQuickViewReplacement,
} from './lib/quick-view-replacements.mjs';
import { observeReadAborts, oneProofPerRecord, reconcileIntentionalReadAbort } from './lib/intentional-abort.mjs';
import { answerRoute } from './lib/closed-route.mjs';
import { openBrowserWriteNet, connectCdpTransport } from './lib/browser-write-net.mjs';
import { readJsonOption } from './lib/path-options.mjs';
import { localUnreachable } from './lib/local-state-fetch.mjs';
import { connectLoopbackBrowser, stripAnsi } from './lib/live.mjs';

const safeUrl = (value) => {
  try {
    const url = new URL(value);
    return url.origin + url.pathname;
  } catch {
    return '<invalid URL>';
  }
};
const failureUrl = (value, { isLive = false } = {}) => {
  try {
    const url = new URL(value);
    // Live portal URLs keep the path and parameter names only; the fragment never reaches evidence.
    if (isLive) return redactUrl(url.origin + url.pathname + url.search);
    const query = new URLSearchParams(auditQuery(url.searchParams));
    return url.origin + url.pathname + (url.search ? '?' + query.toString() : '');
  } catch {
    return '<invalid URL>';
  }
};
const safeMessage = (value) =>
  stripAnsi(value)
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/((?:access_token|id_token|password|secret|authorization|cookie)\s*[=:]\s*)[^\s&]+/gi, '$1[redacted]')
    // Sentence punctuation after a URL (`origin http://127.0.0.1:1; start ...`) is not part of it.
    .replace(/https?:\/\/[^\s)]+/g, (url) => {
      let end = url.length;
      while (end > 0 && ';,.:'.includes(url[end - 1])) end--;
      return safeUrl(url.slice(0, end)) + url.slice(end);
    });
const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost', '[::1]']);
const loopback = (value) => {
  const url = new URL(value);
  if (!LOOPBACK_HOSTS.includes(url.hostname) || url.username || url.password)
    throw new Error('Local simulator and browser debugging addresses must use loopback without credentials.');
  return url;
};
// Each run writes into its own folder under the output root; an existing run folder is never reused.
const createRunDirectory = async (outputRoot, startedAt) => {
  await fs.mkdir(outputRoot, { recursive: true });
  const runDir = path.join(outputRoot, startedAt.toISOString().replaceAll(/[:.]/g, ''));
  try {
    await fs.mkdir(runDir);
  } catch (error) {
    if (error.code === 'EEXIST')
      throw new Error(`Evidence folder ${runDir} already exists; choose another --output.`, { cause: error });
    throw error;
  }
  return runDir;
};
// Live flows: a browser-session write net (openFlowWriteNet) stops every write of the flow's page, its popups and their
// frames from the first request; the context route below also records and refuses them once Playwright has attached the
// popup, which another debugging client of the attached browser can precede. The flow's own page keeps its page route
// and falls through here. A page opened while the flow runs that the flow did not open (no opener, or opened by such
// a page) is released once its opener is known; a page whose opener is still unknown stays guarded. A page that was
// already open when the guard started is guarded too, so its writes are refused and recorded while the flow runs. The
// returned stop function removes the route and closes the pages the flow opened.
const pageOfRoute = (route) => {
  try {
    return route.request().frame().page();
  } catch {
    return null;
  }
};
// The context's own close event ends the answers of its routes, whatever their page reports.
const watchContextClosed = (context) => {
  let closed = false;
  context.once('close', () => {
    closed = true;
  });
  return () => closed;
};
// A started promise stays in `set` until it settles; stop waits for every member of the set.
const track = (set, promise) => {
  set.add(promise);
  const remove = () => set.delete(promise);
  promise.then(remove, remove);
  return promise;
};
const guardOpenedPages = async (context, owner, guard, onOpened) => {
  const guarded = new Set([owner]);
  const unrelated = new Set();
  const pendingPages = new Set();
  const inflightRoutes = new Set();
  const contextClosed = watchContextClosed(context);
  let stopped = false;
  const guardFlowRequest = (route) => {
    const page = pageOfRoute(route);
    const answer = page === owner || unrelated.has(page) ? () => route.fallback() : () => guard(route);
    return track(inflightRoutes, answerRoute(route, answer, { contextClosed }));
  };
  const openPage = async (popup) => {
    const opener = await popup.opener().catch(() => undefined);
    // A popup whose opener resolves after stop is closed here and never registered.
    if (stopped) {
      await popup.close().catch(() => {});
      return;
    }
    if (opener === null || unrelated.has(opener)) {
      unrelated.add(popup);
      return;
    }
    if (!guarded.has(opener)) return;
    guarded.add(popup);
    onOpened(popup, opener);
  };
  const onPage = (popup) => track(pendingPages, openPage(popup));
  context.on('page', onPage);
  try {
    await context.route('**/*', guardFlowRequest);
  } catch (error) {
    context.off('page', onPage);
    throw error;
  }
  return async () => {
    stopped = true;
    context.off('page', onPage);
    await Promise.allSettled([...pendingPages, ...inflightRoutes]);
    await context.unroute('**/*', guardFlowRequest).catch(() => {});
    await Promise.all([...guarded].filter((page) => page !== owner).map((page) => page.close().catch(() => {})));
  };
};
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
// The CDP target id of a Playwright page, read through a page session that is detached again.
const pageTargetId = async (context, page) => {
  const session = await context.newCDPSession(page);
  try {
    return (await session.send('Target.getTargetInfo')).targetInfo.targetId;
  } finally {
    await session.detach().catch(() => {});
  }
};
// The browser-session write net of a live flow. The flow's page is its root, so the page, its popups and their frames
// meet it from their first request, whichever debugging client of the attached browser resumes them.
const openFlowWriteNet = async (cdpUrl, context, page, onBlocked) => {
  const targetId = await pageTargetId(context, page);
  const transport = await connectCdpTransport(cdpUrl);
  try {
    const net = await openBrowserWriteNet({
      transport,
      decide: ({ method }) => (READ_METHODS.has(method) ? { action: 'continue' } : { action: 'block' }),
      onDecided: ({ request }) => onBlocked(request),
    });
    net.addRoot(targetId, page);
    return {
      async close() {
        await net.close();
        await transport.close();
      },
    };
  } catch (error) {
    await transport.close();
    throw error;
  }
};
// A live flow ends its page guard and its page first; its write net is closed whatever either of them throws.
const endFlowPage = async (page, stopGuardingPages, flowWriteNet) => {
  try {
    await stopGuardingPages?.();
    await page.close();
  } finally {
    await flowWriteNet?.close();
  }
};
// The popup entry names its opener until the popup first navigates to a page; a popup that closes first keeps that label.
// Each listener is removed when its popup closes, and the run closes every popup it guarded.
const recordOpenedPopup = (observation, popup, opener) => {
  const entry = { url: `opened by ${safeUrl(opener.url())}` };
  const onNavigated = (frame) => {
    if (frame !== popup.mainFrame()) return;
    entry.url = safeUrl(frame.url());
    popup.off('framenavigated', onNavigated);
  };
  popup.on('framenavigated', onNavigated);
  popup.once('close', () => popup.off('framenavigated', onNavigated));
  observation.popups ??= [];
  observation.popups.push(entry);
};
const expand = (value, variables) => {
  if (Array.isArray(value)) return value.map((item) => expand(item, variables));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item, variables)]));
  if (typeof value === 'string')
    return value.replace(/\{\{(\w+)\}\}/g, (_all, name) => {
      if (variables[name] === undefined) throw new Error(`Unknown flow variable ${name}`);
      return String(variables[name]);
    });
  return value;
};
const locate = (page, target) => {
  if (target.selector) return page.locator(target.selector);
  if (target.role)
    return page.getByRole(target.role, {
      name: target.name,
      exact: target.exact !== false,
    });
  if (target.label) return page.getByLabel(target.label, { exact: target.exact !== false });
  if (target.text) return page.getByText(target.text, { exact: target.exact !== false });
  throw new Error('A flow action requires selector, role, label, or text.');
};
const expectedFields = (record, fields, contains) =>
  Object.entries(fields ?? {}).every(([name, value]) => JSON.stringify(record[name]) === JSON.stringify(value)) &&
  Object.entries(contains ?? {}).every(
    ([name, value]) => typeof record[name] === 'string' && typeof value === 'string' && record[name].includes(value),
  );

/**
 * Reads GET /_sim/api/preflight of the local simulator, rebuilds its capability registry from the report's modules and
 * asserts every required capability is executable (behaviour or above). Throws CapabilityUnavailable with the gaps.
 */
export async function assertAcceptanceCapabilities({ localUrl, requires = [], timeout = 15000 }) {
  const origin = loopback(localUrl).origin;
  const response = await fetch(new URL('/__sim/api/preflight', origin), {
    signal: AbortSignal.timeout(timeout),
  }).catch((error) => {
    throw localUnreachable(origin, error, timeout);
  });
  if (!response.ok) throw new Error(`Simulator preflight returned HTTP ${response.status}`);
  const report = await response.json();
  const registry = createCapabilityRegistry();
  registry.addAll(report.modules ?? []);
  return registry.assertExecutable(requires);
}

/** Run explicit actions against exported portal UI; record failures rather than converting partial flows into passes. */
/* NOSONAR: single-pass routine, splitting it would change shared state */ export async function runAcceptance(
  {
    localUrl,
    liveOrigin,
    cdpUrl,
    outputDir,
    flows,
    nativeNetworkBaseline,
    nativeBrowserDiagnosticBaseline,
    channel = process.env.PAQVILO_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium'),
    timeout = 15000,
    navigationCommitReserveMs,
    // Optional async hook run on the local browser context before the flows, e.g. a
    // paqvilo-mirage-auth session sign-in of the persona under test.
    prepareContext = null,
    // Optional hook, called synchronously once a local navigation's hold for its pending writes is created.
    onNavigationHold = null,
    // Strict acceptance: capability ids or patterns (capability-registry.mjs globs) the flows need; with strict true the run
    // refuses before any browser starts when the simulator's preflight reports one below behaviour (CapabilityUnavailable).
    requires = null,
    strict = false,
    // Console messages the run expects, each { message, evidence, id? }: an exact console text the reference site
    // also logs, with the evidence that shows it. A matching message is reported under expectedConsole instead of
    // failing its flow; an entry no flow matched fails the run (the expectation is stale).
    expectedConsole = [],
    // Uncaught page errors the run expects, each { message, script | sourceFile, page, evidence, flow?, id? }: the
    // exact error message; the served path of the script in the error's top stack frame, or, when that frame names
    // the script's exported source file (a file: sourceURL), a relative path that file ends with; the path of the
    // top-level page; and the evidence for the expectation. `flow` limits the entry to the flow of that name. A match
    // is reported under expectedPageErrors instead of failing its flow; an entry no flow matched fails the run.
    expectedPageErrors = [],
  } = requiredArgument('runAcceptance(options)', 'an options object with localUrl, outputDir and flows'),
) {
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('timeout must be a positive finite number.');
  if (
    navigationCommitReserveMs !== undefined &&
    (!Number.isFinite(navigationCommitReserveMs) ||
      navigationCommitReserveMs < 0 ||
      navigationCommitReserveMs >= timeout)
  )
    throw new Error('navigationCommitReserveMs must be non-negative and smaller than timeout.');
  const local = loopback(localUrl);
  if (!['http:', 'https:'].includes(local.protocol)) throw new Error('Local simulator requires HTTP(S).');
  const live = liveOrigin ? new URL(liveOrigin) : null;
  if (
    live &&
    (live.protocol !== 'https:' || live.pathname !== '/' || live.search || live.hash || live.username || live.password)
  )
    throw new Error('Live comparison requires a credential-free HTTPS origin.');
  if (!Array.isArray(flows) || !flows.length) throw new Error('Provide explicit acceptance flows.');
  const expectedConsoleEntries = validateExpectedConsole(expectedConsole);
  const expectedPageErrorEntries = validateExpectedPageErrors(expectedPageErrors);
  const startedAt = new Date();
  outputDir = await createRunDirectory(path.resolve(outputDir), startedAt);
  let observedIdentity;
  const readState = async (full = false) => {
    const response = await fetch(new URL('/__sim/api/state' + (full ? '' : '?summary=1'), local.origin), {
      signal: AbortSignal.timeout(timeout),
    }).catch((error) => {
      throw localUnreachable(local.origin, error, timeout);
    });
    if (!response.ok) throw new Error(`Simulator state returned HTTP ${response.status}`);
    const state = await response.json();
    observedIdentity = state.status?.effectiveIdentity ?? state.config?.identity;
    return state;
  };
  // The stored rows of one table, page by page. A record step polls only its table: a full state read serializes every
  // table, and polling it starves the runtime whose pages the flow is driving meanwhile. A host that serves the
  // state only (its answer carries no items) is read from its state's data.
  const stateRows = async (entity) => (await readState(true)).data?.[entity] ?? [];
  const readTableRows = async (entity) => {
    const rows = [];
    for (let page = 1, pageCount = 1; page <= pageCount; page++) {
      const url = new URL(`/__sim/api/records/${encodeURIComponent(entity)}`, local.origin);
      url.search = new URLSearchParams({ page: String(page), pageSize: '100' }).toString();
      const response = await fetch(url, { signal: AbortSignal.timeout(timeout) }).catch((error) => {
        throw localUnreachable(local.origin, error, timeout);
      });
      // A table the runtime does not hold has no rows, as in the state's data.
      if (response.status === 404) return [];
      if (!response.ok) throw new Error(`Simulator records of ${entity} returned HTTP ${response.status}`);
      const body = await response.json().catch(() => null);
      if (!Array.isArray(body?.items)) return stateRows(entity);
      rows.push(...body.items);
      pageCount = body.pageCount;
    }
    return rows;
  };
  // The ID column of a table: its mapping, else the Dataverse default.
  const idColumnOf = async (entity) => {
    const response = await fetch(new URL('/__sim/api/mappings', local.origin), {
      signal: AbortSignal.timeout(timeout),
    }).catch((error) => {
      throw localUnreachable(local.origin, error, timeout);
    });
    if (!response.ok) throw new Error(`Simulator table mappings returned HTTP ${response.status}`);
    const mapping = (await response.json()).find(({ logicalName }) => logicalName === entity);
    return mapping?.idColumn ?? `${entity}id`;
  };
  const requireLocal = (state) => {
    if (
      state.config?.mode !== 'local' ||
      state.config?.pageMode !== 'local' ||
      state.config?.endpoints?.some((endpoint) => endpoint.mode === 'live')
    )
      throw new Error('Local acceptance requires local data/page providers and no live endpoint routing.');
  };
  // A refused requirement needs only the host's capability report. Do not make it wait for the
  // unrelated implementation evidence scan which a successful acceptance run still requires below.
  if (strict && requires?.length) await assertAcceptanceCapabilities({ localUrl: local.origin, requires, timeout });
  const state = await readState();
  requireLocal(state);
  if (!state.status?.sourceFingerprint || !state.status?.implementationFingerprint)
    throw new Error('Acceptance requires the portal source and loaded mirage implementation fingerprints.');
  const result = {
    time: startedAt.toISOString(),
    evidenceDirectory: outputDir,
    passed: false,
    sourceFingerprint: state.status?.sourceFingerprint,
    implementationFingerprint: state.status?.implementationFingerprint,
    activeConfigurationPreset: state.status?.activeConfigurationPreset ?? state.config?.activeExperiment ?? null,
    viewport: { width: 1440, height: 1000 },
    flows: [],
  };
  let ownedBrowser, attachedBrowser, blockingProxy;
  try {
    // Local flows reach only loopback: every other request goes to a local proxy that refuses
    // it, and is reported as blocked. Unlike request interception this cannot stall a page's
    // synchronous requests (lib/navigation-settle.mjs).
    blockingProxy = net.createServer((socket) => socket.destroy());
    await new Promise((resolve) => blockingProxy.listen(0, '127.0.0.1', resolve));
    ownedBrowser = await chromium.launch(
      windowsLaunchOptions({
        channel: channel === 'chromium' ? undefined : channel,
        headless: true,
        timeout: BROWSER_HANG_GUARD_MS,
        args: ['--disable-background-networking', '--disable-component-update', '--disable-sync'],
        proxy: {
          server: `http://127.0.0.1:${blockingProxy.address().port}`,
          bypass: LOOPBACK_HOSTS.join(','),
        },
      }),
    );
    const localContext = await ownedBrowser.newContext({
      viewport: result.viewport,
      serviceWorkers: 'block',
    });
    if (typeof prepareContext === 'function') await prepareContext(localContext, local.origin);
    if (flows.some((flow) => flow.mode === 'live')) {
      if (!live || !cdpUrl)
        throw new Error('Live observations require --origin and the intended existing --cdp browser.');
      loopback(cdpUrl);
      attachedBrowser = await connectLoopbackBrowser(cdpUrl, { timeout: BROWSER_HANG_GUARD_MS });
      if (attachedBrowser.contexts().length !== 1) throw new Error('Use exactly one attached browser identity.');
      const context = attachedBrowser.contexts()[0];
      if (context.serviceWorkers().some((worker) => new URL(worker.url()).origin === live.origin))
        throw new Error('Relevant live service workers prevent reliable write interception.');
      for (const existing of context.pages().filter((page) => {
        try {
          return new URL(page.url()).origin === live.origin;
        } catch {
          return false;
        }
      })) {
        const registrations = await existing.evaluate(async () =>
          navigator.serviceWorker
            ? (await navigator.serviceWorker.getRegistrations()).map((registration) => registration.scope)
            : [],
        );
        if (registrations.length)
          throw new Error('Relevant live service worker registrations prevent reliable write interception.');
      }
    }
    const variables = {};
    for (const [index, flow] of flows.entries()) {
      const isLive = flow.mode === 'live',
        origin = isLive ? live.origin : local.origin,
        context = isLive ? attachedBrowser.contexts()[0] : localContext;
      const page = await context.newPage();
      page.setDefaultTimeout(timeout);
      page.setDefaultNavigationTimeout(timeout);
      await page.setViewportSize(result.viewport);
      const observation = {
        name: flow.name,
        mode: isLive ? 'live-read-only' : 'local',
        passed: false,
        steps: [],
        consoleErrors: [],
        pageErrors: [],
        pageErrorDetails: [],
        failedRequests: [],
        failedResponses: [],
        blockedRequests: [],
        writes: [],
        screenshots: [],
        resources: [],
      };
      result.flows.push(observation);
      const sourceAborts = [];
      if (!isLive) {
        await page.exposeBinding('__simObserveReadAbort', (_source, value) => {
          if (sourceAborts.length < 1000 && value && typeof value.url === 'string' && typeof value.stack === 'string')
            sourceAborts.push({
              ...value,
              url: failureUrl(value.url),
              stack: safeMessage(value.stack).slice(0, 10000),
            });
        });
        await page.addInitScript(observeReadAborts);
      }
      const pending = new Map(),
        noContentRequests = new WeakSet(),
        responseObservations = [];
      const requestRecords = new Map(),
        frameDocuments = new WeakMap(),
        cdpFrameIds = new WeakMap(),
        quickViewFailures = new WeakMap(),
        navigationHolds = new Set(),
        navigationBudgets = new Map();
      let settlementDeadline = Infinity,
        actionDeadline = Infinity,
        // The current step's own deadline: a step's `timeout` overrides the flow's for that step only.
        actionTimeout = timeout;
      const navigationTimings = new Map();
      const navigationKey = (method, value) => method + ' ' + new URL(value).href;
      const requestFrame = (request) => {
        try {
          return request.frame();
        } catch {
          return null;
        }
      };
      const cancelRequests = (requests, reason) => {
        const cancelled = cancelNavigationRequests(requests, pending, requestRecords, { reason });
        if (cancelled.length) {
          observation.navigationCancelledRequests ??= [];
          observation.navigationCancelledRequests.push(...cancelled);
        }
      };
      page.on('framedetached', (frame) =>
        cancelRequests(
          [...requestRecords.keys()].filter((request) => {
            if (requestFrame(request) !== frame) return false;
            const record = requestRecords.get(request);
            // Chromium can emit ERR_ABORTED just before Playwright emits framedetached.
            // Keep unrelated/older failures; recognize only the same detach event's aborts.
            return (
              pending.has(request) ||
              (record.finished === false &&
                request.failure()?.errorText === 'net::ERR_ABORTED' &&
                performance.now() - record.endedTicks <= 250)
            );
          }),
          'frame-detached',
        ),
      );
      const cdp = await context.newCDPSession(page),
        cdpRecords = new Map(),
        frameEvents = [];
      const quickViewCompatibility = isLive ? null : observeQuickViewCompatibility(cdp, origin);
      const recordQuickViewFailures = (frame) => {
        const failures = quickViewFailures.get(frame);
        if (!failures?.length) return;
        const unmatched = failures.filter(({ record, error }) => {
          const row = observedQuickViewDocument(record, cdpRecords.values());
          if (!row) return true;
          row.playwrightFailure = error;
          return false;
        });
        quickViewFailures.set(frame, unmatched);
      };
      const policyObserver =
        !isLive && nativeBrowserDiagnosticBaseline ? await observeBrowserPolicyDiagnostics(page, { origin }) : null;
      await cdp.send('Network.enable');
      await cdp.send('Page.enable');
      await observeDocumentCommits(page, cdp, {
        document: (frame, token) => frameDocuments.set(frame, token),
        ready: (frame, _token, frameId) => {
          cdpFrameIds.set(frame, frameId);
          recordQuickViewFailures(frame);
        },
        commit: (frame, token) =>
          cancelRequests(
            [...requestRecords.keys()].filter((request) => {
              const record = requestRecords.get(request);
              return (
                requestFrame(request) === frame &&
                record.documentToken === token &&
                request.resourceType() !== 'document' &&
                (pending.has(request) ||
                  (record.finished === false &&
                    request.failure()?.errorText === 'net::ERR_ABORTED' &&
                    performance.now() - record.endedTicks <= 250))
              );
            }),
            'document-replaced',
          ),
      });

      // A local navigation waits (bounded) for the script writes of the document it replaces;
      // only document requests are paused (lib/navigation-settle.mjs).
      if (!isLive) {
        cdp.on('Fetch.requestPaused', (event) => {
          const parents = () =>
            new Map(frameEvents.filter((row) => row.parentFrameId).map((row) => [row.frameId, row.parentFrameId]));
          // Chromium reuses the network id across redirects; all hops share the first
          // hold's budget and leave time for the action's navigation to commit.
          const now = Date.now();
          const remaining = Math.min(actionTimeout, Math.max(0, actionDeadline - now));
          const key = navigationKey(event.request.method, event.request.url);
          const comparableMs = navigationTimings.get(key);
          const { reserveMs, policy: reservePolicy } = navigationCommitBudget(remaining, {
            explicitMs: navigationCommitReserveMs,
            comparableMs,
          });
          const budget = navigationBudgets.get(event.networkId) ??
            navigationBudgets.get(event.redirectedRequestId) ?? {
              deadline: now + Math.max(0, remaining - reserveMs),
              reserve: reserveMs,
              policy: reservePolicy,
              ids: new Set(),
              key,
              responseMs: 0,
              comparableMs,
            };
          const reserve = budget.reserve;
          for (const id of [event.networkId, event.requestId].filter(Boolean)) {
            budget.ids.add(id);
            navigationBudgets.set(id, budget);
          }
          const budgetDeadline = budget.deadline;
          const hold = awaitWritesBeforeDocument(event.frameId, () => [...cdpRecords.values()], parents, {
            timeout: Math.max(0, budgetDeadline - Date.now()),
            deadline: () => Math.min(budgetDeadline, settlementDeadline - reserve, actionDeadline - reserve),
            frames: () => frameState(frameEvents),
          })
            .then((wait) => {
              if (wait) {
                observation.navigationWaits ??= [];
                observation.navigationWaits.push({
                  navigation: safeUrl(event.request.url),
                  ...wait,
                  commitReserveMs: reserve,
                  commitReservePolicy: budget.policy,
                  comparableNavigationMs: budget.comparableMs ?? null,
                  // What is left of the chain's shared hold, not of the step that happens to run when this hop is
                  // paused: a later hop can be paused between steps or in the next step, whose deadline is later.
                  writeHoldAllowanceMs: Math.max(0, budgetDeadline - now),
                  actionRemainingMs: Number.isFinite(actionDeadline) ? Math.max(0, actionDeadline - Date.now()) : null,
                });
              }
            })
            .catch(() => {})
            .finally(() => cdp.send('Fetch.continueRequest', { requestId: event.requestId }).catch(() => {}));
          navigationHolds.add(hold);
          void hold.finally(() => navigationHolds.delete(hold));
          onNavigationHold?.({ url: safeUrl(event.request.url) });
        });
        await cdp.send('Fetch.enable', { patterns: [DOCUMENT_REQUEST_PATTERN] });
      }
      // Edge isolates a cross-origin loopback child into its own renderer: this session sees its document
      // request, then a "swap" detach, and the request's end reaches only the child's own target.
      cdp.on('Page.frameDetached', ({ frameId, reason }) => {
        if (reason !== 'swap') return;
        for (const record of cdpRecords.values())
          if (record.frameId === frameId && record.type === 'Document' && record.finishedTimestamp === undefined)
            record.handedOff = true;
      });
      for (const event of ['frameAttached', 'frameDetached', 'frameNavigated'])
        cdp.on('Page.' + event, (value) =>
          frameEvents.push({
            event,
            observedAt: new Date().toISOString(),
            observedTicks: performance.now(),
            ...(event === 'frameNavigated'
              ? {
                  frameId: value.frame.id,
                  parentFrameId: value.frame.parentId,
                  loaderId: value.frame.loaderId,
                }
              : {
                  frameId: value.frameId,
                  parentFrameId: value.parentFrameId,
                  reason: value.reason,
                }),
          }),
        );
      if (!isLive)
        cdp.on('Page.frameRequestedNavigation', ({ frameId, reason, url }) => {
          const event = { event: 'frameRequestedNavigation', frameId, reason, observedTicks: performance.now() };
          const quickView = localQuickViewUrl(url, origin);
          Object.defineProperty(event, 'path', { value: quickView ? quickView.pathname + quickView.search : null });
          frameEvents.push(event);
        });
      cdp.on('Network.requestWillBeSent', (event) => {
        if (event.type === 'Script') quickViewCompatibility?.consider(event.request.url);
        let url;
        try {
          url = new URL(event.request.url);
        } catch {
          return;
        }
        const budget = navigationBudgets.get(event.requestId);
        const redirectTiming = event.redirectResponse?.timing;
        if (budget && redirectTiming?.sendStart >= 0 && redirectTiming.receiveHeadersEnd >= redirectTiming.sendStart)
          budget.responseMs += redirectTiming.receiveHeadersEnd - redirectTiming.sendStart;
        const record = {
          requestId: event.requestId,
          loaderId: event.loaderId,
          frameId: event.frameId,
          type: event.type,
          path: url.origin === local.origin ? url.pathname + url.search : url.href,
          method: event.request.method,
          ...(event.redirectResponse ? { redirected: true } : {}),
          startedAt: new Date(event.wallTime * 1000).toISOString(),
          startedTimestamp: event.timestamp,
          // The runner's receipt on its monotonic clock, comparable with its Playwright request events (lib/request-evidence.mjs).
          observedTicks: performance.now(),
          parentTrace: Object.entries(event.request.headers ?? {}).find(
            ([name]) => name.toLowerCase() === 'x-sim-parent-trace',
          )?.[1],
        };
        Object.defineProperty(record, 'quickViewScriptId', {
          value: !isLive && event.type === 'Document' ? quickViewRefreshCaller(event.initiator, origin) : null,
        });
        cdpRecords.set(event.requestId, record);
      });
      cdp.on('Network.responseReceived', (event) => {
        const record = cdpRecords.get(event.requestId);
        const timing = event.response.timing;
        if (event.type === 'Document' && timing?.sendStart >= 0 && timing.receiveHeadersEnd >= timing.sendStart) {
          const duration = timing.receiveHeadersEnd - timing.sendStart;
          const budget = navigationBudgets.get(event.requestId);
          if (budget && event.response.status >= 200 && event.response.status < 300) {
            budget.responseMs += duration;
            navigationTimings.set(budget.key, Math.max(navigationTimings.get(budget.key) ?? 0, budget.responseMs));
          }
        }
        if (record) {
          record.status = event.response.status;
          record.mimeType = event.response.mimeType;
          if (!isLive && event.type === 'Document' && localQuickViewUrl(record.path, origin))
            record.responseTiming = responseTimingKey(timing?.sendStart, timing?.receiveHeadersEnd);
          record.serverTraceId = Object.entries(event.response.headers ?? {}).find(
            ([name]) => name.toLowerCase() === 'x-sim-trace-id',
          )?.[1];
        }
      });
      const releaseNavigationBudget = (requestId) => {
        const budget = navigationBudgets.get(requestId);
        if (budget) for (const id of budget.ids) navigationBudgets.delete(id);
      };
      cdp.on('Network.loadingFinished', (event) => {
        const record = cdpRecords.get(event.requestId);
        if (record) record.finishedTimestamp = event.timestamp;
        releaseNavigationBudget(event.requestId);
      });
      cdp.on('Network.loadingFailed', (event) => {
        const record = cdpRecords.get(event.requestId);
        releaseNavigationBudget(event.requestId);
        recordCdpFailure(record, event);
      });
      page.on('console', (message) => {
        if (message.type() === 'error') {
          observation.consoleErrors.push(safeMessage(message.text()));
          observation.consoleMessages ??= [];
          observation.consoleMessages.push({
            text: safeMessage(message.text()),
            argumentCount: message.args().length,
            url: message.location().url ? failureUrl(message.location().url, { isLive }) : null,
            line: message.location().lineNumber,
          });
        }
      });
      page.on('pageerror', (error) => {
        observation.pageErrors.push(safeMessage(error.stack || error.message));
        observation.pageErrorDetails.push({
          name: safeMessage(error.name),
          message: safeMessage(error.message),
          stack: safeMessage(error.stack || ''),
          page: urlPath(page.url()),
          ...topStackScript(error.stack),
        });
      });
      page.on('requestfailed', (request) => {
        const record = requestRecords.get(request),
          requestKey = String(record?.order ?? '');
        if (!isLive && record?.type === 'document' && localQuickViewUrl(record.path, origin)) {
          const frame = requestFrame(request);
          if (frame) {
            const failures = quickViewFailures.get(frame) ?? [];
            failures.push({ record, error: safeMessage(request.failure()?.errorText) });
            quickViewFailures.set(frame, failures);
            recordQuickViewFailures(frame);
          }
        }
        if (!isLive) {
          let target;
          try {
            target = new URL(request.url());
          } catch {
            target = null;
          }
          // Match the proxy's exact bypass hosts. A different loopback origin can
          // fail or be abandoned by its document without being refused by the proxy.
          if (target && /^(https?|wss?):$/.test(target.protocol) && !LOOPBACK_HOSTS.includes(target.hostname))
            observation.blockedRequests.push({
              method: request.method(),
              url: safeUrl(request.url()),
            });
        }
        const response = observation.failedResponses.find((item) => item.requestKey === requestKey);
        // The response already recorded it; Chromium aborts the navigation that has no document to commit.
        if (noContentRequests.has(request) && request.failure()?.errorText === 'net::ERR_ABORTED') return;
        observation.failedRequests.push({
          kind: 'network',
          requestKey,
          method: request.method(),
          url: failureUrl(request.url(), { isLive }),
          status: record?.status,
          error: safeMessage(request.failure()?.errorText),
          errorText: safeMessage(request.failure()?.errorText),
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
      });
      page.on('response', (response) => {
        const record = pending.get(response.request());
        if (record) {
          record.status = response.status();
          if (!isLive && record.type === 'document' && localQuickViewUrl(record.path, origin))
            Object.defineProperties(record, {
              responseTiming: {
                value: responseTimingKey(
                  response.request().timing().requestStart,
                  response.request().timing().responseStart,
                ),
              },
              serverTraceId: { value: response.headers()['x-sim-trace-id'] },
            });
        }
        // A 204/205 navigation keeps the current document. Chromium ends it with requestfailed (ERR_ABORTED) or
        // requestfinished depending on timing, so it is classified here, once, from its status.
        if (response.request().isNavigationRequest() && [204, 205].includes(response.status())) {
          noContentRequests.add(response.request());
          observation.noContentNavigations ??= [];
          observation.noContentNavigations.push({
            method: response.request().method(),
            url: failureUrl(response.url(), { isLive }),
            status: response.status(),
          });
        }
        if (response.status() >= 400) {
          const failure = {
            kind: 'http',
            requestKey: String(record?.order ?? ''),
            method: response.request().method(),
            url: failureUrl(response.url(), { isLive }),
            status: response.status(),
          };
          observation.failedResponses.push(failure);
          if (!isLive && response.headers()['content-type']?.includes('application/json'))
            responseObservations.push(
              response
                .json()
                .then((body) => {
                  if (body.error)
                    failure.error = {
                      code: safeMessage(body.error.code),
                      message: safeMessage(body.error.message),
                    };
                })
                .catch(() => {}),
            );
        }
      });
      const proofInputs = new Map();
      page.on('request', (request) => {
        const frame = requestFrame(request);
        const record = {
          order: observation.resources.length + 1,
          method: request.method(),
          url: safeUrl(request.url()),
          type: request.resourceType(),
          started: Date.now(),
        };
        Object.defineProperty(record, 'documentToken', { value: frameDocuments.get(frame) });
        Object.defineProperty(record, 'cdpFrameId', { get: () => cdpFrameIds.get(frame) });
        // The runner's monotonic clock, comparable with its receipt of the CDP send (lib/intentional-abort.mjs).
        Object.defineProperty(record, 'startedTicks', { value: performance.now() });
        pending.set(request, record);
        requestRecords.set(request, record);
        const url = new URL(request.url());
        const requestPath = url.origin === local.origin ? url.pathname + url.search : url.href;
        Object.defineProperty(record, 'path', { value: requestPath });
        proofInputs.set(request, {
          method: record.method,
          path: requestPath,
          startedAt: new Date(record.started).toISOString(),
          startedTicks: record.startedTicks,
          // The host's monotonic clock, shared with the loopback server's audit entries (lib/audit-log.mjs).
          startedHostMs: hostMonotonicMs(),
          parentTrace: request.headers()['x-sim-parent-trace'],
          identity: observedIdentity,
          stream: record.type === 'eventsource',
        });
        observation.resources.push(record);
        if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method()))
          observation.writes.push({
            method: request.method(),
            url: safeUrl(request.url()),
          });
      });
      for (const event of ['requestfinished', 'requestfailed'])
        page.on(event, (request) => {
          const record = pending.get(request);
          if (record) {
            // Elapsed time on the runner's monotonic clock; endedAt stays the reported wall timestamp.
            Object.defineProperty(record, 'endedTicks', { value: performance.now() });
            record.durationMs = Math.round(record.endedTicks - record.startedTicks);
            record.endedAt = Date.now();
            record.finished = event === 'requestfinished';
            pending.delete(request);
          }
        });
      // Live observations block every non-read request. Local flows are confined to loopback
      // by the owned browser's proxy (blocked requests are recorded when they fail).
      let stopGuardingPages = null;
      let flowWriteNet = null;
      if (isLive) {
        const guardRequest = (route) => {
          const request = route.request();
          if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) {
            observation.blockedRequests.push({
              method: request.method(),
              url: safeUrl(request.url()),
            });
            return answerRoute(route, () => route.abort('blockedbyclient'));
          }
          return answerRoute(route, () => route.continue());
        };
        flowWriteNet = await openFlowWriteNet(cdpUrl, context, page, (request) =>
          observation.blockedRequests.push({ method: request.method, url: safeUrl(request.url) }),
        );
        try {
          await page.route('**/*', guardRequest);
          stopGuardingPages = await guardOpenedPages(context, page, guardRequest, (popup, opener) =>
            recordOpenedPopup(observation, popup, opener),
          );
        } catch (error) {
          await flowWriteNet.close();
          throw error;
        }
      }
      const capture = async (label) => {
        const file = path.join(outputDir, `${index + 1}-${flow.name.replace(/[^a-z0-9]/gi, '-')}-${label}.png`);
        await page.screenshot({
          path: file,
          fullPage: true,
          animations: 'disabled',
        });
        observation.screenshots.push(file);
      };
      // A user acts once a loaded page has finished its own requests: exported pages chain
      // load-time reads and writes after their ready handlers (bounded and recorded).
      // Every task (and, in a visible document, animation frame) the page had queued has run. A hidden document runs no
      // animation frames, so it waits for a task only. `until` bounds the turn: a page that never answers ends at it.
      const pageTurn = (until = Infinity) => {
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
          new Promise((resolve) => (timer = setTimeout(resolve, Math.max(0, until - Date.now())))),
        ]).finally(() => clearTimeout(timer));
      };
      const loadQuiet = async () => {
        const quiet = await awaitNetworkQuiet(() => [...cdpRecords.values()], {
          frames: () => frameState(frameEvents),
          timeout: actionTimeout,
          ignore: (row) => row.playwrightFailure || simulatorBackgroundRequest(row.url ?? row.path, origin),
          roundTrip: pageTurn,
        });
        observation.loadWaits ??= [];
        observation.loadWaits.push({ url: safeUrl(page.url()), ...quiet });
      };
      const settle = async () => {
        // Document holds have their own bounded write wait. Start the settle
        // deadline after releasing an existing hold, so it cannot expire while
        // the runner itself prevents the replacement document from committing.
        await Promise.allSettled(navigationHolds);
        const active = () =>
          [...pending.values()].filter(
            (record) => record.type !== 'eventsource' && !simulatorBackgroundRequest(record.url, origin),
          );
        const deadline = Date.now() + actionTimeout;
        settlementDeadline = deadline;
        try {
          let lastProofCheck = 0;
          // Native save callbacks can schedule a subgrid refresh after the modal
          // closes. Observe that work before initiating another navigation.
          for (;;) {
            while (active().length && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 100));
              if (!isLive && Date.now() - lastProofCheck > 750) {
                lastProofCheck = Date.now();
                await reconcileFrameProof({
                  cdp,
                  localOrigin: local.origin,
                  timeout,
                  observation,
                  pending,
                  proofInputs,
                  cdpRecords,
                  observedIdentity,
                  frameEvents,
                });
              }
            }
            if (Date.now() >= deadline) break;
            const count = pending.size;
            await pageTurn(deadline).catch(() => {});
            if (pending.size === count && !active().length) break;
          }
          await Promise.allSettled(responseObservations);
          throwIfActiveRequests(active);
        } finally {
          settlementDeadline = Infinity;
        }
      };
      try {
        for (const [stepIndex, definition] of flow.steps.entries()) {
          if (!isLive) requireLocal(await readState());
          const step = Object.fromEntries(
            Object.entries(definition).map(([key, value]) => [key, expand(value, variables)]),
          );
          const entry = {
            action: step.action,
            label: step.description ?? step.action,
            passed: false,
          };
          observation.steps.push(entry);
          actionTimeout = step.timeout ?? timeout;
          if (
            !Number.isFinite(actionTimeout) ||
            actionTimeout <= 0 ||
            (navigationCommitReserveMs !== undefined && navigationCommitReserveMs >= actionTimeout)
          )
            throw new Error('A step timeout must be a positive finite number larger than navigationCommitReserveMs.');
          if (step.timeout !== undefined) entry.timeout = actionTimeout;
          page.setDefaultTimeout(actionTimeout);
          page.setDefaultNavigationTimeout(actionTimeout);
          if (
            isLive &&
            (step.mutation ||
              ['identity', 'preset', 'record', 'rememberRecord', 'waitRecord', 'richtext'].includes(step.action))
          )
            throw new Error('A local mutation/state assertion cannot execute in a live observation flow.');
          actionDeadline = Date.now() + actionTimeout;
          let surface;
          if (step.frame) {
            const selectors = Array.isArray(step.frame) ? step.frame : [step.frame];
            surface = selectors.reduce((current, selector) => current.frameLocator(selector), page);
          } else surface = page;
          const target = () => locate(surface, step);
          if (step.action === 'navigate') {
            await settle();
            if (!step.path?.startsWith('/') || step.path.startsWith('//') || step.path.includes('\\'))
              throw new Error('Navigation must use a portal-relative path.');
            if (step.waitUntil && !['load', 'domcontentloaded'].includes(step.waitUntil))
              throw new Error('Navigation readiness must be load or domcontentloaded.');
            actionDeadline = Date.now() + actionTimeout;
            const response = await page.goto(origin + step.path, {
              // Exported pages may leave asynchronous data requests open while
              // their document and controls are already usable. Navigation
              // readiness is DOM availability; flow assertions and `settle`
              // continue to report unfinished or failed requests separately.
              waitUntil: step.waitUntil ?? 'domcontentloaded',
            });
            actionDeadline = Infinity;
            entry.status = response?.status() ?? (await committedDocumentStatus(page));
            if (entry.status === undefined)
              throw new Error(
                `The document response of ${step.path} was not observable; another debugging client may be intercepting the tab (for a reference read, use a Lense session started with --no-overrides).`,
              );
            if (entry.status !== (step.status ?? 200))
              throw new Error(`Expected HTTP ${step.status ?? 200}, observed ${entry.status}.`);
            if (!isLive) await loadQuiet();
          } else if (step.action === 'load') await page.waitForLoadState('load');
          else if (step.action === 'reveal') {
            await settle();
            const control = surface.locator(step.selector);
            await control.waitFor({ state: 'attached' });
            entry.alreadyVisible = await control.isVisible();
            if (!entry.alreadyVisible) {
              actionDeadline = Date.now() + actionTimeout;
              await locate(surface, step.trigger).click();
            }
            await control.waitFor({ state: 'visible' });
          } else if (step.action === 'click') await target().click();
          else if (step.action === 'fill') await target().fill(step.value);
          else if (step.action === 'type') {
            await target().fill('');
            await target().pressSequentially(step.value);
          } else if (step.action === 'richtext')
            await editRichText(page, step.field, step.value, {
              mode: step.mode ?? 'native',
            });
          else if (step.action === 'richtextText')
            await assertRichText(page, step.field, step.value, {
              mode: step.mode ?? 'native',
            });
          else if (step.action === 'select') await target().selectOption(step.value);
          else if (step.action === 'check') await target().setChecked(step.checked !== false);
          else if (step.action === 'visible')
            await target().waitFor({
              state: step.visible === false ? 'hidden' : 'visible',
            });
          else if (step.action === 'text') {
            await target().filter({ hasText: step.value }).waitFor({ state: 'visible' });
          } else if (step.action === 'value') {
            // Authored modal scripts can initialize defaults after the control
            // is attached. Assert the resulting value within the action deadline.
            const deadline = Date.now() + actionTimeout;
            let matched = false;
            let observed = false;
            while (Date.now() < deadline) {
              let value;
              try {
                value = await target().inputValue({
                  timeout: Math.max(1, deadline - Date.now()),
                });
              } catch (error) {
                // A read cut short by the deadline after the control was seen is a value mismatch.
                if (!observed) throw error;
                break;
              }
              observed = true;
              matched = step.contains ? value.includes(step.value) : value === step.value;
              if (matched) break;
              await new Promise((resolve) => setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))));
            }
            if (!matched) throw new Error(`The expected field value was not observed.`);
          } else if (step.action === 'url') {
            if (step.waitUntil && !['load', 'domcontentloaded'].includes(step.waitUntil))
              throw new Error('Navigation readiness must be load or domcontentloaded.');
            await page.waitForURL(
              (url) =>
                url.pathname === step.path &&
                (step.queryName ? url.searchParams.get(step.queryName) === step.value : true),
              { waitUntil: step.waitUntil ?? 'domcontentloaded' },
            );
            if (!isLive) await loadQuiet();
          } else if (step.action === 'settle') {
            await settle();
          } else if (step.action === 'identity') {
            // Portal identity is per browser session (paqvilo-mirage-auth cookie), so the step
            // signs this flow's browser context in through the session API: `roles` is a
            // manual role override and `contactId` alone signs in with that local contact's
            // memberships. Without `contactId` the step keeps the signed-in contact, else the
            // configured persona's. The open page then reloads as the new identity, so the work it queued under the
            // old identity settles first, as before a navigate step.
            await settle();
            actionDeadline = Date.now() + actionTimeout;
            const current = await readState();
            const signedIn = await (await context.request.get(new URL('/__sim/api/session', local.origin).href)).json();
            const contactId =
              step.contactId ??
              signedIn.contactId ??
              current.config?.identity?.contactId ??
              current.config?.identity?.id;
            if (!contactId)
              throw new Error('The identity step needs a contactId: no contact is signed in or configured.');
            const response = await context.request.post(new URL('/__sim/api/session/sign-in', local.origin).href, {
              headers: { 'x-sim-csrf': current.csrf },
              data: { contactId, ...(step.roles ? { roles: step.roles } : {}) },
            });
            if (!response.ok())
              throw new Error(`Session sign-in returned HTTP ${response.status()}: ${await response.text()}`);
            const session = await response.json();
            if (step.roles && JSON.stringify(session.roles) !== JSON.stringify(step.roles))
              throw new Error('Role changes were not applied to the browser session.');
            if (page.url().startsWith(local.origin + '/')) {
              await page.reload({ waitUntil: step.waitUntil ?? 'domcontentloaded' });
              await loadQuiet();
            }
          } else if (step.action === 'preset') {
            // The step leaves the page for the simulator's access view; the work the page queued settles first.
            await settle();
            actionDeadline = Date.now() + actionTimeout;
            await page.goto(local.origin + '/__sim/#access');
            await page.getByLabel('Available preset', { exact: true }).selectOption(step.id);
            await page
              .getByRole('button', {
                name: 'Apply selected preset',
                exact: true,
              })
              .click();
            await page.locator('#confirm').getByRole('button', { name: 'Apply preset', exact: true }).click();
            await page.locator('#confirm').waitFor({ state: 'hidden' });
          } else if (['record', 'rememberRecord', 'waitRecord'].includes(step.action)) {
            let matches;
            const current = await readState();
            requireLocal(current);
            const deadline = Date.now() + (step.action === 'waitRecord' ? actionTimeout : 0);
            for (;;) {
              matches = (await readTableRows(step.entity)).filter((record) =>
                expectedFields(record, step.fields, step.contains),
              );
              if (matches.length === (step.count ?? 1) || Date.now() >= deadline) break;
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
            if (matches.length !== (step.count ?? 1))
              throw new Error(
                `Expected ${step.count ?? 1} matching ${step.entity} records, observed ${matches.length}.`,
              );
            if (step.variable) variables[step.variable] = matches[0][step.idColumn ?? (await idColumnOf(step.entity))];
            entry.matchCount = matches.length;
          } else if (step.action === 'screenshot') await capture(step.name ?? String(stepIndex + 1));
          else throw new Error(`Unsupported acceptance action ${step.action}`);
          actionDeadline = Infinity;
          // Resolve policy queries for the current document before the next action can replace it.
          await policyObserver?.report();
          entry.passed = true;
        }
        actionTimeout = timeout;
        page.setDefaultTimeout(timeout);
        page.setDefaultNavigationTimeout(timeout);
        await settle();
        await capture('final');
        if (
          new URL(page.url()).origin !== origin ||
          /signin|login|authorize/i.test(new URL(page.url()).pathname) ||
          (await page.locator('input[type=password]:visible').count())
        )
          throw new Error('Sign-in or origin redirect was observed.');
        const isLocalQuickViewFailure = (failure) => {
          const request = observation.resources[Number(failure.requestKey) - 1];
          return !isLive && request?.type === 'document' && localQuickViewUrl(request.path, origin);
        };
        let unexpectedRequests = observation.failedRequests.filter((failure) => {
            if (isLocalQuickViewFailure(failure)) return true;
            return (
              !simulatorBackgroundRequest(failure.url, origin) &&
              !(
                failure.errorText === 'net::ERR_ABORTED' &&
                (observation.navigationCancelledRequests ?? []).some(
                  (cancelled) => cancelled.requestKey === failure.requestKey,
                )
              )
            );
          }),
          unexpectedResponses = observation.failedResponses;
        observation.sourceAborts = sourceAborts;
        observation.sourceCancelledReads = [];
        if (!isLive) {
          const rows = [...cdpRecords.values()];
          await quickViewCompatibility.verify(rows);
          const quickViews = unexpectedRequests.map((failure) => {
            const reconcile = isLocalQuickViewFailure(failure)
              ? reconcileQuickViewReplacement
              : reconcileQuickViewAssetReplacement;
            return reconcile(failure, {
              request: observation.resources[Number(failure.requestKey) - 1],
              rows,
              events: frameEvents,
              origin,
            });
          });
          const quickViewProofs = oneProofPerRecord(quickViews.filter(Boolean));
          if (quickViewProofs.length) {
            observation.quickViewReplacements = quickViewProofs;
            const provenKeys = new Set(quickViewProofs.map((proof) => proof.requestKey));
            unexpectedRequests = unexpectedRequests.filter((failure) => !provenKeys.has(failure.requestKey));
          }
          const proofs = unexpectedRequests.map((failure) =>
            reconcileIntentionalReadAbort(failure, {
              resources: observation.resources,
              cdpRecords: rows,
              sourceAborts,
              origin: local.origin,
            }),
          );
          const proven = new Set(oneProofPerRecord(proofs.filter(Boolean)));
          observation.sourceCancelledReads.push(...proven);
          unexpectedRequests = unexpectedRequests.filter((_failure, index) => !proven.has(proofs[index]));
        }
        if (!isLive && nativeNetworkBaseline) {
          const compared = await classifyNativeNetworkFailures(
            [...unexpectedRequests, ...unexpectedResponses],
            nativeNetworkBaseline,
          );
          observation.nativeNetworkComparison = compared;
          if (!compared.validation.valid)
            throw new Error(
              'Native network observation became invalid: ' +
                compared.validation.diagnostics.map((item) => item.code).join(', '),
            );
          unexpectedRequests = compared.unexpectedFailures.filter((item) => item.kind === 'network');
          unexpectedResponses = compared.unexpectedFailures.filter((item) => item.kind === 'http');
        }
        observation.duplicateNetworkConsole = [];
        observation.unexpectedConsoleErrors = [];
        const consoleMessages = observation.consoleMessages ?? [];
        let expectedPolicyConsole = new Set();
        if (policyObserver) {
          const localPolicy = await policyObserver.report();
          const policyComparison = compareBrowserPolicyDiagnostics(
            consoleMessages,
            localPolicy,
            nativeBrowserDiagnosticBaseline,
          );
          expectedPolicyConsole = policyComparison.expected;
          observation.nativeBrowserDiagnosticComparison = {
            valid: policyComparison.valid,
            local: localPolicy,
            classified: policyComparison.proof,
          };
        }
        for (const message of consoleMessages) {
          if (expectedPolicyConsole.has(message)) continue;
          const expectedEntry = expectedConsoleEntries.get(message.text);
          if (expectedEntry) {
            expectedEntry.matched += 1;
            observation.expectedConsole ??= [];
            observation.expectedConsole.push({
              text: message.text,
              url: message.url,
              id: expectedEntry.id,
              evidence: expectedEntry.evidence,
            });
            continue;
          }
          const duplicate = correlateNetworkConsole(message, observation.failedResponses);
          if (duplicate) {
            observation.duplicateNetworkConsole.push(duplicate);
            continue;
          }
          // The browser's own requests (CDP type Other, such as /favicon.ico) are not page
          // requests; their HTTP console diagnostics are recorded but are not flow failures.
          const status = Number(/status of (\d{3})/.exec(message.text ?? '')?.[1]);
          const own =
            message.argumentCount === 0 &&
            message.url &&
            [...cdpRecords.values()].find((row) => {
              try {
                return row.type === 'Other' && row.status === status && new URL(row.path, origin).href === message.url;
              } catch {
                return false;
              }
            });
          if (own) {
            observation.browserRequestConsole ??= [];
            observation.browserRequestConsole.push({ console: message, path: own.path, status });
          } else observation.unexpectedConsoleErrors.push(message);
        }
        observation.unexpectedPageErrors = [];
        for (const [index, detail] of observation.pageErrorDetails.entries()) {
          const candidates = expectedPageErrorEntries.filter((item) => pageErrorMatches(item, detail));
          const entry =
            candidates.find((item) => item.flow === flow.name) ?? candidates.find((item) => item.flow === undefined);
          if (!entry) {
            observation.unexpectedPageErrors.push(observation.pageErrors[index]);
            continue;
          }
          entry.matched += 1;
          observation.expectedPageErrors ??= [];
          observation.expectedPageErrors.push({
            message: detail.message,
            script: detail.script,
            page: detail.page,
            id: entry.id,
            evidence: entry.evidence,
          });
        }
        const failures = ['blockedRequests', 'popups'].filter((key) => observation[key]?.length);
        if (observation.unexpectedPageErrors.length) failures.unshift('pageErrors');
        if (observation.unexpectedConsoleErrors.length) failures.push('consoleErrors');
        if (unexpectedRequests.length) failures.push('failedRequests');
        if (unexpectedResponses.some((response) => !(flow.allowedHttpStatuses ?? []).includes(response.status)))
          failures.push('failedResponses');
        if (failures.length) throw new Error(`Runtime observations failed: ${failures.join(', ')}.`);
        observation.passed = true;
      } catch (error) {
        observation.error = safeMessage(error.message);
        observation.pendingRequests = [...pending.values()].map((record) => ({
          ...record,
          elapsedMs: Math.round(performance.now() - record.startedTicks),
        }));
        // The failure evidence has the flow's budget: the failed step's own deadline is spent, often by that failure.
        actionTimeout = timeout;
        page.setDefaultTimeout(timeout);
        page.setDefaultNavigationTimeout(timeout);
        await capture('failure').catch((captureError) => {
          observation.screenshotError = safeMessage(captureError.message);
        });
      } finally {
        await Promise.allSettled(responseObservations);
        observation.finalUrl = safeUrl(page.url());
        if (!isLive)
          try {
            const response = await fetch(local.origin + '/__sim/api/audit/export', {
              signal: AbortSignal.timeout(timeout),
            });
            if (response.ok) {
              observation.auditFile = path.join(outputDir, `${index + 1}-request-audit.json`);
              await fs.writeFile(observation.auditFile, JSON.stringify(await response.json(), null, 2));
            }
            observation.browserNetworkFile = path.join(outputDir, `${index + 1}-browser-network.json`);
            const records = [...cdpRecords.values()].map((record) => {
              const url = new URL(record.path, local.origin);
              return {
                ...record,
                path: url.pathname,
                query: auditQuery(url.searchParams),
              };
            });
            await fs.writeFile(observation.browserNetworkFile, JSON.stringify({ records, frameEvents }, null, 2));
          } catch (error) {
            observation.auditError = safeMessage(error.message);
          }
        await policyObserver?.dispose();
        await endFlowPage(page, stopGuardingPages, flowWriteNet);
      }
    }
    const final = await readState();
    result.sourceFingerprintAfter = final.status?.sourceFingerprint;
    result.sourceChanged = result.sourceFingerprint !== result.sourceFingerprintAfter;
    result.implementationFingerprintAfter = final.status?.implementationFingerprint;
    result.implementationChanged = result.implementationFingerprint !== result.implementationFingerprintAfter;
    if (expectedConsoleEntries.size) {
      result.expectedConsole = [...expectedConsoleEntries.values()];
      result.unmatchedExpectedConsole = result.expectedConsole
        .filter((entry) => !entry.matched)
        .map((entry) => entry.id);
    }
    if (expectedPageErrorEntries.length) {
      result.expectedPageErrors = expectedPageErrorEntries;
      result.unmatchedExpectedPageErrors = result.expectedPageErrors
        .filter((entry) => !entry.matched)
        .map((entry) => entry.id);
    }
    result.passed =
      !result.sourceChanged &&
      !result.implementationChanged &&
      result.flows.every((flow) => flow.passed) &&
      !result.unmatchedExpectedConsole?.length &&
      !result.unmatchedExpectedPageErrors?.length;
  } catch (error) {
    result.error = safeMessage(error.message);
  } finally {
    await ownedBrowser?.close();
    await attachedBrowser?.close();
    if (blockingProxy) await new Promise((resolve) => blockingProxy.close(resolve));
    result.report = path.join(outputDir, 'report.json');
    await fs.writeFile(result.report, JSON.stringify(result, null, 2));
  }
  return result;
}

const urlPath = (value) => {
  try {
    return new URL(value).pathname;
  } catch {
    return null;
  }
};

/**
 * The script named by an error stack's first frame with an http(s) or file: URL: `script` is a served path;
 * `scriptFile` is the file path of a script the runtime labels with its exported source file (a file: sourceURL).
 */
function topStackScript(stack) {
  for (const line of String(stack ?? '').split('\n')) {
    const url = /\b((?:https?|file):\/\/[^\s()]+?):\d+:\d+\)?\s*$/.exec(line)?.[1];
    if (!url) continue;
    if (url.startsWith('file:')) {
      const file = urlPath(url);
      return { script: null, scriptFile: file === null ? null : decodeURIComponent(file) };
    }
    return { script: urlPath(url) };
  }
  return { script: null };
}

const pageErrorMatches = (entry, detail) =>
  entry.message === detail.message &&
  entry.page === detail.page &&
  (entry.script !== undefined
    ? entry.script === detail.script
    : typeof detail.scriptFile === 'string' && detail.scriptFile.endsWith(`/${entry.sourceFile}`));

/** Throws unless an expectedPageErrors entry names the error: its message, page and one script reference. */
function validateExpectedPageErrorTarget(index, { message, page, script, sourceFile }) {
  if (typeof message !== 'string' || !message.trim())
    throw new Error(`expectedPageErrors[${index}] needs the exact error message.`);
  if (typeof page !== 'string' || !page.startsWith('/'))
    throw new Error(`expectedPageErrors[${index}] needs the page path (starting with /).`);
  if ((script === undefined) === (sourceFile === undefined))
    throw new Error(`expectedPageErrors[${index}] needs either a script path or a sourceFile, not both.`);
  if (script !== undefined && (typeof script !== 'string' || !script.startsWith('/')))
    throw new Error(`expectedPageErrors[${index}] needs the script path (starting with /).`);
  if (
    sourceFile !== undefined &&
    (typeof sourceFile !== 'string' || !sourceFile.trim() || sourceFile.startsWith('/') || sourceFile.includes('\\'))
  )
    throw new Error(`expectedPageErrors[${index}] sourceFile must be a relative path with / separators.`);
}

/** Throws unless an expectedPageErrors entry carries its evidence, a usable id and, when given, a flow name. */
function validateExpectedPageErrorRecord(index, { evidence, id, flow }) {
  if (typeof evidence !== 'string' || !evidence.trim())
    throw new Error(`expectedPageErrors[${index}] needs the evidence for the expectation.`);
  if (typeof id !== 'string' || !id.trim()) throw new Error(`expectedPageErrors[${index}] has an invalid id.`);
  if (flow !== null && (typeof flow !== 'string' || !flow.trim()))
    throw new Error(`expectedPageErrors[${index}] flow must be a flow name.`);
}

/** Validate runAcceptance expectedPageErrors entries; returns their match records. */
function validateExpectedPageErrors(entries) {
  if (!Array.isArray(entries)) throw new Error('expectedPageErrors must be an array.');
  const byKey = new Map();
  for (const [index, entry] of entries.entries()) {
    const {
      message,
      script,
      sourceFile,
      page,
      evidence,
      flow = null,
      id = `expected-page-error-${index + 1}`,
    } = entry ?? {};
    validateExpectedPageErrorTarget(index, { message, page, script, sourceFile });
    validateExpectedPageErrorRecord(index, { evidence, id, flow });
    const key = JSON.stringify([message, script ?? null, sourceFile ?? null, page, flow]);
    if (byKey.has(key)) throw new Error(`expectedPageErrors lists the error of ${id} twice.`);
    byKey.set(key, {
      id,
      message,
      ...(script === undefined ? { sourceFile } : { script }),
      page,
      ...(flow === null ? {} : { flow }),
      evidence,
      matched: 0,
    });
  }
  return [...byKey.values()];
}

/** Validate runAcceptance expectedConsole entries; returns a Map from the exact message to its match record. */
function validateExpectedConsole(entries) {
  if (!Array.isArray(entries)) throw new Error('expectedConsole must be an array.');
  const byMessage = new Map();
  for (const [index, entry] of entries.entries()) {
    const { message, evidence, id = `expected-console-${index + 1}` } = entry ?? {};
    if (typeof message !== 'string' || !message.trim())
      throw new Error(`expectedConsole[${index}] needs the exact console message text.`);
    if (typeof evidence !== 'string' || !evidence.trim())
      throw new Error(`expectedConsole[${index}] needs the evidence that the reference site logs the same message.`);
    if (typeof id !== 'string' || !id.trim()) throw new Error(`expectedConsole[${index}] has an invalid id.`);
    if (byMessage.has(message)) throw new Error(`expectedConsole lists the message of ${id} twice.`);
    byMessage.set(message, { id, message, evidence, matched: 0 });
  }
  return byMessage;
}

function reconcilePendingFrames({
  observation,
  pending,
  proofInputs,
  cdpRecords,
  audit,
  localOrigin,
  observedIdentity,
  frameEvents,
  currentFrames,
  sharedHostClock,
}) {
  const found = [];
  for (const [request, record] of pending) {
    const proof = reconcileSupersededRead(proofInputs.get(request), {
      cdpRecords: [...cdpRecords.values()],
      audit,
      origin: localOrigin,
      identity: observedIdentity,
      frameEvents,
      currentFrames,
      sharedHostClock,
    });
    if (proof) found.push({ request, record, proof });
  }
  // A browser record proves one pending read at most, also across checks.
  const claimed = new Set((observation.supersededReads ?? []).map((proof) => proof.requestId));
  const proven = new Set(
    oneProofPerRecord(
      found.map((row) => row.proof),
      claimed,
    ),
  );
  for (const { request, record, proof } of found) {
    if (!proven.has(proof)) continue;
    record.navigationObservation = proof;
    observation.supersededReads ??= [];
    observation.supersededReads.push(proof);
    pending.delete(request);
  }
}

/**
 * Reconciles the pending frame records with the simulator's audit export and the page's frame tree. A failed export
 * leaves them as they are; the next check asks again.
 */
async function reconcileFrameProof({
  cdp,
  localOrigin,
  timeout,
  observation,
  pending,
  proofInputs,
  cdpRecords,
  observedIdentity,
  frameEvents,
}) {
  const before = hostMonotonicMs();
  const response = await fetch(localOrigin + '/__sim/api/audit/export', { signal: AbortSignal.timeout(timeout) });
  if (!response.ok) return;
  const audit = await response.json();
  // The server read its host clock while serving: inside this bracket it is the runner's clock (not another VM's).
  const sharedHostClock = audit.hostMs >= before && audit.hostMs <= hostMonotonicMs();
  const frameTree = await cdp.send('Page.getFrameTree');
  const currentFrames = flattenFrameTree(frameTree.frameTree);
  observation.finalFrameTree = currentFrames.map(({ id, parentId, loaderId }) => ({ id, parentId, loaderId }));
  reconcilePendingFrames({
    observation,
    pending,
    proofInputs,
    cdpRecords,
    audit,
    localOrigin,
    observedIdentity,
    frameEvents,
    currentFrames,
    sharedHostClock,
  });
}

// page.goto answers null when Playwright saw no response for its navigation: a same-document navigation, or a document
// another debugging client served or replaced (a Lense session with overrides). The committed document's navigation
// timing still records the status it was served with, whoever served it; 0 or no entry means it is not observable.
async function committedDocumentStatus(page) {
  const status = await page
    .evaluate(() => performance.getEntriesByType('navigation')[0]?.responseStatus)
    .catch(() => undefined);
  return status || undefined;
}

function flattenFrameTree(node) {
  return [node.frame, ...(node.childFrames ?? []).flatMap(flattenFrameTree)];
}

function throwIfActiveRequests(active) {
  if (active().length)
    throw new Error(
      'Portal requests did not settle: ' +
        active()
          .map((record) => record.method + ' ' + record.url)
          .join(', '),
    );
}

export const __testing = {
  failureUrl,
  guardOpenedPages,
  createRunDirectory,
  recordOpenedPopup,
  openFlowWriteNet,
  endFlowPage,
};

if (startedAsProgram(import.meta.url)) {
  try {
    const values = parseToolArgs('acceptance', toolArguments('acceptance'));
    assertToolOptions('acceptance', values, ['local', 'origin', 'cdp']);
    const flows = await readJsonOption('plan', values.plan);
    const result = await runAcceptance({
      localUrl: values.local,
      liveOrigin: values.origin,
      cdpUrl: values.cdp,
      outputDir: values.output,
      flows,
      requires: values.requires ?? null,
      strict: values.strict,
    });
    console.log(JSON.stringify(reportResult(result, result.passed === true), null, 2));
    process.exitCode = result.passed ? 0 : 1;
  } catch (error) {
    console.error(printableText(safeMessage(error.message)));
    process.exitCode = 1;
  }
}
