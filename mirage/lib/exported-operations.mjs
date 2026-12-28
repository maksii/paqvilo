import fs from 'node:fs/promises';
import { modernFlowWorkflows } from './flow-yaml.mjs';
import { readLocalFile, readLocalFileSync, savedText } from '../../lense/local-file.mjs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { DataError, parseFetchXml } from './data.mjs';
import { parseSolutionXml, descendants, childText } from './solution-xml.mjs';
import { executeFlowDefinition, flowCommit, runTrackedFlow, traceFlowRun } from './flow-runtime.mjs';
import { flowRunsOf } from './flow-runs.mjs';
import { validateServiceProfile } from './local-organization-service.mjs';
import { parseExactJson, stringifyExactJson } from './exact-numeric.mjs';
import { collectPackExport } from './pack-exports.mjs';
import { assertUserIdentity, namesUser } from './flow-identities.mjs';
import { processFiles } from './solution-process-files.mjs';
import { environmentVariablePayload } from './secret-resolver.mjs';
import { hostnameOf, isLoopbackUrl, loopbackFetch } from './dataverse-webhooks.mjs';
import { tracedFetch } from './trace-hosts.mjs';
import { organizationPrincipalContext } from './dataverse-principal-context.mjs';
import { baseHeaders } from './dataverse-odata.mjs';
import { siteSetting } from './redirects.mjs';
import { portalRecordWrites } from './form-service.mjs';
import { serverLogicParentODataError } from './server-logic-parent-odata.mjs';
import {
  hostedMissingRow,
  hostedCustomApiFailure,
  hostedServerLogicResponse,
  serverLogicWriteHeaders,
} from './server-logic.mjs';
import { hostedServerLogicRead, prepareConnectorQuery } from './server-logic-read.mjs';
import { deleteOperatorLine } from './server-logic-source.mjs';
import { stripTrailingCharacter } from './text-scanning.mjs';
// URL rewrites (longest prefix wins), applied before the loopback check: the connector runtime's one rule.
import { rewrite as rewritten } from './connector-runtime.mjs';
import { observedValue } from './observed-settings.mjs';

const canonical = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
const failure = (message, status = 501, code = 'LocalOperationUnsupported') => new DataError(message, status, code);
// hang guard: a worker still alive this long after its answer is running, not ending; it is terminated.
const ANSWERED_EXIT_GUARD_MS = 30_000;
// The server-logic worker's start-up limit: the cold worker start, counted apart from the execution limit.
const WORKER_STARTUP_LIMIT_MS = 30_000;
const WORKER_HEAP_MB = 32;
/**
 * Keeps the preloads of this process (--import, --require, also in NODE_OPTIONS) out of the server-logic worker: they
 * would fill its small heap. Coverage stays. Under the permission model the worker inherits everything, because without
 * these options it would run without the restrictions of the process.
 */
function workerIsolation() {
  if (process.permission) return {};
  const { NODE_V8_COVERAGE } = process.env;
  return { execArgv: [], env: NODE_V8_COVERAGE ? { NODE_V8_COVERAGE } : {} };
}
const terminateWorker = (worker) => worker.terminate().catch(() => {});

/** Registrations are functions in explicitly trusted, matching project packs. */
export function operationHandlers(packs = []) {
  const handlers = (kind) => new Map([...collectPackExport(packs, kind)].map(([key, { value }]) => [key, value]));
  const result = {
    serverLogics: handlers('serverLogics'),
    cloudFlows: handlers('cloudFlows'),
    flowIdentities: handlers('flowIdentities'),
  };
  for (const [flow, profile] of result.flowIdentities)
    if (namesUser(profile)) assertUserIdentity(profile, flow);
    else validateServiceProfile(profile);
  return result;
}

export function assertOperationRole(
  record,
  identity,
  refusal = 'The current web roles cannot execute this operation.',
) {
  const allowed = (record.roleIds ?? []).map(canonical);
  const held = new Set((identity?.roleIds ?? []).map(canonical));
  if (!allowed.length || !allowed.some((id) => held.has(id))) throw failure(refusal, 403, 'Forbidden');
}
/** The web role check of a server logic, with the hosted refusal: no role on the component, or none the caller holds (recorded, two runs). */
export const assertServerLogicRole = (record, identity) =>
  assertOperationRole(record, identity, 'User does not have permissions to invoke Server Logic');

const plainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/**
 * The trigger body of a Power Pages flow request (the HTTP route and CloudFlow.TriggerAsync): siteId, siteUrl and userId,
 * then the event data. siteId is the site's Portal.id, the value Mirage gives Microsoft.Dynamic365.Portal.id: `portalId` (the
 * site's observed.portalId) or else the exported website id, lower case (portal-client-object.mjs); siteUrl is the host's site
 * origin without a trailing slash; userId the caller's contact id, or the zero GUID for a visitor who is not signed in (recorded
 * 2026-12-24 for a call from the page, two runs; https://olashyn.dev/server-logic-cloud-flows/ reports it for both paths).
 * The injected values win over same-named event data. Hosted session F8 (request and envelope groups, two runs).
 */
export function powerPagesFlowPayload(eventData, { portal, portalId = null, siteUrl, identity } = {}) {
  const injected = {
    siteId: String(portalId ?? portal?.website?.id ?? '').toLowerCase() || null,
    ...(siteUrl ? { siteUrl: stripTrailingCharacter(String(siteUrl), '/') } : {}),
    userId: identity?.contactId ?? identity?.id ?? '00000000-0000-0000-0000-000000000000',
  };
  return { ...injected, ...(plainObject(eventData) ? eventData : {}), ...injected };
}

/** Whether a flow definition answers with a Response action anywhere (scopes, branches and loops included). */
export const answersWithResponse = (actions) =>
  Object.values(actions ?? {}).some(
    (action) =>
      action?.type === 'Response' ||
      answersWithResponse(action?.actions) ||
      answersWithResponse(action?.else?.actions) ||
      answersWithResponse(action?.default?.actions) ||
      Object.values(action?.cases ?? {}).some((branch) => answersWithResponse(branch?.actions)),
  );
/** Whether an imported workflow (importOperationWorkflows entry) has a Response action; false without a definition. */
export function workflowAnswers(workflow) {
  const definition = workflow?.definition?.properties?.definition ?? workflow?.definition?.definition;
  return answersWithResponse(definition?.actions);
}

// The Power Pages flow API's own error bodies (hosted session F8): { ErrorCode, Message } as application/json.
const POWER_PAGES_FLOW_REFUSALS = Object.freeze({
  IncorrectFlowId: { status: 404, ErrorCode: '00000005' },
  MissingPermissions: { status: 403, ErrorCode: '00000003' },
  FlowDisabled: { status: 400, ErrorCode: '00000002' },
  FlowNotFound: { status: 404, ErrorCode: '00000008' },
});
const flowApiError = (status, ErrorCode, Message) => ({ status, error: { ErrorCode, Message } });
const upstreamFailure = (runId) =>
  flowApiError(
    400,
    'IncorrectPayload',
    `The server did not receive a response from an upstream server. Request tracking id '${runId ?? ''}'.`,
  );
