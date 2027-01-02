import { printableText } from '../lense/printable.mjs';
import { reportResult } from '../lense/cli-contract.mjs';
import { startedAsProgram } from './cli-output.mjs';
import { assertKnownOptions } from './lib/known-options.mjs';
import { requiredArgument } from './lib/required-argument.mjs';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { parseToolArgs } from './tool-options.mjs';
import { assertToolOptions, toolArguments } from './tool-registry.mjs';
import { createCapabilityRegistry } from './lib/capability-registry.mjs';
import { chromium } from 'playwright-core';
import { assertAcceptanceStep, assertRecordQuery, validateAcceptanceFlows } from './lib/acceptance-flows.mjs';
import { failureUrl, loopback, LOOPBACK_HOSTS, safeMessage, safeUrl } from './lib/acceptance-evidence.mjs';
import { BROWSER_HANG_GUARD_MS, windowsLaunchOptions } from './lib/browser-launch.mjs';
import { editRichText, assertRichText } from './lib/richtext-actions.mjs';
import { correctionsStamp } from './lib/corrections-report.mjs';
import { correctionSwitch } from './lib/corrections-settings.mjs';
import { flowExpectations, validateExpectedConsole, validateExpectedPageErrors } from './lib/expected-diagnostics.mjs';
import { applySourceGuards } from './lib/source-guard.mjs';
import { assertLocalRuntime } from './lib/local-runtime.mjs';
import { requestReport, requestsText } from './lib/open-requests.mjs';
import { coverageBetween } from './lib/page-coverage.mjs';
import { matchesRecord } from './lib/record-match.mjs';
import { navigationHolds } from './lib/navigation-holds.mjs';
import { watchOpenedWindows } from './lib/opened-windows.mjs';
import { createPageObserver, observedLists } from './lib/page-observer.mjs';
import { answerBy } from './lib/page-watch.mjs';
import { answerRoute } from './lib/closed-route.mjs';
import { openBrowserWriteNet, connectCdpTransport } from './lib/browser-write-net.mjs';
import { readJsonOption } from './lib/path-options.mjs';
import { localUnreachable } from './lib/local-state-fetch.mjs';
import { connectLoopbackBrowser } from './lib/live.mjs';

function rowsMatching(rows, query) {
  const invalid = 'readRows must return an array of records.';
  if (!Array.isArray(rows)) throw new TypeError(invalid);
  const matches = [];
  // Not filter(), which passes over the holes of a sparse array.
  for (const row of rows) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) throw new TypeError(invalid);
    if (matchesRecord(row, query)) matches.push(row);
  }
  return matches;
}

// A record or rememberRecord step reads once. A waitRecord step and a programmatic wait share one deadline,
// including any in-flight read. A reader that honours the signal can also stop fetching further pages.
async function matchingRecords(readRows, query, timeoutMs, pollMs = 100) {
  const { entity, count = 1 } = query;
  const deadline = Date.now() + timeoutMs;
  const controller = new AbortController();
  const timedOut = () => new Error(`Timed out reading ${entity} records after ${timeoutMs} ms.`);
  let observed;
  do {
    const reading = Promise.resolve(readRows(entity, controller.signal));
    const answer = timeoutMs ? await answerBy(reading, deadline) : { value: await reading };
    if (answer.late || (timeoutMs && Date.now() > deadline)) {
      controller.abort();
      throw timedOut();
    }
    const matches = rowsMatching(answer.value, query);
    if (timeoutMs && Date.now() > deadline) throw timedOut();
    if (matches.length === count) return matches;
    observed = matches.length;
    const left = deadline - Date.now();
    if (left <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, left)));
  } while (Date.now() < deadline);
  throw new Error(`Expected ${count} matching ${entity} records, observed ${observed}.`);
}

