// Offline checks shared by Doctor and the Mirage commands that prepare a local runtime.
import { declaredFacts } from '../mirage/lib/platform-facts.mjs';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { askWindowsRefusal } from '../mirage/lib/loopback-port.mjs';
import { withoutEvidence } from '../mirage/lib/merge-settings.mjs';
import { DEFAULT_PORT } from '../mirage/lib/runtime-port.mjs';
import { catalogueStateFile, miragePaths } from '../mirage/lib/source-state.mjs';
import { isSolutionRoot, SOLUTION_ROOT_KINDS, solutionRootKind } from '../mirage/solution-root-path.mjs';
import { TOOLKIT_CLI } from './command-hint.mjs';
import { TOOL_ROOT } from './config.mjs';
import { isFile, samePath } from './local-file.mjs';
import { mirageCommandHint } from './stop-command.mjs';

/** Shared with Solution discovery, so repeated orderings reuse parsed Solution files. */
// Resolved at each use from the working directory of that command, as the other `.paqvilo` paths are.
const solutionOrderCache = () => path.join(process.cwd(), '.paqvilo', 'simulator', 'cache', 'solution-discovery.json');
export const solutionOrderOf = (cfg) => (cfg?.mirageConfig?.solutionOrder === 'explicit' ? 'explicit' : 'derived');
export const sameOrder = (a, b) => a.length === b.length && a.every((item, index) => samePath(item, b[index]));
export const rootNames = (roots) => roots.map((root) => path.basename(root)).join(' → ');

/**
 * Solution roots in their dependency order, the order Solution discovery, bootstrap and the
 * data scaffold apply: a root exporting a table's full definition precedes roots that only
 * extend it; independent roots keep their listed order. Cycles are added to `diagnostics`.
 */
export async function derivedSolutionOrder(roots, { diagnostics = [], cacheFile = solutionOrderCache() } = {}) {
  const resolved = [...new Set(roots.map((root) => path.resolve(root)))];
  if (resolved.length < 2 || resolved.some((root) => !isSolutionRoot(root))) return resolved;
  const { scanSolutionSources } = await import('../mirage/lib/solution-schema.mjs');
  const scan = await scanSolutionSources(resolved, { cacheFile, order: 'derived' });
  try {
    await scan.cache?.save({ prune: false });
  } catch {
    /* the cache only saves parsing time */
  }
  diagnostics.push(...(scan.diagnostics ?? []).filter((item) => item.code === 'SOLUTION_ORDER_CYCLE'));
  const ordered = [];
  for (const layer of scan.layers) {
    const input = resolved.find((root) => samePath(root, layer.input));
    if (input && !ordered.includes(input)) ordered.push(input);
  }
  return [...ordered, ...resolved.filter((root) => !ordered.includes(root))];
}

// Init recommendations select configuration and source inputs. Runtime stop
// ownership can live elsewhere, and must not remove the selected site here.
export function configurationHintScope(cfg, args = {}) {
  const config = args.config ? path.resolve(args.config) : cfg.configFile;
  const repo = args.repo ? path.resolve(args.repo) : cfg.sourceRoot;
  const site = cfg.catalogueSite ?? cfg.siteName ?? args.site;
  return [
    ...(config ? ['--config', config] : []),
    ...(repo ? ['--repo', repo] : []),
    ...(site ? ['--site', site] : []),
  ];
}

/** Offline check whether a loopback port can be bound now (it may be taken a moment later). */
export function portAvailable(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true)));
  });
}

/**
 * Mirage readiness for one resolved site, without starting it: dependencies, catalogued project,
 * Solution roots, data pack modules, a writable state folder and the configured port. With `settingsProfile` (the ID of a
 * deployment profile, or null for the default one) the report also says where each setting comes from.
 */
