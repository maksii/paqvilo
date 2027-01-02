// The picker persists a name only. Configuration keeps ownership of paths, trusted build folders and origins.
import path from 'node:path';
import {
  catalogueFolders,
  isExtract,
  loadCatalogue,
  resolveMirageConfig,
  resolveSiteSources,
  sourceEnvironment,
} from '../config.mjs';
import { isSolutionRoot } from '../../mirage/solution-root-path.mjs';
import { portalSourceDir } from '../portal-model.mjs';
import { hasSourceProfiles, selectedPluginBuilds } from '../source-reports.mjs';

function resolved(catalogue, id, env, profile, runtime = {}) {
  const global = runtime.implicitSite && catalogue.settings.values.PAQVILO_SOURCE;
  const source = runtime.explicitSource ?? (global ? path.resolve(catalogue.configDir, global) : undefined);
  const {
    site: effective,
    sourceRoot,
    sourceSelection,
  } = resolveSiteSources(catalogue, id, env, {
    site: id,
    url: runtime.customOrigin,
    source,
    'source-profile': profile,
  });
  const site = source ? { ...effective, sourceDir: source } : effective;
  const mirage = resolveMirageConfig(site.mirage, {
    configDir: catalogue.configDir,
    sourceRoot,
    sourceDir: site.sourceDir ?? sourceRoot,
  });
  return { site, mirage, sourceSelection };
}

/**
 * The environment of a started runtime. One that the start took by default is asked for again, as a restart does: another
 * default is another environment.
 */
export const startedEnvironment = (catalogue, id, { env, implicitEnv, implicitSite } = {}) =>
  sourceEnvironment(id, catalogue.sites[id], catalogue.settings, {
    site: implicitSite ? undefined : id,
    env: implicitEnv ? undefined : env,
  });

const siteSettings = (catalogue, site) =>
  resolveMirageConfig(site.mirage, {
    ...catalogueFolders(catalogue),
    sourceDir: site.sourceDir ?? catalogue.sourceRoot,
  });

export function runtimeSources(catalogue, id, runtime = {}) {
  const site = catalogue.sites[id];
  if (!hasSourceProfiles(site)) return { site, mirage: siteSettings(catalogue, site) };
  const environment = startedEnvironment(catalogue, id, runtime);
  return resolved(catalogue, id, environment, runtime.explicitSourceProfile, runtime);
}

async function inspectSelection({ site, mirage, sourceSelection }) {
  if (sourceSelection?.portal && (!site.sourceDir || !isExtract(portalSourceDir(site.sourceDir))))
    throw new Error(`No website export found at ${site.sourceDir}. Check this profile’s portal folder.`);
  if (sourceSelection?.solutions) {
    for (const root of mirage.solutionRoots)
      if (!isSolutionRoot(root))
        throw new Error(`No Solution folder or Solution ZIP at ${root}. Check this profile’s Solution folders.`);
  }
  return selectedPluginBuilds({ sourceSelection, mirageConfig: mirage, sourceDir: site.sourceDir });
}

function sourceRow(site, personal, shared, environment, active) {
  const override = (environment === null ? personal : personal?.environments?.[environment])?.sourceProfile;
  const current = site.environments[environment]?.sourceProfile ?? site.sourceProfile ?? 'default';
  const inherited =
    environment === null
      ? shared?.sourceProfile
      : (shared?.environments?.[environment]?.sourceProfile ?? site.sourceProfile);
  return {
    environment,
    active: environment === active,
    current,
    inherited: inherited ?? 'default',
    override: override ?? '',
  };
}

/** Reference data for one site card. A broken selection stays available for repair and never falls back to another checkout. */
export async function setupSources(catalogue, id, personal, shared) {
  const site = catalogue.sites[id];
  const configured = siteSettings(catalogue, site);
  if (!hasSourceProfiles(site)) return { mirage: configured, sourceDir: site.sourceDir };
  const names = Object.keys(site.sourceProfiles ?? {});
  // Start & check invokes Mirage with an explicit --site (preview-runner.mjs).
  const active = sourceEnvironment(id, site, catalogue.settings, { site: id });
  const environments = Object.keys(site.environments);
  if (!environments.length) environments.push(null);
  const rows = [];
  // Same profile, same local files. Limit Git and DLL inspection to this snapshot.
  const inspected = new Map();
  const result = { mirage: configured, sourceDir: site.sourceDir, sourceChoices: { names, rows } };
  for (const env of environments) {
    const row = sourceRow(site, personal, shared, env, active);
    const { current } = row;
    rows.push(row);
    try {
      if (!inspected.has(current)) {
        const selected = resolved(catalogue, id, env);
        inspected.set(current, { ...selected, builds: await inspectSelection(selected) });
      }
      const {
        mirage,
        sourceSelection,
        site: { sourceDir },
        builds,
      } = inspected.get(current);
      Object.assign(row, { sourceDir, solutions: mirage.solutionRoots, sourceSelection, builds });
      if (row.active) Object.assign(result, { sourceDir, mirage, sourceSelection });
    } catch (error) {
      row.error = error.message;
      if (row.active) result.sourceDir = null;
    }
  }
  return result;
}

/** Validate the named profile before taking the save lock. The ordinary save still checks the original revision. */
export async function sourceChoiceEdit(store, input) {
  if (
    input.layer !== 'personal' ||
    input.text !== undefined ||
    input.operations !== undefined ||
    input.template !== undefined
  )
    throw new Error('Save the source profile separately as a personal setting.');
  const { site: id, environment, profile } = input.sourceChoice ?? {};
  const catalogue = loadCatalogue({ config: store.file }, store.processEnv);
  const site = typeof id === 'string' && Object.hasOwn(catalogue.sites, id) ? catalogue.sites[id] : null;
  if (
    !site ||
    !hasSourceProfiles(site) ||
    typeof profile !== 'string' ||
    (profile && profile !== 'default' && !Object.hasOwn(site.sourceProfiles ?? {}, profile))
  )
    throw new Error('Choose a configured source profile for this site.');
  const hasEnvironment = Object.keys(site.environments).length > 0;
  if (
    hasEnvironment
      ? typeof environment !== 'string' || !Object.hasOwn(site.environments, environment)
      : environment !== null
  )
    throw new Error('Choose a configured environment for the source profile.');
  const path = ['sites', id, ...(hasEnvironment ? ['environments', environment] : []), 'sourceProfile'];
  if (!profile) return { op: 'delete', path };
  await inspectSelection(resolved(catalogue, id, environment, profile));
  return { op: 'set', path, value: profile };
}
