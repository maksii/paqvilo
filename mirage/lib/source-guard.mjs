// The source guard of an expected console message or page error: the defect in the portal sources that causes it. When the
// sources no longer hold the defect, the entry stops applying and the report says that it can be deleted.
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertKnownOptions } from './known-options.mjs';

const GUARD_KEYS = ['file', 'contains', 'notContains'];
/** The option of each list of entries, with the start of the ids that its entries get. */
const ID_PREFIXES = { expectedConsole: 'expected-console', expectedPageErrors: 'expected-page-error' };
/** The id of an entry in reports and refusals: its own, or its place in its list. */
export const allowanceId = (listName, entry, index) => entry.id ?? `${ID_PREFIXES[listName]}-${index + 1}`;
const list = (value) => [value].flat();
const isText = (value) => typeof value === 'string' && value.trim() !== '';

/** A path below a source folder with "/" separators, so that a guard reads nothing else. */
const isSourcePath = (file) =>
  isText(file) &&
  !/[\\:\0]/.test(file) &&
  !file.startsWith('/') &&
  file.split('/').every((part) => part !== '' && part !== '.' && part !== '..');

/** Throws unless `guard` is one source guard or a list of them. */
export function validateSourceGuard(label, guard) {
  const guards = list(guard);
  if (!guards.length) throw new Error(`${label} must not be an empty list.`);
  for (const entry of guards) {
    assertKnownOptions(label, entry ?? null, GUARD_KEYS);
    const { file, contains, notContains } = entry;
    if (!list(file).length || !list(file).every(isSourcePath))
      throw new Error(`${label}.file must be a path inside the source folders, relative and with / separators.`);
    if ((contains === undefined) === (notContains === undefined))
      throw new Error(`${label} needs either contains or notContains, not both.`);
    const wanted = contains ?? notContains;
    if (!isText(wanted) && !(wanted instanceof RegExp))
      throw new Error(`${label} looks for a text or a regular expression.`);
  }
}

async function realRoot(root) {
  try {
    return await fs.realpath(root);
  } catch (error) {
    throw new Error(`sourceRoots: the folder ${root} cannot be read (${error.code}).`, { cause: error });
  }
}

/** The texts of `file` in the source folders that have it. A link that leads out of its folder is refused. */
async function sourceTexts(file, roots) {
  const texts = [];
  for (const root of roots) {
    const real = await fs.realpath(path.join(root, file)).catch((error) => {
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
      throw error;
    });
    if (real === null) continue;
    if (!real.startsWith(root.endsWith(path.sep) ? root : root + path.sep))
      throw new Error(`sourceGuard: ${file} leads out of its source folder.`);
    // A checkout can have other line ends than the one the guard was written against.
    texts.push((await fs.readFile(real, 'utf8')).replaceAll('\r\n', '\n'));
  }
  return texts;
}

const found = (text, wanted) =>
  wanted instanceof RegExp ? text.search(wanted) >= 0 : text.includes(wanted.replaceAll('\r\n', '\n'));
const shown = (wanted) => (wanted instanceof RegExp ? String(wanted) : JSON.stringify(wanted));

/** Why the defect is gone, or null while one of the files still has it. */
async function goneReason({ file, contains, notContains }, roots) {
  const files = list(file);
  const texts = (await Promise.all(files.map((name) => sourceTexts(name, roots)))).flat();
  const names = files.join(', ');
  if (!texts.length) return `the sources have no file ${names}`;
  if (contains !== undefined)
    return texts.some((text) => found(text, contains)) ? null : `${names} no longer contains ${shown(contains)}`;
  return texts.some((text) => !found(text, notContains)) ? null : `${names} now contains ${shown(notContains)}`;
}

/** Throws unless `sourceRoots` is usable; returns whether an entry has a guard to look up in it. */
export function checkSourceRoots(lists, sourceRoots) {
  if (sourceRoots !== undefined && (!Array.isArray(sourceRoots) || !sourceRoots.every(isText)))
    throw new TypeError('sourceRoots must be a list of folder paths.');
  const guarded = Object.values(lists).some((entries) => entries.some((entry) => entry.sourceGuard !== undefined));
  if (guarded && !sourceRoots?.length)
    throw new TypeError('An entry with a sourceGuard needs sourceRoots, the folders of the portal sources under test.');
  return guarded;
}

/**
 * Splits validated entries by their source guards. `lists` holds `expectedConsole` and `expectedPageErrors`; every guard
 * of an entry must hold. Returns `{ active, unneeded }`: the lists without the entries whose defect is gone, each entry
 * with its id, and those as `{ id, list, reason, message }`.
 */
export async function applySourceGuards(lists, sourceRoots) {
  if (!checkSourceRoots(lists, sourceRoots)) return { active: lists, unneeded: [] };
  const roots = await Promise.all(sourceRoots.map(realRoot));
  const active = {};
  const unneeded = [];
  for (const [name, entries] of Object.entries(lists)) {
    active[name] = [];
    for (const [index, entry] of entries.entries()) {
      const id = allowanceId(name, entry, index);
      const reasons = await Promise.all(list(entry.sourceGuard ?? []).map((guard) => goneReason(guard, roots)));
      const reason = reasons.filter(Boolean).join('; ');
      if (!reason) active[name].push({ ...entry, id });
      else
        unneeded.push({
          id,
          list: name,
          reason,
          message: `Allowance no longer needed: ${reason}. Delete ${id} from ${name}.`,
        });
    }
  }
  return { active, unneeded };
}
