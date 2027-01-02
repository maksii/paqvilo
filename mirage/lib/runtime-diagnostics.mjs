// The runtime findings of both hosts: their severity, the length of their texts and the bounded buffers they are kept in.
import { Buffer } from 'node:buffer';
import { isDeepStrictEqual } from 'node:util';

// The severities a diagnostic answers with; the level of its log line is the same word.
const SEVERITIES = new Set(['info', 'warning', 'error']);

// What a plug-in writes (ITracingService, ILogger): output of a run, not a finding about the project.
const PLUGIN_OUTPUT = new Set(['PLUGIN_CLR_TRACE', 'PLUGIN_CLR_TELEMETRY']);
// The other lines that code of the project writes: server logic (Server.Logger) and the Liquid log tag.
const WRITTEN_LINES = new Set([...PLUGIN_OUTPUT, 'SERVER_LOGIC_LOG', 'liquid-log']);
// Records of runs. One that went as it should is output; a warning or an error among them is a finding.
const RUN_OUTPUT = new Set([
  'CONNECTOR_INVOKE',
  'FLOW_ACTION',
  'FLOW_TRIGGER_COMPLETED',
  'FLOW_TRIGGER_SKIPPED',
  'PLUGIN_ASYNC_COMPLETED',
  'RULE_FOLLOW_UP_COMPLETED',
  'RULE_FOLLOW_UP_SKIPPED',
]);
const isOutput = ({ code, severity }) => WRITTEN_LINES.has(code) || (severity === 'info' && RUN_OUTPUT.has(code));
// Findings that report normal progress when their source names no severity.
const PROGRESS = new Set([
  'CODE_SITE_PROJECT_SOURCE',
  'COMMITTED_JOB_RECOVERED',
  'CONNECTION_SIGNED_IN',
  'FLOW_TRIGGER_COMPLETED',
  'FLOW_TRIGGER_SKIPPED',
  'PLUGIN_ASYNC_COMPLETED',
  'PLUGIN_CLR_DEBUG_WAIT',
  'PLUGIN_CLR_HOST_READY',
  'PLUGIN_CLR_HOST_STARTED',
  'PLUGIN_CLR_HOST_STOPPED',
  'RULE_FOLLOW_UP_COMPLETED',
  'RULE_FOLLOW_UP_SKIPPED',
  'SOLUTION_CANVAS_INVENTORY',
  'SOURCES_RELOADED',
]);
// Entries written for every run, successful or not: only one that carries an error is more than information.
const RUN_RECORDS = new Set(['CONNECTOR_INVOKE', 'FLOW_ACTION']);
// Findings about a query, a page, a form or the sign-in of the project, raised by every request that meets the cause.
// Their other fields and the text can name what one visitor or one request holds, so causeFields alone tell two causes
// apart.
const QUERY_FINDINGS = new Set([
  'CALENDAR_JOINED_COLUMN',
  'CSV_DOWNLOAD_COLUMNS_MOVED',
  'EXTERNAL_LOGIN_PARAMETER_IGNORED',
  'EXTERNAL_LOGIN_PROVIDER_ERROR',
  'EXTERNAL_LOGIN_PROVIDER_UNKNOWN',
  'FETCH_JOIN_LIMIT_EXCEEDED',
  'FORM_CONSTANT_SUM_NOT_CHECKED',
  'FORM_COMPONENT_VALUE_MALFORMED',
  'FORM_SECURED_COLUMN_REFUSED',
  'FORM_STEP_ROW_OF_ANOTHER_TABLE',
  'MASKING_STORED_VALUE_TESTED',
  'ODATA_PERMISSION_QUERY_MODELED',
  'PAGE_FOOTER_OVERLAP',
  'PERMISSION_ANY_LINK_UNCHECKED',
  'PERMISSION_JOIN_NOT_RECORDED',
  'PERMISSION_JOIN_SELF_UNFILTERED',
  'PERMISSION_JOIN_WITHOUT_READ',
  'PERMISSION_LAMBDA_OWN_TABLE',
  'PERMISSION_LAMBDA_UNCHECKED',
  'PERMISSION_LINK_BUDGET_EXCEEDED',
  'PERMISSION_LIST_LIMIT_UNCHECKED',
  'PERMISSION_LIST_PATH_EMPTY',
  'PERMISSION_LIST_PATH_TOO_LONG',
  'PERMISSION_QUERY_DISTINCT_FORCED',
  'PERMISSION_RELATIONSHIP_MISSING',
  'PERMISSION_VIEW_JOIN_UNCHECKED',
  'PORTAL_VIEW_LINK_REFUSED',
  'REDIRECT_SITE_MARKER_NULL_REFERENCE',
  'WEBAPI_ADDRESS_TOO_LONG',
  'WEBAPI_APPLY_VALUES_DROPPED',
  'WEBAPI_COLLECTION_ADDRESS_REFUSED',
  'WEBAPI_COLLECTION_CREATE_UNCHECKED',
  'WEBAPI_LINK_TYPE_IGNORED',
  'WEBAPI_NESTED_EXPAND_EMPTY',
  'LIQUID_FETCH_CREATE_OPENS_TABLE',
  'LIQUID_FETCH_INFERRED_TABLE',
  'LIQUID_FETCH_RIGHT_UNRECORDED',
  'liquid-fetchxml-error',
  'WEBAPI_REFERENCE_TARGET_UNCHECKED',
  'WEBAPI_CREATED_ROW_HIDDEN',
  'WEBAPI_STRING_BODY_REFUSED',
  'WEBAPI_WRITE_HEADER_IGNORED',
]);
const CAUSE_FIELDS = ['code', 'table', 'readTable', 'view', 'path', 'selector', 'form', 'column'];
// A failed query of a page has a tag. A tag of a known template fails for one cause on every page that shows it.
const TAG_FIELDS = ['code', 'table', 'variable', 'reason', 'template', 'file', 'line'];
function causeFields({ code, template }) {
  if (code !== 'liquid-fetchxml-error' && code !== 'LIQUID_FETCH_INFERRED_TABLE') return CAUSE_FIELDS;
  return template ? TAG_FIELDS : [...TAG_FIELDS, 'path'];
}
// The address of a portal Web API or OData feed read, and a key in it: what stands in parentheses, quoted text included
// (a doubled quote is two quoted texts in a row).
const KEYED_ADDRESS = /^\/_(?:api|odata)\//i;
const ADDRESS_KEY = /\((?:'[^']*'|[^()'/])*\)/g;

