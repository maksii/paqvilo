import { queryNames } from '../lib/admin-routes.mjs';
import { assertKnownOptions } from '../lib/known-options.mjs';
import { FLOW_RUN_FILTERS, flowRunFilters } from '../lib/flow-run-query.mjs';
import { miragePaths, sourceBinding } from '../lib/source-state.mjs';
import { DEFAULT_PORT } from '../lib/runtime-port.mjs';
import { requiredArgument } from '../lib/required-argument.mjs';
import { assertExpectedRunId, checkedSceneId } from '../lib/scene-id.mjs';
import path from 'node:path';
import { cookieJar } from './cookie-jar.mjs';
import { VISITOR_OPTIONS, createPortalSession } from './sessions.mjs';
import { runtimeOrigin } from './runtime-origin.mjs';
import { eventLineParts } from './event-line.mjs';
import { CONNECTION_LOST, runtimeFailure } from './transport-failure.mjs';
import { timeRequests } from '../lib/time-methods.mjs';
import { TRACE_SETTING_NAMES } from '../lib/trace-settings.mjs';

// A handle method that sends its options as the query of a route takes the names this route declares.
const AUDIT_FILTERS = queryNames('/audit');
const TRACE_FILTERS = queryNames('/trace');
const TRACE_EXPORT_FILTERS = queryNames('/trace/export');
const BUNDLE_FILTERS = queryNames('/activity/export');
const DIAGNOSTIC_FILTERS = queryNames('/diagnostics');
const LOG_FILTERS = queryNames('/logs');
const RECORD_FILTERS = queryNames('/records/{table}');

function requestError(status, value, label = 'Local runtime request') {
  const detail = value?.error?.message ?? value?.message ?? (typeof value?.error === 'string' ? value.error : '');
  const detailSuffix = () => (detail ? `: ${detail}` : '');
  return Object.assign(new Error(`${label} failed (${status})${detailSuffix()}`), {
    status,
    code: value?.error?.code,
    ...(value?.error?.parameter ? { parameter: value.error.parameter } : {}),
    response: value,
  });
}

// The token and sources of a runtime. One that does not know the flag answers its whole status, which has them too.
const CONTROL_STATUS = '/status?summary=1';

// The /_sim/api/status of the runtime at origin. Something that answers there without a Mirage status (another server
// on the default port, a portal) is RuntimeNotMirage, naming what answered and how to select a runtime.
async function mirageStatus(request, origin) {
  let status, answered;
  try {
    status = await request(CONTROL_STATUS);
  } catch (error) {
    // A runtime's own refusal carries its error envelope; anything else answered without one.
    if (typeof error.status !== 'number' || error.response?.error) throw error;
    answered = `HTTP ${error.status}`;
  }
  if (!answered && status !== null && typeof status === 'object' && !Array.isArray(status)) return status;
  answered ??= 'an answer that is not a Mirage status';
  throw Object.assign(
    new Error(
      `Something other than a Mirage runtime answers at ${origin} (${answered}). Select the runtime by its origin, project file or catalogue site: --origin URL, --project FILE, or --config FILE --site ID.`,
    ),
    { code: 'RuntimeNotMirage' },
  );
}

// Why identifyMirage found no Mirage: no answer in time, no answer at all, or an answer of something else.
function identityFailureCode({ state, detail }) {
  if (state !== 'no-answer') return 'RuntimeNotMirage';
  if (CONNECTION_LOST.has(detail)) return 'RuntimeConnectionLost';
  return /TimeoutError|in time/.test(detail ?? '') ? 'RuntimeTimeout' : 'RuntimeUnreachable';
}

// An unknown trace or span answers null, like the in-process trace store.
const unretained = (error) => {
  if (error.code === 'TraceNotFound' || error.code === 'SpanNotFound') return null;
  throw error;
};

// The filters of an object, or of the parsed query of an address.
const filterEntries = (filters) => (filters instanceof URLSearchParams ? [...filters] : Object.entries(filters));
// A caller names the aliases of an OData query itself (`@contact`).
const withoutAliases = (query) => Object.fromEntries(filterEntries(query).filter(([name]) => !name.startsWith('@')));
// Query strings for the audit, log and record routes: an array is the comma list; undefined and null are left out.
const listQueryOf = (filters = {}) =>
  new URLSearchParams(
    filterEntries(filters)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => [key, Array.isArray(value) ? value.join(',') : String(value)]),
  );
