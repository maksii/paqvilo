// Whether the .NET SDK that a configuration needs is installed: for Doctor and `mirage inspect`. A configuration without
// .NET projects and scripts needs none, and then nothing is looked up.
import { findDotnetSdk } from './dotnet-build-api.mjs';

const SCRIPTS = 'connectorScripts';

/** The settings that need the SDK. `plugins build` takes both the folder of the builds and the sources. */
function neededBy({ project, catalogue }) {
  const setting = (name) => project?.[name] ?? catalogue?.[name];
  const isSet = {
    pluginAssemblySources: Boolean(setting('pluginAssemblyBuilds') && setting('pluginAssemblySources')),
    dotnetBuilds: Object.keys(setting('dotnetBuilds') ?? {}).length > 0,
    [SCRIPTS]: (setting(SCRIPTS) ?? []).length > 0,
  };
  return Object.keys(isSet).filter((name) => isSet[name]);
}

/** The version of the `dotnet` on PATH: an SDK that is too old for the builds still runs the scripts. */
const versionOnPath = async () => (await import('./custom-connector-script.mjs')).dotnetSdk('dotnet');

/** What findDotnetSdk answers, with the settings that need the SDK as `neededBy`; null when none does. */
export async function dotnetSdkReadiness(settings, { find = findDotnetSdk, onPath = versionOnPath } = {}) {
  const needed = neededBy(settings);
  if (!needed.length) return null;
  const sdk = await find();
  const older = !sdk.ok && needed.includes(SCRIPTS) ? await onPath() : null;
  if (!older) return { ...sdk, neededBy: needed };
  const unmet = needed.filter((name) => name !== SCRIPTS);
  if (unmet.length) return { ...sdk, neededBy: unmet };
  return { ok: true, minimumMajor: sdk.minimumMajor, version: older, command: 'dotnet', root: null, neededBy: needed };
}
