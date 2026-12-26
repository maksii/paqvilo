// Cancels a start with the caller's AbortSignal. Every host checks it where a startup phase begins; the cleanup of a
// failed start then closes what the phases before it opened.

/** The AbortError of a cancelled call, as Node's own functions report it. `cause` is the signal's reason. */
function abortError(cause) {
  return Object.assign(new Error('The operation was aborted.', { cause }), { name: 'AbortError', code: 'ABORT_ERR' });
}

/** Refuses a `signal` option that cannot cancel anything. `call` names the public function. */
export function assertSignal(call, signal) {
  if (signal !== undefined && !(signal instanceof AbortSignal))
    throw new TypeError(`${call} requires signal to be an AbortSignal.`);
}

/**
 * The caller's signal for the time of one start. What the start leaves running (a reload reads the sources in the same
 * phases) keeps this signal, so `release()` cuts it off from the caller's: a later abort has no effect.
 */
export function startSignal(signal) {
  if (!signal) return { signal, release() {} };
  const controller = new AbortController();
  const forward = () => controller.abort(signal.reason);
  if (signal.aborted) forward();
  else signal.addEventListener('abort', forward, { once: true });
  return { signal: controller.signal, release: () => signal.removeEventListener('abort', forward) };
}

/** Aborts with the first of the signals. A missing one is left out. */
export const firstSignal = (...signals) => AbortSignal.any(signals.filter(Boolean));

export function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal.reason);
}

/**
 * Runs `work`, and rejects with an AbortError when the signal aborted before it finished. A result that came in the
 * meantime goes to `discard`, which closes it. Whatever error the abort led to, `cause` is the caller's own reason.
 */
export async function abortable(signal, work, discard = async () => {}) {
  throwIfAborted(signal);
  let result;
  try {
    result = await work();
  } catch (error) {
    if (!signal?.aborted) throw error;
    const { cleanupErrors } = error ?? {};
    throw Object.assign(abortError(signal.reason), cleanupErrors && { cleanupErrors });
  }
  if (!signal?.aborted) return result;
  const stopped = abortError(signal.reason);
  try {
    await discard(result);
  } catch (error) {
    stopped.cleanupErrors = error?.errors ?? [error];
  }
  throw stopped;
}
