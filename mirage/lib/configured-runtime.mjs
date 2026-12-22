// What a catalogue site or a Mirage project file selects, and the createSimulator options that follow from it. The
// public factories and preflight share it, so an embedded runtime reads a configuration as `mirage serve` does.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../lense/config.mjs';
import { configuredSettingKeys, runtimeOptions, startupPresetChoice } from './config-keys.mjs';
import { resolveDeploymentProfiles } from './deployment-profiles.mjs';
import { loadProjectConfig, projectOrigin, projectSummary } from './project-config.mjs';
import { resolveSolutionRoots } from './solution-roots.mjs';
import { selectedPluginSettings } from './source-state.mjs';

const POWER_PAGES = 'power-pages';
const filePath = (value) => (value instanceof URL ? fileURLToPath(value) : value);

function assertSelection({ config, site, sourceProfile, projectFile, portalId }) {
  if (sourceProfile && (!config || site === undefined))
    throw new Error('Selecting a source profile requires config and site.');
  // The project file owns its source folders (docs/configuration.md, source profiles).
  if (projectFile !== undefined && sourceProfile && sourceProfile !== 'default')
    throw new Error('Use either projectFile or sourceProfile, not both.');
  if (portalId !== undefined && projectFile === undefined)
    throw new Error('portalId selects a portal of a projectFile.');
}

async function selectedSite({ config, site, env, repo, sourceProfile }) {
  if (!config || site === undefined) return null;
  return loadConfig(
    {
      config: filePath(config),
      site,
      'source-profile': sourceProfile,
      ...(env !== undefined ? { env } : {}),
      ...(repo ? { repo } : {}),
    },
    process.env,
  );
}

function selectedPortal(project, { cfg, projectFile, portalId }) {
  if (!project) return undefined;
  if (portalId !== undefined) {
    const portal = project.portals.find((item) => item.id === portalId);
    if (!portal) throw new Error(`Portal '${portalId}' is not configured in ${project.configFile}`);
    return portal;
  }
  // A project linked from a catalogue site is entered at that site's portal.
  const linked = projectFile === undefined && project.portals.find((item) => item.sourceDir === cfg?.sourceDir);
  return linked || project.portals.find((item) => item.id === project.defaultPortal);
}

/** A local-only catalogue target is not a live reference (same rule as mirage/cli-command.mjs). */
function referenceOrigin({ cfg, project, selected, env, projectFile }) {
  const fromProject = selected && (env === undefined || projectFile !== undefined);
  const origin = (fromProject ? projectOrigin(project, selected) : null) ?? cfg?.origin;
  return /^https:\/\//i.test(origin ?? '') ? origin : null;
}

async function selectedSolutionRoots({ cfg, selected, sourceDir }) {
  if (selected) return selected.solutionRoots;
  if (!cfg) return [];
  return (await resolveSolutionRoots({ sourceDir, catalogue: cfg.mirageConfig })).roots;
}

/**
 * The configuration that `config` and `site`, or `projectFile`, select: the resolved catalogue site (`cfg`), the
 * `project`, its `selected` portal and the sources they name. Nothing is imported. `cfg` and `project` are null when
 * the selectors name none.
 */
export async function resolveRuntimeSelection(selectors, { allowMissingSolutions = false } = {}) {
  assertSelection(selectors);
  const { env, projectFile } = selectors;
  const cfg = await selectedSite(selectors);
  const linkedProject = cfg?.mirageConfig.project;
  const projectPath = filePath(projectFile) ?? linkedProject;
  const project = projectPath ? await loadProjectConfig(projectPath, { allowMissingSolutions }) : null;
  const selected = selectedPortal(project, { cfg, ...selectors });
  // A standalone project keeps its portals for later use; their exports need not exist.
  const standalone = projectFile !== undefined && project.runtime.kind !== POWER_PAGES;
  const sourceDir = standalone ? undefined : (selected?.sourceDir ?? cfg?.sourceDir);
  return {
    cfg,
    project,
    selected,
    explicitProject: projectFile !== undefined,
    sourceDir,
    solutionRoots: standalone ? project.solutionRoots : await selectedSolutionRoots({ cfg, selected, sourceDir }),
    solutionOrder: project?.solutionOrder ?? cfg?.mirageConfig.solutionOrder ?? 'derived',
    origin: referenceOrigin({ cfg, project, selected, env, projectFile }),
    profileConfig: resolveDeploymentProfiles(cfg?.mirageConfig.deploymentProfiles ?? selected?.deploymentProfiles),
  };
}

