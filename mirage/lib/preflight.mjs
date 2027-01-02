// Load sources without listeners and compose the same host description used by a running host.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { emptyState } from './state-import.mjs';
import { stateDigest } from './state-stream.mjs';
import { createPackRegistries, runWithPackRegistries } from './extensions.mjs';
import { simulationSettings } from './simulation-settings.mjs';
import { requireRuntimeSources, selectsConfiguration } from './required-argument.mjs';
import { assertKnownOptions } from './known-options.mjs';
import { assertPortalEntries, PREFLIGHT_OPTIONS } from './runtime-option-names.mjs';
import { abortable, assertSignal, throwIfAborted } from './start-signal.mjs';
import { configEvidenceFindings, configEvidenceFindingsOf } from './config-evidence.mjs';
import { observedProfilesReport } from './observed-profiles.mjs';
import { sourceBranchFindings } from './source-branches.mjs';
import { observedFindings } from './observed-export-findings.mjs';
import { undeclaredFactFindings, platformFactsReport } from './portal-facts.mjs';
import { resolveCorrections } from './corrections-settings.mjs';
import { unknownStateSettingFindings } from './state-setting-findings.mjs';
import { declaredFacts } from './platform-facts.mjs';
import { NO_SOLUTIONS } from './capability-report.mjs';

/**
 * Load the sources (no listeners), compose the host description a running host of the same configuration builds
 * (organization-host.mjs composeHostDescription: host surfaces, organization modules, operations, connectors, providers with
 * pack factories, outbox, service fixtures, inventory and storage readiness) and return its preflight report. Options use
 * the createSimulator names (spread `runtimeOptions()` output): runtime, simulation, solutionRoots, solutionOrder, sourceDir,
 * dataModel, authorizationModel, bootstrapVersion, lcid, project, dataPacks, packs (module paths, loaded as createSimulator loads them), environmentVariables, deploymentProfiles, modelDriven, localServices,
 * providers, connections, secrets, canvas, dataverse, uploadedAssemblies, pluginAssemblyBuilds, pluginAssemblySources, pluginSandboxAssemblies, projectRoot, initial (its `mappings` join the boot mappings, as on the running host), preset (the startup
 * preset a fresh host applies), stateFile with presetMode and startupProfile (the saved state is compared with the loaded packs, never written); plus scenario, strict and env (where env:NAME references
 * resolve, default process.env); config and site, or projectFile, with an optional profile select a configuration as in
 * createSimulator (configured-runtime.mjs); observed (validated as serve validates it; a refusal throws); loadedPacks takes already discovered packs instead. The one difference from GET /_sim/api/preflight: operation modes are the source defaults.
 * `selectedProfile` names the configured deployment profile to report on instead of the pinned or the default one.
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
 * `portal`, the Solution `sources`, the data `packs` and `presets()`, their preset library, with the `flows` of the export
 * and whether each could run (flow-readiness.mjs). `readState(file)` reads the saved state for a caller that shares it, and
 * `unread` names sources of rows that only the caller knows of. `siblings` are the options of the other sites of a shared
 * organization, whose tables a start adds.
 */
export async function checkConfiguration(
  options,
  { readState = readStartState, unread = [], siblings = [], grantChecks } = {},
) {
  // Generated datasets have different names to report, but supply no rows to inspect. Share just the grants the
  // actions ask for. Compare the effective schema after every portal of the organization added its own tables.
  const grantsFor = (store, started, fingerprint) => {
    const { startupProfile, ...settings } = options;
    delete settings.presetMode;
    const site = store.virtualTables?.();
    const key = stateDigest({
      settings,
      operations: startupProfile?.operations,
      fingerprint,
      rows: started?.tables,
      tables: Object.keys(store.state.tables),
      mappings: store.state.mappings,
      siteTables: Object.entries(site?.tables ?? {}).map(([name, table]) => [name, table.mapping]),
      relationships: site?.relationships,
    });
    if (!grantChecks.has(key)) grantChecks.set(key, new Map());
    return grantChecks.get(key);
  };
  const inspect = (description, loaded) => ({ ...loaded, flows: description.flowReadiness(grantChecks && grantsFor) });
  return describeConfiguration(options, inspect, { flows: { readState, unread, siblings } });
}

async function readStartState(file) {
  const { readStateFile } = await import('./state-storage.mjs');
  return readStateFile(file, { sections: ['presets', 'mappings', 'provenance', 'tables'] });
}

/**
 * What gives a description the rows and tables of a start beside those of the Solutions (start-rows.mjs), when its flows run
 * messages or name a table, column or relationship that the Solutions do not have.
 */
