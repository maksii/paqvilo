// What a catalogue site or a Mirage project file selects, and the createSimulator options that follow from it. The
// public factories and preflight share it, so an embedded runtime reads a configuration as `mirage serve` does.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalogue, loadConfig } from '../../lense/config.mjs';
import { assertSigningKeyFiles } from './auth-token.mjs';
import { withPortalServices } from './companion-options.mjs';
import { configuredSettingKeys, runtimeOptions, startupPresetChoice } from './config-keys.mjs';
import { resolveDeploymentProfiles } from './deployment-profiles.mjs';
import { CORRECTION_SWITCH, withCorrectionSwitch } from './corrections-settings.mjs';
import { environmentBranch } from './expected-branches.mjs';
import { loadProjectConfig, projectOrigin, projectSummary } from './project-config.mjs';
import { resolveSolutionRoots } from './solution-roots.mjs';
import { selectedPluginSettings } from './source-state.mjs';
import { mergeProviders } from './startup-profiles.mjs';

const POWER_PAGES = 'power-pages';
const filePath = (value) => (value instanceof URL ? fileURLToPath(value) : value);

const given = (value) => value !== undefined && value !== null;
/** An option that is undefined is one the caller left out: it must not hide what the configuration sets. */
export function withoutUndefined(options) {
  const kept = { ...options };
  for (const name of Object.keys(kept)) if (kept[name] === undefined) delete kept[name];
  return kept;
}

const isPlainMap = (value) =>
  value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));
/** The same for the nested options that merge with the configuration. */
const withoutUndefinedBelow = (value) =>
  isPlainMap(value)
    ? Object.fromEntries(
        Object.entries(withoutUndefined(value)).map(([name, item]) => [name, withoutUndefinedBelow(item)]),
      )
    : value;

// The selectors that have an effect only beside others.
const COMPANIONS = {
  config: ['site'],
  site: ['config'],
  env: ['config', 'site'],
  repo: ['config'],
  sourceProfile: ['config', 'site'],
  profile: ['config', 'site'],
  portalId: ['projectFile'],
};

/**
 * Refuses selectors that would be ignored, naming the one without effect and what is missing. A context also takes a
 * catalogue without a site (`catalogueAlone`): it then binds the packs of every site.
 */
export function assertSelectors(call, selectors, { catalogueAlone = false } = {}) {
  for (const [name, needed] of Object.entries(COMPANIONS)) {
    if (!given(selectors[name]) || (catalogueAlone && name === 'config')) continue;
    const missing = needed.filter((other) => !given(selectors[other]));
    if (missing.length)
      throw new TypeError(
        `${call} takes ${name} only with ${needed.join(' and ')}. Missing: ${missing.join(' and ')}.`,
      );
  }
  const { projectFile, sourceProfile } = selectors;
  // The project file owns its source folders (docs/configuration.md, source profiles).
  if (given(projectFile) && sourceProfile && sourceProfile !== 'default')
    throw new TypeError(`${call} takes either projectFile or sourceProfile, not both.`);
}

async function selectedSite({ config, site, env, repo, sourceProfile }) {
  if (!given(config) || !given(site)) return null;
  const options = {
    config: filePath(config),
    site,
    'source-profile': sourceProfile,
    ...(given(env) ? { env } : {}),
    ...(repo ? { repo } : {}),
  };
  const catalogue = loadCatalogue(options, process.env);
  const entry = Object.hasOwn(catalogue.sites, site) ? catalogue.sites[site] : null;
  // The commands select by the runtime kind too: loadConfig refuses a site without a portal.
  if ((entry?.mirage?.runtime?.kind ?? POWER_PAGES) === POWER_PAGES) return loadConfig(options, process.env);
  if (given(env) && !Object.keys(entry.environments ?? {}).length)
    throw new TypeError(`env selects an environment of a portal. Site '${site}' has none: leave env out.`);
  const { standaloneCatalogueConfiguration } = await import('../../lense/standalone-mirage.mjs');
  return standaloneCatalogueConfiguration(catalogue, site, options);
}

