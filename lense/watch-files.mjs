// Watches source files and finds the changes the operating system did not report. Used by Lense and both Mirage hosts.
//
// An event can be lost. On macOS all watches of a process share one FSEvents stream, and Node replaces it whenever any
// watch opens or closes: a save within some milliseconds of that is never reported. Reports of dropped events (a large
// checkout) are not passed on either. So the stamps of the watched files are compared once after a watcher has started,
// after another watcher opened or closed, and after a burst of events. A single save is not followed by a comparison, and
// nothing is polled while nothing happens.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { isFolder } from './local-file.mjs';
import { isAbsent, isGone, isOrAbove, watchLinkedFolders } from './watch-links.mjs';
import { polls, watchOptions } from './watch-options.mjs';

// A write this long after the stream was replaced is reported again, also on a busy machine.
const CHECK_DELAY_MS = 300;
// So many events close together are a burst (a branch switch, a build), in which the system can drop some.
const BURST_EVENTS = 10;
const FOLDERS_AT_ONCE = 16;
const FILES_AT_ONCE = 256;
// Temporary files of editors, which chokidar leaves out as well.
const isEditorFile = (file) => /(?:\.sw[px]|~)$/.test(file) || (file.endsWith('.tmp') && file.includes('.subl'));
const STATE = Symbol('watched files');
const require = createRequire(import.meta.url);
// chokidar is an ES module. Node.js requires one from 22.12 on (process.features.require_module, which an older one
// lacks or reports as false); before that it can only be imported, so there it loads with this module.
const imported = process.features.require_module ? null : (await import('chokidar')).default;

/** chokidar.watch(...). chokidar loads with the first watcher that needs it: a process that watches nothing, or only
 * with the directory notifications of Windows, never does. Mirage's fallback uses this one too, not a second copy. */
export const chokidarWatch = (...watched) => (imported ?? require('chokidar').default).watch(...watched);
const live = new Set();

const stampOf = (stat) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;

function statOf(file) {
  try {
    const stat = fs.statSync(file);
    return stat.isDirectory() ? null : stat;
  } catch {
    return null;
  }
}

/** The folder a symbolic link leads to, unless it leads back to a folder above it. */
async function followed(file, targets) {
  const target = await fs.promises.realpath(file);
  return targets.some((above) => isOrAbove(target, above)) ? null : [...targets, target];
}

/** When the link `file` was made; 0 for what is no link. A new one can lead to old files. */
const linkedAt = async (file) => {
  const entry = await fs.promises.lstat(file);
  return entry.isSymbolicLink() ? entry.ctimeMs : 0;
};

async function readEntry(file, entry, item, walk) {
  const { folders, ignored, depth } = walk;
  if (isEditorFile(file) || ignored(file, entry)) return;
  if (!entry.isDirectory() && !entry.isSymbolicLink()) {
    if (entry.isFile()) walk.find(file, await fs.promises.stat(file), item.linked);
    return;
  }
  let { targets, linked } = item;
  if (entry.isSymbolicLink()) {
    walk.links.push(file);
    const stat = await fs.promises.stat(file);
    if (ignored(file, stat)) return;
    linked = Math.max(linked, await linkedAt(file));
    if (!stat.isDirectory()) {
      walk.find(file, stat, linked);
      return;
    }
    targets = await followed(file, item.targets);
  }
  if (targets && item.level < depth) folders.push({ folder: file, level: item.level + 1, targets, linked });
}

/** Notes that `at` could not be read, unless there is nothing. A busy system refuses a look now and then. */
const noteUnread = (walk, at) => (error) => {
  if (!isAbsent(error)) walk.unread.add(at);
  return null;
};

async function readFolder(item, walk) {
  const entries =
    (await fs.promises.readdir(item.folder, { withFileTypes: true }).catch(noteUnread(walk, item.folder))) ?? [];
  for (let index = 0; index < entries.length && !walk.stopped(); index += FILES_AT_ONCE)
    await Promise.all(
      entries
        .slice(index, index + FILES_AT_ONCE)
        .map((entry) => [entry, path.join(item.folder, entry.name)])
        .map(([entry, file]) => readEntry(file, entry, item, walk).catch(noteUnread(walk, file))),
    );
}

/** The files below `roots` that `ignored` leaves in (`found`: Map of path to Stats), those that a link made after `since`
 * leads to (`relinked`), the links below the roots, and what could not be read (`unread`: files, or folders with all that
 * is in them). */
