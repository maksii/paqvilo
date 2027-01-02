// The part of a site's observed settings that belongs to one deployment profile (`observed.profiles.<profile id>`): how
// its values lie over those of the site, and which of the two gave a value. Values are validated by observedConfig
// (lib/project-settings.mjs), which also resolves them (observedForProfile).
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { deploymentProfileChain } from './deployment-profiles.mjs';
import { comparableName, replacesObserved, replacingObserved, withoutEvidence } from './merge-settings.mjs';

/** The configured deployment profile with the name of an environment, in any letter case. */
export const profileOfEnvironment = (deploymentProfiles, envName) =>
  Object.keys(deploymentProfiles?.profiles ?? {}).find((id) => id.toLowerCase() === String(envName).toLowerCase());

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * On the observed settings of a profile: the `site` settings, `{ profile, values }` of each profile laid over them, and
 * the `configured` settings of every profile with the `deploymentProfiles`.
 */
const LAYERS = Symbol('observed settings of the deployment profiles');

/**
 * `over` on `below`: mappings merge, a list and a value replace, null removes what is below. Validated settings keep IDs
 * and header names in lower case, so a profile that writes one in another case means the same.
 */
function overlay(below, over) {
  const merged = { ...below };
  const names = new Map(Object.keys(merged).map((name) => [comparableName(name), name]));
  for (const [name, value] of Object.entries(over)) {
    const key = names.get(comparableName(name)) ?? name;
    const present = Object.hasOwn(merged, key) ? merged[key] : undefined;
    if (value === null) delete merged[key];
    else if (isPlainObject(value)) merged[key] = overlay(isPlainObject(present) ? present : {}, value);
    else merged[key] = value;
  }
  return merged;
}

/** The observed settings of the site with the profiles of `layers` over them, before validation. */
export function overlayObserved(site, layers) {
  let result = site;
  const replaced = [];
  for (const { values } of layers) {
    const next = overlay(result, withoutEvidence(values));
    replaced.push(
      ...Object.keys(next).filter((name) => Object.hasOwn(result, name) && differs(result, next, name)),
      // A configuration layer below states another value for the same profile.
      ...replacingObserved(values),
    );
    result = next;
  }
  return replacesObserved(result, replaced);
}

const differs = (a, b, name) => !isDeepStrictEqual(a?.[name], b?.[name]);

/** What profile `id` lays over the settings of the site: `{ profile, values }`, the profiles it extends first. */
export const observedLayers = (observed, deploymentProfiles, id) =>
  deploymentProfileChain(deploymentProfiles, id)
    .filter((profile) => Object.hasOwn(observed?.profiles ?? {}, profile))
    .map((profile) => ({ profile, values: observed.profiles[profile] }));

/** `observed` with what it was made `from` (LAYERS). Copies keep that, as they keep the mark of merge-settings.mjs. */
export const withObservedLayers = (observed, from) =>
  observed && Object.defineProperty(observed, LAYERS, { value: from, enumerable: true });

function holds(values, names) {
  let value = values;
  for (const name of names) {
    // A null here removes everything below it, so it decides this place too.
    if (!isPlainObject(value)) return value === null;
    const key = Object.keys(value).find((entry) => comparableName(entry) === comparableName(name));
    if (key === undefined) return false;
    value = value[key];
  }
  return true;
}

const decidingProfile = (layers, names) => layers.findLast(({ values }) => holds(values, names))?.profile ?? null;

/** The deployment profile that gave the value at `names` (a setting, or a place inside it); null for the site itself. */
export const observedProfileOf = (observed, ...names) => decidingProfile(observed?.[LAYERS]?.layers ?? [], names);

/**
 * Every selection that takes the value at `names` from the same place as `observed`, so that its removal concerns them
 * all: `{ profile, observed, isDefault }` with the settings of that profile. `profile` null is a run without a profile.
 */
export function inheritingProfiles(observed, ...names) {
  const from = observed?.[LAYERS];
  if (!from) return [];
  const { site, configured, deploymentProfiles } = from;
  const place = observedProfileOf(observed, ...names);
  return [null, ...Object.keys(deploymentProfiles?.profiles ?? {})]
    .map((profile) => ({ profile, layers: observedLayers(configured, deploymentProfiles, profile) }))
    .filter(({ layers }) => decidingProfile(layers, names) === place)
    .map(({ profile, layers }) => ({
      profile,
      observed: overlayObserved(site, layers),
      isDefault: profile === (deploymentProfiles?.default ?? null),
    }));
}

