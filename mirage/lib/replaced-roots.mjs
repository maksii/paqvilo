import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const CHECK_INTERVAL_MS = 1000;

const statOf = (target) => {
  try {
    return fs.statSync(target, { bigint: true });
  } catch {
    return null;
  }
};
const realPathOf = (target) => {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return null;
  }
};
// The folder itself, not its content: a link counts as the folder it leads to. A save can replace a file, so what counts
// there is only where it lies, which is elsewhere when a link leads to another file.
const identityOf = (target) => {
  const info = statOf(target);
  return info?.isDirectory() ? `${info.dev}:${info.ino}` : info && realPathOf(target);
};
const contains = (folder, target) => {
  const relative = path.relative(folder, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

/** What to compare: every folder root, and a file root that lies in no folder root together with its folder. */
function comparedPaths(roots) {
  const kinds = roots.map((root) => ({ root, isFile: Boolean(statOf(root)?.isFile()) }));
  const folders = kinds.filter((item) => !item.isFile).map((item) => item.root);
  const files = kinds
    .filter((item) => item.isFile && !folders.some((folder) => contains(folder, item.root)))
    .flatMap((item) => [item.root, path.dirname(item.root)]);
  return new Set([...folders, ...files]);
}

/**
 * A watcher of `roots` that survives a replaced root: a checkout or an export tool that renames or deletes the folder (or
 * one above it, or retargets a link) and puts another one in its place. Watches made by `create` stay with the old folder.
 * The same holds for a file root that is a link, when it leads to another file.
 * Each identity is read once a second. When it changed, or the folder came back, the watches are made again and every
 * root is reported, because a change elsewhere can fall between the two; `replaced` follows.
 */
export function watchReplacedRoots(initialRoots, create, { interval = CHECK_INTERVAL_MS } = {}) {
  const roots = [...initialRoots];
  const resolved = () => [...new Set(roots.filter(Boolean).map((root) => path.resolve(root)))];
  let watched = resolved();
  const events = new EventEmitter();
  const identities = new Map([...comparedPaths(watched)].map((folder) => [folder, identityOf(folder)]));
  const missing = new Set();
  let inner,
    retired = Promise.resolve(),
    closed = false,
    checking = Promise.resolve();

  const attach = () => {
    const current = create(roots);
    inner = current;
    const forward = (name) =>
      current.on(name, (...args) => {
        if (closed || inner !== current) return;
        // The folder can be back before the next comparison, as the same one.
        if (name === 'all' && args[0] === 'unlinkDir' && identities.get(path.resolve(args[1])))
          missing.add(path.resolve(args[1]));
        events.emit(name, ...args);
      });
    for (const name of ['error', 'all', 'raw', 'lost', 'rewatched']) forward(name);
    return current;
  };
  const replacedFolders = () => {
    let replaced = false;
    for (const [folder, known] of identities) {
      const identity = identityOf(folder);
      if (!identity) {
        if (known) missing.add(folder);
        continue;
      }
      // A folder that did not exist when the watches were made is found by them.
      if (known && (identity !== known || missing.has(folder))) replaced = true;
      missing.delete(folder);
      identities.set(folder, identity);
    }
    return replaced;
  };
  const compare = async () => {
    if (closed || !replacedFolders()) return;
    const previous = inner;
    const current = attach();
    retired = previous.close();
    await Promise.all([retired, new Promise((resolve) => current.once('ready', resolve))]);
    if (closed) return;
    for (const root of watched) {
      const info = statOf(root);
      if (info) events.emit('all', info.isDirectory() ? 'addDir' : 'add', root);
    }
    events.emit('replaced');
  };
  const check = () => {
    checking = checking.then(compare).catch((error) => {
      if (!closed) events.emit('error', error);
    });
    return checking;
  };

  attach().once('ready', () => {
    if (closed) return;
    events.emit('ready');
    void check();
  });
  const compareLater = (folder) => fs.watchFile(folder, { persistent: false, interval }, check);
  for (const folder of identities.keys()) compareLater(folder);
  events.add = (added) => {
    if (closed) return events;
    const more = [added].flat();
    roots.push(...more);
    watched = resolved();
    inner.add(more);
    for (const folder of comparedPaths(watched))
      if (!identities.has(folder)) {
        identities.set(folder, identityOf(folder));
        compareLater(folder);
      }
    return events;
  };
  events.getWatched = () => inner.getWatched?.() ?? {};
  events.relink = (links) => inner.relink?.(links);
  events.close = async () => {
    closed = true;
    for (const folder of identities.keys()) fs.unwatchFile(folder, check);
    await Promise.all([retired, inner.close()]);
  };
  return events;
}
