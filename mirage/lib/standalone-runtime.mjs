import { isDeepStrictEqual } from 'node:util';
import { launchRuntimeCompanions } from './runtime-companions.mjs';
import { settleRuntime } from './companion-settle.mjs';
import { closeOnce, startupStop } from './runtime-shutdown.mjs';
import { liveDataverseSettings } from './live-dataverse-settings.mjs';
import { firstSignal, throwIfAborted } from './start-signal.mjs';
import { STATE_CLAIM } from './state-file-claim.mjs';
import { onProjectCodeFault } from './project-code-watch.mjs';
import { createRecordCapabilitiesSummary } from './record-capabilities-summary.mjs';
import { statusResponseChunks } from './status-response.mjs';
// Solution-only composition. Power Pages imports, contact sessions and live bridges are absent.
import http from './node-builtins.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { watchSources } from './source-watcher.mjs';
import { stateOutputFilter } from './state-output.mjs';
import { takeResetNote } from './state-reset.mjs';
import { localStorageRoots } from './storage-settings.mjs';
import { createSetupHandler } from '../../lense/setup/server.mjs';
import { DataStore } from './data.mjs';
import { datasetApplier } from './dataset-apply.mjs';
import { runtimeSettings, runtimeCapabilities } from './runtime-config.mjs';
import { persistentLevel, simulationSettings, simulationReport } from './simulation-settings.mjs';
import { createSimulationPersistence } from './simulation-persistence.mjs';
import { discoverPacks, packModules, registeredScenes } from './preset-registry.mjs';
import { enterStartupPackRegistries, runWithPackRegistries } from './extensions.mjs';
import { createScenes } from './scenes.mjs';
import { createSceneActor } from './scene-actor.mjs';
import { packChangeNotice, watchPackFiles } from './pack-change-notice.mjs';
import { createSourceRetry, heldFileError, heldFiles } from '../../lense/source-retry.mjs';
import { listRuntimePresets } from './presets.mjs';
import { initialOrganizationState } from './organization-bootstrap.mjs';
import { loadOrganizationSources } from './solution-runtime-source.mjs';
import {
  assertReadableRoots,
  assertReloadableScan,
  emptyRoots,
  loaderFindings,
  uninstalledSources,
} from './solution-schema.mjs';
import { solutionWatchFilter } from './solution-roots.mjs';
import {
  dataverseHostStatus,
  GUID_PATTERN,
  managedIdentityStatusReader,
  standaloneDataverseSettings,
} from './dataverse-settings.mjs';
import { createModelDrivenRecordService } from './dataverse-model-driven.mjs';
import { createModelDrivenWebApi } from './dataverse-model-driven-webapi.mjs';
import { createStaffSessions, createStaffSessionHandler } from './staff-session.mjs';
import { createModelDrivenData, storeCatalogue } from './model-driven/data.mjs';
import { createModelDrivenHandler, routes as MODEL_DRIVEN_ROUTES } from './model-driven/http.mjs';
import { offlineSessionState } from './model-driven/offline.mjs';
import { canvasAppNames, solutionApps } from './model-driven/catalogue.mjs';
import { recheckSeededKeys } from './dataverse-metadata-tables.mjs';
import { createSolutionMetadataOverlay } from './dataverse-solution-metadata.mjs';
import { createSourceSolutionComponentStorage } from './dataverse-source-components.mjs';
import { applySolutionData, environmentVariableLayers, solutionSeedRows } from './solution-data.mjs';
import {
  answerAdminAsset,
  createRuntimeAdminRouter,
  diagnosticsByCode as byCode,
  adminEndpointNotFound,
  missingCsrfToken,
  queryFlag,
} from './runtime-admin.mjs';
import { adminRefusal, adminVerdict, answerCode, createAdminApi, readAdminBody } from './admin-api.mjs';
import { boundedFinding, createDiagnosticLog, withSeverity } from './runtime-diagnostics.mjs';
import {
  changeOperationOverride,
  changeOperationOverrides,
  checkOperationOverrides,
} from './operation-override-route.mjs';
import { createDataverseAdmin } from './dataverse-admin.mjs';
import { stringifyExactJson } from './exact-numeric.mjs';
import { isInteractiveUser, uuidV5 } from './dataverse-security.mjs';
import { runtimePort } from './runtime-port.mjs';
import { OWN_ORIGIN } from './runtime-origin.mjs';
import { modelDrivenSettings } from './model-driven-settings.mjs';
import { clientExtensionCatalogue } from './model-driven-resources.mjs';
import { ensureCertificate } from './dataverse-tls.mjs';
import { platformSettingEntries } from './platform-settings.mjs';
import {
  composeOrganizationHost,
  inventorySummary,
  codeAppDataverse,
  codeAppConnectors,
  hostSurfaces,
  graphBindings,
  activeDeploymentProfile,
  simApiRoutes,
  modelDrivenAppsOf,
  appTraceSurface,
  staffActor,
  TOKEN_SIGNING_KEY,
} from './organization-host.mjs';
import { providerDescriptors } from './organization-providers.mjs';
import { observedConfig, observedForProfile } from './project-config.mjs';
import { observedProfilesReport } from './observed-profiles.mjs';
import { configEvidenceFindings } from './config-evidence.mjs';
import { observedRedundancies } from './observed-settings.mjs';
import { correctionFindings, correctionsReport } from './corrections-report.mjs';
import { deploymentProfilesSummary, withDefinedVariables } from './deployment-profiles.mjs';
import { createCanvasHandler } from './canvas-http.mjs';
import { createCanvasRuntime } from './canvas-runtime.mjs';
import { canvasPcfApps } from './canvas-pcf.mjs';
import { canvasSourceWatch } from './canvas-source.mjs';
import { createCodeAppsHandler, authorityTokenIssuer } from './code-apps-http.mjs';
import { codeAppSettings, loadCodeApps } from './code-apps-config.mjs';
import { createRequestContext, fromPage, runWithRequest, correlationOf } from './request-context.mjs';
import { createMessagingRoutes, routes as MESSAGING_ROUTES } from './sim-messaging-routes.mjs';
import { createFlowRoutes, routes as FLOW_ROUTES } from './sim-flow-routes.mjs';
import { createTraceChannel, createTraceRoutes, routes as TRACE_ROUTES } from './sim-trace-routes.mjs';
import { recordHttpError, statusFromHttp, TRACE_HOSTS } from './trace-store.mjs';
import { ANONYMOUS_ROOT, browserProbe, setTraceHeaders } from './trace-hosts.mjs';
import { writeActivityBundle } from './sim-activity.mjs';
import { buildSourceGraph } from './source-graph.mjs';
import { stepVerdicts, withStepVerdicts } from './plugin-step-report.mjs';
import { isUnknownPluginType } from './custom-api-plugin-type.mjs';
import { largestTables } from './table-sizes.mjs';
import { scenarioSettings } from './capability-report.mjs';
import { createDashboardRoutes, routes as DASHBOARD_ROUTES } from './sim-dashboard-routes.mjs';
import { createPackRoutes, routes as PACK_ROUTES } from './sim-pack-routes.mjs';
import { createPluginRuleRoutes, routes as PLUGIN_RULE_ROUTES } from './plugin-rule-batch.mjs';
import { createPackState, createPackStateRoutes, readPackState, routes as PACK_STATE_ROUTES } from './pack-state.mjs';
import { savedProfilePin } from './preflight.mjs';
import { collectDataverseErrorTemplates } from './dataverse-error-templates.mjs';
import { collectDataverseMetadataDocument } from './dataverse-metadata-document.mjs';
import {
  createEnvironmentRoutes,
  environmentVariableTable,
  applyEnvironmentOverrides,
  NO_DEPLOYMENT_PROFILES,
  routes as ENVIRONMENT_ROUTES,
} from './sim-environment-routes.mjs';
import { createTimeRoutes, routes as TIME_ROUTES } from './sim-time-routes.mjs';
import { createSceneRoutes, SCENE_ROUTES } from './sim-scene-routes.mjs';
import { createPageClock } from './page-clock.mjs';
import { createServerTime, hostClockOf, timeMethods } from './time-control.mjs';
import { docsLinks } from './docs-links.mjs';
import { writeJsonChunks } from './json-response.mjs';
import { keepIdleConnections } from './idle-connections.mjs';
import { dateResponses } from './server-clock.mjs';
import { operationLayers } from './operation-defaults.mjs';
import { answerIdentity, createRuntimeIdentity, identityRequest } from './runtime-identity.mjs';
import { RUNNING, runningSummary } from './running-summary.mjs';
import { copyReportData, handleMethods, sourceSettlement, traceMethods } from './simulator-handle.mjs';
import { assertKnownNames } from './known-names.mjs';
import { assertKnownOptions } from './known-options.mjs';
import { installRuleSwitches } from './rule-switches.mjs';
import {
  STANDALONE_ROUTES,
  adminServes,
  answerVerdict,
  listenerVerdict,
  normalizeTokenHeaders,
  portalVerdict,
  sameToken,
} from './admin-origin.mjs';
import { changeWithBody, guardStalledBodies, requestChunks } from './http-body.mjs';

const fail = (message, status = 400, code = 'RuntimeRequestInvalid') =>
  Object.assign(new Error(message), { status, code });

// Like Code Apps, a scene calls the local Web API with a delegated staff token. No actor inherits local administration.
function staffSceneActor(dataverse, systemUserId, signal) {
  if (!dataverse) throw fail('Staff scene actors require the Dataverse API.', 501, 'DataverseApiDisabled');
  const {
    origin,
    organization: { principals },
  } = dataverse;
  const user = typeof systemUserId === 'string' && GUID_PATTERN.test(systemUserId) && principals.byId(systemUserId);
  if (
    !user ||
    !isInteractiveUser(user) ||
    principals.byObjectId(user.azureactivedirectoryobjectid)?.systemuserid !== user.systemuserid
  )
    throw fail('A scene actor must be an active staff user.', 401, 'StaffPrincipalUnavailable');
  const token = dataverse.issueAccessToken({ origin, audience: origin, user });
  return createSceneActor({ origin, prefix: '/api/data/v9.2/', headers: { authorization: `Bearer ${token}` }, signal });
}

const toolkitPackage = JSON.parse(await fs.readFile(new URL('../../package.json', import.meta.url), 'utf8'));
const DOCS = docsLinks(toolkitPackage.version, toolkitPackage.repository?.url ?? toolkitPackage.repository);
// A /_sim/api write traced as an administration action (D-R3-7): not a trace route (the store's own settings, clear and
// flush) and not a run-starting flow route, whose root sim-flow-routes.mjs opens (POST /flow-runs, POST
// /flow-triggers/<id>, the HTTP Request trigger invoke path).
const SIM_ACTION =
  /^\/__?sim\/api\/(?!trace(?:\/|$)|flow-runs$|flow-triggers\/[^/]+$|flow-triggers\/[^/]+\/triggers\/[^/]+\/paths\/invoke$)/; // NOSONAR: regex kept: a rewrite would change matches or captures