function selectedPortal(project, { cfg, projectFile, portalId }) {
  if (!project) return undefined;
  if (given(portalId)) {
    const portal = project.portals.find((item) => item.id === portalId);
    if (!portal) throw new Error(`Portal '${portalId}' is not configured in ${project.configFile}`);
    return portal;
  }
  // A project linked from a catalogue site is entered at that site's portal.
  const linked = !given(projectFile) && project.portals.find((item) => item.sourceDir === cfg?.sourceDir);
  return linked || project.portals.find((item) => item.id === project.defaultPortal);
}

/** A local-only catalogue target is not a live reference (same rule as mirage/cli-command.mjs). */
function referenceOrigin({ cfg, project, selected, env, projectFile }) {
  const fromProject = selected && (!given(env) || given(projectFile));
  const origin = (fromProject ? projectOrigin(project, selected) : null) ?? cfg?.origin;
  return /^https:\/\//i.test(origin ?? '') ? origin : null;
}

/** The Solution folders and their layer order, as the commands resolve them. */
async function selectedSolutions({ cfg, project, selected, sourceDir }, kind) {
  if (kind !== POWER_PAGES) {
    const { solutionRoots, solutionOrder } = project ?? cfg.mirageConfig;
    return { roots: solutionRoots ?? [], order: solutionOrder ?? 'derived' };
  }
  if (selected) return { roots: selected.solutionRoots, order: project.solutionOrder };
  if (!cfg) return { roots: [], order: 'derived' };
  return resolveSolutionRoots({ sourceDir, catalogue: cfg.mirageConfig });
}

/**
 * The configuration that `config` and `site`, or `projectFile`, select: the resolved catalogue site (`cfg`), the
 * `project`, its `selected` portal and the sources they name. Nothing is imported. `cfg` and `project` are null when
 * the selectors name none.
 */
export async function resolveRuntimeSelection(selectors, { allowMissingSolutions = false } = {}) {
  const { env, projectFile } = selectors;
  const cfg = await selectedSite(selectors);
  const linkedProject = cfg?.mirageConfig.project;
  const projectPath = filePath(projectFile) ?? linkedProject;
  const project = projectPath ? await loadProjectConfig(projectPath, { allowMissingSolutions }) : null;
  const kind = (project?.runtime ?? cfg?.mirageConfig.runtime)?.kind ?? POWER_PAGES;
  const selected = selectedPortal(project, { cfg, ...selectors });
  // A standalone project keeps its portals for later use; their exports need not exist.
  const sourceDir = kind === POWER_PAGES ? (selected?.sourceDir ?? cfg?.sourceDir) : undefined;
  // A standalone runtime uses the settings of the project itself, with those that it inherits.
  const declared = kind === POWER_PAGES ? selected : project;
  const { roots, order } = await selectedSolutions({ cfg, project, selected, sourceDir }, kind);
  return {
    cfg,
    project,
    selected,
    sourceDir,
    solutionRoots: roots,
    solutionOrder: order,
    origin: referenceOrigin({ cfg, project, selected, env, projectFile }),
    profileConfig: resolveDeploymentProfiles(cfg?.mirageConfig.deploymentProfiles ?? declared?.deploymentProfiles),
    corrections: cfg?.mirageConfig.corrections ?? declared?.corrections,
  };
}

/** The startup profile a caller named, or null. The error lists the IDs, which no caller can otherwise ask for. */
function startupProfileOf(profile, { cfg }, kind) {
  if (profile == null) return null;
  if (!cfg) throw new TypeError('A startup profile belongs to a catalogue site: pass config and site with profile.');
  if (kind !== POWER_PAGES) throw new Error('Startup profiles require a Power Pages site.');
  const profiles = cfg.mirageConfig.profiles ?? {};
  if (typeof profile === 'string' && Object.hasOwn(profiles, profile)) return profiles[profile];
  const ids = Object.keys(profiles);
  const known = ids.length ? `Its profiles: ${ids.join(', ')}.` : 'It has no startup profiles.';
  throw new Error(`Unknown startup profile ${JSON.stringify(profile)} of site '${cfg.siteName}'. ${known}`);
}

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const merged = (configured, given) => (isMap(given) ? { ...configured, ...given } : given);

/**
 * Dataverse settings of a caller change only the fields they name, and `tds` its own, so that a pinned port keeps the
 * applications. Without a profile they also switch the API on, unless they say otherwise.
 */
