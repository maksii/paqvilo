// Holds of an acceptance run's local navigations: a document request waits (bounded) for the script writes of the
// document it replaces, and leaves time for its own commit. Only document requests are paused (navigation-settle.mjs).
import { safeUrl } from './acceptance-evidence.mjs';
import { navigationCommitBudget } from './navigation-budget.mjs';
import { awaitWritesBeforeDocument, DOCUMENT_REQUEST_PATTERN, frameState } from './navigation-settle.mjs';

/** The response time of a CDP timing in milliseconds, or null without a complete one. */
const responseDuration = (timing) =>
  timing?.sendStart >= 0 && timing.receiveHeadersEnd >= timing.sendStart
    ? timing.receiveHeadersEnd - timing.sendStart
    : null;
const navigationKey = (method, value) => method + ' ' + new URL(value).href;

/**
 * The holds of one page. `limits` is the runner's clock ({ actionTimeout, actionDeadline, settlementDeadline }), read
 * when a request is paused and while it is held. `onHold` is called synchronously once a hold is created.
 */
export function navigationHolds({ limits, commitReserveMs, onHold }) {
  const holds = new Set();
  const budgets = new Map();
  const timings = new Map();

  // Chromium reuses the network id across redirects; all hops share the first
  // hold's budget and leave time for the action's navigation to commit.
  function budgetOf(event, now, remaining) {
    const key = navigationKey(event.request.method, event.request.url);
    const comparableMs = timings.get(key);
    const { reserveMs, policy } = navigationCommitBudget(remaining, { explicitMs: commitReserveMs, comparableMs });
    const budget = budgets.get(event.networkId) ??
      budgets.get(event.redirectedRequestId) ?? {
        deadline: now + Math.max(0, remaining - reserveMs),
        reserve: reserveMs,
        policy,
        ids: new Set(),
        key,
        responseMs: 0,
        comparableMs,
      };
    for (const id of [event.networkId, event.requestId].filter(Boolean)) {
      budget.ids.add(id);
      budgets.set(id, budget);
    }
    return budget;
  }

  function recordWait(observation, event, wait, budget, now) {
    observation.navigationWaits ??= [];
    observation.navigationWaits.push({
      navigation: safeUrl(event.request.url),
      ...wait,
      commitReserveMs: budget.reserve,
      commitReservePolicy: budget.policy,
      comparableNavigationMs: budget.comparableMs ?? null,
      // What is left of the chain's shared hold, not of the step that happens to run when this hop is
      // paused: a later hop can be paused between steps or in the next step, whose deadline is later.
      writeHoldAllowanceMs: Math.max(0, budget.deadline - now),
      actionRemainingMs: Number.isFinite(limits.actionDeadline)
        ? Math.max(0, limits.actionDeadline - Date.now())
        : null,
    });
  }

  function hold(event, { cdp, cdpRecords, frameEvents, observation }) {
    const parents = () =>
      new Map(frameEvents.filter((row) => row.parentFrameId).map((row) => [row.frameId, row.parentFrameId]));
    const now = Date.now();
    const remaining = Math.min(limits.actionTimeout, Math.max(0, limits.actionDeadline - now));
    const budget = budgetOf(event, now, remaining);
    const { deadline, reserve } = budget;
    const held = awaitWritesBeforeDocument(event.frameId, () => [...cdpRecords.values()], parents, {
      timeout: Math.max(0, deadline - Date.now()),
      deadline: () => Math.min(deadline, limits.settlementDeadline - reserve, limits.actionDeadline - reserve),
      frames: () => frameState(frameEvents),
    })
      .then((wait) => {
        if (wait) recordWait(observation, event, wait, budget, now);
      })
      .catch(() => {})
      .finally(() => cdp.send('Fetch.continueRequest', { requestId: event.requestId }).catch(() => {}));
    holds.add(held);
    void held.finally(() => holds.delete(held));
    onHold?.({ url: safeUrl(event.request.url) });
  }

  return {
    /** Starts pausing the document requests of `state.cdp`. */
    async attach(state) {
      state.cdp.on('Fetch.requestPaused', (event) => hold(event, state));
      await state.cdp.send('Fetch.enable', { patterns: [DOCUMENT_REQUEST_PATTERN] });
    },
    /** Resolves once the holds that exist now have ended. */
    released: () => Promise.allSettled(holds),
    /** A request was sent: a redirect hop adds its response time to the chain. */
    sent(event) {
      const budget = budgets.get(event.requestId);
      const duration = responseDuration(event.redirectResponse?.timing);
      if (budget && duration !== null) budget.responseMs += duration;
    },
    /** A document answered: a successful chain's response time is what a later navigation to the same URL expects. */
    answered(event) {
      const duration = event.type === 'Document' ? responseDuration(event.response.timing) : null;
      const budget = budgets.get(event.requestId);
      if (duration === null || !budget || event.response.status < 200 || event.response.status >= 300) return;
      budget.responseMs += duration;
      timings.set(budget.key, Math.max(timings.get(budget.key) ?? 0, budget.responseMs));
    },
    ended(requestId) {
      const budget = budgets.get(requestId);
      if (budget) for (const id of budget.ids) budgets.delete(id);
    },
  };
}
