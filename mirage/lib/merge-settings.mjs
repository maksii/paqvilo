// How a personal settings file lies over its shared file: the catalogue's paqvilo.config.local.yml and a project file's
// <name>.local.yml follow the same rules. Mappings merge; a list, a value and null replace. One setting adds up instead:
// the files of `corrections`. Also here: the settings without the `evidence` texts of earlier versions, which have no
// effect (config-evidence.mjs reports them).
import path from 'node:path';

export const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * On merged `observed` settings: the names whose value replaces another value of a layer below. A default stated there
 * decides, so it is not redundant (observed-settings.mjs observedRedundancies).
 */
const REPLACING = Symbol('observed values that replace another layer');
export const replacingObserved = (observed) => observed?.[REPLACING] ?? [];
/** `target` with that mark of the settings `source` it was made from. */
export function keepReplacing(target, source) {
  const names = replacingObserved(source).filter((name) => Object.hasOwn(target ?? {}, name));
  if (names.length) Object.defineProperty(target, REPLACING, { value: names, enumerable: true });
  return target;
}
/** `target` with the mark, for `names` besides those it has: the values of a deployment profile replace the site's. */
export const replacesObserved = (target, names) =>
  keepReplacing(target, { ...target, [REPLACING]: [...new Set([...replacingObserved(target), ...names])] });
function markReplacing(merged, base, over) {
  if (!isPlainObject(base) || !isPlainObject(over)) return;
  const replaced = Object.keys(over).filter((name) => Object.hasOwn(base, name) && base[name] !== over[name]);
  const names = [...new Set([...replacingObserved(base), ...replacingObserved(over), ...replaced])];
  keepReplacing(merged, { [REPLACING]: names });
  // The values of one deployment profile replace those that a layer below states for the same profile.
  for (const [id, values] of Object.entries(isPlainObject(over.profiles) ? over.profiles : {}))
    markReplacing(merged.profiles[id], base.profiles?.[id], values);
}

/** A copy of `observed` settings as written, with the marks of the site's values and of each deployment profile's. */
export function copyObserved(observed) {
  const copy = keepReplacing(structuredClone(observed), observed);
  for (const [id, values] of Object.entries(isPlainObject(observed.profiles) ? observed.profiles : {}))
    if (isPlainObject(values)) keepReplacing(copy.profiles[id], values);
  return copy;
}

const isFileOrList = (value) => Array.isArray(value) || (typeof value === 'string' && /\.\w+$/.test(value));
const isReplacing = (value) => isPlainObject(value) && Object.keys(value).join() === 'replace' && value.replace != null;
const comparablePath = (file) => (typeof file === 'string' ? path.normalize(file) : file);

/**
 * The setting `corrections` of a layer over that of the layer below: its files are added after those below, and a file
 * that is there already is not named again. `{ replace: … }` states the only files, and null leaves out those below.
 * What is neither stays as it is, for the check of the setting to refuse.
 */
export function mergedCorrections(below, over) {
  if (over === undefined) return below;
  if (below === undefined || over === null || !isFileOrList(over)) return over;
  if (below === null) return { replace: over };
  const kept = isReplacing(below) ? below.replace : below;
  if (!isFileOrList(kept)) return below;
  const files = [kept].flat();
  const known = new Set(files.map(comparablePath));
  const all = [...files, ...[over].flat().filter((file) => !known.has(comparablePath(file)))];
  return isReplacing(below) ? { replace: all } : all;
}

/** How names compare that Mirage reads in any letter case and with or without braces: operation keys, variables, IDs. */
export const comparableName = (name) => String(name).replaceAll(/[{}]/g, '').toLowerCase();

/** Maps of several layers by such a name, the lowest first. A later entry replaces the one of its name in any spelling. */
export function mergedByName(...layers) {
  const merged = new Map();
  for (const [name, value] of layers.flatMap((layer) => Object.entries(layer ?? {}))) {
    merged.delete(comparableName(name));
    merged.set(comparableName(name), [name, value]);
  }
  return Object.fromEntries(merged.values());
}

