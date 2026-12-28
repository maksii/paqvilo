// `#activity` view module: everything the runtime did, in one workspace. One activity is one trace
// (a request, a job, a flow run); a step is a span; a finding is a diagnostic; a log line is a log stream entry. The
// filter bar IS the address: `#activity?range=&result=&who=&table=&recordId=&host=&q=&live=` (plus the "More filters"
// keys and the audit keys the old `#audit` links carry), and `#activity/<traceId>[/<spanId>]` opens an activity beside
// the list. `#activity` alone is the unfiltered list; nothing sticks that the address does not say.
// Reads: GET /trace (summaries; `result` filters by the activity's own result), /trace/stats, /trace/settings,
// /trace/id/<id>, /trace/span/<id>, /trace/spans?parentSpanId=, /audit (facts merged into rows by `traceId`; the whole
// list when tracing is off or an audit-only filter is set), /logs, /diagnostics, /render-sources; writes PUT
// /trace/settings and POST /trace/clear through ctx.request. Export is a plain link to the streamed GET
// /activity/export (bundle) or /trace/export. Live follows `/__sim/events?channels=trace&events=trace-end`, the open
// activity's own spans (`&traceId=`) and, on the Log stream tab, `channels=logs`. A tab exists only when the host serves
// its route or channel (`status.routes` / `status.eventChannels`). Each part is fetched only when the address changed
// what it shows (a key per part), and an answer is kept only while it still matches (a generation per part).
import * as kit from './ui-kit.mjs';
import { HELP } from './help-content.mjs';
import { valueContains } from './record-list.mjs';
import { viewCommon } from './view-common.mjs';

const ID = 'activity';
const LABEL = 'Activity';
const API = '/__sim/api';
const FILTER_FORM = 'activity-filters';
const SETTINGS_FORM = 'activity-settings-form';
const { e, failure, failed, json, fieldHelp, helpEntry, panel, pending } = viewCommon({
  id: ID,
  label: LABEL,
  kit,
  help: HELP,
});

// ---- The address
/** The filter bar, in the order of the bar. */
const BAR = Object.freeze(['result', 'who', 'table', 'recordId', 'host', 'q']);
/** "More filters": the trace store's other filters. */
const MORE = Object.freeze([
  'kind',
  'module',
  'operation',
  'status',
  'hasErrors',
  'from',
  'to',
  'minDurationMs',
  'session',
  'portal',
  'auditId',
]);
/** Facts only the request audit keeps (the keys `#audit` links carry): set, the Activities list reads the audit. */
const AUDIT_ONLY = Object.freeze(['path', 'provider', 'auditKind', 'httpStatus']);
/** Every filter key of the address. */
export const FILTERS = Object.freeze([...BAR, ...MORE, ...AUDIT_ONLY]);
const LABELS = {
  range: 'Time',
  result: 'Result',
  who: 'Who',
  table: 'Table',
  recordId: 'Record id',
  host: 'Host',
  q: 'Search',
  kind: 'Step kind',
  module: 'Module',
  operation: 'Operation',
  status: 'Step result',
  hasErrors: 'Failed',
  from: 'From',
  to: 'To',
  minDurationMs: 'Minimum duration (ms)',
  session: 'Session',
  portal: 'Portal',
  auditId: 'Audit id',
  path: 'Path',
  provider: 'Provider',
  auditKind: 'Audit kind',
  httpStatus: 'HTTP status',
  type: 'Log type',
};
/** The store's parameter names (a refused filter names one) and the address key each belongs to. */
const STORE_NAMES = {
  entity: 'table',
  search: 'q',
  sessionKey: 'session',
  actorKind: 'who',
  actorId: 'who',
  visitorId: 'who',
};
// Older keys (`#trace` links, the trace CLI and docs) and the one they become.
const ALIASES = { entity: 'table', search: 'q', sessionKey: 'session' };
const RANGES = Object.freeze({ '5m': 300_000, '15m': 900_000, '1h': 3_600_000, '24h': 86_400_000, all: null });
const RANGE_LABELS = { '5m': 'Last 5 minutes', '15m': 'Last 15 minutes', '1h': 'Last hour', '24h': 'Last 24 hours' };
/** Result of an activity or a step, and what it means: the result filter, the badges and the legend. */
const RESULT_MEANINGS = Object.freeze({
  ok: 'ended without an error',
  error: 'ended with an exception, a fault or an HTTP error answer',
  denied: 'refused by a permission decision or answered 401 / 403',
  running: 'not ended yet; an activity is running while any of its steps runs',
  cancelled: 'stopped before it finished, such as a cancelled flow run or action',
});
const RESULTS = Object.keys(RESULT_MEANINGS);
const RESULT_TONES = { ok: 'ok', error: 'bad', denied: 'warn', running: 'info', cancelled: 'neutral' };
/** The request audit's outcome in Result words: success is ok, pending is running. */
const OUTCOME_RESULT = { success: 'ok', pending: 'running', error: 'error', denied: 'denied' };
const RESULT_OUTCOME = { ok: 'success', running: 'pending', error: 'error', denied: 'denied' };
/** The span kinds of the trace store (trace-store.mjs SPAN_KINDS); the runtime refuses any other kind filter. */
const KINDS = Object.freeze([
  'http',
  'webapi',
  'dataverse',
  'function',
  'action',
  'batch',
  'part',
  'changeset',
  'bulk',
  'store',
  'permission',
  'plugin-stage',
  'plugin-step',
  'sdk-call',
  'custom-api',
  'secret',
  'http-out',
  'servicebus',
  'eventhub',
  'eventgrid',
  'webhook',
  'job',
  'workflow',
  'server-logic',
  'flow-run',
  'flow-action',
  'connector',
  'render',
  'render-template',
  'read',
  'native-service',
  'form',
  'canvas',
  'internal',
]);
/** What a step kind is called in a sentence (the Why line). */
const KIND_WORDS = {
  http: 'request',
  webapi: 'Web API call',
  dataverse: 'Dataverse operation',
  permission: 'permission check',
  'plugin-stage': 'plug-in stage',
  'plugin-step': 'plug-in step',
  'sdk-call': 'SDK call',
  'custom-api': 'custom API',
  secret: 'secret read',
  'http-out': 'outbound call',
  servicebus: 'Service Bus send',
  eventhub: 'Event Hubs capture',
  eventgrid: 'Event Grid capture',
  'flow-run': 'flow run',
  'flow-action': 'flow action',
  connector: 'connector call',
  'render-template': 'template',
  'server-logic': 'server logic',
  'native-service': 'native service',
};
/** Every module, in the order of the `ui-series-<index>` colours (ui-kit.css): one distinct colour each. */
export const MODULES = Object.freeze([
  'portal',
  'webapi',
  'dataverse',
  'security',
  'plugins',
  'clr',
  'flows',
  'connectors',
  'liquid',
  'jobs',
  'secrets',
  'webhooks',
  'native',
  'customapi',
  'messaging',
]);
/** The origin hosts the runtime's trace `host` filter accepts (status.traceHosts, lib/trace-store.mjs TRACE_HOSTS). */
const hostsOf = (ctx) => {
  const state = ctx.state?.() ?? {};
  const hosts = state.status?.traceHosts ?? state.traceHosts;
  return Array.isArray(hosts) ? hosts : [];
};
const ACTOR_KINDS = new Set(['anonymous', 'contact', 'staff', 'app', 'system', 'flow', 'plugin']);
const AUDIT_KINDS = ['api', 'page', 'form', 'liquid-fetchxml', 'entity-read', 'entity-query'];
const LOG_TYPES = ['startup', 'request', 'liquid', 'data', 'plugin', 'diagnostic', 'reload'];
const LEVELS = ['off', 'summary', 'full'];
/** The tabs of the workspace: id, label, what the host must serve (null: always), the filter keys that apply. */
const TABS = Object.freeze([
  ['activities', 'Activities'],
  ['log', 'Log stream'],
  ['findings', 'Findings'],
  ['pages', 'Pages & render'],
  ['stats', 'Stats'],
]);
const TAB_IDS = new Set(TABS.map(([id]) => id));
const TRACE_KEYS = ['range', ...BAR, ...MORE];
const APPLIES = {
  activities: ['range', ...FILTERS],
  log: ['range', 'q', 'type', 'from', 'to'],
  findings: ['range', 'q', 'from', 'to'],
  pages: ['q'],
  stats: TRACE_KEYS,
};
const AUDIT_FILTERS = [
  'range',
  'result',
  'who',
  'table',
  'q',
  'hasErrors',
  'from',
  'to',
  'session',
  'auditId',
  ...AUDIT_ONLY,
];
const DETAIL_TABS = Object.freeze([
  ['steps', 'Steps'],
  ['log', 'Log & findings'],
  ['rendered', 'Rendered'],
  ['request', 'Request'],
  ['json', 'JSON'],
]);
const BREAKDOWNS = [
  ['kind', 'Kind', 'byKind'],
  ['module', 'Module', 'byModule'],
  ['entity', 'Table', 'byEntity'],
  ['operation', 'Operation', 'byOperation'],
  ['actor', 'Who', 'byActor'],
];
const SORTS = { start: 'Time', duration: 'Duration', spans: 'Steps', errors: 'Errors' };
// Short names in the menu; the (i) beside Export says what each holds.
const EXPORT_FORMATS = [
  ['bundle', 'Bundle'],
  ['bundle-otlp', 'Bundle (OTLP)'],
  ['ndjson', 'Activities NDJSON'],
  ['json', 'Activities JSON'],
  ['otlp', 'Activities OTLP'],
];
/** Span attributes holding the id of something another `_sim` view shows: a link there instead of plain text. */
const VIEW_LINKS = Object.freeze({
  runId: ['flow run', 'Flows & jobs', (id) => `#flows?${new URLSearchParams({ run: id })}`],
  jobId: ['system job', 'Data records', (id) => `#records?${new URLSearchParams({ entity: 'asyncoperation', id })}`],
  stepId: [
    'plug-in step',
    'Backend operations',
    (id) => `#operations?${new URLSearchParams({ key: 'plugin-step:' + id })}`,
  ],
});
/** Retention limits the settings change (mirage.trace; trace-settings.mjs validates the same ranges). */
const LIMITS = Object.freeze([
  ['traces', 'Retained activities', 10, 10_000],
  ['spansPerTrace', 'Steps per activity', 50, 20_000],
  ['payloadBytes', 'Payload bytes', 256, 1_048_576],
]);
/** Waterfall and tree indent stop here; deeper steps show their depth as a badge. */
const MAX_INDENT = 12;
/** Live reloads at most once per this many milliseconds (trailing). */
export const LIVE_INTERVAL_MS = 1000;
/** Log lines per fetch and at most this many event frames between history refreshes. */
const LOG_WINDOW = 500;
const chooseLazy = (condition, whenTrue, whenFalse) => {
  if (condition) return whenTrue();
  return whenFalse();
};

// The search text of a span as the trace store builds it (trace-store.mjs searchText, D-R3-15), so Find steps keeps the
// steps the list's Search filter matched: metadata, attributes and events (at most 4 KB), then the captured input and
// output JSON (at most 8 KB; level full only). Built once per span object.
const SEARCH_META = 4096;
const SEARCH_PAYLOAD = 8192;
const searchTexts = new WeakMap();
function spanSearchText(span) {
  let text = searchTexts.get(span);
  if (text !== undefined) return text;
  const parts = [
    span.name,
    span.kind,
    span.module,
    span.operation,
    span.entity,
    span.recordId,
    span.actor?.name,
    span.actor?.id,
    span.error?.code,
    span.error?.message,
    JSON.stringify(span.attributes),
  ];
  let size = parts.reduce((sum, part) => sum + (part?.length ?? 0), 0);
  for (const event of span.events ?? []) {
    if (size > SEARCH_META) break;
    const attributes = event.attributes ? JSON.stringify(event.attributes) : '';
    parts.push(event.type, event.message, attributes);
    size += (event.type?.length ?? 0) + (event.message?.length ?? 0) + attributes.length;
  }
  text = parts.filter(Boolean).join('\n').slice(0, SEARCH_META);
  const payload = [span.input, span.output]
    .filter((value) => value !== undefined)
    .map((value) => JSON.stringify(value))
    .join('\n');
  if (payload) text += `\n${payload.slice(0, SEARCH_PAYLOAD)}`;
  text = text.toLowerCase();
  searchTexts.set(span, text);
  return text;
}

const blankFilters = () => Object.fromEntries(FILTERS.map((name) => [name, '']));
const defaultSort = () => ({ by: 'start', order: 'desc' });
const stateOf = (ctx) => {
  const d = (ctx.data[ID] ??= {});
  d.filters ??= blankFilters();
  d.range ??= 'all';
  d.tab ??= 'activities';
  d.detail ??= 'steps';
  d.stepsAs ??= 'waterfall';
  d.breakdown ??= 'kind';
  d.sort ??= defaultSort();
  d.type ??= '';
  d.picked ??= [];
  d.compare ??= null;
  d.spanSearch ??= '';
  d.exportFormat ??= 'bundle';
  d.generations ??= {};
  d.keys ??= {};
  d.forced ??= new Set();
  d.queued ??= new Set();
  d.pending ??= new Map();
  d.liveParts ??= new Set();
  d.linked ??= {};
  d.lines ??= new Map();
  d.logHistory ??= [];
  return d;
};
const short = (id) => String(id ?? '').slice(0, 8);
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
/** A request failure kept as data, with the error code and the filter a 400 InvalidTraceFilter names. */
const failureOf = (error) => {
  const answer = error?.details?.error;
  return {
    ...failure(error),
    ...(typeof answer?.code === 'string' ? { code: answer.code } : {}),
    ...(typeof answer?.parameter === 'string' ? { parameter: answer.parameter } : {}),
  };
};
/** The list or stats answer that refused a filter (400 Invalid…Filter), or null. */
function refusedFilter(ctx, d) {
  const part = { activities: 'list', stats: 'stats', log: 'logs' }[tabOf(ctx, d)];
  const answer = d[part];
  return d.keys[part] === wanted(ctx, d).get(part) && answer?.status === 400 && answer.code?.endsWith('Filter')
    ? answer
    : null;
}
/** A duration in ms, s, m s or h m. */
export const duration = (ms) => {
  if (ms === null || ms === undefined) return 'running';
  const value = Number(ms);
  if (value >= 3_600_000) {
    const minutes = Math.round(value / 60_000);
    return `${Math.floor(minutes / 60)} h ${minutes % 60} m`;
  }
  if (value >= 60_000) {
    const seconds = Math.round(value / 1000);
    return `${Math.floor(seconds / 60)} m ${seconds % 60} s`;
  }
  return chooseLazy(
    value >= 1000,
    () => `${(value / 1000).toFixed(2)} s`,
    () =>
      `${chooseLazy(
        value < 10,
        () => value.toFixed(2),
        () => value.toFixed(1),
      )} ms`,
  );
};
const signed = (ms) =>
  `${chooseLazy(
    ms > 0,
    () => '+',
    () =>
      chooseLazy(
        ms < 0,
        () => '−',
        () => '±',
      ),
  )}${duration(Math.abs(ms))}`;
/** The one time format of Monitor: local HH:MM:SS.mmm, the date and UTC on hover (ui-kit.mjs `time`). */
const when = (iso) => kit.time(iso);
const resultBadge = (result) => kit.badge(result ?? 'unknown', RESULT_TONES[result] ?? 'neutral');
/** An activity's result badge, then the root step's own result when it differs (`root ok`), or `browser probe`. */
const activityResult = (summary, root) => {
  if (summary.result === summary.status) return resultBadge(summary.result);
  const label = root?.attributes?.browserProbe === true ? 'browser probe' : 'root ' + summary.status;
  return resultBadge(summary.result) + ' ' + kit.badge(label, 'neutral');
};
/** The HTTP status as a secondary badge; none without a status. */
const httpBadge = (status) =>
  Number.isInteger(Number(status)) && status !== null && status !== ''
    ? ' ' +
      kit.badge(
        'HTTP ' + status,
        chooseLazy(
          Number(status) >= 500,
          () => 'bad',
          () =>
            chooseLazy(
              Number(status) >= 400,
              () => 'warn',
              () => 'neutral',
            ),
        ),
      )
    : '';
const errorBadges = (summary, none = '0') =>
  [
    summary.errorCount ? kit.badge(plural(summary.errorCount, 'error'), 'bad') : '',
    summary.deniedCount ? kit.badge(`${summary.deniedCount} denied`, 'warn') : '',
  ]
    .filter(Boolean)
    .map((badge) => ` ${badge}`)
    .join('') || none;
/**
 * Who: the actor and the session in one phrase, `Ada Member · contact:e2e00000`, `Visitor accb980f`,
 * `Anonymous`, `Staff Ann · staff:5c1e0000`; an app, plug-in, flow or system caller by its kind and name.
 */
export function whoText(actor, session) {
  const key = session?.sessionKey ?? '';
  const visitor = session?.visitorId ?? (key.startsWith('visitor:') ? key.slice(8) : null);
  const kind = actor?.kind ?? (visitor ? 'anonymous' : null);
  if (!kind) return '—';
  if (kind === 'anonymous') return visitor ? `Visitor ${short(visitor)}` : 'Anonymous';
  const name = actor.name && String(actor.name).toLowerCase() !== kind ? actor.name : null;
  const id = actor.id ? `${kind}:${short(actor.id)}` : kind;
  return name ? `${name} · ${id}` : id;
}
/** The `who` filter value that selects this actor and session, or null. */
const whoValue = (actor, session) => {
  const key = session?.sessionKey ?? '';
  const visitor = session?.visitorId ?? (key.startsWith('visitor:') ? key.slice(8) : null);
  if ((!actor || actor.kind === 'anonymous') && visitor) return `visitor:${visitor}`;
  if (!actor?.kind) return null;
  return actor.id ? `${actor.kind}:${actor.id}` : actor.kind;
};
/** The trace filters a `who` value names: anonymous, visitor:<id>, <kind>:<id>, or a bare id (any caller kind). */
export function whoFilters(value) {
  const text = String(value ?? '').trim();
  if (!text) return {};
  if (text.toLowerCase() === 'anonymous') return { actorKind: 'anonymous' };
  const at = text.indexOf(':');
  const kind = at > 0 ? text.slice(0, at).toLowerCase() : '';
  const id = at > 0 ? text.slice(at + 1).trim() : text;
  if (kind === 'visitor') return { visitorId: id };
  if (ACTOR_KINDS.has(kind)) return id ? { actorKind: kind, actorId: id } : { actorKind: kind };
  return { actorId: text };
}
/** The contact id a `who` value names (the request audit filters by contact only), or ''. */
const whoContact = (value) => {
  const filters = whoFilters(value);
  return !filters.actorKind || filters.actorKind === 'contact' ? (filters.actorId ?? '') : '';
};
/** Colour class of a module: one distinct colour per known module, neutral grey for any other. */
const series = (module) => (MODULES.includes(module) ? `ui-series-${MODULES.indexOf(module)}` : 'ui-series-other');
const sorted = (nodes) => [...(nodes ?? [])].sort((a, b) => a.sequence - b.sequence);
const focus = (id) => globalThis.document?.getElementById(id)?.focus();
const errorText = (error) =>
  [error?.code, error?.message].filter((part) => part !== null && part !== undefined && part !== '').join(': ') ||
  'no error message';
/** A route of the portal (`/order/`), never a `/_sim` admin route or another origin. */
const pageRoute = (value) =>
  typeof value === 'string' && /^\/(?!\/)/.test(value) && !/^\/_{1,2}sim(?:\/|$)/.test(value) ? value : null;
/** The path of an http root name (`GET /order/?id=1` -> `/order/`). */
const rootPath = (name) =>
  pageRoute(
    String(name ?? '')
      .split(' ')[1]
      ?.split('?')[0] ?? '',
  );

