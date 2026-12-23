// Watches linked folders by their real path. On macOS chokidar opens one watch for a whole folder tree, but one for every
// folder below a symbolic link. Closing those one by one takes seconds and blocks the process. So each linked folder, a
// root or a link inside one, gets a chokidar watcher of its own on the folder it leads to, and its paths are reported
// below the link, as they were configured.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import chokidar from 'chokidar';

export const isOrAbove = (folder, file) =>
  file === folder || file.startsWith(folder.endsWith(path.sep) ? folder : folder + path.sep);

const isLink = (file) => Boolean(fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink());

/** The real path of `file`; for one that does not exist (yet), the path it will have. */
function realPathOf(file, hops = 40) {
  try {
    return fs.realpathSync.native(file);
  } catch {
    const parent = path.dirname(file);
    if (parent === file) return file;
    const folder = realPathOf(parent, hops);
    if (hops && isLink(file)) return realPathOf(path.resolve(folder, fs.readlinkSync(file)), hops - 1);
    return path.join(folder, path.basename(file));
  }
}

const statOf = (file) => {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
};

/** Whether a root is a link to a folder, or to one that does not exist yet. chokidar follows a link to a file itself. */
const isLinkedRoot = (root) => isLink(root) && (statOf(root)?.isDirectory() ?? true);

// A folder has other times as soon as it is filled; it is there or not.
const stampOf = (stat) => (stat?.isFile() ? `${stat.ino}:${stat.size}:${stat.ctimeMs}` : '');

/** The files and folders that a chokidar watcher knows in `root`, each before the folder it lies in. */
function contentOf(watcher, root) {
  const watched = watcher.getWatched();
  return Object.keys(watched)
    .filter((folder) => isOrAbove(root, folder))
    .toSorted((left, right) => right.length - left.length)
    .flatMap((folder) => [
      ...watched[folder]
        .map((name) => path.join(folder, name))
        .filter((file) => !watched[file])
        .map((file) => ['unlink', file]),
      ['unlinkDir', folder],
    ]);
}

