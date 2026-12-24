// Watches linked folders by their real path. On macOS chokidar opens one watch for a whole folder tree, but one for every
// folder below a symbolic link. Closing those one by one takes seconds and blocks the process. So each linked folder, a
// root or a link inside one, gets a chokidar watcher of its own on the folder it leads to, and its paths are reported
// below the link, as they were configured. A linked file gets one too: chokidar follows a link once, and reports nothing
// more after its target was deleted and created again.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';

// How often a link inside a root is looked at whose target does not exist.
const MISSING_INTERVAL_MS = 1000;

export const isOrAbove = (folder, file) =>
  file === folder || file.startsWith(folder.endsWith(path.sep) ? folder : folder + path.sep);

// The looks below run in the callbacks of the watches, where an error ends the process, so none of them may throw.
// These codes say that there is nothing: also below a file, or below a link that leads to itself. Any other error (no
// permission) says that nobody can tell.
const ABSENT = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);
export const isAbsent = (error) => ABSENT.has(error.code);
const statOf = (file) => {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
};
/** Whether there is nothing at `file` any more; false for what only cannot be read. */
export const isGone = (file) => {
  try {
    fs.statSync(file);
    return false;
  } catch (error) {
    return isAbsent(error);
  }
};
/** Whether `file` is a link; null when nobody can tell. */
const linkState = (file) => {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch (error) {
    return isAbsent(error) ? false : null;
  }
};
const isLink = (file) => linkState(file) === true;
const targetOf = (link) => {
  try {
    return fs.readlinkSync(link);
  } catch {
    return null;
  }
};

/** The real path of `file`; for one that does not exist (yet), the path it will have. */
function realPathOf(file, hops = 40) {
  try {
    return fs.realpathSync.native(file);
  } catch {
    const parent = path.dirname(file);
    if (parent === file) return file;
    const folder = realPathOf(parent, hops);
    const target = hops && targetOf(file);
    if (target) return realPathOf(path.resolve(folder, target), hops - 1);
    return path.join(folder, path.basename(file));
  }
}

// A folder has other times as soon as it is filled; it is there or not.
const stampOf = (stat) => (stat?.isFile() ? `${stat.ino}:${stat.size}:${stat.ctimeMs}` : '');

