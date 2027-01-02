// How to call every public function that takes options with nothing but the options left open. The option tests and the
// type declaration tests share it, so a function that is added here is checked by both.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';

// A call that got past the check of its options would use one of these.
const untouched = new Proxy(
  {},
  {
    get: (_target, key) => (key === 'then' ? undefined : assert.fail(`the call used ${String(key)} of an argument`)),
  },
);
// observeContext looks for these two members before it reads its options.
const context = { pages: () => assert.fail('the call attached to the context'), newCDPSession: () => null };
const page = { context: () => assert.fail('the call attached to the page') };

/** By entry point and call: how to call the function with nothing but `options` left open. */
export const CALLS = {
  'paqvilo/mirage': {
    'createSimulator(options)': (api, options) => api.createSimulator(options),
    'createMirageContext(options)': (api, options) => api.createMirageContext(options),
    'checkCorrections(options)': (api, options) => api.checkCorrections(options),
    'resolveObservedSettings(settings, options)': (api, options) => api.resolveObservedSettings({}, options),
    'readProfileCorrections(settings, options)': (api, options) => api.readProfileCorrections({}, options),
    'preflight(options)': (api, options) => api.preflight(options),
    'buildPlugins(options)': (api, options) => api.buildPlugins(options),
    'buildDotnetProjects(options)': (api, options) => api.buildDotnetProjects(options),
    'findDotnetSdk(options)': (api, options) => api.findDotnetSdk(options),
    'new DataStore(options)': (api, options) => new api.DataStore(options),
    'initialState(portal, options)': (api, options) => api.initialState({ records: [] }, options),
    'importSolutionData(roots, options)': (api, options) => api.importSolutionData([], options),
    'applySolutionData(state, metadata, options)': (api, options) => api.applySolutionData({}, {}, options),
    'readSolutionPluginAssemblies(roots, options)': (api, options) => api.readSolutionPluginAssemblies([], options),
    'discoverSolutionRoots(sourceDir, options)': (api, options, dir) => api.discoverSolutionRoots(dir, options),
    'resolveSolutionRoots(options)': (api, options) => api.resolveSolutionRoots(options),
    'loadSourceGraph(options)': (api, options) => api.loadSourceGraph(options),
    'modelDrivenInventory(options)': (api, options) => api.modelDrivenInventory(options),
    'resetState(options)': (api, options) => api.resetState(options),
    'discoverPacks(options)': (api, options) => api.discoverPacks(options),
    'presetLibrary(options)': (api, options) => api.presetLibrary(options),
    'readStateFile(file, options)': (api, options, dir) => api.readStateFile(path.join(dir, 'state.json'), options),
    'copyState(from, to, options)': (api, options, dir) =>
      api.copyState(path.join(dir, 'a.json'), path.join(dir, 'b.json'), options),
    'migrateScenarioState(current, options)': (api, options) => api.migrateScenarioState({}, options),
    'loadProjectConfig(configFile, options)': (api, options, dir) =>
      api.loadProjectConfig(path.join(dir, 'mirage.project.yml'), options),
    'loadCompanionServices(options)': (api, options) => api.loadCompanionServices(options),
  },
  'paqvilo/mirage/packs': {
    'activatePackDeniedRoutes(portal, options)': (api, options) => api.activatePackDeniedRoutes({}, options),
    'assertReadOnlyPath(value, options)': (api, options) => api.assertReadOnlyPath('/', options),
    'bootstrapPresetLibrary(options)': (api, options) => api.bootstrapPresetLibrary(options),
    'configurationPresetDiagnostics(packOrPacks, options)': (api, options) =>
      api.configurationPresetDiagnostics([], options),
    'defineLazyPreset(library, id, entry, options)': (api, options) =>
      api.defineLazyPreset({}, 'invented', { name: 'Invented', load: () => ({}) }, options),
    'listPresets(options)': (api, options) => api.listPresets(options),
    'mergePersonaCatalogs(primary, fallback, options)': (api, options) =>
      api.mergePersonaCatalogs(undefined, undefined, options),
    'resolvePreset(state, name, generatedPresets, context)': (api, options) =>
      api.resolvePreset({ presets: {} }, 'invented', {}, options),
    'validatePackExports(pack, options)': (api, options) => api.validatePackExports({}, options),
  },
  'paqvilo/mirage/testing': {
    // Without a configuration it would look for the one of the working folder.
    'connectRuntime(options)': (api, options, dir) =>
      api.connectRuntime({ ...options, config: path.join(dir, 'absent.yml') }),
    'createPortalSession(options)': (api, options) => api.createPortalSession(options),
    'createPersonaSession(options)': (api, options) => api.createPersonaSession(options),
    'createPersonaBrowserContext(browser, options)': (api, options) =>
      api.createPersonaBrowserContext(untouched, options),
    'runSessionMatrix(options)': (api, options) => api.runSessionMatrix(options),
    'signInHeaders(simulator, contactId, options)': (api, options) =>
      api.signInHeaders({ signIn: () => ({ cookieHeader: 'invented' }) }, 'invented', options),
    'signInContext(context, simulator, contactId, options)': (api, options) =>
      api.signInContext(untouched, untouched, 'invented', options),
    'createScheduler(options)': (api, options) => api.createScheduler(options),
    'diffParityOutput(actual, expected, options)': (api, options) => api.diffParityOutput(1, 1, options),
    'buildParityCases(options)': (api, options) => api.buildParityCases(options),
    'validateParityCases(value, expected)': (api, options) => api.validateParityCases({}, options),
    'replayParityDirectory(options)': (api, options) => api.replayParityDirectory(options),
    'replayParityCases(fileUrlOrPath, run, options)': (api, options, dir) =>
      api.replayParityCases(path.join(dir, 'cases', 'invented', 'a.json'), () => null, options),
    'runStorageContract(test, makeProvider, options)': (api, options) =>
      api.runStorageContract(
        () => {},
        () => assert.fail('the contract made a provider'),
        options,
      ),
  },
  'paqvilo/mirage/acceptance': {
    'runAcceptance(options)': (api, options) => api.runAcceptance(options),
    'waitForRecords(readRows, query)': (api, options) =>
      api.waitForRecords(() => assert.fail('the call read a table'), options),
    'verifyParity(options)': (api, options) => api.verifyParity(options),
    'compareReferenceContracts(options)': (api, options) => api.compareReferenceContracts(options),
    'observeContextLifecycle(context, options)': (api, options) => api.observeContextLifecycle(untouched, options),
    'observePageLifecycle(page, options)': (api, options) => api.observePageLifecycle(page, options),
    'observeBrowserPolicyDiagnostics(page, options)': (api, options) =>
      api.observeBrowserPolicyDiagnostics(page, options),
    'observeContext(context, options)': (api, options) => api.observeContext(context, options),
    'assertReportOutput(file, options)': (api, options, dir) =>
      api.assertReportOutput(path.join(dir, 'report.json'), options),
    'runBoundedStage(options)': (api, options) => api.runBoundedStage(options),
    'renderSweep(options)': (api, options) => api.renderSweep(options),
    'browserChannel(options)': (api, options) => api.browserChannel(options),
    'browserLaunchOptions(options, config)': (api, options) => api.browserLaunchOptions(options),
    'windowsLaunchOptions(options)': (api, options) => api.windowsLaunchOptions(options),
    'collectFetchXmlPages(options)': (api, options) => api.collectFetchXmlPages(options),
    'reconcileSupersededRead(request, options)': (api, options) =>
      api.reconcileSupersededRead({ method: 'POST' }, options),
    'richTextBody(page, field, options)': (api, options) => api.richTextBody(untouched, 'x_note', options),
    'resolveRichTextMode(page, field, options)': (api, options) =>
      api.resolveRichTextMode(untouched, 'x_note', options),
    'settleHostModal(frame, options)': (api, options) => api.settleHostModal(untouched, options),
    'editRichText(page, field, text, options)': (api, options) =>
      api.editRichText(untouched, 'x_note', 'text', options),
    'assertRichText(page, field, text, options)': (api, options) =>
      api.assertRichText(untouched, 'x_note', 'text', options),
    'new AssetCache(options)': (api, options) => new api.AssetCache(options),
  },
  'paqvilo/mirage/fixtures': {
    'importPortal(sourceDir, options)': (api, options, dir) => api.importPortal(dir, options),
    'createPortalRenderer(portal, options)': (api, options) => api.createPortalRenderer({}, options),
    'mergeDataset(state, fragment, options)': (api, options) =>
      api.mergeDataset({ mappings: {}, permissions: [] }, {}, options),
    'generateDataset(options)': (api, options) => api.generateDataset(options),
    'summarizeDataset(options)': (api, options) => api.summarizeDataset(options),
    'remapDatasetIdentities(fragment, options)': (api, options) => api.remapDatasetIdentities({ tables: {} }, options),
    'buildPermissionModel(portal, state, options)': (api, options) =>
      api.buildPermissionModel({ records: [] }, {}, options),
    'assertOfflineState(stateFile, options)': (api, options, dir) =>
      api.assertOfflineState(path.join(dir, 'state.json'), options),
    'evaluateFlowTriggerConditions(definition, options)': (api, options) =>
      api.evaluateFlowTriggerConditions({}, options),
    'importSolutionPlugins(layers, options)': (api, options) => api.importSolutionPlugins([], options),
    'generateSchemaDeclarations(schema, options)': (api, options) =>
      api.generateSchemaDeclarations({ tables: {} }, options),
    'schemaViolations(tables, index, options)': (api, options) => api.schemaViolations({}, new Map(), options),
    'readStateFile(file, options)': (api, options, dir) => api.readStateFile(path.join(dir, 'state.json'), options),
  },
  'paqvilo/lense': {
    'loadCatalogue(options)': (api, options, dir) => api.loadCatalogue(inFolder(options, dir), {}),
    'loadConfig(options)': (api, options, dir) => api.loadConfig(inFolder(options, dir), {}),
    'loadConfig(options, env, resolution)': (api, options, dir) => api.loadConfig({ cwd: dir }, {}, options),
    'loadDevTargets(options)': (api, options, dir) => api.loadDevTargets(inFolder(options, dir), {}),
    'loadDevTargets(options, env, resolution)': (api, options, dir) => api.loadDevTargets({ cwd: dir }, {}, options),
    'resolveCatalogue(options)': (api, options, dir) => api.resolveCatalogue(inFolder(options, dir), {}),
    'resolveMirageConfig(raw, where)': (api, options) => api.resolveMirageConfig({}, options),
    'analyzeProject(sourceDir, options)': (api, options, dir) => api.analyzeProject(dir, options),
  },
  'paqvilo/dataverse': {
    'new DataverseClient(options)': (api, options) => new api.DataverseClient(options),
    'connectedClient(connection, options)': (api, options) => api.connectedClient(untouched, options),
    'loadConnection(file, options)': (api, options, dir) => api.loadConnection(path.join(dir, 'absent.json'), options),
    'registerApplication(options)': (api, options) => api.registerApplication(options),
    'connectExistingApplication(options)': (api, options) => api.connectExistingApplication(options),
    'saveProtectedState(file, value, options)': (api, options, dir) =>
      api.saveProtectedState(path.join(dir, 'state.json'), {}, options),
    'loadProtectedState(file, options)': (api, options, dir) =>
      api.loadProtectedState(path.join(dir, 'state.json'), options),
    'readPowerPagesSites(options)': (api, options) => api.readPowerPagesSites(options),
    'readPowerPagesSite(options)': (api, options) => api.readPowerPagesSite(options),
    'readPowerPagesEdge(options)': (api, options) => api.readPowerPagesEdge(options),
    'setPowerPagesSiteVisibility(options)': (api, options) => api.setPowerPagesSiteVisibility(options),
    'planManifest(manifest, options)': (api, options) => api.planManifest({}, options),
    'applyManifest(manifest, options)': (api, options) => api.applyManifest({}, options),
    'scopeSolutionRoots(manifest, client, options)': (api, options) => api.scopeSolutionRoots({}, untouched, options),
    'exportSolution(options)': (api, options) => api.exportSolution(options),
    'planData(catalogue, options)': (api, options) => api.planData({}, options),
    'applyData(catalogue, options)': (api, options) => api.applyData({}, options),
    'compareData(catalogue, options)': (api, options) => api.compareData({}, options),
    'runDataQueries(catalogue, options)': (api, options) => api.runDataQueries({}, options),
    'retrieveFetchXml(client, options)': (api, options) => api.retrieveFetchXml(untouched, options),
  },
};
/** The calls of both simulator handles that wait for work, make a token, or read or change the running state. */
const SHARED_CALLS = {
  'simulator.applyDataset(dataset, options)': [
    'applyDataset',
    (simulator, options) => simulator.applyDataset({ tables: {} }, options),
  ],
  'simulator.flowRuns(filters)': ['flowRuns', (simulator, options) => simulator.flowRuns(options)],
  'simulator.settle(options)': ['settle', (simulator, options) => simulator.settle(options)],
  'simulator.settle(options.companions)': ['settle', (simulator, options) => simulator.settle({ companions: options })],
  'simulator.applicationToken(appId, options)': [
    'applicationToken',
    (simulator, options) => simulator.applicationToken('invented', options),
  ],
};
/**
 * By declared type and call: how to call the methods of a returned object with nothing but `options` left open. `type` is
 * the declared type of the argument, for the type declaration tests; the entries of `Without` take no options object.
 */
