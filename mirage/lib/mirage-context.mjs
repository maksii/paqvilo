import { createSimulator } from '../server.mjs';
import { DataStore } from './data.mjs';
import { initialState } from './bootstrap.mjs';
import { applySolutionData, importSolutionData } from './solution-data.mjs';
import { migrateScenarioState } from './state-migration.mjs';
import { discoverPacks, presetLibrary, presetDescriptor, packModules } from './preset-registry.mjs';
import { activatePackDeniedRoutes } from '../parity-suite.mjs';
import { importPortal } from './importer.mjs';
import { catalogueFolders, loadCatalogue, resolveMirageConfig } from '../../lense/config.mjs';
import { loadProjectConfig } from './project-config.mjs';
import { fileURLToPath } from 'node:url';
import { loadDeploymentProfiles } from './deployment-profiles.mjs';
import { scanSolutionSources, buildSolutionSchema } from './solution-schema.mjs';
import { sourceDirectoryDigest } from './solution-cache.mjs';
import { PortalSourceCache } from './portal-source-cache.mjs';
import { assertKnownOptions } from './known-options.mjs';
import { SELECTION_OPTIONS } from './runtime-option-names.mjs';
import { abortable, assertSignal, throwIfAborted } from './start-signal.mjs';
import {
  assertSelectors,
  configuredRuntimeOptions,
  resolveRuntimeSelection,
  withoutUndefined,
} from './configured-runtime.mjs';

const immutable = (value) => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) immutable(child);
    Object.freeze(value);
  }
  return value;
};

// A startup profile belongs to one start: the context's createSimulator takes it.
const CONTEXT_OPTIONS = [
  ...SELECTION_OPTIONS.filter((name) => name !== 'profile'),
  'packs',
  'portal',
  'metadata',
  'onStartup',
  'signal',
];

async function createBoundSimulator(context, settings) {
  const {
    options,
    selection,
    loaded,
    portal,
    portalDigest,
    portalSources,
    solutionScan,
    solutionSchema,
    metadata,
    activeProfiles,
  } = context;
  const { cfg, selected, sourceDir, solutionRoots, solutionOrder } = selection;
  const configured = configuredRuntimeOptions(selection, settings);
  const ownSources = settings?.sourceDir === undefined && settings?.solutionRoots === undefined;
  return createSimulator({
    onStartup: options.onStartup,
    ...configured,
    packs: loaded,
    ...(ownSources && portal && configured.sourceDir === sourceDir
      ? {
          importedSources: {
            sourceDir,
            portal,
            portalDigest,
            portalSources,
            solutionScan,
            solutionSchema,
            solutionData: metadata,
            solutionRoots,
            solutionOrder,
            profilesFingerprint: activeProfiles?.fingerprint,
            pagesFile: activeProfiles?.pagesFile,
            deploymentProfile: selected?.deploymentProfile,
            dataModel: selected?.dataModel ?? cfg?.mirageConfig.dataModel,
          },
        }
      : {}),
  });
}
function assertProfileConfiguration(selected, profileConfig) {
  if (selected?.deploymentProfile && Object.keys(profileConfig.profiles).length)
    throw new Error('Use deploymentProfiles or legacy deploymentProfile, not both.');
}

/** The packs of every site of a catalogue. A project that a site links adds its own. */
async function cataloguePacks(config, repo) {
  const catalogue = loadCatalogue({ config, ...(repo ? { repo } : {}) }, process.env);
  const entries = [];
  for (const settings of Object.values(catalogue.sites)) {
    const mirage = resolveMirageConfig(settings.mirage, catalogueFolders(catalogue));
    entries.push(...mirage.dataPacks);
    if (mirage.project) entries.push(...(await packModules({ project: await loadProjectConfig(mirage.project) })));
  }
  return entries;
}

/**
 * Bind trusted project packs once. No implicit adjacent module discovery.
 * An aborted `signal` rejects with an AbortError at the next phase; the context's createSimulator takes its own.
 */
export async function createMirageContext(options = {}) {
  assertKnownOptions('createMirageContext(options)', options, CONTEXT_OPTIONS);
  assertSignal('createMirageContext(options)', options.signal);
  assertSelectors('createMirageContext(options)', options, { catalogueAlone: true });
  return abortable(options.signal, () => bindContext(options));
}

