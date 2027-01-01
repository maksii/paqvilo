// Load sources without listeners and compose the same host description used by a running host.
import path from 'node:path';
import { createPackRegistries, runWithPackRegistries } from './extensions.mjs';
import { simulationSettings } from './simulation-settings.mjs';
import { requireRuntimeSources, selectsConfiguration } from './required-argument.mjs';
import { assertKnownOptions } from './known-options.mjs';
import { assertPortalEntries, PREFLIGHT_OPTIONS } from './runtime-option-names.mjs';
import { abortable, assertSignal, throwIfAborted } from './start-signal.mjs';
import { configEvidenceFindings, configEvidenceFindingsOf } from './config-evidence.mjs';
import { observedRedundancies } from './observed-settings.mjs';
import { NO_SOLUTIONS } from './capability-report.mjs';

/**
 * Load the sources (no listeners), compose the host description a running host of the same configuration builds
 * (organization-host.mjs composeHostDescription: host surfaces, organization modules, operations, connectors, providers with
 * pack factories, outbox, service fixtures, inventory and storage readiness) and return its preflight report. Options use
 * the createSimulator names (spread `runtimeOptions()` output): runtime, simulation, solutionRoots, solutionOrder, sourceDir,
 * dataModel, lcid, project, dataPacks, packs (module paths, loaded as createSimulator loads them), environmentVariables, deploymentProfiles, modelDriven, localServices,
 * providers, connections, secrets, canvas, dataverse, uploadedAssemblies, pluginAssemblyBuilds, pluginAssemblySources, pluginSandboxAssemblies, projectRoot, initial (its `mappings` join the boot mappings, as on the running host), preset (the startup
 * preset a fresh host applies), stateFile with presetMode and startupProfile (the saved state is compared with the loaded packs, never written); plus scenario, strict and env (where env:NAME references
 * resolve, default process.env); config and site, or projectFile, with an optional profile select a configuration as in
 * createSimulator (configured-runtime.mjs); observed (validated as serve validates it; a refusal throws); loadedPacks takes already discovered packs instead. The one difference from GET /_sim/api/preflight: operation modes are the source defaults.
 * An aborted `signal` rejects with an AbortError after the step that is running.
 */
export async function preflight(options) {
  const call = 'preflight(options)';
  assertKnownOptions(call, options, PREFLIGHT_OPTIONS);
  assertPortalEntries(call, options);
  const signal = options?.signal;
  assertSignal(call, signal);
  return abortable(signal, () => runPreflight(call, options));
}

async function runPreflight(call, options) {
  // `env` is the environment that references resolve in, not the catalogue environment of the same name.
  const { env, ...selected } = options ?? {};
  if (!selectsConfiguration(selected))
    return composePreflight(requireRuntimeSources(call, options, { solutionRoots: true }));
  const { expandConfiguredOptions } = await import('./configured-runtime.mjs');
  // A missing Solution folder is a finding of the report, as for the command.
  const configured = await expandConfiguredOptions(call, selected, { allowMissingSolutions: true });
  return composePreflight({ lcid: configured.project?.lcid, ...configured, env });
}

/**
 * Preflight of a standalone runtime. It starts without Solution sources, so their absence is a finding here;
 * `preflight()` refuses options that select no source, because the caller may have left them out by mistake.
 */
export async function standalonePreflight(options) {
  return composePreflight(options);
}

// Compare packs and application settings against the same saved revision. Only read Dataverse when a stored
// credential could resolve an application warning, and keep those settings out of the pack comparison.
async function savedFindings(
  description,
  { packs, portal, sources, presets },
  { preset, presetMode, startupProfile, stateFile, readSaved },
) {
  const warnings = description.unsetSecrets();
  if (!stateFile && !preset) return warnings;
  const [{ savedStateFindings }, { profileDatasets }] = await Promise.all([
    import('./pack-state.mjs'),
    import('./startup-profiles.mjs'),
  ]);
  const state = await readSaved(warnings.length > 0);
  const { dataverse, ...saved } = state ?? {};
  const findings = await savedStateFindings({
    stateFile,
    saved: state && saved,
    preset,
    presetMode,
    library: presets(),
    mergesPresets: !portal,
    datasets: profileDatasets(startupProfile?.datasets),
    sources: { packs, portal, metadata: sources.solutionData },
  });
  return [...findings, ...(dataverse ? description.unsetSecrets(dataverse) : warnings)];
}

