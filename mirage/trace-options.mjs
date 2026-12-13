// Selection, filters and settings can be checked before runtime discovery.
import { runtimeOrigin } from './testing/runtime.mjs';
import { TRACE_EXPORT_MAX, checkTraceFilters } from './lib/trace-store.mjs';
import { mergeTraceSettings } from './lib/trace-settings.mjs';

// The span filters, which watch also applies to the frames it receives.
const SPAN_FILTERS = [
  'from',
  'to',
  'kind',
  'module',
  'operation',
  'entity',
  'record-id',
  'status',
  'host',
  'actor-kind',
  'actor-id',
  'session-key',
  'visitor-id',
  'portal',
  'audit-id',
  'result',
  'search',
  'trace-id',
  'parent-span-id',
  'depth',
  'min-duration-ms',
  'has-errors',
];
const PAGING = new Set(['page', 'page-size', 'order', 'sort', 'bucket-ms']);
const FILTERS = [...SPAN_FILTERS, ...PAGING];
const SETTINGS = ['level', 'persist', 'traces', 'spans-per-trace', 'payload-bytes'];
const camel = (name) => name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
export const invalid = (message) => Object.assign(new Error(message), { code: 'InvalidArguments' });

// The partial settings change named by the flags (the runtime validates it), or null.
function settingsChange(values) {
  const named = SETTINGS.filter((name) => values[name] !== undefined);
  if (!named.length) return null;
  return Object.fromEntries(
    named.map((name) => {
      const value = values[name];
      if (name === 'level') return [name, value];
      if (name === 'persist') {
        if (value === 'true') return [name, true];
        if (value === 'false') return [name, false];
        return [name, value];
      }
      return [camel(name), /^\d+$/.test(value) ? Number(value) : value];
    }),
  );
}

const SHOW_USAGE =
  'trace show needs one TRACE_ID (or a unique prefix of at least 8 hexadecimal characters of the id), or --latest.';
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PREFIX = /^[0-9a-f]{8}[0-9a-f-]*$/i;

// show takes exactly one of a trace id (a full UUID or a prefix of one) and --latest.
function validateTracePositionals(action, rest, latest) {
  if (action !== 'show') {
    if (rest.length) throw invalid(`Unexpected argument: ${rest.join(' ')}`);
    return;
  }
  const [id] = rest;
  if (rest.length > 1 || Boolean(id) === Boolean(latest)) throw invalid(SHOW_USAGE);
  if (id && !UUID.test(id) && !PREFIX.test(id)) throw invalid(SHOW_USAGE);
}

function validateTraceFilters(action, filtered, change, latest) {
  const paging = filtered.find((name) => PAGING.has(name));
  if (paging && action === 'watch') throw invalid(`--${paging} applies to list, spans, stats and export, not watch.`);
  if (paging && action === 'show') throw invalid(`--${paging} does not apply to trace show.`);
  const filterable = ['list', 'spans', 'stats', 'export', 'watch'].includes(action) || (action === 'show' && latest);
  if (filtered.length && !filterable)
    throw invalid(`--${filtered[0]} filters list, spans, stats, export and watch only.`);
  if (change && action !== 'settings') throw invalid('Settings flags belong to trace settings.');
}

function validateTraceOptions(action, values) {
  if (values.count !== undefined && (action !== 'watch' || !/^[1-9]\d{0,8}$/.test(values.count)))
    throw invalid('--count must be a positive integer and applies to trace watch only.');
  if (values['trace-end'] && action !== 'watch') throw invalid('--trace-end applies to trace watch only.');
  if (values.latest && action !== 'show') throw invalid('--latest applies to trace show only.');
  if (values.utc && !['list', 'spans'].includes(action)) throw invalid('--utc applies to trace list and spans only.');
  for (const name of ['format', 'limit'])
    if (values[name] !== undefined && action !== 'export') throw invalid(`--${name} applies to trace export only.`);
  validateRuntimeSource(values);
}

// The runtime comes from one of --origin, --config/--site or --project, and an origin must be loopback.
function validateRuntimeSource(values) {
  if ([values.origin, values.config || values.site, values.project].filter(Boolean).length > 1)
    throw invalid('Use one of --origin, --config/--site or --project.');
  if (values.origin)
    try {
      runtimeOrigin(values.origin);
    } catch (error) {
      throw invalid(error.message);
    }
}

const EXPORT_FORMATS = ['json', 'ndjson', 'otlp', 'bundle'];
const refusedValue = (code, message, parameter) =>
  Object.assign(new RangeError(message), { status: 400, code, parameter });

// The store's own checks (InvalidTraceFilter naming the parameter), the export format and the settings change are
// refused before connecting, as the runtime would refuse them (exit 2); the runtime checks again.
export function createTraceFilters(filtered, values, change) {
  const filters = Object.fromEntries(filtered.map((name) => [camel(name), values[name]]));
  checkTraceFilters(filters);
  const limit = values.limit;
  if (limit && !(/^\d+$/.test(limit) && Number(limit) >= 1 && Number(limit) <= TRACE_EXPORT_MAX))
    throw refusedValue('InvalidTraceFilter', `limit must be an integer from 1 to ${TRACE_EXPORT_MAX}.`, 'limit');
  if (values.format !== undefined && !EXPORT_FORMATS.includes(values.format))
    throw refusedValue(
      'InvalidTraceFilter',
      `format must be one of ${EXPORT_FORMATS.join(', ')} (got ${JSON.stringify(values.format)}).`,
      'format',
    );
  if (change)
    try {
      mergeTraceSettings({}, change);
    } catch (error) {
      throw refusedValue('InvalidTraceSettings', error.message, undefined);
    }
  return filters;
}

// Keep selector and filter checks separate from path checks and runtime discovery.
export function checkTraceSyntax(action, rest, values) {
  validateTracePositionals(action, rest, values.latest);
  const filtered = FILTERS.filter((name) => values[name] !== undefined),
    change = settingsChange(values);
  validateTraceFilters(action, filtered, change, values.latest);
  validateTraceOptions(action, values);
  return { filtered, change };
}
