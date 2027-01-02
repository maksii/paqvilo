// The acceptance rules for a project's own Playwright script: every page of a browser context is observed as
// runAcceptance observes the page of a flow, and the script decides what the pages do.
import { failureUrl, LOOPBACK_HOSTS, safeMessage, safeUrl } from './acceptance-evidence.mjs';
import { auditText } from './audit-log.mjs';
import { correctionsStamp } from './corrections-report.mjs';
import {
  applyCorrectedBy,
  expectationReport,
  validateExpectedConsole,
  validateExpectedPageErrors,
} from './expected-diagnostics.mjs';
import { assertKnownOptions, REMOVED_ACCEPTANCE_OPTIONS } from './known-options.mjs';
import { requestReport } from './open-requests.mjs';
import { createPageObserver, observedLists } from './page-observer.mjs';
import { answerBy, CLEANUP_MS, pageAddress, UNANSWERED, watchPages } from './page-watch.mjs';
import { requiredArgument } from './required-argument.mjs';
import { applySourceGuards, checkSourceRoots } from './source-guard.mjs';

const CALL = 'observeContext(context, options)';
const OPTIONS = [
  'origin',
  'expectedConsole',
  'expectedPageErrors',
  'busySelectors',
  'allowedHttpStatuses',
  'sourceRoots',
  'strict',
];
// Of settle(), and of a whole result() or close().
const DEFAULT_TIMEOUT_MS = 15_000;
// The time a check of the busy selectors gets when nothing else limits it, and the most a wait keeps for its last one.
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
  assertKnownOptions(CALL, options, OPTIONS, REMOVED_ACCEPTANCE_OPTIONS);
  const url = portalOrigin(options.origin);
  const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '';
  const { strict = false } = options;
  if (typeof strict !== 'boolean') throw new TypeError(`${CALL}: strict must be true or false.`);
  // The caller's entries are copied: changing them later does not change the observation.
  const expected = structuredClone({
    expectedConsole: options.expectedConsole ?? [],
    expectedPageErrors: options.expectedPageErrors ?? [],
  });
  expectations(expected);
  return {
    guarded: checkSourceRoots(expected, options.sourceRoots),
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
    sourceRoots: options.sourceRoots,
    strict,
  };
}

