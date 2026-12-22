import fs from 'node:fs/promises';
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

/**
 * Register shutdown only for the runtime and discovery path created by this command. When the launcher of the runtime
 * is gone, the dev servers it recorded in `stateDir` are ended as well: nobody else is left to do it. A stop that takes
 * longer says on stderr what it waits for; `pending()` gives the counts of each host (stop-progress.mjs).
 */
export function registerRuntimeShutdown({
  close,
  discovery,
  stateDir = null,
  pending = () => [],
  notice = {},
  held = null,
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
  // Detached `mirage start` uses ignored stdin, which ends immediately. Only an
  // explicit stop command or process signal owns shutdown; EOF is not a stop.
  return { stop, dispose };
}
