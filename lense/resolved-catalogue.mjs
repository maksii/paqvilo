import path from 'node:path';
import { CATALOGUE_OPTIONS, loadCatalogue, resolveConfig, mirageOnlySite } from './config.mjs';
import { assertKnownOptions } from '../mirage/lib/known-options.mjs';
import { catalogueStateFile, miragePaths } from '../mirage/lib/source-state.mjs';
import { resolveSolutionRoots } from '../mirage/lib/solution-roots.mjs';
import { loadProjectConfig, projectPort, projectStateFile } from '../mirage/lib/project-settings.mjs';
import { DEFAULT_PORT } from '../mirage/lib/runtime-port.mjs';

/** JSON-safe resolved paths and provenance; no browser discovery or credentials. */
export async function resolveCatalogue(options = {}, processEnv = process.env) {
  assertKnownOptions('resolveCatalogue(options)', options, CATALOGUE_OPTIONS);
  return catalogueReport(loadCatalogue(options, processEnv), options);
}

/** The list command has already inspected the selected worktrees. Use the same snapshot in its paths section. */
export async function catalogueReport(catalogue, options, checked = new Map()) {
  const sites = [];
  const selected =
    options.site ??
    catalogue.settings.values.PAQVILO_SITE ??
    catalogue.root.defaultSite ??
    Object.keys(catalogue.sites)[0];
  for (const [name, site] of Object.entries(catalogue.sites)) {
    if (options.site && options.site !== name) continue;
    // Only the selected launch inherits one-off choices. Keep its implicit site implicit so PAQVILO_SOURCE applies.
    const args = name === selected ? options : { site: name };
    const cfg = checked.get(name) ?? (await siteConfiguration(catalogue, name, site, args));
    sites.push(await resolvedSite(catalogue, name, cfg, args));
  }
  return {
    schemaVersion: 1,
    configFile: catalogue.configFile,
    sourceRoot: catalogue.sourceRoot,
    provenance: { sourceRoot: catalogue.provenance.sourceRoot },
    sites,
  };
}

/** Whether the port in effect (projectPort) is the project's own or one that it inherits. */
const portFromProject = (project, sitePort) =>
  project?.port != null || (sitePort == null && project?.inheritedPort != null);

async function resolvedSite(catalogue, name, cfg, args) {
  const mirage = cfg.mirageConfig;
  const selection = cfg.sourceSelection;
  const project = mirage.project ? await loadProjectConfig(mirage.project) : null;
  const portal =
    project?.portals.find((portal) => portal.sourceDir === cfg.sourceDir) ??
    project?.portals.find((portal) => portal.id === project.defaultPortal);
  let roots = portal?.solutionRoots ?? project?.solutionRoots ?? mirage.solutionRoots;
  if (!project && cfg.sourceDir)
    roots = (await resolveSolutionRoots({ sourceDir: cfg.sourceDir, catalogue: mirage })).roots;
  const stateRoot = miragePaths(cfg).discoveryRoot;
  const sourceOverride = args.source ? 'command line' : !args.site && catalogue.settings.origin.PAQVILO_SOURCE;
  return {
    name,
    ...(selection && { environment: cfg.envName, sourceSelection: selection }),
    sourceDir: portal?.sourceDir ?? cfg.sourceDir,
    solutionRoots: roots,
    mirage: {
      port: projectPort(project, mirage.port) ?? DEFAULT_PORT,
      ...(selection?.plugins && { pluginAssemblyBuilds: mirage.pluginAssemblyBuilds }),
      stateFile: project
        ? projectStateFile(project, portal?.id ?? 'organization', path.join(stateRoot, 'projects'))
        : catalogueStateFile(stateRoot, cfg, roots),
    },
    provenance: {
      ...catalogue.provenance.sites[name],
      ...(cfg.sourceDir && sourceOverride && { sourceDir: sourceOverride }),
      ...(selection?.portal && { sourceDir: 'source profile' }),
      ...(selection?.solutions && { solutionRoots: 'source profile' }),
      ...(selection && { stateFile: 'source profile' }),
      ...(project ? { sourceDir: 'Mirage project', solutionRoots: 'Mirage project', stateFile: 'Mirage project' } : {}),
      ...(portFromProject(project, mirage.port) && { port: 'Mirage project' }),
    },
  };
}

async function siteConfiguration(catalogue, name, site, options) {
  if (mirageOnlySite(site))
    return (await import('./standalone-mirage.mjs')).standaloneCatalogueConfiguration(catalogue, name, options);
  return resolveConfig(catalogue, options, { checkSource: false });
}