/* NOSONAR: single-pass routine, splitting it would change shared state */ export async function mirageReadiness(
  cfg,
  {
    dependencies,
    stateRoot = miragePaths(cfg).discoveryRoot,
    checkPort = portAvailable,
    compareProfiles = false,
    settingsProfile,
    sdkReadiness = installedSdk,
  } = {},
) {
  const { loadProjectConfig, observedConfig, observedForProfile, projectPort, projectStateFile } =
    await import('../mirage/lib/project-settings.mjs');
  const configured = cfg.mirageConfig ?? { project: null, solutionRoots: [], dataPacks: [], port: null, preset: null };
  const errors = [],
    warnings = [];
  const readiness = dependencies ?? (await import('../scripts/ensure-dependencies.mjs')).dependencyReadiness(TOOL_ROOT);
  const mirageDependencies = readiness.projects?.find((item) => item.name === 'mirage');
  const dependencyReport = mirageDependencies
    ? { ready: Boolean(mirageDependencies.ready), reason: mirageDependencies.reason }
    : { ready: false, reason: 'mirage/package.json is missing from this toolkit' };
  if (!dependencyReport.ready) errors.push(`Mirage dependencies: ${dependencyReport.reason}`);
  const project = {
    configured: Boolean(configured.project),
    file: configured.project ?? null,
    ready: !configured.project,
  };
  let loaded = null;
  if (configured.project) {
    if (!isFile(configured.project)) {
      project.ready = false;
      project.error = 'The project file does not exist.';
      errors.push(
        `Mirage project ${configured.project} does not exist; run ${mirageCommandHint([['mirage', 'init', ...configurationHintScope(cfg)]], { cli: TOOLKIT_CLI })}`,
      );
    } else {
      try {
        loaded = await loadProjectConfig(path.resolve(configured.project));
        Object.assign(project, {
          ready: true,
          version: loaded.version,
          defaultPortal: loaded.defaultPortal,
          portals: loaded.portals.map((item) => item.id),
          references: loaded.references.map((item) => item.id),
        });
      } catch {
        project.ready = false;
        project.error =
          'The project configuration could not be read or validated. Inspect its syntax, schema version and declared source paths.';
        errors.push(`Mirage project ${configured.project}: ${project.error}`);
      }
    }
  }
  let selectedRoots = readinessRoots(loaded, configured);
  if (!selectedRoots) {
    try {
      selectedRoots = {
        source: 'discovered',
        roots: await (await import('../mirage/lib/solution-roots.mjs')).discoverSolutionRoots(cfg.sourceDir),
      };
    } catch (error) {
      warnings.push(`Solution discovery failed: ${error.message.split('\n')[0]}`);
      selectedRoots = { source: 'discovered', roots: [] };
    }
  }
  const { source, roots } = selectedRoots;
  // The order the runtime layers the roots in: the dependency order unless explicitly overridden
  // (a project's solutionOrder, else the site's mirage.solutionOrder).
  const order = readinessSolutionOrder(loaded, source, cfg);
  let effective = roots,
    derivedOrder = null;
  if (roots.length > 1 && source !== 'discovered' && roots.every(isSolutionRoot)) {
    const diagnostics = [];
    try {
      derivedOrder = await derivedSolutionOrder(roots, {
        diagnostics,
        cacheFile: path.join(stateRoot, 'cache/solution-discovery.json'),
      });
      if (order === 'derived') effective = derivedOrder;
      else if (!sameOrder(roots, derivedOrder)) {
        const owner = loaded ? 'Mirage project ' + configured.project : 'sites.' + cfg.siteName + '.mirage';
        let remedy = '';
        if (loaded)
          remedy =
            ' Set solutionOrder: derived or rerun ' +
            mirageCommandHint([['mirage', 'init', ...configurationHintScope(cfg), '--force']], { cli: TOOLKIT_CLI }) +
            '.';
        warnings.push(
          `${owner} layers its Solution roots in the listed order ${rootNames(roots)} (solutionOrder: explicit), which differs from their dependency order ${rootNames(derivedOrder)}; forms, views and tables can then resolve to other Solution files than discovery, bootstrap and the data scaffold use.${remedy}`,
        );
      }
      for (const item of diagnostics) warnings.push(`Solution order: ${item.message}`);
    } catch (error) {
      warnings.push(`The Solution dependency order could not be derived: ${error.message.split('\n')[0]}`);
    }
  }
  const solutionRoots = readinessSolutionRootSummary(source, order, effective, derivedOrder, errors);
  let pluginBuilds;
  if (configured.selectedPluginRoot) {
    try {
      const { validateSelectedPluginBuilds } = await import('../mirage/lib/solution-metadata.mjs');
      pluginBuilds = await validateSelectedPluginBuilds(effective, configured.pluginAssemblyBuilds, {
        order,
        root: configured.selectedPluginRoot,
      });
    } catch (error) {
      errors.push(error.message);
    }
  }
  if (!roots.length && source !== 'project')
    warnings.push(
      'No Solution roots are configured or discovered; forms, views and table metadata come from the portal export only.',
    );
  // What a start of the site uses: the project file is entered at the portal of the site's source, and a setting that it
  // does not state comes from the catalogue.
  const { linkedSettings, readPortalFacts } = await import('../mirage/lib/linked-settings.mjs');
  const settings = linkedSettings({ project: loaded, catalogue: configured, sourceDir: cfg.sourceDir });
  const projectPortal = settings.portal;
  const projectObserved = settings.observedSource === 'project' ? settings.observed : null;
  let observed = projectObserved,
    observedSource = projectObserved ? 'project' : null;
  const inPortal = projectPortal ? `portal ${projectPortal.id} in ` : '';
  if (configured.observed) {
    try {
      const catalogued = observedConfig(configured.observed, `sites.${cfg.siteName}.mirage.observed`, {
        // A project that cannot be read has an error of its own.
        deploymentProfiles: settings.deploymentProfiles ?? (configured.project && !loaded ? undefined : {}),
      });
      if (!projectObserved) {
        if (loaded || !configured.project) [observed, observedSource] = [catalogued, catalogued ? 'catalogue' : null];
      } else if (JSON.stringify(catalogued) !== JSON.stringify(projectObserved))
        warnings.push(
          `sites.${cfg.siteName}.mirage.observed differs from ${inPortal}${configured.project}, whose observed behaviour applies; run ${mirageCommandHint([['mirage', 'init', ...configurationHintScope(cfg), '--force']], { cli: TOOLKIT_CLI })} to rewrite the project file`,
        );
    } catch (error) {
      errors.push(`Mirage observed behaviour: ${error.message.split('\n')[0]}`);
    }
  }
  const declared = settings.facts;
  for (const [name, value] of Object.entries(declaredFacts(configured)))
    if (declared[name] !== value)
      warnings.push(
        `sites.${cfg.siteName}.mirage.${name} is ${value}, but portal ${projectPortal.id} in ${configured.project} has ${declared[name]}, which applies; set it in the project file`,
      );
  const dotnetSdk = await sdkReadiness({ project: loaded, catalogue: configured });
  if (dotnetSdk && !dotnetSdk.ok) warnings.push(`${dotnetSdk.reason} Needed by: ${dotnetSdk.neededBy.join(', ')}.`);
  const dataPacks = (configured.dataPacks ?? []).map((pack) => ({ ...pack, exists: isFile(pack.module) }));
  for (const pack of dataPacks.filter((item) => !item.exists))
    errors.push(`Mirage data pack module does not exist: ${pack.module}`);
  const stateDir = { path: stateRoot, writable: false };
  try {
    await fs.mkdir(stateRoot, { recursive: true });
    const probe = path.join(stateRoot, `.doctor-${process.pid}-${Date.now()}.tmp`);
    await fs.writeFile(probe, '');
    await fs.rm(probe, { force: true });
    stateDir.writable = true;
  } catch (error) {
    stateDir.error = error.message.split('\n')[0];
    errors.push(`Mirage state folder ${stateRoot} is not writable: ${stateDir.error}`);
  }
  const portNumber = projectPort(loaded, configured.port) ?? DEFAULT_PORT;
  const port = { port: portNumber, available: portNumber === 0 ? true : await checkPort(portNumber) };
  const refused = port.available ? '' : await askWindowsRefusal(portNumber);
  if (refused) warnings.push(`${refused} Pass --port 0 (any free port) or set another port.`);
  else if (!port.available)
    warnings.push(
      `Port ${portNumber} is in use. mirage dev/start reuse a matching toolkit-owned Mirage there; otherwise pass --port 0 (any free port) or another port.`,
    );
  let platformStyles = { mode: 'placeholder' };
  try {
    const { platformStylesStatus } = await import('../mirage/lib/platform-styles.mjs');
    const file =
      projectPortal && loaded
        ? projectStateFile(loaded, projectPortal.id, path.join(miragePaths(cfg).discoveryRoot, 'projects'))
        : catalogueStateFile(miragePaths(cfg).discoveryRoot, cfg, effective);
    const { readStateFile } = await import('../mirage/lib/state-storage.mjs');
    platformStyles = platformStylesStatus(
      (await readStateFile(file, { sections: ['simulator'] })).simulator?.shellProfile,
    );
  } catch {
    /* Missing state uses the structural fallback. */
  }
  const { correctionsStatus, deploymentProfilesStatus, resolveDeploymentProfiles } =
    await import('../mirage/lib/deployment-profiles.mjs');
  const deploymentProfiles = await deploymentProfilesStatus(settings.deploymentProfiles ?? resolveDeploymentProfiles());
  for (const profile of deploymentProfiles.profiles)
    if (!profile.valid) {
      const message = `Deployment profile '${profile.id}': ${profile.error.message}`;
      ([deploymentProfiles.default, settingsProfile].includes(profile.id) ? errors : warnings).push(message);
    }
  const profiled = {
    deploymentProfiles: settings.deploymentProfiles,
    deploymentProfile: settings.deploymentProfile,
    corrections: settings.corrections,
  };
  const corrections = await correctionsStatus(profiled);
  // A start with any of the profiles reads every entry, so a refused one stops them all.
  errors.push(...(corrections?.errors ?? []));
  // The comparison reads the same export.
  const sourceCache = compareProfiles
    ? new (await import('../mirage/lib/portal-source-cache.mjs')).PortalSourceCache()
    : null;
  // The profile that `--deployment-profile` names, else the one of a start: the observed values, the platform facts and
  // the findings all describe this one. The checks above are about a start, or about every profile.
  const activeProfile = settingsProfile ?? deploymentProfiles.default;
  const configuredObserved = observed;
  observed = observedForProfile(configuredObserved, profiled.deploymentProfiles, activeProfile);
  const { observedProfilesReport } = await import('../mirage/lib/observed-profiles.mjs');
  const observedProfiles = observedProfilesReport(configuredObserved, observed, activeProfile);
  // Null without a source that can be read: the checkout checks report that.
  const facts = await readPortalFacts(settings, {
    observed,
    sourceCache,
    activeProfile,
    pin: settingsProfile ? { profile: settingsProfile } : null,
  });
  const { observedFindings } = await import('../mirage/lib/observed-export-findings.mjs');
  // A declared fact that the export contradicts.
  for (const { code, message } of facts?.ignored ?? []) warnings.push(`${code}: ${message}`);
  const settingSources = settingsProfile === undefined ? null : await settingsReport();
  const profileComparison = compareProfiles
    ? await comparedProfiles(settings.deploymentProfiles, {
        sourceDir: settings.sourceDir,
        facts: declared,
        sourceCache,
        solutionRoots: effective,
        solutionOrder: order,
        analysisLimits: loaded?.analysisLimits ?? configured.analysisLimits,
        corrections: profiled.corrections,
      })
    : null;
  const hostedComparison = compareProfiles
    ? await comparedWithHosted(cfg, configured, { loaded, settings, sourceCache, effective, order })
    : null;
  async function settingsReport() {
    const { settingSourcesOf } = await import('./setting-sources.mjs');
    return settingSourcesOf({ cfg, project: loaded, settings, profile: settingsProfile, sourceCache });
  }
  return {
    ready: errors.length === 0,
    catalogue: configured,
    ...(pluginBuilds ? { pluginBuilds } : {}),
    dependencies: dependencyReport,
    project,
    solutionRoots,
    observed,
    observedSource,
    ...(observedProfiles ? { observedProfiles } : {}),
    platformFacts: facts?.platformFacts ?? null,
    ...(settingSources ? { settings: settingSources } : {}),
    dataPacks,
    ...(dotnetSdk ? { dotnetSdk } : {}),
    stateDir,
    port,
    platformStyles,
    deploymentProfiles,
    ...(profileComparison ? { profileComparison } : {}),
    ...(hostedComparison ? { hostedComparison } : {}),
    corrections,
    platform: withoutEvidence(settings.platform) ?? null,
    localOverrides: configured.localOverrides,
    errors,
    warnings,
    findings: [
      ...(await configurationFindings(cfg, configured, loaded)),
      ...(facts?.observedFindings ?? observedFindings(null, observed)),
      ...(facts?.undeclared ?? []),
    ],
  };
}

