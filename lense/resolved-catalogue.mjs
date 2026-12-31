import path from 'node:path';
import { CATALOGUE_OPTIONS, loadCatalogue, resolveConfig, mirageOnlySite } from './config.mjs';
import { assertKnownOptions } from '../mirage/lib/known-options.mjs';
import { catalogueStateFile, miragePaths } from '../mirage/lib/source-state.mjs';
import { discoverSolutionRoots } from '../mirage/lib/solution-roots.mjs';
import { repositoryFolder } from './git.mjs';
import { loadProjectConfig, projectPort, projectStateFile } from '../mirage/lib/project-settings.mjs';
import { DEFAULT_PORT } from '../mirage/lib/runtime-port.mjs';

/** JSON-safe resolved paths and provenance; no browser discovery or credentials. */
export async function resolveCatalogue(options = {}, processEnv = process.env) {
  assertKnownOptions('resolveCatalogue(options)', options, CATALOGUE_OPTIONS);
  return catalogueReport(loadCatalogue(options, processEnv), options);
}

/**
 * The folder whose neighbours Solution discovery reads: the checkout that holds `directory` as the discovery finds it
 * (git.mjs repositoryFolder), or null without one.
 */
const repositoryOf = (directory) => repositoryFolder(directory) ?? null;

/**
 * The Solution roots a start of a catalogue site without a project file reads, and where they come from: the ones its
 * settings list (`catalogue`), else the ones found beside its checkout (`discovered`), as resolveSolutionRoots answers
 * (mirage/lib/solution-roots.mjs). `found` belongs to one report: the neighbours of a repository are read once for all
 * the sites in that repository, and every site gets a list of its own.
 */
export async function siteSolutionRoots({ sourceDir, mirageConfig }, found = new Map()) {
  if (mirageConfig.solutionRoots?.length)
    return { roots: mirageConfig.solutionRoots.map((root) => path.resolve(root)), source: 'catalogue' };
  const repository = repositoryOf(sourceDir);
  if (!found.has(repository)) found.set(repository, repository ? discoverSolutionRoots(sourceDir) : []);
  return { roots: [...(await found.get(repository))], source: 'discovered' };
}

/**
 * The list command has already inspected the selected worktrees and looked beside them. Use the same snapshot in its
 * paths section.
 */
export async function catalogueReport(catalogue, options, checked = new Map(), found = new Map()) {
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
    sites.push(await resolvedSite(catalogue, name, cfg, args, found));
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

async function resolvedSite(catalogue, name, cfg, args, found) {
  const mirage = cfg.mirageConfig;
  const selection = cfg.sourceSelection;
  const project = mirage.project ? await loadProjectConfig(mirage.project) : null;
  const portal =
    project?.portals.find((portal) => portal.sourceDir === cfg.sourceDir) ??
    project?.portals.find((portal) => portal.id === project.defaultPortal);
  let roots = portal?.solutionRoots ?? project?.solutionRoots ?? mirage.solutionRoots;
  let discovered = false;
  if (!project && cfg.sourceDir) {
    const effective = await siteSolutionRoots(cfg, found);
    roots = effective.roots;
    discovered = effective.source === 'discovered';
  }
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
      // No file lists roots that were looked for beside the checkout.
      ...(discovered && { solutionRoots: 'discovered' }),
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
