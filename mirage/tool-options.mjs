import { unknownNameError } from '../lense/cli-contract.mjs';
import { parseOptions } from '../lense/cli-options.mjs';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isSolutionRoot, SOLUTION_ROOT_KINDS } from './solution-root-path.mjs';

const string = (label, extra = {}) => ({ type: 'string', label, ...extra });
const flag = () => ({ type: 'boolean' });
const catalogue = {
  'source-profile': string('NAME'),
  config: string('FILE'),
  site: string('ID'),
  env: string('ID'),
  repo: string('DIR'),
};
/** What an inventory reads: the export as a start of the site uses it, or another state. */
const inventoryState = {
  'deployment-profile': string('NAME'),
  corrections: string('all|faithful|none'),
  bare: flag(),
};
/** Operations, scenes and time target a running runtime by address, project or catalogue site. */
export const RUNTIME_SELECTION = { ...catalogue, origin: string('LOOPBACK_ORIGIN'), project: string('FILE') };

export function checkRuntimeSelection(values) {
  const selector = ['config', 'site', 'env', 'repo', 'source-profile'].find((name) => values[name] !== undefined);
  if (selector && (values.origin || values.project))
    throw new Error(`Use --origin, --project or the catalogue site; --${selector} selects a catalogue site.`);
  if (values.origin && values.project) throw new Error('Use either --origin or --project.');
}

