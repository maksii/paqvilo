// How `mirage functions-host` ends on a shutdown signal.
import process from 'node:process';
import { onShutdownSignals, shutdownSignalCounter } from '../../lense/signal-forwarding.mjs';

/**
 * Stops the host at the first shutdown signal. One Ctrl+C can arrive twice, from the terminal and from npm: the second is
 * absorbed so that the cleanup finishes, and the third forces the exit. Returns the stop for other reasons to end.
 */
export function stopOnSignals({ starting, stopping, source = process, exit = (code) => source.exit(code) }) {
  const write = (line) => source.stderr.write(line + '\n');
  let requested = false;
  const stop = () => {
    // A companion can lose stdin during signal handling. Only one stop owns cleanup and exit.
    if (requested) return;
    requested = true;
    stopping.abort(new Error('The local Functions host was stopped.'));
    let code = 0;
    starting
      .then((host) => host.close())
      .catch((error) => {
        if (error === stopping.signal.reason) return;
        write(error.message);
        code = 1;
      })
      .finally(() => exit(code));
  };
  onShutdownSignals(shutdownSignalCounter({ onFirst: stop, write, exit }), { source });
  return stop;
}