const badGateway = () => flowApiError(400, 'IncorrectPayload', 'BadGateway');
// The answers of single Response statuses (recorded 2026-12-24, two runs). A 205 answered twice as a 504 does.
const RESPONSE_STATUS_ANSWERS = Object.freeze({
  205: badGateway,
  403: () => flowApiError(403, '0000000A', 'FlowAccessDenied'),
  404: () => flowApiError(404, '00000008', 'FlowNotFound'),
  500: badGateway,
  502: badGateway,
  503: badGateway,
  504: () => flowApiError(400, 'IncorrectPayload', 'Content length mismatch'),
});

/**
 * The Power Pages answer of POST /_api/cloudflow/<version>/trigger/<id> (hosted session F8, two runs), from the portal flow
 * pipeline's answer or error: `{ status, text }` (a 200 flow Response: its body, a string raw, anything else as JSON text),
 * `{ status, error: { ErrorCode, Message } }` or `{ status }` (no body and no content type).
 * - A refusal of the pipeline (answer.refusal) is its own code: IncorrectFlowId, MissingPermissions, FlowDisabled, FlowNotFound.
 * - A flow Response (recorded 2026-12-24 too, two runs): 200 passes its body through (its headers are dropped) and answers empty
 *   without one, as 204 does; another 2xx answers its status with 0000000B Default, another 4xx its status with 00000006
 *   IncorrectPayload and another 5xx its status with 00000007 ServerError; RESPONSE_STATUS_ANSWERS has the exceptions. A 400
 *   without a body has a message of its own. A status outside 2xx, 4xx and 5xx is a Response that cannot answer (as a 302).
 * - A flow without a Response action answers 202 Default however its run ends (`responds` false).
 * - A run that ended without answering its Response (a failed action or Response, Terminate with any status, a cancelled run)
 *   answers 400 with the upstream message and the run id; a Response not answered within 120 s (ResponseTimeout, or a data
 *   pack's cloud-flow handler that did not answer within its 120 s, PackHandlerTimeout) answers 400 BadGateway. Errors
 *   without a started run, and local capability errors (501), are not flow answers: they are thrown.
 */
export function powerPagesFlowAnswer({ answer, error, runId = null, responds = true }) {
  if (error) return flowErrorAnswer(error, runId, responds);
  const refusal = POWER_PAGES_FLOW_REFUSALS[answer?.refusal];
  if (answer?.unanswered) return responds ? upstreamFailure(runId) : flowApiError(202, '0000000B', 'Default');
  if (refusal) return flowApiError(refusal.status, refusal.ErrorCode, answer.refusal);
  if (!responds) return flowApiError(202, '0000000B', 'Default');
  const status = Number(answer?.status ?? 200),
    body = answer && Object.hasOwn(answer, 'body') ? answer.body : answer;
  return flowResponseAnswer(status, body, runId);
}

// The answer of a pipeline error (powerPagesFlowAnswer): a Response timeout is BadGateway, a run that ended without
// answering the upstream failure (202 Default for a flow without a Response); an error without a run is thrown.
function flowErrorAnswer(error, runId, responds) {
  if (error.code === 'ResponseTimeout' || error.code === 'PackHandlerTimeout') return badGateway();
  if (error.status === 501 || runId == null) throw error;
  return responds ? upstreamFailure(runId) : flowApiError(202, '0000000B', 'Default');
}

// The answer of a flow Response's status and body (powerPagesFlowAnswer).
function flowResponseAnswer(status, body, runId) {
  const empty = body == null || body === '',
    special = RESPONSE_STATUS_ANSWERS[status];
  if (status === 204 || (status === 200 && empty)) return { status };
  if (status === 200) return { status, text: envelopeBody(body) };
  if (status === 400 && empty) return flowApiError(400, 'IncorrectPayload', 'The response is not in a JSON format.');
  if (special) return special();
  if (status >= 200 && status < 300) return flowApiError(status, '0000000B', 'Default');
  if (status >= 400 && status < 500) return flowApiError(status, '00000006', 'IncorrectPayload');
  if (status >= 500 && status < 600) return flowApiError(status, '00000007', 'ServerError');
  return upstreamFailure(runId);
}

// Reason phrases of the server-object response envelope.
const REASONS = {
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  204: 'No Content',
  400: 'Bad Request',
  403: 'Forbidden',
  404: 'Not Found',
  501: 'Not Implemented',
  502: 'Bad Gateway',
};
const envelopeBody = (body) => {
  if (body == null) return '';
  return typeof body === 'string' ? body : stringifyExactJson(body);
};

const envelope = (status, body = '', headers = {}, serverError = null) => ({
  StatusCode: status,
  Body: envelopeBody(body),
  IsSuccessStatusCode: status >= 200 && status < 300,
  ReasonPhrase: serverError ?? REASONS[status] ?? String(status),
  ServerError: Boolean(serverError),
  ServerErrorMessage: serverError,
  Headers: headers ?? {},
});
/** The envelope of an HttpClient call, with its fields in the recorded order. IsBinaryBody was recorded for text only. */
const httpEnvelope = (...answer) => {
  const { Headers, Body, ...rest } = envelope(...answer);
  return { ...rest, IsBinaryBody: false, Headers, Body };
};
// The recorded reason of a target that cannot be reached.
const SEND_FAILED = 'An error occurred while sending the request.';
/** An HttpClient call that got no answer, as a hosted site describes it (list-zt-other sections 4 and 5, two runs, GetAsync only). */
const hostedHttpFailure = ({ method, url }, reason) => ({
  StatusCode: 0,
  IsSuccessStatusCode: false,
  ReasonPhrase: null,
  ServerError: true,
  ServerErrorMessage: `Error executing ${method} request to '${url}': ${reason}`,
  IsBinaryBody: false,
  Headers: null,
  Body: null,
});
function hostedFlowEnvelope({ status = 200, body }) {
  const result = envelope(status, status === 202 ? '' : body);
  delete result.Headers;
  if (status >= 400) {
    const detail = parseBody(body);
    const reason = detail?.Message;
    if (Object.hasOwn(POWER_PAGES_FLOW_REFUSALS, reason)) {
      result.Body = null;
      result.ReasonPhrase = reason;
      result.ServerError = true;
      result.ServerErrorMessage = 'Cloud flow trigger validation failed: ' + reason;
    }
  }
  return result;
}
const settingOf = (portal, name) => siteSetting(portal ?? {}, name);
const settingFlag = (value, fallback) =>
  value == null || String(value).trim() === '' ? fallback : /^(?:true|1)$/i.test(String(value).trim());

