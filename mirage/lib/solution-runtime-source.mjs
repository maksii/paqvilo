import { assertKnownOptions } from './known-options.mjs';
import { scanSolutionSources, buildSolutionSchema, withoutSolutions } from './solution-schema.mjs';
import { solutionSideFileHashes } from './solution-content-fingerprint.mjs';
import { withCorrectedSolution } from './deployment-profiles.mjs';
import { importSolutionMetadata } from './solution-metadata.mjs';
import { importSolutionData } from './solution-data.mjs';
import { importOperationWorkflows } from './exported-operations.mjs';
import { importSolutionOperationSources } from './operation-catalogue.mjs';
import { solutionApps } from './model-driven/catalogue.mjs';
import { importModelDrivenResources } from './model-driven-resources.mjs';
import { buildSourceGraph } from './source-graph.mjs';
import { currentInventory } from './solution-inventory.mjs';

/**
 * Load organization sources without creating a portal or reading an unrelated directory. A root that cannot be read is a
 * finding of the result: reports list it, and a host refuses it (assertReadableRoots).
 */
export async function loadOrganizationSources(options = {}) {
  const sources = await readOrganizationSources(options);
  const { scan, metadata, solutionData, workflows } = sources;
  return { ...sources, graph: buildSourceGraph({ scan, metadata, solutionData, workflows }) };
}

// An organization snapshot and a portal-aware graph share the source reads, but index different inputs.
async function readOrganizationSources({
  solutionRoots = [],
  analysisLimits,
  solutionOrder = 'derived',
  modelDriven,
  lcid = 1033,
  cacheFile,
  diagnostic = () => {},
  projectRoot = null,
  uninstalled = [],
  pluginAssemblyBuilds = null,
  pluginAssemblySources = null,
  selectedPluginRoot = null,
  // The loaded deployment profile, whose corrections of the Solutions apply; reports of the plain sources pass none.
  profiles = null,
  // The observed settings in force: the SDK messages, rule ownership and plug-in sources that the Solutions do not state.
  observed = null,
} = {}) {
  const scan = await withCorrectedSolution(
    profiles,
    withoutSolutions(
      await scanSolutionSources(solutionRoots, { order: solutionOrder, cacheFile, analysisLimits }),
      uninstalled,
    ),
  );
  const sideHashes = solutionSideFileHashes(scan.layers, scan.cache);
  const schema = buildSolutionSchema(scan, { lcid, sideHashes });
  const [metadata, solutionData, workflows, operations] = await Promise.all([
    importSolutionMetadata(solutionRoots, {
      scan,
      schema,
      sideHashes,
      observed,
      lcid,
      pluginAssemblyBuilds,
      pluginAssemblySources,
      selectedPluginRoot,
    }),
    importSolutionData(solutionRoots, { scan, schema, lcid, allowUnreadableRoots: true }),
    importOperationWorkflows(scan.layers),
    importSolutionOperationSources(scan.layers),
  ]);
  metadata.modelDrivenApps = solutionApps(scan, { lcid, projectRoot });
  const clientResources = await importModelDrivenResources(scan.layers, {
    clientSources: modelDriven?.clientSources,
    diagnostic,
    projectRoot,
  });
  metadata.modelDrivenRibbonDocuments = clientResources.ribbonDocuments;
  metadata.modelDrivenAppActions = clientResources.appActions;
  await scan.cache?.save();
  scan.cache?.release();
  return {
    scan,
    schema,
    metadata,
    solutionData,
    workflows,
    operations,
    clientResources,
    inventory: currentInventory(scan.inventory ?? []),
  };
}

/** Load the Solution (and optional portal) sources once and return their graph. Public: `paqvilo/mirage`. */
export async function loadSourceGraph({
  solutionRoots = [],
  solutionOrder = 'derived',
  sourceDir = null,
  lcid = 1033,
  bindings,
  ...unknown
} = {}) {
  assertKnownOptions('loadSourceGraph(options)', unknown, [
    'solutionRoots',
    'solutionOrder',
    'sourceDir',
    'lcid',
    'bindings',
  ]);
  const sources = await readOrganizationSources({ solutionRoots, solutionOrder, lcid });
  const portal = sourceDir ? await (await import('./importer.mjs')).importPortal(sourceDir, { lcid }) : null;
  return buildSourceGraph({ ...sources, portal, bindings });
}
