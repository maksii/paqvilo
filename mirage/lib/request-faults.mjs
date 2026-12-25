// Failures on request for an HTTP listener: a delay, a 503 or 500 answer, a request held without an answer and a dropped
// connection, each for the requests its rules name. A listener connects it with an adapter that names its requests and
// writes its error bodies (dataverse-faults.mjs). Delays and the hold take real time, never the simulated clock. A rule
// is chosen before the listener does anything with the request, so a failed request changes nothing.
import { createHash } from 'node:crypto';

/** How long a 'timeout' rule keeps a request open when the client does not give up first. */
const FAULT_HOLD_MS = 300000;

/** The answer of a request whose connection ended without one. */
const CLOSED = Object.freeze({ closed: true });

// A number from 0 up to 1 that depends only on the seed, the turn and what it is drawn for.
const draw = (purpose, seed, turn) =>
  createHash('sha256').update(`${purpose}:${seed}:${turn}`).digest().readUInt32BE(0) / 2 ** 32;

function delayOf({ delayMs = 0, seed = 0 }, turn) {
  if (!Array.isArray(delayMs)) return delayMs;
  const [low, high] = delayMs;
  return low + Math.floor(draw('delay', seed, turn) * (high - low + 1));
}

// Waits without keeping the process alive. False when the client, or a listener that stops, closed the connection first.
function pause(ms, res) {
  return new Promise((resolve) => {
    if (res.destroyed || res.req?.socket?.destroyed) return resolve(false);
    const closed = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      res.off('close', closed);
      resolve(true);
    }, ms);
    timer.unref();
    res.once('close', closed);
  });
}

function describe({ method, operation, table, path, share, delayMs, answer, times, applied }, index) {
  const scope = [method, operation, table, path].filter(Boolean).join(' ') || 'every request';
  const effect = [
    delayMs === undefined ? null : `delay ${[delayMs].flat().join('-')} ms`,
    answer === undefined ? null : `answer ${answer}`,
  ].filter(Boolean);
  const limits = [
    share === undefined || share === 1 ? null : `share ${share}`,
    times === undefined ? null : `${applied} of ${times} used`,
  ].filter(Boolean);
  return `rule ${index + 1} (${scope}): ${[effect.join(', then '), ...limits].join(', ')}`;
}

/**
 * The failures of one listener. `rules` is the checked list (faultRules) or a function that reads it on every request;
 * its counters start again when the list changes or on reset(). `setting` names that list, `surface` the listener, `code`
 * the finding and `clear` how to turn the rules off. `answer({ status, retryAfter, reason, requestId })` is the
 * listener's error answer for a 503 or 500.
 */
export function createRequestFaults({
  rules,
  setting,
  surface,
  code,
  clear,
  answer,
  holdMs = FAULT_HOLD_MS,
  log = () => {},
}) {
  let seen,
    counts = [];
  const current = () => {
    const list = (typeof rules === 'function' ? rules() : rules) ?? [];
    const key = JSON.stringify(list);
    if (key !== seen) {
      seen = key;
      counts = list.map(() => ({ matched: 0, applied: 0 }));
    }
    return list;
  };

  // The first rule that names the request decides it; one whose `times` are used up names nothing any more. Synchronous,
  // so parallel requests take their turns in the order the listener receives them.
  function choose({ method, path, subject }) {
    const list = current();
    if (!list.length) return null;
    const { operation = null, tables = [] } = subject?.() ?? {};
    const names = new Set(tables.map((name) => name.toLowerCase()));
    const address = path.toLowerCase();
    const index = list.findIndex(
      (rule, at) =>
        (rule.times === undefined || counts[at].applied < rule.times) &&
        (!rule.method || rule.method === method) &&
        (!rule.operation || rule.operation === operation) &&
        (!rule.table || names.has(rule.table.toLowerCase())) &&
        (!rule.path || address.startsWith(rule.path.toLowerCase())),
    );
    if (index < 0) return null;
    const rule = list[index];
    const turn = ++counts[index].matched;
    if (draw('share', rule.seed ?? 0, turn) >= (rule.share ?? 1)) return null;
    counts[index].applied += 1;
    return { rule, number: index + 1, delayMs: delayOf(rule, turn) };
  }

  async function apply({ rule, number, delayMs }, { requestId }, res) {
    if (delayMs && !(await pause(delayMs, res))) return CLOSED;
    if (rule.answer === undefined) return null;
    if (rule.answer === 'drop' || rule.answer === 'timeout') {
      if (rule.answer === 'timeout') {
        // The body is read, so the request is complete and the server's own request timeout leaves it alone.
        res.req.resume();
        await pause(holdMs, res);
      }
      res.destroy();
      // The listener's trace names the rule; a client that left first stays the one that closed.
      const message = `${setting} rule ${number} closed the connection`;
      return { ...CLOSED, error: { code: 'SimulatedFault', message, status: 499 } };
    }
    res.req.resume();
    const reason = `Simulated by ${setting} rule ${number}.`;
    return { result: answer({ status: rule.answer, retryAfter: rule.retryAfter, reason, requestId }) };
  }

  const report = () => current().map((rule, index) => ({ rule: index + 1, ...rule, ...counts[index] }));

  return {
    /**
     * Applies the rules to one request: null (or a promise of it) to serve it, { result } to answer with,
     * { closed: true, error } when the connection ended and nothing may be run or written. The request is
     * { method, path, requestId, span, subject }; subject() answers { operation, tables } and is read only with rules.
     */
    intercept(request, res) {
      const chosen = choose(request);
      if (!chosen) return null;
      const { number, delayMs } = chosen;
      // The mark of an answer a rule delayed or produced.
      res.setHeader('x-sim-fault', String(number));
      request.span?.set({ simulatedFault: number, simulatedDelayMs: delayMs });
      // A failed request has no other trace in the list of requests; a delayed one is listed with its time.
      if (chosen.rule.answer !== undefined)
        log(`${setting} rule ${number} applied: ${chosen.rule.answer}`, {
          requestId: request.requestId,
          path: request.path,
        });
      return apply({ rule: chosen.rule, number, delayMs }, request, res);
    },
    /** The rules in force, each with its number and the requests it matched and acted on. */
    report,
    /** The finding that names the rules in force; none without rules. */
    findings() {
      const active = report();
      if (!active.length) return [];
      const named = active.map(describe).join('; ');
      const message = `${surface} simulates failures (${setting}): ${named}. Clear them with ${clear}.`;
      return [{ code, severity: 'warning', message }];
    },
    /** Starts every counter again, as a changed list does. */
    reset() {
      seen = undefined;
    },
  };
}