function startRowsOf({ sources, packs, portal, presets }, { stateFile, initial, startupProfile, ...start }, flows) {
  return async (solutions, mappings) => {
    const [{ runsMessage }, { lacksMetadata }, { DataStore }] = await Promise.all([
      import('./flow-grants.mjs'),
      import('./flow-readiness.mjs'),
      import('./data.mjs'),
    ]);
    const store = new DataStore({ state: { ...emptyState(), mappings: { ...mappings } } });
    const definitions = [...sources.workflows.values()].map(
      ({ definition: item }) => item?.properties?.definition ?? item?.definition,
    );
    if (!definitions.some((item) => runsMessage(item) || lacksMetadata(item, store))) return null;
    const [{ startRows }, { profileDatasets }] = await Promise.all([
      import('./start-rows.mjs'),
      import('./startup-profiles.mjs'),
    ]);
    const saved = stateFile && existsSync(stateFile) ? await flows.readState(stateFile) : initial;
    // Only the host of a portal applies the datasets of a startup profile.
    const datasets = portal ? profileDatasets(startupProfile?.datasets) : [];
    const started = startRows(solutions, { ...start, saved, presets, datasets, packs, portal });
    const sites = await flows.siblingPortals();
    return { ...started, portals: sites.portals, unread: [...started.unread, ...flows.unread, ...sites.unread] };
  };
}

/**
 * The deployment profile pinned in the state a start restores: that profile applies instead of the default. A site of a
 * shared organization keeps its own pin.
 */
export async function savedProfilePin(state, sourceDir) {
  const simulator = state?.simulator;
  const [{ portalDeploymentPin }, { portalSourceDir }] = await Promise.all([
    import('./shared-organization.mjs'),
    import('./source-dialect.mjs'),
  ]);
  const member = simulator?.deploymentProfilePins && sourceDir ? portalSourceDir(sourceDir) : null;
  return portalDeploymentPin(member).read(simulator);
}

/** The saved pin for a report about another profile: that profile, with the pinned switch of the corrections. */
const withSelectedProfile = (pin, profile) =>
  profile === undefined
    ? pin
    : { profile, ...(pin?.corrections === undefined ? {} : { corrections: pin.corrections }) };

async function importedPortal({ sourceDir, lcid, deploymentProfile, ...facts }, activeProfile) {
  const [{ importProfiledPortal }, { assertPortalSource }] = await Promise.all([
    import('./profiled-portal.mjs'),
    import('./source-dialect.mjs'),
  ]);
  return assertPortalSource(
    await importProfiledPortal(sourceDir, activeProfile, {
      ...declaredFacts(facts),
      lcid,
      profileName: deploymentProfile,
    }),
  );
}

/**
 * The portals of the other sites of a shared organization, with the deployment profile that a start gives each of them, and as
 * `unread` the sites that cannot be read. `profileOf(options)` answers that profile.
 */
