import fs from 'node:fs/promises';
import { onShutdownSignals, shutdownSignalCounter } from '../../lense/signal-forwarding.mjs';

/** Register shutdown only for the runtime and discovery path created by this command. */
export function registerRuntimeShutdown({
  close,
  discovery,
  owner = process,
  input = owner.stdin,
  exit = (code) => owner.exit(code),
}) {
  let stopping, release;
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
      // still cleans up, so the signals stay handled until the runtime has closed.
      void stopping.then(release, release);
    }
    return stopping;
  };
  const requested = () => {
    stop().then(
      () => exit(0),
      (error) => {
        owner.stderr?.write(`${error.message}\n`);
        exit(1);
      },
    );
  };
  const data = (chunk) => {
    if (String(chunk).trim() === 'stop') requested();
  };
  const write = (line) => owner.stderr?.write(`${line}\n`);
  release = onShutdownSignals(shutdownSignalCounter({ onFirst: requested, write, exit }), { source: owner });
  input?.on('data', data);
  // Detached `mirage start` uses ignored stdin, which ends immediately. Only an
  // explicit stop command or process signal owns shutdown; EOF is not a stop.
  return { stop, dispose };
}
