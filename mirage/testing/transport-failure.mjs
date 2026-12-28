// One naming of a failed request to a local runtime, for connectRuntime and the session helpers: what happened and
// where, instead of a bare "fetch failed".

// Socket failures after the runtime accepted the connection, and failures to connect at all (undici, Node and
// Playwright codes).
export const CONNECTION_LOST = new Set(['UND_ERR_SOCKET', 'UND_ERR_CLOSED', 'ECONNRESET', 'EPIPE', 'ECONNABORTED']);
const NOT_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EADDRNOTAVAIL', 'EHOSTUNREACH', 'ENETUNREACH']);

// fetch reports the network as a TypeError; one without a cause and with another message is a malformed request.
const networkError = (error) =>
  error instanceof TypeError && (error.cause !== undefined || ['fetch failed', 'terminated'].includes(error.message));
const lost = (error) =>
  error?.message === 'terminated' || CONNECTION_LOST.has(error?.code) || CONNECTION_LOST.has(error?.cause?.code);

const named = (code, message, cause) => Object.assign(new Error(message, { cause }), { code });

/**
 * The error to throw for a request to the runtime at origin that failed with `error`. `deadline` is the client's own
 * timeout signal; an abort by one of the caller's `signals` stays the caller's error. `reading` says the response had
 * started. An error that is not about the transport is returned unchanged.
 */
export function runtimeFailure(
  error,
  { origin, givenOrigin = true, deadline, timeoutMs, signals = [], reading = false },
) {
  if (signals.some((signal) => signal?.aborted)) return error;
  if (deadline?.aborted || error?.name === 'TimeoutError') {
    const limit = deadline ? ` within ${timeoutMs} ms. Increase timeoutMs (0 sets no client deadline).` : ' in time.';
    const timedOut = named('RuntimeTimeout', `The Mirage runtime at ${origin} did not answer${limit}`, error);
    // Callers that already tell a deadline by its name (TimeoutError) keep doing so.
    return Object.assign(timedOut, { name: error?.name ?? 'TimeoutError' });
  }
  const socket = CONNECTION_LOST.has(error?.code) || NOT_CONNECTED.has(error?.code);
  if (!socket && !networkError(error)) return error;
  if (reading || lost(error))
    return named(
      'RuntimeConnectionLost',
      `The Mirage runtime at ${origin} closed the connection before the response completed.`,
      error,
    );
  return named(
    'RuntimeUnreachable',
    givenOrigin
      ? `No Mirage runtime answers at ${origin}, the given origin; start the runtime there or give the origin of a running one.`
      : `No Mirage runtime answers at ${origin}; start one or pass --origin.`,
    error,
  );
}