const SIM_ACTOR = Object.freeze({ kind: 'system', id: null, name: 'simulator' });
const writeJson = (res, status, value, headers = {}, { chunks } = {}) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  if (chunks && status !== 204) return writeJsonChunks(res, chunks);
  res.end(status === 204 ? undefined : stringifyExactJson(value));
};
async function readBody(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) throw fail('Send application/json.', 415);
  let size = 0;
  const chunks = [];
  for await (const chunk of requestChunks(req)) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) throw fail('Request exceeds 8 MiB.', 413);
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw fail('Invalid JSON request.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('Provide a JSON object.');
  return value;
}

function validateStandaloneRequest(req, res, closing, origin) {
  if (closing) throw fail('The runtime is stopping.', 503);
  res.setHeader('x-content-type-options', 'nosniff');
  if (req.headers.host !== new URL(origin).host) throw fail('Invalid Host header.', 403);
}

// The main listener's own origin checks. The admin listener answers its refusals through admin-origin.mjs.
function validateMainOrigin(req, localOrigin) {
  if (req.headers.origin && req.headers.origin !== localOrigin)
    throw fail('Cross-origin requests are not allowed.', 403);
  if (req.headers['sec-fetch-site'] === 'cross-site' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method))
    throw fail('Cross-site writes are not allowed.', 403);
}

function standaloneEventRoute(req, res, url, store, traceChannel) {
  if (!/^\/(?:_sim|__sim)\/events$/.test(url.pathname)) return false;
  if (req.method !== 'GET') throw fail('Method not allowed.', 405, 'MethodNotAllowed');
  // The client may have gone while setup awaited: a closed response joins no channel.
  if (res.destroyed) return true;
  if (!(url.searchParams.get('channels') ?? '').split(',').includes('trace'))
    throw fail('This host streams the trace channel only (channels=trace).', 400, 'UnsupportedEventChannel');
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  res.write(`event: ready\ndata: ${store.revision}\n\n`);
  traceChannel(res);
  return true;
}

function standaloneRootRedirect(req, res, url, caps, adminOrigin) {
  if (url.pathname !== '/' || !['GET', 'HEAD'].includes(req.method)) return false;
  res.writeHead(302, { location: caps.modelDriven ? '/main.aspx' : `${adminOrigin}/_sim/` });
  res.end();
  return true;
}

// The Canvas player polls its app revision every second: that probe is not a request of the host and opens no trace root.
function canvasRevisionProbe(req, origin) {
  const url = new URL(req.url ?? '/', origin);
  return req.method === 'GET' && url.pathname.startsWith('/_apps/canvas/api/') && url.searchParams.has('revision');
}

// Stops a listener from accepting and closes its idle connections; resolves once it has closed.
function stopListener(listener) {
  if (!listener?.listening) return Promise.resolve();
  const closed = new Promise((resolve) => listener.close(resolve));
  listener.closeIdleConnections();
  return closed;
}

async function standaloneAdminAsset(req, res, url) {
  if (!['GET', 'HEAD'].includes(req.method)) return false;
  const route = /^\/(?:_sim|__sim)(?:\/([^/]*))?$/.exec(url.pathname);
  return route ? answerAdminAsset(req, res, route[1] ?? '') : false;
}

/** Where the profile a standalone runtime starts with is selected: the catalogue site, the project file or the API option. */
function profileDefaultLocation({ setup, project }) {
  if (setup?.config) {
    const site = setup.site ? 'site ' + setup.site : 'the site';
    return `set mirage.deploymentProfiles.default for ${site} in the catalogue ${setup.config}`;
  }
  const projectFile = setup?.project ?? project?.configFile;
  if (projectFile) return `set deploymentProfiles.default in the project file ${projectFile}`;
  return 'pass the profile as deploymentProfiles.default to createSimulator';
}

