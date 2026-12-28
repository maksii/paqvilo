// Largest delay that setTimeout honours; a longer guard would fire at once.
const MAX_GUARD_MS = 2_147_483_647;
export const GUARD_TIMEOUT_CODE = 'PAQVILO_GUARD_TIMEOUT';

// An override is checked where it is read, so a bad value is reported before any browser starts.
export function guardDuration(value, fallback, name) {
  const ms = value ?? fallback;
  if (!Number.isFinite(ms) || ms <= 0) throw new Error(`${name} must be a positive number of milliseconds.`);
  return Math.min(ms, MAX_GUARD_MS);
}

function guardTimeoutError() {
  return Object.assign(new Error('browser operation timed out'), { code: GUARD_TIMEOUT_CODE });
}

export async function bounded(promise, ms, signal) {
  let timer;
  let onAbort;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        if (ms != null) timer = setTimeout(() => reject(guardTimeoutError()), ms);
        onAbort = () => reject(new Error('browser operation stopped'));
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}
