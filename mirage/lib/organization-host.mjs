// The organization composition both hosts share (server.mjs for Power Pages, standalone-runtime.mjs for Solution-only
// runtimes): pack handler maps, the memoised operation catalogues, the providers object, the organization runtime, its
// backend, the Dataverse API with managed identity, operation-mode selection (CLR prepared on demand), settle and close.
// Host-specific parts (portal renderer, personas, live bridge, watcher, status payloads) stay in the hosts.
import fs from 'node:fs';
import path from 'node:path';
import { immutableStatus } from './immutable-status.mjs';
import { pluginHandlers, pluginCatalogue, stepRunsItself } from './exported-plugins.mjs';
import {
  pluginRuntimeDescriptors,
  sharedClrRuntimePreparer,
  clrHostCount,
  releaseClrRuntime,
  settleClrReleases,
  canonicalClrDirectory,
} from './plugin-clr.mjs';
import { sweepClrDirectories } from './clr-cache-owner.mjs';
import { readSandboxAssemblies, releaseStaleUploadedRuntimes, releaseUploadedRuntime } from './plugin-uploaded.mjs';
import { overlayRegisteredSteps } from './dataverse-plugin-registration.mjs';
import { bulkMessageAvailabilityRecord } from './bulk-message-availability.mjs';
import { pluginBypassOwnership, pluginStepBypassed } from './plugin-bypass.mjs';
import { operationHandlers, describe as serverLogicDescribe } from './exported-operations.mjs';
import { flowGrants } from './flow-grants.mjs';
import { FlowIdentities } from './flow-identities.mjs';
import { flowReadiness } from './flow-readiness.mjs';
import { operationLayers } from './operation-defaults.mjs';
import { possibleModes } from './operation-keys.mjs';
import { caseFindings, caseRuleFindings, chosenStep, decidedStep } from './plugin-step-cases.mjs';
import { multipleMessage } from './plugin-single-multiple.mjs';
import { pluginStepMatchesAttributes, pluginStepMatchesEntity } from './plugin-message-admission.mjs';
import { OWNER_COLUMNS, SYSTEM_COLUMNS, customColumns } from './dataverse-standard.mjs';
import { isStepName, stepIdOf, stepsNamed } from './plugin-step-names.mjs';
import { createDefinitionsMemo } from './revision-memo.mjs';
import { operationCatalogue } from './operation-catalogue.mjs';
import { classicWorkflowReadiness, workflowHandlers, workflowsWithActivation } from './dataverse-workflows.mjs';
import { customApiHandlers, powerFxRequirements } from './dataverse-customapi.mjs';
import { isUnknownPluginType, withoutAnsweredApis } from './custom-api-plugin-type.mjs';
import { addonHandlers } from './dataverse-addon-common.mjs';
import { sourceOrganizationExtensions } from './source-organization-extensions.mjs';
import { createOrganizationRuntime, unsetApplicationSecrets } from './dataverse-organization.mjs';
import { createOrganizationBackend } from './organization-backend.mjs';
import { committedJobs } from './committed-work.mjs';
import {
  startDataverseApi,
  metadataRead,
  operationCall,
  dispatchTaggedRoute,
  isBuiltInFunction,
} from './dataverse-api.mjs';
import { createManagedIdentityEndpoints } from './dataverse-managed-identity.mjs';
import { connectorOf, DATAVERSE_CONNECTOR } from './connector-runtime.mjs';
import { createHostFlowRuns } from './flow-runs.mjs';
import { preflightLocalServices } from './local-services.mjs';
import { runWithPackRegistries } from './extensions.mjs';
import { runWithQueryResolvers } from './dataverse-conditions.mjs';
import { createCapabilityRegistry, describeExtension, packCapabilityRecords } from './capability-registry.mjs';
import { buildPreflightReport } from './capability-report.mjs';
import { attachmentBody as storedAttachmentBody } from './dataverse-storage-routing.mjs';
import { ATTACHMENT_COLUMNS, blobKeyOf } from './dataverse-files.mjs';
import { guidKey } from './dataverse-values.mjs';
import { clockFunction, isComputerClock, realNow, systemClock, systemIds } from './runtime-clock.mjs';
import { movedTimeFindings } from './server-clock.mjs';
import { presetLibrary } from './preset-registry.mjs';
import { presetChoices, presetRegistrations } from './presets.mjs';
import { DataError } from './data-error.mjs';
import {
  ASYNC_START_DELAY_MS,
  dataverseNameFindings,
  dataverseSettings,
  readWorkerFindings,
} from './dataverse-settings.mjs';
import { runtimeSettings } from './runtime-config.mjs';
import { correctionsReport } from './corrections-report.mjs';
import { resolveCorrections } from './corrections-settings.mjs';
import { resolveDeploymentProfiles, loadPortalProfile } from './deployment-profiles.mjs';
import { readCanvasSources, canvasSourceCoverageGaps } from './canvas-source.mjs';
import { unsupportedControls } from './canvas-controls.mjs';
import { CANVAS_ASSETS } from './canvas-assets.mjs';
import { MODEL_DRIVEN_CAPABILITY_RECORDS } from './model-driven/catalogue.mjs';
import { customConnectorsOf } from './custom-connector.mjs';
import { describe as flowTriggersDescribe } from './flow-triggers.mjs';
import { DataStore, emptyState } from './data.mjs';
import {
  effectiveRewrites,
  pluginOutboundSettings,
  webhookOriginFindings,
  webhookOriginSettings,
} from './config-keys.mjs';
import { createTraceStore } from './trace-store.mjs';
import { buildSourceGraph, canvasRequirementRows } from './source-graph.mjs';
import { describeCanvasRuntime } from './canvas-runtime.mjs';
import { organizationPrincipalContext } from './dataverse-principal-context.mjs';
import { dataverseError, parseDataverseRoute, parsePrefer } from './dataverse-odata.mjs';
import { currentRequest } from './request-context.mjs';
import { initialOrganizationState } from './organization-bootstrap.mjs';
import { persistentLevel, stateDirectoryOf } from './simulation-settings.mjs';
import {
  composeProviders,
  providerDescriptors,
  closeProviders,
  providerRecords,
  providerRequirements,
  settleProviders,
} from './organization-providers.mjs';
import { createTopologyReader } from './organization-topology.mjs';

const canonical = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
// The reserved /_apps/ surfaces both hosts mount and their fidelity levels (canvas-http.mjs with canvas-runtime.mjs: the
// apps' logic runs headlessly, rendering is the canvas:rendering requirement; code-apps-http.mjs).
const APP_SURFACES = Object.freeze({ canvas: 'behaviour', codeApps: 'contract' });
const definitionOf = (workflow) => workflow?.definition?.properties?.definition ?? workflow?.definition?.definition;

// Preflight lists, per cloud flow with Dataverse steps, the backend grants its flow identity needs (flow-grants.mjs).
function withFlowGrants(c, store) {
  const workflows = c.workflows();
  return c.operations().map((item) => {
    if (item.kind !== 'cloud-flow') return item;
    const definition = definitionOf(workflows.get(canonical(item.processId)) ?? workflows.get(item.processId));
    if (!definition) return item;
    const needed = flowGrants(definition, { store, steps: item.configuration?.steps });
    return needed.grants.length || needed.unresolved.length ? { ...item, details: needed } : item;
  });
}

// The operation modes by content: they are part of the state, and a commit can copy them as they are.
const modesTexts = new WeakMap();
function modesText(modes) {
  if (!modes) return '';
  if (!modesTexts.has(modes)) modesTexts.set(modes, JSON.stringify(modes));
  return modesTexts.get(modes);
}
// Shown in a debugger's process picker: which project and runtime port a plug-in host belongs to.
const clrHostLabel = (root, origin) =>
  `${path.basename(root ?? process.cwd())}@${origin ? new URL(origin).port : '0'}`
    .replace(/[^\w.@-]+/g, '-')
    .slice(0, 80);

// Every runtime the host's preparer returns is recorded: the host closes the ones it or its custom API prepared, and a
// runtime the caller mapped itself is not among them.
function recordedPreparer(prepareRuntime, prepared, hostLabel) {
  return async (descriptor) => {
    const runtime = await prepareRuntime(descriptor);
    runtime.hostLabel ??= hostLabel;
    prepared.add(runtime);
    return runtime;
  };
}

/**
 * Runs the pending close steps of a host context in order, every step even after one fails. A step that succeeded leaves
 * c.closeSteps and is not run again; a failed one stays for the next close(). Failures aggregate into one AggregateError.
 */
async function runCloseSteps(c) {
  const failures = [];
  const pending = [];
  for (const step of c.closeSteps) {
    try {
      await step();
    } catch (error) {
      failures.push(error);
      pending.push(step);
    }
  }
  c.closeSteps = pending;
  if (failures.length) throw new AggregateError(failures, 'Organization host cleanup failed.');
}

// The details the Dataverse API logs with a message (request path and status, the refused client id and its hint), as
// diagnostic fields; the error text becomes `reason` so the message stays the logged one. The path is reported as
// `requestPath`, because `path` names a portal page in the administration UI, and carries no query string. `reason` is
// the error's own message, which may quote a query's filter text. Nothing logged here carries a token or secret.
const DATAVERSE_LOG_FIELDS = {
  requestId: 'requestId',
  path: 'requestPath',
  status: 'status',
  // An item of a batch: its place, its message and the code of its fault.
  itemIndex: 'itemIndex',
  operation: 'operation',
  errorCode: 'errorCode',
  severity: 'severity',
  clientId: 'clientId',
  grant: 'grant',
  error: 'error',
  hint: 'hint',
  // A query that passed the local join limit (fetchxml-engine.mjs refuseJoin).
  link: 'link',
  table: 'table',
  joinRows: 'joinRows',
  linkRows: 'linkRows',
  limit: 'limit',
  setting: 'setting',
};
function dataverseLogDetail(detail) {
  if (detail instanceof Error) return { reason: detail.message };
  if (!detail || typeof detail !== 'object') return {};
  const fields = Object.fromEntries(
    Object.entries(DATAVERSE_LOG_FIELDS)
      .filter(([key]) => detail[key] != null)
      .map(([key, field]) => [field, detail[key]]),
  );
  return detail.message == null ? fields : { ...fields, reason: String(detail.message) };
}

/** Counts of Solution inventory records per component and level (sources.inventory). */
export function inventorySummary(records = []) {
  const components = {};
  for (const record of records) {
    const entry = (components[record.component] ??= { count: 0, levels: {} });
    entry.count += 1;
    entry.levels[record.level ?? 'inventory'] = (entry.levels[record.level ?? 'inventory'] ?? 0) + 1;
  }
  return { total: records.length, components };
}

/**
 * The host surfaces of a runtime under their legacy status keys (capability registry summary()). One rule for both hosts
 * and composeHostDescription: the Power Pages host serves personas, the live bridge and portal rendering; the standalone host
 * does not. dataverseApi is the validated Dataverse HTTP API switch of that host.
 */
export function hostSurfaces({ host = 'standalone', dataverseApi = false, modelDriven = true } = {}) {
  const portal = host === 'power-pages';
  return {
    // modelDriven.enabled false switches the model-driven host off on either host (the runtime kind sets it otherwise).
    ...(modelDriven === false ? { modelDriven: false } : {}),
    dataverseApi: Boolean(dataverseApi),
    setup: true,
    records: true,
    staff: true,
    personas: portal,
    liveBridge: portal,
    portalRendering: portal,
  };
}

