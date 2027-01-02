// /_sim/api flow run administration: run history, waits and the answer to a wait (an approval response, the end of a
// delay or webhook wait). The answer schedules the host's resumeRun(runId, outcome) on the run store's scheduler.
// Run payloads come from the run store views: no trigger input and no secure outputs (they are never journalled). Every
// body still passes redactSecrets, because ordinary connector outputs (response headers, echoed tokens) are journalled; only the
// answer of a callback URL is the flow's own, unchanged.
// It also starts runs on demand (POST /flow-runs, POST /flow-triggers/<flowId> for an HTTP Request trigger) and lists the
// trigger hosts (GET /flow-triggers, flow-triggers.mjs). It serves the callback URL of an HTTP Request trigger
// (POST /flow-triggers/<flowId>/callback-url answers it; any method on /flow-triggers/<flowId>/triggers/<name>/paths/invoke
// runs the flow when its sig is valid, else 401) and the OAuth sign-in of a project connection
// (GET /connections lists them, POST /connections/<id>/authorize, GET /connections/<id>/authorization). Every other POST needs the simulator CSRF token;
// the callback URL is authorised by its signature instead.
// Mounted by the host: `const flowRoutes = createFlowRoutes({ api, csrf, resumeRun })`, then
// `if (await flowRoutes(req, res, url)) return;` before the generic runtime admin router.
import { answerCode } from './admin-api.mjs';
import { sameToken } from './admin-origin.mjs';
import { redactSecrets } from './sim-messaging-routes.mjs';
import {
  answersWithResponse,
  flowTriggerCallers,
  inspectFlowTrigger,
  runTrackedFlow,
  triggerPrincipal,
  validateTriggerInput,
} from './flow-runtime.mjs';
import { awaitPortalFlowResponse } from './exported-operations.mjs';
import { checkTriggerCaller, openToAnyone } from './flow-trigger-callers.mjs';
import { flowTriggersOf, flowCallbackUrl, verifyFlowCallback } from './flow-triggers.mjs';
import { runOwned } from './dataverse-transaction-context.mjs';
import { isExactNumeric, parseExactJson, stringifyExactJson } from './exact-numeric.mjs';
import { decodeContent, isContentObject, responseContentType } from './http-content.mjs';
import { recordHttpError, statusFromHttp } from './trace-store.mjs';
import { setTraceHeaders } from './trace-hosts.mjs';
import { requestChunks } from './http-body.mjs';

const MAX_BODY = 64 * 1024;
const PREFIX = /^\/(?:_sim|__sim)\/api(?=\/|$)/;
/** The /_sim/api prefixes this router answers (status `routes`). */
export const routes = Object.freeze(['/flow-runs', '/flow-waits', '/flow-triggers', '/connections']);
const failure = (status, code, message) => Object.assign(new Error(message), { status, code });
// A reset or a preset removes a run while a request goes on: there is then no run to answer with.
function recordedRun(runs, runId, moment) {
  const run = runs.get(runId);
  if (run) return run;
  const message = `A reset or a preset removed the flow run ${moment}.`;
  throw Object.assign(failure(404, 'FlowRunNotFound', message), { runId });
}

