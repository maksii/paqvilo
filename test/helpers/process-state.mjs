import { isAlive } from '../../lense/process-identity.mjs';
import { processTable } from '../../lense/process-tree.mjs';

/**
 * Whether a process runs. An orphan that has ended is collected by the system at some later moment (init, or the
 * subreaper of a CI runner) and answers signal 0 until then, so `isAlive` can still be true for it: its state is read.
 */
export async function isRunning(pid) {
  if (!isAlive(pid) || process.platform === 'win32') return isAlive(pid);
  return (await processTable()).some((row) => row.pid === pid && !row.ended);
}