// ---- Address <-> state
const resultList = (value) =>
  String(value ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
/** The trace-store query of the current state; a range preset becomes `from` relative to `now`. */
export function traceQuery(d, now = Date.now()) {
  const f = d.filters ?? {};
  const query = new URLSearchParams();
  const set = (name, value) => value && query.set(name, value);
  set('result', f.result);
  for (const [name, value] of Object.entries(whoFilters(f.who))) set(name, value);
  set('entity', f.table);
  set('recordId', f.recordId);
  set('host', f.host);
  set('search', f.q);
  for (const name of ['kind', 'module', 'operation', 'status', 'hasErrors', 'from', 'to', 'minDurationMs', 'portal'])
    set(name, f[name]);
  set('sessionKey', f.session);
  set('auditId', f.auditId);
  if (RANGES[d.range] && !query.has('from')) query.set('from', new Date(now - RANGES[d.range]).toISOString());
  return query;
}
/** The request-audit query of the current state (the audit-backed list): audit keys and the bar keys it knows. */
export function auditQuery(d, now = Date.now()) {
  const f = d.filters ?? {};
  const query = new URLSearchParams();
  const set = (name, value) => value && query.set(name, value);
  set('path', f.path);
  set('provider', f.provider);
  set('kind', f.auditKind);
  set('status', f.httpStatus);
  set('entity', f.table);
  set('search', f.q);
  set('contactId', whoContact(f.who));
  // A visitor (who=visitor:<id>) or a session is the browser session the audit entry names.
  const visitor = whoFilters(f.who).visitorId;
  set('sessionKey', f.session || (visitor ? `visitor:${visitor}` : ''));
  set('correlationId', f.auditId);
  const results = resultList(f.result);
  if (f.hasErrors === 'true' || f.hasErrors === 'false') {
    const failedResults = f.hasErrors === 'true';
    const selected = results.length ? results : RESULTS;
    const matching = selected.filter((result) => (result === 'error' || result === 'denied') === failedResults);
    set('outcome', matching.map((result) => RESULT_OUTCOME[result] ?? result).join(',') || 'cancelled');
  } else set('outcome', results.map((result) => RESULT_OUTCOME[result] ?? result).join(','));
  set('from', f.from ?? '');
  set('to', f.to ?? '');
  if (RANGES[d.range] && !query.has('from')) query.set('from', new Date(now - RANGES[d.range]).toISOString());
  return query;
}
/** The same trace filters over the equal-length window just before the current one; null without a start time. */
export function previousWindow(d, now = Date.now()) {
  const query = traceQuery(d, now);
  const from = Date.parse(query.get('from') ?? '');
  const to = query.has('to') ? Date.parse(query.get('to')) : now;
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return null;
  const length = to - from;
  query.set('from', new Date(from - length).toISOString());
  query.set('to', new Date(from - 1).toISOString());
  return { query, length };
}
const sortQuery = (d, query) => {
  if (d.sort.by !== 'start' || d.sort.order !== 'desc') {
    query.set('sort', d.sort.by);
    query.set('order', d.sort.order);
  }
  return query;
};
function addTraceAddress(params, state) {
  if (!state.traceId) return;
  if (state.detail && state.detail !== 'steps') params.set('detail', state.detail);
  if (state.stepsAs === 'tree') params.set('steps', 'tree');
  if (state.spanSearch) params.set('spanSearch', state.spanSearch);
  if (state.errorsOnly) params.set('errorsOnly', 'true');
}
function traceAddressPath(state) {
  return chooseLazy(
    state.traceId,
    () => `/${encodeURIComponent(state.traceId)}${state.spanId ? '/' + encodeURIComponent(state.spanId) : ''}`,
    () => '',
  );
}
/**
 * The address of a state: `activity[/<traceId>[/<spanId>]][?filters, range, tab, live, …]`. `over` replaces parts of
 * `d` (a link to another activity, span, tab or filter keeps the rest of the address).
 */
export function hashOf(d, over = {}) {
  const s = { ...d, ...over, filters: { ...d.filters, ...over.filters } };
  const params = new URLSearchParams();
  if (s.range && s.range !== 'all' && s.range !== 'custom') params.set('range', s.range);
  for (const name of FILTERS) if (s.filters[name]) params.set(name, s.filters[name]);
  if (s.tab && s.tab !== 'activities') params.set('tab', s.tab);
  if (s.type) params.set('type', s.type);
  // The display name of the Who filter (a label only, never sent to the runtime): a link from another view names it.
  if (s.filters.who && s.whoName) params.set('whoName', s.whoName);
  if (s.live) params.set('live', '1');
  if (s.reads) params.set('reads', '1');
  if (s.sort) sortQuery(s, params);
  addTraceAddress(params, s);
  if (s.compare) params.set('compare', s.compare.join(','));
  return `activity${traceAddressPath(s)}${params.size ? '?' + params : ''}`;
}
const hrefOf = (d, over) => `#${hashOf(d, over)}`;
/**
 * A `who` value in the Activity view's words: the name of a caller the page shows (list rows, the open activity), else its kind and
 * short id (`contact:e2e00000`, `Visitor accb980f`); the full value stays in the address.
 */
function whoLabel(d, value) {
  const people = [...(d.list?.items ?? []).map((item) => item.root), ...(d.tree?.spans ?? [])].filter(Boolean);
  const known = people.find((item) => whoValue(item.actor, item.session) === value);
  if (known) return whoText(known.actor, known.session);
  const filters0 = whoFilters(value);
  if (d.whoName)
    return `${d.whoName} · ${filters0.actorKind ? filters0.actorKind + ':' + short(filters0.actorId) : short(filters0.actorId ?? filters0.visitorId)}`;
  const filters = whoFilters(value);
  if (filters.visitorId) return `Visitor ${short(filters.visitorId)}`;
  if (filters.actorKind && filters.actorId) return `${filters.actorKind}:${short(filters.actorId)}`;
  return filters.actorKind ?? short(filters.actorId);
}
/** A link to an activity (and step) that keeps the current filters, tab and Live. */
const openHref = (d, traceId, spanId = null, more = {}) =>
  hrefOf(d, { traceId, spanId, detail: 'steps', spanSearch: '', errorsOnly: false, compare: null, ...more });
/** A pivot: these filters only (the range and tab stay), no open activity. */
const pivotHref = (d, filters, whoName = null) =>
  hrefOf(d, { filters: { ...blankFilters(), ...filters }, whoName, traceId: null, spanId: null, compare: null });
const syncHash = (d) => globalThis.history?.replaceState?.(null, '', `#${hashOf(d)}`);
/** `[a, b]` of a `compare=<id1>,<id2>` value; null unless it names two different ids. */
const compareOf = (value) => {
  const ids = String(value ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  return ids.length === 2 && ids[0] !== ids[1] ? ids : null;
};
function selectComparison(ctx, d, pair, refresh = false) {
  if (!refresh && pair?.join(',') === d.compare?.join(',')) return;
  // Back and Close release the same reads and trees. Forward must read the current state of both activities.
  d.pending.get('compare')?.controller.abort();
  d.pending.delete('compare');
  d.forced.delete('compare');
  d.liveParts.delete('compare');
  delete d.keys.compare;
  d.compared = null;
  d.compare = pair;
  for (const key of ['activity-compare', 'activity-compare-tree-a', 'activity-compare-tree-b'])
    Object.assign(ctx.pager(key), { page: 1, search: '' });
}
/** Filters from an address: current keys first, older keys (`entity`, `search`, `sessionKey`, actor and visitor) after. */
function filtersOf(params) {
  const filters = Object.fromEntries(FILTERS.map((name) => [name, params.get(name)?.trim() ?? '']));
  for (const [old, name] of Object.entries(ALIASES))
    if (!filters[name] && params.get(old)) filters[name] = params.get(old);
  if (!filters.who) {
    const kind = params.get('actorKind'),
      actor = params.get('actorId'),
      visitor = params.get('visitorId');
    filters.who = chooseLazy(
      visitor,
      () => `visitor:${visitor}`,
      () =>
        chooseLazy(
          kind,
          () => (actor ? `${kind}:${actor}` : kind),
          () => actor ?? '',
        ),
    );
  }
  return filters;
}

// ---- What the host serves
/** True when the host serves the /_sim/api route `route` (status.routes), else whether a Power Pages host does. */
function served(ctx, route) {
  const state = ctx.state?.() ?? {};
  const routes = state.status?.routes ?? state.routes;
  if (Array.isArray(routes))
    return routes.some((item) => {
      const path = String(item).replace(/^\/_{1,2}sim\/api/, '');
      return route === path || route.startsWith(`${path}/`) || route.startsWith(`${path}?`);
    });
  return ctx.capabilities?.()?.powerPages !== false;
}
/** true / false when the host publishes its event channels; null when it does not say. */
const channelServed = (ctx, channel) => {
  const channels = ctx.eventChannels?.();
  return Array.isArray(channels) ? channels.includes(channel) : null;
};
const auditServed = (ctx) => served(ctx, '/audit');
const logServed = (ctx) => channelServed(ctx, 'logs') ?? served(ctx, '/logs');
/** The tabs this host serves, in order. */
export function tabsFor(ctx) {
  return TABS.filter(
    ([id]) =>
      (id !== 'log' || logServed(ctx)) &&
      (id !== 'findings' || served(ctx, '/diagnostics')) &&
      (id !== 'pages' || served(ctx, '/render-sources')),
  );
}
const tabOf = (ctx, d) => (tabsFor(ctx).some(([id]) => id === d.tab) ? d.tab : 'activities');
/** Tracing is off: no new activity is recorded (the settings say so). */
const tracingOff = (d) => d.settings?.settings?.level === 'off';
/** The Activities list reads the request audit: tracing is off, or a filter only the audit knows is set. */
const auditMode = (ctx, d) => auditServed(ctx) && (tracingOff(d) || AUDIT_ONLY.some((name) => d.filters[name]));

// ---- Loading: each part is fetched when the key of what it shows changed, or when forced (Refresh, Live).
const listKey = (ctx, d) =>
  `${auditMode(ctx, d) ? 'audit' : 'trace'}|${new URLSearchParams(Object.entries(d.filters))}|${d.range}|${d.sort.by}|${d.sort.order}`;
/** The parts the current state shows, each with the key its answer must match. */
function wanted(ctx, d) {
  const parts = new Map([['settings', 'settings']]);
  const tab = tabOf(ctx, d);
  const pager = ctx.pager('activity-list');
  if (tab === 'activities') parts.set('list', `${listKey(ctx, d)}|${pager.page}|${pager.size}`);
  if (tab === 'stats') {
    parts.set('stats', `${traceQuery(d, 0)}|${d.range}`);
    parts.set('previous', `${traceQuery(d, 0)}|${d.range}`);
  }
  if (tab === 'log') parts.set('logs', `${d.type}|${d.logHistory.at(-1) ?? ''}`);
  if (
    (tab === 'findings' || (tab === 'activities' && d.list?.total === 0 && !filtered(d))) &&
    served(ctx, '/diagnostics')
  )
    parts.set('findings', 'findings');
  if (tab === 'pages') parts.set('pages', 'pages');
  addTraceParts(ctx, d, parts);
  if (d.compare) parts.set('compare', d.compare.join(','));
  if (tab === 'pages' && d.sourcesFor && d.pages?.byRoute && !refreshing(d, 'pages')) {
    const last = d.pages.byRoute[d.sourcesFor];
    parts.set(
      'pageSources',
      JSON.stringify([
        d.sourcesFor,
        last?.traceId,
        last?.latestSequence,
        last?.spanCount,
        last?.ended,
        d.sourceVersion,
      ]),
    );
  }
  return parts;
}
// A second render can arrive between starting the parent read and receiving its answer.
function refreshing(d, part) {
  return d.forced.has(part) || d.pending.has(part);
}
function addTraceParts(ctx, d, parts) {
  if (!d.traceId) return;
  parts.set('tree', d.traceId);
  if (d.detail === 'log') parts.set('detailLog', d.traceId);
  if (d.detail === 'request' && auditServed(ctx)) parts.set('request', d.traceId);
  // Refresh and Live may add spans to the same trace. Resolve the new tree once it arrives.
  if (
    d.detail === 'rendered' &&
    served(ctx, '/render-sources') &&
    d.tree?.trace?.traceId === d.traceId &&
    !refreshing(d, 'tree')
  )
    parts.set('sources', `${d.generations.tree}|${d.sourceVersion}`);
}
async function reload(ctx, parts = []) {
  const d = stateOf(ctx);
  for (const part of parts) d.forced.add(part);
  d.queued.add('*');
  cancelObsolete(d, wanted(ctx, d));
  if (d.reloading) return d.reloading;
  d.reloading = (async () => {
    while (d.queued.size) {
      d.queued.clear();
      await view.load(ctx);
      if (viewActive(ctx)) ctx.render?.();
    }
  })().finally(() => {
    d.reloading = null;
  });
  return d.reloading;
}
const viewActive = (ctx) => (ctx.view?.() ?? ID) === ID;

/** Stop reads whose result would be discarded. In particular, a slow tab must not hold up the one selected next. */
function cancelObsolete(d, parts) {
  for (const [part, job] of d.pending) {
    if (job.key === parts.get(part)) continue;
    job.controller.abort();
    d.pending.delete(part);
  }
}

function loadPart(ctx, d, part, key, now) {
  const existing = d.pending.get(part);
  if (existing) return existing.done;
  d.forced.delete(part);
  const stamp = (d.generations[part] = (d.generations[part] ?? 0) + 1);
  const controller = new AbortController();
  const done = FETCHERS[part](ctx, d, now, controller.signal)
    .then((value) => {
      if (!controller.signal.aborted && viewActive(ctx)) keepLoadAnswer(ctx, d, part, key, stamp, value);
    })
    .finally(() => {
      if (d.pending.get(part)?.controller === controller) d.pending.delete(part);
    });
  d.pending.set(part, { key, controller, done });
  return done;
}

const get = (ctx, path, signal) => ctx.request(path, { signal }).catch(failureOf);
/** One page of the audit for `traceId` (ids as a comma list); page 1 is the first request, later pages name theirs. */
const auditPage = (traceId, page) =>
  new URLSearchParams({ traceId, pageSize: '100', ...(page > 1 ? { page: String(page) } : {}) });
/** The most audit pages one read of a trace list or a Request tab asks for; a longer audit is incomplete. */
const AUDIT_PAGE_LIMIT = 20;
/**
 * Every audit entry of `traceId`, page by page (ADM-4): the answer of the first page with the entries of the pages read
 * and `complete`. A first page that cannot be read is the error answer. A later page that cannot be read, a page past
 * AUDIT_PAGE_LIMIT, or a read that `current` reports superseded keeps the entries of the pages before it, with complete
 * false.
 */
async function auditEntries(ctx, traceId, current = () => true, signal) {
  const first = await get(ctx, `/audit?${auditPage(traceId, 1)}`, signal);
  if (first.error) return first;
  const entries = [...(first.items ?? [])];
  const pageCount = first.pageCount ?? 1;
  for (let page = 2; page <= Math.min(pageCount, AUDIT_PAGE_LIMIT); page++) {
    if (!current()) return { ...first, items: entries, complete: false };
    const answer = await get(ctx, `/audit?${auditPage(traceId, page)}`, signal);
    if (answer.error) return { ...first, items: entries, complete: false };
    entries.push(...(answer.items ?? []));
  }
  return { ...first, items: entries, complete: pageCount <= AUDIT_PAGE_LIMIT };
}
/**
 * Whether the load of `part` that starts now is still the one the view shows: a newer load of the part, a moved address
 * or a view that is no longer active supersedes it (the tests keepLoadAnswer applies to the answer).
 */
function loadCurrent(ctx, d, part) {
  const stamp = d.generations[part];
  const key = wanted(ctx, d).get(part);
  return () => d.generations[part] === stamp && wanted(ctx, d).get(part) === key && (ctx.view?.() ?? ID) === ID;
}
/** The audit entries of the listed traces, grouped by trace id: { byTrace, complete }, or null when no page was read. */
async function auditOf(ctx, items, current, signal) {
  if (!items.length || !auditServed(ctx)) return null;
  const answer = await auditEntries(ctx, items.map((item) => item.traceId).join(','), current, signal);
  if (answer.error) return null;
  const byTrace = {};
  for (const entry of answer.items) {
    byTrace[entry.traceId] ??= [];
    byTrace[entry.traceId].push(entry);
  }
  for (const group of Object.values(byTrace)) group.sort((a, b) => a.sequence - b.sequence);
  return { byTrace, complete: answer.complete };
}
async function fetchList(ctx, d, now, signal) {
  const current = loadCurrent(ctx, d, 'list');
  const pager = ctx.pager('activity-list');
  const paging = { page: String(pager.page || 1), pageSize: String(pager.size || kit.PAGE_SIZES[0]) };
  if (auditMode(ctx, d)) {
    const query = new URLSearchParams({ ...paging, ...Object.fromEntries(auditQuery(d, now)) });
    const answer = await get(ctx, `/audit?${query}`, signal);
    return { mode: 'audit', ...answer };
  }
  const query = sortQuery(d, traceQuery(d, now));
  for (const [name, value] of Object.entries(paging)) query.set(name, value);
  const answer = await get(ctx, `/trace?${query}`, signal);
  if (answer.error || !Array.isArray(answer.items)) return { mode: 'trace', ...answer };
  const audit = current() ? await auditOf(ctx, answer.items, current, signal) : null;
  return {
    mode: 'trace',
    ...answer,
    rangeFrom: RANGES[d.range] && !d.filters.from ? query.get('from') : null,
    audit: audit?.byTrace ?? null,
    auditComplete: audit?.complete ?? true,
  };
}
/** The newest activity of each portal route (traces with a render step), for Pages & render. */
async function fetchPages(ctx, signal) {
  const answer = await get(ctx, '/trace?kind=render&pageSize=200', signal);
  if (answer.error) return answer;
  const byRoute = {};
  for (const item of answer.items ?? []) {
    const route = rootPath(item.root?.name);
    if (route && !byRoute[route]) byRoute[route] = item;
  }
  return { byRoute, complete: (answer.pageCount ?? 1) <= 1 };
}
// The view replaces d.keys on leave. Keep at most the two visible trees' references for this visit.
const sourceLookups = new WeakMap();
// Steps and other detail tabs need no source read, but switching traces must still end the old lookup.
function clearTrace(d) {
  delete sourceLookups.get(d.keys)?.sources;
  d.tree = null;
  d.children = null;
  d.copied = null;
  d.linked = {};
  d.detailLog = d.request = d.sources = null;
}
function resetSources(d) {
  sourceLookups.delete(d.keys);
  d.sourceVersion = (d.sourceVersion ?? 0) + 1;
}
function sourceIndex(d, part, tree, refs) {
  if (!sourceLookups.has(d.keys)) sourceLookups.set(d.keys, {});
  const lookups = sourceLookups.get(d.keys);
  const traceId = tree?.trace?.traceId;
  const previous = lookups[part];
  const index = traceId && previous?.traceId === traceId ? previous.index : new Map();
  for (const id of index.keys()) if (!refs.has(id)) index.delete(id);
  lookups[part] = { traceId, index };
  return index;
}
/** /render-sources accepts at most 100 references. Read one batch at a time so moving away stops the rest. */
const SOURCE_BATCH_SIZE = 100;
async function fetchSources(ctx, d, part, tree, signal) {
  if (signal.aborted) return { items: [], missing: [] };
  const refs = new Set(
    (tree?.spans ?? []).map((span) => span.attributes?.sourceRefId).filter((ref) => typeof ref === 'string' && ref),
  );
  const index = sourceIndex(d, part, tree, refs);
  const pending = [...refs].filter((ref) => !index.has(ref));
  let failure;
  for (let start = 0; start < pending.length && !signal.aborted; start += SOURCE_BATCH_SIZE) {
    const query = new URLSearchParams({ refs: pending.slice(start, start + SOURCE_BATCH_SIZE).join(',') });
    const batch = await get(ctx, `/render-sources?${query}`, signal);
    if (signal.aborted) break;
    if (batch.error) {
      failure = batch;
      break;
    }
    // Record only confirmed answers. Live can interrupt a read between batches and resume with the next tree.
    for (const item of batch.items ?? []) index.set(item.id, item);
    for (const id of batch.missing ?? []) index.set(id, null);
  }
  return {
    items: [...index.values()].filter(Boolean),
    missing: [...refs].filter((ref) => index.get(ref) === null),
    failure,
    remaining: refs.size - index.size,
  };
}
const FETCHERS = {
  settings: (ctx, _d, _now, signal) => get(ctx, '/trace/settings', signal),
  list: fetchList,
  stats: (ctx, d, now, signal) => {
    const query = traceQuery(d, now);
    return get(ctx, `/trace/stats${query.size ? '?' + query : ''}`, signal);
  },
  previous: async (ctx, d, now, signal) => {
    const previous = previousWindow(d, now);
    return previous
      ? { ...(await get(ctx, `/trace/stats?${previous.query}`, signal)), length: previous.length }
      : { none: true };
  },
  logs: (ctx, d, _now, signal) => {
    const query = new URLSearchParams({ limit: String(LOG_WINDOW) });
    if (d.type) query.set('type', d.type);
    if (d.logHistory.length) query.set('before', d.logHistory.at(-1));
    return get(ctx, `/logs?${query}`, signal);
  },
  findings: (ctx, _d, _now, signal) => get(ctx, '/diagnostics', signal),
  pages: (ctx, _d, _now, signal) => fetchPages(ctx, signal),
  tree: (ctx, d, _now, signal) => get(ctx, `/trace/id/${encodeURIComponent(d.traceId)}`, signal),
  detailLog: async (ctx, d, _now, signal) => {
    const traceId = d.traceId;
    const [logs, findings] = await Promise.all([
      logServed(ctx) ? get(ctx, `/logs?${new URLSearchParams({ traceId, limit: String(LOG_WINDOW) })}`, signal) : null,
      served(ctx, '/diagnostics') ? get(ctx, `/diagnostics?${new URLSearchParams({ traceId })}`, signal) : null,
    ]);
    return { logs, findings };
  },
  request: (ctx, d, _now, signal) => auditEntries(ctx, d.traceId, loadCurrent(ctx, d, 'request'), signal),
  sources: (ctx, d, _now, signal) => fetchSources(ctx, d, 'sources', d.tree, signal),
  compare: async (ctx, d, _now, signal) =>
    Object.fromEntries(
      await Promise.all(
        d.compare.map(async (id) => [id, await get(ctx, `/trace/id/${encodeURIComponent(id)}`, signal)]),
      ),
    ),
  pageSources: async (ctx, d, _now, signal) => {
    const route = d.sourcesFor;
    const item = d.pages?.byRoute?.[route];
    if (!item) return { route, items: [], missing: [] };
    const tree = await get(ctx, `/trace/id/${encodeURIComponent(item.traceId)}`, signal);
    if (tree.error) return { route, ...tree };
    return {
      route,
      traceId: item.traceId,
      spans: tree.spans,
      ...(await fetchSources(ctx, d, 'pageSources', tree, signal)),
    };
  },
};
// Where each part's answer is kept in the view state.
const SLOTS = { compare: 'compared', pageSources: 'pageSourcesAnswer' };

// ---- Live: the trace channel (ended activities; the open activity's steps) and the log channel.
const streams = {};
/** Queue `parts` for one trailing reload at most every LIVE_INTERVAL_MS. */
function schedule(ctx, d, parts, renderOnly = false) {
  if (!parts.length && !renderOnly) return;
  for (const part of parts) d.liveParts.add(part);
  if (d.liveTimer) return;
  d.liveTimer = setTimeout(() => {
    d.liveTimer = null;
    const next = [...d.liveParts];
    d.liveParts.clear();
    if (d.live && viewActive(ctx)) void reload(ctx, next);
  }, LIVE_INTERVAL_MS);
}
const frameOf = (event) => {
  try {
    return JSON.parse(event.data);
  } catch {
    return null;
  }
};
/** Opens (or keeps) the stream `name` at `url`; a stream at another url is closed first. */
function open(ctx, d, name, url, listen) {
  if (streams[name]?.url === url) return;
  close(name);
  if (typeof globalThis.EventSource !== 'function') return;
  const stream = new globalThis.EventSource(url);
  streams[name] = { url, stream };
  d.liveStatus = 'Connecting…';
  stream.addEventListener('open', () => {
    if (!viewActive(ctx) || streams[name]?.stream !== stream) return;
    d.liveStatus = 'Streaming';
    ctx.render?.();
  });
  stream.addEventListener('error', () => {
    if (!viewActive(ctx) || streams[name]?.stream !== stream) return;
    // An HTTP error answer (404 on a host without the stream) closes the stream for good; a dropped one reconnects.
    if (stream.readyState === globalThis.EventSource.CLOSED) return refused(ctx, d, name, url);
    d.liveStatus = 'Reconnecting…';
    ctx.render?.();
  });
  listen(stream);
}
function close(name) {
  streams[name]?.stream.close();
  delete streams[name];
}
function liveSummary(ctx, d) {
  return { activities: ['list'], stats: ['stats', 'previous'], pages: ['pages'] }[tabOf(ctx, d)] ?? [];
}
const traceRunning = (trace) => trace?.status === 'running' || trace?.ended === false;
// Trace streams send future events only. New work may have started and finished while disconnected.
function catchUp(ctx, d) {
  const parts = liveSummary(ctx, d);
  if (d.compare?.some((id) => traceRunning(d.compared?.[id]?.trace))) parts.push('compare');
  if (d.traceId && traceRunning(d.tree?.trace)) parts.push('tree', 'detailLog', 'request');
  schedule(ctx, d, parts);
}

/** The streams the state needs: Live on, the trace channel served; the log channel on the Log stream tab. */
function follow(ctx, d) {
  if (!viewActive(ctx) || !d.live || channelServed(ctx, 'trace') === false) {
    for (const name of Object.keys(streams)) close(name);
    return;
  }
  const tab = tabOf(ctx, d);
  open(ctx, d, 'trace', '/__sim/events?channels=trace&events=trace-end', (stream) => {
    // The Power Pages host includes the current revision on connect and on source reload.
    const revision = (event) => {
      if (streams.trace?.stream !== stream) return;
      const before = d.sourceRevision;
      d.sourceRevision = event.data;
      if (before === event.data || (before === undefined && event.type === 'ready')) return;
      resetSources(d);
      // Pausing Live clears the event timer. An already invalidated lookup must still finish.
      if (d.detail === 'rendered' || d.sourcesFor) void reload(ctx);
    };
    stream.addEventListener('ready', revision);
    stream.addEventListener('reload', revision);
    stream.addEventListener('trace', (event) => {
      const frame = frameOf(event);
      if (frame?.type === 'connected') return catchUp(ctx, d);
      if (frame?.type !== 'trace-end') return;
      const parts = liveSummary(ctx, d);
      if (d.compare?.includes(frame.trace?.traceId)) parts.push('compare');
      if (frame.trace?.traceId && frame.trace.traceId === d.traceId) parts.push('tree', 'detailLog', 'request');
      schedule(ctx, d, parts);
    });
  });
  if (d.traceId && d.tree?.trace?.status === 'running')
    open(
      ctx,
      d,
      'steps',
      `/__sim/events?channels=trace&events=span-end&traceId=${encodeURIComponent(d.traceId)}`,
      (s) =>
        s.addEventListener('trace', (event) => {
          const frame = frameOf(event);
          if (frame?.type === 'span-end' && frame.span?.traceId === d.traceId) schedule(ctx, d, ['tree']);
        }),
    );
  else close('steps');
  // With tracing off no activity ends, so the list (the request audit then) follows the log channel's request lines.
  const auditLive = tab === 'activities' && auditMode(ctx, d);
  if ((tab === 'log' || tab === 'findings' || auditLive) && logServed(ctx))
    open(ctx, d, 'log', '/__sim/events?channels=logs', (stream) =>
      stream.addEventListener('log', (event) => {
        const line = frameOf(event);
        if (!line || !Number.isFinite(line.sequence)) return;
        if (line.type === 'connected') {
          if (tabOf(ctx, d) === 'log' && !d.logHistory.length && line.sequence > (d.logs?.latestSequence ?? 0))
            schedule(ctx, d, ['logs']);
          return;
        }
        const logTab =
          tabOf(ctx, d) === 'log' && !d.logHistory.length && (!d.type || d.type.split(',').includes(line.type));
        if (logTab) keepLine(d, line);
        const audited = AUDITED_LINES.has(line.type) && tabOf(ctx, d) === 'activities' && auditMode(ctx, d);
        const needs = audited ? ['list'] : [];
        if (line.type === 'diagnostic' && tabOf(ctx, d) === 'findings') needs.push('findings');
        schedule(ctx, d, needs, logTab);
      }),
    );
  else close('log');
}
/** The log line types that carry a finished request audit entry. */
const AUDITED_LINES = new Set(['request', 'liquid', 'data']);
/** What Live is doing: streaming, or why the list cannot follow (tracing off on a host without the log channel). */
function liveText(ctx, d, unavailable) {
  if (unavailable) return 'This host does not stream activity.';
  if (!d.live) return '';
  if (tracingOff(d) && tabOf(ctx, d) === 'activities')
    return logServed(ctx)
      ? `Following the request audit · ${d.liveStatus ?? 'Connecting…'}`
      : 'Turn on tracing in Tools › Tracing settings to use Live.';
  return d.liveStatus ?? 'Connecting…';
}
/** Keep one window of event frames (arrive in sequence order). The history API owns older lines. */
function keepLine(d, line) {
  d.lines.set(line.sequence, line);
  if (d.lines.size > LOG_WINDOW) d.lines.delete(d.lines.keys().next().value);
}
function stopLive(d) {
  for (const name of Object.keys(streams)) close(name);
  if (!d) return;
  d.liveStatus = 'Off';
  clearTimeout(d.liveTimer);
  d.liveTimer = null;
  d.liveParts?.clear();
}
/** Live turns off with a notice: a host that does not say which channels it streams is asked once (404 or not). */
async function refused(ctx, d, name, url) {
  if (streams[name]?.url !== url) return;
  stopLive(d);
  d.live = false;
  syncHash(d);
  let status = null;
  if (channelServed(ctx, name === 'log' ? 'logs' : 'trace') === null)
    try {
      const response = await fetch(url, { cache: 'no-store', headers: { accept: 'text/event-stream' } });
      status = response.status;
      response.body?.cancel().catch(() => {});
    } catch {
      // Unreachable host: the notice below says the stream closed.
    }
  if (d.live || !viewActive(ctx)) return;
  d.liveRefused = chooseLazy(
    status === 404,
    () =>
      `This host does not serve the live stream (${url.replace('/__sim/', '/_sim/')}). Refresh to see new activity.`,
    () =>
      `The live stream closed${status && status !== 200 ? ' (HTTP ' + status + ')' : ''}. Select Live to connect again, or refresh.`,
  );
  ctx.render?.();
}

// ---- Filter bar
/**
 * One filter field with its label and help: in the bar an (i) beside the label (the bar stays one row), in More
 * filters a visible note. Either way the control is described by `<id>-help` (help-content `activity.filters`).
 */
function field(ctx, id, name, control, { tip = false, key = 'activity.filters' } = {}) {
  const d = stateOf(ctx);
  // An audit-only field on Activities is how the user switches the list to the request audit.
  const visible = appliesToTab(ctx, d, name);
  const text = helpEntry(ctx, key).fields?.[name] ?? '';
  const described = text ? ` aria-describedby="${id}-help"` : '';
  const help = text && tip ? kit.info({ id: `${id}-help`, label: `About ${LABELS[name]}`, text }) : '';
  return (
    `<div${visible ? '' : ' hidden'}><label for="${id}">${e(LABELS[name])}</label>${help}${control(described)}` +
    `${text && !tip ? kit.fieldHelp(id, text) : ''}</div>`
  );
}
function select(ctx, id, name, options, value, { attrs = '', ...help } = {}) {
  if (value && !options.some(([option]) => String(value) === option))
    options = [...options, [String(value), `${value} (not a listed value)`]];
  const choices = options
    .map(
      ([option, text]) =>
        `<option value="${e(option)}"${String(value) === option ? ' selected' : ''}>${e(text)}</option>`,
    )
    .join('');
  return field(
    ctx,
    id,
    name,
    (described) => `<select id="${id}" name="${name}" data-activity-select${described}${attrs}>${choices}</select>`,
    help,
  );
}
const anyOf = (label, values) => [['', label], ...values.map((value) => [value, value])];
function input(ctx, id, name, value, { type = 'text', extra = '', ...help } = {}) {
  return field(
    ctx,
    id,
    name,
    (described) => `<input id="${id}" name="${name}" type="${type}" value="${e(value)}"${described}${extra}>`,
    help,
  );
}
/** `datetime-local` value (local wall time, seconds) of an ISO time; empty for anything else. */
const localInput = (iso) => {
  const at = Date.parse(iso);
  return Number.isFinite(at) ? new Date(at - new Date(at).getTimezoneOffset() * 60_000).toISOString().slice(0, 19) : '';
};
const FAILED = 'error,denied';
/**
 * The open tab's one-click filter, a chip like any filter that a second click clears: Errors & denied (the Result
 * filter) where Result applies, Startup (the log type) on the Log stream.
 */
const SEARCH_LABELS = {
  activities: 'Search activities',
  log: 'Search log lines',
  findings: 'Search findings',
  pages: 'Search pages',
  stats: 'Search steps',
};
/**
 * The open tab's quick text filter, inline in the toolbar row: the `q=` filter of the address, part of the
 * Filters form (`form=`), applied with Enter or when it is left; the drawer holds every other filter.
 */
function searchBox(tab, d) {
  const label = SEARCH_LABELS[tab] ?? 'Search';
  return `<input type="search" id="activity-q" name="q" form="${FILTER_FORM}" class="ui-activity-search" data-activity-search value="${e(d.filters.q)}" aria-label="${e(label)}" aria-keyshortcuts="/" placeholder="${e(label)}…">`;
}
function quickFilter(tab, d) {
  if (tab === 'log')
    return `<button type="button" class="ui-button ui-small" id="activity-startup" data-activity-action="startup" aria-pressed="${d.type === 'startup'}" aria-label="Startup lines only">Startup</button>`;
  return APPLIES[tab]?.includes('result')
    ? `<button type="button" class="ui-button ui-small" id="activity-errors" data-activity-action="errors" aria-pressed="${d.filters.hasErrors === 'true'}" aria-label="Errors and denied only">Errors &amp; denied</button>`
    : '';
}
const RESULT_CHOICES = [['', 'Any result'], [FAILED, 'error or denied'], ...RESULTS.map((result) => [result, result])];
/** More filters: `active` counts its set filters; it is open when asked, while one is set, or when one was refused. */
function moreState(ctx, d) {
  const names = [...MORE, ...AUDIT_ONLY].filter((name) => appliesToTab(ctx, d, name));
  const active = names.filter((name) => d.filters[name]).length;
  const refused = refusedFilter(ctx, d)?.parameter;
  return { active, open: d.more ?? (active > 0 || names.includes(STORE_NAMES[refused] ?? refused)) };
}
function filterBar(ctx, d) {
  const f = d.filters;
  const tab = tabOf(ctx, d);
  const { active, open: moreOpen } = moreState(ctx, d);
  const tip = { tip: true };
  const ranges = [
    ...Object.entries(RANGE_LABELS),
    ['all', 'All retained'],
    ...(d.range === 'custom' ? [['custom', 'Custom (from / to)']] : []),
  ];
  const bar =
    select(ctx, 'activity-range', 'range', ranges, d.range, tip) +
    select(ctx, 'activity-result', 'result', RESULT_CHOICES, f.result, tip) +
    input(ctx, 'activity-who', 'who', f.who, { extra: ' placeholder="contact:…, visitor:…"', ...tip }) +
    input(ctx, 'activity-table', 'table', f.table, { extra: ' placeholder="Table logical name"', ...tip }) +
    input(ctx, 'activity-record', 'recordId', f.recordId, tip) +
    select(ctx, 'activity-host', 'host', anyOf('Any host', hostsOf(ctx)), f.host, tip) +
    // The Log stream's type is a filter like the others (it applies to that tab only; its chip says so elsewhere).
    (logServed(ctx)
      ? select(ctx, 'activity-log-type', 'type', anyOf('Every type', LOG_TYPES), d.type, {
          tip: true,
          key: 'activity.log',
        })
      : '');
  const moreFields =
    select(ctx, 'activity-kind', 'kind', anyOf('Any step kind', KINDS), f.kind) +
    select(ctx, 'activity-module', 'module', anyOf('Any module', MODULES), f.module) +
    input(ctx, 'activity-operation', 'operation', f.operation) +
    select(ctx, 'activity-status', 'status', anyOf('Any step result', RESULTS), f.status) +
    select(
      ctx,
      'activity-has-errors',
      'hasErrors',
      [
        ['', 'Failed or not'],
        ['true', 'Failed: a step errored or was denied'],
        ['false', 'Not failed'],
      ],
      f.hasErrors,
    ) +
    input(ctx, 'activity-from', 'from', localInput(f.from), { type: 'datetime-local', extra: ' step="1"' }) +
    input(ctx, 'activity-to', 'to', localInput(f.to), { type: 'datetime-local', extra: ' step="1"' }) +
    input(ctx, 'activity-min-duration', 'minDurationMs', f.minDurationMs, {
      type: 'number',
      extra: ' min="0" step="any"',
    }) +
    input(ctx, 'activity-session', 'session', f.session) +
    input(ctx, 'activity-portal', 'portal', f.portal) +
    input(ctx, 'activity-audit-id', 'auditId', f.auditId) +
    input(ctx, 'activity-path', 'path', f.path) +
    select(ctx, 'activity-provider', 'provider', anyOf('Any provider', ['local', 'live']), f.provider) +
    select(ctx, 'activity-audit-kind', 'auditKind', anyOf('Any audit kind', AUDIT_KINDS), f.auditKind) +
    select(
      ctx,
      'activity-http-status',
      'httpStatus',
      anyOf('Any HTTP status', ['2xx', '3xx', '4xx', '5xx', 'pending']),
      f.httpStatus,
    );
  const activeCount = active ? ' (' + active + ')' : '';
  const toggle =
    tab === 'pages'
      ? ''
      : `<button type="button" class="ui-link-button" id="activity-more" data-activity-action="more" aria-expanded="${moreOpen}" aria-controls="activity-more-filters">More filters${activeCount}</button>`;
  const note =
    tab === 'pages' ? '<p class="ui-help">Use Search pages in the toolbar to find a page by name or path.</p>' : '';
  // A choice applies at once, a text field when it changes or on Enter; Apply (the drawer's footer) submits the form.
  return (
    `<form id="${FILTER_FORM}" class="ui-form ui-activity-filters" data-activity-filters role="search" aria-label="Activity filters">` +
    `${note}<div class="ui-activity-fields">${bar}</div>${toggle}` +
    `<div class="ui-activity-more" id="activity-more-filters"${moreOpen ? '' : ' hidden'}><div class="ui-activity-fields">${moreFields}</div></div>` +
    '</form>'
  );
}
/** The filter drawer (kit.filterDrawer): the form, then Apply and Clear all. */
const DRAWER = 'activity-filter-drawer';
function drawerOf(ctx, d) {
  return kit.filterDrawer({
    id: DRAWER,
    title: 'Filters',
    body: filterBar(ctx, d),
    footer:
      `<button type="submit" form="${FILTER_FORM}" id="activity-apply" class="ui-button ui-primary ui-small">Apply</button> ` +
      '<button type="button" class="ui-button ui-small" id="activity-clear-drawer" data-activity-action="clear-filters">Clear all</button>',
  });
}
/** The number of active filters: the Filters button shows it. */
const activeFilters = (d) =>
  FILTERS.filter((name) => d.filters[name]).length + (RANGES[d.range] ? 1 : 0) + (d.type ? 1 : 0);
/** The banner of a filter the runtime refused: which filter, why, and a way to remove it. */
function invalidFilter(ctx, d) {
  const refused = refusedFilter(ctx, d);
  if (!refused) return '';
  const store = STORE_NAMES;
  const name = store[refused.parameter] ?? refused.parameter ?? '';
  const known = FILTERS.includes(name) || name === 'type';
  const label = known ? `${LABELS[name]} (${name})` : name || 'a';
  const value = name === 'type' ? d.type : d.filters[name];
  return (
    kit.notice(
      `The ${label} filter${known && value ? ' value "' + value + '"' : ''} is not valid: ${refused.error}`,
      'bad',
    ) +
    (known
      ? `<p><button type="button" class="ui-button ui-small" id="activity-unfilter-invalid" data-activity-unfilter="${e(name)}">Remove the ${e(LABELS[name])} filter</button></p>`
      : '')
  );
}
const tabLabel = (id) => TABS.find(([tab]) => tab === id)?.[1] ?? id;
function appliesToTab(ctx, d, name) {
  const tab = tabOf(ctx, d);
  if (AUDIT_ONLY.includes(name) && !auditServed(ctx)) return false;
  return (tab === 'activities' && auditMode(ctx, d) ? AUDIT_FILTERS : APPLIES[tab]).includes(name);
}
/** The active filters as removable chips; one that does not apply to the open tab is dimmed and says so. */
function chips(ctx, d) {
  const tab = tabOf(ctx, d);
  const items = FILTERS.filter((name) => d.filters[name]).map((name) => [
    name,
    `${LABELS[name]}: ${chooseLazy(
      name === 'from' || name === 'to',
      () => kit.clock(d.filters[name]) || d.filters[name],
      () =>
        chooseLazy(
          name === 'who',
          () => whoLabel(d, d.filters.who),
          () => d.filters[name],
        ),
    )}`,
  ]);
  if (RANGES[d.range]) items.unshift(['range', RANGE_LABELS[d.range]]);
  if (d.type) items.push(['type', `${LABELS.type}: ${d.type}`]);
  if (!items.length) return '';
  return (
    `<div class="ui-chips" role="group" aria-label="Active filters">${items
      .map(([name, text]) => {
        const applies = appliesToTab(ctx, d, name);
        const note = applies ? '' : ` (does not apply to ${tabLabel(tab)})`;
        return `<button type="button" class="ui-chip${applies ? '' : ' is-dimmed'}" id="activity-chip-${e(name)}" data-activity-unfilter="${e(name)}" aria-label="Remove filter ${e(text)}${e(note)}"${applies ? '' : ' title="Does not apply to ' + e(tabLabel(tab)) + '"'}>${e(text)} <span aria-hidden="true">×</span></button>`;
      })
      .join('')}` +
    '<button type="button" class="ui-button ui-small" id="activity-clear-all" data-activity-action="clear-filters">Clear all</button></div>'
  );
}
/** The line under the bar: the zone, named once, and what the list holds. */
const summaryText = () => `Times local (${kit.utcOffset()})`;

// ---- Activities
/** A column the runtime sorts by (kit.dataTable renders the header button, ▲/▼ and aria-sort). */
const sortColumn = (d, by, column) => ({ ...column, label: SORTS[by], sortKey: by });
/** The list's place in the bottom controls: the view's own actions, then the zone and count summary. */
const footOf = (actions) => `${actions}<span class="ui-page-summary">${e(summaryText())}</span>`;
/** Every result with its meaning: the (i) of the Result column (no permanent legend under the list). */
const RESULT_HELP =
  RESULTS.map((result) => `${result}: ${RESULT_MEANINGS[result]}.`).join(' ') +
  ' An activity reads error or denied when any of its steps did, even when its page answered HTTP 200; a second badge then names the root step’s own result (root ok). A browser’s own probe for a missing icon reads ok.';
/** The audit facts of an activity: provider, rows returned, the portal error code (from its root audit entry). */
function auditFacts(entries, auditId) {
  const root = entries?.find((entry) => entry.id === auditId) ?? entries?.find((entry) => !entry.parentId);
  if (!root) return { root: null, reads: entries ?? [] };
  return { root, reads: (entries ?? []).filter((entry) => entry !== root) };
}
const factsText = (root, reads) =>
  [
    root?.provider,
    Number.isInteger(root?.rowCount) ? plural(root.rowCount, 'row') : null,
    reads.length ? plural(reads.length, 'read') : null,
    root?.error?.portalCode ? `portal ${root.error.portalCode}` : null,
  ].filter(Boolean);
/** The error of a row: the first failed step's code and message, else the audit error (a 500 always shows a code). */
const rowError = (item, root) => {
  const error = item.firstError ?? root?.error ?? null;
  if (!error) return '';
  const code = error.code ?? root?.error?.code;
  const text = `${item.firstError?.name ? item.firstError.name + ': ' : ''}${errorText({ ...error, code })}`;
  return `<span class="ui-help ui-trace-error" title="${e(text)}">${e(text)}</span>`;
};
/**
 * Who of an audit entry: the contact by kind and short id, a visitor by its id when the entry names one, else
 * Anonymous; a contact or visitor is a link that filters by exactly that caller.
 */
function auditWho(d, entry) {
  const contact = entry.identity?.contactId;
  const visitor =
    entry.visitorId ?? (String(entry.sessionKey ?? '').startsWith('visitor:') ? entry.sessionKey.slice(8) : null);
  if (contact) return whoLink(d, { kind: 'contact', id: contact, name: entry.identity?.name ?? null }, null);
  if (visitor) return whoLink(d, { kind: 'anonymous' }, { visitorId: visitor });
  return 'Anonymous';
}
/**
 * The bottom controls of a tab's list: its own controls, the tab's (i) and the zone/summary on the left,
 * the count, rows per page and pager on the right (only when the list pages).
 */
function bottomBar(ctx, tab, controls, pager) {
  return (
    `<div class="ui-activity-listbar"><div class="ui-toolbar">${controls}${tabHelp(ctx, tab)}<span class="ui-page-summary">${e(summaryText())}</span></div>` +
    `${pager ? kit.tableTools(pager.key, pager.page, { searchable: false }) : ''}</div>`
  );
}
/** A field's help behind an (i), describing the control whose aria-describedby names `id`. */
function tip(ctx, id, key, name, label) {
  const text = helpEntry(ctx, key).fields?.[name] ?? '';
  return text ? kit.info({ id, label, text }) : '';
}
/** A tab's help behind an (i) (the list starts at once under the tabs). */
function tabHelp(ctx, tab) {
  const entry = helpEntry(ctx, `${ID}.${tab}`);
  const docs = entry.doc ? [kit.docLink(entry.doc, ctx.docs?.() ?? {})] : [];
  return entry.intro
    ? kit.info({ id: `help-activity-${tab}`, label: `About ${tabLabel(tab)}`, text: entry.intro, docs })
    : '';
}
/** Who as a link that filters by exactly this caller; the full id is its title. */
function whoLink(d, actor, session) {
  const text = whoText(actor, session);
  const value = whoValue(actor, session);
  return value
    ? `<a class="ui-activity-who" href="${e(pivotHref(d, { who: value }, actor?.name ?? null))}" title="${e('Only activities of ' + value)}">${e(text)}</a>`
    : e(text);
}
function emptyGuide(ctx, d) {
  const portal = ctx.capabilities?.()?.powerPages !== false ? (ctx.links?.()?.powerPages ?? '/') : null;
  // Startup findings: those raised outside any activity (no traceId), the ones a person has not caused yet.
  const findings = Array.isArray(d.findings?.diagnostics)
    ? d.findings.diagnostics.filter((item) => !item.traceId).length
    : null;
  const steps = [
    portal
      ? `<li><a href="${e(portal)}" target="_blank" rel="noopener">Open the portal ↗</a></li>`
      : '<li>Call this runtime’s Web API or open one of its apps.</li>',
    served(ctx, '/personas') ? '<li><a href="#access">Sign in as a test person ↗</a></li>' : '',
    `<li>Activity appears here${d.live ? ' live' : ': select Live to follow it, or Refresh'}.</li>`,
  ].join('');
  return (
    `<div class="ui-empty-guide" data-table-empty="activity-list"><p><strong>Nothing recorded yet.</strong>${tabHelp(ctx, 'activities')}</p><ol>${steps}</ol>` +
    (findings !== null
      ? `<p>Startup findings (${e(findings)}) are under <a href="${e(hrefOf(d, { tab: 'findings', traceId: null, spanId: null }))}">Findings</a>.</p>`
      : '') +
    '</div>'
  );
}
const filtered = (d) => FILTERS.some((name) => d.filters[name]) || Boolean(RANGES[d.range]);
function activityRows(d, list) {
  const rows = [];
  for (const item of list.items) {
    const facts = auditFacts(list.audit?.[item.traceId], item.auditId);
    rows.push({ ...item, facts });
    if (d.reads) for (const read of facts.reads) rows.push({ read, traceId: item.traceId });
  }
  return rows;
}
function activitiesPanel(ctx, d) {
  if (refusedFilter(ctx, d)) return '';
  const list = currentAnswer(ctx, d, 'list');
  if (!list) return '<p role="status" class="ui-help">Loading activities…</p>';
  if (list.error)
    return kit.notice(
      `${list.mode === 'audit' ? 'The request audit' : 'Activities'} could not be read: ${failed(list)}`,
      'warn',
    );
  if (list.mode === 'audit') return auditList(ctx, d, list);
  if (!list.total && !filtered(d)) return emptyGuide(ctx, d);
  return activityListTable(ctx, d, list);
}
/** The notice that some audit facts of the list are missing: a later audit page could not be read (ADM-4). */
const auditIncompleteNotice = (complete) =>
  complete === false
    ? kit.notice(
        'Some audit facts are missing: a later page of the request audit could not be read, so the provider, rows and reads shown may be incomplete.',
        'warn',
      )
    : '';
function activityListTable(ctx, d, list) {
  // Compare carries its own (i) right after it; the tab's (i) follows Show reads, so no two bare (i) sit side by side.
  const pickTools =
    `<span class="ui-activity-compare"><button type="button" class="ui-button ui-small" id="activity-compare" data-activity-action="compare" aria-describedby="activity-pick-help"${d.picked.length === 2 ? '' : ' disabled'}>Compare selected (${d.picked.length}/2)</button>${tip(ctx, 'activity-pick-help', 'activity.activities', 'pick', 'About Compare')}</span>` +
    `<button type="button" class="ui-button ui-small" id="activity-reads" data-activity-action="reads" aria-pressed="${Boolean(d.reads)}">${d.reads ? 'Hide reads' : 'Show reads'}</button>` +
    tabHelp(ctx, 'activities');
  const caption = chooseLazy(
    d.sort.by === 'start' && d.sort.order === 'desc',
    () => 'Activities, newest first',
    () => `Activities by ${SORTS[d.sort.by].toLowerCase()}, ${d.sort.order === 'asc' ? 'ascending' : 'descending'}`,
  );
  const rows = activityRows(d, list);
  const paging = {
    total: list.total,
    pages: list.pageCount,
    page: list.page,
    size: list.pageSize,
    search: '',
    // The count says how many retained activities the filters or the time range keep, and from when.
    note:
      (filtered(d) && Number.isInteger(list.retained) ? ` of ${e(list.retained)} retained` : '') +
      (list.rangeFrom ? ` since ${when(list.rangeFrom)}` : ''),
  };
  // The table starts right under the toolbar; its tools, count and pager follow it.
  return (
    auditIncompleteNotice(list.auditComplete) +
    kit.dataTable({
      id: 'activity-list',
      caption,
      items: rows,
      result: { ...paging, items: rows },
      sort: { key: d.sort.by, order: d.sort.order },
      footActions: footOf(pickTools),
      // One line; an id or table filter says how it matches (the runtime takes 8+ character id prefixes and set names).
      emptyText:
        d.filters.who || d.filters.session || d.filters.recordId || d.filters.table
          ? 'No activity matches. Ids match by a prefix of 8 or more characters, tables by logical or entity set name; select Who in a row to filter by exactly that caller.'
          : 'No activity matches these filters. Clear a filter, or widen the time range.',
      rowAttrs: (item) =>
        chooseLazy(
          item.read,
          () => ({ class: 'is-read' }),
          () => ({ 'data-activity-row': item.traceId, class: item.traceId === d.traceId ? 'is-selected' : undefined }),
        ),
      columns: [
        sortColumn(d, 'start', { render: (item) => (item.read ? '' : when(item.startedAt)) }),
        {
          label: 'Result',
          info: RESULT_HELP,
          render: (item) =>
            item.read
              ? resultBadge(OUTCOME_RESULT[item.read.outcome] ?? item.read.outcome)
              : `${activityResult(item, item.root)}${httpBadge(item.root?.attributes?.statusCode ?? item.facts.root?.status)}`,
        },
        {
          label: 'Activity',
          render: (item) => {
            if (item.read)
              return (
                `<a class="ui-activity-read" href="${e(openHref(d, item.traceId, item.read.spanId))}">${kit.badge(item.read.kind, 'neutral')} ${e(item.read.entity ?? item.read.path ?? '')}</a>` +
                `<span class="ui-help ui-trace-origin">${e(factsText(item.read, []).join(' · ') || '—')}</span>`
              );
            const name = item.root?.name ?? item.traceId;
            return (
              `<button type="button" class="ui-link-button ui-trace-root" id="activity-open-${e(item.traceId)}" data-activity-open="${e(item.traceId)}" aria-keyshortcuts="ArrowUp ArrowDown" title="${e(name)}" aria-label="Open activity ${e(name)}">${kit.badge(item.root?.kind ?? '—', 'info')} <span class="ui-trace-name">${e(name)}</span></button>` +
              `<span class="ui-help ui-trace-origin">${whoLink(d, item.root?.actor, item.root?.session)}${item.root?.origin?.host ? ' · ' + e(item.root.origin.host) : ''}</span>` +
              rowError(item, item.facts.root) +
              `<label class="ui-activity-pick checkbox-label"><input type="checkbox" id="activity-pick-${e(item.traceId)}" data-activity-pick="${e(item.traceId)}"${d.picked.includes(item.traceId) ? ' checked' : ''} aria-label="Compare activity ${e(name)}"> Compare</label>`
            );
          },
        },
        sortColumn(d, 'duration', {
          className: 'ui-trace-extra',
          render: (item) =>
            chooseLazy(
              item.read,
              () => e(duration(item.read.durationMs)),
              () =>
                `${e(duration(item.durationMs))}${item.totalDurationMs !== item.durationMs ? '<span class="ui-help ui-trace-origin">total ' + e(duration(item.totalDurationMs)) + '</span>' : ''}`,
            ),
        }),
        sortColumn(d, 'spans', {
          className: 'ui-trace-extra',
          render: (item) =>
            chooseLazy(
              item.read,
              () => '',
              () =>
                `${e(item.spanCount ?? 0)}${item.droppedSpans ? ' ' + kit.badge('+' + item.droppedSpans + ' refused', 'warn') : ''}`,
            ),
        }),
        sortColumn(d, 'errors', {
          className: 'ui-trace-extra',
          render: (item) =>
            chooseLazy(
              item.read,
              () =>
                chooseLazy(
                  item.read.error,
                  () => `<span class="ui-help ui-trace-error">${e(errorText(item.read.error))}</span>`,
                  () => '',
                ),
              () => errorBadges(item, ''),
            ),
        }),
        {
          label: 'Audit',
          className: 'ui-trace-extra',
          render: (item) => (item.read ? '' : e(factsText(item.facts.root, item.facts.reads).join(' · ') || '—')),
        },
      ].filter((column) => column.label !== 'Audit' || auditServed(ctx)),
    })
  );
}
/** The request audit as the list (tracing off, or an audit-only filter): one row per entry, each to its activity. */
function auditList(ctx, d, list) {
  const why = chooseLazy(
    tracingOff(d),
    () => kit.notice('Tracing is off. To see steps, turn it on in Tools › Tracing settings.', 'warn'),
    () =>
      kit.notice(
        `Listing request audit entries: ${AUDIT_ONLY.filter((name) => d.filters[name])
          .map((name) => LABELS[name])
          .join(
            ', ',
          )} ${AUDIT_ONLY.filter((name) => d.filters[name]).length === 1 ? 'is a fact' : 'are facts'} only the audit keeps.`,
        'info',
      ),
  );
  const paging = { total: list.total, pages: list.pageCount, page: list.page, size: list.pageSize, search: '' };
  return (
    why +
    kit.dataTable({
      id: 'activity-list',
      caption: 'Request audit entries, newest first',
      items: list.items,
      result: { ...paging, items: list.items },
      footActions: footOf(
        `${tabHelp(ctx, 'activities')}<span class="ui-help" title="The audit keeps the newest entries; older ones are dropped beyond its limit.">${e(list.retained ?? 0)} kept · ${e(list.dropped ?? 0)} dropped</span>`,
      ),
      emptyText: 'No audit entry matches these filters.',
      rowAttrs: (entry) => ({ class: entry.traceId && entry.traceId === d.traceId ? 'is-selected' : undefined }),
      columns: [
        { label: 'Time', render: (entry) => when(entry.startedAt) },
        {
          label: 'Result',
          info: RESULT_HELP,
          render: (entry) => `${resultBadge(OUTCOME_RESULT[entry.outcome] ?? entry.outcome)}${httpBadge(entry.status)}`,
        },
        {
          label: 'Request',
          render: (entry) =>
            `${kit.badge(entry.kind, 'neutral')} ${
              entry.traceId
                ? `<a href="${e(openHref(d, entry.traceId, entry.spanId))}" id="activity-audit-${e(entry.id)}">${e(entry.method + ' ' + entry.path)}</a>`
                : `<span title="Recorded while tracing was off: no steps">${e(entry.method + ' ' + entry.path)}</span>`
            }<span class="ui-help ui-trace-origin">${auditWho(d, entry)}${entry.entity ? ' · ' + e(entry.entity) : ''}</span>` +
            (entry.error ? `<span class="ui-help ui-trace-error">${e(errorText(entry.error))}</span>` : ''),
        },
        { label: 'Duration', className: 'ui-trace-extra', render: (entry) => e(duration(entry.durationMs)) },
        {
          label: 'Audit',
          className: 'ui-trace-extra',
          render: (entry) => e(factsText(entry, []).join(' · ') || '—'),
        },
      ],
    })
  );
}

// ---- Steps: waterfall, tree and the step drawer
/** Depth-first span order of a tree (children in sequence order). */
const walk = (nodes, out = []) => {
  for (const node of sorted(nodes)) {
    out.push(node);
    walk(node.children, out);
  }
  return out;
};
/** The steps the step search and errors-only toggle keep: matches plus their ancestors; null when neither is set. */
export function spanFilter(tree, { spanSearch = '', errorsOnly = false } = {}) {
  const query = String(spanSearch).trim().toLowerCase();
  if (!query && !errorsOnly) return null;
  const spans = tree.spans ?? [];
  const byId = new Map(spans.map((span) => [span.spanId, span]));
  const matched = new Set(),
    shown = new Set();
  for (const span of spans) {
    if (errorsOnly && span.status !== 'error' && span.status !== 'denied') continue;
    if (query && !spanSearchText(span).includes(query)) continue;
    matched.add(span.spanId);
    for (let item = span; item && !shown.has(item.spanId); item = byId.get(item.parentSpanId)) shown.add(item.spanId);
  }
  return { matched, shown };
}
const depthBadge = (depth) => (depth > MAX_INDENT ? ` ${kit.badge('d' + depth, 'neutral')}` : '');
function waterfall(d, tree, filter) {
  const all = walk(tree.children);
  const starts = new Map(all.map((span) => [span.spanId, Date.parse(span.startedAt)]));
  const origin = Math.min(...starts.values());
  const total = Math.max(
    0.01,
    tree.trace?.totalDurationMs ?? 0,
    ...all.map((span) => starts.get(span.spanId) - origin + (span.durationMs ?? 0)),
  );
  const spans = filter ? all.filter((span) => filter.shown.has(span.spanId)) : all;
  const modules = [...new Set(all.map((span) => span.module ?? 'other'))];
  const rows = spans
    .map((span) => {
      const offset = (starts.get(span.spanId) - origin) / total;
      const width = span.durationMs === null ? 1 - offset : span.durationMs / total;
      const marks = (span.events ?? []).map((event) => offset + event.offsetMs / total);
      const classes = [
        series(span.module),
        span.status === 'error' ? 'is-error' : '',
        span.status === 'denied' ? 'is-denied' : '',
        span.status === 'cancelled' ? 'is-cancelled' : '',
        span.async ? 'is-async' : '',
        span.durationMs === null ? 'is-running' : '',
      ]
        .filter(Boolean)
        .join(' ');
      const selected = span.spanId === d.spanId;
      const context = filter && !filter.matched.has(span.spanId);
      return (
        `<li class="data-line ui-waterfall-row ui-depth-${Math.min(span.depth ?? 0, MAX_INDENT)}${selected ? ' is-selected' : ''}${context ? ' is-context' : ''}">` +
        `<button type="button" class="ui-waterfall-label" id="activity-span-${e(span.spanId)}" data-activity-span="${e(span.spanId)}" aria-pressed="${selected}" aria-label="Step ${e(span.name)}, ${e(span.kind)}, ${e(duration(span.durationMs))}, ${e(span.status)}">` +
        `${kit.badge(span.kind, 'neutral')} <span class="ui-waterfall-name" title="${e(span.name)}">${e(span.name)}</span>${span.entity ? ' <code>' + e(span.entity) + '</code>' : ''}${depthBadge(span.depth ?? 0)}${span.async ? ' ' + kit.badge('async', 'info') : ''}</button>` +
        kit.bar({
          offset,
          width,
          className: classes,
          marks,
          label: `starts at ${duration(starts.get(span.spanId) - origin)}, lasts ${duration(span.durationMs)}`,
        }) +
        `<span class="ui-waterfall-duration">${e(duration(span.durationMs))} ${span.status === 'ok' ? '' : resultBadge(span.status)}</span></li>`
      );
    })
    .join('');
  const legend = modules
    .map(
      (module) =>
        `<li class="data-line"><svg class="ui-swatch" viewBox="0 0 10 10" aria-hidden="true" focusable="false"><rect class="${series(module)}" width="10" height="10" rx="2"></rect></svg>${e(module)}</li>`,
    )
    .join('');
  return (
    `<div class="ui-waterfall-scale"><span>0 ms</span><span>${e(duration(total))}</span></div>` +
    (rows
      ? `<ol class="ui-waterfall" aria-label="Steps in start order">${rows}</ol>`
      : '<p class="ui-help">No step matches the search.</p>') +
    `<ul class="ui-waterfall-legend" aria-label="Colour by module">${legend}<li class="data-line">${kit.badge('async', 'info')} starts a job segment</li><li class="data-line">ticks: events</li></ul>`
  );
}
function treeNode(node, d, filter) {
  const selected = node.spanId === d.spanId;
  const depth = node.depth ?? 0;
  const events = node.events?.length ?? 0;
  const head =
    `<span class="ui-tree-head">${kit.badge(node.kind, 'neutral')} <button type="button" class="ui-tree-span" id="activity-span-${e(node.spanId)}" data-activity-span="${e(node.spanId)}" aria-pressed="${selected}" title="${e(node.name)}">${e(node.name)}</button>` +
    `${node.entity ? ' <code>' + e(node.entity) + '</code>' : ''}${depthBadge(depth)} <span class="ui-tree-facts">${e(duration(node.durationMs))} · ${resultBadge(node.status)}${events ? ' · ' + e(plural(events, 'event')) : ''}${node.async ? ' · ' + kit.badge('async', 'info') : ''}</span></span>`;
  const children = sorted(node.children).filter((child) => !filter || filter.shown.has(child.spanId));
  const classes = [selected ? 'is-selected' : '', filter && !filter.matched.has(node.spanId) ? 'is-context' : '']
    .filter(Boolean)
    .join(' ');
  return chooseLazy(
    children.length,
    () =>
      `<li class="data-line${classes ? ' ' + classes : ''}"><details open data-ui-section="activity:node:${e(node.spanId)}"><summary>${head}</summary><ul role="group"${depth >= MAX_INDENT ? ' class="is-flat"' : ''}>${children.map((child) => treeNode(child, d, filter)).join('')}</ul></details></li>`,
    () => `<li class="data-line ui-tree-leaf${classes ? ' ' + classes : ''}">${head}</li>`,
  );
}
/** A captured payload, or why the step has none: its own capture level, a sealed flow run, or nothing passed. */
function payload(title, value, span) {
  if (value !== undefined)
    return [
      title,
      `<details class="ui-payload"><summary>Show</summary><pre class="ui-example" tabindex="0" aria-label="${e(title)} as JSON">${e(JSON.stringify(value, null, 2))}</pre></details>`,
    ];
  const what = title.toLowerCase();
  const [state, reason] = chooseLazy(
    span.level === 'summary',
    () => [
      'not captured (level summary)',
      `Summary captures attributes and events. To capture the ${what}, select Full in Tools › Tracing settings, then run the request again.`,
    ],
    () =>
      chooseLazy(
        span.level === 'full',
        () =>
          chooseLazy(
            span.attributes?.secure,
            () => [
              'not captured (sealed flow run)',
              'This step belongs to a sealed flow run (a Secret parameter or secure inputs or outputs), so no payload of the run is recorded.',
            ],
            () => ['none', `This step was recorded at level full and its operation passed no ${what} to the trace.`],
          ),
        () => ['not captured', 'This step does not say at which level it was recorded.'],
      ),
  );
  return [title, `${e(state)}${kit.info({ label: 'Why no ' + what, text: reason })}`];
}
/** A titled card of the detail pane (every block a card with a heading). */
const card = (title, body, id = '') =>
  `<section class="ui-activity-card"${id ? ' id="' + id + '"' : ''}><h4>${e(title)}</h4>${body}</section>`;
// Span lookup by id per tree, built once per tree answer.
const indexes = new WeakMap();
const byIdOf = (tree) => {
  let index = indexes.get(tree);
  if (!index) {
    index = new Map((tree.spans ?? []).map((item) => [item.spanId, item]));
    indexes.set(tree, index);
  }
  return index;
};
/**
 * The span an id names: from the open trace, else a span read for the drawer (d.linked), else null. A span that failed
 * carries its own `error` object; only a failed read (`failureOf`: no spanId, `error` a message) is not a span.
 */
const targetOf = (d, tree, spanId) => {
  const found = byIdOf(tree).get(spanId) ?? d.linked?.[spanId];
  return found?.spanId === spanId ? found : null;
};
/** Kind and name of a span, or its short id when it is not retained. */
const spanLabel = (span, spanId) =>
  span ? `${kit.badge(span.kind ?? '—', 'neutral')} ${e(span.name)}` : `step <code>${e(short(spanId))}</code>`;
/** The spans from the trace root down to `span` (the store's ancestry within the open trace). */
function ancestry(tree, span) {
  const byId = byIdOf(tree),
    chain = [];
  for (let item = span; item && !chain.includes(item); item = byId.get(item.parentSpanId)) chain.unshift(item);
  return chain;
}
/** The nearest http ancestor of a span other than itself. */
function parentRequest(tree, span) {
  const byId = byIdOf(tree);
  for (let parent = byId.get(span.parentSpanId); parent; parent = byId.get(parent.parentSpanId))
    if (parent.kind === 'http') return parent;
  return null;
}
/** An attribute value; an id another view shows (flow run, system job, plug-in step) links there. */
function attributeValue(name, value) {
  const view = Object.hasOwn(VIEW_LINKS, name) && typeof value === 'string' && value ? VIEW_LINKS[name] : null;
  return view
    ? `<a href="${e(view[2](value))}" aria-label="Open ${e(view[0])} ${e(value)} in ${e(view[1])}"><code>${e(value)}</code></a>`
    : `<code>${json(value, 400)}</code>`;
}
function drawerChildren(d, span) {
  return chooseLazy(
    d.children?.spanId === span.spanId,
    () =>
      chooseLazy(
        d.children.error,
        () => kit.notice(`Child activities could not be read: ${failed(d.children)}`, 'warn'),
        () =>
          chooseLazy(
            d.children.traceIds.length,
            () =>
              `<ul>${d.children.traceIds.map((id) => '<li><a href="' + e(openHref(d, id)) + '">Activity <code>' + e(short(id)) + '</code></a></li>').join('')}</ul>`,
            () => '<p class="ui-help">No other activity has a step under this one.</p>',
          ),
      ),
    () => '',
  );
}
function drawerClimb(d, span, parent, chain) {
  return [
    span.parentSpanId &&
      `<a class="ui-button ui-small" id="activity-span-parent" href="${e(openHref(d, parent?.traceId ?? span.traceId, span.parentSpanId))}" aria-label="Parent step: ${e(parent ? parent.kind + ' ' + parent.name : short(span.parentSpanId))}">Parent</a>`,
    chain.length > 2 &&
      `<a class="ui-button ui-small" id="activity-span-root" href="${e(openHref(d, chain[0].traceId, chain[0].spanId))}" aria-label="Root step: ${e(chain[0].kind + ' ' + chain[0].name)}">Root</a>`,
  ]
    .filter(Boolean)
    .join('');
}
function drawerPath(d, chain, span) {
  return `<nav class="ui-crumbs" aria-label="Step path"><ol>${chain
    .map((item) =>
      item === span
        ? `<li aria-current="location">${spanLabel(item)}</li>`
        : `<li><a href="${e(openHref(d, item.traceId, item.spanId))}">${spanLabel(item)}</a></li>`,
    )
    .join('')}</ol></nav>`;
}
function drawerLinks(d, tree, span) {
  return (span.links ?? []).map((link) => {
    const target = link.spanId ? targetOf(d, tree, link.spanId) : null;
    const gone = link.spanId && d.linked[link.spanId]?.status === 404 ? ' (no longer retained)' : '';
    return `<li class="data-line">${e(link.relation)}: <a href="${e(openHref(d, link.traceId, link.spanId ?? null))}">${link.spanId ? spanLabel(target, link.spanId) : 'the activity'}</a> in activity <code>${e(short(link.traceId))}</code>${e(gone)}</li>`;
  });
}
/** Reads the spans the open step's parent and links name outside the open activity. Resolves true when it read any. */
async function loadTargets(ctx, d) {
  const span = d.tree?.spans ? byIdOf(d.tree).get(d.spanId) : null;
  if (!span) return false;
  const byId = byIdOf(d.tree);
  const ids = [...new Set([span.parentSpanId, ...(span.links ?? []).map((link) => link.spanId)])].filter(
    (id) => id && !byId.has(id) && !Object.hasOwn(d.linked, id),
  );
  if (!ids.length) return false;
  for (const id of ids) d.linked[id] = null;
  const found = await Promise.all(ids.map((id) => get(ctx, `/trace/span/${encodeURIComponent(id)}`)));
  ids.forEach((id, index) => (d.linked[id] = found[index]));
  return true;
}
/* NOSONAR: single-pass routine, splitting it would change shared state */ function drawer(ctx, d, tree) {
  const span = byIdOf(tree).get(d.spanId);
  if (!span) return d.spanId ? kit.notice(`Step ${d.spanId} is not part of this activity.`, 'warn') : '';
  const attributes = Object.entries(span.attributes ?? {});
  const request = parentRequest(tree, span);
  const chain = ancestry(tree, span);
  const parent = span.parentSpanId ? targetOf(d, tree, span.parentSpanId) : null;
  const who = whoValue(span.actor, span.session);
  const pivots = [
    span.session?.sessionKey && ['Same session', pivotHref(d, { session: span.session.sessionKey })],
    who && ['Same who', pivotHref(d, { who })],
    span.entity && ['Same table', pivotHref(d, { table: span.entity })],
    span.recordId && ['Same record', pivotHref(d, { table: span.entity ?? '', recordId: span.recordId })],
    request && ['Parent request', openHref(d, tree.trace.traceId, request.spanId)],
  ].filter(Boolean);
  const children = drawerChildren(d, span);
  const events = kit.table({
    key: 'activity-events',
    caption: `Events of ${span.name}`,
    items: span.events ?? [],
    emptyText: 'This step recorded no event.',
    columns: [
      { label: 'Offset', render: (item) => e(duration(item.offsetMs)) },
      {
        label: 'Type',
        render: (item) =>
          kit.badge(
            item.type,
            item.attributes?.result === 'deny' || item.attributes?.result === 'rejected' ? 'warn' : 'neutral',
          ),
      },
      { label: 'Message', render: (item) => e(item.message ?? '') },
      {
        label: 'Attributes',
        render: (item) => (item.attributes ? `<code>${json(item.attributes, 240)}</code>` : ''),
      },
    ],
  });
  const climb = drawerClimb(d, span, parent, chain);
  const path = drawerPath(d, chain, span);
  const links = drawerLinks(d, tree, span);
  return (
    `<section class="ui-drawer" id="activity-span-drawer" tabindex="-1" aria-labelledby="activity-span-title"><div class="ui-drawer-head"><h3 id="activity-span-title">${e(span.name)}</h3>` +
    `${resultBadge(span.status)}${climb}<button type="button" class="ui-button ui-small" data-activity-copy="span">Copy step id</button><button type="button" class="ui-button ui-small" id="activity-close-span" data-activity-action="close-span" aria-keyshortcuts="Escape">Close step</button></div>` +
    path +
    kit.kv([
      ['Step', `<code>${e(span.spanId)}</code>`],
      [
        'Parent',
        span.parentSpanId
          ? `<a href="${e(openHref(d, parent?.traceId ?? span.traceId, span.parentSpanId))}">${spanLabel(parent, span.parentSpanId)}</a>`
          : 'none (root)',
      ],
      ['Kind / module', `${e(span.kind)} · ${e(span.module ?? '—')}`],
      ['Operation', e(span.operation ?? '—')],
      ['Table / record', `${e(span.entity ?? '—')}${span.recordId ? ' · <code>' + e(span.recordId) + '</code>' : ''}`],
      ['Started', when(span.startedAt)],
      ['Duration', e(duration(span.durationMs))],
      ['Depth', `${e(span.depth)}${span.async ? ' ' + kit.badge('async segment', 'info') : ''}`],
      [
        'Who',
        e(
          `${whoText(span.actor, span.session)}${span.actor?.roles?.length ? ' (' + span.actor.roles.join(', ') + ')' : ''}`,
        ),
      ],
      ['Session', `<code>${e(span.session?.sessionKey ?? '—')}</code>`],
      ['Origin', e([span.origin?.host, span.origin?.portal, span.origin?.preset].filter(Boolean).join(' · ') || '—')],
      ['Captured at', e(span.level ? 'level ' + span.level : '—')],
    ]) +
    (span.error
      ? kit.notice(
          errorText(span.error),
          chooseLazy(
            span.status === 'denied',
            () => 'warn',
            () => 'bad',
          ),
        )
      : '') +
    card(
      'Attributes',
      attributes.length
        ? kit.kv(attributes.map(([name, value]) => [name, attributeValue(name, value), { mono: true }]))
        : '<p class="ui-empty">No attribute.</p>',
    ) +
    card('Events', events) +
    card('Payloads', kit.kv([payload('Input', span.input, span), payload('Output', span.output, span)])) +
    (links.length ? card('Links', `<ul>${links.join('')}</ul>`) : '') +
    card(
      'Related',
      `<p class="ui-drawer-actions">${pivots.map(([text, href]) => '<a class="ui-button ui-small" href="' + e(href) + '">' + e(text) + '</a>').join(' ')} ` +
        `<button type="button" class="ui-button ui-small" data-activity-children="${e(span.spanId)}">Child activities</button></p>${children}`,
    ) +
    '</section>'
  );
}
function spanTools(ctx, d, tree, filter) {
  const total = tree.spans?.length ?? 0;
  const as = (id, text) =>
    `<button type="button" class="ui-button ui-small" id="activity-steps-${id}" data-activity-steps-as="${id}" aria-pressed="${d.stepsAs === id}">${text}</button>`;
  return (
    `<div class="ui-span-tools"><div role="group" aria-label="Show steps as">${as('waterfall', 'Waterfall')}${as('tree', 'Tree')}</div>` +
    `<div><label for="activity-span-search">Find steps</label>${tip(ctx, 'activity-span-search-help', 'activity.detail', 'spanSearch', 'About Find steps')}<input type="search" id="activity-span-search" data-activity-span-search value="${e(d.spanSearch)}" aria-describedby="activity-span-search-help"></div>` +
    `<div class="ui-check"><input type="checkbox" id="activity-errors-only" data-activity-errors-only${d.errorsOnly ? ' checked' : ''} aria-describedby="activity-errors-only-help"><label for="activity-errors-only">Only errors and denials</label>${tip(ctx, 'activity-errors-only-help', 'activity.detail', 'errorsOnly', 'About Only errors and denials')}</div>` +
    `<p class="ui-help" role="status">${filter ? e(filter.matched.size) + ' of ' + e(plural(total, 'step')) + ' match' : e(plural(total, 'step'))}${detailHelp(ctx, 'steps', 'Steps')}</p></div>`
  );
}
/** A detail tab's help behind an (i). */
/** The active tab's (i) on the tab strip's row, after the tabs (activity.css lays the row out), not on a line of its own. */
function tabsWithHelp(html, help) {
  return help
    ? html.replace(
        '</div><div class="ui-tabpanel"',
        `</div><span class="ui-activity-tabhelp">${help}</span><div class="ui-tabpanel"`,
      )
    : html;
}
function detailHelp(ctx, tab, label) {
  const entry = helpEntry(ctx, `${ID}.detail-${tab}`);
  const docs = entry.doc ? [kit.docLink(entry.doc, ctx.docs?.() ?? {})] : [];
  return entry.intro
    ? kit.info({ id: `help-activity-detail-${tab}`, label: `About ${label}`, text: entry.intro, docs })
    : '';
}
function stepsPanel(ctx, d, tree) {
  const filter = spanFilter(tree, d);
  const body =
    d.stepsAs === 'tree'
      ? `<ul class="ui-tree" aria-label="Step tree">${sorted(tree.children)
          .filter((node) => !filter || filter.shown.has(node.spanId))
          .map((node) => treeNode(node, d, filter))
          .join('')}</ul>${chooseLazy(
          filter && !filter.shown.size,
          () => '<p class="ui-help">No step matches the search.</p>',
          () => '',
        )}`
      : waterfall(d, tree, filter);
  return spanTools(ctx, d, tree, filter) + body + drawer(ctx, d, tree);
}

// ---- The Why line: the first step that failed or was denied, and its message, before anything else.
/**
 * `{ tone, text, spanId }` for an activity tree: the first step that ended error or denied (the store's firstError),
 * else the deepest failed step, else how it ended.
 */
export function whyOf(tree) {
  const summary = tree?.trace ?? {};
  const spans = tree?.spans ?? [];
  const byId = new Map(spans.map((span) => [span.spanId, span]));
  if (summary.result === 'running')
    return { tone: 'info', text: `Still running: ${plural(spans.length, 'step')} so far.`, spanId: null };
  const failedSpans = spans.filter((span) => span.status === 'error' || span.status === 'denied');
  const first =
    summary.failed === false
      ? null
      : (byId.get(summary.firstError?.spanId) ??
        [...failedSpans].sort((a, b) => (b.depth ?? 0) - (a.depth ?? 0) || a.sequence - b.sequence)[0]);
  if (!first) {
    const status = tree?.root?.attributes?.statusCode;
    return {
      tone: 'ok',
      text: `Ended ${summary.result ?? summary.status ?? 'ok'}${status ? ' with HTTP ' + status : ''} in ${duration(summary.durationMs)}; ${tree?.root?.attributes?.browserProbe === true ? 'a browser probe of a missing file is not a failure' : 'no step failed'}.`,
      spanId: null,
    };
  }
  const error = first.error ?? (summary.firstError?.spanId === first.spanId ? summary.firstError : null);
  const denial = (first.events ?? []).find((event) => event.attributes?.result === 'deny');
  const message = error ? errorText(error) : (denial?.message ?? 'no message was recorded');
  const what = `${KIND_WORDS[first.kind] ?? first.kind} “${first.name}”`;
  return {
    tone: first.status === 'denied' ? 'warn' : 'bad',
    text: `${what} ${first.status === 'denied' ? 'was denied' : 'failed'}: ${message}`,
    spanId: first.spanId,
  };
}
function whyLine(d, tree) {
  const why = whyOf(tree);
  const link = why.spanId
    ? ` <a href="${e(openHref(d, tree.trace.traceId, why.spanId))}" id="activity-why-step">Show this step</a>`
    : '';
  return `<p class="ui-notice ui-tone-${why.tone} ui-activity-why" id="activity-why"><strong>Why:</strong> ${e(why.text)}${link}</p>`;
}

// ---- Log & findings, Rendered, Request of the open activity
/** One log line as plain words. */
function requestLineText(item) {
  return `${item.method} ${item.path} → ${item.status ?? 'pending'}${item.entity ? ' · ' + item.entity : ''}${Number.isInteger(item.rowCount) ? ' · ' + plural(item.rowCount, 'row') : ''} · ${duration(item.durationMs)}${
    item.error
      ? ' · ' +
        errorText(item.error) +
        chooseLazy(
          item.error.portalCode,
          () => ' (portal ' + String(item.error.portalCode) + ')',
          () => '',
        )
      : ''
  }`;
}
function pluginLineText(line) {
  return `Plugin rule ${line.rule ?? (line.plugins ?? []).join(', ')} on ${line.operation} ${line.entity}: ${line.result ?? line.outcome}${line.changes?.length ? ' · changed ' + line.changes.join(', ') : ''}${
    line.error
      ? ' · ' +
        chooseLazy(
          line.error.code,
          () => String(line.error.code) + ': ',
          () => '',
        ) +
        line.error.message
      : ''
  }`;
}
function lineText(line) {
  if (line.entry) return requestLineText(line.entry);
  if (line.type === 'plugin') return pluginLineText(line);
  if (line.type === 'diagnostic')
    return `${line.diagnostic?.code || 'Finding'}: ${line.diagnostic?.message || ''}${line.diagnostic?.path ? ' · ' + String(line.diagnostic.path) : ''}`;
  if (line.type === 'startup')
    return `${line.phase ?? 'startup'}: ${line.message ?? ''}${Number.isFinite(line.elapsedMs) ? ' · ' + duration(line.elapsedMs) : ''}`;
  if (line.type === 'reload') return line.message || `Runtime revision ${line.revision}`;
  return line.message ?? JSON.stringify(line);
}
const LEVEL_TONES = { error: 'bad', warning: 'warn', info: 'neutral' };
function logLines(d, lines, { openLinks = true } = {}) {
  if (!lines.length) return '';
  return `<ol class="ui-log-lines">${lines
    .map((line) => {
      const link =
        openLinks && line.traceId
          ? ` <a class="ui-button ui-small" href="${e(openHref(d, line.traceId, line.spanId ?? null))}" aria-label="Open the activity of log line ${e(line.sequence)}">Open activity →</a>`
          : '';
      return `<li class="data-line ui-log-line ui-level-${e(line.level ?? 'info')}">${when(line.time)} ${kit.badge(line.type, LEVEL_TONES[line.level] ?? 'neutral')} <span class="ui-log-text">${e(lineText(line))}</span>${link}</li>`;
    })
    .join('')}</ol>`;
}
/** How often a finding that is listed once occurred, and since when; its item shows the latest time. */
const occurrences = (item) =>
  item.lastTime && item.count > 1 ? ` <span class="ui-help">×${e(item.count)}, first ${when(item.time)}</span>` : '';
// The page can use several queries from a shared template. Keep the route and the source together.
function findingLocation(item) {
  const page = item.path || item.page;
  const query = typeof item.variable === 'string' && item.variable ? `query ${item.variable}` : '';
  const template = typeof item.template === 'string' && item.template ? `template ${item.template}` : '';
  const line = Number.isInteger(item.line) && item.line > 0 ? item.line : null;
  const source = item.file && line ? `${item.file}:${line}` : item.file;
  return [page, query, template, source, !source && line && `line ${line}`].filter(Boolean).join(' · ');
}

function findingItems(d, items, { openLinks = true } = {}) {
  return `<ul class="ui-finding-list">${items
    .map((item) => {
      const where = findingLocation(item);
      const route = pageRoute(item.path);
      const cause = chooseLazy(
        item.traceId,
        () =>
          chooseLazy(
            openLinks,
            () =>
              `<a class="ui-button ui-small" href="${e(openHref(d, item.traceId, item.spanId ?? null))}">Open activity →</a>`,
            () => '',
          ),
        () => '<span class="ui-help">startup / outside any request</span>',
      );
      return (
        `<li class="data-line ui-finding">${item.time ? when(item.lastTime ?? item.time) + ' ' : ''}${item.severity ? kit.badge(item.severity, LEVEL_TONES[item.severity] ?? 'neutral') : ''} ${e(findingText(item) || JSON.stringify(item))}${occurrences(item)}` +
        (where ? `<span class="ui-help ui-finding-where">${e(where)}</span>` : '') +
        `<span class="ui-drawer-actions">${cause}${route ? ' <a class="ui-button ui-small" href="' + e(route) + '" target="_blank" rel="noopener">Open page ↗</a>' : ''}</span></li>`
      );
    })
    .join('')}</ul>`;
}
/** The trace lines the steps of an activity wrote (ITracingService, flow trace(), server Logger), oldest first. */
function traceLines(tree) {
  const lines = [];
  for (const span of tree?.spans ?? [])
    for (const event of span.events ?? [])
      if (event.type === 'trace') {
        const at = Date.parse(span.startedAt) + event.offsetMs;
        lines.push({ span, event, at: Number.isFinite(at) ? at : 0 });
      }
  return lines.sort((a, b) => a.at - b.at);
}
function traceLinesPanel(d, lines) {
  return (
    `<h4>Trace lines (${e(lines.length)})</h4>` +
    (lines.length
      ? `<ol class="ui-log-lines">${lines
          .map(
            ({ span, event, at }) =>
              `<li class="data-line ui-log-line">${when(new Date(at).toISOString())} ${kit.badge('trace', 'neutral')} <a href="${e(openHref(d, span.traceId, span.spanId))}">${e(span.name)}</a> <span class="ui-log-text">${e(event.message ?? '')}</span></li>`,
          )
          .join('')}</ol>`
      : '<p class="ui-help">No step wrote a trace line (plug-in ITracingService, flow trace(), server logic Logger).</p>')
  );
}
/** What Log & findings lists: the trace lines, the log lines without finding lines (Findings lists those), and the
 *  findings except a CLR trace line (PLUGIN_CLR_TRACE) its step already lists as a trace line. */
function logTabParts(tree, answer) {
  const traces = traceLines(tree);
  const listed = new Set(traces.map(({ span, event }) => `${span.spanId}\n${event.message ?? ''}`));
  const lines = Array.isArray(answer?.logs?.items)
    ? answer.logs.items.filter((line) => line.type !== 'diagnostic').sort((a, b) => a.sequence - b.sequence)
    : null;
  const findings = Array.isArray(answer?.findings?.diagnostics)
    ? answer.findings.diagnostics.filter(
        (item) => !(item.code === 'PLUGIN_CLR_TRACE' && listed.has(`${item.spanId}\n${item.message ?? ''}`)),
      )
    : null;
  return { traces, lines, findings };
}
function detailLogPanel(ctx, d, tree) {
  const answer = d.detailLog;
  const tab = logTabParts(tree, answer);
  const parts = [traceLinesPanel(d, tab.traces)];
  if (!answer)
    return parts.join('') + '<p role="status" class="ui-help">Loading the log lines and findings of this activity…</p>';
  if (answer.logs?.error) parts.push(kit.notice(`Log lines could not be read: ${failed(answer.logs)}`, 'warn'));
  else if (answer.logs) {
    const lines = tab.lines ?? [];
    parts.push(
      `<h4>Log lines (${e(lines.length)})</h4>` +
        (lines.length
          ? logLines(d, lines, { openLinks: false })
          : '<p class="ui-help">No log line names this activity (the log keeps the newest lines only).</p>'),
    );
  } else parts.push('<p class="ui-help">This host keeps no log stream; the steps hold what was recorded.</p>');
  if (answer.findings?.error) parts.push(kit.notice(`Findings could not be read: ${failed(answer.findings)}`, 'warn'));
  else if (answer.findings) {
    const items = tab.findings ?? [];
    parts.push(
      `<h4>Findings (${e(items.length)})</h4>` +
        (items.length
          ? findingItems(d, items, { openLinks: false })
          : '<p class="ui-help">No finding was raised during this activity.</p>'),
    );
  }
  return parts.join('');
}
/** Search the same path, description or recovery message that the Source column displays. */
function describeSources(sources) {
  const bySource = new Map((sources?.items ?? []).map((item) => [item.id, item]));
  const missing = new Set(sources?.missing);
  return (span) => {
    const attributes = span.attributes ?? {};
    const ref = attributes.sourceRefId;
    if (!ref) {
      if (attributes.sourceOrigin === 'built-in') return { label: 'Built-in template' };
      if (attributes.sourceOrigin === 'missing') return { label: 'Not in the export' };
      return { callSite: attributes.callSite };
    }
    const source = bySource.get(ref);
    if (source)
      return {
        file: source.file ?? source.path,
        location: source.path + (source.line ? ':' + source.line : ''),
        label: [source.kind, source.name].filter(Boolean).join(' · '),
      };
    if (missing.has(ref)) return { label: 'No source file found' };
    return { label: sources ? 'Source unavailable' : '…' };
  };
}

/** Render and template steps with their sources (path:line from /render-sources). */
function renderedRows(ctx, d, spans, sources, page = false) {
  const describe = describeSources(sources);
  const warning = sources?.failure
    ? kit.notice(
        `Template sources unavailable (${sources.remaining}): ${failed(sources.failure)}. Open Tools and select Refresh to retry.`,
        'warn',
      )
    : '';
  const rendered = (spans ?? []).filter((span) => ['render', 'render-template', 'read'].includes(span.kind));
  const key = page ? 'activity-rendered-page' : 'activity-rendered';
  const pager = ctx.pager(key);
  const trace = page ? sources.traceId : d.traceId;
  if (pager.trace !== trace) Object.assign(pager, { trace, page: 1, search: '' });
  // Keep short traces together for browser Find. Page long traces and search the full set of resolved paths.
  const result =
    rendered.length > 200
      ? kit.pageItems(rendered, pager, {
          text: (span) => {
            const { location, label, callSite } = describe(span);
            return [span.kind, span.name, span.status, location, label, callSite, duration(span.durationMs)].join(' ');
          },
        })
      : null;
  if (result) {
    pager.page = result.page;
    // pageItems trims its filter. Preserve the space between words while the user is still typing.
    result.search = pager.search;
  }
  const rows = kit.table({
    key,
    searchLabel: 'steps and sources',
    caption: 'Render and template steps with their sources',
    ...(result ? { result } : { items: rendered }),
    emptyText: 'This activity rendered no page or template.',
    columns: [
      {
        label: 'Step',
        render: (span) =>
          `<a href="${e(openHref(d, span.traceId, span.spanId))}">${kit.badge(span.kind, 'neutral')} ${e(span.name)}</a>`,
      },
      {
        label: 'Source',
        render: (span) => {
          const { location, file, label, callSite } = describe(span);
          if (location)
            return `<code class="ui-source" title="${e(file)}">${e(location)}</code> <span class="ui-help">${e(label)}</span>`;
          if (label) return `<span class="ui-help">${e(label)}</span>`;
          return callSite ? `<code>${e(callSite)}</code>` : '—';
        },
      },
      { label: 'Duration', render: (span) => e(duration(span.durationMs)) },
      { label: 'Result', render: (span) => resultBadge(span.status) },
    ],
  });
  return warning + rows;
}
/** The saved rendering evidence of a route, or ''. */
function evidenceOf(ctx, route) {
  const state = ctx.state?.() ?? {};
  const evidence = state.evidence ?? state.status?.evidence ?? null;
  return evidence?.path && evidence.path === route ? evidence : null;
}
const evidenceBadge = (evidence) =>
  chooseLazy(
    evidence.stale === true,
    () => kit.badge('stale evidence', 'warn'),
    () =>
      chooseLazy(
        evidence.verified === true || evidence.passed === true,
        () => kit.badge('evidence passed', 'ok'),
        () => kit.badge('unverified', 'warn'),
      ),
  );
function renderedPanel(ctx, d, tree) {
  const sources = currentAnswer(ctx, d, 'sources');
  // The route the page rendered (its render step), else the request path: evidence is saved per rendered route.
  const render = (tree.spans ?? []).find((span) => span.kind === 'render');
  const route = pageRoute(String(render?.name ?? '').replace(/^render /, '')) ?? rootPath(tree.root?.name);
  const evidence = route ? evidenceOf(ctx, route) : null;
  return (
    renderedRows(ctx, d, tree.spans, sources) +
    chooseLazy(
      evidence,
      () =>
        `<p class="ui-help">Rendering evidence for <code>${e(route)}</code>: ${evidenceBadge(evidence)} <a href="${e(hrefOf(d, { tab: 'pages' }))}">Pages & render</a></p>`,
      () =>
        chooseLazy(
          route,
          () => `<p class="ui-help">No rendering evidence was saved for <code>${e(route)}</code>.</p>`,
          () => '',
        ),
    )
  );
}
function requestPanel(ctx, d, tree) {
  const root = tree.root ?? {};
  const body = card(
    'Bodies',
    kit.kv([payload('Request body', root.input, root), payload('Answer body', root.output, root)]),
  );
  const attributes = Object.entries(root.attributes ?? {});
  const facts = attributes.length
    ? kit.kv(attributes.map(([name, value]) => [name, attributeValue(name, value), { mono: true }]))
    : '<p class="ui-help">The root step recorded no attribute.</p>';
  if (!auditServed(ctx))
    return `<p class="ui-help">No request audit on this host: the root step’s facts.</p>${card('Root step', facts)}${body}`;
  const answer = d.request;
  if (!answer) return '<p role="status" class="ui-help">Loading the audit entry…</p>';
  if (answer.error) return kit.notice(`The audit entry could not be read: ${failed(answer)}`, 'warn') + facts + body;
  const { root: entry, reads } = auditFacts(answer.items, tree.trace?.auditId);
  if (!entry)
    return `<p class="ui-help" title="Jobs, flows and admin requests are not audited, and the audit keeps the newest entries only.">No audit entry names this activity.</p>${card('Root step', facts)}${body}`;
  // The error as the audit has it; a code the audit lacks (a 500 answered without one) comes from the failed step.
  const failedStep = tree.trace?.firstError;
  const error =
    entry.error || failedStep
      ? {
          ...failedStep,
          ...entry.error,
          code: entry.error?.code || failedStep?.code,
          message: entry.error?.message || failedStep?.message,
        }
      : null;
  const readsTable = kit.table({
    key: 'activity-reads',
    caption: 'Reads this request made',
    items: reads,
    emptyText: 'This request made no Liquid or data read.',
    columns: [
      {
        label: 'Read',
        render: (read) =>
          `<a href="${e(openHref(d, read.traceId ?? tree.trace.traceId, read.spanId ?? null))}">${kit.badge(read.kind, 'neutral')} ${e(read.entity ?? read.path)}</a>`,
      },
      { label: 'Rows', render: (read) => e(read.rowCount ?? '—') },
      { label: 'Duration', render: (read) => e(duration(read.durationMs)) },
      { label: 'Result', render: (read) => resultBadge(OUTCOME_RESULT[read.outcome] ?? read.outcome) },
    ],
  });
  return (
    auditIncompleteNotice(answer.complete) +
    (card(
      'Audit entry',
      kit.kv([
        ['Request', `${kit.badge(entry.kind, 'neutral')} <code>${e(entry.method + ' ' + entry.path)}</code>`],
        ['Result', `${resultBadge(OUTCOME_RESULT[entry.outcome] ?? entry.outcome)}${httpBadge(entry.status)}`],
        ['Who', root.actor || root.session ? whoLink(d, root.actor, root.session) : auditWho(d, entry)],
        ['Roles', e((entry.identity?.roles ?? []).join(', ') || '—')],
        ['Provider', e(entry.provider ?? '—')],
        ['Table', e(entry.entity ?? '—')],
        ['Rows', e(entry.rowCount ?? '—')],
        ['Started', when(entry.startedAt)],
        [
          'Duration',
          `${e(duration(entry.durationMs))}${Number.isFinite(entry.saveMs) ? ' · save ' + e(duration(entry.saveMs)) + ' (' + e(entry.saveMode ?? '—') + ')' : ''}`,
        ],
        [
          'Error',
          error
            ? e(
                errorText(error) +
                  chooseLazy(
                    error.portalCode,
                    () => ' · portal ' + String(error.portalCode),
                    () => '',
                  ),
              )
            : '—',
        ],
        ['Query', entry.query && Object.keys(entry.query).length ? `<code>${json(entry.query, 600)}</code>` : '—'],
        ['Audit id', `<code>${e(entry.id)}</code> · sequence ${e(entry.sequence)}`],
        ['Preset', e(entry.activeConfigurationPreset?.id ?? '—')],
      ]),
    ) +
      card('Reads', readsTable) +
      card('Root step', facts) +
      body)
  );
}
/** Related: other activities of the same session, who and record; the flow run and job this activity touched. */
function related(d, tree) {
  const root = tree.root ?? {};
  const spans = tree.spans ?? [];
  const who = whoValue(root.actor, root.session);
  const record = spans.find((span) => span.recordId);
  const run = spans.find((span) => typeof span.attributes?.runId === 'string')?.attributes.runId;
  const job = spans.find((span) => typeof span.attributes?.jobId === 'string')?.attributes.jobId;
  const pageLoad = (root.links ?? []).find((link) => link.relation === 'parent-request');
  const links = [
    pageLoad && ['Page load', openHref(d, pageLoad.traceId, pageLoad.spanId ?? null)],
    root.session?.sessionKey && ['Same session', pivotHref(d, { session: root.session.sessionKey })],
    who && ['Same who', pivotHref(d, { who })],
    record && ['Same record', pivotHref(d, { table: record.entity ?? '', recordId: record.recordId })],
    run && ['Flow run ↗', VIEW_LINKS.runId[2](run)],
    job && ['Job ↗', VIEW_LINKS.jobId[2](job)],
  ].filter(Boolean);
  return links.length
    ? `<p class="ui-drawer-actions ui-activity-related"><span class="ui-help">Related:</span> ${links.map(([text, href]) => '<a class="ui-button ui-small" href="' + e(href) + '">' + e(text) + '</a>').join(' ')}</p>`
    : '';
}
const exportHref = (params) => `${API}/trace/export?${new URLSearchParams(params)}`;
function copyFallback(ctx, d) {
  if (!d.copied) return '';
  return (
    `<div class="ui-copy-fallback"><label for="activity-copy-fallback">${e(d.copied.label)}</label>` +
    `<textarea id="activity-copy-fallback" readonly rows="2" aria-describedby="activity-copy-fallback-help">${e(d.copied.text)}</textarea>` +
    `${fieldHelp(ctx, 'activity-copy-fallback', 'activity.detail', 'copyFallback')} <button type="button" class="ui-button ui-small" data-activity-action="copy-done">Done</button></div>`
  );
}
const detailTabs = (ctx, d, tree) => {
  const count = (items) => (Array.isArray(items) ? ` (${items.length})` : '');
  const rendered = (tree.spans ?? []).filter((span) => ['render', 'render-template', 'read'].includes(span.kind));
  const logs = d.detailLog;
  const tab = logTabParts(tree, logs);
  const loaded = Boolean(logs && !logs.logs?.error && !logs.findings?.error);
  // The count is what the tab lists: the trace lines of the steps and, once loaded, the log lines and findings.
  const loadedLines = loaded ? (tab.lines ?? []).length + (tab.findings ?? []).length : 0;
  const logCount = loaded || tab.traces.length ? ` (${tab.traces.length + loadedLines})` : '';
  return DETAIL_TABS.filter(([id]) => id !== 'log' || logServed(ctx) || served(ctx, '/diagnostics')).map(
    ([id, label]) => ({
      id,
      label: chooseLazy(
        id === 'log',
        () => `${label}${logCount}`,
        () =>
          chooseLazy(
            id === 'rendered',
            () => `${label}${count(rendered)}`,
            () => label,
          ),
      ),
    }),
  );
};
function detailPanel(ctx, d) {
  const tree = d.tree;
  const title = (text) => `<h3 id="activity-detail-title" tabindex="-1">${text}</h3>`;
  if (!tree)
    return `${title('Activity <code>' + e(short(d.traceId)) + '</code>')}<p role="status" class="ui-help">Loading activity ${e(d.traceId)}…</p>`;
  if (tree.error)
    return (
      title(`Activity <code>${e(short(d.traceId))}</code>`) +
      kit.notice(
        tree.status === 404
          ? `No retained activity has the id ${d.traceId}. Activities live in this runtime’s memory: a restart or Clear drops them all, and the least recently active are dropped beyond the limit.`
          : `Activity ${d.traceId} could not be read: ${failed(tree)}`,
        'warn',
      ) +
      '<p><button type="button" class="ui-button ui-small" data-activity-action="close-trace">Close activity</button></p>'
    );
  const summary = tree.trace ?? {},
    root = tree.root ?? {};
  const head =
    `<div class="ui-drawer-head">${title(e(root.name ?? summary.traceId))}${activityResult(summary, root)}${httpBadge(root.attributes?.statusCode)}` +
    `<span class="ui-help">${e(duration(summary.durationMs))} · ${e(whoText(root.actor, root.session))}</span>` +
    '<button type="button" class="ui-button ui-small" data-activity-copy="id">Copy id</button>' +
    '<button type="button" class="ui-button ui-small" data-activity-copy="link">Copy link</button>' +
    '<button type="button" class="ui-button ui-small" id="activity-close-trace" data-activity-action="close-trace" aria-keyshortcuts="Escape">Close</button></div>';
  const facts = kit.kv([
    ['Activity', `<code>${e(summary.traceId)}</code>`],
    ['Started', when(summary.startedAt)],
    ['Duration', `${e(duration(summary.durationMs))} root · ${e(duration(summary.totalDurationMs))} total`],
    [
      'Steps',
      `${e(summary.spanCount)}${errorBadges(summary, '')}${summary.droppedSpans ? ' · ' + e(summary.droppedSpans) + ' refused beyond the per-activity limit' : ''}`,
    ],
    ['Origin', e([root.origin?.host, root.origin?.portal, root.origin?.preset].filter(Boolean).join(' · ') || '—')],
    ['Tables', e((summary.entities ?? []).join(', ') || '—')],
  ]);
  const items = detailTabs(ctx, d, tree);
  const tab = items.some(({ id }) => id === d.detail) ? d.detail : 'steps';
  const body = chooseLazy(
    tab === 'log',
    () => detailLogPanel(ctx, d, tree),
    () =>
      chooseLazy(
        tab === 'rendered',
        () => renderedPanel(ctx, d, tree),
        () =>
          chooseLazy(
            tab === 'request',
            () => requestPanel(ctx, d, tree),
            () =>
              chooseLazy(
                tab === 'json',
                () =>
                  `<p class="ui-drawer-actions"><a class="ui-button ui-small" href="${e(exportHref({ traceId: summary.traceId, format: 'json' }))}" download>Download activity</a> ` +
                  `<button type="button" class="ui-button ui-small" data-activity-copy="json">Copy JSON</button></p>` +
                  `<pre class="ui-example ui-json" tabindex="0" aria-label="Activity ${e(short(summary.traceId))} as JSON">${e(JSON.stringify(tree, null, 2))}</pre>`,
                () => stepsPanel(ctx, d, tree),
              ),
          ),
      ),
  );
  return (
    head +
    whyLine(d, tree) +
    copyFallback(ctx, d) +
    card('Facts', facts + related(d, tree)) +
    tabsWithHelp(
      kit.tabs({ key: 'activity-detail', label: 'Activity detail', items, selected: tab, panelHtml: body }),
      // Steps keeps its help behind an (i) in its tool row, so the waterfall starts right under the tabs.
      tab === 'steps' ? '' : detailHelp(ctx, tab, items.find(({ id }) => id === tab)?.label ?? tab),
    )
  );
}

// ---- Compare two activities
// Literal separators in labels (especially a trailing "#2") must not become path or repeat delimiters.
const pathPart = (value) => String(value).replaceAll('%', '%25').replaceAll('/', '%2F').replaceAll('#', '%23');
/** Span path keys of a tree (kind and name from the root; a `#n` suffix for the n-th repeat): key -> node. */
function pathKeys(tree, rows) {
  const keys = new Map();
  const visit = (nodes, prefix, parent) => {
    const seen = new Map();
    for (const node of sorted(nodes)) {
      const base = `${prefix}/${pathPart(node.kind)} ${pathPart(node.name)}`;
      const repeat = (seen.get(base) ?? 0) + 1;
      seen.set(base, repeat);
      const key = repeat > 1 ? `${base}#${repeat}` : base;
      keys.set(key, node);
      // Resolve repeat numbers before filtering or paging. Keep the original parent even across a page break.
      rows?.push({ key, node, parent });
      visit(node.children, key, node);
    }
  };
  visit(tree?.children ?? [], '');
  return keys;
}
const durationDelta = (before, after) => (Number.isFinite(before) && Number.isFinite(after) ? after - before : null);
/** Matched step pairs (with the duration delta of B against A) and the steps only one side has. */
export function compareTrees(a, b) {
  return comparePaths(pathKeys(a), pathKeys(b));
}
function comparePaths(left, right) {
  const matched = [...right]
    .filter(([key]) => left.has(key))
    .map(([key, node]) => {
      const before = left.get(key);
      return {
        key,
        a: before,
        b: node,
        delta: durationDelta(before.durationMs, node.durationMs),
      };
    });
  return {
    left,
    right,
    matched,
    added: [...right].filter(([key]) => !left.has(key)).map(([key, node]) => ({ key, node })),
    missing: [...left].filter(([key]) => !right.has(key)).map(([key, node]) => ({ key, node })),
  };
}
// Live updates replace the tree answers. Unrelated renders reuse their paths and duration ranking.
const comparisons = new WeakMap();
function comparisonFor(a, b) {
  const cached = comparisons.get(a);
  if (cached?.b === b) return cached;
  const left = [],
    right = [];
  const result = comparePaths(pathKeys(a, left), pathKeys(b, right));
  const completed = result.matched
    .flatMap(({ a, b, delta }) => (delta === null ? [] : [{ a, b, delta }]))
    .sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta));
  const comparison = { b, result, left, right, completed };
  comparisons.set(a, comparison);
  return comparison;
}
function deltaTone(delta) {
  if (delta > 0) return 'warn';
  return delta < 0 ? 'ok' : 'neutral';
}
function comparisonMark(node, match, side) {
  if (!match) return { text: 'only in ' + side.toUpperCase(), tone: 'info' };
  if (side === 'a') return null;
  const delta = durationDelta(match.durationMs, node.durationMs);
  if (delta === null) return null;
  return { text: signed(delta), tone: deltaTone(delta) };
}
function comparisonText(row, other, side) {
  if (!row.search) {
    const { node, key } = row;
    const mark = comparisonMark(node, other.get(key), side);
    row.search = [node.kind, node.name, duration(node.durationMs), mark?.text].join(' ');
  }
  return row.search;
}
function compareNode({ key, node, parent }, other, side, groups) {
  const mark = comparisonMark(node, other.get(key), side);
  const depth = node.depth ?? 0;
  const children = (groups.get(node) ?? []).map((child) => compareNode(child, other, side, groups)).join('');
  const childList = () => {
    if (!children) return '';
    const flatClass = depth >= MAX_INDENT ? ' class="is-flat"' : '';
    return `<ul role="group"${flatClass}>${children}</ul>`;
  };
  const detached = parent && !groups.has(parent);
  const context = detached ? `<span class="ui-help">Under ${e(parent.name)} · </span>` : '';
  const level = detached ? ' ' + kit.badge('d' + depth, 'neutral') : depthBadge(depth);
  return (
    `<li class="data-line${children ? '' : ' ui-tree-leaf'}"><span class="ui-tree-head">${context}${kit.badge(node.kind, 'neutral')} <span class="ui-tree-label">${e(node.name)}</span>${level} ` +
    `<span class="ui-tree-facts">${e(duration(node.durationMs))}${mark ? ' ' + kit.badge(mark.text, mark.tone) : ''}</span></span>` +
    childList() +
    '</li>'
  );
}
function compareList(ctx, rows, other, side) {
  const label = 'activity ' + side.toUpperCase();
  let tools = '';
  if (rows.length > 50) {
    const key = 'activity-compare-tree-' + side;
    const pager = ctx.pager(key);
    const result = kit.pageItems(rows, pager, { text: (row) => comparisonText(row, other, side) });
    pager.page = result.page;
    result.search = pager.search;
    tools = kit.tableTools(key, result, { searchLabel: 'steps in ' + label });
    rows = result.items;
    if (!rows.length) return tools + `<p class="ui-empty" role="status">No steps match “${e(result.search)}”.</p>`;
  }
  const visible = new Set(rows.map(({ node }) => node));
  const groups = Map.groupBy(rows, ({ parent }) => (visible.has(parent) ? parent : null));
  const items = (groups.get(null) ?? []).map((row) => compareNode(row, other, side, groups)).join('');
  return `${tools}<ul class="ui-tree" aria-label="Step tree of ${label}">${items}</ul>`;
}
function comparePanel(ctx, d) {
  const [idA, idB] = d.compare;
  const closer =
    '<p><button type="button" class="ui-button ui-small" id="activity-close-compare" data-activity-action="close-compare">Close comparison</button></p>';
  const a = d.compared?.[idA],
    b = d.compared?.[idB];
  if (!a || !b) return `<p role="status" class="ui-help">Loading activities ${e(short(idA))} and ${e(short(idB))}…</p>`;
  const broken = [
    [idA, a],
    [idB, b],
  ].filter(([, tree]) => tree.error);
  if (broken.length)
    return (
      broken
        .map(([id, tree]) =>
          kit.notice(
            tree.status === 404
              ? `No retained activity has the id ${id} (it never existed or was dropped as the least recently active beyond the limit).`
              : `Activity ${id} could not be read: ${failed(tree)}`,
            'warn',
          ),
        )
        .join('') + closer
    );
  const { result, completed, left, right } = comparisonFor(a, b);
  const running = result.matched.length - completed.length;
  const rootDelta = durationDelta(a.trace?.durationMs, b.trace?.durationMs);
  const names = (items) => {
    if (!items.length) return '0';
    return `${e(items.length)}: ${items
      .slice(0, 10)
      .map(({ node }) => `<code>${e(node.kind + ' ' + node.name)}</code>`)
      .join(', ')}${items.length > 10 ? ' +' + e(items.length - 10) : ''}`;
  };
  const facts = kit.kv([
    [
      'Activities',
      `A <a href="${e(openHref(d, idA))}"><code>${e(short(idA))}</code></a> ${e(a.root?.name ?? '')} · B <a href="${e(openHref(d, idB))}"><code>${e(short(idB))}</code></a> ${e(b.root?.name ?? '')}`,
    ],
    [
      'Root duration',
      `${e(duration(a.trace?.durationMs))} → ${e(duration(b.trace?.durationMs))}${rootDelta === null ? '' : ' (' + e(signed(rootDelta)) + ')'}`,
    ],
    ['Steps', `${e(a.trace?.spanCount ?? a.spans?.length ?? 0)} → ${e(b.trace?.spanCount ?? b.spans?.length ?? 0)}`],
    ['Matching steps', `${result.matched.length} total · ${completed.length} completed · ${running} running`],
    ['Only in B (added)', names(result.added)],
    ['Only in A (missing from B)', names(result.missing)],
  ]);
  const changes = kit.table({
    key: 'activity-compare',
    searchLabel: 'matching steps',
    caption: 'Matching steps, largest duration change first',
    result: kit.pageItems(completed, ctx.pager('activity-compare'), { searchable: false }),
    searchable: false,
    emptyText: 'No matching step has ended in both activities.',
    columns: [
      { label: 'Step', render: (item) => `${kit.badge(item.b.kind, 'neutral')} ${e(item.b.name)}` },
      { label: 'A', render: (item) => e(duration(item.a.durationMs)) },
      { label: 'B', render: (item) => e(duration(item.b.durationMs)) },
      { label: 'Change', render: ({ delta }) => kit.badge(signed(delta), deltaTone(delta)) },
    ],
  });
  const side = (rows, other, id, which) =>
    `<section aria-labelledby="activity-compare-${which}"><h4 id="activity-compare-${which}">${which.toUpperCase()} · <code>${e(short(id))}</code></h4>` +
    compareList(ctx, rows, other, which) +
    '</section>';
  return (
    facts +
    '<h4>Completed matches by largest duration change</h4>' +
    changes +
    `<div class="ui-compare">${side(left, result.right, idA, 'a')}${side(right, result.left, idB, 'b')}</div>` +
    closer
  );
}