/** ServerLogic/Enabled (default true): false refuses every server-logic call with ServerLogicDisabled and reports SERVER_LOGIC_DISABLED. */
export function assertServerLogicEnabled(portal, diagnostic = () => {}) {
  if (settingFlag(settingOf(portal, 'ServerLogic/Enabled'), true)) return;
  diagnostic({
    code: 'SERVER_LOGIC_DISABLED',
    severity: 'warning',
    message: 'ServerLogic/Enabled is false: server logic is turned off for this site.',
  });
  // Native status for a site with ServerLogic/Enabled false is not known; 403 ServerLogicDisabled is a guess.
  throw failure('Server logic is disabled for this site (ServerLogic/Enabled).', 403, 'ServerLogicDisabled');
}

/**
 * Why the site does not let HttpClient call `host` (the original host, before any local rewrite; null for a text that is no
 * URL), or null when it does. Recorded with one listed domain and GetAsync (list-zt-other section 5, two runs per
 * combination): with ServerLogic/AllowNetworkingToAllDomains false only a listed domain and its subdomains are allowed, in
 * any letter case, and none without a list; without that setting ServerLogic/AllowedDomains restricts nothing. A list beside
 * the value true, and a list alone for another method, were not recorded: the list keeps restricting them.
 */
function serverLogicDomainRefusal(portal, host, method) {
  if (host === null) return 'The HttpClient target is no URL with a host.';
  const all = settingOf(portal, 'ServerLogic/AllowNetworkingToAllDomains');
  const domains = String(settingOf(portal, 'ServerLogic/AllowedDomains') ?? '')
    .split(/[;,\s]+/)
    .map((item) =>
      item
        .trim()
        .toLowerCase()
        .replace(/^\*?\./, ''),
    )
    .filter(Boolean);
  const name = host.toLowerCase();
  if (domains.some((domain) => name === domain || name.endsWith(`.${domain}`))) return null;
  if (!settingFlag(all, true))
    return 'ServerLogic/AllowNetworkingToAllDomains is false and ServerLogic/AllowedDomains does not list the HttpClient target.';
  const unset = String(all ?? '').trim() === '';
  if (!domains.length || (unset && method === 'GET')) return null;
  return `ServerLogic/AllowedDomains does not list the HttpClient target. A hosted site may allow the call: that was recorded only for GetAsync without ServerLogic/AllowNetworkingToAllDomains, not for ${unset ? method : 'the value true'}.`;
}

/** Capability record of the server-logic bridges (runExportedServerLogic `services`). */
export function describe() {
  return {
    name: 'serverLogic',
    version: 1,
    kind: 'host-surface',
    level: 'behaviour',
    operations: [
      { name: 'dataverse', level: 'behaviour' },
      {
        name: 'invokeCustomApi',
        level: 'behaviour',
        reason: "Runs as the portal application user; the bound row needs the caller's table-permission read.",
      },
      { name: 'cloudFlow', level: 'behaviour' },
      { name: 'logger', level: 'behaviour' },
      { name: 'environmentVariable', level: 'behaviour' },
      {
        name: 'siteSettings',
        level: 'behaviour',
        reason:
          'ServerLogic/Enabled, AllowedDomains and AllowNetworkingToAllDomains apply; TimeoutInSeconds caps the local limit (default 5 s; SERVER_LOGIC_TIMEOUT_LOCAL).',
      },
      {
        name: 'httpClient',
        level: 'contract',
        reason: 'SERVER_LOGIC_HTTP_REFUSED: only hosts rewritten to a declared loopback service are reached.',
      },
    ],
    requires: [],
    principal: 'portal-application-user',
    stateOwner: 'none',
    lifecycle: 'in-process',
  };
}
// A body as a trace payload: JSON text parsed, any other text as it is (the store redacts and caps it).
const parseBody = (text) => {
  if (text === '' || text == null) return null;
  if (typeof text !== 'string') return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};
const parsePayload = (text) => {
  if (text == null || text === '') return {};
  const value = parseExactJson(text);
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw failure('The payload must be a JSON object.', 400, 'InvalidRequest');
  return value;
};

function serverLogicFetchXml(message, params, store) {
  const query = Object.fromEntries(params);
  const xml = query.fetchXml ?? query.fetchxml;
  if (!xml) return null;
  const entity = parseFetchXml(xml).children.find((node) => node.name === 'entity')?.attrs.name;
  if (entity?.toLowerCase() !== store.resolveMapping(message.entitySet).logicalName.toLowerCase())
    throw failure('FetchXML must query the requested table.', 400, 'InvalidRequest');
  return xml;
}

/** A server-logic time limit (ms) is unset or a finite number greater than 0; `name` names it in the error. */
export function assertServerLogicTimeout(value, name = 'timeout') {
  if (value !== undefined && !(typeof value === 'number' && Number.isFinite(value) && value > 0))
    throw new TypeError(`${name} must be a finite number of milliseconds greater than 0.`);
}

/**
 * Execute an explicitly registered export against local data with bounded CPU and lifetime.
 * `environmentVariables` (secret-resolver.mjs environmentVariablePayload) defaults to the store's effective values.
 * `timeout` (ms, default 5000; assertServerLogicTimeout) bounds the run, at least 100 ms and at most the site's
 * ServerLogic/TimeoutInSeconds (default 120 s, at most 240 s).
 * `services` carries the host bridges of one RPC channel (exported-operation-worker.mjs), each optional:
 * - invokeCustomApi({ method, url, payload, identity }) -> { status, body, headers }: Dataverse.InvokeCustomApi (organizationCustomApi below);
 * - triggerFlow({ flowId, payload, identity }) -> { status, body }: CloudFlow.TriggerAsync through the portal cloud-flow pipeline
 *   (web-role check included); the payload carries siteId (`portalId`, else the website id), the host's siteUrl and userId;
 * - httpRewrites: { 'https://cloud.example.test/': 'http://127.0.0.1:7071/' } for HttpClient (contract: loopback only);
 * - log(entry) and diagnostic(entry): Logger lines and bridge diagnostics, each with the operation id (Server.Context.ActivityId).
 * A bridge without its service answers the envelope with ServerError true, never a success.
 */
/* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ export async function runExportedServerLogic({
  record,
  portal,
  store,
  identity,
  method = 'GET',
  operation,
  body = '',
  input = '',
  query = {},
  requestUrl,
  requestHeaders = {},
  siteUrl,
  portalId = null,
  timeout,
  environmentVariables,
  hosted = hostedServerLogicResponse(store?.observed ?? portal?.observed),
  services = {},
}) {
  assertServerLogicTimeout(timeout);
  if (!record?.file) throw failure('The exported server-logic code file is missing.');
  if ((await fs.realpath(record.file)) !== record.file)
    throw failure('The exported server-logic file changed outside its imported source path.');
  if ((await fs.stat(record.file)).size > 1024 * 1024)
    throw failure('The exported server-logic code exceeds the local limit.');
  const code = await readLocalFile(record.file, {
    root: path.dirname(record.file),
    maxBytes: 1024 * 1024,
    encoding: 'utf8',
  });
  // ServerLogic/TimeoutInSeconds (default 120, at most 240) bounds the run on the platform. A local run defaults to 5 s; an
  // explicit timeout from a direct caller sets the bound up to that platform limit.
  const observedTimeout = hosted && (store?.observed ?? portal?.observed)?.serverLogicTimeout;
  const seconds = Math.min(
    Number(settingOf(portal, 'ServerLogic/TimeoutInSeconds')) || 120,
    observedTimeout?.seconds ?? 240,
    240,
  );
  const flowTimedOut = Symbol('flowTimedOut');
  const bound = Math.max(100, Math.min(timeout ?? 5000, seconds * 1000));
  // A run that throws or reaches its limit is a server-logic failure (500), never an unsupported operation (501).
  const failed = (message) => failure(message, 500, 'ServerLogicFailed');
  // The hosted source check also rejects this spelling inside a string literal. It accepts
  // named functions and arrows (sl-dec21). This is a compatibility check, not a sandbox.
  if (hosted && /\bfunction\s*\(/i.test(code)) throw failed('Use a named function or an arrow in hosted Server Logic.');
  const localLimit = `Server logic exceeded its time limit of ${bound} ms (serverLogicTimeoutMs, at most ServerLogic/TimeoutInSeconds).`;
  const timedOut = (reason = localLimit) => {
    // The hosted text names the limit of the site, not the one that ended this run.
    if (hosted) note({ code: 'SERVER_LOGIC_TIME_LIMIT', severity: 'warning', message: reason });
    return failure(
      hosted ? `Script execution timed out after ${seconds} seconds` : localLimit,
      500,
      'ServerLogicTimeout',
    );
  };
  const settings = Object.fromEntries(
    Object.entries(portal.settings ?? {}).map(([name, value]) => [name, value?.value ?? value]),
  );
  const variables = environmentVariables ?? environmentVariablePayload(store?.state ?? {});
  const context = {
    ActivityId: randomUUID(),
    Body: body,
    FunctionName: operation ?? (method === 'DELETE' ? 'del' : method.toLowerCase()),
    HttpMethod: method,
    Input: input,
    QueryParameters: query,
    ServerLogicName: record.name,
    Headers: requestHeaders,
    Url: requestUrl ?? `/_api/serverlogics/${encodeURIComponent(record.name)}`,
  };
  const note = (entry) =>
    (services.diagnostic ?? (() => {}))({
      name: record.name,
      serverLogic: record.name,
      operationId: context.ActivityId,
      ...entry,
    });
  if (settingOf(portal, 'ServerLogic/TimeoutInSeconds') != null && seconds * 1000 > bound)
    note({
      code: 'SERVER_LOGIC_TIMEOUT_LOCAL',
      severity: 'info',
      message: `ServerLogic/TimeoutInSeconds is ${seconds} s; the local run is bounded at ${bound} ms.`,
    });
  const refusedLine = deleteOperatorLine(code);
  if (refusedLine !== null) {
    const place = `${path.basename(record.file)}, line ${refusedLine}`;
    const message = `Server logic "${record.name}" uses the delete operator (${place}). A hosted site refuses such a file, so no function of it runs. Set the property to undefined, or copy the object without it.`;
    note({
      code: 'SERVER_LOGIC_DELETE_REFUSED',
      severity: 'error',
      file: record.file,
      line: refusedLine,
      message,
    });
    throw failed(message);
  }
  // Tracing: one server-logic span around the worker run (input: the function, method, body, input and query; output: the
  // raw result). No span context crosses into the Worker; its RPC requests are answered here on the main thread inside the
  // span (traces.run), so their Dataverse operations and bridges nest under it, its Logger lines are trace events on it and
  // each HttpClient request is an http-out span (tracedFetch) that forwards the trace.
  const traces = store?.traces?.enabled ? store.traces : null,
    span =
      traces?.start({
        kind: 'server-logic',
        name: 'Server logic ' + record.name,
        module: 'portal',
        operation: String(context.FunctionName).toLowerCase(),
        attributes: {
          serverLogic: record.name,
          method,
          function: context.FunctionName,
          activityId: context.ActivityId,
        },
        input: () => ({
          function: context.FunctionName,
          method,
          body: parseBody(body),
          input: parseBody(input),
          query,
        }),
      }) ?? null,
    inSpan = (fn) => (span ? traces.run(span, fn) : fn());
  const unavailable = (bridge, code) => {
    note({ code, severity: 'warning', message: `${bridge} has no local service in this host.` });
    return envelope(501, '', {}, `${bridge} is not available in this local host.`);
  };
  const bridges = {
    async customApi(message) {
      if (!services.invokeCustomApi)
        return unavailable('Dataverse.InvokeCustomApi', 'SERVER_LOGIC_CUSTOM_API_UNAVAILABLE');
      const answer = await services.invokeCustomApi({
        method: message.method,
        url: message.url,
        payload: message.payload == null || message.payload === '' ? null : parsePayload(message.payload),
        identity,
        hosted,
      });
      // The hosted text names no cause, so the cause is a finding.
      if (answer.connectorError)
        note({
          code: 'SERVER_LOGIC_CUSTOM_API_REFUSED',
          severity: 'warning',
          message: `InvokeCustomApi ${message.method} ${message.url}: ${answer.reason}`,
        });
      return answer.connectorError ?? envelope(answer.status, answer.body ?? '', answer.headers);
    },
    async flow(message) {
      if (!services.triggerFlow) return unavailable('CloudFlow.TriggerAsync', 'SERVER_LOGIC_FLOW_UNAVAILABLE');
      const payload = powerPagesFlowPayload(parsePayload(message.payload), { portal, portalId, siteUrl, identity });
      const answer = await services.triggerFlow({ flowId: canonical(message.flowId), payload, identity });
      // sl-dec21: the flow can finish even when the caller times out. Replay the
      // site's observed payload boundary after dispatch without sleeping the worker.
      if (
        observedTimeout?.flowPayloadBytes &&
        answer.status === 200 &&
        Buffer.byteLength(message.payload ?? '') >= observedTimeout.flowPayloadBytes
      )
        return flowTimedOut;
      if (hosted) return hostedFlowEnvelope(answer);
      // A flow without a Response action answers 202 Accepted with an empty Body, reported as success.
      return envelope(answer.status ?? 200, answer.status === 202 ? '' : (answer.body ?? ''), answer.headers);
    },
    async http(message) {
      // The site's domain settings apply to the original host, before any local rewrite.
      const original = hostnameOf(message.url);
      // The local response mode keeps its own status and text for a call without an answer.
      const unanswered = (reason, status, text) =>
        hosted ? hostedHttpFailure(message, reason) : httpEnvelope(status, '', {}, text);
      const refusal = serverLogicDomainRefusal(portal, original, message.method);
      if (refusal) {
        note({
          code: 'SERVER_LOGIC_HTTP_DOMAIN_BLOCKED',
          severity: 'warning',
          host: original,
          message: refusal,
        });
        return unanswered(
          `Request to URL '${message.url}' is not allowed`,
          403,
          'HTTP target domain is not allowed for server logic',
        );
      }
      // Contract: every outbound call goes through loopbackFetch; a cloud host must be rewritten to a declared local service.
      const target = rewritten(message.url, services.httpRewrites);
      if (!isLoopbackUrl(target)) {
        note({
          code: 'SERVER_LOGIC_HTTP_REFUSED',
          severity: 'warning',
          host: original,
          message: 'HttpClient target is not a declared local service; declare a connection rewrite to a loopback URL.',
        });
        return unanswered(SEND_FAILED, 502, 'HTTP target is not a declared local service');
      }
      const headers = Object.fromEntries(
        Object.entries(message.headers ?? {})
          .filter(([name]) => !/^content-?type$/i.test(name))
          .map(([name, value]) => [name, String(value)]),
      );
      if (message.contentType) headers['content-type'] = message.contentType;
      try {
        const response = await tracedFetch(traces, {
          module: 'portal',
          operation: String(message.method ?? 'GET').toLowerCase(),
          url: target,
          fetch: loopbackFetch,
          attributes: { serverLogic: record.name, client: 'HttpClient' },
          init: {
            method: message.method,
            headers,
            body: message.body ?? undefined,
            signal: AbortSignal.timeout(bound),
          },
        });
        return httpEnvelope(response.status, await response.text(), Object.fromEntries(response.headers));
      } catch (error) {
        note({
          code: 'SERVER_LOGIC_HTTP_FAILED',
          severity: 'warning',
          host: original,
          message: `The local service for the HttpClient target gave no answer: ${error.cause?.message || error.message}`,
        });
        return unanswered(SEND_FAILED, error.status ?? 500, error.message);
      }
    },
  };
  const running = new Promise((resolve, reject) => {
    const user =
      identity?.id || identity?.contactId
        ? { ...identity, contactid: identity.contactId ?? identity.id, fullname: identity.name ?? null }
        : null;
    // The worker sets this flag before it posts its result or failure. A limit timer whose callback runs while that answer
    // is still queued (the main thread was busy past the limit) leaves the call to the answer: the worker enforces the
    // limit on its own code, and terminating a worker that has answered and is ending can end Mirage in a V8 fatal error.
    const answered = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(new URL('./exported-operation-worker.mjs', import.meta.url), {
      ...workerIsolation(),
      workerData: {
        answered: answered.buffer,
        code,
        operation: context.FunctionName,
        context,
        user,
        website: { ...portal.website, Id: portal.website?.id, Name: portal.website?.name },
        settings,
        environmentVariables: variables,
        timeout: bound,
      },
      resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB, maxYoungGenerationSizeMb: 8 },
    });
    let complete = false;
    let exited = false;
    // The answer settles the call and clears its limit: the worker then ends by itself. The answered-exit guard
    // is the only terminate() after an answer, and only for a worker still alive long after it; terminating a
    // worker during its own exit can end Mirage in a V8 fatal error. An exited worker is never guarded.
    const finish = (error, value) => {
      if (complete) return;
      clearTimeout(timer);
      complete = true;
      if (!exited) timer = setTimeout(terminateWorker, ANSWERED_EXIT_GUARD_MS, worker);
      if (error) reject(error);
      else resolve(value);
    };
    const stop = (error) => {
      if (Atomics.load(answered, 0) === 1) return;
      finish(error);
      // Only the limit timers call this, for a worker still running at its limit.
      worker.terminate().catch(() => {});
    };
    const reply = (message, answer) => {
      const flags = new Int32Array(message.control);
      let bytes = Buffer.from(JSON.stringify(answer));
      if (bytes.length > message.bytes.byteLength)
        bytes = Buffer.from(JSON.stringify({ error: 'Local result exceeds the limit' }));
      new Uint8Array(message.bytes).set(bytes);
      flags[1] = bytes.length;
      Atomics.store(flags, 0, 1);
      Atomics.notify(flags, 0);
    };
    // Cold worker bootstrap is host scheduling, not exported-code execution. Keep it
    // bounded separately so a loaded machine cannot consume the VM/RPC budget first.
    let timer = setTimeout(
      () =>
        stop(
          failure(
            'Server-logic worker did not become ready before its startup limit.',
            504,
            'LocalOperationStartupTimeout',
          ),
        ),
      WORKER_STARTUP_LIMIT_MS,
    );
    worker.on('error', (error) =>
      finish(
        failed(
          error.code === 'ERR_WORKER_OUT_OF_MEMORY'
            ? `Server logic ${record.name} (${context.FunctionName}) reached its memory limit of ${WORKER_HEAP_MB} MB.`
            : error.message,
        ),
      ),
    );
    worker.on('exit', (code) => {
      exited = true;
      clearTimeout(timer);
      if (!complete) finish(failed(`Server-logic worker stopped before returning a result (${code}).`));
    });
    worker.on('message', (message) => inSpan(() => answerMessage(message)));
    const answerMessage = async (message) /* NOSONAR */ => {
      // NOSONAR: preserve state, evaluation order, and lifecycle
      if (complete) return;
      if (message.kind === 'ready') {
        clearTimeout(timer);
        timer = setTimeout(() => stop(timedOut()), bound + 300);
        return;
      }
      if (message.kind === 'result') return finish(null, message.raw);
      if (message.kind === 'failure') return finish(message.timeout ? timedOut() : failed(message.message));
      if (message.kind === 'log') {
        span?.event('trace', { message: message.message, attributes: { level: message.level ?? null } });
        return (services.log ?? (() => {}))({
          serverLogic: record.name,
          operationId: context.ActivityId,
          level: message.level,
          message: message.message,
        });
      }
      if (message.kind === 'diagnostic') {
        span?.event('diagnostic', { message: message.message, attributes: { code: message.code ?? null } });
        return note({ code: message.code, message: message.message });
      }
      if (bridges[message.kind]) {
        let answer;
        try {
          const value = await bridges[message.kind](message);
          if (value === flowTimedOut)
            return stop(timedOut('The payload of TriggerAsync reached observed.serverLogicTimeout.flowPayloadBytes.'));
          answer = { value };
        } catch (error) {
          answer = { value: envelope(error.status ?? 500, '', {}, error.message) };
        }
        return reply(message, answer);
      }
      if (!['query', 'get', 'create', 'update', 'delete'].includes(message.kind)) return;
      let answer;
      try {
        const supplied = new URLSearchParams(String(message.options ?? '').replace(/^\?/, ''));
        // A keyed read takes projections only. Collection options must never replace the addressed row.
        const params = new URLSearchParams(
          Object.fromEntries(
            [...supplied].filter(
              ([key]) => message.kind !== 'get' || key === '$select' || key === '$expand' || key.startsWith('@'),
            ),
          ),
        );
        if (message.kind === 'query') prepareConnectorQuery(message, params);
        const parentError = serverLogicParentODataError(store, identity, message, params);
        if (parentError) return reply(message, { value: parentError });
        let data,
          status = 200;
        const options = { dialect: 'dataverse', includeKeys: hosted };
        const xml = serverLogicFetchXml(message, params, store);
        if (message.kind === 'query') {
          if (hosted && xml) {
            data = store.fetchXml(xml, identity, {
              ...options,
              profile: 'webapi',
              returnTotal: params.get('$count') === 'true',
            });
          } else data = store.query(message.entitySet, params, identity, undefined, options);
        } else if (message.kind === 'get') {
          const row = store.get(message.entitySet, message.id, identity);
          if (row && params.size) {
            data = store.query(message.entitySet, params, identity, undefined, { ...options, id: message.id }).value[0];
          } else data = row;
        } else {
          if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method))
            throw failure('Local server-logic mutations require a verified write request.', 403, 'Forbidden');
          let payload;
          if (message.kind !== 'delete') {
            payload = parseExactJson(message.payload);
            if (!payload || typeof payload !== 'object' || Array.isArray(payload))
              throw failure('The Dataverse payload must be a JSON object.', 400, 'InvalidRequest');
          }
          // The one portal write path (form-service.mjs portalRecordWrites): table permissions, the record pipeline and, under
          // enhanced authorization, the visitor's mapped user and column security.
          const writes = portalRecordWrites(store),
            write = (fn) => store.transact(fn, { incremental: true });
          if (message.kind === 'create') {
            data = await write(() => writes.create(message.entitySet, payload, identity));
            // A successful write does not grant read access to secured defaults
            // or values added by plug-ins. Project the connector response too.
            const logical = store.resolveMapping(message.entitySet).logicalName;
            data = store.portalAuthorization?.maskRow?.(identity, logical, data, { portalRequest: true }) ?? data;
            status = 201;
          }
          if (message.kind === 'update') {
            await write(() => writes.update(message.entitySet, message.id, payload, identity));
            status = 204;
          }
          if (message.kind === 'delete') {
            await write(() => writes.remove(message.entitySet, message.id, identity));
            status = 204;
          }
        }
        if (message.kind === 'query' || message.kind === 'get') {
          if (!data && hosted) return reply(message, { value: hostedMissingRow(message) });
          if (hosted) {
            const read = hostedServerLogicRead({ store, message, params, data, siteUrl });
            answer = { value: envelope(200, read.body, read.headers) };
          } else answer = { value: envelope(data ? 200 : 404, data === undefined ? '' : stringifyExactJson(data)) };
        } else {
          const id = message.kind === 'create' ? data?.[store.resolveMapping(message.entitySet).idColumn] : message.id;
          const headers = serverLogicWriteHeaders(message, id, siteUrl, hosted);
          answer = { value: envelope(hosted ? 204 : status, hosted ? '' : data, headers) };
        }
      } catch (error) {
        // A failed hosted read has neither a body nor headers (recorded, two runs). For a failed write that is not recorded.
        const recorded = hosted ? error.details?.connectorError : null;
        answer = {
          value: recorded ?? {
            StatusCode: error.status ?? 500,
            Body: hosted ? null : '{}',
            IsSuccessStatusCode: false,
            ReasonPhrase: error.message,
            ServerError: true,
            ServerErrorMessage: error.message,
            Headers: hosted ? null : {},
          },
        };
      }
      reply(message, answer);
    };
  });
  if (!span) return running;
  return running.then(
    (value) => {
      span.output(() => parseBody(value));
      span.end();
      return value;
    },
    (error) => {
      span.fail(error);
      throw error;
    },
  );
}