/** Whether a host's Dataverse HTTP API is enabled, from the raw `dataverse` option, as each host validates it.
 * @param {{host?: string, runtime?: any, dataverse?: any}} [options]
 */
function dataverseApiEnabled({ host = 'standalone', runtime, dataverse = null } = {}) {
  const input = dataverse && typeof dataverse === 'object' && !Array.isArray(dataverse) ? dataverse : null;
  if (host === 'power-pages')
    return dataverseSettings({ ...(input ?? (dataverse === true ? {} : { enabled: false })) }).enabled;
  return dataverseSettings({ enabled: runtimeSettings(runtime).kind === 'dataverse-api', ...input }).enabled;
}

/**
 * The source graph bindings (source-graph.mjs) of a runtime: the active deployment profile's environment variable values and
 * connection reference bindings (deployment-profiles.mjs loadDeploymentProfiles output, or null), with the configured
 * environmentVariables winning. All three graph builders (Power Pages, standalone, offline preflight) use it.
 */
export function graphBindings({ environmentVariables = {}, profile = null, connectors, references = [] } = {}) {
  const connectionReferences = [...(profile?.connectionReferences ?? [])];
  // A local reference binds flows without changing the exported connectionreference row.
  const deployed = new Set(connectionReferences.map((row) => row.logicalName.toLowerCase()));
  for (const { logicalName, connectorId } of references) {
    if (deployed.has(logicalName.toLowerCase()) || connectorOf(connectorId) !== DATAVERSE_CONNECTOR) continue;
    let binding;
    try {
      binding = connectors.resolve({
        connectorId: DATAVERSE_CONNECTOR,
        connectionName: logicalName,
        connectionReferences: { [logicalName]: { connectionReferenceLogicalName: logicalName } },
      });
    } catch {
      continue;
    }
    if (binding?.bound) connectionReferences.push({ logicalName, connectionId: binding.connectionId, connectorId });
  }
  return {
    environmentVariables: { ...profile?.environmentVariables, ...environmentVariables },
    connectionReferences,
  };
}

/** Whether a configuration has something that `/_sim/` can select and pin: deployment profiles or corrections. */
export const hasSelection = ({ deploymentProfiles, corrections }) =>
  Object.keys(deploymentProfiles?.profiles ?? {}).length > 0 || (corrections?.files.length ?? 0) > 0;

/**
 * Loads the deployment profile a runtime starts with (the configured default, or the pinned one) with the site's
 * corrections; null when neither is configured.
 */
export async function activeDeploymentProfile({
  deploymentProfiles,
  corrections: given,
  exportedProfile = null,
  projectRoot = process.cwd(),
  sourceDir,
  pin = null,
  pinStateFile = null,
} = {}) {
  const corrections = resolveCorrections(given, projectRoot);
  if (!hasSelection({ deploymentProfiles, corrections })) return null;
  const config = resolveDeploymentProfiles(deploymentProfiles, projectRoot, {
    sourceDir: sourceDir ?? projectRoot,
    sourceRoot: projectRoot,
  });
  return Object.assign(
    await loadPortalProfile({ deploymentProfiles: config, corrections, deploymentProfile: exportedProfile }, pin, {
      pinStateFile,
    }),
    { config },
  );
}

/** Status `routes`: the /_sim/api prefixes of the routers a host mounts (each router's `routes` export), in mounting order, unique. */
export const simApiRoutes = (...lists) => [...new Set(lists.flat())];

/**
 * The trace host and module of an app surface path (D-R3-3): `/_apps/canvas*` and `/_apps/api/canvas/*` are canvas apps,
 * `/_apps/code*` code apps, `/main.aspx` and every other `/_apps*` path the model-driven shell and its API; null otherwise.
 */
export function appTraceSurface(pathname) {
  if (/^\/_apps\/(?:canvas(?:\/|$)|api\/canvas\/)/.test(pathname)) return { host: 'canvas', module: 'canvas' };
  if (/^\/_apps\/code(?:\/|$)/.test(pathname)) return { host: 'code-app', module: 'code-apps' };
  if (pathname === '/main.aspx' || /^\/_apps(?:\/|$)/.test(pathname))
    return { host: 'model-driven', module: 'model-driven' };
  return null;
}

/**
 * The trace actor of a staff principal ({ kind: 'staff' | 'local-admin', principalId }, staff-session.mjs) with the
 * user's display name; null for any other principal (a portal visitor keeps its root's contact actor).
 */
export function staffActor(organization, principal) {
  if (!principal?.principalId || !['staff', 'local-admin'].includes(principal.kind)) return null;
  const user = organization?.principals?.byId(principal.principalId);
  const name = principal.kind === 'local-admin' ? 'Local administrator' : (user?.fullname ?? user?.domainname ?? null);
  return { kind: 'staff', id: principal.principalId, name };
}
/** Status `modelDrivenApps`: the imported model-driven apps of the Solution metadata as { id, uniqueName, name }. */
export const modelDrivenAppsOf = (metadata) =>
  (metadata?.modelDrivenApps ?? []).map(({ id, uniqueName, name }) => ({ id, uniqueName, name }));

/**
 * Canvas apps for /_apps/canvas/ (canvas-http.mjs) from the inventory's canvasapp records; `tree` (canvas-source.mjs
 * canvasTree: screens and components with their controls) is what canvas-runtime.mjs hosts.
 */
function canvasAppsOf(records = [], projectRoot = process.cwd()) {
  // A file path is served relative to the project, with / separators.
  const originPath = (file) =>
    typeof file === 'string' && path.isAbsolute(file)
      ? path.relative(projectRoot, file).split(path.sep).join('/')
      : (file ?? null);
  return records
    .filter((record) => record.component === 'canvasapp' && record.name)
    .map((record) => ({
      uniqueName: record.name,
      source: {
        app: {
          name: record.displayName ?? record.name,
          version: record.version ?? null,
          schemaVersion: record.canvas?.schemaVersion ?? null,
          // A configured source's format is directory or msapp; a Solution record carries its layer format (xml or yaml).
          origin: ['directory', 'msapp'].includes(record.format)
            ? { kind: 'canvas.sources', path: originPath(record.source), format: record.format }
            : { kind: 'solution', path: originPath(record.sources?.[0] ?? record.source) },
          ...(record.canvas?.display ? { display: record.canvas.display } : {}),
        },
        screens: record.tree?.screens ?? (record.canvas?.screens ?? []).map((name) => ({ name })),
        components: record.tree?.components ?? (record.canvas?.components ?? []).map((name) => ({ name })),
        tree: record.tree ?? null,
        dataSources: record.canvas?.dataSources ?? [],
        ...(record.canvas?.enums ? { enums: record.canvas.enums } : {}),
        formulas: record.canvas?.formulas ?? [],
        diagnostics: record.canvas?.diagnostics ?? record.diagnostics ?? [],
        ...(record.canvas?.assetDiagnostics?.length ? { assetDiagnostics: record.canvas.assetDiagnostics } : {}),
        ...(record[CANVAS_ASSETS] ? { [CANVAS_ASSETS]: record[CANVAS_ASSETS] } : {}),
      },
    }));
}

/**
 * The code-app Dataverse proxy (code-apps-http.mjs `dataverse`): one Web API call through the organization record
 * handlers as the selected staff user. Reads run in a read transaction; writes take the host change slot atomically.
 */
export function codeAppDataverse({ organization, change, origin }) {
  // The Web API dispatcher's dependencies, as the model-driven transport passes them (dataverse-model-driven.mjs).
  const webApi = () => ({
    store: organization.store,
    settings: organization.settings,
    operations: organization.registry,
    routes: organization.routes,
    api: organization.api,
    principals: organization.principals,
    metadata: organization.metadata,
    recordHandlers: organization.records,
    changes: organization.changes,
    tenantId: organization.tenantId,
    organizationId: organization.organizationId,
    environmentId: organization.environmentId,
    clock: organization.clock,
    limits: organization.limits,
  });
  return async ({ method, path: pathname, search = '', headers = {}, body, principal }) => {
    const url = new URL(pathname + search, origin() ?? 'http://organization.local'); // NOSONAR: reserved or loopback placeholder host, not a real transport
    const route = parseDataverseRoute(url.pathname);
    if (!route) throw new DataError('Resource not found.', 404, 'NotFound');
    const user = organization.principals.byId(principal.principalId);
    const principalContext = organizationPrincipalContext(organization.store, user);
    const call = async () => {
      if (route.kind === 'metadataEntity' && method === 'GET')
        return metadataRead({ url, origin: url.origin }, organization.metadata, route);
      const context = {
        method,
        url,
        origin: url.origin,
        version: route.version ?? 'v9.2',
        route,
        prefer: parsePrefer(headers.prefer),
        headers,
        body: Buffer.isBuffer(body) ? undefined : body,
        bodyBuffer: Buffer.isBuffer(body) ? body : Buffer.alloc(0),
        ...principalContext,
        requestId: currentRequest()?.correlationId ?? organization.ids.uuid(),
      };
      // Unbound and bound functions (WhoAmI and the other built-ins, share actions) go through the Web API's own
      // dispatcher as the bridge session's user; entity routes keep the record handlers below.
      // callUrl carries the @alias parameter values of a function written in the alias form.
      const webApiCall = (target, verb = method, callUrl = url) =>
        dispatchTaggedRoute(
          webApi(),
          {
            req: { method: verb, headers },
            method: verb,
            url: callUrl,
            origin: url.origin,
            prefer: context.prefer,
            meta: {},
          },
          target,
          { ...context, url: callUrl, method: verb, route: target, req: { method: verb, headers } },
          context.body,
        );
      // The SDK customapi request does not carry a verb. Use the registry only for an unambiguous,
      // unbound function. Bound operations need source binding metadata and target identification.
      const customApi = codeAppFunctionCall({ organization, route, method, headers, body, context, webApiCall });
      if (customApi.handled) return customApi.value;
      const extension = organization.routes.find((entry) => !entry.anonymous && entry.match(url.pathname, method));
      if (extension) return extension.handler({ ...context, req: { headers } });
      const operated = await operationCall(
        { operations: organization.registry, store: organization.store, api: organization.api },
        route,
        { ...context, req: { headers } },
      );
      if (operated) return operated;
      return ['function', 'boundFunction'].includes(route.kind)
        ? webApiCall(route)
        : organization.records.handle(context);
    };
    try {
      return await (method === 'GET'
        ? organization.read(call)
        : change(() => organization.runOwned(() => organization.runAtomic(call))));
    } catch (error) {
      // A refusal carries the status and Dataverse code the Web API answers that user, not the store's own code. It is
      // still thrown, so the bridge answers it and keeps a plug-in fault's trace identity (traceError) on the root.
      if (!(error instanceof DataError)) throw error;
      const { status, body } = dataverseError(error, { origin: url.origin, tenantId: organization.tenantId, method });
      const answered = new DataError(body?.error?.message ?? error.message, status, body?.error?.code ?? error.code);
      if (error.traceError) Object.defineProperty(answered, 'traceError', { value: error.traceError });
      throw answered;
    }
  };
}

