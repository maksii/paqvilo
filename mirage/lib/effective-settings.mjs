// The settings of a runtime as they act: every deployment profile with what it inherits, instead of the way the
// configuration files divide it. The comparisons that decide about a running runtime use this form.
import { deploymentProfileChain, extendedProfiles } from './deployment-profiles.mjs';
import { compatInForce } from './local-override-settings.mjs';
import { observedConfig, observedForProfile } from './project-settings.mjs';

const fileLists = (sources) =>
  Object.fromEntries(Object.entries(sources).map(([section, files]) => [section, [files].flat()]));

/**
 * `options` (runtimeOptions) with resolved `deploymentProfiles`, `observed` and `compat`. A parent can itself be
 * selected, even when its children override all its values. Keep each parent's values at its place in each chain.
 * Renaming it alone changes nothing, unless the default or a correction names it.
 */
export function effectiveSettings(options) {
  const { deploymentProfiles: config, corrections, localOverrides } = options;
  const observed = observedConfig(options.observed, 'observed', config ? { deploymentProfiles: config } : {});
  const settings = {
    ...options,
    observed,
    localOverrides: { assets: [], ...localOverrides, compat: compatInForce(localOverrides?.compat) },
  };
  if (!config) return settings;
  const ids = Object.keys(config.profiles);
  const parents = new Set(ids.flatMap((id) => extendedProfiles(config, id)));
  parents.delete(config.default);
  const named = ids.filter((id) => !parents.has(id));
  const resolved = (valueOf) => {
    const values = new Map(ids.map((id) => [id, valueOf(id)]));
    const chain = (id) => extendedProfiles(config, id).map((parent) => values.get(parent));
    return {
      profiles: Object.fromEntries(named.map((id) => [id, values.get(id)])),
      inherited: Object.fromEntries(named.map((id) => [id, chain(id)])),
    };
  };
  return {
    ...settings,
    deploymentProfiles: {
      ...config,
      ...resolved((id) => ({
        files: fileLists(config.profiles[id]),
        // Corrections select profiles by name, also by the name of one that the active profile extends.
        ...(corrections?.files.length ? { names: deploymentProfileChain(config, id) } : {}),
      })),
    },
    observed: observed && {
      site: observedForProfile(observed, config, null),
      ...resolved((id) => observedForProfile(observed, config, id)),
    },
  };
}