/** How a report names the place of a value: `observed.loginPath`, or `observed.profiles.dev.loginPath`. */
export function observedPlace(observed, ...names) {
  const profile = observedProfileOf(observed, ...names);
  return ['observed', ...(profile === null ? [] : ['profiles', profile]), ...names].join('.');
}

/** The settings of a profile that repeat the value below them: `{ profile, setting, value }`. */
export function repeatedObserved(observed) {
  const repeated = [];
  const { site, layers } = observed?.[LAYERS] ?? { layers: [] };
  let below = site;
  for (const layer of layers) {
    const next = overlayObserved(below, [layer]);
    for (const [setting, value] of Object.entries(layer.values))
      if (
        value !== null &&
        Object.hasOwn(below, setting) &&
        !differs(below, next, setting) &&
        !replacingObserved(layer.values).includes(setting)
      )
        repeated.push({ profile: layer.profile, setting, value: next[setting] });
    below = next;
  }
  return repeated;
}

/** The names of the settings whose value differs between two resolved blocks, in alphabetical order. */
export function observedDifferences(before, after) {
  const names = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  return [...names].filter((name) => differs(before, after, name)).sort((a, b) => a.localeCompare(b));
}

/**
 * What reports show of settings that have values per profile, or null without any: the `profile` whose values are in
 * force, the `settings` it gave, and the values of every profile. `observed` are the settings as configured.
 */
export function observedProfilesReport(observed, inForce, profile) {
  if (!observed?.profiles) return null;
  const settings = Object.keys(inForce ?? {}).filter((name) => observedProfileOf(inForce, name) !== null);
  return { profile, settings, profiles: observed.profiles };
}

const listed = (names) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]);
const profileName = (id) => (id === null ? 'no deployment profile' : `deployment profile ${id}`);

/**
 * The finding of a running host that switched to a profile with other observed settings; none without a difference.
 * `settings` are the names that differ, `started` the profile whose values stay in force. Without a saved state
 * (`saved` false) a restart begins with the configured default profile again.
 */
export function observedRestartFindings({ settings, started, active, saved }) {
  if (!settings.length) return [];
  const remedy = saved
    ? 'Restart Mirage to apply them.'
    : 'This runtime saves no state, so set deploymentProfiles.default to the profile you want, then restart Mirage.';
  const names = listed(settings.map((name) => `observed.${name}`));
  return [
    {
      code: 'OBSERVED_SETTINGS_RESTART_REQUIRED',
      severity: 'warning',
      profile: active,
      startedProfile: started,
      settings,
      message: `Mirage runs with ${profileName(active)}, but ${names} still ${settings.length > 1 ? 'have the values' : 'has the value'} of the start with ${profileName(started)}: observed settings are read at the start. ${remedy}`,
    },
  ];
}

/**
 * Whether the nearest of `layers` that says something about the plug-in source `name` declares it: an entry over it
 * completes that one. A null there removes the source, so an entry over it stands alone.
 */
function completesSource(layers, name) {
  const nearest = layers.findLast((values) => holds(values, ['pluginSources', name]));
  const sources = nearest?.pluginSources;
  return (
    isPlainObject(sources) &&
    Object.entries(sources).some(
      ([key, source]) => comparableName(key) === comparableName(name) && isPlainObject(source),
    )
  );
}

/** `values` with absolute roots of its plug-in sources. An entry that completes one of the `below` layers has no root. */
function rootedSources(values, folder, below = []) {
  if (!isPlainObject(values?.pluginSources)) return values;
  const sources = Object.entries(values.pluginSources).map(([name, source]) => {
    if (!isPlainObject(source)) return [name, source];
    if (typeof source.root === 'string' && source.root.trim())
      return [name, { ...source, root: path.resolve(folder, source.root) }];
    return [name, completesSource(below, name) ? source : { ...source, root: source.root ?? folder }];
  });
  return { ...values, pluginSources: Object.fromEntries(sources) };
}

/**
 * `observed` with the relative roots of its plug-in sources resolved against `folder`, also those of the profiles. Without
 * a root an entry has `folder`, unless the site or a profile that its own one extends declares the source.
 */
export function withPluginSourceRoots(observed, folder, deploymentProfiles) {
  if (!isPlainObject(observed)) return observed;
  const result = rootedSources(observed, folder);
  if (!isPlainObject(observed.profiles)) return result;
  const profiles = Object.entries(observed.profiles).map(([id, values]) => {
    const parents = deploymentProfileChain(deploymentProfiles, id).slice(0, -1);
    return [id, rootedSources(values, folder, [observed, ...parents.map((parent) => observed.profiles[parent])])];
  });
  return { ...result, profiles: Object.fromEntries(profiles) };
}
