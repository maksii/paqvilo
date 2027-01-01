// The long-lived host of one prepared runtime. Several invocations may be in flight (a nested Execute enters while its
// caller waits in an SDK call); every line carries its invocation id. A failing host fails every in-flight invocation.
import { send } from './plugin-clr-worker-monitor.mjs';
import { crash, startClrHost } from './plugin-clr-worker-host.mjs';

// The timer of each invocation in flight, by id; before the host is ready, the function that starts it.
const active = new Map();
let answered = false;
const isInvocation = ({ invocationId, timeout, input, debuggedHost }) =>
  typeof invocationId === 'string' &&
  invocationId !== '' &&
  !active.has(invocationId) &&
  Number.isInteger(timeout) &&
  timeout >= 100 &&
  timeout <= (input?.debug === true || debuggedHost === true ? 30 * 60_000 : 120_000);

const host = startClrHost({
  persistent: true,
  // `owner` alone gets `message` (its own timeout); the host it ran in is gone for the others too.
  onStop(message, owner, hostExitCode) {
    for (const timer of active.values()) if (typeof timer !== 'function') clearTimeout(timer);
    if (message)
      for (const id of active.keys()) send({ ...(owner && id !== owner ? crash : message), invocationId: id });
    // Session-level: the host is gone for the pool even when no invocation was in flight. An invocation that arrives after a host
    // that never got ready, and never answered, learns from it why.
    send({
      kind: 'host-exited',
      hostExitCode,
      ...(message && !host.ready && !answered ? { startFailure: message } : {}),
    });
  },
  onMessage(decoded) {
    if (decoded.kind === 'ready') {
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
      answered = true;
      clearTimeout(active.get(message.invocationId));
      active.delete(message.invocationId);
    }
    send(message);
  },
  onCommand(message) {
    if (message.kind === 'cancel') return host.stop();
    if (message.kind === 'invoke') {
      const id = message.invocationId;
      if (!isInvocation(message)) {
        if (typeof id === 'string' && id) active.set(id, active.get(id) ?? null);
        return host.stop({ kind: 'failure', code: 'LocalPluginProtocol', message: 'Invalid pooled CLR invocation.' });
      }
      // An invocation's time starts when the host can serve it.
      const start = () => host.deadline(message.timeout, id);
      active.set(id, host.ready ? start() : start);
      host.invoke({ ...message.input, invocationId: id });
    } else if (message.kind === 'rpc-answer') {
      if (active.has(message.invocationId)) host.answer(message);
    } else host.stop({ kind: 'failure', code: 'LocalPluginProtocol', message: 'Invalid pooled CLR callback.' });
  },
});
