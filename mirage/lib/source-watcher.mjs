import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import chokidar from 'chokidar';
import { watchFiles, watchPaths } from '../../lense/watch-files.mjs';
import { isAbsent } from '../../lense/watch-links.mjs';
import { watchReplacedRoots } from './replaced-roots.mjs';

/** watchPaths() for source roots. Its watches stay with a folder that was replaced, or that a link does not lead to any
 * more, so the roots are compared as well. After such a change every root is reported. */
export const watchRoots = (roots, options) => watchReplacedRoots(roots, (paths) => watchPaths(paths, options));

/** watchRoots() for a reader of the reported files alone: the comparison names the files that changed with a root. */
export function watchRootFiles(roots, options) {
  const watcher = watchRoots(roots, options);
  return watcher.on('replaced', () => watcher.emit('lost', 'replaced'));
}

/** The source watcher of both hosts. `since` and `previous` as for watchFiles(), which finds the changes that were not
 * reported. `platform` and `watchFolder` (fs.watch) are for tests. */
export function watchSources(
  roots,
  options = {},
  { since, previous, platform = process.platform, watchFolder = watch } = {},
) {
  const create = platform === 'win32' ? (...watched) => watchWindowsSources(...watched, watchFolder) : watchRoots;
  return watchFiles(roots, options, { since, previous, create });
}

/** Windows directory notifications are recursive in the OS. Avoid installing
 * one watcher per exported directory; retain chokidar on other platforms and
 * when a native root cannot be watched (including not-yet-created roots). */