// ---- Log stream, Findings, Pages & render, Stats
/** Log lines of the page that the bar keeps (range, search, type), newest first. */
function logWindow(d, answer) {
  const items = answer.items ?? [];
  if (d.logHistory.length) return items;
  const latest = answer.latestSequence ?? items.at(-1)?.sequence ?? 0;
  return [...items, ...[...d.lines.values()].filter((line) => line.sequence > latest)].slice(-LOG_WINDOW);
}
function streamLines(d, recent) {
  const from = Date.parse(traceQuery(d).get('from') ?? '');
  const to = Date.parse(d.filters.to ?? '');
  const q = d.filters.q.toLowerCase();
  const types = d.type ? d.type.split(',') : null;
  return recent
    .filter(
      (line) =>
        (!types || types.includes(line.type)) &&
        (!Number.isFinite(from) || Date.parse(line.time) >= from) &&
        (!Number.isFinite(to) || Date.parse(line.time) <= to) &&
        (!q || valueContains(line, q)),
    )
    .sort((a, b) => b.sequence - a.sequence);
}
function logPanel(ctx, d) {
  const answer = currentAnswer(ctx, d, 'logs');
  if (refusedFilter(ctx, d)) return '';
  if (answer?.error) return kit.notice(`The log stream could not be read: ${failed(answer)}`, 'warn');
  if (!answer) return '<p role="status" class="ui-help">Loading log lines…</p>';
  const window = logWindow(d, answer);
  const all = streamLines(d, window);
  const findings = all.filter((line) => line.type === 'diagnostic');
  const folded = !d.showFindings && d.type !== 'diagnostic';
  const lines = folded ? all.filter((line) => line.type !== 'diagnostic') : all;
  const pager = ctx.pager('activity-log');
  // A log reads in longer pages than a table: 50 lines unless the reader chose another size.
  if (!d.logPaged) pager.size = d.logPaged = kit.PAGE_SIZES.at(-1);
  const columns = [
    { label: 'Time', sortKey: 'time', sortValue: (line) => line.sequence, render: (line) => when(line.time) },
    {
      label: 'Type',
      sortKey: 'type',
      render: (line) => kit.badge(line.type, LEVEL_TONES[line.level] ?? 'neutral'),
    },
    {
      label: 'Line',
      sortKey: 'line',
      sortValue: (line) => lineText(line),
      render: (line) => `<span class="ui-log-text">${e(lineText(line))}</span>`,
    },
    {
      label: 'Activity',
      className: 'ui-actions',
      render: (line) =>
        line.traceId
          ? `<a class="ui-button ui-small" href="${e(openHref(d, line.traceId, line.spanId ?? null))}" aria-label="Open the activity of log line ${e(line.sequence)}">Open activity →</a>`
          : '',
    },
  ];
  const order = sortedBy(ctx, 'activity-log', lines, columns, { key: 'time', order: 'desc' });
  const page = kit.pageItems(order.items, pager, { searchable: false });
  const toggle = chooseLazy(
    findings.length,
    () =>
      `<button type="button" class="ui-button ui-small" id="activity-show-findings" data-activity-action="show-findings" aria-pressed="${!folded}">${folded ? '+' + e(findings.length) + ' findings' : 'Fold findings'}</button>`,
    () => '',
  );
  const windows =
    (d.logHistory.length
      ? '<button type="button" class="ui-button ui-small" id="activity-log-newer" data-activity-action="log-newer">Newer log window</button>'
      : '') +
    (window.length && (answer.more || window[0].sequence > answer.items?.[0]?.sequence)
      ? '<button type="button" class="ui-button ui-small" id="activity-log-older" data-activity-action="log-older">Older log window</button>'
      : '');
  const retained = answer.retained ?? window.length;
  const range = d.logHistory.length ? 'Older window' : 'Latest window';
  const dropped = answer.dropped ? ` · ${answer.dropped} dropped by retention as of refresh` : '';
  const statusText = `${range} · ${plural(window.length, 'line')} available to search${dropped}`;
  const status = `<span class="ui-help" role="status">${e(statusText)}</span>`;
  // The lines start right under the toolbar; the type is a filter (the drawer), the rest sits under the lines.
  return kit.dataTable({
    id: 'activity-log',
    caption: 'Log lines, newest first',
    items: page.items,
    result: page,
    emptyText: retained
      ? 'No log line matches in this window.'
      : 'No log lines are recorded yet. Open a portal page to generate activity.',
    footActions: footOf(toggle + windows + status + tabHelp(ctx, 'log')),
    rowAttrs: (line) => ({ class: `ui-log-row ui-level-${line.level ?? 'info'}`, 'data-log-sequence': line.sequence }),
    sort: order.sort,
    columns,
  });
}
/**
 * A client-side list sorted like the shared tables (the shell toggles `ctx.pager(id).sort` from the header buttons;
 * `fallback` is the order before any choice). Returns the sort shown in the header and the sorted items.
 */
