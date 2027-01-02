import { failureUrl } from './acceptance-evidence.mjs';
import { requiredArgument } from './required-argument.mjs';
import { simulatorBackgroundRequest } from './simulator-background-requests.mjs';
/** A portal page redirects its slash-less path to the trailing-slash page, so the
 * replacement read may complete under the redirected URL. */
function comparableUrl(value) {
  try {
    const url = new URL(value);
    // jQuery `cache: false` gives every send of the same read its own numeric `_` parameter.
    if (/^\d+$/.test(url.searchParams.get('_') ?? '') && url.searchParams.getAll('_').length === 1)
      url.searchParams.delete('_');
    return url.origin + url.pathname.replace(/\/$/, '') + url.search;
  } catch {
    return null;
  }
}

/**
 * The failures of `report` which a quick view proof of `observation`, the result of observeContext, explains, as the
 * lists of that result. A proof names one given-up request, by its whole address, and explains one failure. Both
 * addresses are compared in the form that evidence may show.
 */
function provenQuickViews(report, observation) {
  const lists = { quickViewReplacements: [], quickViewRemovals: [] };
  const proofs = observation.pages.flatMap((page) =>
    Object.keys(lists).flatMap((list) =>
      (page[list] ?? []).map((proof) => {
        const proven = page.failedRequests.find((request) => request.requestKey === proof.requestKey);
        return { list, proof, url: proven && failureUrl(proven.url) };
      }),
    ),
  );
  for (const [failureIndex, failure] of report.failedRequests.entries()) {
    if (failure.method !== 'GET' || failure.error !== 'net::ERR_ABORTED') continue;
    const url = failureUrl(failure.url);
    const index = proofs.findIndex((row) => row.url === url);
    if (index < 0) continue;
    const [{ list, proof }] = proofs.splice(index, 1);
    lists[list].push({ ...proof, failureIndex });
  }
  return lists;
}

// A recorder sees 200 as soon as the headers arrive, even for the request whose body the script aborts.
// observeContext proves that a distinct replacement finished. Keep the whole address of each original read.
function replacedReads(observation) {
  return observation?.pages.flatMap((page) =>
    (page.sourceCancelledReads ?? [])
      .filter(
        (proof) =>
          proof.method === 'GET' &&
          proof.replacementStatus === 200 &&
          proof.requestId &&
          proof.replacementRequestId &&
          proof.requestId !== proof.replacementRequestId,
      )
      .map((proof) => failureUrl(proof.url)),
  );
}

/** Whether a script or the browser gave up a read, of the portal's origin when the report names one. */
function isAbortedRead(failure, origin) {
  if (failure.method !== 'GET' || failure.error !== 'net::ERR_ABORTED' || !URL.canParse(failure.url)) return false;
  return !origin || new URL(failure.url).origin === new URL(origin).origin;
}

/**
 * Retain raw failures. With a context observation, require its proof for each authored reload or quick view.
 * A recorder alone keeps the original DataTables check.
 */
