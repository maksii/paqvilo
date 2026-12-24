// The link between a command and the foreground process it owns: `paqvilo mirage serve` and the runtime it starts, or
// `mirage dev` and its detached runtime. A launcher that is killed cannot stop anything, so the owned process notices
// that its end of the link closed and stops by itself, as when its terminal closes. The operating system closes the
// link of a process that ends in any way, so nothing is polled.
//
// Only a launcher that owns the process names a link. A process started directly, by another program or by
// `mirage start` has none and keeps running.
import net from 'node:net';
import { exitStatus } from './signal-forwarding.mjs';

/** Names the link: the start channel's address, or IPC for the channel Node opens between parent and child. */
const LAUNCHER_ENV = 'PAQVILO_LAUNCHER';
const IPC = 'ipc';

let lost = false;

/** Whether this process lost the launcher that owned it. */
export const launcherLost = () => lost;

/** Spawn options for a child that ends with this process. `stdio` applies to its input, output and errors. */
export const ownedChildOptions = (stdio = 'inherit', env = process.env) => ({
  stdio: [stdio, stdio, stdio, 'ipc'],
  env: { ...env, [LAUNCHER_ENV]: IPC },
});

/** Environment of a detached runtime that ends with the command listening at `address` (start-channel.mjs). */
export const ownedRuntimeEnvironment = (address) => ({ [LAUNCHER_ENV]: address });

/**
 * Follows the launcher that owns this process, if one does. Its loss counts as the signal of a closed terminal (SIGHUP,
 * which Windows lacks: SIGTERM there), so whatever handles that signal stops the process in its usual order. Without a
 * handler the process is still starting and exits with the status of that signal. The link never keeps it running.
 */
export function followLauncher({ owner = process, platform = process.platform, connect = net.connect } = {}) {
  const link = owner.env[LAUNCHER_ENV];
  // The processes this one starts have their own launcher.
  delete owner.env[LAUNCHER_ENV];
  if (!link) return;
  const hangUp = () => {
    lost = true;
    const signal = platform === 'win32' ? 'SIGTERM' : 'SIGHUP';
    if (!owner.emit(signal, signal)) owner.exit(exitStatus(null, signal));
  };
  if (link !== IPC) {
    const socket = connect(link);
    socket.on('error', () => {});
    socket.once('close', hangUp);
    // The end of a connection is only seen by a reader.
    socket.resume();
    socket.unref();
  } else if (owner.connected) {
    owner.once('disconnect', hangUp);
    owner.channel.unref();
  } else if (owner.connected === false) hangUp();
}
