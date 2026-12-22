import { scanSolutionSources, buildSolutionSchema, withoutSolutions } from './solution-schema.mjs';
import { solutionSideFileHashes } from './solution-content-fingerprint.mjs';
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
export async function loadOrganizationSources({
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
} = {}) {
  const scan = withoutSolutions(
    await scanSolutionSources(solutionRoots, { order: solutionOrder, cacheFile, analysisLimits }),
    uninstalled,
  );
  const sideHashes = solutionSideFileHashes(scan.layers, scan.cache);
  const schema = buildSolutionSchema(scan, { lcid, sideHashes });
  const [metadata, solutionData, workflows, operations] = await Promise.all([
    importSolutionMetadata(solutionRoots, {
      scan,
      schema,
      sideHashes,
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
  // inventory: listed Solution components (solution-inventory.mjs); graph: read-only index over these results (source-graph.mjs).
  const graph = buildSourceGraph({ scan, metadata, solutionData, workflows });
  return {
    scan,
    schema,
    metadata,
    solutionData,
    workflows,
    operations,
    clientResources,
    inventory: currentInventory(scan.inventory ?? []),
    graph,
  };
}