// Function parameters as the Web API URL alias form: the params text and a copy of url with one @pN query value each
// (strings quoted, objects and arrays as JSON), which parseFunctionParameters reads back.
function aliasForm(url, parameters) {
  const aliased = new URL(url);
  const params = Object.entries(parameters).map(([name, value], index) => {
    if (!/^[A-Za-z_]\w*$/.test(name))
      throw new DataError(`${name} is not a valid parameter name.`, 400, 'InvalidRequest');
    let text = String(value);
    if (typeof value === 'string') text = `'${value.replaceAll("'", "''")}'`;
    else if (value !== null && typeof value === 'object') text = JSON.stringify(value);
    aliased.searchParams.set(`@p${index}`, text);
    return `${name}=@p${index}`;
  });
  return { params: params.join(','), url: aliased };
}

function codeAppFunctionCall({ organization, route, method, headers, body, context, webApiCall }) {
  const candidate = route.candidate?.name ?? (route.kind === 'function' ? route.name : null);
  const noParameters = body == null || (typeof body === 'object' && !Array.isArray(body) && !Object.keys(body).length);
  if (
    method !== 'POST' ||
    headers['x-sim-code-app-operation'] !== 'customapi' ||
    !candidate ||
    !(noParameters || (body && typeof body === 'object' && !Array.isArray(body) && !Buffer.isBuffer(body)))
  )
    return { handled: false };
  const fn = organization.registry.find({ name: candidate, kind: 'function', binding: 'unbound' }); // NOSONAR: custom registry lookup, not Array#find
  const action = organization.registry.find({ name: candidate, kind: 'action', binding: 'unbound' }); // NOSONAR: custom registry lookup, not Array#find
  // A built-in Web API function (WhoAmI, RetrieveTotalRecordCount, ...) runs as its GET, the body's parameters written
  // in the URL alias form: Name(P=@p0)?@p0=<literal>.
  if (!fn && !action && isBuiltInFunction(candidate)) {
    const { params, url } = aliasForm(context.url, noParameters ? {} : body);
    return {
      handled: true,
      value: webApiCall({ kind: 'function', name: candidate, params, version: route.version ?? 'v9.2' }, 'GET', url),
    };
  }
  if (!fn || action) return { handled: false };
  const functionRoute = { kind: 'function', name: candidate, params: '', version: route.version ?? 'v9.2' };
  return {
    handled: true,
    value: operationCall(
      { operations: organization.registry, store: organization.store, api: organization.api },
      functionRoute,
      { ...context, method: 'GET', route: functionRoute, functionParameters: body ?? {}, req: { headers } },
    ),
  };
}

/**
 * The code-app connector call (code-apps-http.mjs `connectors`): the power.config.json reference key binds a project
 * connection of the same id, else the connector's built-in provider. undefined (answered 501) when nothing implements it.
 * `caller` names the calling surface in the connector context (canvas-runtime.mjs passes 'canvas'). `signal` (optional)
 * cancels the call; code-apps-http.mjs aborts it when the client connection closes before the answer.
 */
export function codeAppConnectors(connectors, connections = {}) {
  return async ({ reference, operationId, body, principal, caller = 'code-app', signal }) => {
    const connectorId = connectorOf(reference.apiId ?? reference.key);
    const connectionId = Object.hasOwn(connections, reference.key) ? reference.key : null;
    connectors.validateOperation?.(connectorId, { operationId, parameters: body ?? {} });
    // An undeclared connector with no default implementation is an unsupported operation, not a failed resolution.
    if (
      connectionId === null &&
      !Object.hasOwn(connections, connectorId) &&
      !connectors.supports(connectorId, operationId)
    )
      return undefined;
    const connection = connectors.resolve({ connectorId, connectionId, operationId });
    if (!connectors.supports(connectorId, operationId, connection.provider)) return undefined;
    return connectors.invoke({
      connectorId,
      operationId,
      parameters: body ?? {},
      connection,
      context: {
        caller,
        initiatingUserId: principal?.principalId ?? null,
        correlationId: currentRequest()?.correlationId ?? null,
        signal,
      },
    });
  };
}

/**
 * The key of a private option of createSimulator: the token signing pair of the organization's Dataverse listener
 * (startDataverseApi `signingKey`), which generates its own otherwise. The key is a symbol and no name: a setting, a
 * catalogue, a project file, a command-line option, an environment variable and a request carry names and values only,
 * so none of them can give a pair. Code that imports this module can: the toolkit's tests sign with one pair a process.
 */
export const TOKEN_SIGNING_KEY = Symbol('token signing pair');

/**
 * composeOrganizationHost(options) → Promise<host> (a composition failure closes the providers it created first). Options:
 *   store, packs (discoverPacks result), config ({ connections, secrets, providers, localServices }), stateDirectory,
 *   sources: { plugins(), workflows(), layers() } closures over the current Solution sources; sourcesKey(): a value whose
 *   identity changes when sources reload (an array is compared item by item); overrides(): the operations overrides (a
 *   stable object between commits); portalOperations(): portal or null;
 *   workflowOverrides(), timeoutMs(), diagnostic, clock, ids, scheduler, prepareRuntime (default sharedClrRuntimePreparer());
 *   runtime (runtimeSettings output), surfaces(): the host surfaces as { legacyKey: enabled } (capability summary keys),
 *   inventory(): the Solution inventory records, localOrigin(): the host's own origin once it listens, codeApps(): the loaded
 *   code app records (code-apps-config.mjs loadCodeApps) that topology() counts; projectRoot: the base of the relative pack paths it reports.
 *   trace: the mirage.trace settings (trace-settings.mjs) of the one trace store (docs/design/tracing.md) the host creates,
 *   exposes as host.traces and sets as store.traces; every host of the runtime shares it. traces: an existing trace store to
 *   share instead (a persona runtime records into its parent's store; trace is then ignored, and close leaves it open).
 * The host builds handler maps and providers at once; createBackend, createOrganization and startApi run when the host is
 * ready for them (the portal host creates its backend before its organization). The steps below share one context `c`:
 * hostContext (inputs, handler maps, providers, canvas, flow runs, lifecycle state), hostCatalogues, hostRegistry,
 * hostLifecycle and hostReports.
 */
export async function composeOrganizationHost(options) {
  const c = await hostContext(options);
  try {
    configureHostServices(c, options.inventory);
    return assembleOrganizationHost(c, options);
  } catch (error) {
    await closeProviders(c.providers).catch((error_) =>
      c.diagnostic({ code: error_.code, severity: 'error', providers: error_.providers, message: error_.message }),
    );
    throw error;
  }
}

/**
 * The trace store's clock options for a runtime clock: spans are dated by the runtime's clock, as its startedAt is. The
 * time of the computer, also when a person moved the server time, keeps the store's own defaults (wall dates, monotonic
 * durations); durations stay on performance.now(), so a frozen or stepped runtime clock still shows the real time a step
 * took (as plug-in trace logs do).
 */
function traceClockOptions(clock) {
  return isComputerClock(clock)
    ? { serverTime: () => (clock.moved ? new Date(clock.now()).toISOString() : null) }
    : { now: clockFunction(clock), elapsed: () => performance.now() };
}

// Rewrites belong to the running organization. An ephemeral listener port must never enter a saved checkpoint.
// The host sends store.pluginOutbound to the CLR process afresh for every invocation, even on a pooled host.
function applyPluginOutbound(c, policy) {
  c.pluginOutbound = policy;
  c.store.pluginOutbound = { ...policy, rewrites: effectiveRewrites(policy, c.dataverse?.authorityOrigin) };
}

/** The steps after the providers are composed; composeOrganizationHost closes those providers when one of them throws. */
function assembleOrganizationHost(c, options) {
  // One trace store per organization host; deep layers reach it as store.traces. Persisted traces go under the state folder;
  // a memory-only runtime (dry-run, no state file) passes null and the store reports why it writes nothing.
  // A host given its store (a persona runtime) does not own it: closing this host leaves the store open for its owner.
  c.ownsTraces = !options.traces;
  c.traces =
    options.traces ??
    createTraceStore({
      settings: options.trace ?? {},
      stateDirectory: () => c.stateDirectory ?? null,
      // A table filter names the logical or the entity set name.
      entityNames: (name) => options.store.entityNames?.(name) ?? [name],
      ...traceClockOptions(options.store.clock ?? systemClock),
    });
  const startupPolicy = pluginOutboundSettings(c.config.pluginOutbound ?? {});
  applyPluginOutbound(c, startupPolicy);
  options.store.webhookOrigins = webhookOriginSettings(c.config.webhookOrigins);
  options.store.traces = c.traces;
  // Findings of a write or a read that succeeds, for the diagnostics list (DataStore onFinding).
  options.store.onFinding = c.diagnostic;
  hostCatalogues(c);
  installPluginStepExecutes(c, options.store);
  c.registry = hostRegistry(c);
  const host = {
    // When this organization runtime started (epoch milliseconds on its clock): the dashboard's runtime.startedAt/uptimeMs.
    startedAt: realNow(options.store.clock ?? systemClock),
    pluginOutbound: () => structuredClone(c.pluginOutbound),
    // Validate before saving other settings, then publish only after the whole request succeeds.
    stagePluginOutbound(patch, fail) {
      if (!Object.hasOwn(patch, 'pluginOutbound')) return null;
      let next;
      try {
        next = pluginOutboundSettings(patch.pluginOutbound, undefined, { origin: c.localOrigin?.() }) ?? startupPolicy;
      } catch (error) {
        throw fail(error.message, 400);
      }
      if (next.entraAuthority && !c.dataverse)
        throw fail('pluginOutbound.entraAuthority requires the local Dataverse API listener.', 400);
      return () => applyPluginOutbound(c, next);
    },
    packs: c.packs,
    handlers: c.handlers,
    descriptors: c.descriptors,
    runtimes: c.runtimes,
    providers: c.providers,
    connectors: c.connectors,
    pluginSteps: c.pluginSteps,
    workflows: c.workflows,
    operations: c.operations,
    /** The findings of the Solution import without those that a row or a pack of this organization settles. */
    sourceFindings: (diagnostics) =>
      withoutAnsweredApis(diagnostics, { types: c.store.tableRows('plugintype'), handlers: c.handlers.customApis }),
    cloudFlow: c.cloudFlow,
    traces: c.traces,
    /**
     * Runs fn with this runtime's pack registries (expression operators, shell conventions) and query resolvers in scope:
     * hierarchy operators of portal FetchXML, Liquid and Web API queries resolve through this store's hierarchy module.
     */
    run: (fn, registries = c.packs.registries) =>
      runWithQueryResolvers(c.queryResolvers, () => (registries ? runWithPackRegistries(registries, fn) : fn())),
    /** Project canvas state: { enabled, records, diagnostics }. */
    canvas: c.canvas,
    /** Canvas apps for /_apps/canvas/: Solution inventory and project canvas.sources records. */
    canvasApps: () => canvasAppsOf(c.allInventory(), c.projectRoot ?? process.cwd()),
    /** The host's capability registry (memoised with the catalogues). */
    capabilities: () => {
      const current = c.registry();
      // Once exposed, callers may add records or edit add()'s returned record.
      // That registry must keep fresh reports even without a store revision.
      c.exposedRegistries ??= new WeakSet();
      c.exposedRegistries.add(current);
      return current;
    },
    ...hostLifecycle(c, options.releaseStore),
    ...hostReports(c),
  };
  for (const name of ['organization', 'backend', 'dataverse', 'managedIdentity'])
    Object.defineProperty(host, name, { get: () => c[name], enumerable: true });
  return host;
}

const flowUsers = (operations, store) => ({
  ...operations,
  flowIdentities: new FlowIdentities(operations.flowIdentities, store),
});

