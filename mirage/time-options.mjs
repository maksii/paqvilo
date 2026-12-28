// What `paqvilo mirage time` accepts, and the request of /_sim/api/time that it stands for.
import { unknownNameError } from '../lense/cli-contract.mjs';
import { TOOL_ACTIONS } from './tool-options.mjs';

const MOVES = ['shift', 'newest', 'at', 'spread', 'undo'];
const SELECTORS = ['config', 'site', 'env', 'repo', 'source-profile'];
const RUNTIME = [...SELECTORS, 'origin', 'project', 'json', 'help'];
const CHOICE = ['table', 'id', 'filter', 'column', 'only', 'exclude', 'no-history', 'label', 'dry-run'];
/** The options of each action besides those that select the runtime. */
const OPTIONS = {
  show: [],
  set: ['freeze', 'dry-run'],
  shift: ['dry-run'],
  freeze: ['dry-run'],
  resume: ['dry-run'],
  advance: ['max-runs', 'dry-run'],
  apply: ['dry-run'],
  reset: ['part', 'dry-run'],
  'records shift': CHOICE,
  'records newest': [...CHOICE, 'ago', 'at'],
  'records at': [...CHOICE, 'ago', 'at', 'keep'],
  'records spread': [...CHOICE, 'last', 'from', 'to', 'mode', 'seed'],
  'records undo': ['all', 'dry-run'],
};

const unknown = (what, name, names) =>
  unknownNameError(`Unknown ${what} "${name}"; use ${names.join(', ')}.`, { kind: 'action', name, names });

function one(action, values, what) {
  if (values.length !== 1) throw new Error(`time ${action} takes ${what}; got ${values.length} values.`);
  return values[0];
}
function none(action, values) {
  if (values.length) throw new Error(`Unexpected argument "${values[0]}"; time ${action} takes options only.`);
}

function wholeNumber(text, option) {
  if (text === undefined) return undefined;
  if (!/^\d+$/.test(text)) throw new Error(`--${option} must be a whole number; got ${JSON.stringify(text)}.`);
  return Number(text);
}

const defined = (entries) => Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));

function placement(kind, options) {
  const [column] = options.column ?? [];
  if (kind === 'spread')
    return defined({
      last: options.last,
      from: options.from,
      to: options.to,
      column,
      mode: options.mode,
      seed: options.seed,
    });
  if (!column) throw new Error(`time records ${kind} needs --column NAME.`);
  return defined({ column, ago: options.ago, at: options.at, keep: kind === 'at' ? options.keep : undefined });
}

/** The move of `time records shift|newest|at|spread`. */
function recordMove(kind, values, options) {
  if (kind !== 'shift') none(`records ${kind}`, values);
  const columns = options.column ?? [];
  // shift moves the named columns. The others place the first one, and the rest of the record keeps its distance to it.
  const named = kind === 'shift' || options.only || columns.length > 1 ? columns : [];
  return defined({
    tables: options.table,
    ids: options.id,
    filter: options.filter,
    columns: named.length ? named : undefined,
    exclude: options.exclude,
    history: options['no-history'] ? false : undefined,
    [kind]:
      kind === 'shift'
        ? one('records shift', values, 'one duration with a sign, such as +3d')
        : placement(kind, options),
  });
}

function recordsRequest([kind, ...values], options) {
  if (kind === undefined) throw new Error(`time records needs one of ${MOVES.join(', ')}.`);
  if (kind !== 'undo') return { action: 'records', moves: [recordMove(kind, values, options)], label: options.label };
  if (values.length > 1 || (values.length && options.all)) throw new Error('time records undo takes one ID or --all.');
  return { action: 'undo', id: values[0], all: options.all };
}

const REQUESTS = {
  // A time of several words needs no quotes: time set next monday 08:30.
  set(values, options) {
    if (!values.length)
      throw new Error('time set takes a time, such as 2026-12-31T22:00:00Z, +3d or "tomorrow 09:00".');
    return { at: values.join(' '), frozen: options.freeze };
  },
  shift: (values) => ({ by: one('shift', values, 'one duration with a sign, such as +3d or -1h') }),
  freeze: (values) => none('freeze', values),
  resume: (values) => none('resume', values),
  advance: (values, options) => ({
    by: one('advance', values, 'one duration, such as 2h'),
    maxRuns: wholeNumber(options['max-runs'], 'max-runs'),
  }),
  apply: (values) => ({ situation: one('apply', values, 'the name of one situation') }),
  reset(values, options) {
    none('reset', values);
    const { part } = options;
    if (part !== undefined && !['server', 'records'].includes(part))
      throw new Error(`--part must be server or records; got ${JSON.stringify(part)}.`);
    return part === undefined ? {} : { server: part === 'server', records: part === 'records' };
  },
};

/** The body for POST /_sim/api/time, or null for `time` and `time show`. Refuses what no runtime could answer. */
export function timeRequest([action = 'show', ...values], options) {
  if (!TOOL_ACTIONS.time.includes(action)) throw unknown('time action', action, TOOL_ACTIONS.time);
  if (action === 'records' && values[0] !== undefined && !MOVES.includes(values[0]))
    throw unknown('time records action', values[0], MOVES);
  const name = action === 'records' && values.length ? `records ${values[0]}` : action;
  const allowed = new Set([...RUNTIME, ...(OPTIONS[name] ?? CHOICE)]);
  const foreign = Object.keys(options).find((option) => !allowed.has(option));
  if (foreign) throw new Error(`--${foreign} is not an option of time ${name}.`);
  const selector = SELECTORS.find((option) => options[option] !== undefined);
  if (selector && (options.origin || options.project))
    throw new Error(`Use --origin, --project or the catalogue site; --${selector} selects a catalogue site.`);
  if (options.origin && options.project) throw new Error('Use either --origin or --project.');
  if (action === 'show') {
    none('show', values);
    return null;
  }
  const request =
    action === 'records' ? recordsRequest(values, options) : { action, ...REQUESTS[action](values, options) };
  return defined({ ...request, dryRun: options['dry-run'] });
}
