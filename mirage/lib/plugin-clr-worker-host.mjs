import { decodeClrMessage, hostExitFailure, hostStartFailure, hostStderr } from './plugin-clr-protocol.mjs';
import { SANDBOX_WORKER_CRASH } from './plugin-fault.mjs';
import { reportHostProcessExit, reportWorkerFailure, send } from './plugin-clr-worker-monitor.mjs';
import { workerData } from 'node:worker_threads';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { clrHostCommand, clrHostEnvironment, clrToolchain, removeClrHostLeftovers } from './clr-toolchain.mjs';

export const crash = {
  kind: 'failure',
  code: 'LocalPluginHostExited',
  message: SANDBOX_WORKER_CRASH.message,
};

function launchHost(persistent) {
  const { executable, launcher, parentProcessId, label } = workerData;
  try {
    const hostLauncher = launcher === undefined ? (clrToolchain()?.launcher ?? null) : launcher;
    const [command, args] = clrHostCommand(hostLauncher, executable, [
      ...(persistent ? ['--persistent'] : []),
      '--parent',
      String(parentProcessId),
      ...(label ? ['--label', label] : []),
    ]);
    const child = spawn(command, args, {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: clrHostEnvironment(hostLauncher),
    });
    return { child, hostLauncher };
  } catch (error) {
    // A start the system refuses outright throws here: no process exists, and the caller learns at once that it is gone.
    reportWorkerFailure(error);
    reportHostProcessExit(null);
    throw error;
  }
}

// One process handle owns the host from spawn through verified exit. The workers decide which
// invocations receive a line or a failure, and when each invocation's deadline starts.
export function startClrHost({ persistent = false, onMessage, onCommand, onStop }) {
  const { child, hostLauncher } = launchHost(persistent);
  let ready = false,
    closed = false;
  function stop(message, owner) {
    if (closed) return;
    closed = true;
    child.kill();
    onStop(message, owner, child.exitCode);
  }
  child.on('spawn', () => send({ kind: 'owned-child', pid: child.pid }));
  child.on('error', (error) => {
    reportWorkerFailure(error);
    stop();
    // A child that never started emits no exit event.
    if (child.pid === undefined) reportHostProcessExit(null);
  });
  const stderr = hostStderr(child);
  function exited(code) {
    if (!closed) stop(ready ? hostExitFailure(code, crash) : hostStartFailure(code, stderr()));
    removeClrHostLeftovers(hostLauncher, child.pid);
    reportHostProcessExit(code);
  }
  // The exit can be reported before the last output is read: whether the host was ready is known once its output closed.
  child.on('exit', (code) => (ready || closed ? exited(code) : child.once('close', () => exited(code))));
  // Before the host is ready its input closes because it ended: its exit reports why.
  child.stdin.on('error', () => {
    if (ready)
      stop({ kind: 'failure', code: 'LocalPluginProtocol', message: 'CLR host input channel closed unexpectedly.' });
  });
  readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
    if (closed) return;
    const { message: decoded, error } = decodeClrMessage(line);
    if (error) return stop(error);
    if (decoded.kind === 'ready') ready = true;
    onMessage(decoded);
  });
  workerData.port.on('message', (message) => {
    if (!closed) onCommand(message);
  });
  const write = (message) => child.stdin.write(JSON.stringify(message) + '\n');
  return {
    get ready() {
      return ready;
    },
    stop,
    invoke: write,
    answer: ({ call, value, error }) => write({ kind: 'rpc-answer', call, value, error }),
    deadline: (timeout, owner) =>
      setTimeout(
        () =>
          stop(
            { kind: 'failure', code: 'LocalPluginTimeout', message: 'CLR plugin exceeded the configured timeout.' },
            owner,
          ),
        timeout,
      ),
  };
}