async function watchedFiles(roots, { ignored = () => false, depth = Infinity, stopped, since }) {
  const walk = { found: new Map(), relinked: new Set(), unread: new Set(), links: [], folders: [] };
  Object.assign(walk, { ignored, depth, stopped });
  walk.find = (file, stat, linked) => {
    walk.found.set(file, stat);
    if (linked > since + 1) walk.relinked.add(file);
  };
  for (const root of new Set(roots.map((item) => path.resolve(item)))) {
    const stat = await fs.promises.stat(root).catch(noteUnread(walk, root));
    if (!stat || ignored(root, stat)) continue;
    const linked = await linkedAt(root).catch(() => 0);
    if (stat.isDirectory()) {
      const targets = [await fs.promises.realpath(root).catch(() => root)];
      walk.folders.push({ folder: root, level: 0, targets, linked });
    } else walk.find(root, stat, linked);
  }
  const seen = new Set();
  while (walk.folders.length && !stopped()) {
    const next = walk.folders.splice(0, FOLDERS_AT_ONCE).filter((item) => !seen.has(item.folder));
    for (const item of next) seen.add(item.folder);
    await Promise.all(next.map((item) => readFolder(item, walk)));
  }
  return walk;
}

/** Whether `file` or a folder above it is in `unread`. */
function isUnread(unread, file) {
  if (!unread.size) return false;
  for (let at = file; ; at = path.dirname(at)) {
    if (unread.has(at)) return true;
    if (at === path.dirname(at)) return false;
  }
}

/** Tells every other watcher that a watch opened or closed, which can lose an event where they share one stream. */
function watchesChanged(except, sharedStream) {
  if (sharedStream) for (const later of live) if (later !== except) later();
}

/** The watcher underneath: chokidar. Only macOS has one watch for a whole folder tree, which a link must not divide into
 * one for each folder below it. chokidar does not use it with a `depth` or when it polls. `platform` and `watch`
 * (chokidar.watch) are for tests. */
export function watchPaths(paths, options, { platform = process.platform, watch = chokidarWatch } = {}) {
  if (platform === 'darwin' && options?.depth === undefined && !polls(options))
    return watchLinkedFolders([paths].flat().filter(Boolean), options, { watch });
  return watch(paths, watchOptions(paths, options));
}

/**
 * chokidar.watch(roots, options) that also emits `all` for a change that was not reported (see above); `check()` does
 * the comparison at once. A file is announced once, whichever way it was noticed.
 *
 * `since` (milliseconds): when the reader of these files began to read them. A file changed after that and before the
 * watcher was ready is announced. Without it that starts when the watcher is ready.
 * `previous`: the watcher this one replaces. What it did not announce any more, this one does.
 * `lost` is emitted at once when the watcher underneath reports that it lost changes: a reader that relies on the
 * reported files alone has to read all of them again, until `compared`: the comparison has named every changed file. It
 * can also find none, so `lost` is no reason to read anything by itself.
 * `create` is the watcher underneath, `sharedStream` whether other watches can lose its events.
 */