function overDataverse(configured, settings, startupProfile) {
  if (!isMap(settings) || !isMap(configured)) return settings;
  const given = withoutUndefinedBelow(settings);
  return {
    ...configured,
    ...(startupProfile ? {} : { enabled: true }),
    ...given,
    ...(isMap(given.tds) && { tds: merged(configured.tds, given.tds) }),
  };
}

/** `providers` with only `azureEndpoints`, such as a pinned port, change those endpoints. Any other value replaces. */
function overProviders(configured, settings) {
  if (!isMap(settings) || !isMap(configured) || !Object.keys(settings).length) return settings;
  const given = withoutUndefinedBelow(settings);
  const endpointsOnly = Object.keys(given).every((name) => name === 'azureEndpoints');
  return endpointsOnly ? mergeProviders(configured, given) : settings;
}

/** The nested options of a caller that change fields of the configuration instead of replacing the setting. */
function overConfigured(configured, settings, startupProfile) {
  const { corrections, dataverse, providers, environmentVariables } = settings;
  return {
    // One of the words of the switch chooses among the configured corrections; files replace them.
    ...(CORRECTION_SWITCH.includes(corrections) && {
      corrections: withCorrectionSwitch(configured.corrections, corrections),
    }),
    ...(dataverse !== undefined && { dataverse: overDataverse(configured.dataverse, dataverse, startupProfile) }),
    ...(providers !== undefined && { providers: overProviders(configured.providers, providers) }),
    ...(startupProfile &&
      environmentVariables !== undefined && {
        environmentVariables: merged(configured.environmentVariables, withoutUndefinedBelow(environmentVariables)),
      }),
  };
}

// Azure settings on a profile can be partial. Keep true/false switches and omitted fields as written.
function freeAzurePorts(options) {
  const { providers } = options;
  const azureEndpoints = structuredClone(providers?.azureEndpoints);
  if (!azureEndpoints || typeof azureEndpoints !== 'object') return;
  for (const key of ['blobPort', 'queuePort', 'tablePort'])
    if (azureEndpoints.storage?.[key]) azureEndpoints.storage[key] = 0;
  if (azureEndpoints.serviceBus?.port) azureEndpoints.serviceBus.port = 0;
  options.providers = { ...providers, azureEndpoints };
}

// Embedded tests can run beside the development server. As with the portal listener, only the caller
// can pin a port. A shared organization also reads the profile's own ports when merging its listeners.
function freeConfiguredPorts(options, settings) {
  const { dataverse, startupProfile } = options;
  if (dataverse)
    options.dataverse = {
      ...dataverse,
      port: 0,
      ...(dataverse.tlsPort && { tlsPort: 0 }),
      ...(dataverse.tds?.port && { tds: { ...dataverse.tds, port: 0 } }),
    };
  freeAzurePorts(options);
  if (!startupProfile) return;
  const profile = { ...startupProfile };
  if (profile.dataverse?.port !== undefined)
    profile.dataverse = { ...profile.dataverse, port: settings.dataverse?.port ?? 0 };
  freeAzurePorts(profile);
  options.startupProfile = profile;
}

function sourceOptions(selection, startupProfile, kind) {
  const { cfg, project, selected, profileConfig, solutionOrder } = selection;
  if (!cfg && !project) return {};
  if (kind !== POWER_PAGES)
    return {
      solutionRoots: project?.solutionRoots ?? cfg?.mirageConfig.solutionRoots ?? [],
      solutionOrder,
    };
  return {
    ...environmentBranch(cfg),
    sourceDir: selection.sourceDir,
    origin: selection.origin,
    solutionRoots: selection.solutionRoots,
    solutionOrder,
    deploymentProfile: selected?.deploymentProfile,
    deploymentProfiles: startupProfile?.deploymentProfile
      ? { ...profileConfig, default: startupProfile.deploymentProfile }
      : profileConfig,
  };
}

/** Trusted project files resolve against the project file of a standalone runtime, else against the catalogue. */
function projectRootOption({ cfg, project }, kind) {
  const files = kind === POWER_PAGES ? [cfg?.configFile, project?.configFile] : [project?.configFile, cfg?.configFile];
  const file = files.find(Boolean);
  return file ? { projectRoot: path.dirname(file) } : {};
}

/**
 * The folder for process records and logs of companion services: beside the `stateFile` of the caller, else beside the
 * project's, else the state folder that the commands use for this configuration. A `stateFile` of the project changes
 * nothing else: the state stays in memory unless the caller passes one.
 */
