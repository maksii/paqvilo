// Ctrl+C, Ctrl+Break and a closed window reach the wrapper and its child together on Windows, so the wrapper must not
// kill the child. It stays until the child has ended: the child would end with it.
const WINDOWS_KEEP_ALIVE_SIGNALS = ['SIGINT', 'SIGBREAK', 'SIGHUP'];
// On POSIX a terminal sends these to the child's process group as well, while a script reaches the wrapper alone. The
// child therefore gets a moment to end by itself; the signal is then forwarded once to a child that still runs.
const POSIX_TERMINAL_SIGNALS = ['SIGINT', 'SIGHUP'];
const POSIX_FORWARDED_SIGNALS = ['SIGTERM'];
const TERMINAL_SIGNAL_GRACE_MS = 1000;

const afterDelay = (callback, ms) => {
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
};

function keepAliveListeners(signals) {
  // The child receives the same console interrupt, runs its own cleanup and exits; the wrapper exits with its code.
  const ignoreSignal = () => {};
  return signals.map((signal) => [signal, ignoreSignal]);
}

export function forwardTerminationSignals(
  child,
  { platform = process.platform, source = process, schedule = afterDelay } = {},
) {
  // At most one forwarded copy of each terminal signal: wrappers can be nested, and every further copy would count as
  // another Ctrl+C of the user.
  const pending = new Map();
  const forwardLater = (signal) => () => {
    if (!pending.has(signal))
      pending.set(
        signal,
        schedule(() => child.kill(signal), TERMINAL_SIGNAL_GRACE_MS),
      );
  };
  const listeners =
    platform === 'win32'
      ? keepAliveListeners(WINDOWS_KEEP_ALIVE_SIGNALS)
      : [
          ...POSIX_TERMINAL_SIGNALS.map((signal) => [signal, forwardLater(signal)]),
          ...POSIX_FORWARDED_SIGNALS.map((signal) => [signal, () => child.kill(signal)]),
        ];
  for (const [signal, listener] of listeners) source.on(signal, listener);
  return () => {
    for (const [signal, listener] of listeners) source.off(signal, listener);
    for (const cancel of pending.values()) cancel();
  };
}

const SIGNAL_EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143, SIGBREAK: 149 };

/** The exit status of a process that ended with `code`, or else by `signal` (130 for SIGINT, 143 for SIGTERM). */
export const exitStatus = (code, signal) => code ?? SIGNAL_EXIT_CODES[signal] ?? 1;

const UNHANDLED_TERMINATION_SIGNALS = ['SIGINT', 'SIGTERM'];

/** Marks a listener that stands in for the default action of a signal: it does not count as an owner of the stop. */
export const TERMINATION_FALLBACK = Symbol.for('paqvilo.terminationFallback');

/** The listeners of `signal` on `source` that own its stop, that is all of them except the fallbacks. */
export const stopOwners = (source, signal) => source.listeners(signal).filter((l) => !l[TERMINATION_FALLBACK]).length;

/**
 * Ends a lense command that nothing else handles with the exit status of the signal that ended it. Windows reports a
 * console interrupt by its own exit code, so nothing is registered there. Returns a function that removes the listeners.
 */
export function exitOnUnhandledTermination({
  platform = process.platform,
  source = process,
  exit = (code) => process.exit(code),
} = {}) {
  if (platform === 'win32') return () => {};
  const listeners = UNHANDLED_TERMINATION_SIGNALS.map((signal) => {
    const listener = () => {
      if (stopOwners(source, signal) === 0) exit(exitStatus(null, signal));
    };
    listener[TERMINATION_FALLBACK] = true;
    return [signal, listener];
  });
  for (const [signal, listener] of listeners) source.on(signal, listener);
  return () => {
    for (const [signal, listener] of listeners) source.off(signal, listener);
  };
}

/**
 * The signals that ask a long-running command to shut down. A closed terminal sends SIGHUP, on Windows as well, where the
 * system ends the process a few seconds later. Ctrl+Break (SIGBREAK) exists on Windows only.
 */
