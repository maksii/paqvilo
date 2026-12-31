// What a path is on disk, asked once in a command that keeps its first answers (config.mjs withCatalogueReads): such a
// command compares the same few folders and files with every record it reads. In any other command, and outside one,
// these are the functions of local-file.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { firstAnswersOf } from './config.mjs';
import { canonicalPath as canonicalPathNow, samePath as samePathNow } from './local-file.mjs';

/** The canonical path the command keeps for the existing path `file` (resolved), or undefined. */
const keptCanonical = (file) => firstAnswersOf('canonical paths')?.get(file);

/**
 * local-file.mjs canonicalPath. Only an existing path is kept: a part that does not exist keeps its name as written,
 * and gets the name it is stored with once it is created.
 */
export function canonicalPath(file) {
  const kept = firstAnswersOf('canonical paths');
  if (!kept) return canonicalPathNow(file);
  const asked = path.resolve(file);
  const known = kept.get(asked);
  if (known !== undefined) return known;
  const canonical = canonicalPathNow(asked);
  if (fs.existsSync(asked)) kept.set(asked, canonical);
  return canonical;
}

/**
 * local-file.mjs samePath. Two spellings with one canonical path are one. Two with different ones are compared by the
 * number of the file, which only two existing paths have: that comparison is kept for the pair.
 */
export function samePath(a, b) {
  const kept = firstAnswersOf('same paths');
  if (!kept || !a || !b) return samePathNow(a, b);
  if (canonicalPath(a) === canonicalPath(b)) return true;
  const [first, second] = [path.resolve(a), path.resolve(b)];
  // A path that is not kept does not exist: it has no number, and is no other path.
  if (keptCanonical(first) === undefined || keptCanonical(second) === undefined) return false;
  const pair = `${first}\0${second}`;
  if (!kept.has(pair)) kept.set(pair, samePathNow(first, second));
  return kept.get(pair);
}