function sortedBy(ctx, id, items, columns, fallback) {
  const sort = ctx.pager(id).sort ?? fallback;
  return { sort, items: kit.sortItems(items, columns, sort) };
}
const FINDING_META = new Set(['code', 'severity', 'level', 'time', 'lastTime', 'traceId', 'spanId', 'path', 'message']);
// A finding's human names, best first: what ran (step, flow, action), then the table and the route.
const FINDING_NAMES = [
  'name',
  'displayName',
  'stepName',
  'flowName',
  'workflowName',
  'action',
  'entity',
  'table',
  'route',
];
const GUID = /^\{?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\}?$/i;
/** An id, key, file or path field: shown only when the finding names nothing. */
const idLike = (key, value) =>
  /(?:id|key|file|path)$/i.test(key) || GUID.test(String(value)) || /[\\/]/.test(String(value));
/** A display name an export file carries (Workflows/When-an-order-is-created-<guid>.json); null for a bare id. */
function fileName(file) {
  const base = String(file ?? '')
    .split(/[\\/]/)
    .pop()
    .replace(/\.[^.]+$/, '')
    .replace(/-?\{?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\}?$/i, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  return base && /[a-z]/i.test(base) ? base : null;
}
/**
 * What a finding says: its message (or description, detail, error message); else its human name (step, flow or action
 * name, table, route, or the name in its export file) with up to two short plain fields; ids and paths only when it names
 * nothing (PLUGIN_ASYNC_COMPLETED, FLOW_TRIGGER_COMPLETED and FLOW_ACTION carry fields, not a message).
 */
function findingText(item) {
  const said = item.message ?? item.description ?? item.detail ?? item.summary ?? item.error?.message;
  if (said) return String(said);
  const plain = Object.entries(item).filter(
    ([key, value]) => !FINDING_META.has(key) && value !== null && value !== '' && typeof value !== 'object',
  );
  const named = FINDING_NAMES.find((key) => item[key] && !GUID.test(String(item[key])));
  const name = named ? String(item[named]) : fileName(item.sourceFile ?? item.file);
  const fields = plain
    .filter(([key, value]) => key !== named && !idLike(key, value) && String(value).length <= 60)
    .slice(0, 2)
    .map(([key, value]) => `${key} ${value}`);
  const ids = name
    ? []
    : plain
        .filter(([key, value]) => idLike(key, value))
        .slice(0, 1)
        .map(([key, value]) => `${key} ${value}`);
  return [name, ...fields, ...ids].filter(Boolean).join(' · ');
}
/** A finding group's summary: its first text (and path), and how many other texts the group holds. */
function firstMessage(group) {
  const texts = [...new Set(group.map(findingText).filter(Boolean))];
  const first = group.find((item) => findingText(item)) ?? group[0];
  const others = texts.length - 1;
  return `${findingText(first)}${first.path ? ' · ' + first.path : ''}${others > 0 ? ' · +' + plural(others, 'other message') : ''}`;
}
function findingsPanel(ctx, d) {
  const answer = d.findings;
  if (!answer) return '<p role="status" class="ui-help">Loading findings…</p>';
  if (answer.error) return kit.notice(`Findings could not be read: ${failed(answer)}`, 'warn');
  const from = Date.parse(traceQuery(d).get('from') ?? '');
  const to = Date.parse(d.filters.to ?? '');
  const q = d.filters.q.toLowerCase();
  const items = (answer.diagnostics ?? []).filter(
    (item) =>
      (!Number.isFinite(from) || !item.time || Date.parse(item.lastTime ?? item.time) >= from) &&
      (!Number.isFinite(to) || !item.time || Date.parse(item.time) <= to) &&
      (!q || valueContains(item, q)),
  );
  if (!items.length)
    return `<p class="ui-help">${answer.diagnostics?.length ? 'No finding matches these filters.' : 'No finding: nothing was observed at startup or during a request.'}</p>`;
  const groups = new Map();
  for (const item of items) {
    const key = item.code || item.type || item.severity || 'Observation';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  const ordered = [...groups].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  const counts = `<span class="ui-help">${e(plural(items.length, 'finding'))} in ${e(plural(ordered.length, 'code'))} · ${e(items.filter((item) => item.traceId).length)} during an activity</span>`;
  // One row per code: the code and count, then the first message; opening it lists every occurrence.
  const columns = [
    { label: 'Code', sortKey: 'code', sortValue: ([code]) => code, render: ([code]) => `<code>${e(code)}</code>` },
    {
      label: 'Count',
      sortKey: 'count',
      sortValue: ([, group]) => group.length,
      render: ([, group]) => {
        const bad = group.some((item) => /error|fail/i.test(item.severity ?? item.level ?? ''));
        return kit.badge(String(group.length), bad ? 'bad' : 'warn');
      },
    },
    {
      label: 'Findings',
      sortKey: 'message',
      sortValue: ([, group]) => firstMessage(group),
      render: ([code, group]) => {
        const page = kit.pageItems(group, ctx.pager(`activity-finding:${code}`), { searchable: false });
        return (
          `<details class="ui-finding-group" data-ui-section="activity:finding:${e(code)}"${ctx.open?.('activity:finding:' + code) ? ' open' : ''}>` +
          `<summary><span class="ui-finding-first">${e(firstMessage(group))}</span></summary>` +
          (page.total > page.size ? kit.tableFoot(`activity-finding:${code}`, page) : '') +
          findingItems(d, page.items) +
          '</details>'
        );
      },
    },
  ];
  const order = sortedBy(ctx, 'activity-findings', ordered, columns, { key: 'count', order: 'desc' });
  return kit.dataTable({
    id: 'activity-findings',
    caption: 'Findings by code',
    result: kit.pageItems(order.items, ctx.pager('activity-findings'), { searchable: false }),
    footActions: footOf(counts + tabHelp(ctx, 'findings')),
    rowAttrs: () => ({ class: 'ui-finding-row' }),
    sort: order.sort,
    columns,
  });
}
function pagesPanel(ctx, d) {
  const state = ctx.state?.() ?? {};
  const pages = (state.status?.pages ?? state.pages ?? []).map((page) => {
    const route = typeof page === 'string' ? page : (page.path ?? page.route ?? page.url ?? '/');
    return { name: typeof page === 'string' ? page : (page.name ?? page.title ?? route), route };
  });
  const q = d.filters.q.toLowerCase();
  const shown = pages.filter((page) => !q || `${page.name} ${page.route}`.toLowerCase().includes(q));
  const evidence = state.evidence ?? state.status?.evidence ?? {};
  const byRoute = d.pages?.byRoute ?? {};
  // Page, its last activity and the actions; on a phone the actions sit under the page (activity.css).
  const columns = [
    {
      label: 'Page',
      sortKey: 'name',
      render: (page) => `${e(page.name)}<span class="ui-help ui-trace-origin"><code>${e(page.route)}</code></span>`,
    },
    {
      label: 'Last activity',
      sortKey: 'last',
      sortValue: (page) => byRoute[page.route]?.startedAt ?? null,
      render: (page) => {
        const item = byRoute[page.route];
        const proof = evidence.path === page.route ? ` · ${evidenceBadge(evidence)}` : '';
        return item
          ? `<a href="${e(openHref(d, item.traceId))}">${when(item.startedAt)}</a> ${activityResult(item, item.root)} ${e(duration(item.durationMs))}${proof}`
          : `<span class="ui-help">${e(lastPageActivityText(d))}</span>${proof}`;
      },
    },
    {
      label: 'Actions',
      className: 'ui-actions',
      render: (page) =>
        `${pageRoute(page.route) ? '<a class="ui-button ui-small" href="' + e(page.route) + '" target="_blank" rel="noopener">Open page ↗</a> ' : ''}` +
        (byRoute[page.route]
          ? `<button type="button" class="ui-button ui-small" id="activity-sources-${e(page.route)}" data-activity-sources="${e(page.route)}" aria-pressed="${d.sourcesFor === page.route}">Template sources</button>`
          : ''),
    },
  ];
  const order = sortedBy(ctx, 'activity-pages', shown, columns, { key: 'name', order: 'asc' });
  const listed = kit.pageItems(order.items, ctx.pager('activity-pages'), { searchable: false });
  const table = kit.dataTable({
    id: 'activity-pages',
    caption: 'Pages of the portal export with their last activity',
    result: listed,
    sort: order.sort,
    footActions: footOf(tabHelp(ctx, 'pages')),
    emptyText: pages.length ? 'No page matches the search.' : 'The runtime status lists no page of the portal export.',
    columns,
  });
  const answer = d.sourcesFor ? currentAnswer(ctx, d, 'pageSources') : null;
  const sources =
    d.sourcesFor && byRoute[d.sourcesFor]
      ? `<section class="ui-activity-sources" id="activity-page-sources" tabindex="-1" aria-labelledby="activity-page-sources-title"><h3 id="activity-page-sources-title">Template sources of <code>${e(d.sourcesFor)}</code></h3>` +
        chooseLazy(
          !answer || answer.route !== d.sourcesFor,
          () => '<p role="status" class="ui-help">Resolving template sources…</p>',
          () =>
            chooseLazy(
              answer.error,
              () => kit.notice(`Template sources could not be resolved: ${failed(answer)}`, 'warn'),
              () => renderedRows(ctx, d, answer.spans, answer, true),
            ),
        ) +
        '</section>'
      : '';
  const urls = Object.entries(evidence.artifactUrls ?? {}).filter(
    ([, url]) => typeof url === 'string' && url.startsWith('/__sim/') && !url.includes('\\'),
  );
  const evidenceBlock = chooseLazy(
    evidence.path,
    () =>
      `<h3>Rendering evidence</h3>${kit.kv([
        ['Compared route', `<code>${e(evidence.path)}</code> ${evidenceBadge(evidence)}`],
        ['Captured', when(evidence.time)],
        ...(evidence.pixels
          ? [
              [
                'Different pixels',
                e(
                  evidence.pixels.different +
                    ' / ' +
                    evidence.pixels.total +
                    ' (' +
                    (Number(evidence.pixels.fraction || 0) * 100).toFixed(4) +
                    '%)',
                ),
              ],
            ]
          : []),
      ])}${urls.map(([label, url]) => '<a class="ui-button ui-small" href="' + e(url) + '" target="_blank" rel="noopener">' + e(label) + ' screenshot ↗</a>').join(' ')}`,
    () => '<p class="ui-help">No rendering evidence is saved: run verify to compare a page with the live site.</p>',
  );
  return (
    (d.pages?.error
      ? kit.notice(
          `Last activities could not be read: ${failed(d.pages)}. Open Tools and select Refresh to retry.`,
          'warn',
        )
      : '') +
    table +
    sources +
    evidenceBlock
  );
}
function lastPageActivityText(d) {
  if (!d.pages) return 'Checking recent activity…';
  if (d.pages.error) return 'Activity unavailable';
  return d.pages.complete ? 'No retained activity' : 'No match in latest 200 render activities';
}
function timeline(d) {
  const buckets = Array.isArray(d.stats?.timeline) ? d.stats.timeline : [];
  if (!buckets.length) return '<p class="ui-help">No step matches, so there is no timeline.</p>';
  const width = 1000,
    height = 80,
    step = width / buckets.length,
    max = Math.max(1, ...buckets.map((bucket) => bucket.count));
  const gap = Math.min(2, step / 4);
  // One tab stop for the whole timeline (roving tabindex): the narrowed or last-focused bucket, else the first.
  const narrowed = buckets.findIndex((bucket) => bucket.bucketStart === d.filters.from);
  const current = Math.min(buckets.length - 1, d.bucketFocus ?? Math.max(0, narrowed));
  const bars = buckets
    .map((bucket, index) => {
      const x = (index * step + gap / 2).toFixed(2),
        w = Math.max(0.5, step - gap).toFixed(2);
      const h = ((bucket.count / max) * height).toFixed(2),
        eh = ((bucket.errors / max) * height).toFixed(2);
      const label = `${kit.clock(bucket.bucketStart)}: ${plural(bucket.count, 'step')}, ${plural(bucket.errors, 'error')}${bucket.p95 === null || bucket.p95 === undefined ? '' : ', p95 ' + duration(bucket.p95)}. Narrow the time range to this bucket.`;
      return (
        `<g class="ui-histogram-bucket" role="button" id="activity-bucket-${index}" tabindex="${index === current ? 0 : -1}" data-activity-bucket="${e(bucket.bucketStart)}" data-bucket-index="${index}" aria-label="${e(label)}"><title>${e(label)}</title>` +
        `<rect class="ui-histogram-hit" x="${(index * step).toFixed(2)}" y="0" width="${step.toFixed(2)}" height="${height}"></rect>` +
        `<rect class="ui-histogram-count" x="${x}" y="${(height - h).toFixed(2)}" width="${w}" height="${h}"></rect>` +
        (bucket.errors
          ? `<rect class="ui-histogram-errors" x="${x}" y="${(height - eh).toFixed(2)}" width="${w}" height="${eh}"></rect>`
          : '') +
        '</g>'
      );
    })
    .join('');
  return (
    `<figure class="ui-histogram"><svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="group" aria-label="Steps per ${e(duration(d.stats.bucketMs))} bucket; arrow keys move between buckets">${bars}</svg>` +
    `<figcaption class="ui-histogram-axis"><span>${when(d.stats.from)}</span><span>${e(buckets.length)} buckets of ${e(duration(d.stats.bucketMs))} · errors in red</span><span>${when(d.stats.to)}</span></figcaption></figure>`
  );
}
function breakdown(ctx, d) {
  const [key, label, member] = BREAKDOWNS.find(([id]) => id === d.breakdown) ?? BREAKDOWNS[0];
  const rows = Object.entries(d.stats?.[member] ?? {}).map(([name, item]) => ({ name, ...item }));
  const metric = (label, value) => `<span class="ui-activity-metric" aria-hidden="true">${label}</span>${value}`;
  const columns = [
    { label, sortKey: 'name', render: (item) => `<code>${e(item.name)}</code>` },
    { label: 'Steps', sortKey: 'count', render: (item) => metric('Steps', e(item.count)) },
    {
      label: 'Errors',
      sortKey: 'errors',
      render: (item) => metric('Errors', item.errors ? kit.badge(item.errors, 'bad') : '0'),
    },
    { label: 'p50', sortKey: 'p50', render: (item) => metric('p50', e(item.p50 === null ? '—' : duration(item.p50))) },
    { label: 'p95', sortKey: 'p95', render: (item) => metric('p95', e(item.p95 === null ? '—' : duration(item.p95))) },
    { label: 'Max', sortKey: 'max', render: (item) => metric('Max', e(item.max === null ? '—' : duration(item.max))) },
    {
      label: 'Filter',
      className: 'ui-actions',
      render: (item) =>
        `<button type="button" class="ui-button ui-small" data-activity-pivot="${e(key)}" data-value="${e(item.name)}" aria-label="Only ${e(label.toLowerCase())} ${e(item.name)}">Filter</button>`,
    },
  ];
  // Its column filters (the kit's drawer; the shell keeps them in ctx.pager(id).filters) narrow before sorting.
  const filters = ctx.pager('activity-breakdown').filters ?? {};
  const order = sortedBy(ctx, 'activity-breakdown', kit.filterItems(rows, columns, filters), columns, {
    key: 'count',
    order: 'desc',
  });
  const table = kit.dataTable({
    id: 'activity-breakdown',
    caption: `Steps by ${label.toLowerCase()}`,
    // The bottom bar like every Activity table: count, rows and pager (the zone stays named once, in Stats' own bar).
    result: kit.pageItems(order.items, ctx.pager('activity-breakdown'), { text: (item) => item.name }),
    // Its own search and Filters · n in its toolbar row: it is a table inside Stats, not the tab's main list.
    search: true,
    filters,
    sort: order.sort,
    emptyText: 'No step matches.',
    columns,
  });
  return kit.tabs({
    key: 'activity-breakdown',
    label: 'Break steps down by',
    items: BREAKDOWNS.map(([id, text]) => ({ id, label: text })),
    selected: key,
    panelHtml: table,
  });
}
/** Root p95 of the current window against the equal-length window before it. */
function trendTile(d) {
  const tile = { label: 'Root p95 vs before', value: '—' };
  if (!d.previous || d.previous.none) return { ...tile, detail: 'choose a time range to compare' };
  if (d.previous.error) return { ...tile, detail: `the previous window could not be read: ${failed(d.previous)}` };
  const now = d.stats?.roots?.p95,
    before = d.previous.roots?.p95;
  const span = d.previous.length ? ` ${duration(d.previous.length)}` : '';
  if (before === null || before === undefined) return { ...tile, detail: `no ended activity in the previous${span}` };
  if (now === null || now === undefined) return { ...tile, detail: `${duration(before)} in the previous${span}` };
  const change = before > 0 ? ((now - before) / before) * 100 : null;
  return {
    ...tile,
    value:
      change === null
        ? '—'
        : `${chooseLazy(
            change > 0,
            () => '+',
            () =>
              chooseLazy(
                change < 0,
                () => '−',
                () => '±',
              ),
          )}${Math.abs(change).toFixed(0)}%`,
    tone: chooseLazy(
      change > 10,
      () => 'warn',
      () =>
        chooseLazy(
          change < -10,
          () => 'ok',
          () => 'neutral',
        ),
    ),
    detail: `${duration(now)} now · ${duration(before)} in the previous${span}`,
  };
}
/** One line per step reference of /trace/stats (slowest, errors): a link to the step, its duration and error. */
function spanReferences(d, items, emptyText) {
  if (!items.length) return `<p class="ui-help">${e(emptyText)}</p>`;
  return `<ol class="ui-span-refs">${items
    .map(
      (item) =>
        `<li class="data-line"><a href="${e(openHref(d, item.traceId, item.spanId))}">${kit.badge(item.kind ?? '—', 'neutral')} <span class="ui-span-ref-name">${e(item.name)}</span></a>` +
        ` <span class="ui-span-ref-meta">${e(duration(item.durationMs))}${item.entity ? ' · ' + e(item.entity) : ''} · ${when(item.startedAt)}</span>` +
        (item.error ? `<span class="ui-span-ref-error">${e(errorText(item.error))}</span>` : '') +
        '</li>',
    )
    .join('')}</ol>`;
}
function statsPanel(ctx, d) {
  if (refusedFilter(ctx, d)) return '';
  const stats = currentAnswer(ctx, d, 'stats');
  if (!stats) return '<p role="status" class="ui-help">Loading statistics…</p>';
  if (stats.error) return kit.notice(`Statistics could not be read: ${failed(stats)}`, 'warn');
  const kinds = stats.byKind ?? {},
    status = stats.byStatus ?? {};
  const overall = stats.overall ?? {},
    roots = stats.roots;
  const errors = overall.errors ?? 0,
    denied = status.denied?.count ?? 0;
  const percentiles = (figures) =>
    figures?.p50 === null || figures?.p50 === undefined ? '—' : `${duration(figures.p50)} / ${duration(figures.p95)}`;
  return (
    kit.tiles([
      {
        label: 'Activities',
        value: roots?.count ?? '—',
        detail: `${roots?.failed ?? 0} failed · ${d.settings?.status?.retained ?? 0} retained`,
      },
      { label: 'Steps', value: overall.count ?? 0, detail: `p50 / p95 ${percentiles(overall)}` },
      { label: 'Failed steps', value: errors, tone: errors ? 'bad' : 'neutral' },
      { label: 'Denied steps', value: denied, tone: denied ? 'warn' : 'neutral' },
      {
        label: 'Root p50 / p95',
        value: percentiles(roots),
        detail: roots?.max === null || roots?.max === undefined ? '—' : `max ${duration(roots.max)}`,
      },
      trendTile(d),
      // Counted over the kept, filtered activities (Health counts since start).
      {
        label: 'Plug-in step runs',
        value: kinds['plugin-step']?.count ?? 0,
        detail: 'in the kept, filtered activities',
      },
      { label: 'Flow runs', value: kinds['flow-run']?.count ?? 0 },
      { label: 'Connector calls', value: kinds.connector?.count ?? 0 },
    ]) +
    `<div class="ui-span-spotlight"><section aria-labelledby="activity-slowest-title"><h3 id="activity-slowest-title">Slowest steps</h3>${spanReferences(d, (stats.slowest ?? []).slice(0, 5), 'No step has ended.')}</section>` +
    `<section aria-labelledby="activity-errors-title"><h3 id="activity-errors-title">Latest errors</h3>${spanReferences(d, (stats.errors ?? []).slice(0, 5), 'No step ended in error.')}</section></div>` +
    `<h3>Timeline</h3>${timeline(d)}<h3>Breakdown</h3>${breakdown(ctx, d)}` +
    bottomBar(ctx, 'stats', '')
  );
}

// ---- Settings
const LEVEL_NOTES = {
  off: 'Stop recording activities and their steps.',
  summary: 'Every step with names, timing, result, attributes and events. No request or response payload is captured.',
  full: 'Summary plus redacted inputs and outputs (bodies, queries, plug-in targets, flow actions). Each payload costs a deep copy and one JSON serialisation.',
};
function settingsPanel(ctx, d) {
  if (!d.settings) return '<p role="status" class="ui-help">Loading tracing settings…</p>';
  if (d.settings.error) return kit.notice(`Tracing settings could not be read: ${failed(d.settings)}`, 'warn');
  const settings = d.settings.settings ?? {},
    status = d.settings.status ?? {},
    persist = status.persist ?? {};
  const levels = LEVELS.map((level) => {
    const note =
      LEVEL_NOTES[level] + (level === 'off' && auditServed(ctx) ? ' The request audit still records requests.' : '');
    return (
      `<div class="ui-check"><input type="radio" id="activity-level-${level}" name="level" value="${level}"${settings.level === level ? ' checked' : ''} aria-describedby="activity-level-${level}-help">` +
      `<label for="activity-level-${level}">${e(level[0].toUpperCase() + level.slice(1))}</label></div>${kit.fieldHelp('activity-level-' + level, note)}`
    );
  }).join('');
  return (
    `<form id="${SETTINGS_FORM}" class="ui-form" data-activity-settings><fieldset><legend>Tracing level</legend>${levels}</fieldset>` +
    `<div class="ui-check"><input type="checkbox" id="activity-persist" name="persist"${settings.persist ? ' checked' : ''} aria-describedby="activity-persist-help"><label for="activity-persist">Persist ended activities</label></div>` +
    `${fieldHelp(ctx, 'activity-persist', 'activity.settings', 'persist')}` +
    `<fieldset class="ui-limits"><legend>Retention limits</legend>${LIMITS.map(
      ([name, label, min, max]) =>
        `<div><label for="activity-limit-${name}">${e(label)}</label><input id="activity-limit-${name}" name="${name}" type="number" min="${min}" max="${max}" step="1" required value="${e(settings[name] ?? '')}" aria-describedby="activity-limit-${name}-help">` +
        `${fieldHelp(ctx, 'activity-limit-' + name, 'activity.settings', name)}</div>`,
    ).join('')}</fieldset>` +
    '<p><button type="submit" class="ui-button ui-primary ui-small">Save tracing settings</button> ' +
    '<button type="button" class="ui-button ui-small" data-activity-action="clear">Clear activities</button></p></form>' +
    '<h3>Store</h3>' +
    kit.kv([
      ['Activities kept', e(status.retained ?? 0)],
      ['Steps kept', `${e(status.spans ?? 0)} · ${e(status.running ?? 0)} running`],
      ['Dropped', `${e(status.dropped ?? 0)} activities · ${e(status.droppedSpans ?? 0)} steps`],
      ['Memory estimate', e(`${Math.round((status.memoryBytes ?? 0) / 1024)} KiB`)],
      ['Live listeners', e(status.listeners ?? 0)],
      [
        'Persistence',
        chooseLazy(
          persist.enabled,
          () =>
            `<code>${e(persist.directory ?? '—')}</code> · ${e(persist.written ?? 0)} written · ${e(persist.failures ?? 0)} failed${persist.lastError ? ' · ' + e(persist.lastError) : ''}`,
          () => `off${persist.lastError ? ' · ' + e(persist.lastError) : ''}`,
        ),
      ],
    ])
  );
}

/** Puts `text` on the clipboard; when the browser refuses, shows it selected in a read-only field instead. */
async function copy(ctx, d, label, text) {
  try {
    await globalThis.navigator.clipboard.writeText(text);
    d.copied = null;
    ctx.notify(`${label} copied.`);
    ctx.render?.();
  } catch {
    d.copied = { label, text };
    ctx.render?.();
    const field = globalThis.document?.getElementById('activity-copy-fallback');
    field?.focus();
    field?.select?.();
  }
}

function needsLoad(ctx, d, [part, key]) {
  return d.forced.has(part) || d.keys[part] !== key || d[SLOTS[part] ?? part] == null;
}

function keepLoadAnswer(ctx, d, part, key, stamp, value) {
  // A newer load of this part started, or the address moved on: this answer is stale.
  if (stamp !== d.generations[part] || wanted(ctx, d).get(part) !== key) return;
  const was = d.settings?.settings;
  if (part === 'settings') {
    if (was && ['level', 'persist', ...LIMITS.map(([n]) => n)].some((n) => was[n] !== value?.settings?.[n]))
      ctx.forgetDraft?.(SETTINGS_FORM);
  }
  if (part === 'list' && value && !value.error && value.page) ctx.pager('activity-list').page = value.page;
  d[SLOTS[part] ?? part] = value;
  // A page the store clamped (fewer pages than asked) is the page shown: no second read for it.
  d.keys[part] = part === 'list' ? wanted(ctx, d).get('list') : key;
}

function currentAnswer(ctx, d, part) {
  return d.keys[part] === wanted(ctx, d).get(part) ? d[SLOTS[part] ?? part] : null;
}
function copyAction(ctx, d, what) {
  if (what === 'link') {
    const where = globalThis.location;
    return copy(ctx, d, 'Link', `${where?.origin ?? ''}${where?.pathname ?? '/_sim/'}#${hashOf(d)}`);
  }
  if (what === 'span') return copy(ctx, d, 'Step id', d.spanId ?? '');
  if (what === 'json') return copy(ctx, d, 'Activity JSON', JSON.stringify(d.tree ?? null, null, 2));
  return copy(ctx, d, 'Activity id', d.traceId ?? '');
}
/** What Export downloads, behind an (i); a host without the bundle route gets the activity-only text. */
function exportHelp(ctx) {
  const fields = helpEntry(ctx, ID).fields ?? {};
  const text = served(ctx, '/activity') ? fields.exportFormat : fields.exportFormatActivities;
  return text ? kit.info({ id: 'activity-export-format-help', label: 'About Export', text }) : '';
}
/** "How this works" for the chrome's (i) after the breadcrumb: `activity.about`, else the view's own help. */
function aboutHelp(ctx) {
  const entry = helpEntry(ctx, `${ID}.about`).intro ? helpEntry(ctx, `${ID}.about`) : helpEntry(ctx, ID);
  if (!entry.intro) return null;
  return {
    text: entry.intro,
    steps: entry.steps ?? [],
    docs: entry.doc ? [kit.docLink(entry.doc, ctx.docs?.() ?? {})] : [],
  };
}
/** The workspace tabs as a tablist (kit.tabs markup and keys) whose panel is rendered on its own under the toolbar. */
const tabStrip = (items, selected) =>
  `<span class="ui-tablist ui-activity-tabstrip" role="tablist" aria-label="Activity workspace">${items
    .map(
      (item) =>
        `<button type="button" role="tab" class="ui-tab" id="activity-tabs-tab-${e(item.id)}" aria-selected="${item.id === selected}" aria-controls="activity-tabs-panel" tabindex="${item.id === selected ? 0 : -1}" data-tab="activity-tabs" data-tab-id="${e(item.id)}">${e(item.label)}</button>`,
    )
    .join('')}</span>`;
/** A tab the address names that this host does not serve: one line says so (an old #evidence link, say). */
function tabNote(ctx, d) {
  if (d.tab === tabOf(ctx, d)) return '';
  return `<p class="ui-help ui-activity-note">${e(tabLabel(d.tab))} is not available on this host; showing Activities.</p>`;
}
/** The export link of the current filters: the bundle (N1 /activity/export) or the activities alone. */
function exportLink(ctx, d) {
  const bundle = served(ctx, '/activity');
  const format = !bundle && d.exportFormat.startsWith('bundle') ? 'ndjson' : d.exportFormat;
  const query = sortQuery(d, traceQuery(d));
  if (format.startsWith('bundle')) {
    query.set('format', 'bundle');
    if (format === 'bundle-otlp') query.set('traces', 'otlp');
    return `${API}/activity/export?${query}`;
  }
  query.set('format', format);
  return `${API}/trace/export?${query}`;
}

const TOOLS = 'activity-tools';
function toolsMenu(ctx, d) {
  const formats = EXPORT_FORMATS.filter(([value]) => served(ctx, '/activity') || !value.startsWith('bundle'));
  const selected = formats.some(([value]) => value === d.exportFormat) ? d.exportFormat : formats[0][0];
  const activities = tabOf(ctx, d) === 'activities';
  const audit = activities && auditMode(ctx, d);
  const sort = activities && !audit ? activitySortPicker(d) : '';
  const exportActivities =
    `<label for="activity-export-format">Export format</label>${exportHelp(ctx)}` +
    `<select id="activity-export-format" data-activity-export-format aria-describedby="activity-export-format-help">${formats
      .map(([value, text]) => `<option value="${value}"${selected === value ? ' selected' : ''}>${e(text)}</option>`)
      .join('')}</select>` +
    `<a class="ui-button ui-small" id="activity-export" href="${e(exportLink(ctx, d))}" download>Download export</a>`;
  let exportAudit = '';
  if (audit) {
    const href = `${API}/audit/export?${auditQuery(d)}`;
    exportAudit = `<a class="ui-button ui-small" id="activity-export-audit" href="${e(href)}" download>Download request audit (JSON)</a>`;
  }
  return (
    `<details class="ui-activity-tools" data-disclosure="${TOOLS}"${ctx.open?.(TOOLS) ? ' open' : ''}>` +
    '<summary class="ui-button ui-small" id="activity-tools-trigger">Tools</summary>' +
    '<div class="ui-activity-tools-body" data-disclosure-body><div class="ui-toolbar">' +
    '<button type="button" class="ui-button ui-small" id="activity-refresh" data-activity-action="refresh">Refresh</button>' +
    '<button type="button" class="ui-button ui-small" id="activity-settings" data-activity-action="settings">Tracing settings</button></div>' +
    sort +
    exportAudit +
    exportActivities +
    '</div></details>'
  );
}

function activitySortPicker(d) {
  const options = {
    'start:desc': 'Newest first',
    'start:asc': 'Oldest first',
    'duration:desc': 'Longest duration',
    'duration:asc': 'Shortest duration',
    'spans:desc': 'Most steps',
    'spans:asc': 'Fewest steps',
    'errors:desc': 'Most errors',
    'errors:asc': 'Fewest errors',
  };
  const selected = `${d.sort.by}:${d.sort.order}`;
  return (
    '<label for="activity-order">Sort activities</label><select id="activity-order" data-activity-order>' +
    Object.entries(options)
      .map(([value, label]) => `<option value="${value}"${value === selected ? ' selected' : ''}>${label}</option>`)
      .join('') +
    '</select>'
  );
}

function setSort(ctx, d, by, order, renderNow = true) {
  if (!Object.hasOwn(SORTS, by)) return;
  d.sort = { by, order };
  ctx.pager('activity-list').page = 1;
  syncHash(d);
  void reload(ctx);
  if (renderNow) ctx.render?.();
}

// ---- Keyboard: `/` focuses search, Escape closes, ↑/↓ move between activities (also when focus is outside the view).
let keys = null;
function rowStep(event, from) {
  const rows = [...(globalThis.document?.querySelectorAll?.('[data-activity-open]') ?? [])];
  if (!rows.length) return false;
  const index = rows.indexOf(from);
  let next;
  if (index < 0) {
    if (event.key === 'ArrowDown') next = 0;
    else next = rows.length - 1;
  } else if (event.key === 'ArrowDown') next = index + 1;
  else next = index - 1;
  if (next < 0 || next >= rows.length) return true;
  event.preventDefault();
  rows[next].focus();
  return true;
}
const typing = (target) => Boolean(target?.closest?.('input, select, textarea, [contenteditable="true"]'));

function setLogType(ctx, d, type) {
  if (d.type === type) return;
  d.type = type;
  d.logHistory = [];
  d.lines.clear();
  ctx.pager('activity-log').page = 1;
}

/* NOSONAR */ function submitFilters(ctx, d, event, target, apply) {
  if (event.type !== 'submit' || !target('[data-activity-filters]')) return undefined;
  event.preventDefault();
  const fields = Object.fromEntries(
    [...new FormData(target('[data-activity-filters]'))].map(([name, value]) => [name, String(value).trim()]), // NOSONAR: stringification is intentional here
  );
  const previous = { ...d.filters };
  for (const name of FILTERS) if (Object.hasOwn(fields, name)) d.filters[name] = fields[name];
  if (Object.hasOwn(fields, 'type')) setLogType(ctx, d, fields.type);
  for (const name of ['from', 'to'])
    if (d.filters[name] && d.filters[name] === localInput(previous[name])) d.filters[name] = previous[name];
    else if (d.filters[name]) {
      const at = Date.parse(d.filters[name]);
      d.filters[name] = Number.isFinite(at) ? new Date(at).toISOString() : '';
    }
  if (d.filters.from || d.filters.to) d.range = 'custom';
  else if (Object.hasOwn(RANGES, fields.range)) d.range = fields.range;
  else d.range = 'all';
  return apply();
}

function changeTextFilter(d, event, target, apply) {
  const text = event.type === 'change' ? target('[data-activity-filters] input[name], [data-activity-search]') : null;
  if (!text || !FILTERS.includes(text.name)) return undefined;
  const value = String(text.value ?? '').trim();
  const time = text.type === 'datetime-local';
  if (time && value === localInput(d.filters[text.name])) return true;
  const at = time && value ? Date.parse(value) : Number.NaN;
  if (time) {
    if (Number.isFinite(at)) d.filters[text.name] = new Date(at).toISOString();
    else d.filters[text.name] = '';
  } else d.filters[text.name] = value;
  if (time) {
    if (d.filters.from || d.filters.to) d.range = 'custom';
    else if (d.range === 'custom') d.range = 'all';
  }
  return apply(true);
}

function changeFilterChoice(ctx, d, event, target, apply) {
  if (event.type !== 'change' || !target('[data-activity-filters] [data-activity-select]')) return undefined;
  const field = target('[data-activity-select]');
  if (field.name === 'range') {
    if (!Object.hasOwn(RANGES, field.value)) return true;
    d.range = field.value;
    d.filters.from = d.filters.to = '';
  } else if (field.name === 'type') setLogType(ctx, d, field.value);
  else if (FILTERS.includes(field.name)) d.filters[field.name] = field.value;
  return apply();
}

/* NOSONAR */ function changeActivityControls(ctx, d, event, target) {
  if (event.type === 'change' && target('[data-activity-tab-select]'))
    return selectTab(ctx, d, 'activity-tabs', target('[data-activity-tab-select]').value, 'activity-tab-select');
  if (event.type === 'change' && target('[data-activity-order]')) {
    const [by, order] = target('[data-activity-order]').value.split(':');
    setSort(ctx, d, by, order === 'asc' ? 'asc' : 'desc');
    return true;
  }
  if (event.type === 'change' && target('[data-table-size="activity-list"]')) {
    const pager = ctx.pager('activity-list');
    pager.size = Number(target('[data-table-size="activity-list"]').value);
    pager.page = 1;
    void reload(ctx);
    return true;
  }
  if (event.type === 'change' && target('[data-activity-export-format]')) {
    const format = target('[data-activity-export-format]').value;
    if (EXPORT_FORMATS.some(([value]) => value === format)) d.exportFormat = format;
    ctx.render?.();
    return true;
  }
  if (event.type === 'change' && target('[data-activity-pick]')) {
    const box = target('[data-activity-pick]'),
      id = box.dataset.activityPick;
    d.picked = d.picked.filter((item) => item !== id);
    if (box.checked) d.picked = [...d.picked, id].slice(-2);
    ctx.render?.();
    return true;
  }
  if (event.type === 'change' && target('[data-activity-errors-only]')) {
    d.errorsOnly = Boolean(target('[data-activity-errors-only]').checked);
    syncHash(d);
    ctx.render?.();
    return true;
  }
  if (event.type === 'input' && target('[data-activity-span-search]')) {
    d.spanSearch = target('[data-activity-span-search]').value;
    syncHash(d);
    ctx.render?.();
    return true;
  }
  return undefined;
}

function keyboardTab(ctx, d, event, target) {
  const tab = target('[role="tab"][data-tab]');
  if (!tab || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return undefined;
  event.preventDefault();
  let ids;
  if (tab.dataset.tab === 'activity-tabs') ids = tabsFor(ctx).map(([id]) => id);
  else if (tab.dataset.tab === 'activity-detail') ids = detailTabs(ctx, d, d.tree ?? {}).map(({ id }) => id);
  else ids = BREAKDOWNS.map(([id]) => id);
  const next = step(ids.length, ids.indexOf(tab.dataset.tabId), event.key);
  return selectTab(ctx, d, tab.dataset.tab, ids[next]);
}

function keyboardBucket(ctx, d, event, target) {
  const bucket = target('[data-activity-bucket]');
  if (bucket && (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault();
    return narrow(ctx, d, bucket.dataset.activityBucket);
  }
  if (!bucket || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return undefined;
  event.preventDefault();
  d.bucketFocus = step(d.stats?.timeline?.length ?? 1, Number(bucket.dataset.bucketIndex), event.key);
  ctx.render?.();
  focus(`activity-bucket-${d.bucketFocus}`);
  return true;
}

function handleActivityKeydown(ctx, d, event, target) {
  if (event.key === 'Escape' && target('.ui-activity-tools[open]')) {
    event.preventDefault();
    target('.ui-activity-tools[open]').open = false;
    ctx.render?.();
    focus('activity-tools-trigger');
    return true;
  }
  const tabResult = keyboardTab(ctx, d, event, target);
  if (tabResult !== undefined) return tabResult;
  const bucketResult = keyboardBucket(ctx, d, event, target);
  if (bucketResult !== undefined) return bucketResult;
  if (typing(event.target)) return false;
  if (event.key === '/') {
    event.preventDefault();
    focus('activity-q');
    return true;
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') return rowStep(event, target('[data-activity-open]'));
  if (event.key === 'Escape' && d.spanId) {
    event.preventDefault();
    return closeSpan(ctx, d);
  }
  if (event.key === 'Escape' && d.traceId) {
    event.preventDefault();
    return closeTrace(ctx, d);
  }
  return false;
}

export const view = {
  id: ID,
  label: LABEL,
  icon: '⋔',
  hosts: ['power-pages', 'standalone'],
  requires: ['/__sim/api/trace'],
  // Pages & render reads the page list and saved evidence from the workspace state: fetched fresh on entry.
  fresh: true,

  /** The address is the whole state: filters, range, tab, Live, the open activity (path segments) and its step. */
  route(ctx, params, segments = []) {
    const d = stateOf(ctx);
    const traceId = segments[0] || params.get('traceId') || null;
    const before = { list: listKey(ctx, d), traceId: d.traceId };
    d.filters = filtersOf(params);
    // A stale link naming a host this runtime does not trace shows every host instead of the runtime's refusal. The
    // API matches the host in any case (lib/trace-store.mjs), so the link's value is compared the same way.
    d.filters.host = d.filters.host.trim().toLowerCase();
    const hosts = hostsOf(ctx);
    if (d.filters.host && hosts.length && !hosts.includes(d.filters.host)) d.filters.host = '';
    // A section the address opens with a More filter set stays open when that filter is cleared.
    if (moreState(ctx, d).active > 0) d.more = true;
    const range = params.get('range');
    d.range = chooseLazy(
      Object.hasOwn(RANGES, range),
      () => range,
      () => (d.filters.from || d.filters.to ? 'custom' : 'all'),
    );
    d.sort = {
      by: Object.hasOwn(SORTS, params.get('sort')) ? params.get('sort') : 'start',
      order: params.get('order') === 'asc' ? 'asc' : 'desc',
    };
    d.tab = TAB_IDS.has(params.get('tab')) ? params.get('tab') : 'activities';
    setLogType(ctx, d, params.get('type') ?? '');
    d.whoName = (d.filters.who && params.get('whoName')?.trim()) || null;
    d.reads = params.get('reads') === '1';
    d.live = ['1', 'true', 'on'].includes(params.get('live') ?? '');
    d.traceId = traceId;
    d.spanId = (traceId && (segments[1] || params.get('spanId'))) || null;
    d.detail = DETAIL_TABS.some(([id]) => id === params.get('detail')) ? params.get('detail') : 'steps';
    d.stepsAs = params.get('steps') === 'tree' ? 'tree' : 'waterfall';
    d.spanSearch = params.get('spanSearch') ?? '';
    d.errorsOnly = params.get('errorsOnly') === 'true';
    selectComparison(ctx, d, compareOf(params.get('compare')));
    d.bucketFocus = null;
    if (listKey(ctx, d) !== before.list) ctx.pager('activity-list').page = 1;
    if (d.traceId !== before.traceId) clearTrace(d);
    // The link names a step, an activity or a comparison: that lands in view once it rendered.
    if (d.spanId) ctx.reveal?.('#activity-span-drawer');
    else if (d.traceId) ctx.reveal?.('#activity-detail-title');
    else if (d.compare) ctx.reveal?.('[data-ui-section="activity:compare"]');
    // The controls show the address, not what was typed before.
    ctx.forgetDraft?.(FILTER_FORM);
    cancelObsolete(d, wanted(ctx, d));
  },

  /** Fetches the parts whose key changed, plus the forced ones; an answer is kept only while it still matches. */
  async load(ctx, force = []) {
    const d = stateOf(ctx);
    const status = ctx.state?.()?.status;
    // A workspace Refresh replaces status even when the source fingerprint and runtime revision stay the same.
    const sourceStamp = JSON.stringify([status?.sourceFingerprint, status?.revision]);
    if (d.sourceStatus !== status || d.sourceStamp !== sourceStamp) {
      resetSources(d);
      d.sourceStatus = status;
      d.sourceStamp = sourceStamp;
      d.sourceRevision = status?.revision?.toString();
    }
    for (const part of force ?? []) {
      if (part === 'sources' || part === 'pageSources') resetSources(d);
      d.pending.get(part)?.controller.abort();
      d.pending.delete(part);
      d.forced.add(part);
    }
    for (let pass = 0; pass < 3 && viewActive(ctx); pass++) {
      // The settings decide whether the list reads traces or the audit: they come first.
      if (!d.settings || d.forced.has('settings')) await loadPart(ctx, d, 'settings', 'settings', Date.now());
      if (!viewActive(ctx)) return;
      // A part is read when what it shows changed, when forced, or when its answer was dropped (an activity closed).
      const wantedParts = wanted(ctx, d);
      cancelObsolete(d, wantedParts);
      const parts = [...wantedParts].filter((part) => needsLoad(ctx, d, part));
      if (!parts.length) break;
      // One clock reading per load: the range of the list, the stats and the window before it end at the same instant.
      const now = Date.now();
      await Promise.all(parts.map(([part, key]) => loadPart(ctx, d, part, key, now)));
    }
    if (!viewActive(ctx)) return;
    d.loaded = true;
    follow(ctx, d);
    if (d.spanId) await loadTargets(ctx, d);
  },

  leave(ctx) {
    const d = ctx?.data?.[ID];
    stopLive(d);
    if (keys) globalThis.document?.removeEventListener?.('keydown', keys);
    keys = null;
    if (d) {
      selectComparison(ctx, d, null);
      cancelObsolete(d, new Map());
      d.queued.clear();
      d.forced.clear();
      d.lines.clear();
      d.loaded = false;
      // Coming back reads everything again: the runtime moved on while the view was closed.
      d.keys = {};
      for (const part of Object.keys(FETCHERS)) d[SLOTS[part] ?? part] = null;
      d.linked = {};
    }
  },

  render(ctx) {
    const d = stateOf(ctx);
    // The scroll position of the column this render replaces (mounted puts it back).
    const shown = globalThis.document?.querySelector?.('.ui-trace-side');
    d.sideScroll = shown ? { key: shown.dataset.traceSide, top: shown.scrollTop } : null;
    const level = d.settings?.settings?.level;
    const liveOff = channelServed(ctx, 'trace') === false;
    const tabs = tabsFor(ctx);
    const tab = tabOf(ctx, d);
    const live = `<button type="button" class="ui-button ui-small" id="activity-live"${liveOff ? ' disabled' : ''} data-activity-action="live" aria-pressed="${Boolean(d.live)}" aria-label="Live" aria-describedby="activity-live-status">Live</button>`;
    const liveStatus = liveText(ctx, d, liveOff);
    const off = chooseLazy(
      level === 'off' && !auditServed(ctx),
      () => kit.notice('Tracing is off and this host keeps no request audit: nothing new is recorded.', 'warn'),
      () =>
        chooseLazy(
          level === 'off' && tab !== 'activities',
          () =>
            kit.notice('Tracing is off: only the request audit records new requests (Activities lists it).', 'warn'),
          () => '',
        ),
    );
    const auditOnly = AUDIT_ONLY.filter((name) => d.filters[name]);
    const noAudit =
      auditOnly.length && !auditServed(ctx)
        ? kit.notice(
            `This host keeps no request audit, so ${auditOnly.map((name) => LABELS[name]).join(', ')} cannot filter its activities.`,
            'warn',
          )
        : '';
    const logNote = tabs.some(([id]) => id === 'log')
      ? ''
      : '<p class="ui-help ui-activity-note">No server log stream on this host.</p>';
    const body = chooseLazy(
      tab === 'log',
      () => logPanel(ctx, d),
      () =>
        chooseLazy(
          tab === 'findings',
          () => findingsPanel(ctx, d),
          () =>
            chooseLazy(
              tab === 'pages',
              () => pagesPanel(ctx, d),
              () =>
                chooseLazy(
                  tab === 'stats',
                  () => statsPanel(ctx, d),
                  () => activitiesPanel(ctx, d),
                ),
            ),
        ),
    );
    const findingCount = Array.isArray(d.findings?.diagnostics) ? ` (${d.findings.diagnostics.length})` : '';
    const side =
      (d.compare
        ? panel(
            ctx,
            'compare',
            'Compare activities',
            `${short(d.compare[0])} · ${short(d.compare[1])}`,
            comparePanel(ctx, d),
            true,
          )
        : '') +
      (d.traceId
        ? `<section class="ui-activity-detail" data-ui-section="activity:detail" aria-labelledby="activity-detail-title">${detailPanel(ctx, d)}</section>`
        : '');
    // The tab strip sits in the chrome's toolbar row; its panel follows the toolbar directly.
    const strip = tabStrip(
      tabs.map(([id, label]) => ({ id, label: id === 'findings' ? `${label}${findingCount}` : label })),
      tab,
    );
    // On a phone the tabs are one select (the strip would wrap to two rows above the list).
    const tabPick = `<label class="ui-sr-only" for="activity-tab-select">Activity section</label><select id="activity-tab-select" class="ui-activity-tabselect" data-activity-tab-select>${tabs
      .map(
        ([id, label]) =>
          `<option value="${e(id)}"${id === tab ? ' selected' : ''}>${e(id === 'findings' ? label + findingCount : label)}</option>`,
      )
      .join('')}</select>`;
    const main =
      `<div class="ui-tabpanel ui-activity-panel" role="tabpanel" id="activity-tabs-panel" aria-labelledby="activity-tabs-tab-${e(tab)}">` +
      body +
      '</div>';
    return (
      kit.pageChrome({
        breadcrumb: { section: String(ctx.group?.() ?? 'Monitor'), page: LABEL },
        help: aboutHelp(ctx),
        actions: strip + tabPick + live + toolsMenu(ctx, d) + searchBox(tab, d) + quickFilter(tab, d),
        filters: { count: activeFilters(d), drawerId: DRAWER },
        chips: chips(ctx, d),
      }) +
      drawerOf(ctx, d) +
      `<p class="ui-help ui-activity-live-status" id="activity-live-status" role="status">${e(liveStatus)}</p>` +
      tabNote(ctx, d) +
      (d.liveRefused ? kit.notice(d.liveRefused, 'warn') : '') +
      off +
      noAudit +
      invalidFilter(ctx, d) +
      logNote +
      // At 1200 px and wider the open activity sits beside the list (ui-kit.css .ui-trace-layout).
      `<div class="ui-trace-layout${side ? ' has-detail' : ''}"><div class="ui-trace-main">${main}</div>${side ? '<div class="ui-trace-side" data-trace-side="' + e(sideKey(d)) + '">' + side + '</div>' : ''}</div>` +
      panel(ctx, 'settings', 'Tracing settings', level ? `level ${level}` : 'unavailable', settingsPanel(ctx, d))
    );
  },

  /** The open activity's column scrolls on its own beside the list (1200 px and wider); every render replaces it, so its
   * scroll position, read in render() before the replacement, is put back here. The document-level keys are attached
   * once: `/` focuses the search, Escape closes, ↓ enters the list from anywhere outside a field. */
  mounted(ctx) {
    const d = stateOf(ctx);
    const side = globalThis.document?.querySelector?.('.ui-trace-side');
    if (side && d.sideScroll?.key === side.dataset.traceSide) side.scrollTop = d.sideScroll.top;
    if (keys || typeof globalThis.document?.addEventListener !== 'function') return;
    keys = (event) => {
      if (event.defaultPrevented || globalThis.document.getElementById('content')?.contains(event.target)) return;
      if (typing(event.target) || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === '/' || event.key === 'Escape' || event.key === 'ArrowDown' || event.key === 'ArrowUp')
        view.handle(ctx, {
          type: 'keydown',
          key: event.key,
          target: event.target,
          preventDefault: () => event.preventDefault(),
        });
    };
    globalThis.document.addEventListener('keydown', keys);
  },

  /* NOSONAR: single-pass routine, splitting it would change shared state */ handle(ctx, event) {
    const d = stateOf(ctx);
    const target = (selector) => event.target?.closest?.(selector);
    /** The list state changed: page 1, the address, then what the open tab shows. */
    const apply = (keepForm = false) => {
      // A text field that applied on change keeps the form as typed (Enter submits it right after the change).
      if (!keepForm) ctx.forgetDraft?.(FILTER_FORM);
      ctx.pager('activity-list').page = 1;
      d.bucketFocus = null;
      syncHash(d);
      // The chips, the toggle count and the form show the new filters at once; the list follows when it loaded. A text
      // field that applied as focus left it renders with the list instead, so the click that moved focus still lands.
      if (!keepForm) ctx.render?.();
      void reload(ctx);
      return true;
    };
    const filterResult = submitFilters(ctx, d, event, target, apply);
    if (filterResult !== undefined) return filterResult;
    const textResult = changeTextFilter(d, event, target, apply);
    if (textResult !== undefined) return textResult;
    const choiceResult = changeFilterChoice(ctx, d, event, target, apply);
    if (choiceResult !== undefined) return choiceResult;
    const controlResult = changeActivityControls(ctx, d, event, target);
    if (controlResult !== undefined) return controlResult;
    const form = event.type === 'submit' ? target('[data-activity-settings]') : null;
    if (form) {
      event.preventDefault();
      const fields = new FormData(form);
      const body = {
        level: String(fields.get('level') ?? d.settings?.settings?.level ?? 'summary'),
        persist: fields.get('persist') !== null,
      };
      for (const [name] of LIMITS) {
        const value = fields.get(name);
        if (value !== null && String(value).trim() !== '') body[name] = Number(value); // NOSONAR: stringification is intentional here
      }
      const before = d.settings?.settings ?? {};
      return pending(ctx, event.submitter ?? form.querySelector('[type=submit]'), async () => {
        d.settings = await ctx.request('/trace/settings', { method: 'PUT', body: JSON.stringify(body) });
        // The saved settings are the truth now: the radios and limits show them, not the input before the save.
        ctx.forgetDraft?.(SETTINGS_FORM);
        const saved = d.settings?.settings ?? body;
        const limits = LIMITS.some(([name]) => Object.hasOwn(body, name) && body[name] !== before[name])
          ? `; keeps ${saved.traces} activities, ${saved.spansPerTrace} steps per activity, ${saved.payloadBytes} payload bytes`
          : '';
        ctx.notify(`Tracing level ${saved.level ?? body.level}${body.persist ? ', persisted' : ''}${limits}.`);
        ctx.render?.();
        // Turning tracing on or off switches the list between activities and the audit; a smaller retention drops
        // the oldest activities at once.
        if (saved.level !== before.level || (before.traces !== undefined && saved.traces < before.traces))
          void reload(ctx, ['list', 'stats']);
      });
    }
    if (event.type === 'keydown') return handleActivityKeydown(ctx, d, event, target);
    if (event.type !== 'click') return false;
    // A compare tick is a checkbox inside a row: it toggles natively and never opens the row's activity.
    if (target('[data-activity-pick]')) return true;
    const action = target('[data-activity-action]')?.dataset.activityAction;
    if (action === 'refresh') {
      d.lines.clear();
      resetSources(d);
      void reload(ctx, [...wanted(ctx, d).keys()]);
      return true;
    }
    if (action === 'clear-filters') {
      d.filters = blankFilters();
      d.range = 'all';
      setLogType(ctx, d, '');
      d.whoName = null;
      d.sort = defaultSort();
      apply();
      focus('activity-q');
      return true;
    }
    if (action === 'errors') {
      d.filters.hasErrors = d.filters.hasErrors === 'true' ? '' : 'true';
      apply();
      focus('activity-errors');
      return true;
    }
    if (action === 'startup') {
      setLogType(ctx, d, d.type === 'startup' ? '' : 'startup');
      apply();
      focus('activity-startup');
      return true;
    }
    if (action === 'more') {
      d.more = !moreState(ctx, d).open;
      ctx.render?.();
      focus('activity-more');
      return true;
    }
    if (action === 'settings') {
      const menu = target('.ui-activity-tools');
      if (menu) menu.open = false;
      ctx.reveal?.('[data-ui-section="activity:settings"]');
      ctx.render?.();
      return true;
    }
    if (action === 'live') {
      if (channelServed(ctx, 'trace') === false) return true;
      d.live = !d.live;
      d.liveRefused = null;
      syncHash(d);
      if (d.live) follow(ctx, d);
      else stopLive(d);
      ctx.render?.();
      return true;
    }
    if (action === 'reads') {
      d.reads = !d.reads;
      syncHash(d);
      ctx.render?.();
      return true;
    }
    if (action === 'show-findings') {
      d.showFindings = !d.showFindings;
      ctx.render?.();
      return true;
    }
    if (action === 'log-older' || action === 'log-newer') {
      const answer = currentAnswer(ctx, d, 'logs');
      if (!answer) return true;
      if (action === 'log-newer') d.logHistory.pop();
      else {
        const oldest = logWindow(d, answer)[0]?.sequence;
        if (oldest) d.logHistory.push(oldest);
      }
      ctx.pager('activity-log').page = 1;
      ctx.reveal?.('[data-table="activity-log"]');
      void reload(ctx);
      return true;
    }
    if (action === 'clear') {
      ctx.askConfirmation(
        'Clear activities?',
        'Remove every retained activity from this runtime. The request audit, log lines, findings and activity files already persisted stay.',
        async () => {
          await ctx.request('/trace/clear', { method: 'POST', body: '{}' });
          d.traceId = d.spanId = null;
          clearTrace(d);
          selectComparison(ctx, d, null);
          d.picked = [];
          ctx.pager('activity-list').page = 1;
          syncHash(d);
          await reload(ctx, ['list', 'stats', 'pages', 'settings']);
          ctx.notify('Activities cleared.');
        },
        'Clear activities',
      );
      return true;
    }
    if (action === 'compare') {
      if (d.picked.length !== 2) return true;
      selectComparison(ctx, d, [...d.picked], true);
      syncHash(d);
      ctx.reveal?.('[data-ui-section="activity:compare"]');
      void reload(ctx);
      ctx.render?.();
      return true;
    }
    if (action === 'close-compare') {
      selectComparison(ctx, d, null);
      syncHash(d);
      ctx.render?.();
      focus('activity-compare');
      return true;
    }
    if (action === 'copy-done') {
      d.copied = null;
      ctx.render?.();
      return true;
    }
    if (action === 'close-trace') return closeTrace(ctx, d);
    if (action === 'close-span') return closeSpan(ctx, d);
    const copyWhat = target('[data-activity-copy]')?.dataset.activityCopy;
    if (copyWhat) {
      void copyAction(ctx, d, copyWhat);
      return true;
    }
    const tab = target('[role="tab"][data-tab]');
    if (tab) return selectTab(ctx, d, tab.dataset.tab, tab.dataset.tabId);
    const as = target('[data-activity-steps-as]');
    if (as) {
      d.stepsAs = as.dataset.activityStepsAs === 'tree' ? 'tree' : 'waterfall';
      syncHash(d);
      ctx.render?.();
      focus(`activity-steps-${d.stepsAs}`);
      return true;
    }
    const bucket = target('[data-activity-bucket]');
    if (bucket) return narrow(ctx, d, bucket.dataset.activityBucket);
    const pivot = target('[data-activity-pivot]');
    if (pivot) {
      const name = pivot.dataset.activityPivot,
        value = pivot.dataset.value;
      if (name === 'actor') d.filters.who = value;
      else if (name === 'entity') d.filters.table = value;
      else d.filters[name] = value;
      return apply();
    }
    const chip = target('[data-activity-unfilter]');
    if (chip) {
      const name = chip.dataset.activityUnfilter;
      if (name === 'range') d.range = 'all';
      else if (name === 'type') setLogType(ctx, d, '');
      else if (FILTERS.includes(name)) d.filters[name] = '';
      if (!d.filters.who) d.whoName = null;
      if (d.range === 'custom' && !d.filters.from && !d.filters.to) d.range = 'all';
      apply();
      const next =
        FILTERS.find((filter) => d.filters[filter]) ??
        chooseLazy(
          RANGES[d.range],
          () => 'range',
          () =>
            chooseLazy(
              d.type,
              () => 'type',
              () => null,
            ),
        );
      focus(next ? `activity-chip-${next}` : 'activity-q');
      return true;
    }
    // The list sorts on the runtime: the same column again reverses, another one starts newest/largest first.
    const sort = target('[data-table-sort="activity-list"]');
    if (sort) {
      const by = sort.dataset.sortKey;
      setSort(ctx, d, by, d.sort.by === by && d.sort.order === 'desc' ? 'asc' : 'desc', false);
      return true;
    }
    const page = target('[data-table-page]');
    if (page) {
      const key = page.dataset.tablePage;
      ctx.pager(key).page += Number(page.dataset.delta);
      if (key === 'activity-list') void reload(ctx);
      else ctx.render?.();
      return true;
    }
    const children = target('[data-activity-children]');
    if (children) {
      const spanId = children.dataset.activityChildren;
      return pending(ctx, children, async () => {
        const found = await ctx
          .request(`/trace/spans?${new URLSearchParams({ parentSpanId: spanId, pageSize: '200' })}`)
          .catch(failure);
        d.children = found.error
          ? { spanId, ...found }
          : {
              spanId,
              traceIds: [...new Set(found.items.map((item) => item.traceId))].filter((id) => id !== d.traceId),
            };
        ctx.render?.();
      });
    }
    const sources = target('[data-activity-sources]');
    if (sources) {
      const route = sources.dataset.activitySources;
      d.sourcesFor = d.sourcesFor === route ? null : route;
      if (d.sourcesFor) ctx.reveal?.('#activity-page-sources');
      void reload(ctx);
      ctx.render?.();
      return true;
    }
    const span = target('[data-activity-span]');
    if (span) {
      d.spanId = span.dataset.activitySpan === d.spanId ? null : span.dataset.activitySpan;
      syncHash(d);
      // The landing is set before the render, so this render scrolls to and focuses the drawer.
      if (d.spanId) ctx.reveal?.('#activity-span-drawer');
      ctx.render?.();
      if (d.spanId) void loadTargets(ctx, d).then((read) => read && ctx.render?.());
      return true;
    }
    const open = target('[data-activity-open]');
    if (open) {
      if (open.dataset.activityOpen !== d.traceId) {
        d.traceId = open.dataset.activityOpen;
        d.spanId = null;
        clearTrace(d);
        d.spanSearch = '';
        d.errorsOnly = false;
      }
      syncHash(d);
      ctx.reveal?.('#activity-detail-title');
      void reload(ctx);
      ctx.render?.();
      return true;
    }
    return false;
  },
};

/** What the side column shows: the open activity and the compared pair. */
const sideKey = (d) => `${d.traceId ?? ''}|${d.compare?.join(',') ?? ''}`;
/** Closes the step drawer; focus returns to the step's label. */
function closeSpan(ctx, d) {
  const id = d.spanId;
  d.spanId = null;
  syncHash(d);
  ctx.render?.();
  focus(`activity-span-${id}`);
  return true;
}
/** Closes the open activity; focus returns to its row. */
function closeTrace(ctx, d) {
  const id = d.traceId;
  d.traceId = d.spanId = null;
  clearTrace(d);
  cancelObsolete(d, wanted(ctx, d));
  syncHash(d);
  ctx.render?.();
  focus(`activity-open-${id}`);
  return true;
}
/** The next index of a roving set for an arrow, Home or End key (wrapping). */
function step(length, index, key) {
  if (key === 'Home') return 0;
  if (key === 'End') return length - 1;
  return (index + (key === 'ArrowRight' ? 1 : -1) + length) % length;
}
function selectTab(ctx, d, key, id, focusId = `${key}-tab-${id}`) {
  if (key === 'activity-tabs') {
    if (!TAB_IDS.has(id)) return true;
    d.tab = id;
    syncHash(d);
    void reload(ctx);
  } else if (key === 'activity-detail') {
    d.detail = DETAIL_TABS.some(([tab]) => tab === id) ? id : 'steps';
    syncHash(d);
    void reload(ctx);
  } else if (BREAKDOWNS.some(([name]) => name === id)) d.breakdown = id;
  ctx.render?.();
  focus(focusId);
  return true;
}
/* NOSONAR: constant return value is part of the handler contract */ function narrow(ctx, d, bucketStart) {
  const start = Date.parse(bucketStart),
    size = Number(d.stats?.bucketMs);
  if (!Number.isFinite(start) || !(size > 0)) return true; // NOSONAR: operand can be NaN or undefined, the negated test differs
  d.filters.from = new Date(start).toISOString();
  d.filters.to = new Date(start + size - 1).toISOString();
  d.range = 'custom';
  d.traceId = d.spanId = null;
  clearTrace(d);
  ctx.forgetDraft?.(FILTER_FORM);
  ctx.pager('activity-list').page = 1;
  syncHash(d);
  void reload(ctx);
  return true;
}