// A finding can quote what a request holds: each of its texts is kept to this length.
const FINDING_TEXT_LIMIT = 4000;

/** `text`, or its first `limit` characters with a mark that says that it is cut and how long it was. */
export const cutText = (text, limit) =>
  // A copy of its own: a slice would keep the whole of a long text alive.
  text.length > limit
    ? Buffer.from(`${text.slice(0, limit)}… [cut, ${text.length} characters]`, 'utf16le').toString('utf16le')
    : text;

/** The finding with each of its texts cut to the limit; what a run or the code of the project writes stays whole. */
export const boundedFinding = (finding) =>
  isOutput(finding)
    ? finding
    : Object.fromEntries(
        Object.entries(finding).map(([field, value]) => [
          field,
          typeof value === 'string' ? cutText(value, FINDING_TEXT_LIMIT) : value,
        ]),
      );

// The severity of a diagnostic: its own when valid, else derived from its code, its error and its HTTP status.
function diagnosticSeverity(entry) {
  if (SEVERITIES.has(entry?.severity)) return entry.severity;
  const code = entry?.code ?? '';
  if (PLUGIN_OUTPUT.has(code) || PROGRESS.has(code)) return 'info';
  if (RUN_RECORDS.has(code)) return entry.error ? 'warning' : 'info';
  return entry?.status >= 500 || /error|fail/i.test(code) ? 'error' : 'warning';
}

/** The diagnostic with a valid `severity`; the same object when it already has one. */
export const withSeverity = (entry) => {
  const severity = diagnosticSeverity(entry);
  return entry?.severity === severity ? entry : { ...entry, severity };
};

// What an occurrence says without when it was and in which activity.
const withoutOccurrence = ({ time: _time, traceId: _trace, spanId: _span, ...finding }) => finding;