// The approval block of an approval wait, read from the approvals provider at each answer so a response shows at once.
// Only presentation fields leave here: connection references, tokens, details and connector payloads never do. A secure
// wait keeps the response comments back. A wait whose approval no longer exists is listed without the block.
const DEFAULT_OPTIONS = ['Approve', 'Reject'];
const CUSTOM_TYPES = new Set(['Custom', 'CustomAwaitAll']);
const ALL_TYPES = new Set(['AwaitAll', 'CustomAwaitAll']);
function responseView(response, secure) {
  const responder = response.responder ?? {};
  return {
    responder: responder.displayName ?? responder.email ?? responder.id ?? null,
    response: response.approverResponse,
    ...(secure || response.comments == null ? {} : { comments: response.comments }),
    at: response.responseDate,
  };
}
function approvalBlock(approval, secure) {
  const assignees = [...(approval.assignedTo ?? [])],
    answered = approval.answeredBy ?? [];
  return {
    type: approval.type,
    title: approval.title,
    options: CUSTOM_TYPES.has(approval.type) ? [...(approval.options ?? [])] : [...DEFAULT_OPTIONS],
    assignees,
    responses: (approval.responses ?? []).map((response) => responseView(response, secure)),
    awaiting: assignees.filter((name) => !answered.includes(name)),
    requireAll: ALL_TYPES.has(approval.type),
  };
}
function withApprovalBlocks(waits, approvals) {
  return waits.map((wait) => {
    const approval = wait.kind === 'approval' ? approvals?.get(wait.id) : null;
    return approval ? { ...wait, approval: approvalBlock(approval, wait.secure === true) } : wait;
  });
}