/** The startup profile a caller named, or null. The error lists the IDs, which no caller can otherwise ask for. */
function startupProfileOf(profile, { cfg }, kind) {
  if (profile == null) return null;
  if (!cfg) throw new Error('A startup profile belongs to a catalogue site: pass config and site with profile.');
  if (kind !== POWER_PAGES) throw new Error('Startup profiles require a Power Pages site.');
  const profiles = cfg.mirageConfig.profiles ?? {};
  if (typeof profile === 'string' && Object.hasOwn(profiles, profile)) return profiles[profile];
  const ids = Object.keys(profiles);
  const known = ids.length ? `Its profiles: ${ids.join(', ')}.` : 'It has no startup profiles.';
  throw new Error(`Unknown startup profile ${JSON.stringify(profile)} of site '${cfg.siteName}'. ${known}`);
}

const merged = (configured, given) =>
  given && typeof given === 'object' && !Array.isArray(given) ? { ...configured, ...given } : given;

/** Fields a caller sets beside a profile change only those fields, as `--dataverse-port` does beside `--profile`. */
function overProfile(options, settings) {
  return Object.fromEntries(
    ['dataverse', 'environmentVariables']
      .filter((name) => settings[name] !== undefined)
      .map((name) => [name, merged(options[name], settings[name])]),
  );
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
export function configuredRuntimeOptions(selection, { profile, ...settings } = {}, { configuredPreset = false } = {}) {
  const { cfg, project, selected } = selection;
  const catalogue = cfg?.mirageConfig;
  const kind = (settings.runtime ?? project?.runtime ?? catalogue?.runtime)?.kind ?? POWER_PAGES;
  const portal = kind === POWER_PAGES ? selected : null;
  const startupProfile = startupProfileOf(profile, selection, kind);
  // Settings of every registered key (config-keys.mjs: project portal, project, catalogue site).
  const options = runtimeOptions({ project, portal, catalogue, args: startupProfile ? { profile } : {} });
  return {
    ...options,
    configuredSettings: configuredSettingKeys({ project, portal, catalogue }),
    ...projectRootOption(selection, kind),
    ...sourceOptions(selection, startupProfile, kind),
    ...(project ? { project: projectSummary(project, portal?.id ?? null) } : {}),
    ...(selection.explicitProject && project.watch === false ? { watch: false } : {}),
    ...(startupProfile || configuredPreset ? presetOptions(selection, { profile, preset: settings.preset }) : {}),
    ...settings,
    ...(startupProfile ? overProfile(options, settings) : {}),
    ...selectedPluginSettings(catalogue),
  };
}

/**
 * Options that select a configuration by name, as the plain options they stand for. `call` names the public function in
 * errors. Data packs of the caller join the configured ones, as `--pack-module` does.
 */
export async function expandConfiguredOptions(call, options, { allowMissingSolutions = false } = {}) {
  const { config, site, env, repo, sourceProfile, projectFile, portalId, ...settings } = options;
  if (config === undefined && projectFile === undefined)
    throw new TypeError(`${call} requires config and site, or projectFile, to select a configuration.`);
  if ((config === undefined) !== (site === undefined))
    throw new TypeError(`${call} requires config and site together.`);
  const selection = await resolveRuntimeSelection(
    { config, site, env, repo, sourceProfile, projectFile, portalId },
    { allowMissingSolutions },
  );
  const resolved = configuredRuntimeOptions(selection, settings, { configuredPreset: true });
  const configuredPacks = selection.cfg?.mirageConfig.dataPacks ?? [];
  return {
    ...resolved,
    dataPacks: [...configuredPacks, ...(settings.dataPacks ?? [])],
    // An export without a recognised page is refused, naming its layout, as `mirage serve` refuses it.
    ...(resolved.sourceDir ? { requirePortalSource: settings.requirePortalSource ?? true } : {}),
  };
}