/** The files and folders that a chokidar watcher knows in `root`, each before the folder it lies in. */
function contentOf(watcher, root) {
  const watched = watcher.getWatched();
  if (!watched[root]) return watched[path.dirname(root)]?.includes(path.basename(root)) ? [['unlink', root]] : [];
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

/** chokidar.watch(roots, options) with one watch for each linked folder. Events: `all`, `raw`, `error`, `lost`, `ready`
 * and `rewatched`: a watch opened or closed for a link that changed, which can lose an event where they share one stream.
 * `watch`: chokidar.watch. */
export function watchLinkedFolders(roots, options, { watch }) {
  const events = new EventEmitter();
  // Every chokidar watcher: `link` is the configured path of the linked folder `real`; the watcher of the other roots has
  // neither. `links`: the links found in it, by the path chokidar uses. `missing`: those without a target,
  // with the timer that looks for it. `replaced`: the files that a link has just replaced. `above`: the real folders on
  // the way.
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
  const forgetMissing = (node, at) => {
    clearInterval(node.missing.get(at));
    node.missing.delete(at);
  };
  /** Follows the link `at` as soon as its target exists. chokidar looks at a link only when the link itself changes. */
  const awaitTarget = (node, at) => {
    if (node.missing.has(at)) return;
    const look = () => {
      if (!statOf(at)) return;
      forgetMissing(node, at);
      follow(node, at);
    };
    // Not fs.watchFile(): it says nothing about a target that appears before its own first look.
    node.missing.set(at, setInterval(look, MISSING_INTERVAL_MS).unref());
  };
  const end = (node) => {
    nodes.delete(node);
    for (const at of node.missing.keys()) forgetMissing(node, at);
    const done = node.watcher.close().catch((error) => {
      if (!closed) events.emit('error', error);
    });
    closing.add(done);
    void done.finally(() => {
      closing.delete(done);
      if (ready && !closed) events.emit('rewatched');
    });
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
  // A link that only cannot be looked at stays: it leads there again as soon as its folder can be read.
  const forgetChanged = (node, changed) => {
    const isChanged = (at) => !changed || isOrAbove(changed, at);
    for (const [at, { real }] of node.links) {
      const link = isChanged(at) ? linkState(at) : null;
      if (link === false) forget(node, at);
      else if (link && realPathOf(at) !== real) {
        forget(node, at);
        // At once: chokidar asks for it again only if it looks at the link once more.
        follow(node, at);
      }
    }
    for (const at of node.missing.keys()) if (isChanged(at) && linkState(at) === false) forgetMissing(node, at);
  };
  /** Whether nothing is watched any more at `at`, where a link is now. */
  const leave = (node, at, asked) => {
    const watched = node.watcher.getWatched();
    if (!watched[path.dirname(at)]?.includes(path.basename(at))) return true;
    // A file or folder that a link replaced: chokidar first removes it, and then asks again.
    if (asked) {
      if (!watched[at]) node.replaced.add(at);
      return false;
    }
    for (const [event, file] of contentOf(node.watcher, at)) report(node, event, file);
    return true;
  };
  /** Whether the link `at` in a watched folder leads somewhere, which then has its own watcher. `asked`: by chokidar. */
  const follow = (node, at, asked = true) => {
    const root = node.paths.find((item) => item !== at && isOrAbove(item, at));
    if (closed || !root) return false;
    const target = statOf(at);
    if (!target) {
      awaitTarget(node, at);
      return false;
    }
    const folder = path.dirname(at);
    if (node.ready && !leave(node, at, asked)) return false;
    if (node.replaced.delete(at)) report(node, 'unlink', at);
    const real = realPathOf(at);
    const above = [...node.above, [realPathOf(root), realPathOf(folder)]];
    // A link back to a folder on the way to it ends there.
    if (above.some(([top, bottom]) => isOrAbove(top, real) && isOrAbove(real, bottom))) {
      node.links.set(at, { real });
      if (node.ready) report(node, 'addDir', at, target);
    } else {
      const ignoreInitial = node.ready ? false : node.ignoreInitial;
      node.links.set(at, open([real], { link: nameIn(node, at), real, above, ignoreInitial }));
    }
    return true;
  };
  /** Whether `file`, which `node` reports as removed, is there again through a link that is followed. chokidar holds the
   * removal of a file back for a moment, in which that link has already reported the file. */
  const isBack = (node, file) => [...node.links.keys()].some((at) => isOrAbove(at, file)) && statOf(file) !== null;
  const open = (paths, { link, real, above = [], ignoreInitial = options.ignoreInitial } = {}) => {
    const node = { paths, link, real, above, ignoreInitial, ready: false };
    Object.assign(node, { links: new Map(), missing: new Map(), replaced: new Set() });
    const ignored = (asked, stats) => {
      // chokidar asks with slashes on Windows too.
      const file = path.normalize(asked);
      return (
        Boolean(options.ignored?.(nameIn(node, file), stats)) ||
        node.links.has(file) ||
        Boolean(stats?.isSymbolicLink() && follow(node, file))
      );
    };
    nodes.add(node);
    starting.add(node);
    node.watcher = watch(paths, { ...options, ignoreInitial, ignored });
    const forward = (name, listener) =>
      node.watcher.on(name, (...args) => {
        if (!closed && nodes.has(node)) listener(...args);
      });
    forward('all', (event, file, ...rest) => {
      if (event === 'unlink' && isBack(node, file)) return;
      node.replaced.delete(file);
      report(node, event, file, ...rest);
    });
    for (const name of ['error', 'lost']) forward(name, (...args) => events.emit(name, ...args));
    // chokidar emits this before it looks at the change itself, so it finds a link that leads elsewhere as a new one.
    forward('raw', (event, name, details) => {
      const watchedPath = details?.watchedPath;
      forgetChanged(node, typeof name === 'string' ? path.resolve(watchedPath ?? '', name) : null);
      events.emit('raw', event, name, watchedPath ? { ...details, watchedPath: nameIn(node, watchedPath) } : details);
    });
    forward('ready', () => {
      node.ready = true;
      if (ready) events.emit('rewatched');
      started(node);
    });
    return node;
  };
  events.add = (added) => {
    if (closed) return events;
    const fresh = [added]
      .flat()
      .map((root) => path.resolve(root))
      .filter((root) => !names.has(root));
    for (const root of fresh) names.add(root);
    const linked = new Set(fresh.filter(isLink));
    const plain = [...new Set(fresh)].filter((root) => !linked.has(root));
    if (plain.length) open(plain);
    for (const link of linked) {
      const real = realPathOf(link);
      open([real], { link, real });
    }
    return events;
  };
  /** The nearest configured path above `name` that has a watcher of its own. */
  const ownerOf = (name, owners) => {
    let base = path.dirname(name);
    while (!owners.has(base) && base !== path.dirname(base)) base = path.dirname(base);
    return owners.get(base);
  };
  /** Follows the links that lead elsewhere, and those of `found` that no event named. `found`: every link below the roots.
   * macOS drops an event that falls together with the opening of a watch. */
  events.relink = (found) => {
    if (closed) return;
    for (const node of nodes) forgetChanged(node, null);
    const owners = new Map();
    for (const node of nodes) for (const base of node.link ? [node.link] : node.paths) owners.set(base, node);
    for (const name of found) {
      const node = ownerOf(name, owners);
      const at = node?.link ? path.join(node.real, path.relative(node.link, name)) : name;
      // One that still starts comes to its links itself.
      if (node?.ready && !node.links.has(at) && !node.missing.has(at)) follow(node, at, false);
    }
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
    for (const node of nodes) for (const at of node.missing.keys()) forgetMissing(node, at);
    await Promise.all([...[...nodes].map((node) => node.watcher.close()), ...closing]);
  };
  events.add(roots);
  // Without a root the watcher is ready as well.
  if (!nodes.size) open([]);
  return events;
}
