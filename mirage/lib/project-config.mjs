import path from 'node:path';
import { importProfiledPortal } from './profiled-portal.mjs';
import { importSolutionMetadata } from './solution-metadata.mjs';
import { importSolutionData } from './solution-data.mjs';
import { scanSolutionSources, buildSolutionSchema } from './solution-schema.mjs';
import { solutionSideFileHashes } from './solution-content-fingerprint.mjs';
import { SolutionFileCache } from './solution-cache.mjs';
import { applyObserved } from './observed-export-findings.mjs';
import { loadOrganizationSources } from './solution-runtime-source.mjs';
import {
  loadPortalProfile,
  resolveDeploymentProfiles,
  withCorrectedSolution,
  withCorrectedVariables,
} from './deployment-profiles.mjs';
// Register pack exports before a runtime reads project data packs. Settings-only readers use project-settings directly.
import './provider-modules.mjs';
import { declaredFacts } from './platform-facts.mjs';
import { defaultedSetting, observedConfig, observedForProfile } from './project-settings.mjs';

export * from './project-settings.mjs';

/**
 * Import all configured sources locally and deterministically; this performs no network access. A portal is read with its
 * default deployment profile, or with the one that its `profilePin` selects.
 */
export async function bootstrapProject(project, { lcid = project.lcid ?? 1033, cacheFile } = {}) {
  if (project.runtime?.kind && project.runtime.kind !== 'power-pages') {
    const deploymentProfiles = project.deploymentProfiles ?? resolveDeploymentProfiles();
    const organization = await loadOrganizationSources({
      solutionRoots: project.solutionRoots,
      analysisLimits: project.analysisLimits,
      solutionOrder: project.solutionOrder,
      modelDriven: defaultedSetting(project, 'modelDriven'),
      lcid,
      cacheFile,
      pluginAssemblyBuilds: project.pluginAssemblyBuilds ?? null,
      pluginAssemblySources: project.pluginAssemblySources ?? null,
      observed: observedForProfile(
        observedConfig(project.observed, 'observed', { deploymentProfiles }),
        deploymentProfiles,
        deploymentProfiles.default ?? null,
      ),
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
  // Portals share the layers unless the corrections of one of them change its Solutions.
  const correctedLayers = async (profiles, roots) => {
    const loaded = await loadLayers(roots);
    const scan = await withCorrectedSolution(profiles, loaded.scan);
    if (scan === loaded.scan) return loaded;
    return { ...loaded, scan, schema: buildSolutionSchema(scan, { lcid, sideHashes: loaded.sideHashes }) };
  };
  const portals = [];
  for (const source of project.portals) {
    const deploymentProfiles = source.deploymentProfiles ?? resolveDeploymentProfiles();
    const loadedProfiles = await loadPortalProfile(source, source.profilePin);
    const observed = observedForProfile(
      observedConfig(source.observed ?? project.observed, 'observed', { deploymentProfiles }),
      deploymentProfiles,
      loadedProfiles.profile,
    );
    const portal = applyObserved(
      await importProfiledPortal(source.sourceDir, loadedProfiles, {
        lcid,
        cache: portalCache,
        profileName: source.deploymentProfile,
        sources: source.sourceCache ?? null,
        ...declaredFacts(source),
      }),
      observed,
      loadedProfiles.profile,
    );
    const roots = source.solutionRoots ?? project.solutionRoots;
    const { scan, schema, sideHashes } = await correctedLayers(loadedProfiles, roots);
    const metadata = await importSolutionMetadata(roots, {
      portal,
      lcid,
      scan,
      schema,
      sideHashes,
      observed,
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
    const activeProfiles = withCorrectedVariables(loadedProfiles, solutionData.environmentVariables);
    portals.push({ ...source, portal, metadata, solutionData, activeProfiles, layers: scan.layers });
  }
  const shared = await loadLayers(project.solutionRoots);
  const solutionData = await importSolutionData(project.solutionRoots, { ...shared, lcid, allowUnreadableRoots: true });
  await cache.save();
  await portalCache.save();
  cache.release();
  portalCache.release();
  return { project, portals, solutionData };
}
