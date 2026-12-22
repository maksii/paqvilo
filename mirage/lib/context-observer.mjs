// The acceptance rules for a project's own Playwright script: every page of a browser context is observed as
// runAcceptance observes the page of a flow, and the script decides what the pages do.
import { failureUrl, LOOPBACK_HOSTS, safeMessage, safeUrl } from './acceptance-evidence.mjs';
import { auditText } from './audit-log.mjs';
import { expectationReport, validateExpectedConsole, validateExpectedPageErrors } from './expected-diagnostics.mjs';
import { assertKnownOptions } from './known-options.mjs';
import { createPageObserver, observedLists } from './page-observer.mjs';
import { requiredArgument } from './required-argument.mjs';

const CALL = 'observeContext(context, options)';
const OPTIONS = [
  'origin',
  'expectedConsole',
  'expectedPageErrors',
  'busySelectors',
  'allowedHttpStatuses',
  'allowQuickViewReloads',
];
const DEFAULT_TIMEOUT_MS = 15_000;
// The least time one check of a busy selector gets.
const BUSY_CHECK_MS = 1000;
const POLL_MS = 50;
// The context reports the requests of a new window before it reports the window's page.
const MAX_EARLY_EVENTS = 1000;
const LOST_EVENTS = 'Requests of a new window were not observed: it sent too many before it was reported.';
const unreported = (count) =>
  `Requests of a new window were not observed: ${count} request${count === 1 ? ' belongs' : 's belong'} to a window ` +
  'that was not reported as a page.';
const REQUEST_EVENTS = ['request', 'response', 'requestfinished', 'requestfailed'];