/** Wait for the same rows as a waitRecord step, using the caller's table reader. */
export async function waitForRecords(readRows, query) {
  const call = 'waitForRecords(readRows, query)';
  if (typeof readRows !== 'function') requiredArgument(call, 'a readRows function');
  if (query === undefined) requiredArgument(call, 'a query with an entity');
  assertRecordQuery(query);
  return matchingRecords(readRows, query, query.timeoutMs ?? 15000, query.pollMs);
}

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
// The downloads of a context in a browser the caller owns. The folder they are saved to is the browser's: Playwright
// removes a complete file with the context that saved it, and only an owned browser takes the folder with it. So the
// run waits (as long as one step may take) until its downloads are complete, and stops those that still run then.
const watchDownloads = (context) => {
  const downloads = new Set();
  const onPage = (page) => page.on('download', (download) => downloads.add(download));
  context.on('page', onPage);
  return async (timeout) => {
    context.off('page', onPage);
    const ended = Promise.allSettled([...downloads].map((download) => download.failure()));
    if ((await answerBy(ended, Date.now() + timeout)).late)
      await Promise.allSettled([...downloads].map((download) => download.cancel()));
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

// Rich text actions read the field in its form document. A FrameLocator locates elements but cannot evaluate there.
async function richTextHost(page, surface) {
  if (surface === page) return page;
  const owner = await surface.owner().elementHandle();
  try {
    const frame = await owner.contentFrame();
    if (!frame) throw new Error('The selected rich text form has no content frame.');
    return frame;
  } finally {
    await owner.dispose();
  }
}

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

/** Refuses a runtime that applies other corrections than the run is about. */
function assertCorrections(active, wanted) {
  if (wanted === undefined || !active?.configured || active.apply === wanted) return;
  throw new Error(
    `The run needs a runtime with corrections: ${wanted}, and this one has ${active.apply}. Start it with --corrections ${wanted}, or select it in /_sim/ under Environment.`,
  );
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
    // The browser the run launches for its local flows: PAQVILO_BROWSER, else Edge on Windows and Chromium elsewhere.
    channel,
    // A Chromium browser of Playwright that the caller launched and closes, for the local flows instead of a launch.
    // The run opens its own context in it and closes that context; `channel` belongs to a launch and is refused with it.
    browser: callerBrowser = null,
    timeout = 15000,
    navigationCommitReserveMs,
    // Optional async hook run on the local browser context before the flows, e.g. a
    // paqvilo-mirage-auth session sign-in of the persona under test.
    prepareContext = null,
    // Optional hook, called synchronously once a local navigation's hold for its pending writes is created.
    onNavigationHold = null,
    // Strict acceptance: capability ids or patterns (capability-registry.mjs globs) the flows need; with strict true the run
    // refuses before any browser starts when the simulator's preflight reports one below behaviour (CapabilityUnavailable).
    // It also fails a run with an expected entry whose sourceGuard no longer holds.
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
    // The folders of the portal sources under test, where the sourceGuard of an expected entry looks for its defect
    // (lib/source-guard.mjs). An entry whose defect is gone does not apply and is listed in allowancesNoLongerNeeded.
    sourceRoots,
    // The switch of the local corrections (all, faithful or none) that the runtime must have. A runtime without
    // corrections has every value.
    corrections,
    ...unknown
  } = requiredArgument('runAcceptance(options)', 'an options object with localUrl, outputDir and flows'),
) {
  assertKnownOptions('runAcceptance(options)', unknown, [
    'localUrl',
    'liveOrigin',
    'cdpUrl',
    'outputDir',
    'flows',
    'nativeNetworkBaseline',
    'nativeBrowserDiagnosticBaseline',
    'channel',
    'browser',
    'timeout',
    'navigationCommitReserveMs',
    'prepareContext',
    'onNavigationHold',
    'requires',
    'strict',
    'expectedConsole',
    'expectedPageErrors',
    'sourceRoots',
    'corrections',
  ]);
  if (corrections !== undefined) correctionSwitch(corrections);
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('timeout must be a positive finite number.');
  callerBrowser ??= null;
  if (callerBrowser) {
    if (channel !== undefined)
      throw new Error('channel selects the browser that runAcceptance launches; leave it out with browser.');
    if (
      typeof callerBrowser.newContext !== 'function' ||
      typeof callerBrowser.browserType !== 'function' ||
      callerBrowser.browserType()?.name() !== 'chromium' ||
      !callerBrowser.isConnected()
    )
      throw new Error(
        'browser must be a connected Chromium browser of Playwright, such as one from chromium.launch().',
      );
  }
  channel ??= process.env.PAQVILO_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium');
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
  validateAcceptanceFlows(flows);
  validateExpectedConsole(expectedConsole);
  validateExpectedPageErrors(expectedPageErrors);
  const guarded = await applySourceGuards({ expectedConsole, expectedPageErrors }, sourceRoots);
  const startedAt = new Date();
  outputDir = await createRunDirectory(path.resolve(outputDir), startedAt);
  let observedIdentity;
  const readState = async (full = false, signal) => {
    const response = await fetch(new URL('/__sim/api/state' + (full ? '' : '?summary=1'), local.origin), {
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
    }).catch((error) => {
      throw localUnreachable(local.origin, error, timeout);
    });
    if (!response.ok) throw new Error(`Simulator state returned HTTP ${response.status}`);
    const state = await response.json();
    observedIdentity = state.status?.effectiveIdentity ?? state.config?.identity;
    return state;
  };
  /**
   * The request audit that shows which abandoned read the server completed; null when the runtime refuses it, or has not
   * sent it at `deadline`, where the wait that asks for it ends.
   */
  const readAudit = async (deadline = Infinity) => {
    const left = deadline - Date.now();
    if (left <= 0) return null;
    try {
      const response = await fetch(new URL('/__sim/api/audit/export', local.origin), {
        signal: AbortSignal.timeout(Math.ceil(Math.min(timeout, left))),
      });
      return response.ok ? await response.json() : null;
    } catch (error) {
      if (left < timeout && error.name === 'TimeoutError') return null;
      throw error;
    }
  };
  /** What the runtime says of its open and last portal requests, or why it says nothing; null when it has no such list. */
  const readRequests = async () => {
    try {
      const response = await fetch(new URL('/__sim/api/requests', local.origin), {
        signal: AbortSignal.timeout(Math.min(timeout, REQUESTS_ANSWER_MS)),
      });
      return response.ok ? requestReport(await response.json()) : null;
    } catch (error) {
      return { error: `The runtime did not name its open requests: ${safeMessage(error.message)}` };
    }
  };
  /** What the runtime has answered so far; null when it has no portal pages: a standalone runtime has no such route (404). */
  const readCoverage = async () => {
    const response = await fetch(new URL('/__sim/api/page-coverage', local.origin), {
      signal: AbortSignal.timeout(timeout),
    }).catch((error) => {
      throw localUnreachable(local.origin, error, timeout);
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Page coverage returned HTTP ${response.status}`);
    const report = await response.json().catch((error) => {
      if (error.name !== 'SyntaxError') throw error;
      return null;
    });
    if (report === null || typeof report !== 'object')
      throw new Error(`Page coverage of ${local.origin} (/__sim/api/page-coverage) is not a JSON object`);
    // A host that serves the state only answers every address with it.
    return report.pages && report.templates ? report : null;
  };
  // The stored rows of one table, page by page. A record step polls only its table: a full state read serializes every
  // table, and polling it starves the runtime whose pages the flow is driving meanwhile. A host that serves the
  // state only (its answer carries no items) is read from its state's data.
  const readTableRows = async (entity, signal) => {
    const rows = [];
    for (let page = 1, pageCount = 1; page <= pageCount; page++) {
      const url = new URL(`/__sim/api/records/${encodeURIComponent(entity)}`, local.origin);
      url.search = new URLSearchParams({ page: String(page), pageSize: '100' }).toString();
      const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) }).catch(
        (error) => {
          throw localUnreachable(local.origin, error, timeout);
        },
      );
      // A table the runtime does not hold has no rows, as in the state's data.
      if (response.status === 404) return [];
      if (!response.ok) throw new Error(`Simulator records of ${entity} returned HTTP ${response.status}`);
      const body = await response.json().catch(() => null);
      if (!Array.isArray(body?.items)) return (await readState(true, signal)).data?.[entity] ?? [];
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
  const requireLocal = (state) => assertLocalRuntime(state, local.origin);
  // A refused requirement needs only the host's capability report. Do not make it wait for the
  // unrelated implementation evidence scan which a successful acceptance run still requires below.
  if (strict && requires?.length) await assertAcceptanceCapabilities({ localUrl: local.origin, requires, timeout });
  const state = await readState();
  requireLocal(state);
  const applied = state.status?.corrections;
  assertCorrections(applied, corrections);
  const expected = flowExpectations(guarded.active, flows, applied?.applied);
  if (!state.status?.sourceFingerprint || !state.status?.implementationFingerprint)
    throw new Error('Acceptance requires the portal source and loaded mirage implementation fingerprints.');
  const result = {
    time: startedAt.toISOString(),
    evidenceDirectory: outputDir,
    passed: false,
    sourceFingerprint: state.status?.sourceFingerprint,
    implementationFingerprint: state.status?.implementationFingerprint,
    ...(applied ? { corrections: correctionsStamp(applied) } : {}),
    activeConfigurationPreset: state.status?.activeConfigurationPreset ?? state.config?.activeExperiment ?? null,
    viewport: { width: 1440, height: 1000 },
    flows: [],
  };
  const coverageBefore = await readCoverage();
  let ownedBrowser, attachedBrowser, blockingProxy, localContext, downloadsEnded;
  try {
    // Local flows reach only loopback: every other request goes to a local proxy that refuses
    // it, and is reported as blocked. Unlike request interception this cannot stall a page's
    // synchronous requests (lib/navigation-settle.mjs).
    blockingProxy = net.createServer((socket) => socket.destroy());
    await new Promise((resolve) => blockingProxy.listen(0, '127.0.0.1', resolve));
    const proxy = {
      server: `http://127.0.0.1:${blockingProxy.address().port}`,
      bypass: LOOPBACK_HOSTS.join(','),
    };
    if (!callerBrowser)
      ownedBrowser = await chromium.launch(
        windowsLaunchOptions({
          channel: channel === 'chromium' ? undefined : channel,
          headless: true,
          timeout: BROWSER_HANG_GUARD_MS,
          args: ['--disable-background-networking', '--disable-component-update', '--disable-sync'],
          proxy,
        }),
      );
    // An owned browser sends everything it requests to the refusing proxy. In the caller's browser the run's own
    // context does, with the same rules: its pages, workers and windows, and nothing of the caller's other contexts.
    localContext = await (ownedBrowser ?? callerBrowser).newContext({
      viewport: result.viewport,
      serviceWorkers: 'block',
      ...(callerBrowser ? { proxy } : {}),
    });
    if (callerBrowser) downloadsEnded = watchDownloads(localContext);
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
        ...observedLists(),
        screenshots: [],
        resources: [],
      };
      result.flows.push(observation);
      const limits = {
        settlementDeadline: Infinity,
        actionDeadline: Infinity,
        // The current step's own deadline: a step's `timeout` overrides the flow's for that step only.
        actionTimeout: timeout,
      };
      // A local navigation waits (bounded) for the script writes of the document it replaces;
      // only document requests are paused (lib/navigation-settle.mjs).
      const holds = isLive
        ? null
        : navigationHolds({ limits, commitReserveMs: navigationCommitReserveMs, onHold: onNavigationHold });
      const observerOptions = {
        origin,
        isLive,
        pathOrigin: local.origin,
        text: safeMessage,
        identity: () => observedIdentity,
        readAudit,
        policyBaseline: nativeBrowserDiagnosticBaseline,
        downloads: new Set(),
      };
      const observer = createPageObserver(page, { ...observerOptions, observation, holds });
      // A live flow refuses every window it opens (guardOpenedPages below); a local one may open windows on purpose.
      const windows = isLive ? null : watchOpenedWindows(context, observerOptions);
      await observer.attach();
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
      const loadQuiet = () => observer.loadQuiet(limits.actionTimeout);
      const settle = async () => {
        // Document holds have their own bounded write wait. Start the settle
        // deadline after releasing an existing hold, so it cannot expire while
        // the runner itself prevents the replacement document from committing.
        await holds?.released();
        const deadline = Date.now() + limits.actionTimeout;
        limits.settlementDeadline = deadline;
        try {
          await observer.quiet(deadline);
          await observer.responsesRead();
          throwIfActiveRequests(observer.active);
        } finally {
          limits.settlementDeadline = Infinity;
        }
      };
      // The flow ends when its page and every window it opened are quiet. A window and the page that opened it can start
      // work in each other, so both are settled again until neither did.
      const settleAll = async () => {
        await settle();
        const deadline = Date.now() + timeout;
        const activity = () => observer.activity() + windows.activity();
        for (let before; windows?.any() && before !== activity() && Date.now() < deadline;) {
          before = activity();
          await windows.quiet(deadline);
          throwIfActiveRequests(windows.active);
          await settle();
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
          // A variable can be empty; the expanded step must still check something.
          assertAcceptanceStep(step, flow.name, stepIndex);
          limits.actionTimeout = step.timeout ?? timeout;
          if (
            !Number.isFinite(limits.actionTimeout) ||
            limits.actionTimeout <= 0 ||
            (navigationCommitReserveMs !== undefined && navigationCommitReserveMs >= limits.actionTimeout)
          )
            throw new Error('A step timeout must be a positive finite number larger than navigationCommitReserveMs.');
          if (step.timeout !== undefined) entry.timeout = limits.actionTimeout;
          page.setDefaultTimeout(limits.actionTimeout);
          page.setDefaultNavigationTimeout(limits.actionTimeout);
          if (
            isLive &&
            (step.mutation ||
              ['identity', 'preset', 'record', 'rememberRecord', 'waitRecord', 'richtext'].includes(step.action))
          )
            throw new Error('A local mutation/state assertion cannot execute in a live observation flow.');
          limits.actionDeadline = Date.now() + limits.actionTimeout;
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
            limits.actionDeadline = Date.now() + limits.actionTimeout;
            const response = await page.goto(origin + step.path, {
              // Exported pages may leave asynchronous data requests open while
              // their document and controls are already usable. Navigation
              // readiness is DOM availability; flow assertions and `settle`
              // continue to report unfinished or failed requests separately.
              waitUntil: step.waitUntil ?? 'domcontentloaded',
            });
            limits.actionDeadline = Infinity;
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
              limits.actionDeadline = Date.now() + limits.actionTimeout;
              await locate(surface, step.trigger).click();
            }
            await control.waitFor({ state: 'visible' });
          } else if (step.action === 'click') await target().click();
          else if (step.action === 'fill') await target().fill(step.value);
          else if (step.action === 'type') {
            await target().fill('');
            await target().pressSequentially(step.value);
          } else if (step.action === 'richtext' || step.action === 'richtextText') {
            const host = await richTextHost(page, surface);
            const options = { mode: step.mode ?? 'native' };
            const text = String(step.value);
            if (step.action === 'richtext') entry.richTextMode = await editRichText(host, step.field, text, options);
            else await assertRichText(host, step.field, text, options);
          } else if (step.action === 'select') await target().selectOption(step.value);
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
            const deadline = Date.now() + limits.actionTimeout;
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
            limits.actionDeadline = Date.now() + limits.actionTimeout;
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
            limits.actionDeadline = Date.now() + limits.actionTimeout;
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
            const current = await readState();
            requireLocal(current);
            const matches = await matchingRecords(
              readTableRows,
              step,
              step.action === 'waitRecord' ? limits.actionTimeout : 0,
            );
            if (step.variable) variables[step.variable] = matches[0][step.idColumn ?? (await idColumnOf(step.entity))];
            entry.matchCount = matches.length;
          } else if (step.action === 'screenshot') await capture(step.name ?? String(stepIndex + 1));
          else throw new Error(`Unsupported acceptance action ${step.action}`);
          limits.actionDeadline = Infinity;
          // Resolve policy queries for the current document before the next action can replace it.
          await observer.policyReport();
          entry.passed = true;
        }
        limits.actionTimeout = timeout;
        page.setDefaultTimeout(timeout);
        page.setDefaultNavigationTimeout(timeout);
        await settleAll();
        await capture('final');
        if (
          new URL(page.url()).origin !== origin ||
          /signin|login|authorize/i.test(new URL(page.url()).pathname) ||
          (await page.locator('input[type=password]:visible').count())
        )
          throw new Error('Sign-in or origin redirect was observed.');
        const rules = {
          ...(isLive ? expected.live : expected.local),
          flow: flow.name,
          allowedHttpStatuses: flow.allowedHttpStatuses ?? [],
          networkBaseline: nativeNetworkBaseline,
        };
        const { failures } = await observer.classify(observation, rules);
        if (windows?.any()) {
          const opened = await windows.classify(rules);
          observation.openedPages = opened.pages;
          if (opened.errors.length) observation.openedPageErrors = opened.errors;
          failures.push(
            ...opened.pages
              .filter((entry) => entry.failures.length)
              .map((entry) => `${entry.failures.join(' and ')} of the opened page ${entry.url}`),
            ...(opened.errors.length ? ['openedPageErrors'] : []),
          );
        }
        if (failures.length) throw new Error(`Runtime observations failed: ${failures.join(', ')}.`);
        observation.passed = true;
      } catch (error) {
        observation.error = safeMessage(error.message);
        observation.pendingRequests = observer.pendingRequests();
        if (!isLive && (observer.active().length || windows?.active().length)) {
          const requests = await readRequests();
          if (requests) {
            observation.runtimeRequests = requests;
            observation.error += ` ${requests.error ?? requestsText(requests)}`;
          }
        }
        // The failure evidence has the flow's budget: the failed step's own deadline is spent, often by that failure.
        limits.actionTimeout = timeout;
        page.setDefaultTimeout(timeout);
        page.setDefaultNavigationTimeout(timeout);
        await capture('failure').catch((captureError) => {
          observation.screenshotError = safeMessage(captureError.message);
        });
      } finally {
        await observer.responsesRead();
        const openedPages = windows?.observed() ?? [];
        if (openedPages.length) observation.openedPages ??= openedPages;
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
            const networkEvidence = {
              ...observer.networkEvidence(),
              ...(openedPages.length ? { openedPages: windows.networkEvidence() } : {}),
            };
            await fs.writeFile(observation.browserNetworkFile, JSON.stringify(networkEvidence, null, 2));
          } catch (error) {
            observation.auditError = safeMessage(error.message);
          }
        await observer.disposePolicyObserver();
        try {
          await endFlowPage(page, stopGuardingPages, flowWriteNet);
        } finally {
          await windows?.close();
        }
      }
    }
    const final = await readState();
    const coverage = coverageBefore && (await readCoverage());
    if (coverage) result.pageCoverage = coverageBetween(coverageBefore, coverage);
    result.sourceFingerprintAfter = final.status?.sourceFingerprint;
    result.sourceChanged = result.sourceFingerprint !== result.sourceFingerprintAfter;
    result.implementationFingerprintAfter = final.status?.implementationFingerprint;
    result.implementationChanged = result.implementationFingerprint !== result.implementationFingerprintAfter;
    Object.assign(result, expected.report());
    if (guarded.unneeded.length) result.allowancesNoLongerNeeded = guarded.unneeded;
    result.passed =
      !result.sourceChanged &&
      !result.implementationChanged &&
      result.flows.every((flow) => flow.passed) &&
      !result.unmatchedExpectedConsole?.length &&
      !result.unmatchedExpectedPageErrors?.length &&
      !(strict && guarded.unneeded.length);
  } catch (error) {
    result.error = safeMessage(error.message);
  } finally {
    // The caller's browser stays open: the run closes its own context, and with it the context's pages, storage,
    // cache, permissions and downloads. An owned browser ends its context with itself.
    await downloadsEnded?.(timeout);
    if (callerBrowser)
      await localContext?.close().catch((error) => {
        // A browser its owner closed meanwhile took the context with it.
        if (callerBrowser.isConnected()) throw error;
      });
    await ownedBrowser?.close();
    await attachedBrowser?.close();
    if (blockingProxy) await new Promise((resolve) => blockingProxy.close(resolve));
    result.report = path.join(outputDir, 'report.json');
    await fs.writeFile(result.report, JSON.stringify(result, null, 2));
  }
  return result;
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

// How long a runtime gets to name its open requests after a step has failed.
const REQUESTS_ANSWER_MS = 5000;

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