export const HANDLES = {
  'Mirage.PowerPagesSimulator': {
    'simulator.state(options)': ['state', (simulator, options) => simulator.state(options)],
    'simulator.preflight(request)': ['preflight', (simulator, options) => simulator.preflight(options)],
    'simulator.reload(options)': ['reload', (simulator, options) => simulator.reload(options)],
    'simulator.sourcesSettled(options)': ['sourcesSettled', (simulator, options) => simulator.sourcesSettled(options)],
    ...SHARED_CALLS,
    'simulator.signIn(contactId, options)': ['signIn', (simulator, options) => simulator.signIn('invented', options)],
  },
  'Mirage.StandaloneSimulator': {
    'simulator.state(options)': ['state', (simulator, options) => simulator.state(options)],
    'simulator.preflight(request)': ['preflight', (simulator, options) => simulator.preflight(options)],
    'simulator.reload(options)': ['reload', (simulator, options) => simulator.reload(options)],
    'simulator.sourcesSettled(options)': ['sourcesSettled', (simulator, options) => simulator.sourcesSettled(options)],
    ...SHARED_CALLS,
    'simulator.status(options)': ['status', (simulator, options) => simulator.status(options)],
  },
  'Mirage.TraceMethods': {
    'simulator.trace.query(filters)': ['query', (trace, options) => trace.query(options)],
    'simulator.trace.spans(filters)': ['spans', (trace, options) => trace.spans(options)],
    'simulator.trace.stats(filters)': ['stats', (trace, options) => trace.stats(options)],
    'simulator.trace.export(filters)': ['export', (trace, options) => trace.export(options)],
    'simulator.trace.subscribe(listener, options)': [
      'subscribe',
      (trace, options) => trace.subscribe(() => {}, options)?.(),
    ],
  },
  'Mirage.DataStore': {
    'store.init(options)': ['init', (store, options) => store.init(options)],
    'store.save(options)': ['save', (store, options) => store.save(options)],
    'store.readOperation(read, options)': ['readOperation', (store, options) => store.readOperation(() => 1, options)],
    'store.replaceState(state, options)': [
      'replaceState',
      (store, options) => store.replaceState(store.snapshot(), options),
    ],
    'store.applyPreset(name, options)': ['applyPreset', (store, options) => store.applyPreset('invented', options)],
  },
  'Mirage.Scheduler': {
    'scheduler.schedule(task, delayMs, options)': [
      'schedule',
      (scheduler, options) => scheduler.schedule(() => {}, 0, options),
    ],
    'scheduler.advanceTo(target, options)': ['advanceTo', (scheduler, options) => scheduler.advanceTo(0, options)],
  },
  'Testing.RuntimeClient': {
    'runtime.createSession(options)': ['createSession', (runtime, options) => runtime.createSession(options)],
    'runtime.personas(options)': ['personas', (runtime, options) => runtime.personas(options)],
    'runtime.savePersonaCatalog(catalog, options)': [
      'savePersonaCatalog',
      (runtime, options) => runtime.savePersonaCatalog({}, options),
    ],
    'runtime.resetPersonaCatalog(options)': [
      'resetPersonaCatalog',
      (runtime, options) => runtime.resetPersonaCatalog(options),
    ],
    'runtime.launchPersona(options)': ['launchPersona', (runtime, options) => runtime.launchPersona(options)],
    'runtime.state(options)': ['state', (runtime, options) => runtime.state(options)],
    'runtime.witness(options)': ['witness', (runtime, options) => runtime.witness(options)],
    'runtime.audit(filters)': ['audit', (runtime, options) => runtime.audit(options)],
    'runtime.exportAudit(filters)': ['exportAudit', (runtime, options) => runtime.exportAudit(options)],
    'runtime.diagnostics(filters)': ['diagnostics', (runtime, options) => runtime.diagnostics(options)],
    'runtime.localResources(options)': ['localResources', (runtime, options) => runtime.localResources(options)],
    'runtime.flowRuns(filters)': ['flowRuns', (runtime, options) => runtime.flowRuns(options)],
    'runtime.logs(options)': ['logs', (runtime, options) => runtime.logs(options)],
    'runtime.exportBundle(filters)': ['exportBundle', (runtime, options) => runtime.exportBundle(options)],
    'runtime.reset(options)': ['reset', (runtime, options) => runtime.reset(options)],
    'runtime.signIn(context, options)': [
      'signIn',
      (runtime, options) =>
        runtime.signIn(null, { ...options, ...('contactId' in options && { contactId: 'invented' }) }),
    ],
    'runtime.records(table, query)': ['records', (runtime, options) => runtime.records('x_item', options)],
    'runtime.setOperations(operations, options)': [
      'setOperations',
      (runtime, options) => runtime.setOperations({}, options),
    ],
    'runtime.captureShell(path, options)': ['captureShell', (runtime, options) => runtime.captureShell('/', options)],
  },
  'Testing.RemoteTraceMethods': {
    'runtime.trace.query(filters)': ['query', (trace, options) => trace.query(options)],
    'runtime.trace.spans(filters)': ['spans', (trace, options) => trace.spans(options)],
    'runtime.trace.stats(filters)': ['stats', (trace, options) => trace.stats(options)],
    'runtime.trace.export(filters)': ['export', (trace, options) => trace.export(options)],
    'runtime.trace.configure(partial)': ['configure', (trace, options) => trace.configure(options)],
    'runtime.trace.subscribe(listener, options)': [
      'subscribe',
      (trace, options) => trace.subscribe(() => {}, options)(),
    ],
  },
  'Testing.PortalSession': {
    'session.witness(options)': ['witness', (session, options) => session.witness(options)],
    'session.signIn(contactId, options)': ['signIn', (session, options) => session.signIn('invented', options)],
    'session.request(route, init)': ['request', (session, options) => session.request('/', options)],
    'session.json(route, init)': ['json', (session, options) => session.json('/', options)],
  },
  'Acceptance.AssetCache': {
    'cache.transaction(capture, options)': ['transaction', (cache, options) => cache.transaction(() => ({}), options)],
    'cache.capture(paths, bridge, options)': ['capture', (cache, options) => cache.capture([], untouched, options)],
    'cache.captureOfficeFonts(urls, options)': [
      'captureOfficeFonts',
      (cache, options) => cache.captureOfficeFonts([], options),
    ],
    'cache.capturePublic(paths, options)': ['capturePublic', (cache, options) => cache.capturePublic([], options)],
    'cache.capturePublicAlias(alias, options)': [
      'capturePublicAlias',
      (cache, options) => cache.capturePublicAlias({}, options),
    ],
    'cache.get(path, options)': ['get', (cache, options) => cache.get('/invented.css', options)],
  },
  'Dataverse.DataverseClient': {
    'client.request(relative, options)': ['request', (client, options) => client.request('x_items', options)],
  },
};

/** The catalogue functions read the working folder: an empty one, not the folder the tests run in. */
const inFolder = (options, dir) => ({ ...options, cwd: dir });

/** An empty folder for the calls that name a file. */
export async function emptyFolder(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-public-calls-'));
  ownedFixture(t).remove(() => fs.promises.rm(dir, { recursive: true, force: true }));
  return dir;
}

export const failureOf = async (run) => {
  try {
    await run();
    return null;
  } catch (error) {
    return error;
  }
};