/** Step 1: the shared context: inputs, handler maps, providers (pack factories called once), canvas, flow runs and state. */
async function hostContext({
  store,
  packs = [],
  config = {},
  stateDirectory,
  stateFile = null,
  simulation = null,
  sources,
  sourcesKey = () => null,
  overrides = () => ({}),
  overrideSource = () => null,
  nameSteps = () => {},
  portalOperations = () => null,
  workflowOverrides = () => ({}),
  timeoutMs = () => 120000,
  diagnostic = () => {},
  clock = null,
  ids = null,
  scheduler = null,
  prepareRuntime = sharedClrRuntimePreparer(),
  runtime,
  surfaces = () => ({}),
  localOrigin = () => null,
  codeApps = () => [],
  projectRoot = null,
  env = process.env,
}) {
  if (stateDirectory === undefined) stateDirectory = stateDirectoryOf({ stateFile, simulation });
  const preparedRuntimes = new WeakSet();
  const c = {
    store,
    packs,
    config,
    stateDirectory,
    simulation,
    sources,
    sourcesKey,
    overrides,
    overrideSource,
    nameSteps,
    portalOperations,
    workflowOverrides,
    timeoutMs,
    diagnostic,
    clock,
    ids,
    scheduler,
    prepareRuntime: recordedPreparer(prepareRuntime, preparedRuntimes, () => clrHostLabel(projectRoot, localOrigin())),
    preparedRuntimes,
    runtime,
    surfaces,
    codeApps,
    projectRoot,
    handlers: {
      operations: flowUsers(operationHandlers(packs), store),
      plugins: pluginHandlers(packs),
      workflows: workflowHandlers(packs),
      customApis: customApiHandlers(packs),
      addons: addonHandlers(packs),
    },
    descriptors: projectClrDescriptors(packs, projectRoot),
    runtimes: new Map(),
    organization: null,
    backend: null,
    dataverse: null,
    managedIdentity: null,
    epoch: 0,
    closing: null,
    installed: [],
    extensions: null,
    // Project canvas configuration (canvas-source.mjs canvasSettings): enabled (default true) and the records of canvas.sources,
    // read once by loadCanvas(); a missing path is CANVAS_SOURCE_MISSING and a missing preflight requirement.
    canvas: {
      enabled: config.canvas?.enabled !== false,
      codeComponents: config.canvas?.codeComponents === true,
      records: [],
      diagnostics: [],
    },
  };
  c.providers = await composeProviders({
    store,
    packs,
    config,
    stateDirectory,
    clock: clock ?? store.clock ?? systemClock,
    ids: ids ?? store.ids ?? systemIds,
    diagnostic,
    env,
    organizationUri: () => c.dataverse?.origin ?? localOrigin() ?? null,
  });
  // The host's own origin once it listens (the Send Invitation email links to it).
  c.localOrigin = localOrigin;
  return c;
}

function configureHostServices(c, inventory = () => []) {
  const { store, clock, ids, scheduler, diagnostic } = c;
  // A configured Canvas source replaces the Solution's packed app of the same unique name: the folder is the editable source.
  c.allInventory = () => {
    const solution = inventory() ?? [];
    const own = new Map(c.canvas.records.map((record) => [String(record.name).toLowerCase(), record]));
    const packed = new Map(
      solution
        .filter((record) => record.component === 'canvasapp')
        .map((record) => [String(record.name).toLowerCase(), record]),
    );
    return [
      ...solution.filter((record) => !(record.component === 'canvasapp' && own.has(String(record.name).toLowerCase()))),
      ...c.canvas.records.map((record) => {
        const same = packed.get(String(record.name).toLowerCase());
        return same
          ? { ...record, displayName: record.displayName ?? same.displayName, id: record.id ?? same.id }
          : record;
      }),
    ];
  };
  c.connectors = c.providers.connectors;
  // Solution custom connectors (custom-connector.mjs) follow the current inventory (memoised on its identity, so the
  // connector registry re-registers only after a sources reload); canvas records never carry a connector.
  let customKey, customValue;
  c.connectors.useCustomConnectors(() => {
    const records = inventory();
    if (records !== customKey) {
      customKey = records;
      customValue = customConnectorsOf(records ?? []);
    }
    return customValue;
  });
  // Cloud flow runs (flow-runs.mjs): attached to the organization api once it exists; waits replay through cloudFlow.
  c.flowRuns = createHostFlowRuns({
    store,
    clock,
    ids,
    scheduler,
    diagnostic,
    approvals: c.connectors.approvals,
    flowOf: (id) => c.cloudFlow(id),
    stateDirectory: c.stateDirectory,
  });
  // store.hierarchyResolver is set by the organization runtime once its hierarchy module is installed; until then none.
  c.queryResolvers = {
    get hierarchy() {
      const resolve = store.hierarchyResolver;
      return resolve ? (table, attribute, id, mode) => resolve(table, id, mode) : null;
    },
  };
}

/**
 * Step 2: the catalogues, memoised on the committed store revision, the sources and overrides identities and the CLR runtimes
 * epoch; inside an isolated transaction they are rebuilt, since its uncommitted writes are not in the revision. The
 * flows, the operations and the steps follow the definitions only (createDefinitionsMemo).
 */
function hostCatalogues(c) {
  const { store, sources, handlers, overrides } = c;
  // Names the startup profile, setting or pack that chose the mode of an item; an administration choice has no mark.
  const withSource = (items) => {
    for (const item of items) {
      const source = item.configuration && c.overrideSource(item.key);
      if (source) item.configurationSource = source;
    }
    return items;
  };
  const parts = () => [overrides(), Boolean(c.organization), c.epoch, ...[c.sourcesKey()].flat()];
  // Requests outside the isolated transaction read the committed state, which the revision identifies.
  const isolated = () => store.isolatedCount && store.inTransaction() && !store.readsCommitted();
  c.memo = (build) => {
    let key = null,
      value;
    return () => {
      const next = [store.revision, ...parts()];
      if (isolated()) return build();
      if (!key || next.some((part, index) => part !== key[index])) {
        value = build();
        key = next;
      }
      return value;
    };
  };
  // The same for what is read of definitions only: a write of business rows keeps it.
  const definitionsMemo = (build) => {
    const kept = createDefinitionsMemo(store, build, parts);
    return () => (isolated() ? build() : kept());
  };
  const registered = () => (c.organization ? overlayRegisteredSteps(sources.plugins(), store) : sources.plugins());
  // Apart from `parts`, because the overrides themselves are resolved with it.
  const registrations = createDefinitionsMemo(store, registered, () => [
    Boolean(c.organization),
    ...[c.sourcesKey()].flat(),
  ]);
  c.nameSteps(() => (isolated() ? registered() : registrations())?.steps ?? []);
  c.pluginSteps = definitionsMemo(() => {
    const steps = pluginCatalogue({
      plugins: registered(),
      handlers: handlers.plugins,
      runtimes: c.runtimes,
      descriptors: c.descriptors,
      overrides: overrides() ?? {},
      uploadedAssemblies: c.config.uploadedAssemblies,
    });
    // A deleted step or assembly, or changed uploaded content, closes the uploaded runtime it prepared.
    if (!store.isolatedCount) releaseStaleUploadedRuntimes(store, c.runtimes, steps, c.diagnostic);
    return withSource(steps);
  });
  c.workflows = definitionsMemo(() => workflowsWithActivation(sources.workflows(), c.organization ? store : null));
  c.operations = definitionsMemo(() => [
    ...withSource(
      operationCatalogue({
        portal: c.portalOperations() ?? undefined,
        workflows: c.workflows(),
        handlers: handlers.operations,
        overrides: overrides() ?? {},
        connectors: c.connectors,
        diagnostic: c.diagnostic,
      }),
    ),
    ...c.pluginSteps(),
  ]);
  // The exported cloud flow an ExecuteWorkflow call or a trigger runs; one canonical process id rule for both hosts.
  c.cloudFlow = (id) => {
    const workflow = c.workflows().get(canonical(id)) ?? c.workflows().get(id);
    if (!workflow) return null;
    const item = c
      .operations()
      .find((entry) => entry.kind === 'cloud-flow' && canonical(entry.processId) === canonical(id));
    return {
      // The flow's display name (the flow-run span name, docs/design/tracing.md).
      name: workflow.name ?? null,
      definition: definitionOf(workflow),
      mode: item?.mode ?? 'placeholder',
      steps: item?.configuration?.steps,
      serviceProfile: handlers.operations.flowIdentities.get(canonical(id)),
      connectors: c.connectors,
      secrets: c.providers.secrets,
      connectionReferences: workflow.definition?.properties?.connectionReferences,
    };
  };
}

/**
 * The store hook declarative rules with `pluginSteps` ask (data.mjs applyPlugins): whether a registered step runs an
 * implementation of its own now, that is enabled, supported and in a mode other than placeholder or disabled. A step with
 * `cases` answers for the record of `subject` ({ entity, record, target }). Without an organization no step runs. The id
 * set follows the memoised catalogue, so a /_sim/ mode choice counts at once.
 */
function installPluginStepExecutes(c, store) {
  let cached = { steps: null, ids: null, byRecord: null, named: null };
  const current = () => {
    const steps = c.pluginSteps();
    if (cached.steps !== steps)
      cached = {
        steps,
        ids: new Set(steps.filter((item) => !item.cases && stepRunsItself(item)).map((item) => canonical(item.id))),
        byRecord: new Map(steps.filter((item) => item.cases).map((item) => [canonical(item.id), item])),
        named: new Map(),
      };
    return cached;
  };
  const runs = (id, subject) => {
    const item = cached.byRecord.get(id);
    if (!item) return cached.ids.has(id);
    // The cases read records of the step's own table.
    if (!subject || (item.entity && item.entity !== subject.entity)) return false;
    return stepRunsItself(chosenStep(item, { ...subject, store }));
  };
  const runsAfterRules = (item, { entity, target, bypassCustomPlugins, bypassStepIds }) =>
    item.stage === 40 &&
    item.contract?.mode !== 1 &&
    !pluginStepBypassed(item, { bypassCustomPlugins, bypassStepIds }) &&
    pluginStepMatchesAttributes(item, {
      store,
      entity,
      operation: String(item.message).toLowerCase(),
      changedAttributes: Object.keys(target ?? {}),
    });
  // Chooses the modes of the operation's steps before its rules run, so that no rule changes what it stands aside for.
  store.settlePluginStepCases = (subject) => {
    if (!c.organization || !current().byRecord.size) return;
    const messages = new Set([subject.operation, multipleMessage(subject.operation)]);
    for (const item of cached.byRecord.values())
      if (
        item.enabled &&
        messages.has(String(item.message).toLowerCase()) &&
        pluginStepMatchesEntity(item, subject.entity, store)
      ) {
        const { failure } = decidedStep(item, () => chosenStep(item, { ...subject, store }));
        // A synchronous step that still runs refuses the write here, before the rules and the row. An asynchronous one
        // fails its job, and a step that its filter leaves out fails nothing.
        if (failure && runsAfterRules(item, subject)) throw failure;
      }
  };
  store.pluginStepExecutes = (id, subject) => {
    if (!c.organization) return false;
    const { steps } = current();
    if (!isStepName(id)) return runs(canonical(id), subject);
    // A name of several steps is refused: the rule could run beside the step it models.
    if (!cached.named.has(id))
      cached.named.set(
        id,
        stepIdOf(id, steps, (message, status) => new DataError(message, status)),
      );
    return runs(canonical(cached.named.get(id)), subject);
  };
}

