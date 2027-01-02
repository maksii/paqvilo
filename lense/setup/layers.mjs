// A shared file never takes a value from a personal file. The page shows the merged configuration in its guided forms,
// so a save that sends a whole list or mapping is checked against what the personal files say at the same place.
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { mergedSite } from '../../mirage/lib/merge-settings.mjs';

const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
// These keys take one of a few fixed words, so equal words in two files do not show where a value came from.
const WORDS = new Set([
  'kind',
  'level',
  'presentation',
  'presetMode',
  'presetConfiguration',
  'solutionOrder',
  'dataModel',
  'authorizationModel',
  'bootstrapVersion',
  'scope',
  'channel',
  'mode',
  'activation',
]);
// A switch or a 0 ("pick a free port") tells nothing about a person or a computer.
const tells = (key, value) =>
  value !== null && value !== '' && value !== 0 && typeof value !== 'boolean' && !WORDS.has(key);

/** `name: https://…` is short for `name: { url: https://… }`. */
function longEnvironments(site) {
  if (!plain(site?.environments)) return site;
  const environments = Object.fromEntries(
    Object.entries(site.environments).map(([name, value]) => [
      name,
      typeof value === 'string' ? { url: value } : value,
    ]),
  );
  return { ...site, environments };
}

/** A catalogue document with every site's personal settings at the place they reach that site. */
function reachingSites(personal, root) {
  const sites = {};
  for (const id of Object.keys({ ...root.sites, ...personal.sites })) {
    let value = longEnvironments(personal.defaults ?? {});
    for (const [name, organization] of Object.entries(root.organizations ?? {})) {
      if (!organization?.portals?.includes(id)) continue;
      const mirage = { ...personal.organizations?.[name] };
      // These two describe the organization itself and reach no site.
      delete mirage.portals;
      delete mirage.stateFile;
      value = mergedSite(value, { mirage });
    }
    sites[id] = mergedSite(value, longEnvironments(personal.sites?.[id] ?? {}));
  }
  return { ...personal, sites };
}

const normalized = (root) =>
  plain(root?.sites)
    ? {
        ...root,
        sites: Object.fromEntries(Object.entries(root.sites).map(([id, site]) => [id, longEnvironments(site)])),
      }
    : (root ?? {});

// A list entry can name a file or folder as a text or in one of these keys, and the page writes `{ id, path }` for either.
const FILE_KEYS = ['path', 'source', 'root', 'sourceRoot', 'module'];
function namedFile({ value, folder }) {
  const name = typeof value === 'string' ? value : FILE_KEYS.map((key) => value?.[key]).find(Boolean);
  return typeof name === 'string' ? path.resolve(folder, name) : null;
}
/** Whether two list entries, each with the folder of its file, are equal or name one file. */
function sameEntry(left, right) {
  if (isDeepStrictEqual(left.value, right.value)) return true;
  const file = namedFile(left);
  return file !== null && file === namedFile(right);
}
const entries = ({ value, folder }) => (Array.isArray(value) ? value.map((item) => ({ value: item, folder })) : []);
const child = ({ value, folder }, key) => ({ value: value?.[key], folder });

/**
 * The places of `after` that hold a value of `personal` which no document of `known` (the shared ones, as they are) has
 * there. Each of them is `{ value, folder }`: relative paths start at the folder of their file.
 */
function copied(known, after, personal, place) {
  if (Array.isArray(personal.value)) {
    const old = known.flatMap(entries);
    const taken = (item) =>
      tells(place.at(-1), item.value) &&
      entries(personal).some((mine) => sameEntry(mine, item)) &&
      !old.some((kept) => sameEntry(kept, item));
    return entries(after).some(taken) ? [place] : [];
  }
  if (plain(personal.value))
    return plain(after.value)
      ? Object.keys(personal.value)
          .filter((key) => Object.hasOwn(after.value, key))
          .flatMap((key) =>
            copied(
              known.map((document) => child(document, key)),
              child(after, key),
              child(personal, key),
              [...place, key],
            ),
          )
      : [];
  const same =
    isDeepStrictEqual(after.value, personal.value) && !known.some(({ value }) => isDeepStrictEqual(value, after.value));
  return same && tells(place.at(-1), personal.value) ? [place] : [];
}

const at = (value, place) => place.reduce((holder, key) => holder?.[key], value);
// A single value is what the person typed; a list, a mapping or a YAML box can carry what the page showed them.
const carriesShownValues = (edit) => edit?.op === 'set' && (edit.yaml !== undefined || typeof edit.value === 'object');

/**
 * The settings of the shared document `after` that a guided edit would take from the personal document `personal`
 * (catalogue or project shape); `before` is the shared document as it is. `known` are other shared settings that reach the
 * same place, such as those of the catalogue that a project extends. All are `{ value, folder }`.
 */
export function personalCopies({ before, after, personal, known = [], operations }) {
  if (!plain(personal.value)) return [];
  const next = normalized(after.value);
  const sites = plain(after.value?.sites) || plain(personal.value.sites);
  const mine = sites ? reachingSites(personal.value, next) : personal.value;
  const shared = [{ ...before, value: normalized(before.value) }, ...known];
  // What the shared file sets for every site or for an organization is no personal value on one of its sites.
  if (sites) shared.push({ ...before, value: reachingSites(before.value ?? {}, next) });
  const pick = ({ value, folder }, place) => ({ value: at(value, place), folder });
  return operations
    .filter(carriesShownValues)
    .flatMap(({ path: place }) =>
      copied(
        shared.map((document) => pick(document, place)),
        pick({ ...after, value: next }, place),
        pick({ ...personal, value: mine }, place),
        place,
      ),
    )
    .map((place) => place.join('.'));
}