function watchWindowsSources(roots, options, watchFolder) {
  const events = new EventEmitter(),
    monitors = new Map(),
    pending = new Map(),
    interests = [];
  let closed = false,
    fallback,
    recovery = Promise.resolve();
  const delay = options.awaitWriteFinish?.stabilityThreshold ?? 200;
  const within = (file, base) => {
    const relative = path.relative(base, file);
    return (
      relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
    );
  };
  const infoOf = async (file) => {
    try {
      return await fs.stat(file);
    } catch (error) {
      if (!isAbsent(error)) throw error;
    }
  };
  const stamp = (info) => info && `${info.size}:${info.mtimeMs}`;
  const settle = (file, notification) => {
    notification.timer = setTimeout(async () => {
      try {
        const info = await infoOf(file);
        if (closed || fallback || pending.get(file) !== notification) return;
        if (stamp(info) !== stamp(notification.info)) {
          notification.info = info;
          settle(file, notification);
          return;
        }
        pending.delete(file);
        let eventName;
        if (!info) eventName = 'unlink';
        else if (notification.event === 'rename') eventName = info.isDirectory() ? 'addDir' : 'add';
        else eventName = 'change';
        events.emit('all', eventName, file);
      } catch (error) {
        pending.delete(file);
        if (!closed) events.emit('error', error);
      }
    }, delay);
  };
  const changed = async (event, file) => {
    if (
      closed ||
      fallback ||
      !interests.some((root) => (root.directory ? within(file, root.path) : path.relative(root.path, file) === ''))
    )
      return;
    const info = await infoOf(file);
    if (closed || fallback || options.ignored?.(file, info)) return;
    // Windows also reports a directory's mtime when a child is written. Only
    // its rename/add/remove notification is a source change; the child event
    // carries the actual file and its output/DATA exclusion rules.
    if (event === 'change' && info?.isDirectory()) return;
    const earlier = pending.get(file);
    clearTimeout(earlier?.timer);
    // Windows reports a new file twice, as renamed and as changed by its first write, in any order after the look above.
    // It stays a new file: a reader that looks at changed files only has to look for it.
    const notification = { info, event: earlier?.event === 'rename' ? earlier.event : event };
    pending.set(file, notification);
    settle(file, notification);
  };
  events.close = async () => {
    closed = true;
    for (const notification of pending.values()) clearTimeout(notification.timer);
    pending.clear();
    for (const monitor of monitors.values()) {
      monitor.handle?.close();
      monitor.handle = null;
    }
    await fallback?.close();
  };
  events.nativeWatchCount = () => [...monitors.values()].filter((monitor) => monitor.handle).length;
  events.getWatched = () => fallback?.getWatched() ?? {};
  const useFallback = () => {
    for (const monitor of monitors.values()) {
      monitor.handle?.close();
      monitor.handle = null;
    }
    if (closed || fallback) return;
    for (const notification of pending.values()) clearTimeout(notification.timer);
    pending.clear();
    fallback = chokidar.watch(roots, options);
    for (const event of ['ready', 'error', 'all'])
      fallback.on(event, (...args) => {
        if (!closed) events.emit(event, ...args);
      });
  };
  // One look that has not begun covers every notice before it.
  let lookAhead = false;
  const findReplaced = () => {
    if (lookAhead) return;
    lookAhead = true;
    recovery = recovery
      .then(() => {
        lookAhead = false;
        return reconcile();
      })
      .catch(() => useFallback());
  };
  const reconcile = async (initial = false) => {
    const replaced = [];
    for (const monitor of monitors.values()) {
      const info = await infoOf(monitor.path);
      if (closed || fallback) return;
      const identity = info && `${info.dev}:${info.ino}:${info.birthtimeMs}`;
      if (monitor.initialized && monitor.identity === identity && (monitor.handle || !info)) continue;
      monitor.handle?.close();
      monitor.handle = null;
      monitor.identity = identity;
      monitor.initialized = true;
      if (info) {
        const handle = watchFolder(monitor.path, { recursive: monitor.recursive }, (event, name) => {
          if (closed || fallback) return;
          // Without a name the buffer of the notifications overflowed: which files changed is unknown. In a folder above
          // the sources (a busy temp folder) that says nothing about them, only that they can have been replaced.
          if (!name) {
            if (monitor.recursive) events.emit('lost');
            else findReplaced();
            return;
          }
          const file = path.resolve(monitor.path, String(name));
          if (monitor.recursive)
            void changed(event, file).catch((error) => {
              if (!closed) events.emit('error', error);
            });
          if (event === 'rename' && monitor.children.has(file.toLowerCase())) findReplaced();
        });
        handle.on('error', () => useFallback());
        monitor.handle = handle;
      }
      if (!initial && monitor.recursive) replaced.push(monitor.path);
    }
    // A replacement can already contain its complete export before the new
    // recursive handle attaches. Refresh every affected source root explicitly.
    for (const root of interests)
      if (replaced.some((base) => within(root.path, base))) await changed('rename', root.path);
  };
  void (async () => {
    try {
      const bases = [];
      for (const root of new Set(roots.filter(Boolean).map((root) => path.resolve(root)))) {
        const info = await fs.stat(root);
        interests.push({ path: root, directory: info.isDirectory() });
        bases.push(info.isDirectory() ? root : path.dirname(root));
      }
      const unique = [],
        seen = new Set();
      for (const base of bases)
        if (!seen.has(base.toLowerCase())) {
          seen.add(base.toLowerCase());
          unique.push(base);
        }
      for (const base of unique.filter((base) => !unique.some((other) => other !== base && within(base, other)))) {
        const plan = (file, recursive = false) => {
          const key = file.toLowerCase();
          if (!monitors.has(key)) monitors.set(key, { path: file, recursive, children: new Set(), handle: null });
          const monitor = monitors.get(key);
          monitor.recursive ||= recursive;
          return monitor;
        };
        plan(base, true);
        // Native recursive watches follow the old directory when an export root
        // is replaced. Shared nonrecursive ancestor sentinels reattach affected
        // roots, including when a containing directory is replaced. Their count
        // is bounded by source path depth rather than exported directory count.
        let child = base;
        while (path.dirname(child) !== child) {
          const parent = path.dirname(child);
          plan(parent).children.add(child.toLowerCase());
          child = parent;
        }
      }
      // Arm ancestors before descendants so replacement during setup is seen.
      const ordered = [...monitors.entries()].sort(([, left], [, right]) => left.path.length - right.path.length);
      monitors.clear();
      for (const [key, monitor] of ordered) monitors.set(key, monitor);
      recovery = reconcile(true);
      await recovery;
      if (!closed && !fallback) events.emit('ready');
    } catch {
      useFallback();
    }
  })();
  return events;
}