/** chokidar.watch(roots, options) with one watch for each linked folder. Events: `all`, `raw`, `error`, `lost`, `ready`. */
export function watchLinkedFolders(roots, options = {}) {
  const events = new EventEmitter();
  // Every chokidar watcher: `link` is the configured path of the linked folder `real`; the watcher of the other roots has
  // neither. `links`: the links to folders found in it, by the path chokidar uses. `above`: the real folders on the way.
  const nodes = new Set();
  const starting = new Set();
  const names = new Set();
  const closing = new Set();
  // The last event of each file that lies in several roots, which several watchers report.
  const last = new Map();
  let ready = false,
    closed = false;

  const nameIn = (node, file) =>
    node.link && isOrAbove(node.real, file) ? path.join(node.link, path.relative(node.real, file)) : file;
  const isRepeated = (node, event, file, stat) => {
    if ([...names].filter((root) => isOrAbove(root, file)).length < 2) return false;
    const before = last.get(file);
    const stamp = stampOf(stat);
    if (before && before.node !== node && before.event === event && before.stamp === stamp) return true;
    last.set(file, { node, event, stamp });
    return false;
  };
  const report = (node, event, file, ...rest) => {
    const name = nameIn(node, file);
    if (!closed && !isRepeated(node, event, name, rest[0])) events.emit('all', event, name, ...rest);
  };
  const started = (node) => {
    if (!starting.delete(node) || starting.size || ready || closed) return;
    ready = true;
    events.emit('ready');
  };
  const end = (node) => {
    nodes.delete(node);
    const done = node.watcher.close().catch((error) => {
      if (!closed) events.emit('error', error);
    });
    closing.add(done);
    void done.finally(() => closing.delete(done));
    started(node);
  };
  /** Reports the content of a link that is gone or leads elsewhere, as chokidar does, and ends its watcher. */
  const forget = (node, at) => {
    const child = node.links.get(at);
    node.links.delete(at);
    if (!child.watcher) {
      report(node, 'unlinkDir', at);
      return;
    }
    for (const inner of child.links.keys()) forget(child, inner);
    for (const [event, file] of contentOf(child.watcher, child.real)) report(child, event, file);
    end(child);
  };
  const forgetChanged = (node, changed) => {
    for (const [at, { real }] of node.links)
      if ((!changed || isOrAbove(changed, at)) && !(isLink(at) && realPathOf(at) === real)) forget(node, at);
  };
  /** Whether the entry `at` of a watched folder is a link to a folder, which then has its own watcher. */
  const follow = (node, at) => {
    const root = node.paths.find((item) => item !== at && isOrAbove(item, at));
    if (closed || !root || !statOf(at)?.isDirectory()) return false;
    const folder = path.dirname(at);
    // A folder that a link replaced: chokidar first reports what is gone, and then asks again.
    if (node.ready && node.watcher.getWatched()[folder]?.includes(path.basename(at))) return false;
    const real = realPathOf(at);
    const above = [...node.above, [realPathOf(root), realPathOf(folder)]];
    // A link back to a folder on the way to it ends there.
    if (above.some(([top, bottom]) => isOrAbove(top, real) && isOrAbove(real, bottom))) {
      node.links.set(at, { real });
      if (node.ready) report(node, 'addDir', at, statOf(at));
    } else {
      const ignoreInitial = node.ready ? false : node.ignoreInitial;
      node.links.set(at, open([real], { link: nameIn(node, at), real, above, ignoreInitial }));
    }
    return true;
  };
  const open = (paths, { link, real, above = [], ignoreInitial = options.ignoreInitial } = {}) => {
    const node = { paths, link, real, above, ignoreInitial, links: new Map(), ready: false };
    const ignored = (file, stats) =>
      Boolean(options.ignored?.(nameIn(node, file), stats)) ||
      node.links.has(file) ||
      Boolean(stats?.isSymbolicLink() && follow(node, file));
    nodes.add(node);
    starting.add(node);
    node.watcher = chokidar.watch(paths, { ...options, ignoreInitial, ignored });
    const forward = (name, listener) =>
      node.watcher.on(name, (...args) => {
        if (!closed && nodes.has(node)) listener(...args);
      });
    forward('all', (event, file, ...rest) => report(node, event, file, ...rest));
    for (const name of ['error', 'lost']) forward(name, (...args) => events.emit(name, ...args));
    // chokidar emits this before it looks at the change itself, so it finds a link that leads elsewhere as a new one.
    forward('raw', (event, name, details) => {
      const watchedPath = details?.watchedPath;
      forgetChanged(node, typeof name === 'string' ? path.resolve(watchedPath ?? '', name) : null);
      events.emit('raw', event, name, watchedPath ? { ...details, watchedPath: nameIn(node, watchedPath) } : details);
    });
    forward('ready', () => {
      node.ready = true;
      started(node);
    });
    return node;
  };
  events.add = (added) => {
    const fresh = [added]
      .flat()
      .map((root) => path.resolve(root))
      .filter((root) => !names.has(root));
    for (const root of fresh) names.add(root);
    const linked = new Set(fresh.filter(isLinkedRoot));
    const plain = [...new Set(fresh)].filter((root) => !linked.has(root));
    if (plain.length) open(plain);
    for (const link of linked) {
      const real = realPathOf(link);
      open([real], { link, real });
    }
    return events;
  };
  events.getWatched = () => {
    const watched = {};
    for (const node of nodes) {
      for (const [folder, content] of Object.entries(node.watcher.getWatched?.() ?? {}))
        if (!node.link || isOrAbove(node.real, folder)) {
          const name = nameIn(node, folder);
          watched[name] = [...new Set([...(watched[name] ?? []), ...content])];
        }
    }
    return watched;
  };
  // Closing again closes the watchers again: a failed close can be retried.
  events.close = async () => {
    closed = true;
    await Promise.all([...[...nodes].map((node) => node.watcher.close()), ...closing]);
  };
  events.add(roots);
  // Without a root the watcher is ready as well.
  if (!nodes.size) open([]);
  return events;
}