const shutdownSignals = (platform = process.platform) =>
  platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];

// After a hang-up the terminal is gone, so a write to it fails. That failure must not end the cleanup.
const tolerated = new WeakSet();
function tolerateLostTerminal({ stdout, stderr }) {
  for (const stream of [stdout, stderr]) {
    if (!stream?.on || tolerated.has(stream)) continue;
    tolerated.add(stream);
    stream.on('error', () => {});
  }
}

/** Runs `listener(signal)` for every shutdown signal of `source`; returns a function that removes the listeners. */
export function onShutdownSignals(listener, { source = process, platform = process.platform } = {}) {
  const listeners = shutdownSignals(platform).map((signal) => [
    signal,
    () => {
      if (signal === 'SIGHUP') tolerateLostTerminal(source);
      listener(signal);
    },
  ]);
  for (const [signal, listen] of listeners) source.on(signal, listen);
  return () => {
    for (const [signal, listen] of listeners) source.off(signal, listen);
  };
}

// The reader of the output went away: EPIPE everywhere, EOF as Windows can also report it.
const LOST_READER_CODES = new Set(['EPIPE', 'EOF']);
const lostReaderHandled = new WeakSet();

/**
 * Ends a command quietly when the reader of its output closes early (`paqvilo ... | head`), instead of with a stack
 * trace. A command that runs until it is told to stop listens for the shutdown signals: it gets one, once, and cleans up
 * as usual. Any other command finishes with its own exit status and what it still writes is dropped.
 */
export function endOnLostReader(source = process) {
  const stop = () => {
    const signal = ['SIGTERM', 'SIGINT'].find((name) => stopOwners(source, name) > 0);
    if (signal) source.emit(signal, signal);
  };
  for (const [stream, onLost] of [
    [source.stdout, stop],
    [source.stderr, () => {}],
  ]) {
    if (lostReaderHandled.has(stream)) continue;
    lostReaderHandled.add(stream);
    let lost = false;
    stream.on('error', (error) => {
      // After a hang-up every failed write is expected (tolerateLostTerminal).
      if (tolerated.has(stream)) return;
      if (!LOST_READER_CODES.has(error.code)) throw error;
      if (!lost) onLost();
      lost = true;
    });
  }
}

const FORCED_EXIT_SIGNAL_COUNT = 3;

/**
 * Counts shutdown signals: `onFirst(signal)` runs for the first, the second is absorbed, the third forces the exit.
 * One closing terminal can send several SIGHUPs, so only the first one of a shutdown counts. The returned listener's
 * `remaining()` is the number of further signals that force the exit.
 */
export function shutdownSignalCounter({
  onFirst,
  write = (line) => console.error(line),
  exit = (code) => process.exit(code),
}) {
  let signals = 0;
  const count = (signal) => {
    if (signal === 'SIGHUP' && signals > 0) return;
    signals += 1;
    if (signals === 1) onFirst(signal);
    else if (signals === FORCED_EXIT_SIGNAL_COUNT) {
      write('Forced exit: cleanup did not finish.');
      exit(SIGNAL_EXIT_CODES[signal]);
    }
  };
  count.remaining = () => FORCED_EXIT_SIGNAL_COUNT - signals;
  return count;
}

/**
 * Keeps the shutdown signals from ending the process while shutdown work runs. The first signal prints a notice and aborts
 * the signal given to `work`, so waits that honour it end early; the second is absorbed, and the third ends the
 * process with the exit code of that signal. The signals are read from `source`, which defaults to the process.
 */
export async function guardShutdownSignals(
  work,
  write = (line) => console.error(line),
  { exit = (code) => process.exit(code), source = process } = {},
) {
  const interrupted = new AbortController();
  const absorb = shutdownSignalCounter({
    onFirst: () => {
      write('stopping…');
      interrupted.abort(new Error('stop interrupted'));
    },
    write,
    exit,
  });
  const release = onShutdownSignals(absorb, { source });
  try {
    return await work(interrupted.signal);
  } finally {
    release();
  }
}
