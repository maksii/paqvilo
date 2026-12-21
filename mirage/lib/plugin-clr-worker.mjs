import { decodeClrMessage, hostExitFailure, hostStartFailure, hostStderr } from './plugin-clr-protocol.mjs';
import { SANDBOX_WORKER_CRASH } from './plugin-fault.mjs';
import { reportHostProcessExit, reportWorkerFailure, send } from './plugin-clr-worker-monitor.mjs';
import { workerData } from 'node:worker_threads';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { clrHostCommand, clrHostEnvironment, clrToolchain, removeClrHostLeftovers } from './clr-toolchain.mjs';
const { port, executable, launcher, input, timeout, parentProcessId, label } = workerData;
let complete = false,
  ready = false,
  timer,
  child,
  hostLauncher;
try {
  hostLauncher = launcher === undefined ? (clrToolchain()?.launcher ?? null) : launcher;
  const [command, args] = clrHostCommand(hostLauncher, executable, [
    '--parent',
    String(parentProcessId),
    ...(label ? ['--label', label] : []),
  ]);
  child = spawn(command, args, {
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: clrHostEnvironment(hostLauncher),
  });
} catch (error) {
  // A start the system refuses outright throws here: no process exists, and the main thread learns it at once.
  reportWorkerFailure(error);
  reportHostProcessExit(null);
  throw error;
}
child.on('spawn', () => send({ kind: 'owned-child', pid: child.pid }));
function finish(message) {
  if (complete) return;
  complete = true;
  clearTimeout(timer);
  child.kill();
  if (message) send(message);
}
child.on('error', (cause) => {
  reportWorkerFailure(cause);
  finish();
  // A child that never started emits no exit event.
  if (child.pid === undefined) reportHostProcessExit(null);
});
const stderr = hostStderr(child);
function exited(code) {
  if (!complete)
    finish(
      ready
        ? hostExitFailure(code, {
            kind: 'failure',
            code: 'LocalPluginHostExited',
            message: SANDBOX_WORKER_CRASH.message,
          })
        : hostStartFailure(code, stderr()),
    );
  removeClrHostLeftovers(hostLauncher, child.pid);
  reportHostProcessExit(code);
}
// The exit can be reported before the last output is read: whether the host was ready is known once its output closed.
child.on('exit', (code) => (ready || complete ? exited(code) : child.once('close', () => exited(code))));
// Before the host is ready its input closes because it ended: its exit reports why.
child.stdin.on('error', () => {
  if (ready)
    finish({ kind: 'failure', code: 'LocalPluginProtocol', message: 'CLR host input channel closed unexpectedly.' });
});
readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
  if (complete) return;
  const { message, error } = decodeClrMessage(line);
  if (error) return finish(error);
  // The step's time starts when the host can serve it.
  if (message.kind === 'ready' && !ready) {
    ready = true;
    timer = setTimeout(
      () =>
        finish({
          kind: 'failure',
          code: 'LocalPluginTimeout',
          message: 'CLR plugin exceeded the configured timeout.',
        }),
      timeout,
    );
  }
  if (['result', 'failure'].includes(message.kind)) finish(message);
  else send(message);
});
port.on('message', (message) => {
  if (message.kind === 'rpc-answer' && !complete)
    child.stdin.write(
      JSON.stringify({ kind: 'rpc-answer', call: message.call, value: message.value, error: message.error }) + '\n',
    );
  else if (message.kind === 'cancel')
    finish({ kind: 'failure', code: 'LocalPluginCancelled', message: 'CLR execution was cancelled.' });
});
child.stdin.write(JSON.stringify(input) + '\n');
