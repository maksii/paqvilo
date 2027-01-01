import fs from 'node:fs';

const MISSED_CHANGE_MS = 1000;

/**
 * Waits for what files show: the answer of `met()` once it is one. It looks when the wait begins and again whenever an
 * entry of one of `folders` changes. A folder that does not exist yet is watched from the change that its parent, a
 * folder earlier in the list, reports for it. With `child`, the end of that process ends the wait too: the answer is
 * then what `met()` says after it, which may be none.
 *
 * macOS starts the watch of a folder a moment after `fs.watch` returns and reports no change of that moment, so the
 * wait also looks once a second: that look only catches what a watch missed, it is not what ends a wait in time.
 */
export async function whenFilesShow(folders, met, child) {
  const watchers = new Map();
  let wake = () => {};
  const changed = () => wake();
  const watch = () => {
    for (const folder of folders) {
      if (watchers.has(folder)) continue;
      try {
        watchers.set(folder, fs.watch(folder, changed).on('error', changed));
      } catch {
        // Not there yet: the change that creates it wakes this wait, which then watches it and looks again.
      }
    }
  };
  child?.once('exit', changed);
  const missed = setInterval(changed, MISSED_CHANGE_MS);
  try {
    for (;;) {
      // Installed before the look: what changes during it wakes the next wait.
      const next = new Promise((resolve) => (wake = resolve));
      watch();
      const ended = child ? child.exitCode !== null || child.signalCode !== null : false;
      const answer = await met();
      if (answer || ended) return answer;
      await next;
    }
  } finally {
    clearInterval(missed);
    child?.off('exit', changed);
    for (const watcher of watchers.values()) watcher.close();
  }
}