// Query strings for the trace routes: a Date keeps its milliseconds (toISOString); undefined and null are left out.
const traceQuery = (filters = {}) => {
  const query = new URLSearchParams();
  for (const [key, value] of filterEntries(filters))
    if (value !== undefined && value !== null)
      query.set(key, value instanceof Date ? value.toISOString() : String(value));
  return query.size ? `?${query}` : '';
};

// The parsed data of each `event: trace` frame of a server-sent event body.
async function* traceFrames(body) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n?/g, '\n');
    let end;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      let event = 'message';
      const data = [];
      for (const line of frame.split('\n')) {
        const [name, value] = eventLineParts(line);
        if (name === 'event') event = value;
        else if (name === 'data') data.push(value);
      }
      if (event === 'trace') yield JSON.parse(data.join('\n'));
    }
  }
}

/** What a launch says about the persona itself. */
const LAUNCH_NAMES = Object.freeze(['personaKey', 'scenario', 'instanceKey', 'returnUrl']);
export const LAUNCH_OPTIONS = Object.freeze(['origin', 'config', 'site', ...LAUNCH_NAMES, 'fetchImpl', 'timeoutMs']);

export async function launchPersonaSession(options, call) {
  const { origin, config, site, fetchImpl, personaKey, scenario, instanceKey, returnUrl } = options;
  if (!personaKey && !scenario) requiredArgument(call, 'personaKey or scenario');
  if (personaKey && scenario) throw new Error(`${call} requires either personaKey or scenario, not both.`);
  const parent = await connectRuntime({
    origin,
    config,
    site,
    fetchImpl,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  const report = await parent.personas({ allGroups: true });
  const definition = report.personas.find(
    (p) => p.key === (scenario ? report.scenarios.find((s) => s.id === scenario)?.persona : personaKey),
  );
  const opened = await parent.launchPersona({ personaKey, scenario, instanceKey, returnUrl });
  const { cookieHeader, ...description } = opened;
  return { opened, description: { ...description, extensions: definition?.extensions ?? {} } };
}

/** A cookie-isolated HTTP visitor selected by catalogue key or scenario. The
 * returned client uses the actual context origin, never a hard-coded port.
 * close() ends only this visitor; context disposal is an explicit parent API. */
export async function createPersonaSession(options = {}) {
  const call = 'createPersonaSession(options)';
  assertKnownOptions(call, options, [...LAUNCH_OPTIONS, 'roles', 'id', 'signal']);
  const { opened, description } = await launchPersonaSession(options, call);
  const { roles, id, signal, fetchImpl, timeoutMs } = options;
  const { origin, contactId } = opened;
  const client = await createPortalSession({ origin, contactId, roles, id, signal, fetchImpl, timeoutMs });
  return Object.freeze({ ...client, persona: description });
}

// The catalogue, project and discovery modules find a runtime that was not named by its origin. They load on that path
// only: their module graph is most of this client's start-up, and a caller that passes an origin never needs it.
const discovery = () => Promise.all([import('../../lense/mirage-status.mjs'), import('../../lense/local-file.mjs')]);

// The live runtime whose discovery record names this project (a standalone runtime or a project's portals).
async function projectRuntimeOrigin(project) {
  const [{ discoveries }, { samePath }] = await discovery();
  const file = path.resolve(project);
  const owned = await discoveries(miragePaths(null, { project: file }), { probe: false });
  const urls = [
    ...new Set(
      owned.filter((item) => item.processAlive && item.project && samePath(item.project, file)).map((item) => item.url),
    ),
  ];
  if (urls.length > 1)
    throw Object.assign(new Error(`Multiple runtimes serve this project (${urls.join(', ')}); pass --origin.`), {
      code: 'InvalidArguments',
    });
  if (!urls.length)
    throw Object.assign(
      new Error(
        'No running runtime discovered for this project; start it with paqvilo mirage serve --project FILE or pass --origin.',
      ),
      { code: 'RuntimeUnreachable' },
    );
  return urls[0];
}

async function runtimeBinding(cfg) {
  if (!cfg.sourceSelection) return null;
  const { resolveSolutionRoots } = await import('../lib/solution-roots.mjs');
  const { roots } = await resolveSolutionRoots({ sourceDir: cfg.sourceDir, catalogue: cfg.mirageConfig });
  return sourceBinding(cfg, roots);
}

/**
 * Connect to an existing local runtime. This never starts or stops it. timeoutMs is the client deadline of each admin
 * call and is inherited by createSession; 0 sets none. Starting a persona launches a runtime and is a long call, so
 * its caller may pass a larger value or 0.
 */
export async function connectRuntime({
  origin,
  config,
  site,
  env,
  repo,
  sourceProfile,
  project,
  fetchImpl = globalThis.fetch,
  timeoutMs = 30000,
  ...unknown
} = {}) {
  assertKnownOptions('connectRuntime(options)', unknown, [
    'origin',
    'config',
    'site',
    'env',
    'repo',
    'sourceProfile',
    'project',
    'fetchImpl',
    'timeoutMs',
  ]);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2147483647)
    throw new Error('timeoutMs must be an integer from 0 to 2147483647 (0 disables the client timeout)');
  let cfg;
  // A caller that named the origin is told that origin did not answer; a discovered one, how to start or name one.
  const givenOrigin = Boolean(origin);
  if (!origin && project) origin = await projectRuntimeOrigin(project);
  let samePath;
  if (!origin) {
    const { loadConfig } = await import('../../lense/config.mjs');
    const [{ discoveries }, { samePath: sameLocation }] = await discovery();
    samePath = sameLocation;
    cfg = await loadConfig({ config, site, env, repo, 'source-profile': sourceProfile }, process.env, {
      checkSource: false,
    });
    let port = cfg.mirageConfig.port;
    if (cfg.mirageConfig.project) {
      const { loadProjectConfig, projectPort } = await import('../lib/project-settings.mjs');
      const project = await loadProjectConfig(cfg.mirageConfig.project);
      port = projectPort(project, port);
      cfg.sourceDir =
        project.portals.find((item) => samePath(item.sourceDir, cfg.sourceDir))?.sourceDir ??
        project.portals.find((item) => item.id === project.defaultPortal).sourceDir;
    }
    const owned = await discoveries(miragePaths(cfg), { probe: false });
    const binding = await runtimeBinding(cfg);
    const matching = owned.filter(
      (item) =>
        item.processAlive && samePath(item.sourceDir, cfg.sourceDir) && (item.sourceBinding ?? null) === binding,
    );
    if (matching.length > 1) throw new Error('Multiple runtimes match this site; supply origin');
    origin = matching[0]?.url;
    if (!origin) {
      port ??= DEFAULT_PORT;
      if (
        port === 0 ||
        binding ||
        owned.some((item) => item.sourceSelection && item.processAlive && samePath(item.sourceDir, cfg.sourceDir))
      )
        throw new Error('No running runtime discovered for this site; supply origin');
      origin = `http://127.0.0.1:${port}`;
    }
  }
  origin = runtimeOrigin(origin);
  const cookies = cookieJar();
  const cookieHeaders = (url) => {
    const cookie = cookies.header(url);
    return cookie ? { cookie } : {};
  };
  const transportDiagnostics = [];
  const configuration = async (assign) => {
    try {
      return await assign();
    } catch (error) {
      let cause = error;
      for (let depth = 0; depth < 4 && cause?.code !== 'ECONNRESET'; depth++) cause = cause?.cause;
      if (cause?.code !== 'ECONNRESET') throw error;
      transportDiagnostics.push({ code: 'RUNTIME_CONFIGURATION_RETRY', cause: 'ECONNRESET', attempt: 1 });
      if (transportDiagnostics.length > 32) transportDiagnostics.shift();
      return assign();
    }
  };
  // Transport failures are named for what happened instead of a bare "fetch failed" (transport-failure.mjs). `context`
  // is the client deadline of the call, or the signal that stops it on purpose.
  const named = (context) => (error) => {
    throw runtimeFailure(error, { origin, givenOrigin, ...context });
  };
  const reach = (url, init, context) => fetchImpl(url, init).catch(named(context ?? { signals: [init.signal] }));
  const bodyOf = (response, read, context) => response[read]().catch(named({ ...context, reading: true }));
  const decodeResponse = (response, text, captureReport) => {
    let value = null;
    try {
      value = JSON.parse(text);
    } catch {
      /* not JSON: null */
    }
    if (
      !response.ok &&
      !(captureReport && response.status === 409 && value?.shellProfile && Array.isArray(value.failures))
    )
      throw requestError(response.status, value);
    return value;
  };
  // The administration token of the connected runtime, read once from its status. A runtime restarted at the same origin
  // has another one: a write refused with 403 reads it again and is sent once more only when it changed.
  let csrf = null;
  const refreshToken = async () => {
    const previous = csrf;
    csrf = (await request(CONTROL_STATUS)).csrf ?? null;
    return csrf !== previous;
  };
  const withToken = async (write) => {
    if (csrf === null) await refreshToken();
    try {
      return await write(csrf);
    } catch (error) {
      if (error.status !== 403 || !(await refreshToken().catch(() => false))) throw error;
      return write(csrf);
    }
  };
  const request = (route, options = {}) =>
    (options.method ?? 'GET') === 'GET' ? send(route, options) : withToken((token) => send(route, options, token));
  const send = async (
    route,
    { method = 'GET', body, captureReport = false, timeoutMs: requestTimeoutMs = timeoutMs, received },
    token,
  ) => {
    if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 0 || requestTimeoutMs > 2147483647)
      throw new Error('timeoutMs must be an integer from 0 to 2147483647 (0 disables the client timeout)');
    const deadline = requestTimeoutMs > 0 ? AbortSignal.timeout(requestTimeoutMs) : undefined;
    const limit = { deadline, timeoutMs: requestTimeoutMs };
    const url = `${origin}/_sim/api${route}`;
    try {
      const response = await reach(
        url,
        {
          method,
          headers: {
            ...cookieHeaders(url),
            ...(token ? { 'x-sim-csrf': token } : {}),
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          redirect: 'error',
          ...(deadline ? { signal: deadline } : {}),
        },
        limit,
      );
      if (response.status === 204) return null;
      // A body that is not JSON reads as null; a connection lost mid-body is RuntimeConnectionLost.
      const text = await bodyOf(response, 'text', limit);
      const value = decodeResponse(response, text, captureReport);
      // `received` is the jar of one call: its answer's cookies, whatever other calls of this handle receive meanwhile.
      for (const jar of [cookies, received]) jar?.accept(response, url);
      return value;
    } catch (cause) {
      if (captureReport && deadline?.aborted)
        throw Object.assign(
          new Error(
            `Shell capture client stopped waiting after ${requestTimeoutMs} ms. Increase captureShell(path, { timeoutMs }) or capture-shell --timeout <milliseconds> (0 disables the timeout). The server may still be working.`,
            { cause },
          ),
          { code: 'SHELL_CAPTURE_TIMEOUT', timeoutMs: requestTimeoutMs },
        );
      throw cause;
    }
  };
  const status = await mirageStatus(request, origin);
  csrf = status.csrf ?? null;
  if (cfg && !samePath(status.sourceDir, cfg.sourceDir))
    throw new Error('Runtime source does not match the catalogue site');
  const setPortalValue = (section, name, value) =>
    configuration(async () => {
      const existing = await request(`/${section}`);
      // The portal reads these names in any letter case: a value the runtime lists in another case is the same one.
      const item =
        existing.find(({ id }) => id === name) ??
        existing.find(({ id }) => id.toLowerCase() === String(name).toLowerCase());
      return item
        ? request(`/${section}/${encodeURIComponent(item.id)}`, { method: 'PATCH', body: { value } })
        : request(`/${section}`, { method: 'POST', body: { name, value } });
    });
  // A write through a browser context, whose cookie jar receives the session cookie.
  const contextWrite = (context, route, data, label) =>
    withToken(async (token) => {
      const response = await context.request
        .post(`${origin}/_sim/api${route}`, { headers: { 'x-sim-csrf': token }, data })
        .catch(named());
      if (!response.ok()) throw requestError(response.status(), await response.json().catch(() => null), label);
      return response.json();
    });
  const configurationRequest = (route, options) => configuration(() => request(route, options));
  // /_sim/api/time (time-control.mjs): the methods of the in-process simulator.time, without onChange. An advance runs the
  // jobs that become due, so it has no client time-out.
  const changeTime = (body = requiredArgument('runtime.time.request(body)', 'an action')) =>
    configurationRequest('/time', { method: 'POST', body, ...(body.action === 'advance' ? { timeoutMs: 0 } : {}) });
  const time = Object.freeze({
    status: () => request('/time'),
    ...timeRequests(changeTime, 'runtime.time'),
    request: changeTime,
  });
  const changeOperations = (body) => configurationRequest('/operations', { method: 'PATCH', body });
  // /_sim/api/trace (sim-trace-routes.mjs): the read methods of the in-process simulator.trace, settings, status,
  // configure and clear, and subscribe over the runtime's /_sim/events trace channel.
  const traceTree = (traceId = requiredArgument('runtime.trace.tree(traceId)', 'a trace id')) =>
    request(`/trace/id/${encodeURIComponent(traceId)}`).catch(unretained);
  const traceSpan = (spanId = requiredArgument('runtime.trace.span(spanId)', 'a span id')) =>
    request(`/trace/span/${encodeURIComponent(spanId)}`).catch(unretained);
  const trace = Object.freeze({
    async query(filters) {
      assertKnownOptions('runtime.trace.query(filters)', filters, TRACE_FILTERS);
      return request(`/trace${traceQuery(filters)}`);
    },
    async spans(filters) {
      assertKnownOptions('runtime.trace.spans(filters)', filters, TRACE_FILTERS);
      return request(`/trace/spans${traceQuery(filters)}`);
    },
    tree: traceTree,
    span: traceSpan,
    // The retained spans from the trace root down to spanId (inclusive); [] when the span is not retained.
    async ancestry(spanId = requiredArgument('runtime.trace.ancestry(spanId)', 'a span id')) {
      const span = await traceSpan(spanId);
      const tree = span && (await traceTree(span.traceId));
      if (!tree) return span ? [span] : [];
      const byId = new Map(tree.spans.map((record) => [record.spanId, record]));
      const chain = [];
      for (let record = byId.get(spanId); record; record = byId.get(record.parentSpanId)) chain.unshift(record);
      return chain;
    },
    async stats(filters) {
      assertKnownOptions('runtime.trace.stats(filters)', filters, TRACE_FILTERS);
      return request(`/trace/stats${traceQuery(filters)}`);
    },
    // format json (the default) and otlp answer the parsed document; ndjson answers the { trace, spans } lines.
    async export(filters) {
      assertKnownOptions('runtime.trace.export(filters)', filters, TRACE_EXPORT_FILTERS);
      const query = traceQuery(filters);
      const url = `${origin}/_sim/api/trace/export${query}`;
      const response = await reach(url, {
        headers: cookieHeaders(url),
        redirect: 'error',
      });
      const text = await bodyOf(response, 'text');
      if (!response.ok) throw requestError(response.status, /^\s*\{/.test(text) ? JSON.parse(text) : null);
      return new URLSearchParams(query).get('format') === 'ndjson'
        ? text
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : JSON.parse(text);
    },
    settings: async () => (await request('/trace/settings')).settings,
    status: async () => (await request('/trace/settings')).status,
    async configure(partial) {
      assertKnownOptions('runtime.trace.configure(partial)', partial, TRACE_SETTING_NAMES);
      return (await request('/trace/settings', { method: 'PUT', body: partial })).settings;
    },
    clear: () => request('/trace/clear', { method: 'POST', body: {} }),
    // Resolves with status() once the runtime wrote every queued persisted line and handed its SSE frames to the sockets.
    flush: () => request('/trace/flush', { method: 'POST', body: {} }),
    // listener(event) receives each trace frame: { type: 'connected', status, events, traceId } first, then payload-free
    // 'span-start', 'span-end' and 'trace-end' frames (only the `events` types and only trace `traceId` when given; the
    // runtime filters them). Returns unsubscribe(); unsubscribe.closed resolves when the stream ends (unsubscribe, signal
    // or runtime shutdown) and rejects only when the stream cannot be opened.
    subscribe(listener, { signal, events, traceId, ...unknown } = {}) {
      assertKnownOptions('runtime.trace.subscribe(listener, options)', unknown, ['signal', 'events', 'traceId']);
      if (typeof listener !== 'function')
        requiredArgument('runtime.trace.subscribe(listener, options)', 'a listener function');
      const controller = new AbortController();
      let stopped = false;
      const unsubscribe = () => {
        stopped = true;
        controller.abort();
      };
      signal?.addEventListener('abort', unsubscribe, { once: true });
      if (signal?.aborted) unsubscribe();
      // Resolves when the stream ends; rejects when it cannot be opened or the listener throws.
      const closed = (async () => {
        try {
          const query = new URLSearchParams({ channels: 'trace' });
          if (events) query.set('events', [].concat(events).join(',')); // NOSONAR: preserve concat spreadability semantics
          if (traceId) query.set('traceId', traceId);
          const url = `${origin}/_sim/events?${query}`;
          const response = await reach(url, {
            headers: { accept: 'text/event-stream', ...cookieHeaders(url) },
            redirect: 'error',
            signal: controller.signal,
          });
          if (!response.ok)
            throw requestError(response.status, await response.json().catch(() => null), 'Trace stream');
          const frames = traceFrames(response.body);
          for (;;) {
            let next;
            try {
              next = await frames.next();
            } catch {
              break; // a runtime that stops (or unsubscribe) ends the body mid-read: the stream has ended
            }
            if (next.done) break;
            listener(next.value);
          }
        } catch (error) {
          if (!stopped) throw error;
        } finally {
          controller.abort();
          signal?.removeEventListener('abort', unsubscribe);
        }
      })();
      closed.catch(() => {}); // a caller that never awaits closed sees no unhandled rejection
      return Object.assign(unsubscribe, { closed });
    },
  });
  return Object.freeze({
    origin,
    transportDiagnostics: () => structuredClone(transportDiagnostics),
    // The origin and fetchImpl of a visitor are those of this handle.
    async createSession(options = {}) {
      assertKnownOptions('runtime.createSession(options)', options, [...VISITOR_OPTIONS, ...LAUNCH_NAMES]);
      // Sessions accept 0 to 300000 ms; a connection outside that range leaves the session at its own default.
      const session = { ...(timeoutMs <= 300000 ? { timeoutMs } : {}), ...options, origin, fetchImpl };
      return options.personaKey || options.scenario ? createPersonaSession(session) : createPortalSession(session);
    },
    // allGroups includes the groups that the runtime's startup profile hides from its pickers.
    async personas({ allGroups = false, ...unknown } = {}) {
      assertKnownOptions('runtime.personas(options)', unknown, ['allGroups']);
      return request('/personas' + (allGroups ? '?personaGroups=all' : ''));
    },
    async savePersonaCatalog(catalog, { expectedDigest, ...unknown } = {}) {
      assertKnownOptions('runtime.savePersonaCatalog(catalog, options)', unknown, ['expectedDigest']);
      return request('/persona-catalog', { method: 'PUT', body: { catalog, expectedDigest } });
    },
    async resetPersonaCatalog({ expectedDigest, ...unknown } = {}) {
      assertKnownOptions('runtime.resetPersonaCatalog(options)', unknown, ['expectedDigest']);
      return request('/persona-catalog', { method: 'DELETE', body: { expectedDigest } });
    },
    personaRuntimes: () => request('/persona-runtimes'),
    stopPersonaRuntime: (id = requiredArgument('runtime.stopPersonaRuntime(id)', 'a persona runtime id')) =>
      request('/persona-runtimes/' + encodeURIComponent(id), { method: 'DELETE' }),
    async launchPersona(options = requiredArgument('runtime.launchPersona(options)', 'the persona launch options')) {
      assertKnownOptions('runtime.launchPersona(options)', options, LAUNCH_NAMES);
      return request('/personas/launch', { method: 'POST', body: options });
    },
    status: () => request('/status'),
    // Which Mirage answers at the origin (GET /.well-known/paqvilo, mirage/docs/runtime-identity.md): read each time,
    // so a restarted runtime shows its new instance.
    identity: async () => {
      const { identifyMirage } = await import('../../lense/mirage-identity.mjs');
      const answer = await identifyMirage(origin, { timeout: timeoutMs || 30_000 });
      if (answer.state === 'mirage') return answer.identity;
      throw Object.assign(new Error(`No Mirage identity at ${origin}: ${answer.detail ?? answer.state}.`), {
        code: identityFailureCode(answer),
      });
    },
    async state({ summary = false, ...unknown } = {}) {
      assertKnownOptions('runtime.state(options)', unknown, ['summary']);
      return request(`/state${summary ? '?summary=1' : ''}`);
    },
    async witness({ tables, ...unknown } = {}) {
      assertKnownOptions('runtime.witness(options)', unknown, ['tables']);
      const names = Array.isArray(tables) ? tables.join(',') : '';
      return request(`/verification-witness?tables=${encodeURIComponent(names)}`);
    },
    // traceId may be one id, a comma list or an array (at most 200).
    async audit(filters) {
      assertKnownOptions('runtime.audit(filters)', filters, AUDIT_FILTERS);
      return request(`/audit?${listQueryOf(filters)}`);
    },
    /** The pages and web templates that the portal has answered with since its start. */
    pageCoverage: () => request('/page-coverage'),
    async exportAudit(filters) {
      assertKnownOptions('runtime.exportAudit(filters)', filters, AUDIT_FILTERS);
      return request(`/audit/export?${listQueryOf(filters)}`);
    },
    trace,
    time,
    // Start is not idempotent. Never replay it after a lost response.
    scenes: Object.freeze({
      list: () => request('/scenes'),
      start(id, expectedRunId) {
        const scene = checkedSceneId(id);
        assertExpectedRunId(expectedRunId);
        return request(`/scenes/${scene}/start`, { method: 'POST', body: { expectedRunId } });
      },
      stop(id, runId) {
        if (typeof runId !== 'string' || !runId.trim()) requiredArgument('runtime.scenes.stop(id, runId)', 'a run ID');
        return request(`/scenes/${checkedSceneId(id)}/stop`, { method: 'POST', body: { runId } });
      },
    }),
    async diagnostics(filters) {
      assertKnownOptions('runtime.diagnostics(filters)', filters, DIAGNOSTIC_FILTERS);
      return request(`/diagnostics${traceQuery(filters)}`);
    },
    /**
     * The `localResources` in force, the external URLs that confinement blocked in this run, and as `sourceRoots` the
     * source folders of every portal of the runtime's organization.
     */
    async localResources(options = {}) {
      assertKnownOptions('runtime.localResources(options)', options, []);
      return request('/local-resources');
    },
    // The runtime log stream's retained lines (GET /_sim/api/logs): { items, latestSequence, oldestSequence, retained,
    // dropped, retain, more }; type may be a list.
    async logs(options = {}) {
      assertKnownOptions('runtime.logs(options)', options, LOG_FILTERS);
      return request(`/logs?${listQueryOf(options)}`);
    },
    // The activity export bundle (GET /_sim/api/activity/export?format=bundle): its documents in order, each with `kind`
    // (bundle, activity | otlp, audit, log, finding, evidence, end). filters: any trace filter, traces (ndjson | otlp), limit.
    async exportBundle(filters = {}) {
      assertKnownOptions('runtime.exportBundle(filters)', filters, BUNDLE_FILTERS);
      const url = `${origin}/_sim/api/activity/export${traceQuery({ ...Object.fromEntries(filterEntries(filters)), format: 'bundle' })}`;
      const response = await reach(url, { headers: cookieHeaders(url), redirect: 'error' });
      const text = await bodyOf(response, 'text');
      if (!response.ok) throw requestError(response.status, /^\s*\{/.test(text) ? JSON.parse(text) : null);
      return text
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
    async reset({ keepCaptures = false, ...unknown } = {}) {
      assertKnownOptions('runtime.reset(options)', unknown, ['keepCaptures']);
      await configurationRequest(`/reset${keepCaptures ? '?keepCaptures=true' : ''}`, { method: 'POST' });
    },
    platformSettings: () => request('/platform-settings'),
    setPlatformSettings: (
      overrides = requiredArgument('runtime.setPlatformSettings(overrides)', 'an object of platform setting overrides'),
    ) => configurationRequest('/platform-settings', { method: 'PATCH', body: overrides }),
    resetPlatformSetting: (key = requiredArgument('runtime.resetPlatformSetting(key)', 'a platform setting key')) =>
      configurationRequest(`/platform-settings/${encodeURIComponent(key)}`, { method: 'DELETE' }),
    siteSettings: () => request('/portal-settings'),
    setSiteSetting: (name = requiredArgument('runtime.setSiteSetting(name, value)', 'a site setting name'), value) =>
      setPortalValue('portal-settings', name, value),
    resetSiteSetting: (name = requiredArgument('runtime.resetSiteSetting(name)', 'a site setting name')) =>
      configurationRequest(`/portal-settings/${encodeURIComponent(name)}`, { method: 'DELETE' }),
    resetSnippet: (name = requiredArgument('runtime.resetSnippet(name)', 'a content snippet name')) =>
      configurationRequest(`/portal-snippets/${encodeURIComponent(name)}`, { method: 'DELETE' }),
    experiments: (id) => request(`/experiments${id === undefined ? '' : '/' + encodeURIComponent(id)}`),
    saveExperiment: (preset = requiredArgument('runtime.saveExperiment(preset)', 'an experiment preset')) =>
      request('/experiments', { method: 'POST', body: preset }),
    applyExperiment: (id = requiredArgument('runtime.applyExperiment(id)', 'an experiment id')) =>
      configurationRequest(`/experiments/${encodeURIComponent(id)}/apply`, { method: 'POST', body: {} }),
    deleteExperiment: (id = requiredArgument('runtime.deleteExperiment(id)', 'an experiment id')) =>
      request(`/experiments/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    async signIn(context = null, { contactId, roles, configuredPersona = false, ...unknown } = {}) {
      assertKnownOptions('runtime.signIn(context, options)', unknown, ['contactId', 'roles', 'configuredPersona']);
      // Without configuredPersona the contact is an argument: a missing one is refused before any request.
      if (!configuredPersona && (typeof contactId !== 'string' || !contactId.trim()))
        requiredArgument(
          'runtime.signIn(context, { contactId })',
          'a contactId, or configuredPersona: true; omit signIn to stay anonymous',
        );
      if (configuredPersona) {
        const identity = (await request('/session')).configuredIdentity;
        contactId ??= identity?.contactId;
        if (roles === undefined && (identity?.roleSource ?? 'override') === 'override') roles = identity?.roles;
      }
      if (typeof contactId !== 'string' || !contactId.trim())
        throw Object.assign(
          new Error(
            'No configured persona contact. Configure an active contact or pass contactId; omit signIn to stay anonymous.',
          ),
          { code: 'MISSING_PERSONA_CONTACT' },
        );
      const body = { contactId, ...(roles !== undefined ? { roles } : {}) };
      if (context) return contextWrite(context, '/session/sign-in', body, 'Local sign-in');
      const received = cookieJar();
      await request('/session/sign-in', { method: 'POST', body, received });
      return { cookie: received.header(origin) };
    },
    async signOut(context = null) {
      if (!context) return request('/session/sign-out', { method: 'POST', body: {} });
      return contextWrite(context, '/session/sign-out', {}, 'Local sign-out');
    },
    async records(table = requiredArgument('runtime.records(table, query)', 'a table logical name'), query = {}) {
      assertKnownOptions('runtime.records(table, query)', query && withoutAliases(query), RECORD_FILTERS);
      return request(`/records/${encodeURIComponent(table)}?${listQueryOf(query)}`);
    },
    setSnippet: (name = requiredArgument('runtime.setSnippet(name, value)', 'a content snippet name'), value) =>
      setPortalValue('portal-snippets', name, value),
    operations: async () => (await request('/operations')).items,
    // The tracked cloud flow runs, newest first; without the trigger input and the action outputs.
    async flowRuns(filters) {
      assertKnownOptions('runtime.flowRuns(filters)', filters, FLOW_RUN_FILTERS);
      const query = new URLSearchParams(flowRunFilters('runtime.flowRuns(filters)', filters));
      return request(`/flow-runs?${query}`);
    },
    setOperation: (
      key = requiredArgument('runtime.setOperation(key, patch)', 'an operation key'),
      patch = requiredArgument('runtime.setOperation(key, patch)', 'an override, or null to reset it'),
    ) => changeOperations({ operations: { [key]: patch } }),
    // A map of overrides by operation key; `uploadedAssemblies` chooses the mode of every uploaded-assembly step.
    async setOperations(operations, { uploadedAssemblies, ...unknown } = {}) {
      assertKnownOptions('runtime.setOperations(operations, options)', unknown, ['uploadedAssemblies']);
      return changeOperations({ operations: operations ?? undefined, uploadedAssemblies });
    },
    plugins: () => request('/plugins'),
    setPluginRules: (rules = requiredArgument('runtime.setPluginRules(rules)', 'a map of rule ID to true or false')) =>
      request('/plugins', { method: 'PATCH', body: { rules } }),
    liveConnect: (cdpUrl = requiredArgument('runtime.liveConnect(cdpUrl)', 'a loopback browser debugging URL')) =>
      request('/live/connect', { method: 'POST', body: { cdpUrl } }),
    liveDisconnect: () => request('/live/disconnect', { method: 'POST', body: {} }),
    async captureShell(
      path = requiredArgument('runtime.captureShell(path, options)', 'a portal-relative path'),
      { richText, shell, timeoutMs: captureTimeoutMs = 0, ...unknown } = {},
    ) {
      assertKnownOptions('runtime.captureShell(path, options)', unknown, ['richText', 'shell', 'timeoutMs']);
      return request('/assets/capture-shell', {
        method: 'POST',
        body: { path, ...(richText === false ? { richText } : {}), ...(shell === false ? { shell } : {}) },
        captureReport: true,
        timeoutMs: captureTimeoutMs ?? 0,
      });
    },
  });
}