export function watchFiles(
  roots,
  options = {},
  { since, previous, create, checkDelay = CHECK_DELAY_MS, sharedStream = process.platform === 'darwin' } = {},
) {
  const watched = [roots].flat().filter(Boolean);
  const inner = (create ?? watchPaths)(watched, options);
  const events = new EventEmitter();
  const before = previous?.[STATE];
  // `known`: the stamp of each file as its reader was last told, or found it. A replaced watcher hands it over.
  const state = { known: before?.known ?? new Map(), since, checked: false };
  if (before && !before.checked) state.since = Math.min(before.since ?? Infinity, since ?? Infinity);
  events[STATE] = state;
  const { known } = state;
  // Changes that check() announced and the watcher underneath may still report.
  const announced = new Map();
  const settleMs = options.awaitWriteFinish?.stabilityThreshold ?? 0;
  let closed = false,
    ready = false,
    failed = false,
    timer = null,
    running = null,
    losses = 0,
    // A file of a new root can be older than the reading of the sources, and unknown all the same.
    replaced = false,
    // Nor does the age of a file say anything that a new link leads to, or that took the place of another one.
    relinked = new Set(),
    // What the last comparison could not read.
    unread = new Set(),
    burst = { events: 0, last: 0 };
  // The comparison after `ready` covers what happens before it.
  const later = () => {
    if (closed || !ready) return;
    clearTimeout(timer);
    // A comparison that runs may have passed the file already: another one follows it.
    timer = setTimeout(() => (running ? running.then(later) : events.check()), checkDelay);
    timer.unref();
  };
  const lost = () => {
    if (closed || !ready) return;
    losses++;
    events.emit('lost');
    later();
  };
  const countEvent = () => {
    const now = Date.now();
    burst = { events: now - burst.last > checkDelay ? 1 : burst.events + 1, last: now };
    if (burst.events >= BURST_EVENTS) later();
  };
  const wasRead = (file, stamp, stat) =>
    stamp === undefined && !replaced && !relinked.has(file) && stat.ctimeMs <= state.since + 1;
  const announce = (event, file, stat) => {
    if (stat) known.set(file, stampOf(stat));
    else known.delete(file);
    announced.set(file, stat ? stampOf(stat) : null);
    events.emit('all', event, file, ...(stat ? [stat] : []));
  };
  /** Announces `file` when its reader has not seen its present content; false while it is still being written. */
  const compare = (file, isWatched) => {
    const stat = statOf(file);
    const stamp = known.get(file);
    if (!stat) {
      if (stamp !== undefined && isGone(file)) announce('unlink', file);
      return true;
    }
    if (!isWatched) return known.delete(file);
    if (stampOf(stat) === stamp) return true;
    // One millisecond: `since` is a whole number, file times are not.
    if (wasRead(file, stamp, stat)) {
      known.set(file, stampOf(stat));
      return true;
    }
    // Either side of now: a file written this millisecond has a later time than the whole number of Date.now().
    if (Math.abs(Date.now() - stat.ctimeMs) < settleMs) return false;
    announce(stamp === undefined ? 'add' : 'change', file, stat);
    return true;
  };
  const run = async () => {
    const lossesBefore = losses;
    const walk = await watchedFiles(watched, { ...options, stopped: () => closed, since: state.since });
    if (closed) return;
    const { found } = walk;
    ({ relinked } = walk);
    // What it was not told about a link, it does not watch either.
    inner.relink?.(walk.links);
    let settled = true;
    for (const [file, stat] of found) {
      const stamp = known.get(file);
      if (wasRead(file, stamp, stat)) known.set(file, stampOf(stat));
      else if (stamp !== stampOf(stat)) settled = compare(file, true) && settled;
    }
    // A file that was not read is still one of the sources. It is looked at by itself.
    for (const file of known.keys())
      if (!found.has(file)) settled = compare(file, isUnread(walk.unread, file)) && settled;
    // Another comparison reads what this one could not. What it cannot read either, nobody can for now.
    if ([...walk.unread].some((at) => !unread.has(at))) settled = false;
    ({ unread } = walk);
    state.checked = true;
    if (!settled) later();
    else if (losses === lossesBefore) {
      replaced = false;
      events.emit('compared');
    }
  };
  events.check = () => {
    if (running) return running;
    // This comparison is the one that was still to come.
    clearTimeout(timer);
    running = run()
      .catch((error) => {
        if (!closed) events.emit('error', error);
      })
      .finally(() => {
        running = null;
      });
    return running;
  };
  /** Whether the event of a file is news for its reader. */
  const isNews = (event, file) => {
    const stat = statOf(file);
    const stamp = stat ? stampOf(stat) : null;
    // Removed and there again: a reader that hears of the removal last would drop the file. It is not the file that was
    // read, however old it is.
    if (event === 'unlink' && stat) {
      relinked.add(file);
      if (!compare(file, true)) later();
      return false;
    }
    // A folder that became a file: the files that were in it are not always reported.
    if (event === 'change' && !known.has(file)) later();
    const repeated = announced.get(file) === stamp;
    announced.delete(file);
    if (repeated) return false;
    if (stamp) known.set(file, stamp);
    else known.delete(file);
    return true;
  };
  inner.on('all', (event, file, ...rest) => {
    if (closed) return;
    countEvent();
    if (event !== 'addDir' && event !== 'unlinkDir' && !isNews(event, path.resolve(file))) return;
    // Nor is the file that took the place of a folder.
    if (event === 'unlinkDir') later();
    events.emit('all', event, file, ...rest);
  });
  // A notice without a name (a full buffer), a changed folder (macOS: scan it again) and an error all mean: anything may
  // have changed. A new, renamed or removed folder is ordinary work. So is a changed one right after the start: a root
  // that was just created is reported like that, and the first comparison is still to come.
  inner.on('raw', (event, name, details) => {
    if (closed) return;
    const file = typeof name === 'string' ? path.resolve(details?.watchedPath ?? '', name) : null;
    if (!file) lost();
    else if (isFolder(file) && !options.ignored?.(file)) {
      if (event === 'change' && state.checked) lost();
      else later();
    }
    events.emit('raw', event, name, details);
  });
  inner.on('error', (error) => {
    if (closed) return;
    failed ||= !ready;
    lost();
    events.emit('error', error);
  });
  inner.on('lost', (reason) => {
    replaced ||= reason === 'replaced';
    lost();
  });
  inner.on('rewatched', () => {
    later();
    watchesChanged(later, sharedStream);
  });
  inner.on('ready', () => {
    if (closed) return;
    // The watcher underneath started again: what happened in between was not reported.
    if (ready) {
      lost();
      return;
    }
    state.since ??= Date.now();
    ready = true;
    later();
    watchesChanged(later, sharedStream);
    events.emit('ready');
    // Its reader may have gone on after the error, without a watcher.
    if (failed) lost();
  });
  events.add = (paths) => {
    if (closed) return events;
    watched.push(...[paths].flat());
    inner.add(paths);
    later();
    watchesChanged(later, sharedStream);
    return events;
  };
  events.getWatched = () => inner.getWatched?.() ?? {};
  events.nativeWatchCount = () => inner.nativeWatchCount?.() ?? 0;
  // Closing again closes the watcher underneath again: a failed close can be retried.
  events.close = async () => {
    closed = true;
    live.delete(later);
    clearTimeout(timer);
    try {
      await inner.close();
    } finally {
      watchesChanged(later, sharedStream);
    }
    await running;
  };
  live.add(later);
  return events;
}
