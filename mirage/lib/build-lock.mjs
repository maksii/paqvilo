// One build at a time into one place, between processes: plug-in builds and the preStart commands with outputs.
import { setTimeout as delay } from 'node:timers/promises';
import { takeWriterLock, writerLockBusyMessage } from './transactional-files.mjs';

const LOCK_POLL_MS = 200;

/**
 * Takes the lock of `file` for releaseWriterLock. Waits for another process that holds it, and takes over a lock whose
 * owner has ended. `onWait(pid)` is called once when it has to wait; `signal` ends the wait with its AbortError.
 */
export async function takeBuildLock(file, { onWait, signal } = {}) {
  for (let waiting = false; ; waiting = true) {
    const taken = await takeWriterLock(file);
    if (!taken.busy) return taken;
    if (!['live', 'reclaiming'].includes(taken.busy.kind)) throw new Error(writerLockBusyMessage(taken.busy));
    if (!waiting) onWait?.(taken.busy.record?.pid ?? null);
    await delay(LOCK_POLL_MS, undefined, { signal });
  }
}
