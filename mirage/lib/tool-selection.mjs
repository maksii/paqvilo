// What the catalogue and project options of a public tool select, with the defaults that a start has.
import path from 'node:path';
import { configuredRuntimeOptions, resolveRuntimeSelection } from './configured-runtime.mjs';
import { projectStateFile } from './project-config.mjs';
import { catalogueStateFile, miragePaths } from './source-state.mjs';

/** Refuses options that select twice, or select a portal of nothing. */
export function assertToolSelection(values) {
  const selector = ['site', 'config', 'env', 'repo'].find((name) => values[name] !== undefined);
  if (values.project && selector) throw new Error(`Use --project or a catalogue site, not both: --${selector}.`);
  if (values.portal && !values.project) throw new Error('--portal selects a portal of --project.');
}

/** The catalogue and its site that the options, the settings or the defaults of the catalogue name. */
async function catalogueSite(values) {
  if (values.project) return {};
  const { catalogueOptions, loadCatalogue } = await import('../../lense/config.mjs');
  const { configFile, root, settings, sites } = loadCatalogue(catalogueOptions(values));
  return {
    config: configFile,
    site: values.site ?? settings.values.PAQVILO_SITE ?? root.defaultSite ?? Object.keys(sites)[0],
  };
}

/** The runtime selection (configured-runtime.mjs) of these parsed options. */
export async function toolSelection(values) {
  return resolveRuntimeSelection(
    {
      ...(await catalogueSite(values)),
      env: values.env,
      repo: values.repo,
      sourceProfile: values['source-profile'],
      projectFile: values.project,
      portalId: values.portal,
    },
    { allowMissingSolutions: true },
  );
}

/** How a report names the selection. */
export const selectionLabel = ({ cfg, project }) => cfg?.siteName ?? path.basename(project.configFile);

/** The createSimulator options of a selection. */
export const selectionOptions = (selection) => configuredRuntimeOptions(selection);

/** The state file that a start of this selection uses. */
export function selectionStateFile({ cfg, project, selected, solutionRoots }, kind) {
  const { discoveryRoot } = miragePaths(cfg, { project: project?.configFile });
  const standalone = kind !== 'power-pages';
  if (project)
    return projectStateFile(project, standalone ? 'organization' : selected.id, path.join(discoveryRoot, 'projects'));
  if (standalone && !cfg.sourceSelection) return path.join(discoveryRoot, kind, 'state.json');
  return catalogueStateFile(discoveryRoot, cfg, solutionRoots);
}
