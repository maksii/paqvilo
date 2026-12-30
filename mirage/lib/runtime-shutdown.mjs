import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { endLeftoverGroups, leftoverGroupCount } from '../../lense/child-groups.mjs';
import { launcherLost } from '../../lense/launcher-link.mjs';
import { onShutdownSignals, shutdownSignalCounter } from '../../lense/signal-forwarding.mjs';
import { announceWaiting, stopNotice } from '../../lense/stop-progress.mjs';

/**
 * Keeps a shutdown signal that arrives while a runtime with running companion services still starts: without a listener
 * it would end the process at once and leave the services behind. registerRuntimeShutdown takes it over (`held`);
 * `release()` stops listening and answers the signal that arrived, or null. The third signal forces the exit.
 */
export function holdShutdownSignals({ owner = process, exit = (code) => owner.exit(code) } = {}) {
  let arrived = null;
  const onFirst = (signal) => {
    arrived = signal;
  };
  const write = (line) => owner.stderr?.write(`${line}\n`);
  const stopListening = onShutdownSignals(shutdownSignalCounter({ onFirst, write, exit }), { source: owner });
  return {
    release() {
      stopListening();
      return arrived;
    },
  };
}

const STOPPED_DURING_START = 'Mirage was asked to stop while it was starting.';

/** Share an async close, including calls from synchronous abort listeners. A failed close can be retried. */
export function closeOnce(stop) {
  let closing;
  return () => {
    if (closing) return closing;
    const { promise, resolve, reject } = Promise.withResolvers();
    closing = promise;
    stop().then(resolve, (error) => {
      closing = null;
      reject(error);
    });
    return promise;
  };
}

/**
 * Ends the start of a host that is closed before it is ready. `launch(start)` runs the start of the companion services with
 * the signal that cancels it; `stop()` cancels, and `settled()` resolves once no start is in progress any more.
 */
export function startupStop() {
  const controller = new AbortController();
  const { signal } = controller;
  let launching = Promise.resolve();
  return {
    stop: () => controller.abort(new Error(STOPPED_DURING_START)),
    settled: () => launching,
    throwIfStopped: () => signal.throwIfAborted(),
    async launch(start) {
      signal.throwIfAborted();
      const started = start(signal);
      launching = started.then(
        () => {},
        () => {},
      );
      try {
        await started;
      } catch (error) {
        throw signal.aborted ? signal.reason : error;
      }
    },
  };
}

/**
 * The `onShutdown` of a command's runtimes. A request that arrives before registerRuntimeShutdown has its `stop` is
 * remembered: `attach` answers it, and `throwIfAsked` ends a command that would start another runtime.
 */
export function shutdownRequest() {
  let stop,
    asked = false;
  return {
    onShutdown() {
      asked = true;
      return stop?.();
    },
    attach(registered) {
      stop = registered;
      return asked;
    },
    throwIfAsked() {
      if (asked) throw new Error(STOPPED_DURING_START);
    },
  };
}

/**
 * Marks the discovery record of a runtime that begins to stop, before a listener closes: from then on status says so and
 * a further stop waits for the runtime although it refuses requests. The file is replaced whole. A record that cannot be
 * marked only loses this hint; the shutdown goes on. The record holds a token, so its copy is for the owner alone too.
 */
function markStopping(discovery) {
  const temporary = `${discovery}.${process.pid}.tmp`;
  try {
    const record = JSON.parse(fsSync.readFileSync(discovery, 'utf8'));
    fsSync.writeFileSync(temporary, JSON.stringify({ ...record, stopping: true }, null, 2), {
      flag: 'wx',
      mode: 0o600,
    });
    fsSync.renameSync(temporary, discovery);
  } catch {
    try {
      fsSync.rmSync(temporary, { force: true });
    } catch {
      /* the folder refuses changes */
    }
  }
}

/**
 * Register shutdown only for the runtime and discovery path created by this command. When the launcher of the runtime
 * is gone, the dev servers it recorded in `stateDir` are ended as well: nobody else is left to do it. A stop that takes
 * longer says on stderr what it waits for; `pending()` gives the counts of each host (stop-progress.mjs). `request` is the
 * shutdownRequest of the command.
 */
export function registerRuntimeShutdown({
  close,
  discovery,
  stateDir = null,
  pending = () => [],
  notice = {},
  held = null,
  request = null,
  owner = process,
  input = owner.stdin,
  exit = (code) => owner.exit(code),
}) {
  let stopping,
    release,
    signals,
    interrupted = false,
    exiting = false;
  const dispose = () => {
    release();
    input?.removeListener('data', data);
  };
  const write = (line) => owner.stderr?.write(`${line}\n`);
  const waitingFor = () => {
    const devServers = stateDir && launcherLost() ? leftoverGroupCount(stateDir) : 0;
    const again = signals.remaining() === 1 ? 'again' : 'twice';
    return stopNotice([...pending(), { devServers }], interrupted ? `Press Ctrl+C ${again} to end it now.` : '');
  };
  const stop = () => {
    if (!stopping) {
      input?.removeListener('data', data);
      const closing = Promise.resolve().then(async () => {
        let closeError;
        markStopping(discovery);
        try {
          await close();
        } catch (error) {
          closeError = error;
        }
        if (stateDir && launcherLost()) await endLeftoverGroups(stateDir).catch(() => {});
        try {
          await fs.rm(discovery, { force: true });
        } catch (cleanupError) {
          if (closeError)
            throw new AggregateError([closeError, cleanupError], 'Runtime close and discovery cleanup failed.', {
              cause: cleanupError,
            });
          throw cleanupError;
        }
        if (closeError) throw closeError;
      });
      stopping = announceWaiting(closing, waitingFor, { write, ...notice });
      // A repeated signal (Ctrl+C in a terminal, forwarded once more by the launcher) must not end the process while it
      // still cleans up, so the signals stay handled until the runtime has closed. When this module also ends the
      // process they stay handled to its last moment: a copy that arrives while it exits would change the exit status.
      const releaseUnlessExiting = () => {
        if (!exiting) release();
      };
      void stopping.then(releaseUnlessExiting, releaseUnlessExiting);
    }
    return stopping;
  };
  const finish = (code) => {
    exit(code);
    release();
  };
  const requested = (signal) => {
    interrupted ||= signal === 'SIGINT';
    exiting = true;
    stop().then(
      () => finish(0),
      (error) => {
        owner.stderr?.write(`${error.message}\n`);
        finish(1);
      },
    );
  };
  const data = (chunk) => {
    if (String(chunk).trim() === 'stop') requested();
  };
  signals = shutdownSignalCounter({ onFirst: requested, write, exit });
  release = onShutdownSignals(signals, { source: owner });
  input?.on('data', data);
  const arrived = held?.release();
  if (arrived) signals(arrived);
  if (request?.attach(stop)) void stop().catch((error) => write(error.message));
  // Detached `mirage start` uses ignored stdin, which ends immediately. Only an
  // explicit stop command or process signal owns shutdown; EOF is not a stop.
  return { stop, dispose };
}
