// A stand-in for chokidar on macOS that works the same on every system. It reads real folders and counts the watches that
// chokidar opens there: one for a folder tree, and one for each folder below a link that it follows itself. It reports a
// change when the test names it. With `atomic`, as chokidar does by default, it holds the removal of a file back: it says
// `change` when it finds the file again meanwhile, and otherwise reports the removal at `settle()`. `begin(start)` decides
// when a new watcher reads its folder and becomes ready.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const isInside = (folder, file) => file === folder || file.startsWith(folder + path.sep);
const slashed = (file) => file.split(path.sep).join('/');

export function recordedChokidar({ atomic = false, begin = queueMicrotask } = {}) {
  const watchers = [];
  let opened = 0,
    closed = 0;

  const watch = (roots, options) => {
    const watcher = new EventEmitter();
    const tree = new Map();
    let watches = 0,
      announce = !options.ignoreInitial;
    const openWatch = () => {
      watches++;
      opened++;
    };
    const held = new Set();
    const emit = (event, file, ...rest) => {
      if (!announce) return;
      if (atomic && event === 'unlink') held.add(file);
      else watcher.emit('all', event === 'add' && held.delete(file) ? 'change' : event, file, ...rest);
    };
    watcher.settle = () => {
      for (const file of held) if (held.delete(file)) watcher.emit('all', 'unlink', file);
    };
    const isIgnored = (file, stat) => Boolean(options.ignored?.(slashed(file), stat));
    const readFolder = (folder, followed, targets) => {
      if (followed) openWatch();
      tree.set(folder, []);
      emit('addDir', folder, fs.statSync(folder));
      for (const name of fs.readdirSync(folder).sort()) read(path.join(folder, name), followed, targets);
    };
    const read = (file, followed = false, targets = []) => {
      const entry = fs.lstatSync(file);
      if (isIgnored(file, entry)) return;
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat) return;
      tree.get(path.dirname(file))?.push(path.basename(file));
      if (!stat.isDirectory()) {
        emit('add', file, stat);
        return;
      }
      const target = fs.realpathSync.native(file);
      if (!targets.includes(target)) readFolder(file, followed || entry.isSymbolicLink(), [...targets, target]);
    };
    const remove = (file) => {
      const content = tree.get(file);
      for (const name of content ?? []) remove(path.join(file, name));
      tree.delete(file);
      const folder = path.dirname(file);
      if (tree.has(folder))
        tree.set(
          folder,
          tree.get(folder).filter((name) => name !== path.basename(file)),
        );
      emit(content ? 'unlinkDir' : 'unlink', file);
    };
    // As chokidar: first the raw notice, then the filter with the name alone, then a look at the file.
    watcher.changed = (file) => {
      const root = roots.find((item) => isInside(item, file));
      if (!root) return;
      watcher.emit('raw', 'rename', path.relative(root, file), { watchedPath: root });
      let above = root;
      const folders = file === root ? '' : path.relative(root, path.dirname(file));
      for (const name of folders.split(path.sep).filter(Boolean)) {
        above = path.join(above, name);
        if (isIgnored(above)) return;
      }
      if (isIgnored(file)) return;
      const known = tree.get(path.dirname(file))?.includes(path.basename(file));
      const entry = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!entry) {
        if (known) remove(file);
      } else if (!known) read(file);
      else if (!isIgnored(file, entry)) {
        if (entry.isSymbolicLink()) {
          // A link took the place of the file: it removes the file, and reads the link as a new one.
          remove(file);
          read(file);
        } else emit('change', file, entry);
      }
    };
    watcher.getWatched = () => Object.fromEntries([...tree].map(([folder, names]) => [folder, [...names]]));
    watcher.close = async () => {
      closed += watches;
      watches = 0;
    };
    watchers.push(watcher);
    begin(() => {
      for (const root of roots) {
        if (!fs.lstatSync(root).isSymbolicLink()) openWatch();
        // chokidar knows a root as an entry of its folder.
        if (!tree.has(path.dirname(root))) tree.set(path.dirname(root), []);
        read(root);
      }
      announce = true;
      watcher.emit('ready');
    });
    return watcher;
  };
  return {
    watch,
    opened: () => opened,
    closed: () => closed,
    /** The system reports a change of the real path `file`. */
    changed(file) {
      for (const watcher of [...watchers]) watcher.changed(file);
    },
    /** The time in which a removed file can come back is over. */
    settle() {
      for (const watcher of watchers) watcher.settle();
    },
  };
}
