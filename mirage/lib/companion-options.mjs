// The companion services of a createSimulator call. A catalogue and a project file validate theirs when they are read;
// the options of a program take the same shape, are validated by the same parser and may also hold parsed entries.
import { pluginOutboundSettings } from './config-keys.mjs';
import { stateDirectoryOf } from './simulation-settings.mjs';
import { runtimeSettings } from './runtime-config.mjs';
import { companions, expandOperationGroups } from './startup-profiles.mjs';

// `devServer` and `localAppUrl` are no settings of a service: the parser writes both.
const parsed = (services) =>
  Array.isArray(services) && services.every((entry) => entry?.devServer && entry.localAppUrl);

/** `holder` with parsed `companionServices`. Operation groups belong to a configuration: here no group is known. */
function withParsedServices(holder, at, base) {
  const services = holder?.companionServices;
  if (services === undefined || services === null || parsed(services)) return holder;
  const entries = companions(services, `${at}companionServices`, base, pluginOutboundSettings);
  return { ...holder, ...expandOperationGroups({ companionServices: entries }, at.replace(/\.$/, '') || 'options') };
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
export function companionOptions(options) {
  const { additionalPortals, projectRoot = process.cwd() } = options;
  if (runtimeSettings(options.runtime).kind === 'power-pages' && options.companionServices?.length)
    throw new TypeError(
      'companionServices needs a standalone runtime (dataverse-api or model-driven). ' +
        'For a portal pass startupProfile.companionServices.',
    );
  const simulation = options.simulation ?? options.project?.simulation;
  return {
    ...withParsedServices(withParsedProfile(options, '', projectRoot), '', projectRoot),
    ...(Array.isArray(additionalPortals) && {
      additionalPortals: additionalPortals.map((portal, index) =>
        withParsedProfile(portal, `additionalPortals[${index}].`, projectRoot),
      ),
    }),
    stateDir: options.stateDir ?? stateDirectoryOf({ stateFile: options.stateFile, simulation }) ?? undefined,
  };
}
