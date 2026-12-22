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

/** Aborts with the first of the signals. A missing one is left out. */
export const firstSignal = (...signals) => AbortSignal.any(signals.filter(Boolean));

export function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal.reason);
}

/**
 * Runs `work`, and rejects with an AbortError when the signal aborted before it finished. A result that came in the
 * meantime goes to `discard`, which closes it. An error that the abort caused, or that hid it, becomes the `cause`.
 */
export async function abortable(signal, work, discard = () => {}) {
  throwIfAborted(signal);
  let result;
  try {
    result = await work();
  } catch (error) {
    if (!signal?.aborted || error?.name === 'AbortError') throw error;
    const { cleanupErrors } = error ?? {};
    throw Object.assign(abortError(error), cleanupErrors && { cleanupErrors });
  }
  if (signal?.aborted) await discard(result);
  throwIfAborted(signal);
  return result;
}