/* NOSONAR */ export async function createStandaloneRuntime(options = {}) {
  validateSourceMapSetting(options);
  const startedAt = performance.now(),
    bootstrapTimings = {};
  // When the sources in force began to be read: the watcher announces what changed after that.
  let sourcesReadAt = Date.now();
  const startupPhase = (phase) => {
    try {
      Promise.resolve(options.onStartup?.({ phase, elapsedMs: Math.round(performance.now() - startedAt) })).catch(
        () => {},
      );
    } catch {
      /* progress observer only */
    }
    // As in server.mjs: a host that is ready closes through its handle.
    if (phase !== 'listener-ready') throwIfAborted(options.signal);
  };
  startupPhase('configuration');
  const runtime = runtimeSettings(options.runtime),
    simulation = simulationSettings(options.simulation ?? options.project?.simulation);
  const modelDriven = modelDrivenSettings(options.modelDriven);
  validateStandaloneRuntimeOptions(options, runtime);
  const host = options.host ?? '127.0.0.1',
    port = runtimePort(options.port, 0);
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw new Error('The simulator binds only to loopback.');
  const projectRoot = options.projectRoot ?? process.cwd(),
    solutionRoots = options.solutionRoots ?? [];
  // Which Mirage this is (GET /.well-known/paqvilo, runtime-identity.mjs): its sources are the Solution roots.
  const runtimeIdentity = createRuntimeIdentity({
    kind: runtime.kind,
    site: options.setup?.site ?? options.project?.portal ?? null,
    sourceDir: solutionRoots[0] ?? null,
    projectRoot,
    configFile: options.setup?.config ?? options.setup?.project ?? options.project?.configFile ?? null,
  });
  const watchedRoots = [...new Set([...solutionRoots, ...(modelDriven.clientSources ?? [])])];
  // The configured canvas.sources folders are watched too: their edits reload the Canvas apps (organization-host.mjs loadCanvas).
  const canvasWatch = canvasSourceWatch(options.canvas?.sources, projectRoot);
  // A dry run starts in memory. A previous run's checkpoint cannot suppress its bootstrap preset.
  const stateFile = persistentLevel(simulation?.level) ? options.stateFile : null,
    diagnostics = createDiagnosticLog({ limit: 500 }),
    // The apps token: the apps pages, Canvas and Code Apps send it. The admin token is the administration's own.
    csrf = randomBytes(32).toString('hex'),
    adminToken = randomBytes(32).toString('hex');
  const presetMode = options.presetMode ?? 'always';
  if (!['always', 'bootstrap'].includes(presetMode)) throw new Error('presetMode must be bootstrap or always');
  await options[STATE_CLAIM]?.take();
  const stateExisted = stateFile
    ? await fs.stat(stateFile).then(
        () => true,
        (error) => {
          if (error.code === 'ENOENT') return false;
          throw error;
        },
      )
    : false;
  const startupPreset = {
    name: options.preset ?? null,
    mode: presetMode,
    applied: Boolean(options.preset && (presetMode === 'always' || !stateExisted)),
  };
  const lcid = options.project?.lcid ?? options.dataverse?.localeId ?? 1033;
  bootstrapTimings.configurationMs = Math.round(performance.now() - startedAt);
  let seedStarted = performance.now();
  startupPhase('solution-import');
  // Durable local files (source cache, certificate, watcher cache) follow the one persistence rule (simulation-settings.mjs).
  const durable = Boolean(stateFile);
  const sourceCacheFile = durable ? path.join(path.dirname(stateFile), 'cache', 'solution-sources.json') : undefined;
  // Resource import diagnostics reach the runtime diagnostics once the sink exists (sourceDiagnostic below).
  const early = [];
  let sourceDiagnostic = (entry) => early.push(entry);
  // The profile with the corrections of the Solutions that `sources` were read with.
  let sourceProfile = null;
  const configuredObserved = observedConfig(options.observed, 'observed', {
    deploymentProfiles: options.deploymentProfiles ?? {},
  });
  // This host switches no profile while it runs, so the observed settings of the profile apply from its start.
  let observed = null;
  const observedOf = (active) => observedForProfile(configuredObserved, active?.config, active?.profile);
  const readSources = (uninstalled) =>
    loadOrganizationSources({
      profiles: sourceProfile,
      solutionRoots,
      solutionOrder: options.solutionOrder,
      analysisLimits: options.analysisLimits,
      modelDriven,
      lcid,
      cacheFile: sourceCacheFile,
      projectRoot,
      diagnostic: (entry) => sourceDiagnostic(entry),
      uninstalled,
      pluginAssemblyBuilds: options.pluginAssemblyBuilds,
      pluginAssemblySources: options.pluginAssemblySources,
      selectedPluginRoot: options.selectedPluginRoot,
      observed,
    });
  const configuredProfile = (pin) =>
    activeDeploymentProfile({
      deploymentProfiles: options.deploymentProfiles,
      corrections: options.corrections,
      projectRoot,
      pin,
      pinStateFile: stateFile ? path.resolve(stateFile) : null,
    });
  const startProfile =
    options.corrections || configuredObserved?.profiles
      ? await configuredProfile(await savedProfilePin((await readPackState(stateFile)) ?? options.initial ?? null))
      : null;
  if (options.corrections) sourceProfile = startProfile;
  observed = observedOf(startProfile);
  let sources = await readSources();
  assertReadableRoots(sources.scan);
  bootstrapTimings.sourcesMs = Math.round(performance.now() - seedStarted);
  bootstrapTimings.solutionCache = { ...sources.scan.cache?.stats, processHits: sources.scan.cache?.processHits };
  seedStarted = performance.now();
  const packsReadAt = Date.now();
  const packs = await discoverPacks({ project: options.project, explicit: options.dataPacks, packs: options.packs });
  enterStartupPackRegistries(packs.registries);
  const scenes = registeredScenes(packs);
  // All packs are active here, those of different portals too: what two of them register for one place applies to neither.
  const registered = (collect, none) => {
    try {
      return collect(packs);
    } catch (error) {
      sourceDiagnostic({ code: 'DATAVERSE_ANSWERS_CONFLICT', severity: 'warning', message: error.message });
      return none;
    }
  };
  const errorTemplates = registered(collectDataverseErrorTemplates, new Map()),
    metadataDocument = registered(collectDataverseMetadataDocument, null);
  // For the Dataverse API and the Web API of the model-driven apps alike.
  const dataverseAnswers = () => ({ observed, errorTemplates, metadataDocument });
  bootstrapTimings.packsMs = Math.round(performance.now() - seedStarted);
  seedStarted = performance.now();
  startupPhase('preset-library');
  const variableLayers = (local, deployment) =>
    environmentVariableLayers({
      local,
      startupProfile: options.startupProfile,
      configured: options.environmentVariables,
      deployments: [deployment],
    });
  const boot = initialOrganizationState({
    solutionData: sources.solutionData,
    packs,
    environmentVariables: options.environmentVariables,
    variableLayers: variableLayers(),
  });
  bootstrapTimings.presetLibraryMs = Math.round(performance.now() - seedStarted);
  seedStarted = performance.now();
  const storageAdapter = await createSimulationPersistence({
    settings: simulation,
    packs,
    stateFile,
    diagnostic: (entry) => sourceDiagnostic(entry),
  });
  // Host clock/ids/scheduler (runtime-clock.mjs) drive the store, the organization and its backend; defaults are wall time.
  // The time of a clock that the caller did not give is moved by the setting `time` and /_sim/api/time (time-control.mjs).
  const clock = hostClockOf(options.clock);
  // What `paqvilo mirage reset` kept for the start that makes the state again (state-reset.mjs).
  const afterReset = await takeResetNote(stateExisted ? null : stateFile);
  const store = new DataStore({
    unpublished: true,
    file: stateFile,
    state: afterReset(
      options.initial
        ? {
            ...boot.state,
            ...options.initial,
            mappings: { ...boot.state.mappings, ...options.initial.mappings },
            tables: { ...boot.state.tables, ...options.initial.tables },
          }
        : boot.state,
    ),
    presetLibrary: boot.presetLibrary,
    storageAdapter,
    // A reclaimed writer lock is a runtime finding (/_sim/api/diagnostics), reported from startup on.
    onLockRecovery: (entry) => sourceDiagnostic(entry),
    onCompactionFailure: (entry) => sourceDiagnostic(entry),
    persistence: options.persistence,
    platform: options.platform,
    clock,
    ...(options.ids ? { ids: options.ids } : {}),
  });
  installRuleSwitches(store, options.pluginRules);
  const serverTime = createServerTime({
    store,
    value: options.time,
    situation: options.startupProfile?.timeSituation,
    packs,
    metadataFields: (logical) => metadata().entities?.[logical]?.fields,
    diagnostic: (entry) => sourceDiagnostic(entry),
  });
  serverTime.prepare();
  const pageClock = createPageClock(serverTime, store.clock);
  bootstrapTimings.stateSeedMs = Math.round(performance.now() - seedStarted);
  if (options.refreshDatasets?.length)
    throw new Error('refreshDatasets needs a Power Pages runtime: a standalone runtime has no startup datasets.');
  const packState = createPackState({
    state: () => store.state,
    library: () => boot.presetLibrary,
    preset: options.preset,
    applying: startupPreset.applied,
    mergesPresets: true,
    stateFile,
    schema: () => sources.solutionData?.schema,
    refreshRules: options.refreshRules,
    diagnostic: (entry) => sourceDiagnostic(entry),
  });
  // What this runtime noted, without the findings about its steps.
  const notedDiagnostics = () => [...packState.findings(), ...diagnostics.list()].map((entry) => withSeverity(entry));
  // The steps this runtime cannot run and what its sources failed to load, then its notes.
  const allDiagnostics = () => [
    ...stepVerdicts(organizationHost.operations()).map((entry) => withSeverity(entry)),
    ...organizationHost
      .sourceFindings(sources.metadata.diagnostics.filter(isUnknownPluginType))
      .map((entry) => withSeverity(entry)),
    ...loaderFindings(sources.scan).map((entry) => withSeverity(entry)),
    ...(dataverse?.faults.findings() ?? []),
    ...correctionFindings(correctionsReport(profile)).map((entry) => withSeverity(entry)),
    ...notedDiagnostics(),
  ];
  const startupPresetStatus = () => {
    const drift = packState.drift();
    return { ...startupPreset, ...(drift.length ? { drift } : {}) };
  };
  let organization,
    companions,
    dataverse,
    managedIdentity,
    watcher,
    backend,
    sourceComponents,
    server,
    adminServer,
    localOrigin,
    adminOrigin,
    closing,
    organizationHost,
    watchedSourceSignature,
    codeAppRecords = [];
  const sceneController = createScenes({
    scenes,
    actor: (id, signal) => staffSceneActor(dataverse, id, signal),
    runInScope: (fn) => organizationHost.run(fn),
  });
  // The /_sim/api route prefixes are fixed when the routers are mounted. Status returns a fresh copy.
  let adminRoutes;
  // PATCH and DELETE /_sim/api/operations/<key>, set where the admin router is mounted.
  let operationRoute = null;
  let dataverseCertificate = null;
  const { shutdownBodyIdleMs } = options;
  const requests = new Map();
  let mutation = Promise.resolve();
  const change = (fn) => {
    const next = mutation.then(fn);
    mutation = next.catch(() => {});
    return next;
  };
  // A finding raised while a span is current names it (D-M-4); load and source findings name none. The trace store exists
  // once the organization host is composed; findings before that have no span to name.
  let traces;
  const diagnosticCounts = () => {
    const entries = allDiagnostics();
    return { total: entries.length, byCode: byCode(entries) };
  };
  const diagnostic = (entry) => {
    const span = entry.traceId || !traces?.enabled ? null : traces.current();
    const found = span?.traceId ? { ...entry, traceId: span.traceId, spanId: span.spanId } : entry;
    return diagnostics.record(boundedFinding(withSeverity(found)));
  };
  sourceDiagnostic = diagnostic;
  let releaseProjectCodeFaults, releasePackFiles;
  // Files the watcher reported and no reload has read yet.
  const changedFiles = new Set();
  // What simulator.sourcesSettled() waits for: no change that the watcher reported waits for its reload, no reload is
  // under way, and none that failed is tried again.
  let reloadDue = false,
    reloadsUnderWay = 0;
  const sourcesSettlement = sourceSettlement({
    idle: () => !reloadDue && !reloadsUnderWay && !sourceRetry.pending,
    ended: () => (closing ? fail('The local runtime is shutting down.', 503, 'HostEnded') : null),
  });
  // The last failed reload with its finding, null once a reload succeeds.
  let failedReload = null;
  const reloadRecovered = () => {
    if (failedReload) diagnostics.remove([failedReload.finding]);
    failedReload = null;
  };
  // Those of the changed files that could not be read when the last reload began.
  let heldNow = [];
  let reloadWatched = () => {};
  const sourceRetry = createSourceRetry({ run: () => reloadWatched(), files: () => [...changedFiles] });
  const failedReloadStatus = () =>
    failedReload && {
      message: failedReload.finding.message,
      at: failedReload.at,
      files: [...changedFiles].slice(0, 50),
      retrying: sourceRetry.pending,
    };
  early.splice(0).forEach(diagnostic);
  // Findings of the project file (an unknown key of a version-1 project is ignored and reported) at startup.
  for (const entry of [...(options.project?.diagnostics ?? []), ...(options.configurationFindings ?? [])])
    diagnostic(entry);
  for (const entry of configEvidenceFindings({
    observed: options.observed,
    platform: options.platform,
    connections: options.connections,
  }))
    diagnostic(entry);
  const overlay = createSolutionMetadataOverlay({
      appsOf: solutionApps,
      tracker: () => store.stateTracker,
      definitions: (state) => (state === store.state ? store.definitionsKey() : null),
      onFullComparison: () => store.whenSettled(metadata),
    }),
    metadata = () => overlay(sources.metadata, store.state);
  const settings = standaloneDataverseSettings(runtime.kind, options.dataverse, { localeId: lcid });
  const liveSettings = liveDataverseSettings(settings, projectRoot, () => store);
  // The shared organization composition (organization-host.mjs): handler maps, memoised catalogues, providers, backend and API.
  const EMPTY = Object.freeze({});
  const caps = {
    ...runtimeCapabilities(runtime),
    ...(modelDriven.enabled === false ? { modelDriven: false } : {}),
    dataverseApi: settings.enabled,
    setup: true,
    records: true,
    staff: true,
    personas: false,
    liveBridge: false,
    portalRendering: false,
  };
  // Host surfaces registered in the capability registry under their legacy status keys (summary() reads them back).
  const surfaces = () =>
    hostSurfaces({ host: 'standalone', dataverseApi: caps.dataverseApi, modelDriven: modelDriven.enabled !== false });
  const operationModes = operationLayers({ packs, setting: options.operations });
  const codeApps = codeAppSettings(options.codeApps);
  const hostOptions = {
    store,
    packs,
    runtime,
    surfaces,
    inventory: () => sources.inventory,
    localOrigin: () => localOrigin,
    codeApps: () => codeAppRecords,
    projectRoot,
    config: {
      uploadedAssemblies: options.uploadedAssemblies,
      pluginAssemblyBuilds: options.pluginAssemblyBuilds,
      pluginOutbound: options.pluginOutbound,
      webhookOrigins: options.webhookOrigins,
      pluginSandboxAssemblies: options.pluginSandboxAssemblies ?? null,
      connections: options.connections,
      secrets: options.secrets,
      providers: options.providers,
      localServices: options.localServices,
      canvas: options.canvas,
      connectorScripts: options.connectorScripts,
    },
    stateFile,
    simulation,
    sources: {
      readMetadata: (fn, options) => overlay.withReadEpoch(fn, options),
      plugins: () => sources.metadata.plugins,
      workflows: () => sources.workflows,
      layers: () => sources.solutionData.layers,
    },
    sourcesKey: () => sources,
    overrides: () => operationModes.effective(store.state.simulator?.operations ?? EMPTY),
    overrideSource: (key) => operationModes.source(key, store.state.simulator?.operations),
    nameSteps: operationModes.nameSteps,
    workflowOverrides: () => store.state.dataverse?.workflowOverrides ?? {},
    diagnostic,
    timeoutMs: () => (store.state.dataverse?.environment?.pluginTimeoutSeconds ?? settings.pluginTimeoutSeconds) * 1000,
    clock,
    ids: options.ids,
    scheduler: options.scheduler,
    trace: options.trace,
  };
  // Every JSON answer of 400 or more of this host's routers is its request root's error (recordHttpError, D-R3-4).
  const json = (res, status, value, ...rest) => {
    if (status >= 400)
      recordHttpError(traces.current(), status, { code: value?.error?.code, message: value?.error?.message });
    return writeJson(res, status, value, ...rest);
  };
  const links = () => ({
    administration: '/_sim/',
    setup: '/_setup/',
    modelDriven: caps.modelDriven ? '/main.aspx' : null,
    canvas: organizationHost.canvas.enabled && organizationHost.canvasApps().length ? '/_apps/canvas/' : null,
    codeApps: '/_apps/code/',
    powerPages: null,
    dataverseApi: dataverse?.origin ?? null,
    // The token authority that mirage/docs/dataverse-api.md tells clients to read (mirage status prints it).
    dataverseAuthority: dataverse?.authority ?? null,
    // The names besides loopback under which a gateway may reach the Dataverse API and its authority.
    ...(dataverse?.publicOrigins.length && { dataversePublicOrigins: dataverse.publicOrigins }),
    ...(store.webhookOrigins && { webhookOrigins: store.webhookOrigins }),
  });
  const policy = () => organizationHost.simulationReport(storageAdapter?.report(store.state) ?? simulationReport());
  const managedIdentityList = () => [
    ...(settings.managedIdentities ?? []),
    ...(store.state.dataverse?.managedIdentities ?? []),
  ];
  const managedIdentitySummary = managedIdentityStatusReader(
    () => managedIdentity,
    () => settings.managedIdentity?.mode ?? 'appservice',
  );
  const dvSummary = () =>
    dataverseHostStatus(settings, dataverse ?? organization ?? {}, {
      organizationAvailable: organization,
      certificate: dataverseCertificate,
      managedIdentity: managedIdentitySummary(),
    });
  const config = (simulator = store.state.simulator) => ({
    ...simulator,
    pluginOutbound: organizationHost.pluginOutbound(),
    runtime: { ...runtime },
    simulation: simulation && { ...simulation },
    dataverse: dvSummary(),
    platformSettings: platformSettingEntries(store.state),
    permissionMode: store.state.settings.permissionMode,
  });
  // Deployment profile (deployment-profiles.mjs): loaded as the Power Pages host does, after state restore (a saved pin wins).
  let profile = null;
  const profileStatus = () => {
    const values = observedProfilesReport(configuredObserved, observed, profile.profile);
    return { ...deploymentProfilesSummary(profile.config, profile), ...(values ? { observed: values } : {}) };
  };
  // Its EnvironmentVariables are limited to the definitions of the Solution data it applies with (withDefinedVariables).
  const selectedProfile = () => configuredProfile(store.state.simulator?.deploymentProfilePin ?? null);
  const loadProfile = async (active, solutionData = sources.solutionData) => {
    const loaded = active && options[OWN_ORIGIN] ? await options[OWN_ORIGIN].profile(active) : active;
    return loaded && withDefinedVariables(loaded, solutionData.environmentVariables);
  };
  const hasProfiles = () => Object.keys(profile?.config.profiles ?? {}).length > 0;
  const configuredVariables = () => ({
    ...profile?.environmentVariables,
    ...options.environmentVariables,
  });
  const environmentOverrides = () => ({
    ...configuredVariables(),
    ...store.state.simulator?.environmentVariables,
  });
  const solutionDataOptions = (next) => ({
    webApiTables: Object.keys(next.solutionData.mappings),
    environmentVariables: environmentOverrides(),
    variableLayers: variableLayers(store.state.simulator?.environmentVariables, profile),
    connectionReferences: profile?.connectionReferences ?? [],
    presetLibrary: boot.presetLibrary,
  });
  const recordCapabilities = createRecordCapabilitiesSummary(store);
  // Measured once when the runtime is ready (table-sizes.mjs).
  let startupTableSizes = null;
  const running = () =>
    runningSummary({
      instance: { ...runtimeIdentity.instance(), uptimeSeconds: runtimeIdentity.uptimeSeconds() },
      stateFile,
      startupPreset,
      uploadedAssemblies: options.uploadedAssemblies,
      operations: organizationHost.operations(),
      services: options.companionServices,
      emptySolutionRoots: emptyRoots(sources.scan),
      unsetSecrets: organization?.unsetSecrets(),
      corrections: correctionsReport(profile),
      time: serverTime.status(),
    });
  // The status route: the status, then what runs and whether the configuration changed. ?summary=1 needs neither.
  const statusAnswer = async ({ summary } = {}) => {
    const payload = status({ reuseCapabilities: true });
    if (summary) return payload;
    const now = running();
    return { ...payload, running: { ...now, configuration: (await options.configurationCheck?.()) ?? null } };
  };
  const status = ({ reuseCapabilities = false } = {}) => ({
    csrf: adminToken,
    runtime: { ...runtime },
    instance: runtimeIdentity.instance(),
    ...organizationHost.capabilityStatus({ reuse: reuseCapabilities }),
    links: links(),
    adminUrl: `${adminOrigin}/_sim/`,
    simulation: policy(),
    sourceDir: null,
    solutionRoots: [...solutionRoots],
    inventory: inventorySummary(sources.inventory),
    providers: providerDescriptors(organizationHost.providers),
    services: organizationHost.providers.serviceFixtures?.describe() ?? [],
    startupPreset: startupPresetStatus(),
    lastAppliedPreset: startupPreset.applied ? { id: startupPreset.name, via: 'startup' } : null,
    presets: listRuntimePresets({ state: store.state, library: boot.presetLibrary }),
    sceneCount: scenes.size,
    manualPresetApplication: false,
    linkedPresetConfiguration: false,
    hasStateFile: Boolean(stateFile),
    bootstrap: { tableSizes: startupTableSizes, timings: { ...bootstrapTimings } },
    recordCapabilities: recordCapabilities({ reuse: reuseCapabilities }),
    stateFile: stateFile ?? null,
    revision: store.revision,
    mode: 'local',
    reloading: false,
    failedReload: failedReloadStatus(),
    dataverse: dvSummary(),
    platformSettings: platformSettingEntries(store.state),
    diagnostics: diagnosticCounts(),
    project: options.project ?? null,
    docs: DOCS,
    // Imported model-driven apps and the /_sim/api route prefixes this host mounts (the admin app reads them instead of probing).
    modelDrivenApps: modelDrivenAppsOf(sources.metadata),
    routes: adminRoutes.slice(),
    // Admin-adjacent routes outside /_sim/api (model-driven/http.mjs routes): full paths, never probed by the admin app.
    // Listed only when the model-driven surface is mounted: a disabled surface answers 404 on them.
    adminAdjacentRoutes: caps.modelDriven ? MODEL_DRIVEN_ROUTES : [],
    // The /_sim/events?channels=... channels this host streams.
    eventChannels: ['trace'],
    // The origin hosts the trace `host` filter accepts (trace-store.mjs TRACE_HOSTS); the Activity filter lists them.
    traceHosts: TRACE_HOSTS,
  });
  const listedMappings = () =>
    Object.entries(store.snapshot({ sections: ['mappings'] }).mappings).map(([logicalName, mapping]) => ({
      logicalName,
      ...mapping,
    }));
  // The state without its rows; `summary` leaves out the lists whose size follows the project, as on the Power Pages host.
  const exposed = ({ summary: brief = false } = {}, simulator = store.state.simulator) => {
    const { presets, ...summary } = status();
    return {
      csrf: adminToken,
      config: config(simulator),
      status: {
        ...summary,
        availablePresets: presets,
        tableCounts: store.tableCounts(),
      },
      runtime: { ...runtime },
      capabilities: { ...summary.capabilities },
      links: { ...summary.links },
      simulation: policy(),
      dataverse: dvSummary(),
      recordCapabilities: recordCapabilities(),
      summaryMode: true,
      ...(brief
        ? {
            listed: {
              mappings: { count: Object.keys(store.state.mappings).length, route: '/_sim/api/mappings' },
              operations: { count: organizationHost.operations().length, route: '/_sim/api/operations' },
            },
          }
        : { mappings: listedMappings() }),
      diagnostics: [
        ...withStepVerdicts(
          organizationHost.sourceFindings(sources.metadata.diagnostics),
          organizationHost.operations(),
        ),
        ...loaderFindings(sources.scan),
        ...notedDiagnostics(),
      ].map((entry) => withSeverity(entry)),
      presets,
    };
  };
  const preflight = ({ scenario = null, strict = false } = {}) =>
    organizationHost.preflight({
      simulation,
      scenario,
      strict,
      corrections: correctionsReport(profile),
      diagnostics: [...(profile?.diagnostics ?? []), ...packState.findings(), ...(organization?.unsetSecrets() ?? [])],
      graph: buildSourceGraph({
        scan: sources.scan,
        metadata: sources.metadata,
        solutionData: sources.solutionData,
        workflows: sources.workflows,
        clientResources: sources.clientResources,
        mappings: store.snapshot({ sections: ['mappings'] }).mappings,
        bindings: graphBindings({
          environmentVariables: options.environmentVariables,
          profile,
          connectors: organizationHost.connectors,
          references: sources.solutionData?.connectionReferences,
        }),
      }),
    });
  /** @type {Array<[string, (url: URL) => any]>} */
  const HOST_API = [
    ['/mappings', () => listedMappings()],
    [
      '/preflight',
      (url) =>
        preflight({
          strict: queryFlag(url.searchParams, 'strict'),
          scenario: url.searchParams.get('requires')
            ? scenarioSettings({
                id: url.searchParams.get('scenario') ?? 'request',
                requires: url.searchParams.getAll('requires'),
              })
            : null,
        }),
    ],
    ['/operations', () => ({ items: organizationHost.operations() })],
    // Every staff session's mobile offline summary (model-driven/offline.mjs); empty until the model-driven handler exists.
    ['/model-driven/offline', () => ({ items: offlineSessions() })],
  ];
  let offlineSessions = () => [];
  let model;
  const startup = startupStop();
  const drain = async (cleanup) => {
    // Said at once: an advance under way starts nothing more, and its request ends.
    const timeStopped = serverTime.close();
    const scenesStopped = sceneController.close();
    startup.stop();
    // A request that waits for a row of another one is answered now: what it waits for may never end.
    store.refuseRowWaits();
    releaseProjectCodeFaults?.();
    const packFilesStopped = cleanup(() => releasePackFiles?.());
    sourcesSettlement.close();
    sourceRetry.close();
    guardStalledBodies(requests, shutdownBodyIdleMs);
    // A caller that waits for a flow's Response is an active request itself: it is answered before the requests drain.
    await cleanup(() => organization?.api?.flowRuns?.closeResponses());
    await cleanup(() => scenesStopped);
    await cleanup(() => timeStopped);
    await packFilesStopped;
    await cleanup(() => watcher?.close());
    // The admin listener stops first: its connections close before the main listener's.
    const adminStopped = stopListener(adminServer);
    const stopped = stopListener(server);
    await Promise.allSettled(requests.keys());
    await cleanup(() => mutation);
    await cleanup(() => sourceComponents?.close());
    await cleanup(() => model?.close());
    // One close order (organization-host.mjs): backend, organization, API, managed identity.
    await startup.settled();
    if (companions) {
      await cleanup(() => organizationHost.settle());
      await cleanup(() => companions.close());
    }
    await cleanup(() => organizationHost?.close());
    await cleanup(() => store.stopCompaction());
    await cleanup(() => store.closeHostStorage());
    adminServer?.closeAllConnections();
    await adminStopped;
    server?.closeAllConnections();
    await stopped;
    await cleanup(() => options[STATE_CLAIM]?.release());
  };
  // A failed close keeps the host stopped. Concurrent callers share the attempt, and a later call retries only
  // the steps that failed (the organization host itself remembers which providers still need closing).
  let retryClose;
  const close = closeOnce(() => runWithPackRegistries(packs.registries, shutdown));
  async function shutdown() {
    closing = true;
    const errors = [],
      failed = [];
    const cleanup = async (step) => {
      try {
        await step();
      } catch (error) {
        errors.push(error);
        failed.push(step);
      }
    };
    if (retryClose) {
      for (const step of retryClose) await cleanup(step);
    } else await drain(cleanup);
    retryClose = failed;
    if (errors.length) throw new AggregateError(errors, 'Standalone runtime cleanup failed.');
  }
  const restoreAndCompose = async () => {
    let stageAt = performance.now();
    startupPhase('state-restore');
    await store.init({
      prepare: packState.prepare,
      importDiagnostics: (options.initial?.simulator ?? boot.state.simulator)?.importDiagnostics,
    });
    serverTime.restore();
    bootstrapTimings.stateRestoreMs = Math.round(performance.now() - stageAt);
    stageAt = performance.now();
    bootstrapTimings.stateRestore = {
      existed: stateExisted,
      journal: store.storage?.journal ?? false,
      bytes: stateFile ? ((await fs.stat(stateFile).catch(() => null))?.size ?? 0) : 0,
    };
    // The state names the Solution sources that were uninstalled: they are known only now.
    const selected = await selectedProfile();
    const isCorrected = selected?.corrections?.solutionKey === sourceProfile?.corrections?.solutionKey;
    if (isCorrected && selected?.corrections) selected.corrections.solution = sourceProfile.corrections.solution;
    sourceProfile = selected;
    const before = observed;
    observed = observedOf(selected);
    if (!isCorrected || !isDeepStrictEqual(before, observed) || uninstalledSources(store.state).length)
      sources = await readSources(uninstalledSources(store.state));
    startupPhase('state-composition');
    profile = await loadProfile(selected);
    // Before the organization is composed: the version of its metadata is read once.
    store.setObserved(observed);
    for (const entry of observedRedundancies(observed)) diagnostic(entry);
    await organizationHost.loadCanvas();
    // Keep the existing checkpoint intact if the selected pack disappeared or fails to load.
    await store.initialize(
      async () => {
        await store.replaceState(
          applySolutionData(store.state, sources.solutionData, {
            ...solutionDataOptions(sources),
            owned: store.isInitializing(),
          }),
          {
            returnSnapshot: false,
            cloneInput: false,
            skipSaveIfUnchanged: true,
          },
        );
        const presetAt = performance.now();
        startupPhase('preset');
        if (startupPreset.applied) await store.applyPreset(options.preset, { returnSnapshot: false, startup: true });
        bootstrapTimings.presetMs = Math.round(performance.now() - presetAt);
        // The organization and the source components add again what this stage resets; the last stage saves them all.
      },
      { deferSave: true },
    );
    bootstrapTimings.stateCompositionMs = Math.round(performance.now() - stageAt) - bootstrapTimings.presetMs;
  };
  try {
    // An error project code throws outside a request (project-code-watch.mjs) is a finding of this runtime.
    releaseProjectCodeFaults = onProjectCodeFault(diagnostic);
    // Packs load once, at startup: a pack file saved later is reported once, unless Mirage saved its state or DATA there.
    const isStateOutput = stateOutputFilter({ stateFile });
    releasePackFiles = watchPackFiles(
      (await packModules({ project: options.project, explicit: options.dataPacks })).map((entry) => entry.module),
      (file) => diagnostic(packChangeNotice(file)),
      {
        since: packsReadAt,
        isOwn: async (file) => isStateOutput(file) || Boolean(await storageAdapter?.holdsOwnData(file)),
      },
    );
    organizationHost = await composeOrganizationHost(hostOptions);
    const { operations } = organizationHost;
    traces = organizationHost.traces;
    // A new local state file is itself the bootstrap marker. Publish the first checkpoint only
    // after a successful preset load, so a missing or failed pack can be fixed and retried.
    if (stateFile && !stateExisted && !storageAdapter && startupPreset.applied)
      await store.transact(restoreAndCompose, { isolated: true, privateInitialization: true, cloneResult: false });
    else await restoreAndCompose();
    const stageAt = performance.now();
    startupPhase('organization');
    organization = await organizationHost.createOrganization({
      initializing: true,
      deferSave: true,
      settings: liveSettings,
      change,
      schema: () => sources.schema,
      metadataFields: (logical) => metadata().entities?.[logical]?.fields,
      metadataSnapshot: () => metadata().entities,
      reloadSources: (options) => reload(options),
      log: options.log,
      corrections: () => [profile?.corrections],
    });
    operationModes.check({ setting: options.operations, operations, error: fail, diagnostic, clock: store.clock });
    organizationHost.checkRuleSteps({ error: fail });
    assertKnownNames(options.pluginRules, {
      at: 'The option pluginRules',
      kind: 'rule',
      known: () => (store.state.plugins ?? []).map((rule) => rule.id),
      error: fail,
    });
    bootstrapTimings.organizationMs = Math.round(performance.now() - stageAt);
    sourceComponents = createSourceSolutionComponentStorage({
      store,
      components: () => sources.metadata.sourceComponents,
      layers: () => sources.metadata.layers,
      entityId: (logical, state) =>
        state.mappings[logical] ? uuidV5(organization.organizationId, `entity:${logical}`) : null,
    });
    await store.initialize(() => {
      sourceComponents.materialize();
    });
    backend = await organizationHost.createBackend();
    const sessions = createStaffSessions({
      organization: () => organization,
      port: () => server?.address()?.port ?? port,
    });
    const sessionHandler = createStaffSessionHandler({
      sessions,
      csrf: () => csrf,
      json,
      readBody: readAdminBody,
    });
    const catalogue = storeCatalogue({
      store,
      metadata,
      options: (current) => ({
        lazy: true,
        metadata: current,
        mappings: store.state.mappings,
        providers: [],
        defaultApp: runtime.defaultApp,
        settings: store.state.settings,
        clientExtensions: clientExtensionCatalogue(sources.clientResources, modelDriven),
        canvasApps: canvasAppNames(organizationHost),
      }),
    });
    // Validate an explicitly selected app before opening any listener.
    if (caps.modelDriven && runtime.defaultApp) catalogue();
    const recordService = createModelDrivenRecordService({ organization, origin: () => localOrigin });
    const data = createModelDrivenData({
      store,
      catalogue,
      recordService,
      readMetadata: (fn) => overlay.withReadEpoch(fn, { valid: () => store.isUnmodifiedRead() }),
    });
    // Canvas apps carry their source revision and watch facts (canvas-pcf.mjs), so the player polls for edits and old runtime
    // instances are invalidated. The standalone host has no PCF controls in its catalogue.
    // One catalog object for every call: canvasPcfApps reuses a prepared app only while its catalog is the same object.
    const canvasCatalog = { controls: new Map(), assets: new Map(), diagnostics: [] };
    const canvasApps = () =>
      canvasPcfApps(organizationHost.canvasApps(), canvasCatalog, {
        display: observed?.canvasDisplay,
        watch: options.watch !== false,
      });
    // Canvas apps run headlessly as the selected staff user (canvas-runtime.mjs): Dataverse through the engine's data
    // sources as that user, writes in the host change slot, connectors through the project connections.
    const canvasRuntime = createCanvasRuntime({
      apps: canvasApps,
      evaluator: () => organizationHost.providers.powerFx,
      api: () => organization.api,
      caller: (principal) => {
        const user = organization.principals.byId(principal?.principalId);
        return user ? { user } : null;
      },
      transact: (fn) => change(() => organization.runOwned(() => organization.runAtomic(fn))),
      connectors: codeAppConnectors(organizationHost.connectors, options.connections ?? {}),
      diagnostic,
    });
    const canvas = createCanvasHandler({
      apps: canvasApps,
      enabled: () => organizationHost.canvas.enabled,
      diagnostic,
      runtime: canvasRuntime,
      principal: (req) => {
        const principal = sessions.resolve(req);
        return principal.kind === 'staff' ? principal : null;
      },
      csrf: () => csrf,
      adminToken: () => adminToken,
      traces,
      traceActor: (principal) => staffActor(organization, principal),
    });
    codeAppRecords = loadCodeApps(codeApps, projectRoot, { bindings: options.connections ?? {} });
    for (const app of codeAppRecords) for (const entry of app.diagnostics) diagnostic({ ...entry, app: app.name });
    const code = createCodeAppsHandler({
      apps: () => (codeAppRecords = loadCodeApps(codeApps, projectRoot, { bindings: options.connections ?? {} })),
      sessions,
      user: (id) => organization.principals.byId(id),
      organization: {
        get origin() {
          return dataverse?.origin ?? localOrigin;
        },
        organizationId: organization.organizationId,
        environmentId: organization.environmentId,
        tenantId: organization.tenantId,
      },
      issueToken: (input) => {
        if (!dataverse)
          throw Object.assign(
            new Error('Code app tokens need the Dataverse API; enable dataverse in the runtime settings.'),
            { status: 501, code: 'DataverseApiDisabled' },
          );
        return authorityTokenIssuer({ issueAccessToken: dataverse.issueAccessToken, origin: dataverse.origin })(input);
      },
      dataverse: codeAppDataverse({ organization, change, origin: () => dataverse?.origin ?? localOrigin }),
      connectors: codeAppConnectors(organizationHost.connectors, options.connections ?? {}),
      csrf: () => csrf,
      traces,
      diagnostic,
    });
    model = createModelDrivenHandler({
      pageClock,
      streamMetadata: true,
      workerMetadata: true,
      sourceMaps: options.sourceMaps ?? true,
      diagnostic,
      catalogue,
      data,
      csrf: () => csrf,
      // The shell has no portal: its portal meta stays empty.
      portalUrl: () => null,
      json,
      readBody,
      change,
      read: (fn) => organization.read(() => overlay.withReadEpoch(fn)),
      principal: (req) => sessions.resolve(req),
      traces,
      traceActor: (principal) => staffActor(organization, principal),
      webApi: createModelDrivenWebApi({ organization: () => organization, answers: dataverseAnswers }),
      offlineState: offlineSessionState(store, change),
      clientAssets: () =>
        modelDriven.trustedExtensions
          ? sources.clientResources.assets
          : new Map([...sources.clientResources.assets].filter(([, asset]) => asset.passive === true)),
    });
    offlineSessions = model.offlineSessions;
    const dataverseAdmin = createDataverseAdmin({
      store,
      getDataverse: () => dataverse ?? { ...organization, requests: () => [] },
      dataverseConfig: settings,
      dataverseSummary: dvSummary,
      managedIdentitySummary,
      managedIdentityList,
      trustCertificate: () => dataverseCertificate?.cert ?? null,
      json,
      jsonObjectBody: readAdminBody,
      change,
    });
    // GET /_sim/api/preflight and /_sim/api/operations: one [prefix, handler] table, also used for status `routes`.
    const hostApi = async (req, res, url) => {
      const route = /^\/(?:_sim|__sim)\/api(\/[a-z-]+(?:\/[a-z-]+)?)$/.exec(url.pathname)?.[1];
      const handle = req.method === 'GET' && HOST_API.find(([prefix]) => prefix === route)?.[1];
      if (!handle) return false;
      void json(res, 200, await handle(url));
      return true;
    };
    // PATCH /_sim/api/operations, PATCH and DELETE /_sim/api/operations/<key>: the Power Pages host's handler (operation-override-route.mjs). The
    // admin router before it has refused a write without the CSRF token.
    operationRoute = async (req, res, url) => {
      const route = /^\/(?:_sim|__sim)\/api\/operations(?:\/([^/]+))?$/.exec(url.pathname);
      if (!route || !['PATCH', 'DELETE'].includes(req.method)) return false;
      if (!adminToken || !sameToken(req.headers['x-sim-csrf'], adminToken)) throw missingCsrfToken();
      const read = async () => (req.method === 'DELETE' ? null : readAdminBody(req));
      const host = {
        operations,
        store,
        initial: config,
        fail,
        apply: (next, commit) => organizationHost.applyOperationOverrides(operationModes.effective(next), commit),
      };
      if (!route[1]) {
        void json(
          res,
          200,
          await changeWithBody(change, read, (readBody) => changeOperationOverrides({ readBody, ...host })),
        );
        return true;
      }
      let key;
      try {
        key = decodeURIComponent(route[1]);
      } catch {
        throw fail('Administration identifier has invalid URL encoding.');
      }
      const items = await changeWithBody(change, read, (readBody) => {
        store.companionScope?.assertWritable('operations', [key]);
        return changeOperationOverride({ key, method: req.method, readBody, ...host });
      });
      void json(res, 200, items);
      return true;
    };
    const admin = createRuntimeAdminRouter({
      store,
      json,
      jsonObjectBody: readAdminBody,
      change,
      csrf: () => adminToken,
      status: statusAnswer,
      statusChunks: (value) => statusResponseChunks(value, recordCapabilities),
      state: exposed,
      configuration: config,
      simulation: policy,
      diagnostics: () => {
        const entries = allDiagnostics();
        return { diagnostics: entries, byCode: byCode(entries) };
      },
      activityExport: (query, res) =>
        writeActivityBundle(res, query, {
          traces,
          audit: null,
          logs: () => [],
          diagnostics: allDiagnostics,
          evidence: async () => null,
          runtime: () => ({
            origin: localOrigin,
            host: 'standalone',
            revision: null,
            storeRevision: store.revision,
            traceSettings: traces.settings(),
          }),
        }),
      staffSession: sessionHandler,
      dataverseAdmin,
      configure: async (patch, params) => {
        const answer = () => {
          const summary = queryFlag(params, 'summary');
          if (summary || queryFlag(params, 'full')) return exposed({ summary });
          return { ok: true, revision: store.revision, applied: Object.keys(patch) };
        };
        if (Object.keys(patch).some((key) => key !== 'operations' && key !== 'pluginOutbound'))
          throw fail('Change runtime configuration in Setup and restart this instance.', 409, 'RuntimeRestartRequired');
        store.companionScope?.assertWritable('config', Object.keys(patch));
        const applyOutbound = organizationHost.stagePluginOutbound(patch, fail);
        if (applyOutbound && !Object.hasOwn(patch, 'operations')) {
          applyOutbound();
          return answer();
        }
        // Each entry is refused as PATCH /_sim/api/operations/<key> refuses it; the checked map is the patch itself.
        checkOperationOverrides(patch.operations, operations, fail, { clock: store.clock });
        const overrides = patch.operations ?? {};
        // A step switched to clr gets its CLR runtime prepared before the choice is stored.
        await organizationHost.applyOperationOverrides(operationModes.effective(overrides), () =>
          store.transact(() => {
            store.state.simulator.operations = overrides;
          }),
        );
        applyOutbound?.();
        return answer();
      },
      shutdown: () => {
        options.onShutdown?.();
        return close();
      },
    });
    adminRoutes = simApiRoutes(
      MESSAGING_ROUTES,
      FLOW_ROUTES,
      TRACE_ROUTES,
      DASHBOARD_ROUTES,
      PACK_ROUTES,
      PACK_STATE_ROUTES,
      PLUGIN_RULE_ROUTES,
      ENVIRONMENT_ROUTES,
      TIME_ROUTES,
      SCENE_ROUTES,
      ['/openapi.json', ...HOST_API.map(([prefix]) => prefix)],
      admin.routes,
    );
    // /_sim/api/messages and /_sim/api/outbox (sim-messaging-routes.mjs) answer before the generic admin router.
    const messagingRoutes = createMessagingRoutes({ api: organization.api, csrf: () => adminToken });
    const flowRoutes = createFlowRoutes({
      api: organization.api,
      csrf: () => adminToken,
      origin: { host: 'standalone', portal: null, preset: null },
    });
    const traceRoutes = createTraceRoutes({ traces, csrf: () => adminToken, json });
    const traceChannel = createTraceChannel(traces);
    // GET /_sim/api/dashboard (sim-dashboard-routes.mjs): the shared topology plus this host's listener and request count.
    const dashboardRoutes = createDashboardRoutes({
      host: organizationHost,
      docs: DOCS,
      extras: () => ({
        runtime: {
          simulationLevel: simulationReport(simulation).level,
          revision: null,
          reloading: false,
          failedReload: failedReloadStatus(),
          localOrigin,
          stateFile: stateFile ? path.relative(projectRoot, stateFile).split(path.sep).join('/') : null,
          projectRoot: '.',
        },
        nodes: [
          {
            id: 'host:model-driven',
            kind: 'host',
            label: 'Model-driven apps',
            status: caps.modelDriven ? 'listening' : 'disabled',
            detail: { path: caps.modelDriven ? '/main.aspx' : null },
            link: '#dataverse',
          },
          {
            id: 'host:setup',
            kind: 'host',
            label: 'Setup workspace',
            status: 'listening',
            detail: { path: '/_setup/' },
          },
          { id: 'host:admin', kind: 'host', label: 'Administration', status: 'listening', detail: { path: '/_sim/' } },
          // Staff administer the runtime and open its model-driven, canvas and code apps.
          {
            id: 'client:staff',
            kind: 'client',
            label: 'Staff browser',
            status: 'ready',
            detail: {},
            link: '#dataverse',
          },
        ],
        // The model-driven shell calls /_apps/api on this origin, in process; it does not use the Web API listener.
        edges: [
          { from: 'client:staff', to: 'host:model-driven', kind: 'http', status: 'listening', label: 'browser' },
          {
            from: 'host:model-driven',
            to: 'org:store',
            kind: 'process',
            status: 'ready',
            label: 'records and Web API messages, in the app',
          },
          {
            from: 'host:model-driven',
            to: 'app:canvas',
            kind: 'process',
            status: 'ready',
            label: 'embedded canvas apps',
          },
          { from: 'client:staff', to: 'host:admin', kind: 'http', status: 'listening', label: 'administer' },
          { from: 'client:staff', to: 'host:setup', kind: 'http', status: 'listening', label: 'configure' },
        ],
        configuration: {
          settingsKeys: options.configuredSettings ?? null,
          ports: { portal: null, identityProvider: null },
        },
        // No source reload revision here (reloads: null); inFlight leaves out this dashboard request itself.
        activity: {
          inFlight: Math.max(0, requests.size - 1),
          diagnostics: diagnosticCounts(),
          reloads: null,
        },
      }),
    });
    // GET /_sim/api/packs (sim-pack-routes.mjs): no portal here, so matched is null.
    const packRoutes = createPackRoutes({
      packs,
      registration: { project: options.project, dataPacks: options.dataPacks, packs: options.packs },
      projectRoot,
      state: () => store.state,
      schema: () => sources.solutionData?.schema,
      library: () => boot.presetLibrary,
      simulation: policy,
    });
    const packStateRoutes = createPackStateRoutes({
      csrf: () => adminToken,
      json,
      packState,
      edit: (run) => change(() => serverTime.replacing(() => store.transact(() => run(store.state)))),
    });
    const pluginRuleRoutes = createPluginRuleRoutes({
      store,
      csrf: () => adminToken,
      json,
      jsonObjectBody: readAdminBody,
      change,
    });
    // Standalone publishes directly from the store without recompiling the portal. Restore the original Solution,
    // deployment profile or launch value on clear inside that same transaction.
    const setOverrides = (values) =>
      store.transact(() => {
        store.companionScope?.assertWritable('variables', Object.keys(values));
        const seeds = Object.values(values).includes(null)
          ? solutionSeedRows(sources.solutionData, { environmentVariables: configuredVariables() })
          : {};
        applyEnvironmentOverrides(store, store.state, values, { baselineRows: seeds.environmentvariablevalue });
      });
    const environmentRoutes = createEnvironmentRoutes({
      csrf: () => adminToken,
      change,
      json,
      jsonObjectBody: readAdminBody,
      environment: {
        definitions: () => environmentVariableTable(store, { secrets: organization.api?.secrets ?? null }),
        profiles: () => (hasProfiles() ? profileStatus() : { supported: false, reason: NO_DEPLOYMENT_PROFILES }),
        selectProfileUnsupported: () =>
          hasProfiles()
            ? `The standalone host does not switch deployment profiles while it runs: ${profileDefaultLocation(options)} and restart.`
            : NO_DEPLOYMENT_PROFILES,
        setOverrides,
        extra: () => ({
          solutionRoots,
          corrections: correctionsReport(profile),
          live: { supported: false, reason: 'The live bridge belongs to the Power Pages host.' },
        }),
      },
    });
    const timeRoutes = createTimeRoutes({
      time: () => serverTime,
      csrf: () => adminToken,
      json,
      jsonObjectBody: readAdminBody,
    });
    const sceneRoutes = createSceneRoutes({
      controller: sceneController,
      adminToken,
      json,
      jsonObjectBody: readAdminBody,
    });
    const setup = await createSetupHandler({
      directory: projectRoot,
      ...(options.setup ?? (options.project?.configFile ? { project: options.project.configFile } : {})),
      runtime: { product: 'Mirage', ...runtime, capabilities: caps },
    });
    const adminApi = createAdminApi({
      host: 'standalone',
      version: toolkitPackage.version,
      json,
      tokens: () => [adminToken, csrf],
    });
    const onAdmin = (req) => adminServer.listening && req.socket.localPort === adminServer.address().port;
    // Refuses what the listener a request arrived on must not serve; true when the response has been answered.
    const answeredByListener = (req, res, url, onAdminListener) => {
      let verdict;
      if (onAdminListener) {
        verdict = listenerVerdict(req, url, {
          origin: adminOrigin,
          fallbackOrigin: localOrigin,
          serves: (pathname) => adminServes(pathname),
          kind: 'Admin',
        });
      } else {
        validateMainOrigin(req, localOrigin);
        verdict = portalVerdict(req, url, { adminOrigin, routes: STANDALONE_ROUTES });
      }
      if (!verdict) return false;
      answerVerdict(res, adminVerdict(verdict, req));
      return true;
    };
    const identityDocument = (listener) =>
      runtimeIdentity.document({
        listener,
        origins: {
          portal: null,
          administration: adminOrigin,
          apps: localOrigin,
          identityProvider: null,
          dataverseApi: dataverse?.origin ?? null,
        },
        runtime: {
          website: null,
          pages: 0,
          simulation: simulation?.level ?? null,
          preset: startupPreset.name,
          features: {
            powerPages: false,
            modelDriven: Boolean(caps.modelDriven),
            canvas: Boolean(organizationHost.canvas.enabled && organizationHost.canvasApps().length),
            dataverseApi: Boolean(dataverse),
          },
        },
      });
    // Which Mirage this is, on both listeners of its own address: answered before any route, and never traced.
    const answeredIdentity = (req, res) => {
      if (!identityRequest(req)) return false;
      const onAdminListener = onAdmin(req);
      try {
        validateStandaloneRequest(req, res, closing, onAdminListener ? adminOrigin : localOrigin);
      } catch (error) {
        void json(res, error.status, { error: { code: error.code, message: error.message } });
        return true;
      }
      answerIdentity(req, res, () => identityDocument(onAdminListener ? 'administration' : 'apps')).catch((error) =>
        res.destroy(error),
      );
      return true;
    };
    const onRequest = (req, res) => {
      if (answeredIdentity(req, res)) return;
      const handle = async () => {
        const onAdminListener = onAdmin(req),
          origin = onAdminListener ? adminOrigin : localOrigin;
        validateStandaloneRequest(req, res, closing, origin);
        const url = new URL(req.url, origin);
        if (answeredByListener(req, res, url, onAdminListener)) return;
        normalizeTokenHeaders(req, url.pathname, { adminToken, pageToken: csrf, appsToken: csrf });
        if (await setup(req, res)) return;
        if (await adminApi.admit(req, res, url)) return;
        // GET /_sim/events?channels=trace: the trace channel, with the frames the Power Pages host streams.
        if (standaloneEventRoute(req, res, url, store, traceChannel)) return;
        if (
          (await messagingRoutes(req, res, url)) ||
          (await flowRoutes(req, res, url)) ||
          (await traceRoutes(req, res, url)) ||
          (await dashboardRoutes(req, res, url)) ||
          (await packRoutes(req, res, url)) ||
          (await packStateRoutes(req, res, url)) ||
          (await pluginRuleRoutes(req, res, url))
        )
          return;
        if (
          (await environmentRoutes(req, res, url)) ||
          (await timeRoutes(req, res, url)) ||
          (await sceneRoutes(req, res, url))
        )
          return;
        if ((await admin(req, res, url)) || (await hostApi(req, res, url)) || (await operationRoute?.(req, res, url)))
          return;
        // Any other path under /_sim/api answers as on the Power Pages host.
        if (/^\/(?:_sim|__sim)\/api(?:\/|$)/.test(url.pathname)) throw adminEndpointNotFound();
        // Reserved app surfaces answer before the model-driven handler, which refuses every other /_apps/* path.
        if (canvas(req, res, url)) return;
        if (await code(req, res, url)) return;
        if (caps.modelDriven && (await model(req, res, url))) return;
        if (await standaloneAdminAsset(req, res, url)) return;
        if (standaloneRootRedirect(req, res, url, caps, adminOrigin)) return;
        throw fail('Resource not found.', 404);
      };
      // The http root span of this host (docs/design/tracing.md). App surfaces name their host and module (model-driven,
      // canvas, code-app; appTraceSurface), any other path the standalone host. The root starts explicitly anonymous with
      // no session (this host has no visitor sign-in), so a header-named parent never lends it another visitor's actor or
      // session; the app handlers name the staff user once they resolve the session. Administration actions (a /_sim/api
      // write) are `sim` roots acting as the simulator; reads, setup, the trace routes and the run-starting flow routes
      // (sim-flow-routes.mjs opens their roots) open none.
      const pathname = String(req.url ?? '/').split('?')[0];
      const adminPath = /^\/(?:_sim|__sim|_setup)(?:\/|$)/.test(pathname);
      const simAction = adminPath && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && SIM_ACTION.test(pathname);
      const surface = adminPath ? null : appTraceSurface(pathname);
      const span =
        traces.enabled && (!adminPath || simAction) && !canvasRevisionProbe(req, localOrigin)
          ? traces.start({
              kind: 'http',
              name: `${req.method} ${pathname}`,
              module: simAction ? 'sim' : (surface?.module ?? null),
              operation: req.method,
              origin: { host: simAction ? 'sim' : (surface?.host ?? 'standalone'), portal: null, preset: null },
              ...(simAction ? { actor: SIM_ACTOR, session: ANONYMOUS_ROOT.session } : ANONYMOUS_ROOT),
              attributes: {
                routeFamily: pathname.split('/')[1] || 'root',
                ...(browserProbe(req.method, pathname) ? { browserProbe: true } : {}),
              },
              ...traces.fromHeaders(req.headers),
            })
          : null;
      setTraceHeaders(res, span);
      let failure;
      res.on('close', () => {
        const status = res.writableFinished ? res.statusCode : 499;
        span?.end({
          status: statusFromHttp(status),
          error: status >= 400 ? failure : undefined,
          attributes: { statusCode: status },
        });
      });
      // One request context per call (x-ms-correlation-request-id when given) inside this runtime's pack registries.
      const context = createRequestContext({
        organization,
        correlationId: correlationOf(req.headers['x-ms-correlation-request-id']) ?? undefined,
        traceId: span?.traceId ?? null,
        spanId: span?.spanId ?? null,
        fromPage: fromPage(req.headers),
      });
      const task = organizationHost
        .run(() => traces.run(span, () => runWithRequest(context, handle)))
        .catch((error_) => {
          const error = adminRefusal(error_, req);
          failure = error;
          // This handler runs after the request's span stack: the finding names the request's root explicitly.
          diagnostic({
            code: error.code ?? 'RuntimeError',
            severity: (error.status ?? 500) >= 500 ? 'error' : 'warning',
            message: error.message,
            ...(span?.traceId ? { traceId: span.traceId, spanId: span.spanId } : {}),
          });
          if (!res.headersSent)
            void json(
              res,
              error.status ?? 500,
              {
                error: {
                  code: answerCode(req, error.code ?? 'RuntimeError', error.status),
                  message: error.message,
                  // A refused admin query names its parameter, as on the Power Pages host.
                  ...(error.status === 400 && typeof error.parameter === 'string'
                    ? { parameter: error.parameter }
                    : {}),
                },
              },
              error.responseHeaders ?? {},
            );
          else res.destroy();
        });
      requests.set(task, req);
      task.finally(() => requests.delete(task)).catch(() => {});
    };
    server = dateResponses(keepIdleConnections(http.createServer(onRequest)), store.clock);
    adminServer = dateResponses(keepIdleConnections(http.createServer(onRequest)), store.clock);
    storageAdapter?.activate(store.state);
    store.completeInitialization();
    await serverTime.start();
    startupPhase('listener');
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(options[OWN_ORIGIN]?.listenOptions?.() ?? { host, port }, () => {
        server.off('error', reject);
        resolve();
      });
    });
    localOrigin = `http://${host === '::1' ? '[::1]' : host}:${server.address().port}`;
    options[OWN_ORIGIN]?.bound?.(localOrigin);
    await new Promise((resolve, reject) => {
      adminServer.once('error', reject);
      adminServer.listen(0, host, () => {
        adminServer.off('error', reject);
        resolve();
      });
    });
    adminOrigin = `http://${host === '::1' ? '[::1]' : host}:${adminServer.address().port}`;
    if (settings.enabled) {
      dataverseCertificate = null;
      if (settings.tls) {
        let certificateFile = options.dataverseCertificateFile;
        if (certificateFile == null)
          certificateFile = durable ? path.join(path.dirname(stateFile), 'dataverse-ca.pem') : null;
        dataverseCertificate = await ensureCertificate(certificateFile, {
          shared: options.dataverseCertificateFile != null,
        });
      }
      dataverse = await organizationHost.startApi({
        host,
        ...dataverseAnswers(),
        tls: dataverseCertificate && { key: dataverseCertificate.key, cert: dataverseCertificate.cert },
        managedIdentities: managedIdentityList,
        managedIdentityMode: settings.managedIdentity?.mode ?? 'appservice',
        secretDirectory: path.join(projectRoot, '.paqvilo', 'mirage'),
        signingKey: options[TOKEN_SIGNING_KEY] ?? null,
      });
      managedIdentity = organizationHost.managedIdentity;
    }
    // Backend work settles before the host queue is taken, as server.mjs does: a job that calls api.change would otherwise
    // wait on the queue this reload holds while the reload waits on the job. The adapter's async publication context
    // excludes unrelated store writers from the policy bypass.
    // A job that reloads (an uninstall) is itself part of what settles: it reloads without that wait.
    const reload = async ({ settle = true } = {}) => {
      if (closing) return undefined;
      reloadsUnderWay++;
      // The files the watcher had reported for this pass; a pass that ends before it reads them had none.
      let taken = [],
        failure = null;
      try {
        if (settle) await backend?.settle();
        return await change(async () => {
          if (closing) return;
          sourceRetry.started();
          taken = [...changedFiles];
          changedFiles.clear();
          heldNow = [];
          try {
            heldNow = await heldFiles(taken);
            if (heldNow.length && sourceRetry.waits) throw heldFileError(heldNow);
            await reloadSources();
          } catch (error) {
            for (const file of taken) changedFiles.add(file);
            throw error;
          }
          reloadRecovered();
          for (const { file } of heldNow) changedFiles.add(file);
          if (heldNow.length) void sourceRetry.failed(heldNow);
          else sourceRetry.succeeded();
        });
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        reloadsUnderWay--;
        sourcesSettlement.passEnded(
          taken.toSorted((a, b) => Number(a > b) - Number(a < b)),
          failure,
        );
        sourcesSettlement.check();
      }
    };
    // Letting go of a locked file raises no file event, so what the watcher reported is asked for again.
    reloadWatched = () => {
      // Counted until its next attempt is asked for: what waits for the sources waits for that too.
      reloadsUnderWay++;
      void reload()
        .catch(async (error) => {
          // The same failure of a further attempt is one finding.
          if (failedReload?.finding.message !== error.message) {
            reloadRecovered();
            failedReload = {
              finding: diagnostic({ code: 'RELOAD_FAILED', message: error.message }),
              at: new Date().toISOString(),
            };
          }
          if (!closing) await sourceRetry.failed(heldNow);
        })
        .finally(() => {
          reloadsUnderWay--;
          sourcesSettlement.check();
        });
    };
    async function reloadSources() {
      sourcesReadAt = Date.now();
      sourceProfile = await selectedProfile();
      const next = await readSources(uninstalledSources(store.state));
      assertReloadableScan(sources.scan, next.scan);
      const nextProfile = await loadProfile(sourceProfile, next.solutionData);
      const apply = async () => {
        const previous = {
          sources,
          profile,
          canvasRecords: organizationHost.canvas.records,
          canvasDiagnostics: organizationHost.canvas.diagnostics,
        };
        try {
          // One isolated transaction: Solution data, source components and the re-registered source modules (custom APIs,
          // duplicate rules, workflows, plug-in registrations) commit together or not at all.
          await store.transact(
            async () => {
              sources = next;
              profile = nextProfile;
              const before = { mappings: { ...store.state.mappings } };
              store.state = applySolutionData(store.state, next.solutionData, solutionDataOptions(next));
              organization.seedMappings(store.state);
              sourceComponents.materialize();
              const keyFindings = recheckSeededKeys(store.state, before);
              store.onCommit(() => keyFindings.forEach(diagnostic));
              await organizationHost.refreshSources(next.schema);
              await organizationHost.loadCanvas();
              // Sources that leave the state as it is are not saved, but what is read from them is read again.
              store.onCommit(() => store.committed());
            },
            { isolated: true, skipSaveIfUnchanged: true },
          );
        } catch (error) {
          ({ sources, profile } = previous);
          organizationHost.canvas.records = previous.canvasRecords;
          organizationHost.canvas.diagnostics = previous.canvasDiagnostics;
          throw error;
        }
      };
      if (storageAdapter) await storageAdapter.bootstrap(apply, () => store.state);
      else await apply();
      if (watcher && watchedSourceSignature !== sourceSignature()) await restartWatcher();
    }
    const sourceSignature = () =>
      JSON.stringify((sources.solutionData.layers ?? []).map((layer) => [layer.type, layer.dir, layer.looseFolders]));
    // Shared by a watcher and the one that replaces it: a reload the first one asked for still runs.
    let reloadTimer;
    async function restartWatcher() {
      if (closing) return;
      const previous = watcher,
        previousSignature = watchedSourceSignature;
      let releaseReady;
      const isOutput = stateOutputFilter({
        stateFile,
        files: storageAdapter?.dataFiles,
        storageRoots: stateFile ? localStorageRoots(options.providers, path.dirname(path.resolve(stateFile))) : [],
        stateDir: options.stateDir,
        services: options.companionServices,
      });
      // A <Library>@<version>.js clientSources entry is a file root (watched as that file), never a directory layer.
      const ignored = solutionWatchFilter({
        roots: watchedRoots,
        layers: [
          ...sources.solutionData.layers,
          ...(modelDriven.clientSources ?? [])
            .filter((source) => !/[.]js$/i.test(source))
            .map((dir) => ({ type: 'directory', dir })),
        ],
        exclude: [isOutput],
      });
      const watched = watchSources(
        [...watchedRoots, ...canvasWatch.roots],
        {
          ignoreInitial: true,
          ignored: (file, stats) => (canvasWatch.contains(file) && !isOutput(file) ? false : ignored(file, stats)),
          awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 100 },
        },
        { since: sourcesReadAt, previous },
      );
      watcher = watched;
      watchedSourceSignature = sourceSignature();
      watched.on('all', (event, file) => {
        if (closing || isOutput.parentFolder(event, file ?? '')) return;
        if (file) changedFiles.add(file);
        clearTimeout(reloadTimer);
        reloadDue = true;
        reloadTimer = setTimeout(() => {
          reloadDue = false;
          reloadWatched();
        }, 100);
      });
      watched.on('error', (error) => diagnostic({ code: 'WATCH_ERROR', message: error.message }));
      const stop = watched.close.bind(watched);
      watched.close = () => {
        if (closing) clearTimeout(reloadTimer);
        releaseReady?.();
        return stop();
      };
      try {
        await new Promise((resolve, reject) => {
          const clean = () => {
            watched.off('ready', ready);
            watched.off('error', failed);
            releaseReady = null;
          };
          const ready = () => {
            clean();
            resolve();
          };
          const failed = (error) => {
            clean();
            reject(error);
          };
          releaseReady = ready;
          watched.once('ready', ready);
          watched.once('error', failed);
        });
      } catch (error) {
        await watched.close().catch(() => {});
        watcher = previous;
        watchedSourceSignature = previousSignature;
        throw error;
      }
      if (closing) await watched.close();
      bootstrapTimings.watcher =
        watched.nativeWatchCount?.() > 0
          ? { backend: 'windows-recursive', handles: watched.nativeWatchCount() }
          : { backend: 'chokidar', directories: Object.keys(watched.getWatched?.() ?? {}).length };
      await previous?.close();
    }
    if (options.watch !== false && [...watchedRoots, ...canvasWatch.roots].length) await restartWatcher();
    await organizationHost.providers.azureEndpoints?.start();
    if (options.companionServices?.length) {
      // Rebase just the temporary settings inside the store transaction. Committed SDK writes between
      // the initial snapshot and attachment or teardown must survive both transitions.
      const saveState = (state, { rebase }) => {
        const commit = () =>
          store.transact(
            () => {
              rebase(store.state);
            },
            { isolated: true },
          );
        const next = state.simulator?.operations ?? {};
        return isDeepStrictEqual(next, store.state.simulator?.operations ?? {})
          ? commit()
          : organizationHost.applyOperationOverrides(operationModes.effective(next), commit);
      };
      await startup.launch(async (stopped) => {
        companions = await launchRuntimeCompanions(
          [
            {
              services: options.companionServices,
              portal: localOrigin,
              admin: adminOrigin,
              csrf: adminToken,
              startupPreset,
            },
          ],
          {
            dataverse,
            applications: settings.applications,
            store,
            host: organizationHost,
            saveState,
            error: fail,
            change,
            diagnostic,
            onShutdown: options.onShutdown,
            startupPhase,
            stateDir: options.stateDir,
            signal: firstSignal(stopped, options.signal),
          },
        );
      });
    }
    startup.throwIfStopped();
    startupTableSizes = largestTables(store.state.tables);
    bootstrapTimings.listenerMs = Math.round(performance.now() - startedAt);
    bootstrapTimings.startupMs = bootstrapTimings.listenerMs;
    bootstrapTimings.memory = { rss: process.memoryUsage().rss, heapUsed: process.memoryUsage().heapUsed };
    startupPhase('listener-ready');
    // As on a portal host: a start aborted this late is closed again, so its saved work stays as it was.
    if (!options.signal?.aborted) organizationHost.resume();
    const datasetChange = async (run) => {
      if (closing) throw fail('The local runtime is shutting down.', 503, 'HostEnded');
      return organizationHost.run(() => change(() => serverTime.replacing(run)));
    };
    // HTTP serializes these fields. Only the in-process handle needs private copies.
    const detachStatus = (payload) => {
      for (const key of ['bootstrap', 'providers', 'docs', 'project']) payload[key] = copyReportData(payload[key]);
      return payload;
    };
    return {
      url: localOrigin,
      origin: localOrigin,
      // This runtime's instance and its identity document (GET /.well-known/paqvilo).
      instance: runtimeIdentity.instance(),
      identity: () => identityDocument('apps'),
      [RUNNING]: running,
      ...(options.selectedPluginRoot
        ? { selectedPluginBuilds: () => structuredClone(sources.metadata.plugins.selectedBuilds) }
        : {}),
      adminUrl: `${adminOrigin}/_sim/`,
      setupUrl: `${adminOrigin}/_setup/`,
      adminOrigin,
      port: server.address().port,
      store,
      runtime,
      organization,
      azureEndpoints: organizationHost.providers.azureEndpoints,
      get dataverse() {
        return dataverse;
      },
      ...handleMethods({
        store,
        applyDataset: datasetApplier({
          presets: () => [...new Set([...Object.keys(store.state.presets ?? {}), ...Object.keys(boot.presetLibrary)])],
          replace: (name, body) =>
            datasetChange(async () => {
              await store.applyPreset(name, { generatedPresets: { [name]: body }, returnSnapshot: false });
              await organization.stampSeededRows();
            }),
          merge: (run) =>
            datasetChange(async () => {
              const state = store.snapshot(undefined, { forkTables: true });
              const result = run(state, { library: boot.presetLibrary, records: store.recordContext() });
              if (result.applied) {
                const publish = () => store.replaceState(state, { returnSnapshot: false, cloneInput: false });
                await (storageAdapter ? storageAdapter.presetApplication(publish) : publish());
                await organization.stampSeededRows();
              }
              return result;
            }),
        }),
        state(options) {
          const report = exposed(options, store.snapshot({ sections: ['simulator'] }).simulator);
          detachStatus(report.status);
          report.diagnostics = copyReportData(report.diagnostics);
          return report;
        },
        preflight: (request) => organizationHost.run(() => preflight(request)),
        reload,
        sourcesSettled: sourcesSettlement.settled,
        dataverse: () => dataverse,
        settle: (options) =>
          organizationHost.run(() =>
            settleRuntime(options, {
              settle: organizationHost.settle,
              pending: organizationHost.pendingWork,
              companions,
            }),
          ),
      }),
      // The server's time and the dates of records (time-control.mjs), as /_sim/api/time and `paqvilo mirage time`.
      time: timeMethods(serverTime),
      scenes: { list: sceneController.list, start: sceneController.start, stop: sceneController.stop },
      csrf: adminToken,
      appsToken: csrf,
      status(statusOptions) {
        assertKnownOptions('simulator.status(options)', statusOptions, ['reuseCapabilities']);
        return detachStatus(status(statusOptions));
      },
      close,
      // What close() still waits for, by kind.
      pendingWork: () => ({
        requests: requests.size,
        ...(scenes.size && { scenes: sceneController.pending() }),
        companions: companions?.running() ?? 0,
        ...organizationHost.pendingWork(),
      }),
      // The trace store's read and settings methods (docs/design/tracing.md).
      trace: traceMethods(traces),
      live: { status: () => ({ enabled: false, connected: false, liveWrites: 'disabled' }) },
      identityProvider: { available: false, origin: null, port: null },
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      diagnostic({ code: 'CLEANUP_FAILED', message: cleanupError.message });
      if (Object.isExtensible(error)) error.cleanupErrors = cleanupError.errors ?? [cleanupError];
    }
    throw error;
  }
}

function validateSourceMapSetting(options) {
  if (options.sourceMaps !== undefined && typeof options.sourceMaps !== 'boolean')
    throw fail('sourceMaps must be true or false.');
}

function validateStandaloneRuntimeOptions(options, runtime) {
  if (runtime.kind === 'power-pages')
    throw new Error('The standalone host requires a model-driven or dataverse-api runtime.');
  if (options.sourceDir) throw new Error('Standalone runtimes select solutionRoots without a Power Pages sourceDir.');
}
