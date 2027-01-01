// The acceptance rules for a project's own Playwright script: every page of a browser context is observed as
// runAcceptance observes the page of a flow, and the script decides what the pages do.
import { failureUrl, LOOPBACK_HOSTS, safeMessage, safeUrl } from './acceptance-evidence.mjs';
import { auditText } from './audit-log.mjs';
import { expectationReport, validateExpectedConsole, validateExpectedPageErrors } from './expected-diagnostics.mjs';
import { assertKnownOptions } from './known-options.mjs';
import { createPageObserver, observedLists } from './page-observer.mjs';
import { answerBy, pageAddress, UNANSWERED, watchPages } from './page-watch.mjs';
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

// A project's script runs with real sessions, so messages pass the audit log's redaction as well.
const redacted = (value) => auditText(safeMessage(value));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
  if (!Array.isArray(value) || !value.every((item) => valid(item)))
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
    // A new window that only saved a file has no document, and so no address and no element.
    .filter(({ page }) => !page.isClosed() && page.url() !== '')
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
  'downloads',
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
    url: pageAddress(page, observer.observation),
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
  const downloads = new Set();
  let closing, final;
  const watched = watchPages(context, {
    text: redacted,
    downloads,
    admits: () => !closing,
    observe: (page) =>
      createPageObserver(page, {
        origin,
        isLive,
        observation: { ...observedLists(), resources: [] },
        text: redacted,
        expectedText: redacted,
        opened: true,
        downloads,
        ...evidence,
      }),
  });

  async function waitUntilSettled(timeout) {
    const started = Date.now();
    const deadline = started + timeout;
    for (;;) {
      const before = watched.activity();
      await answerBy(watched.attached(), deadline);
      const quiet = await Promise.all(watched.open().map(({ observer }) => observer.quiet(deadline)));
      const busy = await visibleBusy(watched.open(), busySelectors, deadline);
      const pending = watched.all().flatMap(({ observer }) => observer.activePending());
      // Work that started while another page or a busy element was awaited is waited for too.
      const settled =
        quiet.every(Boolean) &&
        ![busy, pending].some((list) => list.length) &&
        !watched.arriving() &&
        watched.activity() === before;
      // A page that is not quiet used up the time, also where the clock of the process is still behind its timers. Another
      // round would find the deadline passed and ask the page no more.
      if (settled || closing || quiet.includes(false) || Date.now() >= deadline)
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
    await observer.responsesRead(deadline);
    const target = { ...observer.observation };
    const rules = { ...expected, allowedHttpStatuses, pageReloads };
    return pageReport(entry, target, await observer.classify(target, rules), settings);
  }

  async function report() {
    const deadline = Date.now() + DEFAULT_TIMEOUT_MS;
    const unattached = (await answerBy(watched.attached(), deadline)).late;
    const expected = expectations(settings.expected);
    // The pages with open requests are asked at the same time: those that do not answer are waited for once, together.
    const asked = isLive ? [] : watched.all().filter(({ observer }) => observer.active().length);
    await Promise.all(asked.map(({ observer }) => observer.reconcilePending(deadline)));
    const pages = [];
    // One page after the other: the expected entries count their matches across the pages.
    for (const entry of watched.all()) pages.push(await reportPage(entry, expected, deadline));
    const summary = {
      busy: await visibleBusy(watched.open(), busySelectors, 0),
      ...expectationReport(expected.expectedConsole, expected.expectedPageErrors),
      observationErrors: [...watched.errors(), ...watched.unreported(), ...(unattached ? [UNANSWERED] : [])],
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
    let ended, left;
    try {
      ended = await report();
    } finally {
      left = await watched.stop();
    }
    if (left.length) {
      ended.passed = false;
      ended.observationErrors = [...new Set([...ended.observationErrors, ...left])];
      ended.failures = [...new Set([...ended.failures, 'observationErrors'])];
    }
    final = ended;
  }

  /** The error of a page that is not fully observed after the time an attachment may take. */
  const attachmentError = async () =>
    (await answerBy(watched.attached(), Date.now() + DEFAULT_TIMEOUT_MS)).late ? UNANSWERED : null;

  const unobserved = (await attachmentError()) ?? watched.errors()[0];
  if (unobserved) {
    closing = watched.stop();
    await closing;
    throw new Error(`${CALL} could not observe the open pages: ${unobserved}`);
  }
  return {
    /** Resolves once every page opened so far is fully observed. Await it after opening a page, before driving it. */
    async ready() {
      const error = await attachmentError();
      if (error) throw new Error(`${CALL}: ${error}`);
    },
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
    /**
     * Stops the observation. It can be called again, and after the context was closed. It ends in bounded time: a page
     * that does not answer keeps its page scripts and is one of the observationErrors.
     */
    close: () => (closing ??= stop()),
  };
}
