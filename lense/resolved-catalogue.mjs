import path from 'node:path';
import { loadCatalogue, resolveConfig, mirageOnlySite } from './config.mjs';
import { hasSourceProfiles } from './source-reports.mjs';
import { catalogueStateFile } from '../mirage/lib/source-state.mjs';
import { resolveSolutionRoots } from '../mirage/lib/solution-roots.mjs';
import { loadProjectConfig, projectStateFile } from '../mirage/lib/project-config.mjs';
import { DEFAULT_PORT, miragePaths } from './commands/mirage.mjs';

/** JSON-safe resolved paths and provenance; no browser discovery or credentials. */
export async function resolveCatalogue(options = {}, processEnv = process.env) {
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
    const cfg = checked.get(name) ?? (await siteConfiguration(catalogue, name, site, options, name === selected));
    sites.push(await resolvedSite(catalogue, name, cfg));
  }
  return {
    schemaVersion: 1,
    configFile: catalogue.configFile,
    sourceRoot: catalogue.sourceRoot,
    provenance: { sourceRoot: catalogue.provenance.sourceRoot },
    sites,
  };
}

async function resolvedSite(catalogue, name, cfg) {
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
  return {
    name,
    ...(selection && { environment: cfg.envName, sourceSelection: selection }),
    sourceDir: portal?.sourceDir ?? cfg.sourceDir,
    solutionRoots: roots,
    mirage: {
      port: mirage.port ?? DEFAULT_PORT,
      ...(selection?.plugins && { pluginAssemblyBuilds: mirage.pluginAssemblyBuilds }),
      stateFile: project
        ? projectStateFile(project, portal?.id, path.join(stateRoot, 'projects'))
        : catalogueStateFile(stateRoot, cfg, roots),
    },
    provenance: {
      ...catalogue.provenance.sites[name],
      ...(selection?.portal && { sourceDir: 'source profile' }),
      ...(selection?.solutions && { solutionRoots: 'source profile' }),
      ...(selection && { stateFile: 'source profile' }),
      ...(project ? { sourceDir: 'Mirage project', solutionRoots: 'Mirage project', stateFile: 'Mirage project' } : {}),
    },
  };
}

async function siteConfiguration(catalogue, name, site, options, selected) {
  if (mirageOnlySite(site))
    return (await import('./standalone-mirage.mjs')).standaloneCatalogueConfiguration(
      catalogue,
      name,
      selected ? options : {},
    );
  if (!hasSourceProfiles(site) && options['source-profile'] === undefined)
    return resolveConfig(catalogue, { ...options, site: name }, { checkSource: false });
  return resolveConfig(catalogue, selected ? options : { site: name }, { checkSource: false });
}