const installedSdk = async (settings) =>
  (await import('../mirage/lib/dotnet-sdk-readiness.mjs')).dotnetSdkReadiness(settings);

/** How far the deployment profiles drift apart, or why that is unknown; null without profiles. */
async function comparedProfiles(config, inputs) {
  const { profileComparisonSummary } = await import('../mirage/lib/profile-comparison.mjs');
  try {
    return await profileComparisonSummary(config, inputs);
  } catch (error) {
    return { error: error.message };
  }
}

/** How old the captures of the hosted environments are and how far they differ, or why that is unknown. */
async function comparedWithHosted(cfg, configured, { loaded, settings, sourceCache, effective, order }) {
  // A project that cannot be read is an error of this report already.
  if (configured.project && !loaded) return { error: `the project file ${configured.project} cannot be used` };
  const { hostedSummary } = await import('../mirage/lib/hosted-comparison.mjs');
  const { plainNamesOf } = await import('../mirage/lib/harmless-values.mjs');
  const { portal, deploymentProfiles, corrections } = settings;
  const inputs = {
    sourceDir: settings.sourceDir,
    facts: settings.facts,
    sourceCache,
    solutionRoots: portal?.solutionRoots ?? effective,
    solutionOrder: order,
    analysisLimits: loaded?.analysisLimits ?? configured.analysisLimits,
  };
  try {
    return await hostedSummary(cfg, {
      profileConfig: deploymentProfiles,
      inputs,
      corrections,
      plainValues: plainNamesOf(configured, loaded),
    });
  } catch (error) {
    return { error: error.message };
  }
}