/** The public help and parsers share these option tables. */
export const TOOL_SCHEMAS = {
  'bootstrap-report': {
    'source-profile': string('NAME'),
    site: string('ID'),
    env: string('ID'),
    repo: string('DIR'),
    config: string('FILE'),
    source: string('DIR'),
    'solution-root': string('DIR', { multiple: true }),
    'solution-order': string('derived|explicit'),
    project: string('FILE'),
    profile: string('ID'),
    state: string('FILE'),
    portal: string('ID'),
    'deployment-profile': string('NAME'),
    'data-model': string('standard|enhanced'),
    'authorization-model': string('standard|enhanced'),
    'bootstrap-version': string('3|5'),
    lcid: string('N'),
    json: flag(),
    summary: flag(),
    output: string('FILE'),
    'no-cache': flag(),
    'all-fields': flag(),
    timings: flag(),
    help: flag(),
  },
  'parity-suite': {
    local: string('LOOPBACK_ORIGIN'),
    'local-owned': flag(),
    source: string('DIR'),
    state: string('FILE'),
    preset: string('NAME'),
    site: string('ID'),
    env: string('ID'),
    repo: string('DIR'),
    config: string('FILE'),
    'pack-module': string('FILE', { multiple: true }),
    origin: string('HTTPS_ORIGIN'),
    cdp: string('LOOPBACK_URL'),
    'anonymous-browser': string('owned|cdp'),
    scenarios: string('FILE,FILE'),
    core: flag(),
    'no-core': flag(),
    pack: string('ID', { multiple: true }),
    packs: string('auto|all|none'),
    out: string('DIR'),
    only: string('IDS'),
    tags: string('TAGS'),
    'exclude-tags': string('TAGS'),
    label: string('NAME'),
    'delay-ms': string('N'),
    'work-dir': string('DIR'),
    'persona-contact': string('ID'),
    'no-persona': flag(),
    browser: string('NAME'),
    ids: string('FILE'),
    'deployment-profile': string('NAME'),
    reclassify: string('FILE'),
    list: flag(),
  },
  'baseline-suite': {
    matrix: string('FILE'),
    out: string('DIR'),
    side: string('live|mirage'),
    label: string('NAME'),
    'allow-writes': flag(),
    'all-scenarios': flag(),
    ids: string('FILE'),
    only: string('IDS|@FILE'),
    config: string('FILE'),
    site: string('ID'),
    env: string('ID'),
    source: string('DIR'),
    state: string('FILE'),
    headed: flag(),
    'work-dir': string('DIR'),
    live: string('LABEL'),
    mirage: string('LABEL'),
    allowlist: string('FILE'),
    'second-live': string('LABEL'),
    'evidence-changes': string('FILE'),
  },
  'liquid-conformance': {
    suite: string('FILE'),
    rules: string('FILE'),
    out: string('FILE'),
    timeout: string('MS'),
    json: flag(),
    markdown: flag(),
  },
  acceptance: {
    local: string('LOOPBACK_ORIGIN'),
    origin: string('HTTPS_ORIGIN'),
    cdp: string('LOOPBACK_URL'),
    plan: string('FILE'),
    requires: string('NAME', { multiple: true }),
    strict: { ...flag(), default: false },
    output: string('DIR', { default: '.paqvilo/simulator/acceptance/evidence' }),
  },
  'enrich-reference': {
    state: string('FILE'),
    origin: string('HTTPS_ORIGIN'),
    cdp: string('LOOPBACK_URL'),
    plan: string('FILE'),
  },
  'reference-parity': {
    local: string('LOOPBACK_ORIGIN'),
    origin: string('HTTPS_ORIGIN'),
    cdp: string('LOOPBACK_URL'),
    plan: string('FILE'),
    output: string('DIR'),
    'local-contact': string('ID'),
    'local-role': string('NAME', { multiple: true }),
    'local-configured-persona': flag(),
  },
  'query-inventory': { ...catalogue, portal: string('DIR'), ...inventoryState, json: flag() },
  'functions-host': {
    app: string('DIR'),
    port: string('PORT'),
    timer: string('NAME=INTERVAL', { multiple: true }),
    to: string('TOPIC/SUBSCRIPTION=VALUE', { multiple: true }),
    'max-delivery-count': string('N'),
    cors: string('ORIGIN,ORIGIN'),
    'cors-credentials': flag(),
    'cors-expose-headers': string('NAME,NAME'),
    auth: string('require'),
    'auth-audience': string('AUDIENCE,AUDIENCE'),
    'auth-authority': string('URL'),
    'auth-issuer': string('ORIGIN,ORIGIN'),
    services: string('FILE'),
    'service-client': string('ORIGIN'),
    'service-bus': string('runtime|in-process'),
    broker: string('FILE'),
  },
  verify: {
    local: string('LOOPBACK_ORIGIN'),
    origin: string('HTTPS_ORIGIN'),
    cdp: string('LOOPBACK_URL'),
    path: string('/PAGE/'),
    output: string('DIR'),
  },
  'verify-storage': { json: flag(), help: { ...flag(), short: 'h' } },
  'capture-shell': {
    config: string('FILE'),
    site: string('ID'),
    env: string('ID'),
    all: flag(),
    path: string('/PAGE/'),
    cdp: string('LOOPBACK_URL'),
    timeout: string('MS'),
    json: flag(),
    strict: flag(),
    'no-rich-text': flag(),
    'only-rich-text': flag(),
  },
  'compare-profiles': {
    ...catalogue,
    project: string('FILE'),
    portal: string('ID'),
    profiles: string('ID,ID'),
    exported: flag(),
    suggest: string('PROFILE=PROFILE'),
    json: flag(),
    help: { ...flag(), short: 'h' },
  },
  'app-inventory': {
    ...catalogue,
    project: string('FILE'),
    portal: string('ID'),
    app: string('NAME'),
    strict: flag(),
    json: flag(),
    help: { ...flag(), short: 'h' },
  },
  reset: {
    ...catalogue,
    project: string('FILE'),
    portal: string('ID'),
    state: string('FILE'),
    'dry-run': flag(),
    json: flag(),
    help: { ...flag(), short: 'h' },
  },
  'capture-configuration': {
    ...catalogue,
    organisation: string('HTTPS_ORIGIN'),
    cdp: string('LOOPBACK_URL'),
    website: string('ID'),
    json: flag(),
    help: { ...flag(), short: 'h' },
  },
  'compare-hosted': {
    ...catalogue,
    profiles: string('ID,ID'),
    'max-age': string('DAYS'),
    'fail-on': string('none|error|warning|hint'),
    'fail-on-rule': string('CODE[,CODE]', { multiple: true }),
    draft: string('FILE'),
    report: string('FILE', { needs: 'the name of a .md or .json file' }),
    json: flag(),
    help: { ...flag(), short: 'h' },
  },
  'capture-data': {
    ...catalogue,
    organisation: string('HTTPS_ORIGIN'),
    cdp: string('LOOPBACK_URL'),
    website: string('ID'),
    json: flag(),
    help: { ...flag(), short: 'h' },
  },
  'compare-data': {
    ...catalogue,
    'max-age': string('DAYS'),
    'fail-on': string('none|error|warning|hint'),
    'fail-on-rule': string('CODE[,CODE]', { multiple: true }),
    draft: flag(),
    'draft-corrections': string('FILE'),
    report: string('FILE', { needs: 'the name of a .md or .json file' }),
    json: flag(),
    help: { ...flag(), short: 'h' },
  },
  corrections: {
    ...catalogue,
    source: string('DIR'),
    'solution-root': string('DIR', { multiple: true }),
    project: string('FILE'),
    portal: string('ID'),
    state: string('FILE'),
    'deployment-profile': string('NAME'),
    check: flag(),
    report: string('FILE', { needs: 'the name of a .md or .json file' }),
    json: flag(),
    help: { ...flag(), short: 'h' },
  },
  'capture-web-files': {
    ...catalogue,
    project: string('FILE'),
    portal: string('ID'),
    path: string('/PATH', { multiple: true }),
    cdp: string('LOOPBACK_URL'),
    list: flag(),
    refresh: flag(),
    json: flag(),
    help: { ...flag(), short: 'h' },
  },

  'liquid-inventory': {
    ...catalogue,
    portal: string('DIR'),
    ...inventoryState,
    out: string('FILE'),
    json: flag(),
    summary: flag(),
    'include-inactive': flag(),
    sources: flag(),
    strict: flag(),
    help: { ...flag(), short: 'h' },
  },
  'webapi-inventory': {
    ...catalogue,
    portal: string('DIR'),
    ...inventoryState,
    'solution-root': string('DIR', { multiple: true }),
    'client-wrapper': string('NAME', { multiple: true }),
    json: flag(),
    help: { ...flag(), short: 'h' },
  },
  'render-sweep': {
    ...catalogue,
    source: string('DIR'),
    'solution-root': string('DIR', { multiple: true }),
    project: string('FILE'),
    portal: string('ID'),
    persona: string('NAME'),
    preset: string('NAME'),
    corrections: string('all|faithful|none'),
    state: string('FILE'),
    out: string('DIR'),
    path: string('PREFIX'),
    limit: string('N'),
    cases: string('FILE'),
    expectations: string('FILE'),
    'published-only': flag(),
    json: flag(),
    ci: flag(),
    strict: flag(),
    help: { ...flag(), short: 'h' },
  },
  'portal-matrix': {
    config: string('FILE'),
    project: string('FILE'),
    samples: string('DIR'),
    portal: string('ID', { multiple: true }),
    sites: string('a,b'),
    env: string('SITE=ENV', { multiple: true }),
    repo: string('DIR'),
    out: string('DIR'),
    only: string('a,b'),
    skip: string('a,b'),
    personas: string('a,b'),
    'scaffold-personas': string('a,b'),
    'scaffold-profile': string('NAME'),
    limit: string('N'),
    path: string('PREFIX'),
    preset: string('PORTAL=NAME', { multiple: true }),
    'use-state': flag(),
    json: flag(),
    strict: flag(),
    help: { ...flag(), short: 'h' },
  },
  // paqvilo mirage trace (trace.mjs): the runtime selector, the /_sim/api/trace filters, sort, the settings members, the
  // export format and limit, and the watch --count and --trace-end.
  trace: {
    origin: string('LOOPBACK_ORIGIN'),
    config: string('FILE'),
    site: string('ID'),
    project: string('FILE'),
    from: string('TIME'),
    to: string('TIME'),
    kind: string('KIND'),
    module: string('NAME'),
    operation: string('NAME'),
    entity: string('LOGICAL_NAME'),
    'record-id': string('ID'),
    status: string('ok|error|denied|cancelled|running'),
    host: string(
      'power-pages|standalone|model-driven|canvas|code-app|dataverse-api|tds|soap|job|sim|identity-provider|sharepoint',
    ),
    'actor-kind': string('KIND'),
    'actor-id': string('ID'),
    'session-key': string('KEY'),
    'visitor-id': string('ID'),
    portal: string('ID'),
    'audit-id': string('ID'),
    result: string('RESULT[,RESULT]'),
    search: string('TEXT'),
    'trace-id': string('ID'),
    'parent-span-id': string('ID'),
    depth: string('N'),
    'min-duration-ms': string('N'),
    'has-errors': string('true|false'),
    page: string('N'),
    'page-size': string('N'),
    order: string('desc|asc'),
    sort: string('start|duration|spans|errors'),
    'bucket-ms': string('N'),
    level: string('off|summary|full'),
    persist: string('true|false'),
    traces: string('N'),
    'spans-per-trace': string('N'),
    'payload-bytes': string('N'),
    format: string('json|ndjson|otlp|bundle'),
    limit: string('N'),
    count: string('N'),
    'trace-end': flag(),
    latest: flag(),
    utc: flag(),
    json: flag(),
    help: { ...flag(), short: 'h' },
  },
  plugins: {
    ...catalogue,
    project: string('FILE'),
    assembly: string('NAME', { multiple: true }),
    configuration: string('NAME'),
    force: flag(),
    json: flag(),
    help: { ...flag(), short: 'h' },
  },
  'dotnet-builds': {
    config: string('FILE'),
    site: string('ID'),
    repo: string('DIR'),
    project: string('FILE'),
    name: string('NAME', { multiple: true }),
    force: flag(),
    json: flag(),
    help: { ...flag(), short: 'h' },
  },
  'local-resources': {
    ...RUNTIME_SELECTION,
    out: string('DIR'),
    refresh: flag(),
    missing: flag(),
    json: flag(),
    help: { ...flag(), short: 'h' },
  },
  operations: {
    ...RUNTIME_SELECTION,
    kind: string('cloud-flow|plugin-step|server-logic'),
    mode: string('MODE'),
    'uploaded-assemblies': string('clr|placeholder|default'),
    json: flag(),
    help: { ...flag(), short: 'h' },
  },
  scene: {
    ...RUNTIME_SELECTION,
    'run-id': string('RUN_ID'),
    json: flag(),
    help: { ...flag(), short: 'h' },
  },
  time: {
    ...RUNTIME_SELECTION,
    freeze: flag(),
    'max-runs': string('N'),
    part: string('server|records'),
    table: { ...string('NAME'), multiple: true },
    id: { ...string('GUID'), multiple: true },
    filter: string('ODATA|FETCHXML'),
    column: { ...string('NAME'), multiple: true },
    only: flag(),
    exclude: { ...string('NAME'), multiple: true },
    'no-history': flag(),
    label: string('TEXT'),
    ago: string('DURATION'),
    at: string('WHEN'),
    keep: flag(),
    last: string('DURATION'),
    from: string('WHEN'),
    to: string('WHEN'),
    mode: string('even|scale'),
    seed: string('TEXT'),
    all: flag(),
    'dry-run': flag(),
    json: flag(),
    help: { ...flag(), short: 'h' },
  },
};

