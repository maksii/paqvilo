import { decodeClrMessage, hostExitFailure, hostStartFailure, hostStderr } from './plugin-clr-protocol.mjs';
import { SANDBOX_WORKER_CRASH } from './plugin-fault.mjs';
// The long-lived host of one prepared runtime. Several invocations may be in flight (a nested Execute enters while its
// caller waits in an SDK call); every line carries its invocation id. A failing host fails every in-flight invocation.
import { workerData } from 'node:worker_threads';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { clrHostCommand, clrHostEnvironment, clrToolchain, removeClrHostLeftovers } from './clr-toolchain.mjs';
const { port, signal, executable, launcher, parentProcessId, label } = workerData,
  flags = new Int32Array(signal);
// The timer of each invocation in flight, by id; before the host is ready, the function that starts it.
const active = new Map();
let closed = false,
  ready = false,
  child,
  hostLauncher;
try {
  hostLauncher = launcher === undefined ? (clrToolchain()?.launcher ?? null) : launcher;
  const [command, args] = clrHostCommand(hostLauncher, executable, [
    '--persistent',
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
  // A start the system refuses outright throws here: no process exists, and the pool learns at once that it is gone.
  send({ kind: 'host-exited', hostExitCode: null });
  reportHostProcessExit(null);
  throw error;
}
function send(message) {
  port.postMessage(message);
  Atomics.store(flags, 0, 1);
  Atomics.notify(flags, 0);
}
const crash = {
  kind: 'failure',
  code: 'LocalPluginHostExited',
  message: SANDBOX_WORKER_CRASH.message,
};
// `owner` alone gets `message` (its own timeout); the host it ran in is gone for the others too.
function stop(message, owner = null) {
  if (closed) return;
  closed = true;
  for (const timer of active.values()) if (typeof timer !== 'function') clearTimeout(timer);
  child.kill();
  if (message) for (const id of active.keys()) send({ ...(owner && id !== owner ? crash : message), invocationId: id });
  // Session-level: the host is gone for the pool even when no invocation was in flight.
  send({ kind: 'host-exited', hostExitCode: child.exitCode });
}
// The child's own exit is the host's real exit: the port closes only after it is reported, and then the worker ends.
function reportHostProcessExit(code) {
  send({ kind: 'host-process-exited', hostExitCode: code });
  port.close();
}
child.on('spawn', () => send({ kind: 'owned-child', pid: child.pid }));
child.on('error', () => {
  stop({ kind: 'failure', code: 'LocalPluginHostUnavailable', message: 'Owned pooled CLR host could not start.' });
  // A child that never started emits no exit event.
  if (child.pid === undefined) reportHostProcessExit(null);
});
const stderr = hostStderr(child);
function exited(code) {
  stop(ready ? hostExitFailure(code, crash) : hostStartFailure(code, stderr()));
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
  if (decoded.kind === 'ready') {
    ready = true;
    send(decoded);
    for (const [id, start] of active) if (typeof start === 'function') active.set(id, start());
    return;
  }
  // An untagged line belongs to the only invocation in flight.
  const message = {
    ...decoded,
    invocationId: decoded.invocationId ?? (active.size === 1 ? [...active.keys()][0] : null),
  };
  // A late line of a completed invocation (a thread it left running) has no receiver.
  if (!active.has(message.invocationId)) return;
  if (['result', 'failure'].includes(message.kind)) {
    clearTimeout(active.get(message.invocationId));
    active.delete(message.invocationId);
  }
  send(message);
});
const isInvocation = ({ invocationId, timeout, input }) =>
  typeof invocationId === 'string' &&
  invocationId !== '' &&
  !active.has(invocationId) &&
  Number.isInteger(timeout) &&
  timeout >= 100 &&
  timeout <= (input?.debug === true ? 30 * 60_000 : 120_000);
port.on('message', (message) => {
  if (closed) return;
  if (message.kind === 'cancel') return stop();
  if (message.kind === 'invoke') {
    const id = message.invocationId;
    if (!isInvocation(message)) {
      if (typeof id === 'string' && id) active.set(id, active.get(id) ?? null);
      return stop({ kind: 'failure', code: 'LocalPluginProtocol', message: 'Invalid pooled CLR invocation.' });
    }
    // An invocation's time starts when the host can serve it.
    const start = () =>
      setTimeout(
        () =>
          stop(
            { kind: 'failure', code: 'LocalPluginTimeout', message: 'CLR plugin exceeded the configured timeout.' },
            id,
          ),
        message.timeout,
      );
    active.set(id, ready ? start() : start);
    child.stdin.write(JSON.stringify({ ...message.input, invocationId: id }) + '\n');
  } else if (message.kind === 'rpc-answer') {
    if (active.has(message.invocationId))
      child.stdin.write(
        JSON.stringify({ kind: 'rpc-answer', call: message.call, value: message.value, error: message.error }) + '\n',
      );
  } else stop({ kind: 'failure', code: 'LocalPluginProtocol', message: 'Invalid pooled CLR callback.' });
});
