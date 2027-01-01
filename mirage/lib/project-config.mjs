import path from 'node:path';
import { importPortal } from './importer.mjs';
import { importSolutionMetadata } from './solution-metadata.mjs';
import { importSolutionData } from './solution-data.mjs';
import { scanSolutionSources, buildSolutionSchema } from './solution-schema.mjs';
import { solutionSideFileHashes } from './solution-content-fingerprint.mjs';
import { SolutionFileCache } from './solution-cache.mjs';
import { applyObserved } from './redirects.mjs';
import { loadOrganizationSources } from './solution-runtime-source.mjs';
import { resolveDeploymentProfiles, loadDeploymentProfiles } from './deployment-profiles.mjs';
// Register pack exports before a runtime reads project data packs. Settings-only readers use project-settings directly.
import './provider-modules.mjs';
import { defaultedSetting } from './project-settings.mjs';

export * from './project-settings.mjs';

/** Import all configured sources locally and deterministically; this performs no network access. */
export async function bootstrapProject(project, { lcid = project.lcid ?? 1033, cacheFile } = {}) {
  if (project.runtime?.kind && project.runtime.kind !== 'power-pages') {
    const organization = await loadOrganizationSources({
      solutionRoots: project.solutionRoots,
      analysisLimits: project.analysisLimits,
      solutionOrder: project.solutionOrder,
      modelDriven: defaultedSetting(project, 'modelDriven'),
      lcid,
      cacheFile,
      pluginAssemblyBuilds: project.pluginAssemblyBuilds ?? null,
      pluginAssemblySources: project.pluginAssemblySources ?? null,
    });
    return { project, portals: [], solutionData: organization.solutionData, organization };
  }
  const cache = await SolutionFileCache.open(cacheFile ?? null);
  // Duplicate-copy commit lookups of the portal exports, cached beside the solution cache.
  const portalCache = await SolutionFileCache.open(
    cacheFile ? path.join(path.dirname(cacheFile), 'portal-sources.json') : null,
  );
  const scans = new Map();
  const loadLayers = async (roots) => {
    const key = JSON.stringify(roots);
    if (!scans.has(key)) {
      const scan = await scanSolutionSources(roots, {
        cache,
        order: project.solutionOrder ?? 'derived',
        analysisLimits: project.analysisLimits,
      });
      const sideHashes = solutionSideFileHashes(scan.layers, scan.cache);
      scans.set(key, { scan, sideHashes, schema: buildSolutionSchema(scan, { lcid, sideHashes }) });
    }
    return scans.get(key);
  };
  const portals = [];
  for (const source of project.portals) {
    if (source.deploymentProfile && Object.keys(source.deploymentProfiles?.profiles ?? {}).length)
      throw new Error('Use deploymentProfiles or legacy deploymentProfile, not both.');
    const activeProfiles = await loadDeploymentProfiles(source.deploymentProfiles ?? resolveDeploymentProfiles());
    const portal = applyObserved(
      await importPortal(source.sourceDir, {
        lcid,
        cache: portalCache,
        ...(source.deploymentProfile ? { deploymentProfile: source.deploymentProfile } : {}),
        ...(activeProfiles.pagesFile
          ? { deploymentProfile: activeProfiles.profile, deploymentProfileFile: activeProfiles.pagesFile }
          : {}),
        ...(source.dataModel ? { dataModel: source.dataModel } : {}),
      }),
      source.observed,
    );
    const roots = source.solutionRoots ?? project.solutionRoots;
    const { scan, schema, sideHashes } = await loadLayers(roots);
    const metadata = await importSolutionMetadata(roots, {
      portal,
      lcid,
      scan,
      schema,
      sideHashes,
      observed: source.observed,
      pluginAssemblyBuilds: project.pluginAssemblyBuilds ?? null,
      pluginAssemblySources: project.pluginAssemblySources ?? null,
      selectedPluginRoot: project.selectedPluginRoot ?? null,
    });
    const solutionData = await importSolutionData(roots, {
      scan,
      schema,
      sideHashes,
      lcid,
      allowUnreadableRoots: true,
    });
    portals.push({ ...source, portal, metadata, solutionData, activeProfiles });
  }
  const shared = await loadLayers(project.solutionRoots);
  const solutionData = await importSolutionData(project.solutionRoots, { ...shared, lcid, allowUnreadableRoots: true });
  await cache.save();
  await portalCache.save();
  cache.release();
  portalCache.release();
  return { project, portals, solutionData };
}
