// What a start with one deployment profile takes from the settings of a site, for a project that checks its own
// configuration: the observed settings in force with the place of each value, and the corrections that apply. Both read
// the settings that resolveMirageConfig() of paqvilo/lense returns, and no portal source.
import { nameChoices } from './close-matches.mjs';
import { correctionFiles, readCorrections, selectsProfile } from './corrections.mjs';
import { extendedProfiles, resolveDeploymentProfiles } from './deployment-profiles.mjs';
import { assertKnownOptions } from './known-options.mjs';
import { observedProfileOf } from './observed-profiles.mjs';
import { observedConfig, observedForProfile } from './project-settings.mjs';
import { requiredArgument } from './required-argument.mjs';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const SETTINGS = 'the settings that resolveMirageConfig returns';

/** The deployment profile to read: the given one, null for none, and the default of the site where none is given. */
function selectedProfile(settings, requested) {
  // A raw declaration still has `extends`. The runtime resolver also keeps the ancestors of already resolved profiles.
  const deploymentProfiles = resolveDeploymentProfiles(settings.deploymentProfiles ?? {});
  const profile = requested === undefined ? deploymentProfiles.default : requested;
  const known = Object.keys(deploymentProfiles.profiles);
  if (profile !== null && !known.includes(profile))
    throw new Error(
      `Unknown deployment profile ${JSON.stringify(profile)}. ${known.length ? nameChoices(profile, known, 'deployment profiles') : 'The site configures none.'}`,
    );
  return { deploymentProfiles, profile };
}

/** Every value inside `value` with the names that lead to it. A list, and a mapping without members, is one value. */
const valuesIn = (value, names = []) =>
  isPlainObject(value) && (!names.length || Object.keys(value).length)
    ? Object.entries(value).flatMap(([name, entry]) => valuesIn(entry, [...names, name]))
    : [{ path: names, value }];

/**
 * The `observed` settings that a start with a deployment profile uses: `{ deploymentProfile, extends, observed, values }`.
 * `extends` lists the profiles that it extends, the nearest first. `values` has each value of `observed` with its `path`
 * and the `profile` that states it, null for the site itself.
 */
export function resolveObservedSettings(
  settings = requiredArgument('resolveObservedSettings(settings)', SETTINGS),
  options,
) {
  assertKnownOptions('resolveObservedSettings(settings, options)', options, ['deploymentProfile']);
  const { deploymentProfiles, profile } = selectedProfile(settings, options?.deploymentProfile);
  const configured = observedConfig(settings.observed, 'observed', { deploymentProfiles });
  const inForce = observedForProfile(configured, deploymentProfiles, profile);
  // A copy without the marks that the toolkit keeps on its own settings.
  const observed = structuredClone({ ...inForce });
  return {
    deploymentProfile: profile,
    extends: extendedProfiles(deploymentProfiles, profile),
    observed,
    values: valuesIn(observed).map((entry) => ({ ...entry, profile: observedProfileOf(inForce, ...entry.path) })),
  };
}

/**
 * The corrections that a start with a deployment profile selects, in the order of their files: `{ id, optional, files }`.
 * `files` are the absolute paths of the files that the entry reads, also of an optional one that is missing. The files
 * are read and refused as at a start.
 */
export async function readProfileCorrections(
  settings = requiredArgument('readProfileCorrections(settings)', SETTINGS),
  options,
) {
  assertKnownOptions('readProfileCorrections(settings, options)', options, ['deploymentProfile']);
  const { deploymentProfiles, profile } = selectedProfile(settings, options?.deploymentProfile);
  const { corrections } = settings;
  if (corrections == null) return [];
  if (!Array.isArray(corrections.files))
    throw new TypeError('Use resolveMirageConfig before readProfileCorrections to resolve the corrections files.');
  const { entries } = await readCorrections(corrections, { profileConfig: deploymentProfiles });
  return entries
    .filter((entry) => selectsProfile(entry, deploymentProfiles, profile))
    .map((entry) => ({ id: entry.id, optional: entry.optional === true, files: correctionFiles(entry) }));
}