function send(res, status, value, headers = {}) {
  res.writeHead(status, { ...headers, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(stringifyExactJson(redactSecrets(value)));
}
// The answer of a flow's Response action: its status, its content type and x-* headers, and its body as the flow set it (text as
// it is, a content object as its bytes, anything else as JSON). Only those headers reach the simulator origin (never x-sim*, the
// root's x-trace-id, cookies, redirects or a content policy), and the policy set here keeps a page the flow answers from
// running script on that origin; a browser runs nothing from JSON, which needs none. Text without a content type is text/plain,
// whatever it looks like; an answer without a body, or with null, is empty and names no type of its own.
const FORWARDED = /^(?:content-type|x-.*)$/i,
  RESERVED = /^x-(?:sim|trace-id$)/i,
  // One media type only: a browser takes the last type of a list.
  JSON_TYPE = /^application\/(?:[\w.-]+\+)?json(?: *;[^,]*)?$/i;
function flowAnswer(response) {
  const headers = {};
  for (const [name, value] of Object.entries(response.headers ?? {}))
    if (FORWARDED.test(name) && !RESERVED.test(name)) headers[name.toLowerCase()] = value;
  const value = response.body ?? null,
    content = isContentObject(value) ? decodeContent(value) : null;
  let bytes = value ?? undefined;
  if (content) bytes = content.bytes;
  else if (value !== null && typeof value !== 'string') bytes = stringifyExactJson(value);
  const type = headers['content-type'] || responseContentType(value, content);
  return {
    headers: {
      ...headers,
      ...(type ? { 'content-type': type } : {}),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...(JSON_TYPE.test(type ?? '') ? {} : { 'content-security-policy': 'sandbox' }),
    },
    bytes,
  };
}
function sendFlowAnswer(res, response) {
  const { headers, bytes } = flowAnswer(response),
    empty = [204, 205].includes(response.status);
  if (empty) delete headers['content-type'];
  res.writeHead(response.status, headers);
  res.end(empty ? undefined : bytes);
}
async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of requestChunks(req)) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_BODY) throw failure(413, 'PayloadTooLarge', 'The request body is too large.');
    chunks.push(bytes);
  }
  if (!size) return {};
  let value;
  try {
    value = parseExactJson(Buffer.concat(chunks, size).toString('utf8'));
  } catch {
    throw failure(400, 'InvalidRequest', 'The request body must be JSON.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || isExactNumeric(value))
    throw failure(400, 'InvalidRequest', 'The request body must be a JSON object.');
  return value;
}
// One on-demand tracked run of a flow whose local choice is its exported definition. kinds: the trigger kinds accepted.
async function startRun(api, processId, input, { kinds, trigger }) {
  const runs = api.flowRuns,
    flow = typeof runs.flowOf === 'function' ? runs.flowOf(processId) : null;
  if (!flow?.definition) throw failure(404, 'FlowNotFound', 'No exported cloud flow has this id.');
  if (flow.mode !== 'exported')
    throw failure(
      409,
      'FlowNotExecutable',
      `The flow's local choice is ${flow.mode}; choose its exported definition to start it.`,
    );
  const inspected = inspectFlowTrigger(flow.definition, { connectors: flow.connectors });
  if (!inspected.supported || !kinds.includes(inspected.kind))
    throw failure(
      400,
      'FlowTriggerUnsupported',
      `This route starts ${kinds.join(', ')} flows; this flow's trigger is ${inspected.kind}${inspected.supported ? '' : ' (' + inspected.errors.join(' ') + ')'}.`,
    );
  if (!input || typeof input !== 'object' || Array.isArray(input) || isExactNumeric(input))
    throw failure(400, 'InvalidRequest', 'The flow input must be a JSON object.');
  const store = api.store,
    transact = (fn) => store.transact(fn, { cloneResult: false, tracked: true });
  let runId = null;
  const result = await runTrackedFlow({
    runs,
    processId,
    name: flow.name ?? null,
    trigger,
    definition: flow.definition,
    input,
    store,
    onRun: (id) => {
      runId = id;
    },
    serviceProfile:
      flow.serviceProfile ?? triggerPrincipal(flow.connectors, flow.definition, flow.connectionReferences),
    steps: flow.steps,
    connectors: flow.connectors,
    connectionReferences: flow.connectionReferences,
    secrets: flow.secrets,
    context: { background: true },
    diagnostic: api.diagnostic ?? (() => {}),
    // Each action takes the change slot for its own commit.
    commit: (fn) => (typeof api.change === 'function' ? api.change(() => runOwned(() => transact(fn))) : transact(fn)),
  }).catch((error) => {
    throw Object.assign(error, { runId });
  });
  // The run's Response: the answer itself, or the one a run produced before it started waiting (result.response).
  const response = Number.isInteger(result?.status) ? result : (result?.response ?? null);
  return { result, response, runId: result?.runId ?? runId, kind: inspected.kind };
}
// Whether the callback URL of a trigger is signed. One that takes named callers is not (recorded 2026-12-23), except in a runtime
// that issues no tokens: it cannot check the caller, so its URL stays a secret.
const signedUrl = (api, callers) => openToAnyone(callers) || !api.flowCaller;
// The answer of an HTTP Request trigger: { response } is the flow's Response, also when the run waited before it. The request
// stays open until then, at most 120 seconds from its arrival; a flow without a Response answers at once
// (https://learn.microsoft.com/azure/connectors/connectors-native-reqres).
async function startHttpRun(api, processId, input) {
  const requestedAt = +api.store.clock.now(),
    started = await startRun(api, processId, input, { kinds: ['http'], trigger: 'Http' }),
    { result, response, runId } = started,
    { definition } = api.flowRuns.flowOf(processId) ?? {};
  if (response || result?.status !== 'Waiting' || !answersWithResponse(definition?.actions)) return started;
  const later = await awaitPortalFlowResponse(api.store, { held: runId, result }, { requestedAt }).catch((error) => {
    throw Object.assign(error, { runId });
  });
  // Without a body it is no Response: the run ended without one.
  if (later.body !== undefined) return { ...started, response: later };
  return { ...started, result: later.result ?? { status: 'Succeeded' } };
}
const segment = (value) => {
  try {
    return decodeURIComponent(value);
  } catch {
    throw failure(400, 'InvalidRequest', 'Invalid identifier encoding.');
  }
};

// The span error of an answer of 400 or more: its { error: { code, message } } envelope, else the status.
const answerError = (value, status) => ({
  code: typeof value?.error?.code === 'string' ? value.error.code : 'Http' + status,
  message: typeof value?.error?.message === 'string' ? value.error.message : `The flow answered status ${status}.`,
});
// The http root of a run-starting request (D-R3-28): an HTTP Request trigger's route or callback URL, or an on-demand
// POST /flow-runs. It joins the caller's trace (X-Trace-Id, X-Sim-Parent-Trace), names the serving host, and its actor is the
// simulator administrator (CSRF-authorised routes) or an anonymous caller (a callback URL); the flow-run is its child.
function flowRoot(traces, req, url, { origin, route }) {
  const where = typeof origin === 'function' ? origin() : origin,
    called = route === 'flow-callback';
  return traces.start({
    kind: 'http',
    name: `${req.method} ${url.pathname}`,
    module: 'flows',
    operation: req.method,
    actor: called ? { kind: 'anonymous', id: null, name: 'caller' } : { kind: 'system', id: null, name: 'simulator' },
    session: { visitorId: null, sessionKey: null },
    origin: { host: where?.host ?? 'sim', portal: where?.portal ?? null, preset: where?.preset ?? null },
    attributes: { route, method: req.method, ...(called && url.searchParams.has('sig') ? { signed: true } : {}) },
    ...traces.fromHeaders(req.headers),
  });
}

// A run an administrator starts answers a missing grant of the flow's identity as the 403 of the refused call. A caller of
// the callback URL gets the failure of the run.
const DENIED = 'LocalBackendPermissionDenied';
const startError = (error, route) =>
  route !== 'flow-callback' && error.failedAction?.code === DENIED
    ? Object.assign(failure(403, DENIED, error.message), { runId: error.runId, failedAction: error.failedAction })
    : error;

/** createFlowRoutes({ api, csrf, resumeRun, origin }) -> (req, res, url) => Promise<boolean>. api.flowRuns is the run store
 * (flow-runs.mjs); api.providers.connectors.approvals answers approval responses. origin: the serving host's
 * { host, portal, preset } (or a function answering it) for the http roots of run-starting requests; default host 'sim'. */
/* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ export function createFlowRoutes({
  api,
  csrf,
  resumeRun = api?.resumeRun ?? null,
  origin = null,
}) {
  return async (req, res, url) /* NOSONAR */ => {
    // NOSONAR: preserve state, evaluation order, and lifecycle
    const prefix = PREFIX.exec(url.pathname);
    if (!prefix) return false;
    const relative = url.pathname.slice(prefix[0].length);
    const runsRoute = /^\/flow-runs(?:\/([^/]+))?$/.exec(relative),
      waitsRoute = /^\/flow-waits(?:\/([^/]+))?$/.exec(relative);
    const triggersRoute = /^\/flow-triggers(?:\/([^/]+))?$/.exec(relative);
    const invokeRoute = /^\/flow-triggers\/([^/]+)\/triggers\/([^/]+)\/paths\/invoke$/.exec(relative),
      callbackRoute = /^\/flow-triggers\/([^/]+)\/callback-url$/.exec(relative);
    const connectionRoute = /^\/connections(?:\/([^/]+)\/(authorize|authorization))?$/.exec(relative);
    if (!runsRoute && !waitsRoute && !triggersRoute && !invokeRoute && !callbackRoute && !connectionRoute) return false;
    // Run-starting requests open an http root (flowRoot); every other route is administration and opens none.
    const route = invokeRoute
        ? 'flow-callback'
        : req.method === 'POST' && triggersRoute?.[1] // NOSONAR: preserve lazy branch evaluation and coercion
          ? 'flow-trigger'
          : req.method === 'POST' && runsRoute && !runsRoute[1] // NOSONAR: preserve lazy branch evaluation and coercion
            ? 'flow-run'
            : null,
      traces = route && api?.store?.traces?.enabled ? api.store.traces : null,
      span = traces ? flowRoot(traces, req, url, { origin, route }) : null;
    if (span) {
      setTraceHeaders(res, span);
      res.on('close', () => {
        const status = res.writableFinished ? res.statusCode : 499;
        span.end({ status: statusFromHttp(status), attributes: { statusCode: status } });
      });
    }
    // Every answer of 400 or more records its error code and message on the root (D-R3-4).
    const failed = (status, value) => {
      if (span && status >= 400) recordHttpError(span, status, answerError(value, status));
    };
    const reply = (status, value, headers) => {
      failed(status, value);
      send(res, status, value, headers);
    };
    // The caller of the callback URL gets what the flow answered; the administrator's route masks credentials, as every
    // other body here.
    const replyFlow = (response) => {
      failed(response.status, response.body);
      sendFlowAnswer(
        res,
        route === 'flow-callback' ? response : { ...response, body: redactSecrets(response.body ?? null) },
      );
    };
    const serve = async () /* NOSONAR */ => {
      // NOSONAR: preserve state, evaluation order, and lifecycle
      try {
        // The callback URL of an HTTP Request trigger: its signature, or the token of its caller, authorises the call (no CSRF
        // token), its method and schema are the trigger's (https://learn.microsoft.com/azure/connectors/connectors-native-reqres).
        // The native status code of a wrong method (405) is a guess.
        if (invokeRoute) {
          const runs = api?.flowRuns;
          if (!runs) throw failure(501, 'FlowRunsNotConfigured', 'This runtime has no flow run store.');
          const processId = segment(invokeRoute[1]),
            triggerName = segment(invokeRoute[2]),
            flow = runs.flowOf?.(processId);
          const name = flow?.definition ? Object.keys(flow.definition.triggers ?? {})[0] : null;
          const inspected =
            flow?.definition && name === triggerName
              ? inspectFlowTrigger(flow.definition, { connectors: flow.connectors })
              : null;
          if (inspected?.kind !== 'http')
            throw failure(
              401,
              'DirectApiInvalidAuthorizationSignature',
              'The callback URL signature is not valid for this flow trigger.',
            );
          const signature = await verifyFlowCallback({
            store: api.store,
            vault: runs.vault,
            processId,
            triggerName,
            query: url.searchParams,
          });
          const { authorization } = req.headers;
          if (
            !(await checkTriggerCaller(flowTriggerCallers(flow.definition, api.store), api.flowCaller, {
              authorization,
              signature,
            }))
          )
            api.diagnostic?.({
              code: 'FLOW_TRIGGER_CALLER_UNCHECKED',
              severity: 'info',
              processId,
              message: 'This runtime issues no tokens, so the flow ran for a caller that a hosted flow would check.',
            });
          if (inspected.method && req.method !== inspected.method)
            throw Object.assign(
              failure(405, 'MethodNotAllowed', `The trigger accepts ${inspected.method} requests only.`),
              { responseHeaders: { allow: inspected.method } },
            );
          const input = await body(req);
          try {
            validateTriggerInput(flow.definition.triggers[name], input);
          } catch (error) {
            throw failure(400, 'InvalidRequest', error.message);
          }
          const { result, response, runId } = await startHttpRun(api, processId, input);
          if (response) replyFlow(response);
          // A trigger condition that is not true starts no run, and the answer has no body (recorded 2026-12-23).
          else if (result?.status === 'Skipped') res.writeHead(202).end();
          else reply(202, { runId, status: result?.status ?? null });
          return true;
        }
        if (req.method !== 'GET' && !sameToken(req.headers['x-sim-csrf'], csrf()))
          throw failure(403, 'Forbidden', 'Missing simulator CSRF token.');
        // OAuth authorization code sign-in of a project connection (connector-runtime.mjs oauth): the answer names the
        // authorization URL to open; the loopback redirect completes the sign-in. No token is ever answered.
        if (connectionRoute) {
          const oauth = api?.providers?.connectors?.oauth;
          if (!oauth) throw failure(501, 'ConnectorsNotConfigured', 'This runtime has no connector runtime.');
          if (!connectionRoute[1]) {
            if (req.method !== 'GET') throw failure(405, 'MethodNotAllowed', 'Unsupported connection operation.');
            reply(200, oauth.list());
            return true;
          }
          const id = segment(connectionRoute[1]);
          if (connectionRoute[2] === 'authorization' && req.method === 'GET') {
            reply(200, oauth.status(id));
            return true;
          }
          if (connectionRoute[2] === 'authorize' && req.method === 'POST') {
            const started = await oauth.authorize(id);
            started.completion.then(
              (done) => api.diagnostic?.({ code: 'CONNECTION_SIGNED_IN', connectionId: done.connectionId }),
              (error) =>
                api.diagnostic?.({
                  code: 'CONNECTION_SIGN_IN_FAILED',
                  connectionId: id,
                  error: { code: error.code ?? 'ConnectionUnauthorized', message: error.message },
                }),
            );
            reply(202, {
              connectionId: id,
              authorizeUrl: started.authorizeUrl,
              redirectUri: started.redirectUri,
              expiresAt: started.expiresAt,
            });
            return true;
          }
          throw failure(405, 'MethodNotAllowed', 'Unsupported connection operation.');
        }
        const runs = api?.flowRuns;
        if (!runs) throw failure(501, 'FlowRunsNotConfigured', 'This runtime has no flow run store.');
        if (callbackRoute && req.method === 'POST') {
          const processId = segment(callbackRoute[1]),
            flow = runs.flowOf?.(processId);
          if (!flow?.definition) throw failure(404, 'FlowNotFound', 'No exported cloud flow has this id.');
          const inspected = inspectFlowTrigger(flow.definition, { connectors: flow.connectors });
          if (inspected.kind !== 'http')
            throw failure(400, 'FlowTriggerUnsupported', 'Only an HTTP Request trigger has a callback URL.');
          reply(
            200,
            await flowCallbackUrl({
              store: api.store,
              vault: runs.vault,
              processId,
              triggerName: Object.keys(flow.definition.triggers)[0],
              origin: url.origin,
              method: inspected.method,
              signed: signedUrl(api, flowTriggerCallers(flow.definition, api.store)),
            }),
          );
          return true;
        }
        if (triggersRoute && req.method === 'GET' && !triggersRoute[1]) {
          const triggers = flowTriggersOf(api.store);
          if (!triggers) throw failure(501, 'FlowTriggersNotConfigured', 'This runtime hosts no flow triggers.');
          reply(200, triggers.triggers());
          return true;
        }
        // An HTTP Request trigger: the body is the trigger body; the flow's Response answers, else 202 (the native 202 body is a guess).
        if (triggersRoute && req.method === 'POST' && triggersRoute[1]) {
          const { result, response, runId } = await startHttpRun(api, segment(triggersRoute[1]), await body(req));
          if (response) replyFlow(response);
          else reply(202, { runId, status: result?.status ?? null });
          return true;
        }
        // On-demand start of a manual, HTTP Request, Recurrence or pack connector-trigger flow: { processId, input }.
        if (runsRoute && req.method === 'POST' && !runsRoute[1]) {
          const input = await body(req);
          if (typeof input.processId !== 'string' || !input.processId)
            throw failure(400, 'InvalidRequest', 'A flow run needs processId.');
          const { result, response, runId } = await startRun(api, input.processId, input.input ?? {}, {
            kinds: ['manual', 'http', 'recurrence', 'connector'],
            trigger: 'Manual',
          });
          if (result?.status === 'Skipped') {
            reply(202, { runId: null, status: 'Skipped', reason: result.reason });
            return true;
          }
          const run = recordedRun(runs, runId, 'before it ended');
          reply(201, {
            ...run,
            journal: undefined,
            ...(response ? { response: { status: response.status, body: response.body ?? null } } : {}),
          });
          return true;
        }
        if (runsRoute && req.method === 'GET') {
          if (!runsRoute[1]) {
            reply(
              200,
              runs.list({
                processId: url.searchParams.get('processId') || undefined,
                status: url.searchParams.get('status') || undefined,
              }),
            );
            return true;
          }
          const run = runs.get(segment(runsRoute[1]));
          if (!run) throw failure(404, 'FlowRunNotFound', 'The flow run does not exist.');
          reply(200, run);
          return true;
        }
        if (waitsRoute && req.method === 'GET' && !waitsRoute[1]) {
          const waits = runs.waits({ state: url.searchParams.get('state') || undefined });
          reply(200, withApprovalBlocks(waits, api.providers?.connectors?.approvals));
          return true;
        }
        if (waitsRoute && req.method === 'POST' && waitsRoute[1]) {
          if (typeof resumeRun !== 'function')
            throw failure(501, 'FlowResumeNotWired', 'This runtime does not resume waiting flow runs.');
          const id = segment(waitsRoute[1]),
            input = await body(req);
          const wait = runs.waits().find((w) => w.id === id);
          if (!wait) throw failure(404, 'FlowWaitNotFound', 'No waiting flow run has this wait.');
          // A parent waiting on its child flow run resumes when that run completes (flow-runs.mjs), never from an answer here.
          if (wait.kind === 'child')
            throw failure(
              409,
              'FlowWaitOwnedByChild',
              'This run waits on its child flow run ' + wait.id + ' and resumes when that run completes.',
            );
          let outputs;
          if (wait.kind === 'approval') {
            const approvals = api.providers?.connectors?.approvals;
            if (!approvals) throw failure(501, 'ApprovalsNotConfigured', 'This runtime has no approvals provider.');
            const { completed, ...result } = await approvals.respond(id, {
              outcome: input.outcome,
              responder: input.responder,
              comments: input.comments,
            });
            // A Pending approval keeps its run waiting: the run resumes only once the approval completes.
            if (!completed) {
              recordedRun(runs, wait.runId, 'while its wait was answered');
              reply(202, { runId: wait.runId, waitId: id, kind: wait.kind, scheduled: false, outcome: null });
              return true;
            }
            outputs = result;
          } else outputs = input.outputs ?? (wait.kind === 'delay' ? undefined : {});
          const outcome = { status: 'Succeeded', ...(outputs === undefined ? {} : { outputs }) };
          // An approval keeps its own answer; any other one is kept with the run, so a restart before the resume does not lose it.
          if (wait.kind !== 'approval') await runs.keepAnswer(wait.runId, id, outcome);
          recordedRun(runs, wait.runId, 'while its wait was answered');
          const scheduled = runs.scheduler().schedule(() => resumeRun(wait.runId, outcome, { waitId: id }), 0, {
            name: 'flow-run-resume',
            label: () => 'a flow run that was resumed',
          });
          if (scheduled === null) throw failure(503, 'SchedulerClosed', 'The runtime is closing.');
          reply(202, {
            runId: wait.runId,
            waitId: id,
            kind: wait.kind,
            scheduled: true,
            ...(wait.kind === 'approval' ? { outcome: outputs.body?.outcome ?? null } : {}),
          });
          return true;
        }
        throw failure(405, 'MethodNotAllowed', 'Unsupported flow run operation.');
      } catch (error_) {
        const error = startError(error_, route);
        if (error.plainText) {
          failed(error.status, { error: { code: error.code, message: error.message } });
          res.writeHead(error.status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
          res.end(error.message);
          return true;
        }
        reply(
          error.status ?? 500,
          {
            error: {
              code: answerCode(req, error.code ?? 'InternalError', error.status),
              message: error.status ? error.message : 'The flow run request failed.',
            },
            ...(error.runId ? { runId: error.runId } : {}),
            // The caller of the callback URL learns nothing about the actions of the flow.
            ...(error.failedAction && route !== 'flow-callback'
              ? { failedAction: redactSecrets(error.failedAction) }
              : {}),
          },
          error.responseHeaders,
        );
        return true;
      }
    };
    return span ? traces.run(span, serve) : serve();
  };
}
