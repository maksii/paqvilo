// What every paqvilo command shares on the command line: the JSON of a result, a failure and a help screen, and the
// suggestion beside a mistyped command or option. Help loads this module, so it imports nothing (test/cli-help-guard.mjs).

/** The version of every JSON document a command prints. */
const SCHEMA_VERSION = 1;

/** The arguments before a `--` terminator: a flag after it is a value. */
export const optionArguments = (args) => (args.includes('--') ? args.slice(0, args.indexOf('--')) : args);
export const jsonRequested = (args) => optionArguments(args).includes('--json');

/**
 * The JSON document of a finished command: the envelope, then the command's own fields where they always were. `ok` is
 * true exactly when the command exits 0.
 */
export const reportResult = (report, ok = true) => ({ schemaVersion: SCHEMA_VERSION, ok, ...report });

/** The errors of an inspected source: its `invalid...` findings, each of which makes the inspection exit 1. */
export const inspectionErrors = (findings) =>
  findings
    .filter((item) => typeof item?.code === 'string' && item.code.startsWith('invalid'))
    .map((item) => ({ ...item, message: item.message ?? item.reason ?? `Source inspection reported ${item.code}` }));

/** The text of a help screen, or its JSON document beside `--json`. */
export const helpText = (usage, json) =>
  json ? JSON.stringify({ schemaVersion: SCHEMA_VERSION, command: 'help', ok: true, usage }) : usage;

/** The refusal of --json without --help by a command whose --json formats its help alone. */
export const jsonHelpOnly = (command) =>
  Object.assign(new Error(`--json applies only with --help, where ${command} prints its help as JSON.`), {
    code: 'unsupported_option',
  });

/** The error of a failed command, with the name that was probably meant when the failure knows one. */
export const errorDetails = (error, code = error.code, message = error.message ?? String(error)) => ({
  code,
  message,
  ...(error.suggestion ? { suggestion: error.suggestion } : {}),
});

/** The code of a failure: its own, else one for the phase it failed in, the arguments, the configuration or the run. */
export function failureCode(error, phase) {
  if (error.code != null) return error.code;
  if (phase === 'arguments') return 'invalid_argument';
  return phase === 'configuration' ? 'configuration_error' : 'command_failed';
}

/** The document of a failed command. */
export const failedResult = (error, code, message) => ({
  schemaVersion: SCHEMA_VERSION,
  ok: false,
  error: errorDetails(error, code, message),
});

/**
 * The state file of a runtime as a report names it. A `dry-run` keeps its state in memory and writes no file: it
 * reports null, and `stateKey` is the path that `--state` selects the runtime with.
 */
export const stateReport = (stateFile, level) =>
  level === 'dry-run' ? { stateFile: null, stateKey: stateFile ?? null } : { stateFile: stateFile ?? null };

/** Edits (insert, remove, replace) that turn `from` into `to`; an adjacent transposition counts as two. */
export function editDistance(from, to) {
  let previous = Array.from({ length: to.length + 1 }, (_, i) => i);
  for (let i = 1; i <= from.length; i++) {
    const row = [i];
    for (let j = 1; j <= to.length; j++)
      row[j] = Math.min(row[j - 1] + 1, previous[j] + 1, previous[j - 1] + Number(from[i - 1] !== to[j - 1]));
    previous = row;
  }
  return previous[to.length];
}

/** The one of `names` that `name` was probably meant to be: at most two edits and half of the longer word; else null. */
function closestName(name, names) {
  if (typeof name !== 'string' || name.length > 100) return null;
  const [closest] = [...names]
    .map((candidate) => ({ candidate, edits: editDistance(name, candidate) }))
    .sort((a, b) => a.edits - b.edits);
  const limit = closest && Math.min(2, Math.floor(Math.max(name.length, closest.candidate.length) / 2));
  return closest && closest.edits <= limit ? closest.candidate : null;
}

/** The refusal `message` of a mistyped `name`, with its closest known name. `kind` is command, action or option. */
export function unknownNameError(message, { kind, name, names, code, next = '' }) {
  const closest = closestName(name, names);
  const suggestion = closest && (kind === 'option' ? `--${closest}` : closest);
  const hint = suggestion ? ` Closest ${kind}: ${suggestion}.` : '';
  const error = new Error(message + hint + next);
  if (code) error.code = code;
  if (suggestion) error.suggestion = suggestion;
  return error;
}
