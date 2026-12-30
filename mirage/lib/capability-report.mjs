// Preflight report: what a run of these sources requires and whether this runtime can satisfy it.
// buildPreflightReport is pure; preflight() loads the sources once (no listeners), composes the listener-free host
// description (organization-host.mjs composeHostDescription) and asks it, so offline and live preflight share one
// composition. The report names requirements by id and status only: secrets, connection ids and other configured values
// are never printed.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { simulationSettings } from './simulation-settings.mjs';
import { globMatcher } from './capability-registry.mjs';
import { pluginBuildFindings, pluginReadinessRequirements } from './plugin-readiness.mjs';
import { requireRuntimeSources, selectsConfiguration } from './required-argument.mjs';
import { assertKnownOptions } from './known-options.mjs';
import { assertPortalEntries, PREFLIGHT_OPTIONS } from './runtime-option-names.mjs';
import { abortable, assertSignal, throwIfAborted } from './start-signal.mjs';
import { configEvidenceFindings, configEvidenceFindingsOf } from './config-evidence.mjs';
import { observedRedundancies } from './observed-settings.mjs';
import { expectedKeys } from './close-matches.mjs';

const PREFLIGHT_STATUSES = Object.freeze(['satisfied', 'missing', 'placeholder', 'unsupported', 'disabled', 'secret']);
const LEVELS = ['inventory', 'contract', 'behaviour', 'native-qualified'];
const chooseLazily = (condition, yes, no) => {
  if (condition()) return yes();
  return no();
};

