import { assertKnownOptions } from './known-options.mjs';

// The options createSimulator and preflight read. createSimulator spreads its options through the factories of every
// runtime kind, so no single destructuring holds all names; test/public-options.test.mjs compares this list with the
// registered settings (config-keys.mjs) and the type declarations.

/** What selects a configuration by name (configured-runtime.mjs), with the startup profile that belongs to it. */
export const SELECTION_OPTIONS = Object.freeze([
  'config',
  'site',
  'env',
  'repo',
  'sourceProfile',
  'projectFile',
  'portalId',
  'profile',
]);

const RUNTIME_OPTIONS = [
  'sourceDir',
  'solutionRoots',
  'solutionOrder',
  'project',
  'projectRoot',
  'runtime',
  'modelDriven',
  'additionalPortals',
  'deploymentProfile',
  'deploymentProfiles',
  'dataModel',
  'analysisLimits',
  'requirePortalSource',
  'importedSources',
  'packs',
  'dataPacks',
  'preset',
  'presetMode',
  'presetConfiguration',
  'startupProfile',
  'refreshDatasets',
  'refreshRules',
  'initial',
  'stateFile',
  'seedState',
  'stateDir',
  'persistence',
  'host',
  'port',
  'origin',
  'liveBridge',
  'allowLiveWrites',
  'watch',
  'sourceWatcher',
  'sourceMaps',
  'head',
  'render',
  'richTextCompatibility',
  'localOverrides',
  'localResources',
  'compat',
  'observed',
  'platform',
  'environmentVariables',
  'simulation',
  'setup',
  'contentPolicyDefaults',
  'configuredSettings',
  'configurationCheck',
  'configurationFindings',
  'personaContexts',
  'personaInstance',
  'identityProvider',
  'implicitGrant',
  'dataverse',
  'dataverseCertificateFile',
  'operations',
  'providers',
  'connections',
  'secrets',
  'localServices',
  'companionServices',
  'canvas',
  'codeApps',
  'connectorScripts',
  'pcf',
  'selectedPluginRoot',
  'pluginAssemblyBuilds',
  'pluginAssemblySources',
  'pluginOutbound',
  'publicOrigins',
  'webhookOrigins',
  'pluginSandboxAssemblies',
  'uploadedAssemblies',
  'serverLogicTimeoutMs',
  'shutdownBodyIdleMs',
  'clock',
  'ids',
  'scheduler',
  'log',
  'logs',
  'time',
  'trace',
  'onStartup',
  'onShutdown',
  'signal',
];

/** What an entry of `additionalPortals` can set. The first portal supplies every other option (shared-organization.mjs). */
export const PORTAL_ENTRY_OPTIONS = Object.freeze([
  'sourceDir',
  'port',
  'origin',
  'setup',
  'configuredSettings',
  'startupProfile',
  'personaContexts',
  'identityProvider',
  'liveBridge',
  'localOverrides',
  'localResources',
  'compat',
  'head',
  'deploymentProfile',
  'deploymentProfiles',
  'dataModel',
  'publicOrigins',
  'observed',
  'operations',
  'render',
  'pcf',
  'implicitGrant',
  'logs',
  'contentPolicyDefaults',
  'richTextCompatibility',
  'importedSources',
]);

/** The options of createSimulator. */
export const SIMULATOR_OPTIONS = Object.freeze([...SELECTION_OPTIONS, ...RUNTIME_OPTIONS]);

/** preflight takes the options of the runtime it reports on, and its own. */
export const PREFLIGHT_OPTIONS = Object.freeze([...SIMULATOR_OPTIONS, 'scenario', 'strict', 'loadedPacks', 'lcid']);

/** Refuses a name that has no effect in an entry of `additionalPortals`, as `options` itself is checked. */
export function assertPortalEntries(call, options) {
  if (!Array.isArray(options?.additionalPortals)) return;
  for (const [index, entry] of options.additionalPortals.entries())
    assertKnownOptions(`${call}, additionalPortals[${index}]`, entry ?? null, PORTAL_ENTRY_OPTIONS);
}
