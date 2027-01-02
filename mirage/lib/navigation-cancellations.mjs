// How far apart the runner receives a navigation event and the failures of the requests that the same event ended.
export const SAME_EVENT_MS = 250;
/**
 * Whether the start of a navigation ended a request: Chromium gives up the script that the parser waits for as soon as the
 * page asks for another document (`location.replace` while the page loads), long before that document commits. The old
 * page can still start and abort its own requests in the meantime.
 */
const endedByNavigationStart = ({ method, type, startedTicks, endedTicks }, navigationTicks) =>
  method === 'GET' &&
  type === 'script' &&
  startedTicks <= navigationTicks &&
  endedTicks >= navigationTicks &&
  endedTicks - navigationTicks <= SAME_EVENT_MS;

/** The last document response in each frame. A redirect or a no-content response cannot replace the document. */
export function recordDocumentResponse(responses, frame, { type, status }) {
  if (!frame || type !== 'document') return;
  if ([204, 205, 301, 302, 303, 307, 308].includes(status)) responses.delete(frame);
  else responses.set(frame, performance.now());
}

/** An inline document is available from the start. Only a network navigation needs independent response evidence. */
export const availableDocumentTicks = (responses, frame, startedTicks, protocol) =>
  ['about:', 'data:', 'blob:'].includes(protocol) ? startedTicks : responses.get(frame);

/**
 * Chromium can report the abort just before the commit. The replacement document must already have answered when
 * that happens. Both events come from Playwright, so a response observed after the failure cannot explain it.
 */
export const endedByNavigation = (record, startedTicks, responseTicks, now = performance.now()) =>
  endedByNavigationStart(record, startedTicks) ||
  (responseTicks >= startedTicks && record.endedTicks >= responseTicks && now - record.endedTicks <= SAME_EVENT_MS);

/** Browser document replacement ends its requests; this does not prove a write committed. */
export function cancelNavigationRequests(
  requests,
  pending,
  records,
  { reason, at = Date.now(), ticks = performance.now() } = {},
) {
  const cancelled = [];
  for (const request of requests) {
    const record = records.get(request);
    if (!record || record.navigationCancellation || record.finished === true) continue;
    const failure = request.failure()?.errorText;
    // Preserve completed HTTP errors and failures unrelated to navigation.
    if (record.status >= 400 || (failure && failure !== 'net::ERR_ABORTED')) continue;
    record.navigationCancellation = {
      classification: 'cancelled-by-navigation',
      reason,
      at: new Date(at).toISOString(),
    };
    // Elapsed on the runner's monotonic clock when the record carries its start (a wall clock step cannot move it);
    // `at` stays the reported timestamp.
    record.durationMs = Number.isFinite(record.startedTicks)
      ? Math.round(ticks - record.startedTicks)
      : at - record.started;
    record.finished = false;
    pending.delete(request);
    cancelled.push({
      requestKey: String(record.order),
      method: record.method,
      url: record.url,
      ...record.navigationCancellation,
    });
  }
  return cancelled;
}
