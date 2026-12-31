import { spawn } from 'node:child_process';

/** Hang guard of one child process of the smoke, release and preparation scripts. It is not a speed limit: a loaded host finishes an offline install or a CLI
 * start well inside it, and only a child that never returns reaches it. */
export const CHILD_HANG_GUARD_MS = 900_000;

/**
 * How long the reader of a child that has exited keeps listening to output that something else still holds open,
 * counted from the last piece that arrived. It is not a speed limit: what the child itself wrote is already in the
 * pipe when it exits and is read without waiting; only a process the child left behind is no longer listened to.
 */
export const OUTPUT_QUIET_MS = 2000;

// Preserve spawn failures (including timeouts) alongside the child's captured output.
export function assertSmokeProcess(result, label) {
  if (result.status === 0 && !result.error) return;
  const details = [
    `status=${result.status ?? 'null'}`,
    `signal=${result.signal ?? 'none'}`,
    ...(result.error ? [`error=${result.error.code ?? 'unknown'}: ${result.error.message}`] : []),
  ].join(', ');
  throw new Error(`${label}: ${details}\n${result.stdout ?? ''}\n${result.stderr ?? ''}`);
}

/**
 * Resolves when a spawned child with piped output has ended and its output was read: with `{ status, signal }` at
 * `close`, or with `{ error }` for a child that could not start. A process the child started can hold the output
 * open long after the child is gone, and `close` then waits for that process. So once the child has exited, the
 * output is read until nothing more arrived for `quiet` milliseconds and one more turn of the event loop found
 * nothing either; the streams are then closed on this side and the answer is the exit, with `held: true`.
 */
export function childEnd(child, { quiet = OUTPUT_QUIET_MS } = {}) {
  return new Promise((resolve) => {
    const streams = [child.stdout, child.stderr].filter(Boolean);
    let heard = 0;
    let timer;
    const onData = () => (heard += 1);
    const settle = (answer) => {
      clearTimeout(timer);
      for (const stream of streams) stream.off('data', onData);
      resolve(answer);
    };
    const listen = (exit) => {
      const before = heard;
      timer = setTimeout(
        () =>
          // After the timer the loop polls once more, so output that was ready before the timer ran is counted.
          setImmediate(() => {
            if (heard !== before) return listen(exit);
            for (const stream of streams) stream.destroy();
            settle({ ...exit, held: true });
          }),
        quiet,
      );
    };
    child.once('error', (error) => settle({ status: null, signal: null, error }));
    child.once('exit', (status, signal) => {
      for (const stream of streams) stream.on('data', onData);
      listen({ status, signal });
    });
    child.once('close', (status, signal) => settle({ status, signal }));
  });
}

/**
 * Runs a child without blocking, for smoke checks that run side by side. Resolves with what spawnSync reports for it:
 * status, signal, the captured stdout and stderr, and an error for a child that could not start or that outlived
 * `timeout` (code ETIMEDOUT, after the child was ended). A process the child leaves behind with its output open is
 * not waited for (childEnd): the answer is the child's own exit and what was printed until then.
 */
export function runSmokeProcess(command, args, { timeout = CHILD_HANG_GUARD_MS, quiet, ...options } = {}) {
  return new Promise((resolve) => {
    const result = { status: null, signal: null, stdout: '', stderr: '' };
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    child.stdout.setEncoding('utf8').on('data', (text) => (result.stdout += text));
    child.stderr.setEncoding('utf8').on('data', (text) => (result.stderr += text));
    let expired;
    // Closing this side of the output ends the wait for whatever still holds the other side.
    const stopReading = () => {
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const exited = () => child.exitCode !== null || child.signalCode !== null;
    const timer = setTimeout(() => {
      // A child that has exited is not a child that hangs: only its output is still held, and that ends here.
      if (exited()) return stopReading();
      expired = Object.assign(new Error(`spawn ${command} ETIMEDOUT`), { code: 'ETIMEDOUT' });
      child.kill();
    }, timeout);
    // A descendant can keep the output open after the child was ended, so the guard waits for the exit alone.
    child.once('exit', () => {
      if (expired) stopReading();
    });
    void childEnd(child, { quiet }).then(({ status, signal, error }) => {
      clearTimeout(timer);
      if (error) resolve({ ...result, error });
      else resolve(expired ? { ...result, error: expired } : { ...result, status, signal });
    });
  });
}
