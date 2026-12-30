import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { watchFiles } from '../../lense/watch-files.mjs';
import { closeOnce } from './runtime-shutdown.mjs';

/** The file of a pack module entry (an absolute path or a file URL); null for anything else. */
function moduleFile(module) {
  if (module instanceof URL || /^file:/i.test(String(module))) {
    try {
      return fileURLToPath(String(module));
    } catch {
      return null;
    }
  }
  return typeof module === 'string' && path.isAbsolute(module) ? module : null;
}

export const packChangeNotice = (file) => ({
  code: 'PACK_FILE_CHANGED',
  severity: 'warning',
  file,
  message: `The data pack file ${file} changed after this runtime loaded its packs. Packs load at startup, so the runtime still runs the code it loaded: restart Mirage to use the change.`,
});

const PACK_FILE = /\.(?:mjs|cjs|js|json)$/i;

/** Watches the pack files of one folder, not of the folders in it. */
function watchFolder(folder, { since, ...options }, listener) {
  const ignored = (file, stats) => Boolean(stats?.isFile()) && !PACK_FILE.test(file);
  return watchFiles(folder, { ignoreInitial: true, depth: 0, ignored, ...options }, { since }).on(
    'all',
    (event, file) => listener(event, path.basename(file)),
  );
}

/**
 * Packs load once, at startup: a later save of a pack file changes nothing in the running runtime, and nothing says
 * so. This watches the folder of every project pack module (`modules`: absolute paths or file URLs) and calls
 * `onChange(file)` once per JavaScript or JSON file saved there. A folder that cannot be watched is passed over.
 * `since`: when the packs began to load; a file changed after that is reported too. `isOwn(file)` tells (also later)
 * whether Mirage wrote the file itself: that is no change of the pack, and a later edit of the same file is reported.
 * Returns a function that ends the watch and resolves once the folder watchers have closed.
 */
export function watchPackFiles(modules, onChange, { watch = watchFolder, since, isOwn } = {}) {
  const folders = new Set(
    modules
      .map(moduleFile)
      .filter(Boolean)
      .map((file) => path.dirname(file)),
  );
  const reported = new Set();
  let closed = false;
  // The files that isOwn() looks at, with whether another save arrived meanwhile.
  const checks = new Map();
  const report = (file) => {
    reported.add(file);
    onChange(file);
  };
  const reportForeign = async (file) => {
    if (checks.has(file)) {
      checks.set(file, true);
      return;
    }
    let own;
    do {
      checks.set(file, false);
      own = await isOwn(file);
    } while (own && checks.get(file));
    checks.delete(file);
    if (!own && !closed) report(file);
  };
  const watchers = new Set();
  for (const folder of folders) {
    try {
      const watcher = watch(folder, { persistent: false, since }, (_event, name) => {
        if (closed || !name || !PACK_FILE.test(String(name))) return;
        const file = path.join(folder, String(name));
        if (reported.has(file)) return;
        if (isOwn) reportForeign(file).catch(() => {});
        else report(file);
      });
      watcher.on?.('error', () => {});
      watchers.add(watcher);
    } catch {
      /* The folder is gone or cannot be watched: there is nothing to report from it. */
    }
  }
  return closeOnce(async () => {
    closed = true;
    const failures = [];
    await Promise.all(
      [...watchers].map(async (watcher) => {
        try {
          await watcher.close();
          watchers.delete(watcher);
        } catch (error) {
          failures.push(error);
        }
      }),
    );
    if (failures.length) throw new AggregateError(failures, 'Pack watcher cleanup failed.');
  });
}