/** The preset a start applies to a fresh state: null for one that only the saved state has. An unknown preset is refused. */
async function freshPreset(preset, { readSaved, library }) {
  if (Object.hasOwn(library, preset)) return preset;
  const state = (await readSaved()) ?? {};
  if (Object.hasOwn(state.presets ?? {}, preset)) return null;
  const { presetChoices } = await import('./presets.mjs');
  throw new Error(`Unknown preset '${preset}'. ${presetChoices(preset, { state, library })}`);
}

/**
 * Refuses the settings that preflight and a start with the same options refuse. Answers what it loaded for that: the
 * `portal`, the Solution `sources`, the data `packs` and `presets()`, their preset library.
 */
export async function checkConfiguration(options) {
  return describeConfiguration(options, (_description, loaded) => loaded);
}

/**
 * The deployment profile pinned in the state a start restores: that profile applies instead of the default. A site of a
 * shared organization keeps its own pin.
 */
async function savedProfilePin(state, sourceDir) {
  const simulator = state?.simulator;
  const [{ portalDeploymentPin }, { portalSourceDir }] = await Promise.all([
    import('./shared-organization.mjs'),
    import('./source-dialect.mjs'),
  ]);
  const member = simulator?.deploymentProfilePins && sourceDir ? portalSourceDir(sourceDir) : null;
  return portalDeploymentPin(member).read(simulator);
}

