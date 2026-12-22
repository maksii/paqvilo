import fs from 'node:fs/promises';
import { endLeftoverGroups } from '../../lense/child-groups.mjs';
import { launcherLost } from '../../lense/launcher-link.mjs';
import { onShutdownSignals, shutdownSignalCounter } from '../../lense/signal-forwarding.mjs';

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
 * is gone, the dev servers it recorded in `stateDir` are ended as well: nobody else is left to do it.
 */
export function registerRuntimeShutdown({
  close,
  discovery,
  stateDir = null,
  held = null,
  owner = process,
  input = owner.stdin,
  exit = (code) => owner.exit(code),
}) {
  let stopping,
    release,
    exiting = false;
  const dispose = () => {
    release();
    input?.removeListener('data', data);
  };
  const stop = () => {
    if (!stopping) {
      input?.removeListener('data', data);
      stopping = Promise.resolve().then(async () => {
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
  const requested = () => {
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
  const write = (line) => owner.stderr?.write(`${line}\n`);
  release = onShutdownSignals(shutdownSignalCounter({ onFirst: requested, write, exit }), { source: owner });
  input?.on('data', data);
  if (held?.release()) requested();
  // Detached `mirage start` uses ignored stdin, which ends immediately. Only an
  // explicit stop command or process signal owns shutdown; EOF is not a stop.
  return { stop, dispose };
}