/** What is wrong with the cases of the steps (plugin-step-cases.mjs), from the columns and the rules of this organization. */
function stepCaseFindings(c) {
  const steps = c.pluginSteps();
  if (!steps.some((item) => item.cases)) return [];
  const columns = (entity) => {
    const names = Object.keys(c.store.fieldDefinitions(entity, c.metadataFields));
    if (!names.length) return null;
    const idColumn = c.store.state.mappings?.[entity]?.idColumn ?? `${entity}id`;
    const platform = { ...SYSTEM_COLUMNS, ...OWNER_COLUMNS, ...customColumns() };
    return { idColumn, names: new Set([...names, ...Object.keys(platform), idColumn]) };
  };
  // A name of several steps is refused by checkRuleSteps.
  const stepOf = (name) => {
    const named = isStepName(name) ? stepsNamed(name, steps) : steps.filter((item) => canonical(item.id) === name);
    return named.length === 1 ? named[0] : null;
  };
  return [...caseFindings(steps, columns), ...caseRuleFindings(c.store.state.plugins ?? [], stepOf)];
}

/**
 * Checks the steps that the declarative rules name, and the cases of the steps, once at a start: one of several steps
 * stops it, the rest is reported.
 */
function checkRuleSteps(c, { error }) {
  for (const finding of stepCaseFindings(c)) c.diagnostic(finding);
  const steps = c.pluginSteps();
  for (const rule of c.store.state.plugins ?? [])
    for (const name of (rule.pluginSteps ?? []).filter(isStepName)) {
      const refuse = (message, status) => error(`Rule ${rule.id ?? rule.name}: pluginSteps: ${message}`, status);
      if (stepIdOf(name, steps, refuse) !== null) continue;
      c.diagnostic({
        code: 'PLUGIN_RULE_STEP_UNKNOWN',
        severity: 'warning',
        rule: rule.id ?? null,
        message: `Rule ${rule.id ?? rule.name} names the plug-in step '${name}' in pluginSteps, but no registered step has this type, message and table. The rule always applies.`,
      });
    }
}

/**
 * Step 3: the one capability registry of this host, rebuilt with the catalogues: host surfaces, the installed modules
 * (describe(api) sees what this runtime wired), operations, providers, services, inventory and pack records. A record
 * name another source already used is kept once (first wins), so a pack cannot shadow a module.
 */
function hostRegistry(c) {
  const { providers, diagnostic } = c;
  return c.memo(() => {
    const result = createCapabilityRegistry({ runtime: c.runtime });
    const seen = new Set();
    const add = (record) => {
      if (!record?.name || seen.has(record.name)) return;
      try {
        result.add(record);
        seen.add(record.name);
      } catch (error) {
        diagnostic({ code: 'CAPABILITY_RECORD_INVALID', name: record.name, message: error.message });
      }
    };
    registerSurfaceCapabilities(c, add, providers);
    const api = c.organization?.api ?? null;
    const connectors = providers.connectors.describe();
    registerSharedCapabilities(c, add, providers, api, connectors);
    registerOperationCapabilities(c, result, seen, diagnostic);
    registerRemainingCapabilities(c, add, providers, api, connectors);
    return result;
  });
}

function registerSurfaceCapabilities(c, add, providers) {
  for (const [name, enabled] of Object.entries(c.surfaces()))
    add({ name, kind: 'host-surface', level: 'behaviour', enabled: enabled !== false, operations: [] });
  for (const [name, level] of Object.entries(APP_SURFACES))
    add({
      name,
      kind: 'host-surface',
      level,
      operations: [],
      ...(name === 'canvas' && !c.canvas.enabled ? { enabled: false, reason: 'CANVAS_DISABLED' } : {}),
    });
  if (c.canvas.enabled) add(describeCanvasRuntime({ evaluatorLevel: providers.powerFx?.describe?.().level }));
  for (const record of MODEL_DRIVEN_CAPABILITY_RECORDS) add(record);
}

function registerSharedCapabilities(c, add, providers, api, connectors) {
  if (c.store) add({ name: 'store', kind: 'provider', level: 'behaviour', stateOwner: 'DataStore', operations: [] });
  if (c.store)
    add(
      bulkMessageAvailabilityRecord({
        store: c.store,
        plugins: c.sources.plugins?.(),
        profiles: [...c.descriptors.values()].map((descriptor) => descriptor.serviceProfile),
      }),
    );
  const ownership = c.pluginSteps().map((item) => {
    const classified = pluginBypassOwnership(item);
    return {
      id: item.id,
      kind: classified.kind,
      qualification: classified.qualification,
      customizationLevel: item.customizationLevel ?? null,
      evidencePresent: classified.kind !== 'unknown',
    };
  });
  const unknownOwnership = ownership.filter((item) => item.kind === 'unknown').length;
  add({
    name: 'source-plugin-bypass-ownership',
    kind: 'inventory',
    level: 'contract',
    operations: [],
    reason: `${unknownOwnership}/${ownership.length} source plug-in ownership classifications are unqualified. Unknown source extensions retain the explicit local custom-adapter bypass contract; system/Microsoft ownership is stated in observed.businessLogicOwnership.`,
    seams: {
      diagnostic: unknownOwnership ? 'PLUGIN_BYPASS_OWNERSHIP_UNKNOWN' : null,
      steps: ownership,
      managedBaseEditGuard: {
        level: 'contract',
        condition: 'ismanaged=true and customizationlevel=0',
        nativeQualified: false,
        ownershipProof: false,
      },
    },
  });
  if (api?.scheduler)
    add({ name: 'scheduler', kind: 'provider', level: 'behaviour', operations: [], stateOwner: 'organization' });
  if (connectors.some((record) => record.name === 'http'))
    add({
      name: 'loopback-network',
      kind: 'provider',
      level: 'behaviour',
      operations: [],
      reason: 'Loopback-only HTTP transport; remote addresses require an explicit local rewrite.',
    });
  if (providers.messaging?.bus)
    add({
      name: 'providers.messaging',
      kind: 'provider',
      level: 'behaviour',
      operations: [],
      requires: [providers.messaging.bus.descriptor.name],
    });
  for (const entry of c.installed) add(describeExtension(entry, api));
}

function registerOperationCapabilities(c, result, seen, diagnostic) {
  for (const item of c.operations())
    if (!seen.has(item.key)) {
      try {
        result.fromOperations([item]);
        seen.add(item.key);
      } catch (error) {
        diagnostic({ code: 'CAPABILITY_RECORD_INVALID', name: item.key, message: error.message });
      }
    }
}

function registerRemainingCapabilities(c, add, providers, api, connectors) {
  for (const record of connectors) add({ ...record, name: `connector:${record.name}`, kind: 'provider' });
  for (const record of providerRecords(providers)) add(record);
  for (const record of providers.serviceFixtures?.describe?.() ?? []) add({ ...record, kind: 'service' });
  if (api?.flowRuns?.describe) add(api.flowRuns.describe());
  add(serverLogicDescribe());
  add(flowTriggersDescribe());
  const records = c.allInventory();
  for (const [name, item] of new Map(records.map((item) => [`${item.component}:${item.name}`, item])))
    add({
      name,
      kind: 'inventory',
      component: item.component,
      level: item.level ?? 'inventory',
      ...(item.reason ? { reason: item.reason } : {}),
    });
  for (const record of packCapabilityRecords(c.packs)) add(record);
}

/** The pluginSandboxAssemblies folder (relative to the project root when not absolute) and its diagnostics, reported. */
function sandboxAssemblies(c) {
  const sandbox = readSandboxAssemblies(path.resolve(c.projectRoot ?? process.cwd(), c.config.pluginSandboxAssemblies));
  for (const entry of sandbox.diagnostics) c.diagnostic(entry);
  return sandbox;
}

// The project's folder of prepared CLR assemblies and their running copies (plugin-clr.mjs).
const uploadedClrFolder = (c) =>
  inRealProject(c.projectRoot, path.join(c.projectRoot ?? process.cwd(), '.paqvilo', 'plugin-assemblies'));

/**
 * A folder of the project below the project's real path. The CLR cache refuses every link in its path; a project that is
 * itself reached through one (a Windows junction) is the user's own choice, a link inside the project is still refused.
 */
function inRealProject(projectRoot, folder) {
  const project = path.resolve(projectRoot ?? process.cwd());
  const relative = path.relative(project, folder);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return folder;
  try {
    return path.join(fs.realpathSync(project), relative);
  } catch {
    return folder; // A project folder that does not exist yet has no link.
  }
}

/** The packs' CLR descriptors, with a cache folder inside the project below its real path. */
function projectClrDescriptors(packs, projectRoot) {
  const descriptors = pluginRuntimeDescriptors(packs);
  for (const [id, descriptor] of descriptors) {
    // An invalid one is refused where the descriptor is validated.
    if (typeof descriptor?.cacheRoot !== 'string' || !path.isAbsolute(descriptor.cacheRoot)) continue;
    const cacheRoot = inRealProject(projectRoot, descriptor.cacheRoot);
    if (path.resolve(cacheRoot) !== path.resolve(descriptor.cacheRoot))
      descriptors.set(id, { ...descriptor, cacheRoot });
  }
  return descriptors;
}

/** The CLR folders of an older version that stay because a live process may use them, with their paths. */
function keptClrFolders(root, kept) {
  const pids = [...new Set(kept.flatMap((folder) => folder.pids))].sort((a, b) => a - b);
  const reason = pids.length
    ? `Process ${pids.join(', ')} started before them and may use them.`
    : 'A process that is not listed here, for example in a container or on another computer, may use them.';
  return {
    code: 'PLUGIN_CLR_FOLDERS_KEPT',
    severity: 'info',
    folders: kept.map((folder) => path.join(root, folder.name)),
    message:
      `${kept.length} CLR folder(s) in ${root} do not name the process that made them. ${reason} ` +
      'A start after that process ended removes them. You can delete them when no older Mirage runs.',
  };
}

// How long a close waits for a folder removal that is in progress.
const CLR_SWEEP_STOP_MS = 2000;

/**
 * Starts sweepClrFolders. `stop()` abandons it: nobody needs its result any more, and the next start sweeps again. The
 * reads of processes end at once for this sweep and no further folder is begun; a read that the sweep of another host
 * of the process still waits for goes on for that one (clr-cache-owner.mjs). A removal in progress gets a moment, so
 * that it does not work in a project folder that the caller deletes next, but no sweep that does not end holds up a close.
 */
function startClrSweep(c) {
  const stopped = new AbortController();
  // A sweep that failed is repeated by the next start too.
  const swept = sweepClrFolders(c, stopped.signal).catch(() => {});
  return {
    stop() {
      stopped.abort();
      const { promise, resolve } = Promise.withResolvers();
      const timer = setTimeout(resolve, CLR_SWEEP_STOP_MS);
      void swept.then(() => {
        clearTimeout(timer);
        resolve();
      });
      return promise;
    },
  };
}