// A project's script runs with real sessions, so messages pass the audit log's redaction as well.
const redacted = (value) => auditText(safeMessage(value));
const pageOf = (request) => {
  try {
    return request.frame().page();
  } catch {
    return null;
  }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves with { value } of `promise`, or with { late: true } when `deadline` comes first. */
async function answerBy(promise, deadline) {
  let timer;
  try {
    return await Promise.race([
      promise.then((value) => ({ value })),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ late: true }), Math.max(0, deadline - Date.now()));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function portalOrigin(origin) {
  if (origin === undefined) requiredArgument(CALL, 'options.origin');
  // The error of the URL parser would repeat the value, which can hold credentials.
  if (!URL.canParse(origin)) throw new TypeError(`${CALL} requires options.origin to be an HTTP(S) origin.`);
  const url = new URL(origin);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new TypeError(`${CALL} requires options.origin to be an HTTP(S) origin without credentials.`);
  return url;
}

function listOf(name, value, valid, what) {
  if (!Array.isArray(value) || !value.every(valid))
    throw new TypeError(`${CALL}: ${name} must be an array of ${what}.`);
  return [...value];
}

/** The expectations of one report: their match counts start at zero, so a report can be asked for again. */
function expectations({ expectedConsole = [], expectedPageErrors = [] }) {
  const pageErrors = validateExpectedPageErrors(expectedPageErrors);
  const flow = pageErrors.find((entry) => entry.flow !== undefined);
  if (flow) throw new TypeError(`${CALL}: expected page error ${flow.id} names a flow; only runAcceptance has flows.`);
  return {
    expectedConsole: validateExpectedConsole(expectedConsole, { text: redacted }),
    expectedPageErrors: pageErrors,
  };
}

function validateOptions(options) {
  assertKnownOptions(CALL, options, OPTIONS);
  const url = portalOrigin(options.origin);
  const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '';
  const { allowQuickViewReloads = false } = options;
  if (typeof allowQuickViewReloads !== 'boolean')
    throw new TypeError(`${CALL}: allowQuickViewReloads must be true or false.`);
  // The caller's entries are copied: changing them later does not change the observation.
  const expected = structuredClone({
    expectedConsole: options.expectedConsole,
    expectedPageErrors: options.expectedPageErrors,
  });
  expectations(expected);
  return {
    origin: url.origin,
    isLive: !LOOPBACK_HOSTS.includes(url.hostname),
    expected,
    busySelectors: listOf('busySelectors', options.busySelectors ?? [], nonEmpty, 'selectors'),
    allowedHttpStatuses: listOf(
      'allowedHttpStatuses',
      options.allowedHttpStatuses ?? [],
      Number.isInteger,
      'HTTP statuses',
    ),
    allowQuickViewReloads,
  };
}

/** Reads of the local runtime that explain an abandoned request. Nothing they return is kept, and a failure explains nothing. */
function runtimeEvidence(context, origin) {
  const read = async (path, headers) => {
    try {
      const response = await fetch(new URL(path, origin), {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  };
  return {
    readAudit: () => read('/__sim/api/audit/export'),
    /** The visitor this context is signed in as. The context's own cookies are sent, and none is changed. */
    async currentIdentity() {
      const cookies = await context.cookies(origin).catch(() => []);
      const session = await read('/__sim/api/session', {
        cookie: cookies.map(({ name, value }) => `${name}=${value}`).join('; '),
      });
      return session ? { contactId: session.contactId, roles: session.roles } : undefined;
    },
  };
}

// ---- busy selectors

/** The elements of one frame that match a busy selector and are visible, or the reason they could not be counted. */
async function busyIn(page, frame, selector, deadline) {
  const where = { page: safeUrl(page.url()), frame: safeUrl(frame.url()), selector };
  try {
    const answer = await answerBy(frame.locator(selector).locator('visible=true').count(), deadline);
    if (answer.late) return { ...where, error: 'The page did not answer.' };
    return answer.value ? { ...where, visible: answer.value } : null;
  } catch (error) {
    // A frame that is gone shows nothing. A selector the browser refuses must not pass as "not visible".
    return page.isClosed() || frame.isDetached() ? null : { ...where, error: redacted(error.message) };
  }
}

async function visibleBusy(entries, selectors, deadline) {
  const until = Math.max(deadline, Date.now() + BUSY_CHECK_MS);
  const checks = entries
    .filter(({ page }) => !page.isClosed())
    .flatMap(({ page }) =>
      page.frames().flatMap((frame) => selectors.map((selector) => busyIn(page, frame, selector, until))),
    );
  return (await Promise.all(checks)).filter(Boolean);
}

// ---- report

/** Request paths in proofs carry query values, which a report holds redacted. */
function shownPath(value, { origin, isLive }) {
  const shown = failureUrl(new URL(value, origin).href, { isLive });
  return shown.startsWith(origin + '/') ? shown.slice(origin.length) : shown;
}

const OPTIONAL_LISTS = [
  'expectedConsole',
  'expectedPageErrors',
  'navigationCancelledRequests',
  'noContentNavigations',
  'quickViewReplacements',
];
// The named lists only: an observation also holds the raw records its proofs need.
function pageReport({ page, observer }, target, { failures, requests, responses }, settings) {
  const pendingRequests = observer.activePending().map(({ navigationObservation: _proof, ...record }) => record);
  const shown = (proof, ...paths) => ({
    ...proof,
    ...Object.fromEntries(paths.filter((name) => proof[name]).map((name) => [name, shownPath(proof[name], settings)])),
  });
  return {
    url: safeUrl(page.url()),
    closed: page.isClosed(),
    crashed: observer.crashed(),
    failures: pendingRequests.length ? [...failures, 'pendingRequests'] : failures,
    ...Object.fromEntries(Object.keys(observedLists()).map((name) => [name, target[name]])),
    unexpectedPageErrors: target.unexpectedPageErrors,
    unexpectedConsoleErrors: target.unexpectedConsoleErrors,
    unexpectedRequests: requests,
    unexpectedResponses: responses,
    pendingRequests,
    duplicateNetworkConsole: target.duplicateNetworkConsole,
    sourceCancelledReads: target.sourceCancelledReads,
    supersededReads: (target.supersededReads ?? []).map((proof) => shown(proof, 'path', 'replacementDocument')),
    browserRequestConsole: (target.browserRequestConsole ?? []).map((row) => shown(row, 'path')),
    ...Object.fromEntries(OPTIONAL_LISTS.map((name) => [name, target[name] ?? []])),
  };
}

const FAILING_LISTS = [
  ['busy', 'busySelectors'],
  ['unmatchedExpectedConsole', 'unmatchedExpectedConsole'],
  ['unmatchedExpectedPageErrors', 'unmatchedExpectedPageErrors'],
  ['observationErrors', 'observationErrors'],
];

/**
 * Observes every page of a project-owned Chromium `context`, now open or opened later, under the pass rules of
 * runAcceptance, without intercepting a request or driving a page.
 *
 * Attach it before the pages are driven. `settle()` waits for requests and busy selectors, `result()` reports, and
 * `close()` stops the observation and removes its listeners, page scripts and CDP sessions. The context stays open.
 */
export async function observeContext(
  context = requiredArgument(CALL, 'a Playwright browser context'),
  options = requiredArgument(CALL, 'an options object with origin'),
) {
  if (typeof context?.pages !== 'function' || typeof context.newCDPSession !== 'function')
    requiredArgument(CALL, 'a Playwright browser context');
  const settings = validateOptions(options);
  const browserName = context.browser?.()?.browserType?.().name();
  if (browserName && browserName !== 'chromium')
    throw new Error(`${CALL} needs a Chromium browser; this context belongs to ${browserName}.`);

  const { origin, isLive, busySelectors, allowedHttpStatuses, allowQuickViewReloads: pageReloads } = settings;
  const evidence = runtimeEvidence(context, origin);
  const entries = new Map();
  const attaching = new Set();
  const observationErrors = [];
  const listeners = [];
  let early = [];
  let closing, final;

  const attach = (page) => {
    if (closing || entries.has(page)) return;
    const observer = createPageObserver(page, {
      origin,
      isLive,
      observation: { ...observedLists(), resources: [] },
      text: redacted,
      expectedText: redacted,
      opened: true,
      ...evidence,
    });
    entries.set(page, { page, observer });
    const mine = early.filter(({ request }) => pageOf(request) === page);
    early = early.filter((event) => !mine.includes(event));
    for (const { event, value } of mine) observer.replay(event, value);
    const attached = observer
      .attach()
      // A window that closed at once is still judged by the events it sent; without its browser evidence nothing is excused.
      .catch((error) => {
        if (!page.isClosed()) observationErrors.push(redacted(error.message));
      })
      .finally(() => attaching.delete(attached));
    attaching.add(attached);
  };
  const on = (event, handler) => {
    context.on(event, handler);
    listeners.push([event, handler]);
  };
  for (const event of REQUEST_EVENTS)
    on(event, (value) => {
      const request = event === 'response' ? value.request() : value;
      if (request.serviceWorker?.() || entries.has(pageOf(request))) return;
      if (early.length < MAX_EARLY_EVENTS) early.push({ event, value, request });
      else if (!observationErrors.includes(LOST_EVENTS)) observationErrors.push(LOST_EVENTS);
    });
  on('page', attach);
  for (const page of context.pages()) attach(page);

  const all = () => [...entries.values()];
  // A closed or crashed page answers nothing any more.
  const open = () => all().filter(({ page, observer }) => !page.isClosed() && !observer.crashed());
  const attachedPages = async () => {
    while (attaching.size) await Promise.all(attaching);
  };
  const activity = () =>
    entries.size + early.length + all().reduce((sum, { observer }) => sum + observer.activity(), 0);

  async function waitUntilSettled(timeout) {
    const started = Date.now();
    const deadline = started + timeout;
    for (;;) {
      const before = activity();
      await answerBy(attachedPages(), deadline);
      const quiet = await Promise.all(open().map(({ observer }) => observer.quiet(deadline)));
      const busy = await visibleBusy(open(), busySelectors, deadline);
      const pending = all().flatMap(({ observer }) => observer.activePending());
      // Work that started while another page or a busy element was awaited is waited for too.
      const settled =
        quiet.every(Boolean) &&
        ![busy, pending, early].some((list) => list.length) &&
        !attaching.size &&
        activity() === before;
      if (settled || closing || Date.now() >= deadline)
        return {
          settled,
          waitedMs: Date.now() - started,
          pendingRequests: pending.map(({ method, url, type, elapsedMs }) => ({ method, url, type, elapsedMs })),
          busy,
        };
      await sleep(POLL_MS);
    }
  }

  async function reportPage(entry, expected, deadline) {
    const { observer } = entry;
    if (!isLive && observer.active().length) await observer.reconcilePending();
    await answerBy(observer.responsesRead(), deadline);
    const target = { ...observer.observation };
    const rules = { ...expected, allowedHttpStatuses, pageReloads };
    return pageReport(entry, target, await observer.classify(target, rules), settings);
  }

  async function report() {
    const deadline = Date.now() + DEFAULT_TIMEOUT_MS;
    const unattached = (await answerBy(attachedPages(), deadline)).late;
    const expected = expectations(settings.expected);
    const pages = [];
    // One page after the other: the expected entries count their matches across the pages.
    for (const entry of all()) pages.push(await reportPage(entry, expected, deadline));
    const summary = {
      busy: await visibleBusy(open(), busySelectors, 0),
      ...expectationReport(expected.expectedConsole, expected.expectedPageErrors),
      observationErrors: [
        ...observationErrors,
        ...(early.length ? [unreported(new Set(early.map(({ request }) => request)).size)] : []),
        ...(unattached ? ['A page could not be observed: the browser did not answer.'] : []),
      ],
    };
    const failures = [
      // A report about no page must not pass as a clean one.
      ...(pages.length ? [] : ['pages']),
      ...new Set(pages.flatMap((page) => page.failures)),
      ...FAILING_LISTS.filter(([list]) => summary[list]?.length).map(([, name]) => name),
    ];
    // A copy: the lists of the open pages keep growing, and records carry unlisted proof data.
    return structuredClone({ passed: !failures.length, origin, failures, pages, ...summary });
  }

  async function stop() {
    try {
      final = await report();
    } finally {
      for (const [event, handler] of listeners) context.off(event, handler);
      early = [];
      await Promise.allSettled(all().map(({ observer }) => observer.detach()));
      // An attachment that was still running has added its own listeners and session meanwhile.
      if (attaching.size) {
        await attachedPages();
        await Promise.allSettled(all().map(({ observer }) => observer.detach()));
      }
    }
  }

  await attachedPages();
  if (observationErrors.length) {
    closing = stop();
    await closing.catch(() => {});
    throw new Error(`${CALL} could not observe the open pages: ${observationErrors[0]}`);
  }
  return {
    /** Resolves once every page opened so far is fully observed. Await it after opening a page, before driving it. */
    ready: attachedPages,
    /** Waits until no request is open and no busy selector is visible; `settled` is false when `timeout` came first. */
    async settle(settleOptions) {
      assertKnownOptions('settle(options)', settleOptions, ['timeout']);
      const { timeout = DEFAULT_TIMEOUT_MS } = settleOptions ?? {};
      if (!Number.isFinite(timeout) || timeout < 0)
        throw new TypeError('settle(options): timeout must be a finite number of milliseconds, 0 or more.');
      if (closing) throw new Error('The context observation is closed.');
      return waitUntilSettled(timeout);
    },
    /** The report as of now; after close(), the report as of closing. It does not wait for open requests. */
    async result() {
      if (closing) await closing;
      return final ?? report();
    },
    /** Stops the observation. It can be called again, and after the context was closed. */
    close: () => (closing ??= stop()),
  };
}
