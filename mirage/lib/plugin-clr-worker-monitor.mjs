// Loaded before either worker entry point, including when that entry or one of its imports is missing.
// The parent cannot run its worker event listeners while a synchronous SDK call blocks in Atomics.wait.
import { workerData } from 'node:worker_threads';

const { port, signal } = workerData;
const flags = new Int32Array(signal);
let reported = false;

export function send(message) {
  port.postMessage(message);
  Atomics.store(flags, 0, 1);
  Atomics.notify(flags, 0);
}

// Only the child's exit verifies its absence. The worker exiting by itself is not that report.
export function reportHostProcessExit(code) {
  reported = true;
  send({ kind: 'host-process-exited', hostExitCode: code });
  port.close();
}

export function reportWorkerFailure(error) {
  if (reported) return;
  reported = true;
  send({
    kind: 'worker-failed',
    message: error?.message ?? String(error),
    stack: error?.stack,
    code: error?.code,
    syscall: error?.syscall,
  });
}

process.once('uncaughtExceptionMonitor', reportWorkerFailure);
process.once('exit', (code) => {
  if (!reported) reportWorkerFailure(new Error(`CLR worker ended unexpectedly (exit code ${code}).`));
});