/** Validates a scenario `{ id, requires: [pattern] }` (glob `*`). */
export function scenarioSettings(value, label = 'scenario') {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${label} must be an object { id, requires: [...] }`);
  const keys = ['id', 'requires', 'file', 'description'];
  for (const key of Object.keys(value))
    if (!keys.includes(key)) throw new Error(`Unknown ${label} key '${key}'${expectedKeys(keys)}`);
  if (typeof value.id !== 'string' || !value.id.trim()) throw new Error(`${label}.id must be non-empty text`);
  if (!Array.isArray(value.requires) || value.requires.some((item) => typeof item !== 'string' || !item.trim()))
    throw new Error(`${label}.requires must be an array of requirement ids or patterns`);
  return {
    id: value.id,
    requires: value.requires.map((item) => item.trim()),
    ...(value.file ? { file: String(value.file) } : {}),
  };
}

/** The preflight status of one operation catalogue item. */
export function operationStatus(item) {
  if (item.enabled === false || item.mode === 'disabled') return 'disabled';
  if (item.unsupported) return 'unsupported';
  if (item.mode === 'placeholder' || item.mode === 'mock') return 'placeholder';
  return 'satisfied';
}

function addGraphRequirements(graph, push) {
  for (const row of graph?.requirements?.() ?? [])
    push({
      id: row.id,
      kind: row.kind,
      source: { file: row.source ?? null, ...(row.layer != null ? { layer: row.layer } : {}) },
      status: row.status,
      reason: row.reason ?? null,
      resolution: chooseLazily(
        () => row.status === 'satisfied',
        () => ({ by: 'source' }),
        () =>
          chooseLazily(
            () => row.provider,
            () => ({ by: row.provider }),
            () => (row.level ? { level: row.level } : null),
          ),
      ),
      message: row.dependent ? `Required by ${row.dependent}.` : (row.message ?? null),
      surface: row.surface,
      details: row.details,
      root: row.root,
    });
}

const modeSource = (item) => {
  const source = item.configurationSource;
  if (!source) return 'runtime state';
  return { profile: 'startup profile', site: 'operations setting', pack: 'data pack' }[source];
};

function placeholderMessage(item, status) {
  if (status !== 'placeholder') return null;
  const reason = item.reason ? ` ${item.reason}` : '';
  return `The ${item.kind} answers through its ${item.mode}; it does not run.${reason}`;
}

/** Why an operation does not run as exported, or null. */
export const operationMessage = (item, status = operationStatus(item)) =>
  item.unsupported ? String(item.unsupported) : placeholderMessage(item, status);

function addOperationRequirements(operations, push) {
  for (const item of operations) {
    const status = operationStatus(item);
    push({
      id: item.key,
      kind: item.kind,
      source: { file: item.sourceFile ?? null },
      status,
      resolution: {
        // item.resolver: what runs a registered item when it is not a pack (interpreted classic workflow XAML).
        by: chooseLazily(
          () => item.registered,
          () => item.resolver ?? 'pack',
          () => (item.mode === 'exported' ? 'source' : null),
        ),
        mode: item.mode,
        // What set the mode when a project setting chose the default (uploadedAssemblies), or a /_sim/ choice over it.
        ...(item.defaultModeSource
          ? { modeSource: item.configuration ? modeSource(item) : item.defaultModeSource }
          : {}),
      },
      message: operationMessage(item, status),
      // Why an operation is a placeholder (for a classic workflow, the first XAML step outside the interpreted subset).
      ...(item.reason ? { reason: String(item.reason) } : {}),
      // A cloud flow's required backend grants.
      ...(item.details ? { details: item.details } : {}),
    });
  }
}

function addProbeRequirements(localServices, providers, push) {
  for (const service of localServices)
    push({
      id: `local-service:${service.id}`,
      kind: 'local-service',
      status: service.reachable ? 'satisfied' : 'missing',
      resolution: service.reachable ? { by: 'probe' } : null,
      message: service.message ?? null,
    });
  for (const provider of providers)
    push({
      id: provider.id,
      kind: 'provider',
      status: provider.status ?? (provider.reachable ? 'satisfied' : 'missing'),
      resolution: provider.resolution ?? (provider.reachable ? { by: 'probe' } : null),
      message: provider.message ?? null,
      reason: provider.reason ?? null,
    });
}

// A saved state that the loaded packs refuse stops the start, whatever the scope.
function addStateRequirement(diagnostics, push) {
  const refused = diagnostics.find((entry) => entry.code === 'STATE_RULE_UNLOADABLE');
  if (refused)
    push({
      id: 'state:pack-rules',
      kind: 'state',
      source: refused.stateFile,
      status: 'unsupported',
      reason: refused.code,
      message: refused.message,
    });
}

function addScenarioRequirements(matchers, rows, graph, capabilities, push) {
  const scoped = new Set();
  for (const { pattern, match } of matchers ?? [])
    addScenarioPattern(pattern, match, rows, graph, capabilities, scoped, push);
  return scoped;
}

function addScenarioPattern(pattern, match, rows, graph, capabilities, scoped, push) {
  if (rows.some((row) => match(row.id))) return;
  const surfaces = capabilities.filter(
    (record) =>
      record.kind === 'host-surface' &&
      (match(record.name) || rows.some((row) => row.surface === record.name && match(`${record.name}/${row.id}`))),
  );
  addSurfaceRequirements(surfaces, rows, scoped, push);
  if (surfaces.length) return;
  const nodes = [...(graph?.nodes?.values?.() ?? [])]
    .filter((node) => match(node.id))
    .map((node) => ({ id: node.id, kind: node.kind, level: node.level, file: node.source }));
  const found = nodes.length ? nodes : matchingCapabilities(capabilities, match);
  if (!found.length)
    push({
      id: pattern,
      kind: 'scenario',
      status: 'missing',
      message: 'No source component or registered capability matches this scenario requirement.',
    });
  for (const item of found) addScenarioItem(item, push);
}

function addSurfaceRequirements(surfaces, rows, scoped, push) {
  for (const record of surfaces.filter((item) => !scoped.has(item.name))) {
    scoped.add(record.name);
    const gaps = rows.filter((row) => row.surface === record.name && row.status !== 'satisfied').map((row) => row.id);
    const ok = !gaps.length && LEVELS.indexOf(record.level) >= LEVELS.indexOf('behaviour');
    push({
      id: record.name,
      kind: 'host-surface',
      surface: record.name,
      status: ok ? 'satisfied' : 'unsupported',
      resolution: { level: record.level },
      message: chooseLazily(
        () => ok,
        () => null,
        () =>
          gaps.length ? `Detected but not run by this surface: ${gaps.join(', ')}.` : `Registered at ${record.level}.`,
      ),
    });
  }
}

function matchingCapabilities(capabilities, match) {
  return capabilities
    .flatMap((record) => [
      { id: record.name, kind: 'capability', level: record.level, reason: record.reason },
      ...record.operations.map((operation) => ({
        id: `${record.name}/${operation.name}`,
        kind: 'capability',
        level: operation.level,
        reason: operation.reason,
      })),
    ])
    .filter((item) => match(item.id));
}

function addScenarioItem(item, push) {
  const ok = LEVELS.indexOf(item.level) >= LEVELS.indexOf('behaviour');
  push({
    id: item.id,
    kind: item.kind,
    source: item.file ? { file: item.file } : null,
    status: ok ? 'satisfied' : 'unsupported',
    resolution: { level: item.level },
    message: chooseLazily(
      () => ok,
      () => null,
      () => 'Registered at ' + item.level + (item.reason ? ': ' + item.reason : '') + '.',
    ),
  });
}

/**
 * The preflight JSON (schemaVersion 1). Requirements come from the source graph (`graph.requirements()`), the operation
 * catalogue items, local-service probes and provider probes; scenario patterns that match none of those are checked
 * against the capability registry. The registered plug-ins add what they need from this machine (plugin-readiness.mjs):
 * the CLR toolchain and usable, current local builds. A requirement blocks when it is not satisfied and either it is a
 * required local service or a Solution root that cannot be read (a host refuses to start with it), or it is in scope and
 * a scenario or `strict` asks for blocking.
 */
export function buildPreflightReport({
  runtime,
  simulation = null,
  registry,
  graph = null,
  operations = [],
  plugins = null,
  pluginAssemblyBuilds = null,
  packs = [],
  localServices = [],
  providers = [],
  portal = null,
  scenario = null,
  strict = false,
  diagnostics = [],
} = {}) {
  const selected = scenarioSettings(scenario);
  const matchers = selected?.requires.map((pattern) => ({ pattern, match: globMatcher(pattern) })) ?? null;
  const rows = [];
  const push = ({
    id,
    kind,
    source = null,
    status,
    reason = null,
    resolution = null,
    message = null,
    surface = null,
    details = null,
    root = null,
  }) =>
    rows.push({
      id,
      kind,
      source,
      status,
      reason,
      resolution,
      message,
      ...(surface ? { surface } : {}),
      ...(details ? { details } : {}),
      ...(root ? { root } : {}),
    });
  addGraphRequirements(graph, push);
  addOperationRequirements(operations, push);
  addProbeRequirements(localServices, providers, push);
  // A machine need shares the scope of the operations that have it.
  const buildFindings = pluginBuildFindings(plugins, pluginAssemblyBuilds);
  const dependents = new Map();
  for (const { requiredBy, ...row } of pluginReadinessRequirements(operations, buildFindings)) {
    push(row);
    dependents.set(row.id, requiredBy);
  }
  addStateRequirement(diagnostics, push);
  // Scenario patterns that match no source requirement are answered by the source graph's components, then by the
  // capability registry, else reported missing.
  // An inventory record takes the level and reason its source-graph node carries: the graph raises what a host serves
  // (a hosted dashboard whose components render, or one whose gaps it names), so modules and requirement rows agree.
  const capabilities = (registry?.list() ?? []).map((record) => {
    const id = `${record.component}:${String(record.name)
      .slice(String(record.component).length + 1)
      .trim()
      .toLowerCase()
      .replace(/[{}]/g, '')}`;
    const node = record.kind === 'inventory' ? graph?.nodes?.get?.(id) : null;
    if (!node || (node.level === record.level && (node.reason ?? null) === (record.reason ?? null))) return record;
    const updated = { ...record, level: node.level };
    if (node.reason) updated.reason = node.reason;
    else delete updated.reason;
    return updated;
  });
  // A pattern naming a host surface (`portalRendering`, or `portalRendering/<row id>`) brings that surface's gap rows into
  // scope; the surface is satisfied only when none of them is unsatisfied.
  const scoped = addScenarioRequirements(matchers, rows, graph, capabilities, push);
  const requiredServices = new Set(
    localServices.filter((service) => service.required === true).map((service) => `local-service:${service.id}`),
  );
  const requirements = rows.map((row) => {
    const ids = [row.id, ...(dependents.get(row.id) ?? [])];
    const inScope = matchers
      ? matchers.some(({ match }) => ids.some((id) => match(id))) || scoped.has(row.surface)
      : true;
    // An unreachable required local service, a refused state file and a Solution `root` that supplied nothing block in
    // every mode; a scenario or strict widens blocking to the rest.
    const required =
      row.kind === 'state' ||
      (row.kind === 'local-service' && requiredServices.has(row.id)) ||
      (row.kind === 'solution-source' && row.root !== undefined);
    return {
      ...row,
      inScope,
      blocking: row.status !== 'satisfied' && (required || (inScope && Boolean(selected || strict))),
    };
  });
  const summary = {
    total: requirements.length,
    ...Object.fromEntries(
      PREFLIGHT_STATUSES.map((status) => [status, requirements.filter((row) => row.status === status).length]),
    ),
    blocking: requirements.filter((row) => row.blocking).length,
  };
  const capabilityReport = registry?.report() ?? { missing: [] };
  const layers = [...(graph?.nodes?.values?.() ?? [])]
    .filter((node) => node.kind === 'layer')
    .sort((a, b) => (a.layer ?? 0) - (b.layer ?? 0))
    .map((node) => ({
      index: node.layer,
      solution: node.solution,
      version: node.version,
      type: node.format ?? null,
      input: node.source,
    }));
  return {
    schemaVersion: 1,
    kind: 'paqvilo.mirage.preflight',
    runtime: {
      kind: runtime?.kind ?? 'power-pages',
      simulation: simulation?.level ?? null,
      capabilities: registry?.summary() ?? {},
    },
    scope: {
      scenario: selected ? { id: selected.id, file: selected.file ?? null } : null,
      requires: selected?.requires ?? [],
      strict: Boolean(strict),
    },
    sources: {
      graphFingerprint: graph?.fingerprint ?? null,
      portal: portal
        ? {
            sourceDir: portal.sourceDir ?? null,
            layout: portal.source?.dialect ?? null,
            dataModel: portal.dataModel ?? null,
          }
        : null,
      layers,
    },
    modules: capabilities,
    requirements,
    summary,
    diagnostics: [
      ...(packs?.diagnostics ?? []),
      ...capabilityReport.missing.map(({ module, requires }) => ({
        code: 'CAPABILITY_REQUIRES_UNREGISTERED',
        severity: 'info',
        module,
        requires,
        message: `${module} requires ${requires}, which no registered capability provides.`,
      })),
      ...(graph?.diagnostics?.() ?? []),
      ...buildFindings,
      ...operations.flatMap((item) =>
        (item.contract?.warnings ?? []).map((warning) => ({ ...warning, operationKey: item.key, flow: item.name })),
      ),
      ...diagnostics,
    ],
  };
}

/** 0 = nothing blocking in scope, 1 = blocking requirement(s), 2 = no valid report (invocation or configuration error). */
export function preflightExitCode(report) {
  if (report?.kind !== 'paqvilo.mirage.preflight' || typeof report.summary?.blocking !== 'number') return 2;
  return report.summary.blocking > 0 ? 1 : 0;
}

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

/** The finding of a standalone runtime without Solution sources: it starts, with the standard tables only. */
export const NO_SOLUTIONS = Object.freeze({
  code: 'SOLUTION_SOURCES_NOT_CONFIGURED',
  severity: 'warning',
  message:
    'No Solution sources are configured, so the runtime starts with the standard tables only. List Solution folders under solutions: in the project file (solutionRoots: for a catalogue site) or pass --solution-root DIR.',
});

/**
 * Preflight of a standalone runtime. It starts without Solution sources, so their absence is a finding here;
 * `preflight()` refuses options that select no source, because the caller may have left them out by mistake.
 */
export async function standalonePreflight(options) {
  return composePreflight(options);
}

// How the saved state differs from the loaded packs (pack-state.mjs), with the presets and datasets a start would use.
async function savedFindings({ stateFile, preset, presetMode, startupProfile, packs, portal, sources, presets }) {
  const [{ savedStateFindings }, { profileDatasets }] = await Promise.all([
    import('./pack-state.mjs'),
    import('./startup-profiles.mjs'),
  ]);
  const metadata = sources.solutionData;
  return savedStateFindings({
    stateFile,
    preset,
    presetMode,
    library: presets(),
    mergesPresets: !portal,
    datasets: profileDatasets(startupProfile?.datasets),
    sources: { packs, portal, metadata },
  });
}

/** The applications without a usable secret, after the credentials that the saved state keeps. */
async function secretFindings(description, stateFile) {
  if (!description.unsetSecrets().length || !stateFile || !existsSync(stateFile)) return description.unsetSecrets();
  const { readStateFile } = await import('./state-storage.mjs');
  return description.unsetSecrets((await readStateFile(stateFile, { sections: ['dataverse'] })).dataverse);
}

/** The preset a start applies to a fresh state: null for one that only the saved state has. An unknown preset is refused. */
async function freshPreset(preset, { stateFile, library }) {
  if (Object.hasOwn(library, preset)) return preset;
  const state = await savedPresets(stateFile);
  if (Object.hasOwn(state.presets ?? {}, preset)) return null;
  const { presetChoices } = await import('./presets.mjs');
  throw new Error(`Unknown preset '${preset}'. ${presetChoices(preset, { state, library })}`);
}

async function savedPresets(stateFile) {
  if (!stateFile || !existsSync(stateFile)) return {};
  const { StateStorage } = await import('./state-storage.mjs');
  return new StateStorage(stateFile).load({ sections: ['presets'] });
}

/**
 * Refuses the settings that preflight and a start with the same options refuse. Answers what it loaded for that: the
 * `portal`, the Solution `sources`, the data `packs` and `presets()`, their preset library.
 */
export async function checkConfiguration(options) {
  const { description, ...loaded } = await describeConfiguration(options);
  await description.close();
  return loaded;
}

/**
 * The deployment profile pinned in the state a start restores: that profile applies instead of the default. A site of a
 * shared organization keeps its own pin.
 */
async function savedProfilePin({ stateFile, simulation, initial, sourceDir }) {
  let { simulator } = initial ?? {};
  if (stateFile && simulationSettings(simulation)?.level !== 'dry-run' && existsSync(stateFile)) {
    const { readStateFile } = await import('./state-storage.mjs');
    ({ simulator } = await readStateFile(stateFile, { sections: ['simulator'] }));
  }
  const [{ portalDeploymentPin }, { portalSourceDir }] = await Promise.all([
    import('./shared-organization.mjs'),
    import('./source-dialect.mjs'),
  ]);
  const member = simulator?.deploymentProfilePins && sourceDir ? portalSourceDir(sourceDir) : null;
  return portalDeploymentPin(member).read(simulator);
}

/** Loads the sources and composes the listener-free host of a configuration; the caller closes the description. */
async function describeConfiguration({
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
  stateFile = null,
  startupProfile = null,
  signal,
}) {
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
  const activeProfile = await activeDeploymentProfile({
    deploymentProfiles,
    projectRoot,
    sourceDir,
    pin: Object.keys(deploymentProfiles?.profiles ?? {}).length
      ? await savedProfilePin({ stateFile, simulation, initial, sourceDir })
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
  let library;
  const presets = () => (library ??= presetLibrary({ portal, metadata: sources.solutionData, packs }));
  const description = await composeHostDescription({
    sources,
    portal,
    operationPortal,
    packs,
    deploymentProfile: activeProfile,
    runtime,
    simulation: simulationSettings(simulation),
    projectRoot,
    env,
    ...(preset ? { preset: await freshPreset(preset, { stateFile, library: presets() }), presets: presets() } : {}),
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
  return { description, sources, packs, portal, observedSettings, presets };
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
    preset = null,
    presetMode,
    startupProfile = null,
    stateFile = null,
    pluginSandboxAssemblies = null,
    simulation,
    configurationFindings = [],
    signal,
  } = options;
  const { readSandboxAssemblies } = await import('./plugin-uploaded.mjs');
  const { description, sources, packs, portal, observedSettings, presets } = await describeConfiguration(options);
  try {
    throwIfAborted(signal);
    // The pluginSandboxAssemblies folder is read as the running host reads it at start (organization-host.mjs).
    const sandbox = pluginSandboxAssemblies
      ? readSandboxAssemblies(path.resolve(projectRoot, pluginSandboxAssemblies))
      : null;
    const savedState = simulationSettings(simulation)?.level === 'dry-run' ? null : stateFile;
    const saved =
      savedState || preset
        ? await savedFindings({
            stateFile: savedState,
            preset,
            presetMode,
            startupProfile,
            packs,
            portal,
            sources,
            presets,
          })
        : [];
    return await description.preflight({
      scenario,
      strict,
      env,
      diagnostics: [
        ...(sandbox?.diagnostics ?? []),
        ...(sourceDir || solutionRoots.length ? [] : [NO_SOLUTIONS]),
        ...saved,
        ...(await secretFindings(description, savedState)),
        ...configEvidenceFindings(options),
        ...configEvidenceFindingsOf(options.project),
        ...observedRedundancies(observedSettings),
        ...configurationFindings,
      ],
    });
  } finally {
    await description.close();
  }
}