// Kept here with node:fs, node:url and the Solution root rule only: help loads this file (test/cli-help-guard.mjs) and never calls the check.
// pathToFileURL resolves a relative path against the working directory, as path.resolve does.
// A file URL drops the host `localhost`, which leaves \\localhost\D$\… without one: such a UNC path is kept as given.
const resolvePath = (value) => (/^[\\/]{2}localhost[\\/]/i.test(value) ? value : fileURLToPath(pathToFileURL(value)));
const ABSOLUTE = /^(?:[a-z]:)?[\\/]/i;
const NOUN = {
  file: 'file',
  'file-list': 'file',
  dir: 'directory',
  module: 'module file',
  'solution-root': 'directory or Solution ZIP',
};

/**
 * Refuses a path option whose file or directory does not exist, in one line naming the option, the path and the
 * problem. `kinds` maps option names to 'file', 'dir', 'solution-root' or 'module' (a module option given as a package specifier, not
 * a path, is left to the module loader); options without a value are skipped. A refusal has the error `code` given.
 */
export function assertPathOptions(values, kinds, code) {
  for (const [option, kind] of Object.entries(kinds))
    for (const value of pathValues(values[option], kind))
      try {
        assertPathOption(option, kind, value);
      } catch (error) {
        if (code) error.code ??= code;
        throw error;
      }
}