/** What the settings of the catalogue site and its project file say without effect. Information only: no gate reads it. */
async function configurationFindings(cfg, configured, loaded) {
  const { configEvidenceFindings, configEvidenceFindingsOf } = await import('../mirage/lib/config-evidence.mjs');
  const catalogued = configEvidenceFindings(configured);
  // A project that takes its settings from this catalogue names the same places again.
  const repeated = ({ file, message }) =>
    cfg.configFile && samePath(file, cfg.configFile) && catalogued.some((entry) => entry.message === message);
  return [...catalogued, ...configEvidenceFindingsOf(loaded).filter((entry) => !repeated(entry))];
}

function readinessRoots(loaded, configured) {
  if (loaded) return { source: 'project', roots: loaded.solutionRoots ?? [] };
  if (configured.project) return { source: 'project', roots: [] };
  if (configured.solutionRoots?.length) return { source: 'catalogue', roots: configured.solutionRoots };
  return null;
}

function readinessSolutionOrder(loaded, source, cfg) {
  if (loaded) return loaded.solutionOrder === 'derived' ? 'derived' : 'explicit';
  if (source === 'discovered') return 'derived';
  return solutionOrderOf(cfg);
}

function readinessSolutionRootSummary(source, order, effective, derivedOrder, errors) {
  const solutionRoots = {
    source,
    order,
    roots: effective.map((root) => ({ path: root, exists: solutionRootKind(root) !== 'missing' })),
    ...(derivedOrder ? { derivedOrder } : {}),
  };
  for (const root of solutionRoots.roots.filter((item) => !item.exists))
    errors.push(`Mirage Solution root does not exist: ${root.path}`);
  for (const root of effective.filter((item) => solutionRootKind(item) === 'unsupported'))
    errors.push(`Mirage Solution root is not ${SOLUTION_ROOT_KINDS}: ${root}`);
  return solutionRoots;
}
