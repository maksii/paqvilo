import fs from 'node:fs';
import path from 'node:path';

// The file system type of 9p mounts (statfs): a Windows folder in a Docker Desktop container, or /mnt/c in WSL.
const V9FS_MAGIC = 0x01021997;

/** Whether a change made in `root` from outside (an editor on Windows) reaches this process as a file event. */
function reportsEvents(root, statfs) {
  for (let folder = path.resolve(root); ; folder = path.dirname(folder)) {
    try {
      return statfs(folder).type !== V9FS_MAGIC;
    } catch {
      if (folder === path.dirname(folder)) return true;
    }
  }
}

/**
 * Chokidar options for watching `roots`. A Windows folder mounted into Linux delivers no events for edits made on
 * Windows, so its files are polled once a second there. CHOKIDAR_USEPOLLING and CHOKIDAR_INTERVAL override it.
 */
export function watchOptions(roots, options = {}, { platform = process.platform, statfs = fs.statfsSync } = {}) {
  if (platform !== 'linux' || [...roots].every((root) => !root || reportsEvents(root, statfs))) return options;
  return { ...options, usePolling: true, interval: 1000, binaryInterval: 3000 };
}

/** Whether chokidar polls with these options: CHOKIDAR_USEPOLLING decides before `usePolling`. */
export function polls(options = {}, env = process.env) {
  const setting = env.CHOKIDAR_USEPOLLING?.toLowerCase();
  return setting === undefined ? options.usePolling === true : !['', '0', 'false'].includes(setting);
}