// The paths an option names: a file-list option is a comma-separated list of files (parity-suite --scenarios); an
// empty value, and a module given as a package specifier rather than a path, name none.
function pathValues(value, kind) {
  const given = [value].flat();
  const list =
    kind === 'file-list'
      ? given.flatMap((item) =>
          String(item ?? '')
            .split(',')
            .map((part) => part.trim()),
        )
      : given;
  return list.filter(
    (item) =>
      typeof item === 'string' &&
      item !== '' &&
      (kind !== 'module' || /^\.{1,2}[\\/]/.test(item) || ABSOLUTE.test(item)),
  );
}

function assertPathOption(option, kind, value) {
  const resolved = resolvePath(value);
  let stats;
  try {
    stats = fs.statSync(resolved);
  } catch {
    throw Object.assign(
      new Error(`--${option} ${NOUN[kind]} not found: ${resolved}. Pass an existing ${NOUN[kind]}.`),
      option === 'config' ? { code: 'CONFIG_NOT_FOUND' } : {},
    );
  }
  if (kind === 'solution-root') {
    if (isSolutionRoot(resolved)) return;
    throw new Error(`--${option} must name ${SOLUTION_ROOT_KINDS}, but ${resolved} is another kind of file.`);
  }
  if (kind === 'dir' ? !stats.isDirectory() : !stats.isFile())
    throw new Error(
      `--${option} must name a ${NOUN[kind]}, but ${resolved} is a ${stats.isDirectory() ? 'directory' : 'file'}.`,
    );
}

