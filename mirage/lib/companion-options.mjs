// The companion services of a createSimulator call. A catalogue and a project file validate theirs when they are read;
// the options of a program take the same shape, are validated by the same parser and may also hold parsed entries.
import { pluginOutboundSettings } from './config-keys.mjs';
import { stateDirectoryOf } from './simulation-settings.mjs';
import { withCompanionBuilds } from './launch-settings.mjs';
import { runtimeSettings } from './runtime-config.mjs';
import { withCompanionOverrides, withRuleChoices } from './companion-run-overrides.mjs';
import { companions, expandOperationGroups, ruleSwitches } from './startup-profiles.mjs';

// `devServer` and `localAppUrl` are no settings of a service: the parser writes both.
const parsed = (services) =>
  Array.isArray(services) && services.every((entry) => entry?.devServer && entry.localAppUrl);

/** `holder` with parsed `companionServices`. Operation groups and builds belong to a configuration: here none is known. */
function withParsedServices(holder, at, base) {
  const services = holder?.companionServices;
  if (services === undefined || services === null || parsed(services)) return holder;
  const entries = companions(services, `${at}companionServices`, base, pluginOutboundSettings);
  const label = at.replace(/\.$/, '') || 'options';
  return { ...holder, ...withCompanionBuilds(expandOperationGroups({ companionServices: entries }, label), label) };
}

/**
 * The options of a portal with the `companionServices` of the call in its startup profile, where a portal has its services.
 * They replace those of the profile, and an empty list starts none.
 */
export function withPortalServices({ companionServices, ...options }, base) {
  if (companionServices === undefined) return options;
  const services = companionServices ?? [];
  // Without a profile there is nothing that an empty list could stop.
  if (Array.isArray(services) && !services.length && !options.startupProfile) return options;
  const startupProfile = withParsedServices({ ...options.startupProfile, companionServices: services }, '', base);
  return { ...options, startupProfile };
}

const withParsedProfile = ({ startupProfile, ...options }, at, base) => ({
  ...options,
  ...(startupProfile !== undefined && {
    startupProfile: withParsedServices(startupProfile, `${at}startupProfile.`, base),
  }),
});

/**
 * The options with every companion service validated and parsed, and with the folder of the state file as `stateDir`
 * where none is given: process records and logs belong beside the state that the services work on.
 */
export function companionOptions({ companionOverrides, ...given }) {
  const { additionalPortals, pluginRules, projectRoot = process.cwd() } = given;
  if (pluginRules !== undefined) ruleSwitches(pluginRules, 'pluginRules');
  const isPortal = runtimeSettings(given.runtime).kind === 'power-pages';
  if (isPortal && given.companionServices?.length)
    throw new TypeError(
      'companionServices needs a standalone runtime (dataverse-api or model-driven). ' +
        'For a portal pass startupProfile.companionServices.',
    );
  const options = isPortal ? withPortalServices(given, projectRoot) : given;
  const simulation = options.simulation ?? options.project?.simulation;
  // The overrides of this run come last, over services that a configuration or the caller declares. `holder` is where the
  // services of this kind of runtime stand.
  const adjusted = (holder, overrides, at) =>
    withRuleChoices(withCompanionOverrides(holder, overrides, `${at}companionOverrides`), pluginRules);
  const withProfile = (portal, overrides, at) => {
    const parsedEntry = withParsedProfile(portal, at, projectRoot);
    const startupProfile = adjusted(parsedEntry.startupProfile, overrides, at);
    return { ...parsedEntry, ...(startupProfile !== undefined && { startupProfile }) };
  };
  const own = isPortal
    ? withProfile(options, companionOverrides, '')
    : adjusted(
        withParsedServices(withParsedProfile(options, '', projectRoot), '', projectRoot),
        companionOverrides,
        '',
      );
  return {
    ...own,
    ...(Array.isArray(additionalPortals) && {
      additionalPortals: additionalPortals.map(({ companionOverrides: overrides, ...portal }, index) =>
        withProfile(portal, overrides, `additionalPortals[${index}].`),
      ),
    }),
    stateDir: options.stateDir ?? stateDirectoryOf({ stateFile: options.stateFile, simulation }) ?? undefined,
  };
}