/** Removes the CLR folders that killed runtimes left in the cache folders this host uses. */
async function sweepClrFolders(c, signal) {
  const roots = [uploadedClrFolder(c), ...[...c.descriptors.values()].map((descriptor) => descriptor.cacheRoot)];
  for (const root of new Set(roots.filter(Boolean).map((folder) => path.resolve(folder)))) {
    if (signal.aborted) return;
    // A folder that does not exist yet, or one reached through a link, has nothing this host may remove.
    const canonical = await canonicalClrDirectory(root).catch(() => null);
    if (!canonical) continue;
    const { held, kept } = await sweepClrDirectories(canonical, { signal });
    if (signal.aborted) return;
    if (kept.length) c.diagnostic(keptClrFolders(canonical, kept));
    if (held.length)
      c.diagnostic({
        code: 'PLUGIN_CLR_CLEANUP_HELD',
        severity: 'info',
        message: `${held.length} CLR folder(s) of an ended runtime are still held by another process. The next start removes them.`,
      });
  }
}

/** Step 4: the lifecycle methods: backend, extensions, canvas sources, source refresh, organization, API, overrides, close. */
function hostLifecycle(c, releaseStore) {
  const { store, handlers, providers, diagnostic, runtimes } = c;
  // Committed jobs start only when the steps, the runners and the flow run store all exist, whichever a host creates first.
  // A job that ran earlier would find its CLR step without a handler, or its flow without a run store, and be lost.
  let runsAttached = false;
  const ready = () => runsAttached && Boolean(c.backend);
  const drainWrites = closingWriteDrain(c);
  const lifecycle = {
    async createBackend() {
      // Beside the start, which does not wait for it; close() abandons it.
      c.clrSweep ??= startClrSweep(c);
      c.backend = await createOrganizationBackend({
        store,
        items: c.pluginSteps,
        handlers: handlers.plugins,
        runtimes,
        descriptors: c.descriptors,
        prepareRuntime: c.prepareRuntime,
        // Registered uploaded assemblies are prepared under the project's ignored .paqvilo cache (plugin-uploaded.mjs), with
        // the pluginSandboxAssemblies folder read once here: a changed folder applies on the next start.
        clrUploads: {
          cacheRoot: uploadedClrFolder(c),
          ...(c.config.pluginSandboxAssemblies ? { sandbox: sandboxAssemblies(c) } : {}),
        },
        operations: c.operations,
        workflows: c.workflows,
        identities: () => handlers.operations.flowIdentities,
        diagnostic,
        scheduler: c.scheduler,
        systemJobs: () => Boolean(c.organization),
        registrationsKnown: () => Boolean(c.organization),
        ready,
        asyncStartDelayMs: () => c.organization?.settings?.asyncStartDelayMs ?? ASYNC_START_DELAY_MS,
        connectors: c.connectors,
        secrets: providers.secrets,
        // Queue and topic service endpoints (contracts 2, 5, 6) deliver through providers.messaging (= api.providers.messaging).
        messaging: () => c.organization?.api?.providers?.messaging ?? providers.messaging ?? null,
      });
      if (ready()) committedJobs(store).start();
      return c.backend;
    },
    /**
     * The organization extension list (EXTENSIONS plus the Solution source modules), read from the current sources without
     * installing anything. createOrganization installs this list; composeHostDescription describes it.
     */
    async loadExtensions() {
      c.extensions ??= await sourceOrganizationExtensions({
        layers: () => c.sources.layers?.() ?? [],
        plugins: () => c.sources.plugins?.(),
        customApis: handlers.customApis,
        pluginHandlers: handlers.plugins,
        pluginRuntimes: c.descriptors,
        pluginRuntimeCache: c.runtimes,
        prepareRuntime: c.prepareRuntime,
        workflowHandlers: handlers.workflows,
        workflowOverrides: c.workflowOverrides,
        cloudFlow: c.cloudFlow,
        diagnostic,
        addonHandlers: handlers.addons,
        timeoutMs: c.timeoutMs,
        uploadedAssemblies: c.config.uploadedAssemblies,
        portalOrigin: () => c.localOrigin?.() ?? null,
      });
      if (!c.organization) {
        c.installed = c.extensions;
        c.epoch++;
      }
      return c.extensions;
    },
    /** Reads the project canvas.sources once (canvas-source.mjs readCanvasSources); their records join the inventory. */
    /** `publish` puts the read sources in use: at once by default, at its commit for a reload's transaction. */
    async loadCanvas({ publish = (use) => use() } = {}) {
      const result = await readCanvasSources(c.config.canvas?.sources ?? [], {
        projectRoot: c.projectRoot ?? process.cwd(),
      });
      publish(() => {
        Object.assign(c.canvas, result);
        c.epoch++;
      });
      for (const entry of result.diagnostics) diagnostic(entry);
      return c.canvas;
    },
    /** Throws when refreshSources() could not read the custom APIs or duplicate rules of these Solution layers. */
    checkSources(layers) {
      if (c.organization) c.installed.check?.(layers);
    },
    /**
     * Re-registers the Solution source modules (custom APIs, duplicate rules, classic workflow definitions and activations,
     * plug-in registrations) from the current sources in one store transaction (source-organization-extensions.mjs
     * refresh), and applies the changed roles, column security profiles and masking rules of `schema`, the schema of these
     * sources. Both hosts call it in their reload change slot right after the Solution data is applied; a no-op before
     * the organization exists. Returns the change summary.
     */
    async refreshSources(schema) {
      if (!c.organization || !c.installed.refresh) return null;
      await c.organization.refreshSecurity(schema);
      const result = await c.installed.refresh();
      c.epoch++;
      return result;
    },
    async createOrganization({
      settings,
      change,
      schema,
      metadataFields,
      metadataSnapshot,
      reloadSources,
      // The Dataverse API log (refused tokens, listener errors) becomes a DATAVERSE_API finding of this host on both hosts.
      log = (...args) =>
        diagnostic({
          code: 'DATAVERSE_API',
          ...dataverseLogDetail(args[1]),
          message: String(args[0]?.message ?? args[0]),
        }),
      initializing = false,
      deferSave = false,
      corrections,
    }) {
      if (c.pluginOutbound.entraAuthority && !settings.enabled)
        throw new Error('pluginOutbound.entraAuthority requires the local Dataverse API listener.');
      c.metadataFields = metadataFields;
      await lifecycle.loadExtensions();
      c.installed = c.extensions;
      // The extensions register job runners before a host that creates its backend later could hold them.
      committedJobs(store).holdUntil(ready);
      c.organization = await createOrganizationRuntime({
        store,
        initializing,
        deferSave,
        resume: false,
        settings,
        change,
        schema,
        metadataFields,
        metadataSnapshot,
        reloadSources,
        readMetadata: c.sources.readMetadata,
        sourcesKey: () => [modesText(c.overrides()), c.epoch, ...[c.sourcesKey()].flat()],
        log,
        extensions: c.extensions,
        providers,
        packs: c.packs,
        diagnostic,
        ...(corrections ? { corrections } : {}),
        ...(c.clock ? { clock: c.clock } : {}),
        ...(c.ids ? { ids: c.ids } : {}),
        ...(c.scheduler ? { scheduler: c.scheduler } : {}),
      });
      // The organization holds the uploaded assemblies, so the steps without a descriptor can be judged now.
      await c.backend?.prepareSteps();
      c.flowRuns.attach(c.organization.api, { rearm: false });
      runsAttached = true;
      for (const { flow, message } of c.handlers.operations.flowIdentities.unresolved())
        diagnostic({ code: 'FLOW_IDENTITY_USER_MISSING', severity: 'warning', processId: flow, message });
      if (ready()) committedJobs(store).start();
      return c.organization;
    },
    /** Starts the Dataverse API (and managed identity endpoints) over the organization. `signingKey`: TOKEN_SIGNING_KEY. */
    async startApi({
      host: listenHost,
      observed,
      errorTemplates,
      metadataDocument,
      tls = null,
      beforeListen,
      managedIdentities = () => [],
      managedIdentityMode = 'appservice',
      secretDirectory,
      signingKey = null,
    }) {
      c.dataverse = await startDataverseApi({
        organization: c.organization,
        signingKey,
        observed,
        errorTemplates,
        metadataDocument,
        traces: c.traces,
        diagnostic,
        host: listenHost,
        tls,
        beforeListen,
        managedIdentity: (req) => c.managedIdentity?.handle(req) ?? null,
      });
      applyPluginOutbound(c, c.pluginOutbound);
      c.managedIdentity = createManagedIdentityEndpoints({
        authority: { issueManagedIdentityToken: c.dataverse.issueManagedIdentityToken },
        settings: {
          get managedIdentities() {
            return managedIdentities();
          },
          resourceAliases: c.organization.settings.managedIdentity?.resourceAliases,
        },
        origin: c.dataverse.origin,
        mode: managedIdentityMode,
        secretFile: managedIdentityMode === 'arc' ? secretDirectory : undefined,
      });
      const problem = c.managedIdentity.problem();
      if (problem) diagnostic({ code: 'MANAGED_IDENTITY_KEY_FOLDER', severity: 'warning', message: problem });
      return c.dataverse;
    },
    applyOperationOverrides: (next, commit) => applyOperationOverrides(c, next, commit),
    checkRuleSteps: (options) => checkRuleSteps(c, options),
    stepCaseFindings: () => stepCaseFindings(c),
    settle: async () => {
      await c.backend?.settle();
      await settleProviders(providers);
    },
    /**
     * Continues the work an earlier process left: committed jobs, bulk deletes and flow waits. Both hosts call it once, at
     * the end of their start, when the listeners and companion services that this work may call are ready too.
     */
    resume() {
      if (c.closing) return;
      c.organization.resume();
      c.flowRuns.rearm();
    },
    /** What a close still waits for, by kind (lense/stop-progress.mjs). The scheduler counts the job it runs as well. */
    pendingWork: () => ({
      jobs: Math.max(store.committedJobs?.pending() ?? 0, store.scheduler?.status().pending ?? 0),
      saves: store.transactionsQueued ?? 0,
      pluginHosts: clrHostCount(c.runtimes.values()),
    }),
    /**
     * One close order: backend (drains committed work, closes CLR hosts), the host's own CLR runtimes, flow run wait timers,
     * pending writes, organization, API, managed identity, any last writes, open trace captures (the trace store's close, only
     * when the host created the store; a store it was given stays open for its owner), then providers.
     */
    // A close that failed is not memoised: the next close() runs only the steps that failed, never a step that succeeded.
    close: () =>
      (c.closing ??= (async () => {
        c.closeSteps ??= [
          () => providers.azureEndpoints?.close(), // no client request reaches a closing store
          () => c.clrSweep?.stop(),
          () => c.backend?.close(),
          () => releaseHostRuntimes(c),
          () => c.flowRuns.close(),
          drainWrites, // Accepted writes still need the organization's audit and role listeners.
          () => c.organization?.close(),
          () => c.dataverse?.close(),
          () => c.managedIdentity?.close(),
          drainWrites, // Scheduler shutdown and refused requests can themselves enqueue writes.
          () => (c.ownsTraces ? c.traces?.close() : undefined),
          () => closeProviders(providers),
          // Only a listener-free description owns the store. Running hosts release theirs after other users finish.
          ...(releaseStore ? [releaseStore] : []),
        ];
        await runCloseSteps(c);
      })().catch((error) => {
        c.closing = null;
        throw error;
      })),
  };
  return lifecycle;
}

// A timed-out drain ends saves on the store. Don't wait for the same stalled transaction or report it twice.
function closingWriteDrain({ store, diagnostic }) {
  let ended = false;
  return async () => {
    if (ended || !store.transactionPending() || (await store.finishWrites())) return;
    ended = true;
    diagnostic({
      code: 'STATE_WRITES_UNFINISHED',
      severity: 'warning',
      message:
        'The runtime stopped while a write of its state still waited for something else. That write and those behind it are not saved.',
    });
  };
}