// The input path options of each tool that must name an existing file or directory (assertPathOptions).
const catalogueInputs = { config: 'file', repo: 'dir' };
const runtimeInputs = { ...catalogueInputs, project: 'file' };
const TOOL_PATHS = {
  'bootstrap-report': {
    ...catalogueInputs,
    source: 'dir',
    'solution-root': 'solution-root',
    project: 'file',
    state: 'file',
  },
  'parity-suite': {
    ...catalogueInputs,
    source: 'dir',
    state: 'file',
    'pack-module': 'module',
    ids: 'file',
    reclassify: 'file',
    scenarios: 'file-list',
  },
  'baseline-suite': {
    config: 'file',
    matrix: 'file',
    source: 'dir',
    state: 'file',
    ids: 'file',
    allowlist: 'file',
    'evidence-changes': 'file',
  },
  'liquid-conformance': { suite: 'file', rules: 'file' },
  acceptance: { plan: 'file' },
  'enrich-reference': { state: 'file', plan: 'file' },
  'reference-parity': { plan: 'file' },
  'query-inventory': { ...catalogueInputs, portal: 'dir' },
  'functions-host': { app: 'dir', services: 'file', broker: 'file' },
  'capture-shell': { config: 'file' },
  'compare-profiles': runtimeInputs,
  'app-inventory': runtimeInputs,
  // The state file may be missing: there is nothing to reset then.
  reset: runtimeInputs,
  'capture-configuration': catalogueInputs,
  'compare-hosted': catalogueInputs,
  'capture-data': catalogueInputs,
  'compare-data': catalogueInputs,
  corrections: { ...runtimeInputs, source: 'dir', 'solution-root': 'solution-root', state: 'file' },
  'capture-web-files': runtimeInputs,
  'liquid-inventory': { ...catalogueInputs, portal: 'dir' },
  'webapi-inventory': { ...catalogueInputs, portal: 'dir', 'solution-root': 'solution-root' },
  'render-sweep': {
    ...catalogueInputs,
    source: 'dir',
    'solution-root': 'solution-root',
    project: 'file',
    cases: 'file',
    expectations: 'file',
  },
  'portal-matrix': { ...catalogueInputs, project: 'file', samples: 'dir' },
  trace: { config: 'file', project: 'file' },
  plugins: runtimeInputs,
  'dotnet-builds': runtimeInputs,
  'local-resources': runtimeInputs,
  operations: runtimeInputs,
  scene: runtimeInputs,
  time: runtimeInputs,
};

/** Refuses a tool's missing input file or directory in one line naming the option and the path. */
export const assertToolPaths = (name, values) => assertPathOptions(values, TOOL_PATHS[name] ?? {});

// Preserve the catalogue-tool registry: consumers iterate this subset to run catalogue reports.
export const TOOL_OPTIONS = Object.fromEntries(
  ['liquid-inventory', 'webapi-inventory', 'render-sweep', 'portal-matrix', 'trace'].map((name) => [
    name,
    TOOL_SCHEMAS[name],
  ]),
);

/**
 * node:util parseArgs whose refusal is one line naming the option and pointing at --help, never parseArgs' own text,
 * and which refuses a repeated single-value option unless the startup command opts into last-value overrides.
 */
export const parseRaw = parseOptions;

/**
 * The arguments with a negative number after a string option joined to it (`--rows -1` -> `--rows=-1`): parseArgs
 * refuses such a value as ambiguous, so the option's own validation would never report it.
 */