export function classifyNavigationObservations(
  report = requiredArgument('classifyNavigationObservations(report)', 'a navigation report'),
  pages = [],
  observation = undefined,
) {
  const used = new Set();
  const replaced = replacedReads(observation);
  const sourceSupersededReads = [];
  for (const [failureIndex, failure] of report.failedRequests.entries()) {
    if (!isAbortedRead(failure, report.origin)) continue;
    // Authored DataTables reload and polling (ajax.reload) abort the read in
    // flight from the DataTables script and issue it again.
    const index = (report.sourceAborts ?? []).findIndex(
      (abort, i) =>
        !used.has(i) &&
        abort.method === 'GET' &&
        abort.url === failure.url &&
        // Page and harness clocks observe the same read a few milliseconds apart.
        abort.at >= failure.startedAt - 250 &&
        abort.at <= failure.at + 1000 &&
        /\/datatables(?:\.min)?\.js:\d+:\d+/i.test(abort.stack ?? ''),
    );
    if (index < 0) continue;
    const abort = report.sourceAborts[index];
    const replacement = report.calls.find(
      (call) =>
        call.method === 'GET' &&
        comparableUrl(call.url) === comparableUrl(failure.url) &&
        call.status === 200 &&
        call.at >= abort.at &&
        call.at <= abort.at + 10000,
    );
    if (!replacement) continue;
    if (replaced) {
      const proof = replaced.indexOf(failureUrl(failure.url));
      if (proof < 0) continue;
      replaced.splice(proof, 1);
    }
    used.add(index);
    sourceSupersededReads.push({
      failureIndex,
      observation: abort,
      replacement,
      classification: 'observed-authored-datatables-reload',
    });
  }
  const expectedAccessDenials = report.failedResponses
    .filter((failure) => {
      if (failure.method !== 'GET' || failure.status !== 403) return false;
      return pages.some((page) => {
        const access = page.access;
        return (
          access?.allowed === false &&
          access.code === 'PAGE_ACCESS_DENIED' &&
          access.ruleIds?.length &&
          !(access.diagnostics ?? []).some((item) => item.code !== 'PAGE_ROLE_ASSOCIATIONS_UNRESOLVED') &&
          new URL(page.url, report.origin).pathname === new URL(failure.url).pathname
        );
      });
    })
    .map((failure) => ({
      ...failure,
      classification: 'exported-page-role-denial',
      access: pages.find((page) => new URL(page.url, report.origin).pathname === new URL(failure.url).pathname).access,
    }));
  // The runner blocks other origins as outside local navigation validation; a blocked read of
  // another origin loads hosted content (an embedded report, analytics) and is reported as
  // hosted, not as a failure. Blocked writes and simulator administration stay unexpected.
  const external = (value) => {
    try {
      return Boolean(report.origin) && new URL(value).origin !== new URL(report.origin).origin;
    } catch {
      return false;
    }
  };
  const blockedHosted = (request) =>
    request.method === 'GET' &&
    external(request.url) &&
    (report.blockedRequests ?? []).some(
      (blocked) => blocked.method === 'GET' && comparableUrl(blocked.url) === comparableUrl(request.url),
    );
  const hostedRequests = report.failedRequests
    .map((request, failureIndex) => ({ request, failureIndex }))
    .filter(({ request }) => blockedHosted(request))
    .map(({ request, failureIndex }) => ({ ...request, failureIndex, classification: 'hosted-external-read' }));
  const expectedDenialConsole = report.consoleErrors.filter(
    (item) =>
      /server responded with a status of 403/.test(item.message) &&
      expectedAccessDenials.some((denial) => denial.url === item.location),
  );
  const quickViews = observation ? provenQuickViews(report, observation) : {};
  const provenIndexes = new Set(Object.values(quickViews).flatMap((rows) => rows.map((row) => row.failureIndex)));
  return {
    ...quickViews,
    sourceSupersededReads,
    expectedAccessDenials,
    expectedDenialConsole,
    hostedRequests,
    unexpectedFailedRequests: report.failedRequests.filter(
      (request, index) =>
        !request.simulatorEventStream &&
        !simulatorBackgroundRequest(request.url, report.origin) &&
        !sourceSupersededReads.some((item) => item.failureIndex === index) &&
        !hostedRequests.some((item) => item.failureIndex === index) &&
        !provenIndexes.has(index),
    ),
    unexpectedBlockedRequests: (report.blockedRequests ?? []).filter(
      (blocked) => !(blocked.method === 'GET' && external(blocked.url)),
    ),
    unexpectedFailedResponses: report.failedResponses.filter(
      (failure) =>
        !expectedAccessDenials.some(
          (item) => item.url === failure.url && item.method === failure.method && item.status === failure.status,
        ),
    ),
    unexpectedConsoleErrors: report.consoleErrors.filter((item) => !expectedDenialConsole.includes(item)),
  };
}
