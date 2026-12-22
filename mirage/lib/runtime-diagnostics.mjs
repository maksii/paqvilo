// The runtime findings of both hosts: their severity and the bounded buffers they are kept in.

// The severities a diagnostic answers with; the level of its log line is the same word.
const SEVERITIES = new Set(['info', 'warning', 'error']);

// What a plug-in writes (ITracingService, ILogger): output of a run, not a finding about the project.
const PLUGIN_OUTPUT = new Set(['PLUGIN_CLR_TRACE', 'PLUGIN_CLR_TELEMETRY']);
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

/**
 * The bounded runtime diagnostics of one host. Plug-in trace and telemetry lines have a buffer of their own, so a chatty
 * plug-in never pushes a finding out; `list()` answers both in the order they were recorded.
 */
export function createDiagnosticLog({ limit }) {
  const buffers = { findings: [], output: [] };
  let sequence = 0;
  const kept = () => [...buffers.findings, ...buffers.output];
  return Object.freeze({
    record(entry) {
      const recorded = withSeverity(entry);
      const buffer = PLUGIN_OUTPUT.has(recorded.code) ? buffers.output : buffers.findings;
      buffer.push({ sequence: ++sequence, entry: recorded });
      if (buffer.length > limit) buffer.shift();
      return recorded;
    },
    list: () =>
      kept()
        .sort((a, b) => a.sequence - b.sequence)
        .map((item) => item.entry),
    find: (matches) => kept().find((item) => matches(item.entry))?.entry,
    some: (matches) => kept().some((item) => matches(item.entry)),
    /** Drops the given entries (known by identity), as a reload replaces the findings of the previous one. */
    remove(entries) {
      const dropped = new Set(entries);
      for (const [name, buffer] of Object.entries(buffers))
        buffers[name] = buffer.filter((item) => !dropped.has(item.entry));
    },
  });
}