export function joinNegativeValues(args, options) {
  const joined = [];
  for (let i = 0; i < args.length; i++) {
    const key = args[i].startsWith('--') && !args[i].includes('=') ? args[i].slice(2) : null;
    if (options[key]?.type === 'string' && /^-\d/.test(args[i + 1] ?? '')) joined.push(`${args[i]}=${args[++i]}`);
    else joined.push(args[i]);
    if (args[i] === '--') return [...joined, ...args.slice(i + 1)];
  }
  return joined;
}

/**
 * `time shift -1h` and `time set -3d`: a duration back in time that follows an action is a value, not the options -1 and -h.
 * It goes behind a `--`, which ends the options. After an option it stays, as that option's value.
 */
function withNegativeDurations(args, schema) {
  const end = args.indexOf('--');
  const options = end < 0 ? args : args.slice(0, end);
  const takesValue = (option) => option?.startsWith('--') && schema[option.slice(2)]?.type === 'string';
  const isBack = (arg, index) => /^-(?:\d|P\d|PT\d)/i.test(arg) && !takesValue(options[index - 1]);
  const back = options.filter(isBack);
  if (!back.length) return args;
  return [...options.filter((arg, index) => !isBack(arg, index)), '--', ...back, ...args.slice(options.length + 1)];
}

export function assertSourceProfileFlags(args) {
  const name = args['source-profile'];
  if (name === '') throw new Error('--source-profile requires a nonempty value');
  if (name && name !== 'default' && args.project) throw new Error('Use either --source-profile NAME or --project.');
}

/** What the value of an option must be, where the option says so, as the end of a refusal. */
const needsOf = (name, key) => {
  const { needs } = TOOL_SCHEMAS[name][key] ?? {};
  return needs ? `: ${needs}` : '';
};