function companionFolder({ cfg, project }, stateFile) {
  const file = stateFile || project?.stateFile;
  if (file) return { stateDir: path.dirname(path.resolve(file)) };
  if (cfg) return { stateDir: cfg.stateDir };
  return project ? { stateDir: path.join(path.dirname(project.configFile), '.paqvilo') } : {};
}

function presetOptions(selection, { profile, preset }) {
  const args = { ...(profile == null ? {} : { profile }), ...(preset == null ? {} : { preset }) };
  const choice = startupPresetChoice(args, { project: selection.project, catalogue: selection.cfg?.mirageConfig });
  return {
    preset: choice.preset,
    presetMode: choice.presetMode,
    presetConfiguration: choice.presetConfiguration,
  };
}

/**
 * createSimulator options of a selection with the caller's `settings` over them. `profile` applies a startup profile of
 * the site. `configuredPreset` also applies the configured startup preset without a profile, as a started runtime does.
 */
export function configuredRuntimeOptions(selection, options = {}, { configuredPreset = false } = {}) {
  const { profile, ...settings } = withoutUndefined(options);
  const { cfg, project, selected } = selection;
  const catalogue = cfg?.mirageConfig;
  const kind = (settings.runtime ?? project?.runtime ?? catalogue?.runtime)?.kind ?? POWER_PAGES;
  const portal = kind === POWER_PAGES ? selected : null;
  const startupProfile = startupProfileOf(profile, selection, kind);
  // Settings of every registered key (config-keys.mjs: project portal, project, catalogue site).
  const configured = runtimeOptions({
    project,
    portal,
    catalogue,
    args: { runtime: kind, ...(startupProfile && { profile }) },
  });
  freeConfiguredPorts(configured, settings);
  const resolved = {
    ...configured,
    configuredSettings: configuredSettingKeys({ project, portal, catalogue }),
    ...projectRootOption(selection, kind),
    ...companionFolder(selection, settings.stateFile),
    ...sourceOptions(selection, startupProfile, kind),
    ...(project ? { project: projectSummary(project, portal?.id ?? null) } : {}),
    ...(project?.watch === false ? { watch: false } : {}),
    ...(startupProfile || configuredPreset ? presetOptions(selection, { profile, preset: settings.preset }) : {}),
    // Providers that the caller passes win over those of the profile, which the runtime would apply again.
    ...(startupProfile?.providers && settings.providers !== undefined
      ? { startupProfile: { ...configured.startupProfile, providers: undefined } }
      : {}),
    ...settings,
    ...overConfigured(configured, settings, startupProfile),
    ...selectedPluginSettings(catalogue),
  };
  return kind === POWER_PAGES ? withPortalServices(resolved, resolved.projectRoot) : resolved;
}

/**
 * Options that select a configuration by name, as the plain options they stand for. `call` names the public function in
 * errors. Data packs of the caller join the configured ones, as `--pack-module` does.
 */
export async function expandConfiguredOptions(call, options, { allowMissingSolutions = false } = {}) {
  const { config, site, env, repo, sourceProfile, projectFile, portalId, ...settings } = options;
  assertSelectors(call, options);
  const selection = await resolveRuntimeSelection(
    { config, site, env, repo, sourceProfile, projectFile, portalId },
    { allowMissingSolutions },
  );
  const resolved = configuredRuntimeOptions(selection, settings, { configuredPreset: true });
  // A project checks its own when it loads.
  if (selection.cfg && !selection.project?.implicitGrant)
    await assertSigningKeyFiles(
      selection.cfg.mirageConfig.implicitGrant,
      [resolved.sourceDir, ...(resolved.solutionRoots ?? [])].filter(Boolean),
      `sites.${selection.cfg.siteName}.mirage.implicitGrant`,
    );
  const configuredPacks = selection.cfg?.mirageConfig.dataPacks ?? [];
  return {
    ...resolved,
    dataPacks: [...configuredPacks, ...(settings.dataPacks ?? [])],
    // An export without a recognised page is refused, naming its layout, as `mirage serve` refuses it.
    ...(resolved.sourceDir ? { requirePortalSource: settings.requirePortalSource ?? true } : {}),
  };
}
