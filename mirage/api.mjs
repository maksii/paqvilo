/** Stable programmatic surface. See docs/public-api.md for compatibility policy. */
export { createSimulator } from './server.mjs';
export { DataStore, DataError } from './lib/data.mjs';
export { readStateFile } from './lib/state-storage.mjs';
export { copyState } from './lib/state-copy.mjs';
export { stateFileHolder } from './lib/state-file-claim.mjs';
export { initialState } from './lib/bootstrap.mjs';
export { discoverSolutionRoots, resolveSolutionRoots } from './lib/solution-roots.mjs';
export { importSolutionData, applySolutionData } from './lib/solution-data.mjs';
export { readSolutionPluginAssemblies } from './lib/solution-metadata.mjs';
export { migrateScenarioState } from './lib/state-migration.mjs';
export { discoverPacks, loadPack, presetLibrary } from './lib/preset-registry.mjs';
export { loadProjectConfig } from './lib/project-config.mjs';
export { createMirageContext } from './lib/mirage-context.mjs';
export { loadSourceGraph } from './lib/solution-runtime-source.mjs';
export { preflight } from './lib/preflight.mjs';