/**
 * Dataverse.InvokeCustomApi(httpMethod, url, payload) through the organization:
 * `url` is an unbound `name`, or `set(id)/Microsoft.Dynamics.CRM.name` / `set/Microsoft.Dynamics.CRM.name` for bound
 * operations; a function takes inline literal parameters, `name(P1='text',P2=5)`. The operation runs through the
 * organization's operation registry as `principal` (a systemuserid, or a function answering one: the host passes the portal
 * application user, never SYSTEM). A bound row must be readable by the portal `identity` under its table permissions
 * (store.allowed). Answers { status, body, headers } and never throws for a Dataverse error.
 * ponytail: inline literal function parameters only (no @alias parameters).
 */
export function organizationCustomApi(organization, { principal, origin = 'http://localhost' } = {}) {
  return async ({ method, url, payload, identity, hosted = false }) =>
    invokeOrganizationOperation(organization, {
      hosted,
      method,
      url,
      payload,
      identity,
      principal: typeof principal === 'function' ? await principal() : principal,
      origin,
    });
}

// A comma separates parameters only outside quoted literals. A doubled quote toggles twice, so it stays inside.
function splitFunctionParameters(text) {
  const parts = [];
  let start = 0,
    quoted = false;
  for (let index = 0; index < text.length; index++) {
    if (text[index] === "'") quoted = !quoted;
    else if (text[index] === ',' && !quoted) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

// Hosted unbound action response (sl-dec21). Keep the organization's own request IDs and local limits.
function hostedActionHeaders(organization, principal, requestId) {
  const { expires, 'cache-control': cache, ...headers } = baseHeaders(requestId);
  return {
    ...headers,
    ...organization.limits?.headers(principal),
    Vary: 'Accept-Encoding',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': cache,
    'Content-Type': 'application/json; odata.metadata=minimal',
    Allow: 'OPTIONS, GET, HEAD, POST',
    Expires: expires,
  };
}

/* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ async function invokeOrganizationOperation(
  organization,
  { method, url, payload, identity, principal, origin, hosted },
) {
  const verb = String(method ?? '').toUpperCase();
  const path = String(url ?? '')
    .replace(/^\/+/, '')
    .replace(/^api\/data\/v\d+(?:\.\d+)?\//i, '');
  const match =
    /^(?:([A-Za-z_]\w*)(?:\(([^)]*)\))?\/)?(?:Microsoft\.Dynamics\.CRM\.)?([A-Za-z_]\w*)(?:\((.*)\))?$/.exec(path);
  const error = (status, message) => ({ status, body: { error: { code: '0x80060888', message } }, headers: {} });
  // The hosted envelope of a refusal, with the local reason beside it.
  const refused = (status, reason, table) =>
    hosted ? { connectorError: hostedCustomApiFailure(status, verb, url, table), reason } : error(status, reason);
  if (!match || !['GET', 'POST'].includes(verb))
    return error(404, `No HTTP resource was found that matches the request URI '${url}'.`);
  const [, set, key, name, inline] = match;
  const params = {};
  for (const part of splitFunctionParameters(String(inline ?? ''))
    .map((item) => item.trim())
    .filter(Boolean)) {
    const pair = /^([A-Za-z_]\w*)=(?:'((?:[^']|'')*)'|(-?\d+(?:\.\d+)?)|(true|false|null))$/.exec(part); // NOSONAR: preserve the exact grammar and captured values
    if (!pair) return error(400, `The function parameter '${part}' is not a literal parameter.`);
    params[pair[1]] =
      pair[2] !== undefined
        ? pair[2].replaceAll("''", "'")
        : pair[3] !== undefined // NOSONAR: preserve lazy branch evaluation and coercion
          ? Number(pair[3])
          : pair[4] === 'null' // NOSONAR: preserve lazy branch evaluation and coercion
            ? null
            : pair[4] === 'true';
  }
  const store = organization.store;
  let mapping = null,
    target = null;
  if (set) {
    try {
      mapping = store.resolveMapping(set);
    } catch {
      return error(404, `Resource not found for the segment '${set}'.`);
    }
    const id = key == null ? null : String(key).replace(/^'|'$/g, '');
    target = {
      mapping,
      id,
      row: id
        ? (store.tableRows(mapping.logicalName).find((row) => canonical(row[mapping.idColumn]) === canonical(id)) ??
          null)
        : null,
    };
    if (id && !target.row) return refused(404, `${mapping.logicalName} With Id = ${id} Does Not Exist`);
    // On the demo a bound POST with no create grant is refused before dispatch. Keep the row read gate too.
    if (
      hosted &&
      target.row &&
      verb === 'POST' &&
      !identity?.admin &&
      store.state.settings.permissionMode !== 'permissive' &&
      !store.rules(mapping.logicalName, 'create', identity).length
    ) {
      return refused(
        403,
        `The current portal user has no create permission for ${mapping.logicalName}.`,
        mapping.logicalName,
      );
    }
    if (target.row && !store.allowed(mapping.logicalName, 'read', target.row, identity ?? {}))
      return {
        status: 403,
        body: {
          error: { code: 'Forbidden', message: `The current portal user cannot read ${mapping.logicalName} ${id}.` },
        },
        headers: {},
      };
  }
  const binding = !set ? 'unbound' : key == null ? 'collection' : 'entity'; // NOSONAR: preserve lazy branch evaluation and coercion
  const operation = organization.registry.find({
    name,
    kind: verb === 'GET' ? 'function' : 'action',
    binding,
    entity: mapping?.logicalName,
  });
  if (!operation) {
    const reason = `Resource not found for the segment '${name}'.`;
    return hosted && !set ? refused(400, reason) : error(404, reason);
  }
  // The observed portal fails a collection-bound action before it can return outputs.
  if (
    hosted &&
    binding === 'collection' &&
    verb === 'POST' &&
    store.observed?.serverLogicCollectionActionErrors?.includes(name.toLowerCase())
  )
    return refused(500, `observed.serverLogicCollectionActionErrors lists ${name}.`);
  try {
    // The Web API operation call (dataverse-api.mjs runOperation) for the principal's systemuser row.
    const user = store.tableRows('systemuser').find((row) => canonical(row.systemuserid) === canonical(principal));
    const principalContext = organizationPrincipalContext(store, user);
    const hostedAction = hosted && !set && verb === 'POST';
    const version = hostedAction ? 'v9.1' : 'v9.2';
    const c = {
      method: verb,
      url: new URL(path, `${origin}/api/data/${version}/`),
      route: { version },
      params,
      body: verb === 'POST' ? (payload ?? {}) : undefined,
      user: principalContext.user,
      caller: principalContext.caller,
      identity: principalContext.identity,
      // This portal bridge supplies the visitor independently of the Dataverse principal and operation inputs.
      portalContactId:
        identity && !identity.admin && !identity.dataverse ? canonical(identity.contactId ?? identity.id) : null,
      origin,
      version,
      target,
      prefer: {},
      headers: {},
      requestId: randomUUID(),
      api: organization.api,
    };
    const answer = await operation.handle(c);
    if (answer?.unwritable) throw answer.unwritable;
    const status = answer?.status ?? 200;
    const defaults = hostedAction && status === 200 ? hostedActionHeaders(organization, principal, c.requestId) : {};
    return { status, body: answer?.body ?? '', headers: { ...defaults, ...answer?.headers } };
  } catch (cause) {
    return {
      status: cause.status ?? 500,
      body: { error: { code: cause.innerCode ?? cause.code ?? '0x80040216', message: cause.message } },
      headers: {},
    };
  }
}

/**
 * Read only workflow JSON paired with its exported WorkflowId in selected layers. The Workflows folder matches without case,
 * in a directory or a Solution ZIP layer (solutionLayerFiles); a file above 1 MiB or an unreadable layer is skipped.
 */
function importYamlWorkflows(layer, result, limit) {
  if (layer.format !== 'yaml') return;
  for (const [id, entry] of modernFlowWorkflows(layer.files ?? [], (file) => {
    try {
      return readLocalFileSync(file.path, { root: layer.dir, maxBytes: limit, encoding: 'utf8' });
    } catch {
      return null;
    }
  }))
    result.set(id, entry);
}

function workflowEntries(layer) {
  try {
    return processFiles(layer);
  } catch {
    return null;
  }
}

function importWorkflowEntry(layer, entry, byName, result, limit) {
  const name = entry.name.slice(entry.name.indexOf('/') + 1);
  if (!/\.json\.data\.xml$/i.test(name)) return;
  const pair = [entry, byName.get(name.replace(/\.data\.xml$/i, '').toLowerCase())];
  const files = pair.map((file) => file && path.join(layer.dir, ...(file.source ?? file.name).split('/')));
  const contained = pair.map((file) => {
    try {
      return file ? file.read(limit).toString('utf8') : null;
    } catch {
      return null;
    }
  });
  if (contained.includes(null)) return;
  // A file that does not parse stops the import; the parser's message alone does not say which file it read.
  const parsed = (parse, index, format) => {
    const text = savedText(contained[index], files[index]);
    try {
      return parse(text);
    } catch (error) {
      throw new Error(`Flow definition ${files[index]} is not valid ${format}: ${error.message}`, { cause: error });
    }
  };
  const xml = parsed(parseSolutionXml, 0, 'XML');
  const id = canonical(xml.attrs.WorkflowId ?? descendants(xml, 'Workflow')[0]?.attrs.WorkflowId);
  if (!/^[0-9a-f-]{36}$/.test(id)) return;
  const node = descendants(xml, 'Workflow')[0] ?? xml,
    state =
      childText(node, 'StateCode') ??
      childText(node, 'statecode') ??
      node.attrs.StateCode ??
      node.attrs.statecode ??
      null;
  const active = state === null ? null : ['1', 'activated'].includes(String(state).toLowerCase());
  result.set(id, {
    file: files[1],
    name: xml.attrs.Name ?? node.attrs.Name ?? null,
    active,
    activation: { sourceValue: state, sourceFile: files[0] },
    definition: parsed(parseExactJson, 1, 'JSON'),
  });
}

export async function importOperationWorkflows(layers = []) {
  const result = new Map(),
    limit = 1024 * 1024;
  for (const layer of layers) {
    if (!layer.dir) continue;
    // A YAML repository layer: its modernflows/ cloud flows normalise into the same entries (flow-yaml.mjs); a file that does
    // not parse is reported by its inventory record (MODERNFLOW_YAML_INVALID).
    importYamlWorkflows(layer, result, limit);
    const entries = workflowEntries(layer);
    if (!entries) continue;
    const byName = new Map(entries.map((file) => [file.name.slice(file.name.indexOf('/') + 1).toLowerCase(), file]));
    for (const entry of entries) importWorkflowEntry(layer, entry, byName, result, limit);
  }
  return result;
}

/** Deliberately small declarative interpreter. Unknown actions are rejected before any work.
 * `serviceProfile` (pack flowIdentities[processId]) overrides a connection principal; `connectors` routes connector actions.
 * Synchronous while every provider answers synchronously, otherwise a Promise: always await it.
 * With the organization's run store (flow-runs.mjs flowRunsOf) the request is a tracked flowrun; a run that waits before its
 * Response answers 202 { runId, status: 'Waiting' }, and resumes through /_sim/api/flow-waits or its wait timer.
 * `onRun(runId)` receives a tracked run's id once it starts. With `responseClosed` the caller does not wait for the Response
 * (a Power Pages request without an eventData string, hosted session F8): the run runs and its Response action fails.
 * `observed` (the site's observations): powerPagesFlowTriggerSchema "not-enforced", the default, runs a Power Pages trigger
 * with input its declared schema refuses, as hosted session F8 recorded; "enforced" refuses it (flow-runtime
 * validateTriggerInput). */
export function runExportedCloudFlow({
  record,
  workflows,
  input,
  store,
  serviceProfile,
  steps,
  diagnostic,
  connectors,
  context,
  observed = null,
  onRun = null,
  responseClosed = false,
}) {
  const workflow = workflows.get(canonical(record.processId));
  if (!workflow) throw failure('This cloud flow has no JSON definition in the selected solution sources.');
  const definition = workflow.definition.properties?.definition ?? workflow.definition.definition;
  const runs = flowRunsOf(store);
  const started = {
    ...context,
    powerPagesTriggerSchema: observedValue(observed, 'powerPagesFlowTriggerSchema'),
  };
  const args = {
    definition,
    input,
    store,
    serviceProfile,
    steps,
    diagnostic,
    connectors,
    connectionReferences: workflow.definition.properties?.connectionReferences,
    context: responseClosed && !runs ? { ...started, responseClosed: () => true } : started,
  };
  const portalAnswer = (answer) => {
    if (answer?.status === 'Skipped') return { status: 202, body: { status: 'Skipped', reason: answer.reason } };
    // An explicitly undefined body renders zero bytes through the portal JSON helper. A run that ended Succeeded without
    // answering the Response it has (Terminate) is marked unanswered.
    if (answer?.status === 'Succeeded')
      return { status: 202, body: undefined, ...(answer.unanswered ? { unanswered: true } : {}) };
    if (answer?.status === 'Cancelled')
      throw failure('The flow run was cancelled before it answered with a Response.', 409, 'FlowRunCancelled');
    return answer;
  };
  // The flow-run span nests under the portal request's current span (trace-store.mjs AsyncLocalStorage).
  if (!runs) {
    const answer = traceFlowRun(
      store,
      { processId: record.processId, name: record.name ?? workflow.name ?? null, trigger: 'PowerPages', input },
      () => executeFlowDefinition({ ...args, context: { ...args.context, commit: flowCommit(store) } }),
    );
    return typeof answer?.then === 'function' ? answer.then(portalAnswer) : portalAnswer(answer);
  }
  // A waiting run holds the portal request only when the workflow has a Response action. Otherwise the caller receives
  // 202 while the run stays scheduled. The flowrun triggertype text is a guess.
  return runTrackedFlow({
    runs,
    processId: record.processId,
    name: record.name ?? workflow.name ?? null,
    trigger: 'PowerPages',
    ...args,
    onRun: (runId) => {
      if (responseClosed) runs.closeResponse?.(runId);
      onRun?.(runId);
    },
  }).then((answer) => {
    if (answer?.status !== 'Waiting') return portalAnswer(answer);
    if (answer.response) return answer.response;
    const { runId } = answer;
    return { status: 202, body: { runId, status: 'Waiting' }, ...(workflowAnswers(workflow) ? { held: runId } : {}) };
  });
}

// Power Automate "Limits of automated, scheduled, and instant flows": an inbound request (an instant flow's trigger) has
// 120 seconds, and a flow with a response action returns its response within that limit.
const FLOW_RESPONSE_TIMEOUT_MS = 120_000;

/**
 * The answer of a flow request whose run waited before its Response (runExportedCloudFlow marks it held, and so does the
 * route of an HTTP Request trigger, sim-flow-routes.mjs): the
 * request waits, on the runtime clock, for the resumed run's Response or end, up to FLOW_RESPONSE_TIMEOUT_MS after
 * `requestedAt` (the request's arrival on the store clock; default now). Call it outside the store transaction, since the
 * resume writes. A run still waiting then answers 504 ResponseTimeout (the Power Pages route answers 400 BadGateway) and keeps
 * running, and its Response action then fails (hosted session F8, delay group: the run ends Failed). Without the host's run
 * store, the 202 Waiting answer stands.
 */
export async function awaitPortalFlowResponse(store, answer, { requestedAt = null } = {}) {
  const runs = flowRunsOf(store);
  if (!answer?.held || typeof runs?.awaitResponse !== 'function') return answer;
  const { held, ...waiting } = answer;
  const elapsed = requestedAt == null ? 0 : Math.max(0, +store.clock.now() - requestedAt);
  const later = await runs.awaitResponse(held, Math.max(0, FLOW_RESPONSE_TIMEOUT_MS - elapsed));
  if (later?.status === 'TimedOut')
    throw failure(
      'The flow did not answer its Response within 120 seconds; the run continues.',
      504,
      'ResponseTimeout',
    );
  if (later?.status === 'Waiting') return later.response ?? waiting;
  if (later?.status === 'Failed' && !later.body)
    throw failure('The flow run failed before it answered with a Response.', 502, 'FlowRunFailed');
  if (later?.status === 'Cancelled')
    throw failure('The flow run was cancelled before it answered with a Response.', 409, 'FlowRunCancelled');
  if (later?.status === 'Skipped') return { status: 202, body: { status: 'Skipped', reason: later.reason } };
  if (later?.status === 'Succeeded')
    return { status: 202, body: undefined, ...(later.unanswered ? { unanswered: true } : {}) };
  return later;
}