/**
 * The finding with `<id>` for each key of its address: the read of every row by ID is one cause, and the list holds no ID.
 */
function withoutRowKeys(finding) {
  if (!KEYED_ADDRESS.test(finding.path ?? '')) return finding;
  const [address, ...query] = finding.path.split('?');
  return { ...finding, path: [address.replace(ADDRESS_KEY, '(<id>)'), ...query].join('?') };
}

/** Whether two findings have one cause: the same query or element of the project, else the same finding word for word. */
function sameCause(a, b) {
  if (causeFields(a).some((field) => a[field] !== b[field])) return false;
  return QUERY_FINDINGS.has(a.code) || isDeepStrictEqual(withoutOccurrence(a), withoutOccurrence(b));
}

/**
 * The entry of a cause: the details of its latest occurrence, the time of the first one, how often it occurred and when it
 * last did. A finding whose own `count` counts something else (the pages a search leaves out) is its latest occurrence, so
 * `count` is a number of occurrences exactly where `lastTime` is.
 */
const causeEntry = (occurrence, times, first) =>
  occurrence.count === undefined
    ? { ...occurrence, time: first ?? occurrence.time, count: times, lastTime: occurrence.time }
    : occurrence;

/**
 * The bounded runtime diagnostics of one host. Output (the lines of plug-ins, server logic and the Liquid log tag, and the
 * records of runs that went as they should) has a buffer of its own, so much of it never pushes a finding out. A finding
 * that every request can repeat is one entry per cause, for the same reason. `list()` answers all in the order they were
 * last recorded.
 */
export function createDiagnosticLog({ limit }) {
  // `earlier` holds the entry of a cause as it was after an earlier activity, so that activity still names its finding.
  const buffers = { findings: [], output: [], earlier: [] };
  let sequence = 0;
  const kept = () => [...buffers.findings, ...buffers.output];
  const keep = (buffer, item) => {
    buffer.push(item);
    if (buffer.length > limit) buffer.shift();
    return item.entry;
  };
  const bufferOf = (entry) => (isOutput(entry) ? buffers.output : buffers.findings);
  function recordCause(occurrence) {
    const buffer = bufferOf(occurrence);
    const index = buffer.findIndex((item) => item.occurrence && sameCause(item.occurrence, occurrence));
    const previous = index < 0 ? null : buffer.splice(index, 1)[0];
    if (previous && previous.occurrence.traceId !== occurrence.traceId) keep(buffers.earlier, previous);
    const times = (previous?.times ?? 0) + 1;
    return keep(buffer, {
      sequence: ++sequence,
      cause: previous?.cause ?? sequence,
      occurrence,
      times,
      entry: causeEntry(occurrence, times, previous?.entry.time),
    });
  }
  return Object.freeze({
    /** `repeats`: a finding about the project that every request to the same page raises again. */
    record(entry, { repeats = false } = {}) {
      const recorded = withSeverity(entry);
      if (QUERY_FINDINGS.has(recorded.code)) return recordCause(withoutRowKeys(recorded));
      if (repeats) return recordCause(recorded);
      return keep(bufferOf(recorded), { sequence: ++sequence, entry: recorded });
    },
    /** With `earlier`, also the entry of each cause as earlier activities left it: what a reader of one activity needs. */
    list: ({ earlier = false } = {}) =>
      [...(earlier ? buffers.earlier : []), ...kept()]
        .sort((a, b) => a.sequence - b.sequence)
        .map((item) => item.entry),
    find: (matches) => kept().find((item) => matches(item.entry))?.entry,
    some: (matches) => kept().some((item) => matches(item.entry)),
    /** Drops the given entries (known by identity), as a reload replaces the findings of the previous one. */
    remove(entries) {
      const dropped = new Set(entries);
      const causes = new Set(
        kept()
          .filter((item) => dropped.has(item.entry))
          .map((item) => item.cause),
      );
      buffers.earlier = buffers.earlier.filter((item) => !causes.has(item.cause));
      for (const name of ['findings', 'output'])
        buffers[name] = buffers[name].filter((item) => !dropped.has(item.entry));
    },
  });
}