/** The parsed { values, positionals } of a tool that takes positional arguments (allowPositionals). */
export function parseToolCommand(name, args, { allowPositionals = false, help = false } = {}) {
  const options = Object.fromEntries(
    Object.entries(TOOL_SCHEMAS[name]).map(([key, { label, needs, ...definition }]) => [key, definition]),
  );
  if (help) Object.assign(options, { help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' } });
  args = joinNegativeValues(name === 'time' ? withNegativeDurations(args, options) : args, options);
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    const key = args[i].startsWith('--') ? args[i].slice(2) : null;
    if (options[key]?.type === 'string' && (args[i + 1] == null || args[i + 1].startsWith('--')))
      throw new Error(`--${key} requires a value${needsOf(name, key)}`);
  }
  const parsed = parseRaw({ args, options, tokens: true, allowPositionals });
  if (!help) assertSourceProfileFlags(parsed.values);
  return parsed;
}

export const parseToolArgs = (name, args) => parseToolCommand(name, args).values;

/** The data options each action refuses; its help leaves them out. */
export const DATA_ACTION_REFUSED = {
  generate: ['rows'],
  scaffold: ['pack', 'pack-module', 'count', 'materialize-persona-memberships'],
};

export function dataAction(subcommands, args) {
  const help = 'Run paqvilo mirage data --help for options.';
  if (!subcommands.length) throw new Error(`Missing data action; use generate or scaffold. ${help}`);
  if (subcommands.length > 1)
    throw new Error(`Unexpected argument "${subcommands[1]}"; data takes one action: generate or scaffold. ${help}`);
  const [action] = subcommands;
  if (action === 'scaffold')
    for (const name of DATA_ACTION_REFUSED.scaffold)
      if (args[name] !== undefined) throw new Error(`--${name} is supported only by data generate`);
  if (action === 'generate' && args.rows !== undefined)
    throw new Error('--rows is supported only by data scaffold; use --count NAME=N for pack-defined generation counts');
  if (!TOOL_ACTIONS.data.includes(action))
    throw unknownNameError(`Unknown data action "${action}"; use generate or scaffold.`, {
      kind: 'action',
      name: action,
      names: TOOL_ACTIONS.data,
      next: ` ${help}`,
    });
  return action;
}

export const TOOL_ACTIONS = {
  data: ['generate', 'scaffold'],
  'baseline-suite': ['capture', 'compare'],
  trace: ['list', 'show', 'spans', 'stats', 'settings', 'clear', 'flush', 'export', 'watch'],
  plugins: ['build', 'check'],
  'dotnet-builds': ['build', 'check'],
  'local-resources': ['list', 'fetch'],
  operations: ['list', 'set'],
  scene: ['list', 'start', 'status', 'stop'],
  time: ['show', 'set', 'shift', 'freeze', 'resume', 'advance', 'records', 'apply', 'reset'],
};

/** How many values follow an action; every action not named here takes none. */
const ACTION_VALUES = {
  'trace show': 1,
  'local-resources fetch': 20,
  'operations set': 1,
  'scene start': 1,
  'scene status': 1,
  'scene stop': 1,
  'time set': 4,
  'time shift': 1,
  'time advance': 1,
  'time records': 2,
  'time apply': 1,
};
const actionValues = (name, action) => ACTION_VALUES[`${name} ${action}`] ?? 0;

/** Syntax only: required operational inputs may be omitted, and no input is resolved. */
export function parseToolHelp(name, args) {
  const positional = Object.hasOwn(TOOL_ACTIONS, name);
  const parsed = parseToolCommand(name, args, { allowPositionals: positional, help: true });
  if (positional && parsed.positionals.length) {
    const [action, ...rest] = parsed.positionals;
    const actions = TOOL_ACTIONS[name];
    const known = actions.includes(action);
    if (!known || rest.length > actionValues(name, action))
      throw unknownNameError(
        `Unexpected positional arguments for ${name}: ${parsed.positionals.join(' ')}. Choose ${actions.join(', ')}.`,
        { kind: 'action', name: action, names: known ? [] : actions },
      );
  }
  return parsed;
}

/** The action of a tool that takes one of TOOL_ACTIONS; refuses a missing or an unknown one. */
export function toolAction(name, [action]) {
  const actions = TOOL_ACTIONS[name];
  if (actions.includes(action)) return action;
  const next = ` Run paqvilo mirage ${name} --help for options.`;
  if (action === undefined) throw new Error(`Missing ${name} action; use ${actions.join(' or ')}.${next}`);
  throw unknownNameError(`Unknown ${name} action "${action}"; use ${actions.join(' or ')}.`, {
    kind: 'action',
    name: action,
    names: actions,
    next,
  });
}

/** Resolve inventory sources from an explicit export or the same catalogue as lifecycle commands. */
export async function inventoryInputs(options) {
  if (options.portal && (options.config || options.site || options['source-profile']))
    throw new Error('Use --portal DIR or --config FILE --site ID.');
  if (options.portal && options.corrections)
    throw new Error('--corrections needs --site: --portal reads an export without a configuration.');
  const state = { requested: options['deployment-profile'], bare: options.bare, apply: options.corrections };
  if (options.portal) return { sourceDir: options.portal, solutionRoots: options['solution-root'] ?? [], state };
  const { loadConfig } = await import('../lense/config.mjs');
  const cfg = await loadConfig({
    config: options.config,
    site: options.site,
    env: options.env,
    repo: options.repo,
    'source-profile': options['source-profile'],
    'solution-root': options['solution-root'],
  });
  const { resolveSolutionRoots } = await import('./lib/solution-roots.mjs');
  const roots = await resolveSolutionRoots({
    sourceDir: cfg.sourceDir,
    catalogue: cfg.mirageConfig,
    explicitRoots: options['solution-root'],
  });
  const { project, ...configured } = await siteState(cfg);
  return {
    sourceDir: cfg.sourceDir,
    solutionRoots: roots.roots,
    configFile: cfg.configFile,
    // The linked project: loaded when the state needed it, otherwise its path.
    project: project ?? cfg.mirageConfig?.project ?? null,
    platform: cfg.mirageConfig?.platform,
    state: { ...state, ...configured },
  };
}

/** The deployment profiles and corrections of a site, which the portal of its project file can state instead. */
async function siteState({ mirageConfig, sourceDir }) {
  const { deploymentProfiles, corrections, project: file } = mirageConfig ?? {};
  if (!file || (deploymentProfiles && corrections)) return { profiles: deploymentProfiles, corrections };
  const { loadProjectConfig } = await import('./lib/project-config.mjs');
  const project = await loadProjectConfig(file, { allowMissingSolutions: true });
  const portal =
    project.portals.find((item) => item.sourceDir === sourceDir) ??
    project.portals.find(({ id }) => id === project.defaultPortal);
  return {
    project,
    profiles: deploymentProfiles ?? portal?.deploymentProfiles,
    corrections: corrections ?? portal?.corrections,
  };
}
