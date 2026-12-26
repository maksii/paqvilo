// One path can have several spellings: through a symbolic link, a junction, a substituted drive or a Windows 8.3 short
// name. A file watcher reports the spelling its root was given, the source scan keeps the real one.
import fs from 'node:fs';
import path from 'node:path';

const keyOf = (value) => path.resolve(value).toLowerCase();

/** The real path. What does not exist (a deleted file) keeps its name below the real path of the nearest folder that does. */
export function realPath(value) {
  const missing = [];
  for (let current = path.resolve(value); ; current = path.dirname(current)) {
    try {
      return path.join(fs.realpathSync.native(current), ...missing);
    } catch {
      if (path.dirname(current) === current) return path.resolve(value);
      missing.unshift(path.basename(current));
    }
  }
}

/** The spellings of a path to compare with: as given and real, in lower case. */
export const spellings = (value) => [...new Set([keyOf(value), keyOf(realPath(value))])];

/** True when a path (one of its `spellings`) is one of the folders (theirs) or lies below it. */
export const liesWithin = (paths, folders) =>
  paths.some((file) => folders.some((folder) => file === folder || file.startsWith(folder + path.sep)));