async function siblingPortals(siblings, profileOf) {
  const portals = [],
    unread = [];
  for (const options of siblings)
    try {
      portals.push(await importedPortal(options, await profileOf(options)));
    } catch (error) {
      unread.push(`another site of its shared organization could not be read (${error.message})`);
    }
  return { portals, unread };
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
    authorizationModel,
    bootstrapVersion,
    lcid = 1033,
    project = null,
    dataPacks = [],
    packs: packModules,
    loadedPacks,
    environmentVariables = {},
    deploymentProfiles,
    deploymentProfile: exportedProfile = null,
    selectedProfile,
    corrections,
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
  { flows = false } = {},
) {
  // The observed settings are validated as the running host validates them (server.mjs), before any source read:
  // a combination serve refuses is a configuration error here too.
  const { observedConfig, observedForProfile } = await import('./project-config.mjs');
  const configuredObserved = observedConfig(observed, 'observed', { deploymentProfiles: deploymentProfiles ?? {} });
  const [
    { loadOrganizationSources },
    catalogue,
    { discoverPacks, presetLibrary, registeredScenes },
    { composeHostDescription, activeDeploymentProfile, hasSelection },
    { withCorrectedVariables },
    { evaluateConfiguredRoles },
  ] = await Promise.all([
    import('./solution-runtime-source.mjs'),
    import('./operation-catalogue.mjs'),
    import('./preset-registry.mjs'),
    import('./organization-host.mjs'),
    import('./deployment-profiles.mjs'),
    import('./corrections-roles.mjs'),
  ]);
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
  const loadProfile = async (site, selected) =>
    activeDeploymentProfile({
      deploymentProfiles: site.deploymentProfiles,
      corrections: site.corrections,
      exportedProfile: site.deploymentProfile,
      projectRoot,
      sourceDir: site.sourceDir,
      pin: hasSelection(site)
        ? withSelectedProfile(await savedProfilePin((await readSaved()) ?? initial, site.sourceDir), selected)
        : null,
      pinStateFile: stateFile ? path.resolve(stateFile) : null,
    });
  const ownSite = { deploymentProfiles, corrections, deploymentProfile: exportedProfile, sourceDir };
  const loadedProfile = await loadProfile(ownSite, selectedProfile);
  const observedSettings = observedForProfile(configuredObserved, loadedProfile?.config, loadedProfile?.profile);
  const sources = await loadOrganizationSources({
    observed: observedSettings,
    analysisLimits,
    solutionRoots,
    solutionOrder,
    modelDriven,
    lcid,
    projectRoot,
    pluginAssemblyBuilds,
    pluginAssemblySources,
    selectedPluginRoot,
    profiles: loadedProfile,
  });
  throwIfAborted(signal);
  const evaluatedProfile = (loaded) =>
    evaluateConfiguredRoles(withCorrectedVariables(loaded, sources.solutionData.environmentVariables), dataverse);
  const activeProfile = evaluatedProfile(loadedProfile);
  const observedProfiles = observedProfilesReport(configuredObserved, observedSettings, activeProfile?.profile ?? null);
  const portalOptions = { ...ownSite, lcid, dataModel, authorizationModel, bootstrapVersion };
  const portal = sourceDir ? await importedPortal(portalOptions, activeProfile) : null;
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
      flows: Boolean(flows),
      ...(flows
        ? {
            startRows: startRowsOf(
              { sources, packs, portal, presets },
              { stateFile, initial, startupProfile, preset, presetMode },
              {
                ...flows,
                siblingPortals: () =>
                  siblingPortals(
                    flows.siblings.map((site) => ({ ...site, lcid })),
                    async (site) => evaluatedProfile(await loadProfile(site)),
                  ),
              },
            ),
          }
        : {}),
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
        {
          sources,
          packs,
          portal,
          deploymentProfile: activeProfile?.profile ?? exportedProfile,
          activeProfile,
          profileSource: {
            deploymentProfiles: activeProfile?.config,
            corrections: resolveCorrections(corrections, projectRoot),
            deploymentProfile: exportedProfile,
          },
          observedSettings,
          observedProfiles,
          presets,
        },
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
  const { undefinedBindings } = await import('./undefined-bindings.mjs');
  return describeConfiguration(options, async (description, loaded, state) => {
    throwIfAborted(signal);
    // The pluginSandboxAssemblies folder is read as the running host reads it at start (organization-host.mjs).
    const sandbox = pluginSandboxAssemblies
      ? readSandboxAssemblies(path.resolve(projectRoot, pluginSandboxAssemblies))
      : null;
    const saved = await savedFindings(description, loaded, state);
    const report = await description.preflight({
      scenario,
      strict,
      env,
      diagnostics: [
        ...(sandbox?.diagnostics ?? []),
        ...(sourceDir || solutionRoots.length ? [] : [NO_SOLUTIONS]),
        ...saved,
        ...configEvidenceFindings(options),
        ...configEvidenceFindingsOf(options.project),
        ...observedFindings(loaded.portal, loaded.observedSettings, loaded.activeProfile?.profile ?? null),
        ...undeclaredFactFindings(loaded.portal, loaded.observedSettings),
        // A source finding without a requirement row that a developer can act on before a start.
        ...(loaded.portal?.diagnostics ?? []).filter(({ code }) => code === 'PERMISSION_ROLES_FROM_PARENT_LINK'),
        ...configurationFindings,
        ...(await undefinedBindings({
          source: loaded.profileSource,
          active: loaded.activeProfile,
          solutionData: loaded.sources.solutionData,
          steps: loaded.sources.metadata.plugins?.steps,
          assemblies: loaded.sources.metadata.plugins?.assemblies,
          sources: options.pluginAssemblySources,
          layers: loaded.sources.scan.layers,
          portal: loaded.portal,
          environmentVariables: options.environmentVariables,
        })),
        ...(await sourceBranchFindings(options, loaded.deploymentProfile)),
        ...unknownStateSettingFindings(options.initial?.settings),
      ],
    });
    // The portal read here has no observed settings of its own; a running host applies them to it.
    if (loaded.portal)
      report.sources.portal.platformFacts = platformFactsReport(loaded.portal, loaded.observedSettings);
    if (loaded.deploymentProfile) report.sources.deploymentProfile = loaded.deploymentProfile;
    if (loaded.observedProfiles) report.sources.observedProfiles = loaded.observedProfiles;
    return report;
  });
}