/**
 * Whether a mapping at this path holds the settings of a site: a project file or a `mirage` mapping itself, `mirage` in
 * a catalogue, or an entry of `organizations`. Elsewhere `corrections` is something else, such as the switch of a startup
 * profile or a name that someone chose.
 */
const holdsSettings = ([first, ...rest]) => {
  if (first === undefined) return true;
  const depth = { mirage: 0, defaults: 1, organizations: 1, sites: 2 }[first];
  return rest.length === depth && (first === 'organizations' || [first, ...rest].at(-1) === 'mirage');
};

/**
 * Whether the keys of the mapping at this path are names that are read in any spelling (comparableName): operations,
 * environment variables, and everything in `observed` but the IDs of the deployment profiles, as a profile lies over its site.
 */
function isKeyedByName(at) {
  if (['operations', 'environmentVariables'].includes(at.at(-1))) return true;
  const observed = at.findIndex((name, index) => name === 'observed' && holdsSettings(at.slice(0, index)));
  return observed !== -1 && !(at.length === observed + 2 && at.at(-1) === 'profiles');
}

/** How `base` spells each name of `over`, where the spelling makes no difference. */
function spellings(base, at) {
  if (!isKeyedByName(at)) return (name) => name;
  const known = new Map(Object.keys(base).map((name) => [comparableName(name), name]));
  return (name) => known.get(comparableName(name)) ?? name;
}

export function deepMerge(base, over, at = []) {
  if (!isPlainObject(base) || !isPlainObject(over)) return over === undefined ? base : over;
  const out = { ...base };
  const spelled = spellings(base, at);
  for (const [k, v] of Object.entries(over)) {
    if (['__proto__', 'prototype', 'constructor'].includes(k))
      throw Object.assign(new Error(`Invalid configuration key: ${k}`), { code: 'configuration_error' });
    const name = spelled(k);
    const below = Object.hasOwn(base, name) ? base[name] : undefined;
    if (name !== k) delete out[name];
    out[k] = k === 'corrections' && holdsSettings(at) ? mergedCorrections(below, v) : deepMerge(below, v, [...at, k]);
    if (k === 'observed') markReplacing(out[k], below, v);
  }
  return out;
}

/** The keys that a `deploymentProfiles.differs` states: a list, or `{ replace: [...] }`. */
const statedDiffering = (differs) => (Array.isArray(differs) ? differs : (differs?.replace ?? []));

/**
 * The `mirage` settings of a site over those of its defaults or organization. As deepMerge, but the list
 * `deploymentProfiles.differs` of a site extends the one below it; `differs: { replace: [...] }` stands alone.
 */
export function mergedMirage(below, own) {
  const merged = deepMerge(below, own);
  const [inherited, stated] = [below, own].map((settings) => settings?.deploymentProfiles?.differs);
  if (!Array.isArray(stated)) return merged;
  const differs = [...new Set([...statedDiffering(inherited), ...stated])];
  return { ...merged, deploymentProfiles: { ...merged.deploymentProfiles, differs } };
}

/** A whole site over its defaults, with its `mirage` settings as mergedMirage() merges them. */
export function mergedSite(defaults, site) {
  const merged = deepMerge(defaults, site);
  return isPlainObject(site?.mirage) ? { ...merged, mirage: mergedMirage(defaults?.mirage, site.mirage) } : merged;
}

/** A setting or an entry of it without its evidence; any other value unchanged. */
export function withoutEvidence(value) {
  if (!isPlainObject(value) || !Object.hasOwn(value, 'evidence')) return value;
  const { evidence, ...rest } = value; // NOSONAR: left out of the setting
  return rest;
}

/** Settings with `platform` and `connections` as they apply, without a text. observedConfig() does the same for `observed`. */
export function withoutConfigEvidence(settings) {
  const { platform, connections } = settings;
  return {
    ...settings,
    ...(platform ? { platform: withoutEvidence(platform) } : {}),
    ...(isPlainObject(connections)
      ? {
          connections: Object.fromEntries(
            Object.entries(connections).map(([id, entry]) => [id, withoutEvidence(entry)]),
          ),
        }
      : {}),
  };
}