/* NOSONAR */ async function bindContext({
  packs = [],
  config,
  site,
  env,
  repo,
  sourceProfile,
  projectFile,
  portalId,
  portal,
  metadata,
  signal,
  ...options
}) {
  const started = performance.now();
  const phase = (name) => {
    try {
      Promise.resolve(options.onStartup?.({ phase: name, elapsedMs: Math.round(performance.now() - started) })).catch(
        () => {},
      );
    } catch {
      /* progress observer only */
    }
    throwIfAborted(signal);
  };
  phase('context-configuration');
  if (config instanceof URL) config = fileURLToPath(config);
  const selection = await resolveRuntimeSelection({ config, site, env, repo, sourceProfile, projectFile, portalId });
  // A catalogue without a selected site is a pack binding for project tests. Do not
  // import an arbitrary default portal or require its checkout to exist.
  const allEntries = config && site === undefined ? await cataloguePacks(config, repo) : [];
  const { cfg, project, selected, sourceDir, solutionRoots, solutionOrder, origin, profileConfig } = selection;
  const lcid = project?.lcid ?? cfg?.mirageConfig.dataverse?.localeId ?? 1033;
  phase('context-solution-import');
  const solutionScan =
    !metadata && solutionRoots.length
      ? await scanSolutionSources(solutionRoots, {
          order: solutionOrder,
          signal,
          analysisLimits: project?.analysisLimits ?? cfg?.mirageConfig.analysisLimits,
        })
      : undefined;
  const solutionSchema = solutionScan ? buildSolutionSchema(solutionScan, { lcid }) : undefined;
  metadata ??= solutionScan
    ? await importSolutionData(solutionRoots, { scan: solutionScan, schema: solutionSchema, lcid })
    : undefined;
  if (solutionScan) {
    immutable(solutionScan.inputs);
    immutable(solutionScan.layers);
    immutable(solutionScan.diagnostics);
    Object.freeze(solutionScan);
    immutable(solutionSchema);
  }
  assertProfileConfiguration(selected, profileConfig);
  const activeProfiles = sourceDir ? await loadDeploymentProfiles(profileConfig) : null;
  phase('context-portal-import');
  const portalSources = new PortalSourceCache();
  portal ??= sourceDir
    ? await importPortal(sourceDir, {
        deploymentProfile: activeProfiles.pagesFile ? activeProfiles.profile : selected?.deploymentProfile,
        deploymentProfileFile: activeProfiles.pagesFile,
        dataModel: selected?.dataModel ?? cfg?.mirageConfig.dataModel,
        sources: portalSources,
      })
    : undefined;
  const portalDigest = sourceDir ? await sourceDirectoryDigest(sourceDir) : undefined;
  phase('context-pack-binding');
  const loaded = await discoverPacks({ portal, packs, project, explicit: cfg?.mirageConfig?.dataPacks ?? allEntries });
  const library = presetLibrary({ packs: loaded, portal, metadata, options });
  class BoundDataStore extends DataStore {
    constructor(settings = {}) {
      super({
        platform: cfg?.mirageConfig.platform ?? selected?.platform,
        ...withoutUndefined(settings),
        presetLibrary: settings.presetLibrary ?? library,
      });
    }
    applyPreset(name, settings = {}) {
      return super.applyPreset(name, { generatedPresets: library, ...settings });
    }
  }
  phase('context-ready');
  return Object.freeze({
    ...(cfg?.sourceSelection ? { sourceSelection: cfg.sourceSelection } : {}),
    packs: Object.freeze([...loaded]),
    presetLibrary: library,
    DataStore: BoundDataStore,
    createSimulator: (settings) =>
      createBoundSimulator(
        {
          options,
          selection,
          loaded,
          portal,
          portalDigest,
          portalSources,
          solutionScan,
          solutionSchema,
          metadata,
          activeProfiles,
        },
        settings,
      ),
    initialState: (source = portal, settings = {}) =>
      initialState(source, {
        metadata,
        origin,
        platform: cfg?.mirageConfig.platform ?? selected?.platform,
        ...withoutUndefined(settings),
        packs: loaded,
      }),
    applySolutionData: (state, sourceMetadata = metadata, settings = {}) =>
      applySolutionData(state, sourceMetadata, { ...settings, presetLibrary: library }),
    migrateScenarioState: (state, settings = {}) =>
      migrateScenarioState(state, { ...settings, presetLibrary: library }),
    discoverPacks: async () => [...loaded],
    resolvePreset: (name) => {
      if (!presetDescriptor(library, name)) throw new Error(`Unknown preset '${name}'`);
      return library[name];
    },
    activatePackDeniedRoutes: (source = portal, settings = {}) =>
      activatePackDeniedRoutes(source, { ...settings, boundPacks: loaded }),
  });
}