/**
 * Applies an operations overrides map: CLR runtimes the new map selects are prepared first (refused when the item has
 * no trusted descriptor), commit() stores the map, and runtimes it no longer selects are closed. A failed commit
 * closes what was prepared. Both hosts go through here, so a runtime switch to clr always prepares.
 */
async function applyOperationOverrides(c, next, commit) {
  const { runtimes, diagnostic } = c;
  const steps = c.pluginSteps().filter((item) => item.kind === 'plugin-step'),
    prepared = new Map(),
    selectsClr = (item) => {
      const configuration = next?.[item.key];
      return possibleModes({ mode: configuration?.mode ?? item.defaultMode, configuration }).includes('clr');
    };
  try {
    for (const item of steps) {
      // An uploaded assembly without a trusted descriptor is prepared when its step first runs (plugin-uploaded.mjs).
      if (!selectsClr(item) || runtimes.has(item.id) || (item.uploadedAssemblyId && !c.descriptors.has(item.id)))
        continue;
      if (!item.clrAvailable)
        throw new DataError(
          'No explicitly trusted CLR descriptor is registered for this exact exported plugin step/type.',
          409,
          'LocalPluginClrUnavailable',
        );
      if (item.unsupported) throw new DataError(item.unsupported, 409, 'LocalPluginUnsupported');
      prepared.set(item.id, await c.prepareRuntime(c.descriptors.get(item.id)));
    }
    for (const [id, runtime] of prepared) runtimes.set(id, runtime);
    c.epoch++;
    await commit();
  } catch (error) {
    closePreparedOverrides(prepared, runtimes, diagnostic);
    c.epoch++;
    throw error;
  }
  closeDeselectedOverrides(steps, runtimes, selectsClr, diagnostic);
  c.epoch++;
  // Recurrence and connector trigger hosts follow the new operation modes (flow-triggers.mjs syncTriggers).
  await c.backend?.triggerRunner?.syncTriggers?.();
}

/**
 * Releases the CLR runtimes the host or its custom API prepared that are still mapped after the backend closed. A runtime the
 * caller mapped and an uploaded runtime stay: their owners release them. An entry leaves the map only after its release, so
 * a directory shared with another entry stays until that entry is released too, and a failed release is retried by the next close.
 */
// The release functions below change the runtime map and stop hosts before they return. A request (an operations-override
// change) does not wait for a directory removal: each removal is owned by the runtime map, and the host close awaits the
// map's removals, the ones synchronous callers (the plug-in pipeline and catalogue) started included.
function releaseHostRuntimes(c) {
  const entries = [...c.runtimes],
    removals = [];
  for (const [id, runtime] of entries) {
    if (runtime.uploaded || !c.preparedRuntimes.has(runtime)) continue;
    const others = [...c.runtimes].filter(([key]) => key !== id).map(([, other]) => other);
    removals.push(releaseClrRuntime(runtime, { liveRuntimes: others, diagnostic: c.diagnostic }));
    c.runtimes.delete(id);
  }
  return Promise.all([...removals, settleClrReleases(c.runtimes)]);
}

function closePreparedOverrides(prepared, runtimes, diagnostic) {
  for (const [id, runtime] of prepared) {
    runtimes.delete(id);
    releaseClrRuntime(runtime, { liveRuntimes: [...runtimes.values()], diagnostic, owner: runtimes });
  }
}

/* NOSONAR */ function closeDeselectedOverrides(steps, runtimes, selectsClr, diagnostic) {
  for (const item of steps) {
    const runtime = runtimes.get(item.id);
    if (runtime && !selectsClr(item)) {
      if (runtime.uploaded) releaseUploadedRuntime(runtimes, item.id, diagnostic);
      else {
        runtimes.delete(item.id);
        // Steps of one assembly share a runtime and its hosts: they stop only when no remaining step uses it, and a host
        // still running a queued job stops after it.
        releaseClrRuntime(runtime, { liveRuntimes: [...runtimes.values()], diagnostic, owner: runtimes });
      }
    }
  }
}

/** Step 5: the read-side reports: simulation report, dashboard topology, capability status, preflight and note bodies. */
function hostReports(c) {
  const { store, providers, canvas } = c;
  let statusRegistry, statusSnapshot;
  const locateAttachmentRow = (row, logical) => {
    const idColumn = `${logical}id`;
    const id = guidKey(row[idColumn]);
    return store.tableRows(logical).find((item) => guidKey(item[idColumn]) === id);
  };
  const storedAttachmentRow = (row, logical) => locateAttachmentRow(row, logical) ?? row;
  return {
    /** { flowReadiness, draftFlowReadiness }: whether each cloud flow could run as exported (flow-readiness.mjs). */
    flowReadiness: (unread, grantChecks) =>
      flowReadiness({
        unread,
        grantChecks,
        operations: c.operations(),
        workflows: c.workflows(),
        store,
        connectors: c.connectors,
        handlers: c.handlers.operations,
      }),
    /**
     * A simulation report (simulation-persistence.mjs report) with the private blob directory listed as a target when an
     * explicit persistent level keeps file and note bytes under <stateDir>/blobs.
     */
    simulationReport(report) {
      if (!report || !c.simulation || !persistentLevel(c.simulation.level) || !c.stateDirectory) return report;
      return {
        ...report,
        targets: [
          ...(report.targets ?? []),
          { kind: 'blobs', packId: null, file: path.join(c.stateDirectory, 'blobs'), tables: [] },
        ],
      };
    },
    /**
     * The shared part of GET /_sim/api/dashboard (sim-dashboard-routes.mjs): { runtime, nodes, edges, activity } from the
     * registry, providers, configuration, the Dataverse listener and cheap table counts. Memoised on the store revision, the
     * counters tick and a 5-second time bucket, except activity.trace, which is read per call; never reads a secret value,
     * connection settings or a service endpoint URL beyond its hostname.
     */
    topology: createTopologyReader({
      store,
      version: () => [c.organization, c.dataverse, c.epoch],
      read: () => ({
        runtime: c.runtime,
        registry: c.registry(),
        providers,
        config: c.config,
        organization: c.organization,
        dataverse: c.dataverse,
        managedIdentity: c.managedIdentity,
        pluginSteps: c.pluginSteps(),
        operations: c.operations(),
        inventory: c.allInventory(),
        canvasEnabled: canvas.enabled,
        codeApps: c.codeApps() ?? [],
        packs: c.packs,
        layers: c.sources.layers?.() ?? [],
        projectRoot: c.projectRoot,
      }),
    }),
    /** Status payload fields: the legacy boolean summary and the registry report. */
    capabilityStatus: ({ reuse = false } = {}) =>
      (c.sources.readMetadata ?? ((fn) => fn()))(() => {
        const current = c.registry();
        const exposed = c.exposedRegistries?.has(current);
        if (current === statusRegistry && !exposed) return reuse ? statusSnapshot : structuredClone(statusSnapshot);
        const capabilities = current.summary();
        // The app surfaces report their fidelity level under their legacy keys, not a boolean.
        // A surface switched off in the configuration (canvas.enabled false) reports 'disabled'.
        for (const name of Object.keys(APP_SURFACES)) {
          const record = current.get(name);
          capabilities[name] = record?.enabled === false ? 'disabled' : (record?.level ?? capabilities[name]);
        }
        const result = { capabilities, capabilityReport: current.report() };
        if (exposed) return result;
        if (!immutableStatus(result.capabilities) || !immutableStatus(result.capabilityReport)) return result;
        statusRegistry = current;
        statusSnapshot = Object.freeze(result);
        return reuse ? result : structuredClone(result);
      }),
    /**
     * The preflight report (capability-report.mjs) of this running host: its live operations (with /_sim/ overrides), packs,
     * registry, local-service probes and storage readiness. graph: the source graph rebuilt with the active profile bindings.
     */
    async preflight({
      simulation: level = c.simulation,
      graph = null,
      portal = null,
      scenario = null,
      strict = false,
      diagnostics = [],
      preparedCanvas = null,
      corrections = null,
      env = process.env,
    } = {}) {
      const localServices = c.config.localServices ? await preflightLocalServices(c.config.localServices, { env }) : [];
      // Missing project canvas sources are requirements of the source graph (kind canvas-source).
      // Project canvas apps get the canvas:app/<name> rows Solution apps get (source-graph.mjs canvasRequirementRows), once each.
      const preparedRows = preparedCanvas
        ? canvasRequirementRows(
            preparedCanvas.map(({ uniqueName, source }) => ({
              ...source,
              component: 'canvasapp',
              name: uniqueName,
              level: source.screens?.length ? 'behaviour' : 'inventory',
              sourceDiagnostics: canvasSourceCoverageGaps(source),
              unsupported: [
                ...unsupportedControls(source),
                ...Object.entries(source.codeComponents ?? {})
                  .filter(([, definition]) => !definition.admitted)
                  .map(([name]) => ({ name, screen: '', control: 'CodeComponent' })),
              ],
            })),
          )
        : null;
      const graphRows = (graph?.requirements?.() ?? []).map(
        (row) => preparedRows?.find((prepared) => prepared.id === row.id) ?? row,
      );
      const known = new Set(graphRows.map((row) => row.id));
      const projectCanvasRows = preparedRows ?? canvasRequirementRows(canvas.records);
      const projectRendering = projectCanvasRows.find((row) => row.id === 'canvas:rendering');
      // Rendering is a shared requirement across both Solution and project apps.
      // A satisfied Solution row must not hide an unsupported project app.
      const combinedGraphRows = graphRows.map((row) =>
        row.id === 'canvas:rendering' && projectRendering?.status === 'unsupported' ? projectRendering : row,
      );
      const missing = [
        ...canvas.diagnostics
          .filter((entry) => entry.code === 'CANVAS_SOURCE_MISSING')
          .map((entry) => ({
            id: `canvas-source:${entry.source}`,
            kind: 'canvas-source',
            source: entry.source,
            status: 'missing',
            reason: entry.code,
          })),
        ...projectCanvasRows.filter((row) => !known.has(row.id)),
      ];
      const sourceGraph =
        preparedRows || missing.length || combinedGraphRows.some((row, index) => row !== graphRows[index])
          ? Object.create(graph ?? null, {
              requirements: { value: () => [...combinedGraphRows, ...missing] },
            })
          : graph;
      return buildPreflightReport({
        runtime: c.runtime,
        simulation: level,
        registry: c.registry(),
        graph: sourceGraph,
        operations: [
          ...withFlowGrants(c, store),
          ...classicWorkflowReadiness(store, {
            handlers: c.handlers.workflows,
            overrides: c.workflowOverrides,
            uploadedAssemblies: c.config.uploadedAssemblies ?? 'clr',
          }),
        ],
        plugins: c.sources.plugins?.(),
        pluginAssemblyBuilds: c.config.pluginAssemblyBuilds ?? null,
        corrections,
        packs: c.packs,
        localServices,
        portal,
        scenario,
        strict,
        diagnostics: [
          ...diagnostics,
          // A running listener knows its settings; before a start the configuration tells them.
          ...(c.dataverse?.nameFindings ?? dataverseNameFindings(c.config.dataverse)),
          ...webhookOriginFindings(c.config.webhookOrigins),
          ...readWorkerFindings(c.config.dataverse, c.dataverse?.readWorkers?.status()),
          ...canvas.diagnostics,
          ...movedTimeFindings(store?.clock),
        ],
        providers: [
          ...(await providerRequirements({ providers, env })),
          ...powerFxRequirements(store, providers.powerFx),
        ],
      });
    },
    /**
     * A note's or attachment's body as base64 for portal readers: the stored row (by id) inline, else read from its storage
     * provider (dataverse-storage-routing.mjs). row needs only its id; null when the row has no body. options.strict: a
     * missing stored object throws 404 STORAGE_OBJECT_MISSING (a $value read) instead of reading as null.
     */
    async attachmentBody(logical, row, options = {}) {
      const column = ATTACHMENT_COLUMNS[logical];
      if (!column || !row) return null;
      const stored = storedAttachmentRow(row, logical);
      return c.organization
        ? storedAttachmentBody(c.organization.api, logical, stored, options)
        : (stored[column] ?? null);
    },
    /** Capture the authorized version while its reader holds the store, then load its provider bytes outside that read. */
    captureAttachmentBody(logical, row) {
      const column = ATTACHMENT_COLUMNS[logical];
      if (!column || !row) return null;
      const idColumn = `${logical}id`;
      const stored = storedAttachmentRow(row, logical);
      const inline = stored[column];
      if (inline != null) return () => inline;
      const key = blobKeyOf(logical, stored);
      if (!key || !c.organization) return null;
      const snapshot = { [idColumn]: stored[idColumn], __blobkey: key };
      const version = JSON.stringify(stored);
      return async () => {
        const body = await storedAttachmentBody(c.organization.api, logical, snapshot);
        if (body == null) return null;
        // A deleted and re-created row can reuse its provider key (annotations/<id>/1), and a lane commit rewrites a row in
        // place. Keep the bytes only while the id still resolves to the admitted row object, key and content: writes to
        // other rows of the table leave them valid.
        const unchanged = () => {
          const current = locateAttachmentRow(stored, logical);
          return current === stored && blobKeyOf(logical, current) === key && JSON.stringify(current) === version;
        };
        // A read lease orders the check after earlier transactions without opening another audited read operation.
        const current = store.inTransaction() ? unchanged() : await store.readLease(unchanged);
        return current ? body : null;
      };
    },
  };
}