/** Discovery, inspection and cleanup use the same matched packs as a running host. */
async function describeConfiguration(
  {
    runtime,
    simulation,
    solutionRoots = [],
    solutionOrder = 'derived',
    analysisLimits,
    sourceDir = null,
    dataModel,
    lcid = 1033,
    project = null,
    dataPacks = [],
    packs: packModules,
    loadedPacks,
    environmentVariables = {},
    deploymentProfiles,
    deploymentProfile: legacyProfile = null,
    modelDriven,
    localServices,
    providers,
    connections,
    secrets,
    canvas,
    dataverse,
    connectorScripts,
    uploadedAssemblies,
    operations,
    pluginAssemblyBuilds = null,
    pluginAssemblySources = null,
    selectedPluginRoot = null,
    projectRoot = process.cwd(),
    env = process.env,
    initial = null,
    preset = null,
    observed = null,
    stateFile: requestedFile = null,
    presetMode,
    startupProfile = null,
    signal,
  },
  inspect,
) {
  // The observed settings are validated as the running host validates them (server.mjs), before any source read:
  // a combination serve refuses is a configuration error here too.
  const observedSettings = (await import('./project-config.mjs')).observedConfig(observed);
  const [
    { loadOrganizationSources },
    catalogue,
    { discoverPacks, presetLibrary, registeredScenes },
    { composeHostDescription, activeDeploymentProfile },
  ] = await Promise.all([
    import('./solution-runtime-source.mjs'),
    import('./operation-catalogue.mjs'),
    import('./preset-registry.mjs'),
    import('./organization-host.mjs'),
  ]);
  const sources = await loadOrganizationSources({
    analysisLimits,
    solutionRoots,
    solutionOrder,
    modelDriven,
    lcid,
    projectRoot,
    pluginAssemblyBuilds,
    pluginAssemblySources,
    selectedPluginRoot,
  });
  throwIfAborted(signal);
  // The active profile's pages files are part of the import, as on the running host.
  const settings = simulationSettings(simulation);
  const stateFile = settings?.level === 'dry-run' ? null : requestedFile;
  // Pin selection, saved-only presets and diagnostics must all see the same revision, including a missing file.
  // Before the host has assessed applications, include their section only if any are configured.
  let pending;
  const readSaved = async (applications = Boolean(dataverse?.applications?.length)) => {
    if (!stateFile) return null;
    const { readPackState } = await import('./pack-state.mjs');
    pending ??= readPackState(stateFile, applications ? ['dataverse'] : []);
    return pending;
  };
  const activeProfile = await activeDeploymentProfile({
    deploymentProfiles,
    projectRoot,
    sourceDir,
    pin: Object.keys(deploymentProfiles?.profiles ?? {}).length
      ? await savedProfilePin((await readSaved()) ?? initial, sourceDir)
      : null,
    pinStateFile: stateFile ? path.resolve(stateFile) : null,
  });
  if (activeProfile && legacyProfile) throw new Error('Use deploymentProfiles or legacy deploymentProfile, not both.');
  const pagesFiles = activeProfile?.pagesFile;
  let portal = null;
  if (sourceDir) {
    const [{ importPortal }, { assertPortalSource }] = await Promise.all([
      import('./importer.mjs'),
      import('./source-dialect.mjs'),
    ]);
    portal = assertPortalSource(
      await importPortal(sourceDir, {
        dataModel,
        lcid,
        deploymentProfile: pagesFiles ? activeProfile.profile : legacyProfile,
        ...(pagesFiles ? { deploymentProfileFile: pagesFiles } : {}),
      }),
    );
  }
  throwIfAborted(signal);
  // packs: module paths, as createSimulator reads them (one loader); loadedPacks: already discovered packs (internal callers).
  const packs = loadedPacks ?? (await discoverPacks({ project, portal, explicit: dataPacks, packs: packModules }));
  // A standalone host activates every pack together. Check the same scene IDs before it starts.
  if (!portal && packs.length > 1) registeredScenes(packs);
  const operationPortal = portal
    ? catalogue.withSolutionOperations(
        portal,
        await catalogue.importSolutionOperationSources(sources.scan.layers, portal.website),
      )
    : null;
  // Listed once for the whole report, and only when something names a preset: a pack may do its work in presets().
  const registries = packs.registries ?? createPackRegistries(packs);
  let library;
  // Inspect may request this library after the temporary host has closed.
  const presets = () =>
    (library ??= runWithPackRegistries(registries, () =>
      presetLibrary({ portal, metadata: sources.solutionData, packs }),
    ));
  return runWithPackRegistries(registries, async () => {
    const description = await composeHostDescription({
      sources,
      portal,
      operationPortal,
      packs,
      deploymentProfile: activeProfile,
      runtime,
      simulation: settings,
      projectRoot,
      env,
      ...(preset ? { preset: await freshPreset(preset, { readSaved, library: presets() }), presets: presets() } : {}),
      config: {
        connections,
        secrets,
        providers,
        localServices,
        canvas,
        environmentVariables,
        dataverse,
        initial,
        connectorScripts,
        modelDriven,
        uploadedAssemblies,
        pluginAssemblyBuilds,
        operations,
        profileOperations: startupProfile?.operations,
      },
    });
    try {
      return await inspect(
        description,
        { sources, packs, portal, observedSettings, presets },
        { preset, presetMode, startupProfile, stateFile, readSaved },
      );
    } finally {
      await description.close();
    }
  });
}

async function composePreflight(given) {
  const { withProfileProviders } = await import('./config-keys.mjs');
  const options = withProfileProviders(given);
  const {
    solutionRoots = [],
    sourceDir = null,
    projectRoot = process.cwd(),
    scenario = null,
    strict = false,
    env = process.env,
    pluginSandboxAssemblies = null,
    configurationFindings = [],
    signal,
  } = options;
  const { readSandboxAssemblies } = await import('./plugin-uploaded.mjs');
  return describeConfiguration(options, async (description, loaded, state) => {
    throwIfAborted(signal);
    // The pluginSandboxAssemblies folder is read as the running host reads it at start (organization-host.mjs).
    const sandbox = pluginSandboxAssemblies
      ? readSandboxAssemblies(path.resolve(projectRoot, pluginSandboxAssemblies))
      : null;
    const saved = await savedFindings(description, loaded, state);
    return await description.preflight({
      scenario,
      strict,
      env,
      diagnostics: [
        ...(sandbox?.diagnostics ?? []),
        ...(sourceDir || solutionRoots.length ? [] : [NO_SOLUTIONS]),
        ...saved,
        ...configEvidenceFindings(options),
        ...configEvidenceFindingsOf(options.project),
        ...observedRedundancies(loaded.observedSettings),
        ...configurationFindings,
      ],
    });
  });
}