/** Reads of the local runtime that explain an abandoned request. Nothing they return is kept, and a failure explains nothing. */
function runtimeEvidence(context, origin) {
  // Nothing is asked or awaited after `deadline`, where the wait that needs the answer ends.
  const read = async (path, { headers, deadline = Infinity } = {}) => {
    const left = Math.min(DEFAULT_TIMEOUT_MS, deadline - Date.now());
    if (left <= 0) return null;
    try {
      const response = await fetch(new URL(path, origin), {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(Math.ceil(left)),
      });
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  };
  return {
    readAudit: (deadline) => read('/__sim/api/audit/export', { deadline }),
    /** The open and the last finished portal requests of the runtime; null when it does not say. */
    requests: async (deadline) => requestReport(await read('/__sim/api/requests', { deadline })),
    /** The switch and the applied ids of the runtime's local corrections; null when it does not say. */
    async corrections(deadline) {
      const state = await read('/__sim/api/state?summary=1', { deadline });
      return state?.status?.corrections ? correctionsStamp(state.status.corrections) : null;
    },
    /** The visitor this context is signed in as. The context's own cookies are sent, and none is changed. */
    async currentIdentity(deadline = Infinity) {
      const asked = context.cookies(origin).catch(() => []);
      const { value: cookies } = await answerBy(asked, Math.min(deadline, Date.now() + DEFAULT_TIMEOUT_MS));
      if (!cookies) return undefined;
      const headers = { cookie: cookies.map(({ name, value }) => `${name}=${value}`).join('; ') };
      const session = await read('/__sim/api/session', { headers, deadline });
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

async function visibleBusy(entries, selectors, until) {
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
  'quickViewRemovals',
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
const STRICT_LISTS = [['allowancesNoLongerNeeded', 'allowancesNoLongerNeeded']];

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
  let unneeded = [];
  // Without a guard nothing is awaited here: a page that opens right after the call is observed too.
  if (settings.guarded)
    ({ active: settings.expected, unneeded } = await applySourceGuards(settings.expected, settings.sourceRoots));
  const browserName = context.browser?.()?.browserType?.().name();
  if (browserName && browserName !== 'chromium')
    throw new Error(`${CALL} needs a Chromium browser; this context belongs to ${browserName}.`);

  const { origin, isLive, busySelectors, allowedHttpStatuses } = settings;
  const { corrections: readCorrections, requests: readRequests, ...evidence } = runtimeEvidence(context, origin);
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
    // No time to wait asks for one reading, which still needs an answer.
    const until = timeout > 0 ? deadline : started + BUSY_CHECK_MS;
    const look = () => visibleBusy(watched.open(), busySelectors, until);
    const stillOpen = () => watched.all().flatMap(({ observer }) => observer.activePending());
    const runtimeRequests = async () => (!isLive && stillOpen().length ? readRequests(until) : null);
    /** The reading that is reported when the time runs out: it starts while there is time left for its answer. */
    const lastLook = () => {
      let timer;
      const startsAt = deadline - Math.min(BUSY_CHECK_MS, timeout / 2);
      const answer = new Promise((resolve) => {
        timer = setTimeout(() => resolve(Promise.all([look(), runtimeRequests()])), Math.max(0, startsAt - Date.now()));
      });
      return { answer, cancel: () => clearTimeout(timer) };
    };
    for (;;) {
      const before = watched.activity();
      await answerBy(watched.attached(), deadline);
      const last = lastLook();
      const quiet = await Promise.all(watched.open().map(({ observer }) => observer.quiet(deadline)));
      const inTime = Date.now() < deadline && !quiet.includes(false);
      if (inTime) last.cancel();
      const [busy, requests] = inTime ? [await look()] : await last.answer;
      const pending = stillOpen();
      // Work that started while another page or a busy element was awaited is waited for too.
      const settled =
        // At the limit the last reading of the busy selectors is older than the end of the requests.
        (inTime || !timeout) &&
        quiet.every(Boolean) &&
        ![busy, pending].some((list) => list.length) &&
        !watched.arriving() &&
        watched.activity() === before;
      // A page that is not quiet used up the time, also where the clock of the process is still behind its timers. Another
      // round would find the deadline passed and ask the page no more.
      if (settled || closing || quiet.includes(false) || Date.now() + POLL_MS >= deadline)
        return {
          settled,
          waitedMs: Date.now() - started,
          pendingRequests: pending.map(({ method, url, type, elapsedMs }) => ({ method, url, type, elapsedMs })),
          busy,
          ...(pending.length && requests ? { runtimeRequests: requests } : {}),
        };
      await sleep(POLL_MS);
    }
  }

  async function reportPage(entry, expected, deadline) {
    const { observer } = entry;
    await observer.responsesRead(deadline);
    const target = { ...observer.observation };
    const rules = { ...expected, allowedHttpStatuses, deadline };
    return pageReport(entry, target, await observer.classify(target, rules), settings);
  }

  /**
   * The report as of now. Everything it asks the pages and the runtime ends at `limit`. `judged` receives the observed
   * pages in the order of its `pages`.
   */
  async function report({ limit, judged = [] }) {
    // The busy elements are read last, also after something else did not answer.
    const deadline = limit - BUSY_CHECK_MS;
    const unattached = (await answerBy(watched.attached(), deadline)).late;
    // The pages with open requests are asked at the same time: those that do not answer are waited for once, together.
    const asked = isLive ? [] : watched.all().filter(({ observer }) => observer.active().length);
    const [corrections] = await Promise.all([
      // The hosted site has no local corrections.
      isLive ? null : readCorrections(deadline),
      ...asked.map(({ observer }) => observer.reconcilePending(deadline)),
    ]);
    const { active, corrected } = applyCorrectedBy(settings.expected, corrections?.applied);
    const expected = expectations(active);
    const pages = [];
    // One page after the other: the expected entries count their matches across the pages.
    for (const entry of watched.all()) {
      judged.push(entry);
      pages.push(await reportPage(entry, expected, deadline));
    }
    const summary = {
      busy: await visibleBusy(watched.open(), busySelectors, Math.min(Date.now() + BUSY_CHECK_MS, limit)),
      ...expectationReport(expected.expectedConsole, expected.expectedPageErrors),
      ...(unneeded.length ? { allowancesNoLongerNeeded: unneeded } : {}),
      ...(corrected.length ? { allowancesCorrected: corrected } : {}),
      ...(corrections ? { corrections } : {}),
      observationErrors: [...watched.errors(), ...watched.unreported(), ...(unattached ? [UNANSWERED] : [])],
    };
    const failures = [
      // A report about no page must not pass as a clean one. A page that stayed empty shows nothing of the portal.
      ...(judged.some(({ observer }) => observer.showedDocument()) ? [] : ['pages']),
      ...new Set(pages.flatMap((page) => page.failures)),
      ...[...FAILING_LISTS, ...(settings.strict ? STRICT_LISTS : [])]
        .filter(([list]) => summary[list]?.length)
        .map(([, name]) => name),
    ];
    // A copy: the lists of the open pages keep growing, and records carry unlisted proof data.
    return structuredClone({ passed: !failures.length, origin, failures, pages, ...summary });
  }

  async function stop() {
    const judged = [];
    const limit = Date.now() + DEFAULT_TIMEOUT_MS;
    const [ended] = await Promise.allSettled([report({ limit: limit - CLEANUP_MS, judged })]);
    // A page loses its own listeners before its scripts and browser session are removed. A crash on any
    // judged page still counts until all the pages have finished that cleanup.
    const crashed = new Set();
    const onCrash = (page) => crashed.add(page);
    for (const { page } of judged) page.on('crash', onCrash);
    const left = await watched.stop(limit).finally(() => {
      for (const { page } of judged) page.off('crash', onCrash);
    });
    if (ended.status === 'rejected') {
      if (!left.length) throw ended.reason;
      // Without a report the rejection is all the caller gets, so it names the pages too.
      throw new Error(
        `${CALL}: the final report failed (${redacted(String(ended.reason?.message))}). ${left.join(' ')}`,
        {
          cause: ended.reason,
        },
      );
    }
    const { value } = ended;
    const fail = (target, name) => (target.failures = [...new Set([...target.failures, name])]);
    // A page can crash after its part of the report was made.
    for (const [index, { page, observer }] of judged.entries())
      if ((observer.crashed() || crashed.has(page)) && !value.pages[index].crashed) {
        value.pages[index].crashed = true;
        fail(value.pages[index], 'crashed');
        fail(value, 'crashed');
      }
    if (left.length) {
      value.observationErrors = [...new Set([...value.observationErrors, ...left])];
      fail(value, 'observationErrors');
    }
    value.passed = !value.failures.length;
    final = value;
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
    /**
     * The report as of now; after close(), the final one. Only the final one holds what went wrong while the observation
     * ended, so a verdict is read after close(). It does not wait for open requests. What does not answer, pages and
     * runtime together, is waited for no longer than DEFAULT_TIMEOUT_MS.
     */
    async result() {
      if (closing) await closing;
      return final ?? report({ limit: Date.now() + DEFAULT_TIMEOUT_MS });
    },
    /**
     * Stops the observation. It can be called again, and after the context was closed. The final report and the
     * cleanup end within DEFAULT_TIMEOUT_MS together: a page that does not answer keeps its page scripts and is one of
     * the observationErrors, and so is one that refuses. It rejects, as result() does then, only when the final report
     * cannot be made.
     */
    close: () => (closing ??= stop()),
  };
}