// An exported step whose handler neither the Solutions nor their registrations name (exported-plugins.mjs): a row of the
// organization can still name it.
const isPendingHandler = (step) => Boolean(step.eventHandlerId) && !step.serviceEndpointId && !step.assemblyId;

/**
 * The rows of the startup preset that decide what runs on a step. A preset is data, often a whole generated data set, so
 * its factory runs only when an exported step waits for a handler, or a custom API for a plug-in type, that nothing else
 * names. `presets` is the library that the caller has already listed; without one the packs are asked for their presets
 * in that case alone.
 */
// The store of a description. What a start has beside the Solutions is added only when a flow needs it (`started`).
async function describedStore(state, { started, registrations, portal, sources }) {
  Object.assign(state.tables, registrations.tables);
  if (!started) return new DataStore({ state });
  const { addSiteTables, addStartTables } = await import('./described-start.mjs');
  addStartTables(state, started);
  const store = new DataStore({ state });
  if (portal) addSiteTables(store, [portal, ...(started.portals ?? [])], sources);
  return store;
}

function startupRegistrations({ preset, presets, packs, portal, sources }) {
  const none = { tables: {}, diagnostics: [] };
  if (!preset) return none;
  const run =
    (sources.metadata?.plugins?.steps ?? []).some(isPendingHandler) ||
    withoutAnsweredApis(sources.metadata?.diagnostics ?? [], { handlers: customApiHandlers(packs) }).some(
      isUnknownPluginType,
    );
  if (!run && !presets) return none;
  const library = presets ?? presetLibrary({ packs, portal, metadata: sources.solutionData });
  if (!Object.hasOwn(library, preset))
    throw new Error(`Unknown preset '${preset}'. ${presetChoices(preset, { library })}`);
  const { tables, generated } = presetRegistrations(library, preset, { run });
  const diagnostics =
    generated && !run
      ? [
          {
            code: 'PRESET_REGISTRATIONS_NOT_READ',
            severity: 'info',
            preset,
            message: `The startup preset ${preset} generates its data when a start applies it. Plug-in steps, assemblies, service endpoints and custom APIs that it adds are not in this report.`,
          },
        ]
      : [];
  return { tables, diagnostics };
}

/**
 * composeHostDescription(options) → description: the listener-free composition the offline preflight shares with the running
 * hosts. It installs the organization over an in-memory store (no state directory, backend or listener), so the host
 * surfaces, organization modules, operations, connectors, providers (pack factories included), outbox,
 * service fixtures, inventory (with project canvas.sources) and storage readiness are the facts a running host of the same
 * configuration reports. Options:
 *   sources: loadOrganizationSources output ({ scan, metadata, solutionData, workflows, inventory, ... }); portal: the imported
 *   portal or null; operationPortal: the portal with Solution operations (operation-catalogue.mjs withSolutionOperations) or null;
 *   config: { connections, secrets, providers, localServices, canvas, environmentVariables, dataverse }; packs: discoverPacks
 *   output; deploymentProfile: the active profile (activeDeploymentProfile / loadDeploymentProfiles output) or null;
 *   host: 'power-pages' | 'standalone' (default from runtime.kind); runtime; simulation (simulationSettings output);
 *   projectRoot; diagnostic; preset: the startup preset, read for its registrations and never applied (startupRegistrations);
 *   presets: the preset library, when the caller has listed it; flows: the caller reads flowReadiness(), which needs the rows
 *   of the Solutions; startRows: (tables, mappings) => the rows and tables of a start (start-rows.mjs), or null when no flow needs them.
 * Returns { runtime, host, surfaces, registry, operations, providers, bindings, graph, canvas, preflight({ scenario, strict,
 * env, diagnostics }), close() }. A pack provider factory that throws rejects with PROVIDER_FACTORY_FAILED. The caller closes it.
 * The one difference from GET /_sim/api/preflight: operation modes are the source defaults (no /_sim/ overrides).
 */
export async function composeHostDescription({
  sources = {},
  config = {},
  packs = [],
  deploymentProfile = null,
  host,
  runtime,
  simulation = null,
  projectRoot = process.cwd(),
  portal = null,
  operationPortal = null,
  diagnostic = () => {},
  env = process.env,
  preset = null,
  presets = null,
  flows = false,
  startRows = null,
} = {}) {
  const settings = runtimeSettings(runtime);
  host ??= settings.kind === 'power-pages' ? 'power-pages' : 'standalone';
  const surfaces = hostSurfaces({
    host,
    dataverseApi: dataverseApiEnabled({ host, runtime: settings, dataverse: config.dataverse }),
    modelDriven: config.modelDriven?.enabled !== false,
  });
  // The state a running host starts with (standalone-runtime.mjs). The packs only add their preset libraries to it.
  const bootState = (withProfile = false) =>
    initialOrganizationState({
      solutionData: sources.solutionData,
      packs: [],
      environmentVariables: withProfile
        ? { ...deploymentProfile?.environmentVariables, ...config.environmentVariables }
        : config.environmentVariables,
      ...(withProfile ? { connectionReferences: deploymentProfile?.connectionReferences } : {}),
    }).state;
  const registrations = startupRegistrations({ preset, presets, packs, portal, sources });
  const withFlows = flows && sources.workflows?.size > 0;
  const state = (preset || withFlows) && sources.solutionData ? bootState(withFlows) : emptyState();
  const started = withFlows && startRows ? await startRows(state.tables, state.mappings) : null;
  const store = await describedStore(state, { started, registrations, portal, sources });
  const releaseStore = () => store.closeRecordStorage();
  let composed;
  try {
    await store.init();
    const operationModes = operationLayers({ packs, setting: config.operations, profile: config.profileOperations });
    const modes = operationModes.effective({});
    composed = await composeOrganizationHost({
      store,
      releaseStore,
      packs,
      overrides: () => modes,
      overrideSource: operationModes.source,
      nameSteps: operationModes.nameSteps,
      runtime: settings,
      config,
      stateDirectory: null,
      projectRoot,
      diagnostic,
      env,
      surfaces: () => surfaces,
      inventory: () => sources.inventory ?? [],
      portalOperations: () => operationPortal,
      sources: {
        plugins: () => sources.metadata?.plugins,
        workflows: () => sources.workflows ?? new Map(),
        layers: () => sources.solutionData?.layers ?? [],
      },
    });
    await composed.loadExtensions();
    await composed.loadCanvas();
    // The organization modules install over the in-memory store as on a running host (no backend, no listener), so each
    // module's describe(api) reports the level the running host of this configuration reports.
    const input =
      config.dataverse && typeof config.dataverse === 'object' && !Array.isArray(config.dataverse)
        ? config.dataverse
        : {};
    const organization = await composed.createOrganization({
      settings: dataverseSettings({ ...input, enabled: surfaces.dataverseApi }),
      change: (fn) => fn(),
      schema: () => sources.schema,
      metadataFields: (logical) => sources.metadata?.entities?.[logical]?.fields,
    });
    operationModes.check({
      setting: config.operations,
      operations: composed.operations,
      error: (message, status) => new DataError(message, status, 'InvalidOperationConfiguration'),
      diagnostic,
      clock: store.clock,
    });
    const bindings = graphBindings({
      environmentVariables: config.environmentVariables,
      profile: deploymentProfile,
      connectors: composed.connectors,
      references: sources.solutionData?.connectionReferences,
    });
    // The boot mappings a running host starts its store with (standalone-runtime.mjs), so dashboard rows see the catalogue's tables.
    let graph;
    const sourceGraph = () => {
      if (graph === undefined) {
        const mappings = sources.solutionData ? { ...bootState().mappings, ...config.initial?.mappings } : null;
        graph = sources.scan ? buildSourceGraph({ ...sources, portal, bindings, mappings }) : null;
      }
      return graph;
    };
    return {
      runtime: settings,
      host,
      surfaces,
      bindings,
      // Built for the callers that read it: a step verdict needs none.
      get graph() {
        return sourceGraph();
      },
      canvas: composed.canvas,
      registry: composed.capabilities(),
      operations: composed.operations(),
      sourceFindings: composed.sourceFindings,
      stepCaseFindings: composed.stepCaseFindings(),
      /** Whether each cloud flow could run as exported (flow-readiness.mjs); needs the option `flows`. */
      flowReadiness: (grantsFor) =>
        withFlows
          ? composed.flowReadiness(started?.unread, grantsFor?.(store, started, sources.schema.contentFingerprint))
          : { flowReadiness: [], draftFlowReadiness: [] },
      providers: providerDescriptors(composed.providers),
      // The state of this description is empty, so the caller passes the `dataverse` section of the saved state.
      unsetSecrets: (dataverse) => unsetApplicationSecrets(organization.settings, dataverse),
      preflight: ({ scenario = null, strict = false, env = process.env, diagnostics = [] } = {}) =>
        composed.preflight({
          simulation,
          graph: sourceGraph(),
          portal,
          corrections: correctionsReport(deploymentProfile, portal),
          scenario,
          strict,
          env,
          diagnostics: [...(deploymentProfile?.diagnostics ?? []), ...registrations.diagnostics, ...diagnostics],
        }),
      close: () => composed.close(),
    };
  } catch (error) {
    try {
      if (composed) await composed.close();
      else releaseStore();
    } catch {
      // Preserve the original composition or description failure.
    }
    throw error;
  }
}
