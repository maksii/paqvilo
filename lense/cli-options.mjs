import { parseArgs } from 'node:util';
import { unknownNameError } from './cli-contract.mjs';

/**
 * The words of the command to which npm appends what follows `--`: the last one of the running script. npm (7 and later)
 * keeps the script without the appended words in npm_lifecycle_script, so the two can be told apart.
 */
const scriptWords = (env) =>
  (env.npm_lifecycle_script ?? '')
    .split(/[;&|\n]/)
    .at(-1)
    .split(/[\s"']+/);

const STARTUP_ACTIONS = new Set(['start', 'dev', 'serve']);

/** What to run instead, when the running npm script starts a Mirage and does not repeat the option itself. */
function repeatCorrection(name, words, given, env) {
  const script = env.npm_lifecycle_event ?? '';
  const starts = words.some((word, index) => word === 'mirage' && STARTUP_ACTIONS.has(words[index + 1]));
  if (!starts || given > 1 || !/^[\w:.-]+$/.test(script)) return '';
  return `. Run: npm run ${script} -- --${name} <value>`;
}

/**
 * Refuses a string option that is given twice unless its table entry is `multiple: true`, so a duplicated
 * `--env` cannot silently replace the value the reader saw first. Reads the `tokens` parseArgs reports. With
 * `scriptDefaults` the value the running npm script gives is a default, which one value after `--` replaces: parseArgs
 * keeps the last one.
 */
function refuseRepeatedOptions(tokens, options, { scriptDefaults, env }) {
  const words = scriptDefaults ? scriptWords(env) : [];
  const seen = new Map();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    const { name } = token;
    const declared = options[name];
    if (declared?.type !== 'string' || declared.multiple) continue;
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    if (count === 1) continue;
    const own = scriptDefaults && name !== 'start-token';
    const given = words.filter((word) => word === `--${name}` || word.startsWith(`--${name}=`)).length;
    if (own && given === 1 && count === 2) continue;
    const correction = own ? repeatCorrection(name, words, given, env) : '';
    throw Object.assign(new Error(`--${name} may be given only once${correction}`), { code: 'invalid_argument' });
  }
}

/**
 * Refuses an empty or blank value, which a script with an unset variable passes: it would otherwise count as no option at
 * all and other data would be used. An option whose table entry has `allowEmpty: true` is left to its command.
 */
function refuseEmptyValues(tokens, options) {
  const empty = tokens.find(
    (token) =>
      token.kind === 'option' &&
      options[token.name]?.type === 'string' &&
      !options[token.name].allowEmpty &&
      !token.value.trim(),
  );
  if (empty)
    throw new Error(
      `--${empty.name} must not be empty or whitespace: it requires a nonempty value. Check the script or variable that passes it.`,
    );
}

/**
 * A parseArgs refusal as one line that says what to do: an ambiguous value spans several lines. An unknown option is
 * named by unknownOption, as Node's text about it explains positional values with an unbalanced quote.
 */
function parseFailureMessage(error) {
  // Lines are split and trimmed rather than matched with a whitespace-run pattern, which backtracks.
  const what = error.message
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ');
  // Node ends some refusals without a full stop ("... argument missing", "... positional arguments").
  const sentence = /[.!?]$/.test(what) ? what : what + '.';
  return `${sentence} Run with --help to see supported options.`;
}

/**
 * The refusal of an option no command of `config` has, with the closest option of the command it was given to:
 * `accepted` returns that command's options from the positional arguments, or nothing when the command is unknown.
 */
function unknownOption(error, config, accepted) {
  const named = /^Unknown option '([^']*)'/.exec(error.message);
  if (!named) return error;
  const option = named[1];
  const { positionals } = parseArgs({ ...config, strict: false, allowPositionals: true });
  const names = accepted?.(positionals) ?? Object.keys(config.options);
  return unknownNameError(`Unknown option '${option}'.`, {
    kind: 'option',
    name: option.replace(/^-+/, ''),
    names: ['help', ...names],
    code: 'unsupported_option',
    next: ' Run with --help to see supported options.',
  });
}

/**
 * node:util parseArgs with the refusals every command shares. Only the commands that start a Mirage let an option
 * replace the one of the npm script that runs them (`scriptDefaults`, from the positional arguments). `accepted` narrows
 * the suggested option to those of the command the positional arguments name.
 */
export function parseOptions(config, { scriptDefaults, accepted, env = process.env } = {}) {
  let parsed;
  try {
    parsed = parseArgs({ ...config, tokens: true });
  } catch (error) {
    // Node's parse codes are not an output contract: an unknown option is `unsupported_option` in every command's
    // JSON error, and any other argument mistake (a missing value, a stray positional) is `invalid_argument`.
    if (error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') throw unknownOption(error, config, accepted);
    if (error.code?.startsWith('ERR_PARSE_ARGS_')) {
      error.message = parseFailureMessage(error);
      error.code = 'invalid_argument';
    }
    throw error;
  }
  refuseEmptyValues(parsed.tokens, config.options);
  refuseRepeatedOptions(parsed.tokens, config.options, { scriptDefaults: scriptDefaults?.(parsed.positionals), env });
  return parsed;
}

/** The exit code of a finished command: its own non-zero code, else a failure that a cleanup step recorded, else 0. */
export const commandExitCode = (code, recorded) => code || recorded || 0;

/** Every option of the `paqvilo lense` command line (the Mirage lifecycle included); each command admits its own subset. */
export const LENSE_OPTIONS = {
  site: { type: 'string' },
  env: { type: 'string' },
  pick: { type: 'boolean' },
  url: { type: 'string' },
  source: { type: 'string' },
  'source-profile': { type: 'string' },
  repo: { type: 'string' },
  config: { type: 'string' },
  portals: { type: 'string' },
  browser: { type: 'string' },
  profile: { type: 'string' },
  'browser-profile': { type: 'string' },
  'user-data-dir': { type: 'string' },
  'profile-directory': { type: 'string' },
  'cdp-url': { type: 'string' },
  scope: { type: 'string' },
  baseline: { type: 'string' },
  path: { type: 'string' },
  'verify-path': { type: 'string', multiple: true },
  headless: { type: 'boolean' },
  headed: { type: 'boolean' },
  'signed-in': { type: 'boolean' },
  'no-reload': { type: 'boolean' },
  'no-write': { type: 'boolean' },
  'no-overrides': { type: 'boolean' },
  'debug-port': { type: 'string' },
  check: { type: 'boolean' },
  settings: { type: 'boolean' },
  all: { type: 'boolean' },
  page: { type: 'string' },
  kind: { type: 'string', multiple: true },
  // An empty search means no filter.
  search: { type: 'string', allowEmpty: true },
  changed: { type: 'boolean' },
  limit: { type: 'string' },
  offset: { type: 'string' },
  session: { type: 'string' },
  'page-id': { type: 'string' },
  selector: { type: 'string' },
  after: { type: 'string' },
  output: { type: 'string' },
  timeout: { type: 'string' },
  'full-page': { type: 'boolean' },
  'include-panel': { type: 'boolean' },
  pierce: { type: 'boolean' },
  width: { type: 'string' },
  height: { type: 'string' },
  styles: { type: 'string' },
  samples: { type: 'string' },
  'sign-in-timeout': { type: 'string' },
  project: { type: 'string' },
  'resource-map': { type: 'string' },
  'event-cursor': { type: 'string' },
  'include-event-parameters': { type: 'boolean' },
  runtime: { type: 'string' },
  simulation: { type: 'string' },
  portal: { type: 'string' },
  port: { type: 'string', allowEmpty: true },
  state: { type: 'string' },
  'dataverse-enabled': { type: 'boolean' },
  'dataverse-port': { type: 'string' },
  preset: { type: 'string' },
  'preset-mode': { type: 'string' },
  corrections: { type: 'string' },
  'refresh-dataset': { type: 'string', multiple: true },
  'refresh-rules': { type: 'boolean' },
  'apply-configuration': { type: 'boolean' },
  'solution-root': { type: 'string', multiple: true },
  'solution-order': { type: 'string' },
  'data-model': { type: 'string' },
  'authorization-model': { type: 'string' },
  'bootstrap-version': { type: 'string' },
  'deployment-profile': { type: 'string' },
  'startup-timeout': { type: 'string' },
  'node-heap': { type: 'string' },
  'no-pre-start': { type: 'boolean' },
  'local-simulation': { type: 'boolean' },
  'allow-live-writes': { type: 'boolean' },
  out: { type: 'string' },
  force: { type: 'boolean' },
  strict: { type: 'boolean' },
  mirage: { type: 'boolean' },
  'lint-profiles': { type: 'boolean' },
  timings: { type: 'boolean' },
  'fail-on': { type: 'string' },
  'fail-on-unreachable': { type: 'boolean' },
  'fail-on-rule': { type: 'string', multiple: true },
  'analysis-limit': { type: 'string', multiple: true },
  summary: { type: 'boolean' },
  'min-severity': { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

/** Per-command operational options, shared by validation and command-specific help. */
const selection = ['site', 'env', 'url', 'source', 'source-profile', 'repo', 'config', 'scope', 'baseline'];
const browserSelection = ['browser', 'browser-profile', 'profile', 'user-data-dir', 'profile-directory'];
export const LENSE_COMMAND_OPTIONS = {
  dev: [
    ...selection,
    ...browserSelection,
    'cdp-url',
    'portals',
    'pick',
    'path',
    'headless',
    'headed',
    'no-reload',
    'no-overrides',
    'debug-port',
  ],
  map: [...selection, 'pick', 'check', 'no-write', 'json'],
  status: [...selection, 'pick', 'json'],
  verify: [
    ...selection,
    ...browserSelection,
    'pick',
    'path',
    'verify-path',
    'headless',
    'headed',
    'signed-in',
    'json',
    'strict',
    'sign-in-timeout',
  ],
  doctor: [
    ...selection,
    ...browserSelection,
    'cdp-url',
    'all',
    'mirage',
    'settings',
    'deployment-profile',
    'lint-profiles',
    'strict',
    'fail-on',
    'fail-on-unreachable',
    'fail-on-rule',
    'analysis-limit',
    'timings',
    'summary',
    'min-severity',
    'json',
  ],
  analyze: [
    'site',
    'env',
    'source',
    'source-profile',
    'repo',
    'config',
    'project',
    'deployment-profile',
    'all',
    'fail-on',
    'fail-on-unreachable',
    'fail-on-rule',
    'analysis-limit',
    'summary',
    'min-severity',
    'json',
  ],
  list: [...selection, ...browserSelection, 'cdp-url', 'portals', 'settings', 'summary', 'json'],
  audit: [...selection, 'all', 'strict', 'summary', 'json'],
  use: ['config', 'repo', 'site', 'env'],
  resources: [...selection, 'json', 'page', 'kind', 'search', 'changed', 'limit', 'offset'],
  agent: [
    'config',
    'session',
    'page-id',
    'selector',
    'limit',
    'after',
    'output',
    'timeout',
    'full-page',
    'include-panel',
    'pierce',
    'width',
    'height',
    'styles',
    'samples',
    'path',
    'json',
  ],
  'model-driven': [
    'config',
    ...browserSelection,
    'cdp-url',
    'project',
    'env',
    'url',
    'path',
    'resource-map',
    'event-cursor',
    'include-event-parameters',
    'local-simulation',
    'startup-timeout',
    'headless',
    'headed',
    'no-reload',
    'debug-port',
    'timeout',
    'output',
    'json',
  ],
  mirage: [
    ...selection,
    'pick',
    ...browserSelection,
    'cdp-url',
    'portals',
    'project',
    'portal',
    'path',
    'port',
    'state',
    'dataverse-enabled',
    'dataverse-port',
    'preset',
    'preset-mode',
    'corrections',
    'refresh-dataset',
    'refresh-rules',
    'apply-configuration',
    'fail-on',
    'solution-root',
    'solution-order',
    'data-model',
    'authorization-model',
    'bootstrap-version',
    'deployment-profile',
    'startup-timeout',
    'node-heap',
    'no-pre-start',
    'allow-live-writes',
    'headless',
    'headed',
    'no-reload',
    'debug-port',
    'out',
    'force',
    'json',
    'runtime',
    'simulation',
    'timeout',
  ],
};

/** Every option of the `paqvilo dataverse` command line; each command admits its own subset. */
export const DATAVERSE_OPTIONS = {
  connection: { type: 'string' },
  manifest: { type: 'string' },
  catalogue: { type: 'string' },
  environment: { type: 'string' },
  name: { type: 'string' },
  role: { type: 'string' },
  out: { type: 'string' },
  solution: { type: 'string' },
  unpack: { type: 'string' },
  json: { type: 'boolean' },
  registration: { type: 'string' },
  'secret-file': { type: 'string' },
  'consume-secret-file': { type: 'boolean' },
  'allow-additional-application': { type: 'boolean' },
  'update-labels': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

/**
 * The options each `dataverse` command requires and accepts: its validation (lense/dataverse/cli.mjs) and its help
 * (lense/cli-help.mjs) both read this table, so a command refuses every option its help does not list.
 */
const manifestCommand = { required: ['manifest', 'connection'], optional: ['json'] };
export const DATAVERSE_COMMAND_OPTIONS = {
  register: {
    required: ['connection', 'name'],
    optional: ['role', 'environment', 'allow-additional-application', 'json'],
  },
  inspect: { required: ['connection'], optional: ['json'] },
  connect: {
    required: ['registration', 'secret-file', 'connection'],
    optional: ['role', 'consume-secret-file', 'json'],
  },
  verify: { required: ['connection'], optional: ['json'] },
  plan: { required: ['manifest'], optional: ['connection', 'out', 'json'] },
  apply: { required: ['manifest', 'connection'], optional: ['out', 'update-labels', 'json'] },
  publish: manifestCommand,
  keys: manifestCommand,
  'audit-lookups': manifestCommand,
  'scope-solutions': { required: ['manifest', 'connection'], optional: ['out', 'json'] },
  export: { required: ['connection', 'solution', 'out'], optional: ['unpack', 'json'] },
  'data-plan': { required: ['catalogue'], optional: ['connection', 'out', 'json'] },
  'data-apply': { required: ['catalogue', 'connection'], optional: ['out', 'json'] },
  'data-compare': { required: ['catalogue', 'connection'], optional: ['out', 'json'] },
  'data-query': { required: ['catalogue', 'connection'], optional: ['out', 'json'] },
};

/**
 * The options each `mirage` action accepts: its validation (lense/mirage-arguments.mjs) and its help both read this table,
 * so an action refuses every option its help does not list. start opens no browser; init and stop take what selects
 * the runtime they write or stop.
 */
// How inspect reads the sources, which start and dev take from the catalogue or the project file, and what fails it.
const sourceReadingOptions = [
  'solution-order',
  'data-model',
  'authorization-model',
  'bootstrap-version',
  'deployment-profile',
  'fail-on',
];
// --timeout limits the wait of stop only.
const mirageOptions = (excluded) =>
  LENSE_COMMAND_OPTIONS.mirage.filter((option) => ![...sourceReadingOptions, 'timeout', ...excluded].includes(option));
/** The options of `paqvilo mirage inspect` and of `paqvilo lense mirage inspect`: one command in two forms. */
export const MIRAGE_INSPECT_OPTIONS = Object.freeze([
  'config',
  'repo',
  'site',
  'env',
  'source',
  'source-profile',
  'project',
  'portal',
  'solution-root',
  'solution-order',
  'data-model',
  'authorization-model',
  'bootstrap-version',
  'deployment-profile',
  'runtime',
  'simulation',
  'preset',
  'preset-mode',
  'corrections',
  'apply-configuration',
  'fail-on',
  'json',
]);
export const MIRAGE_ACTION_OPTIONS = {
  init: [
    'site',
    'env',
    'url',
    'source',
    'source-profile',
    'repo',
    'config',
    'portals',
    'project',
    'portal',
    'runtime',
    'simulation',
    'solution-root',
    'port',
    'state',
    'preset',
    'preset-mode',
    'out',
    'force',
    'json',
  ],
  start: mirageOptions([
    ...browserSelection.filter((option) => option !== 'profile'),
    'cdp-url',
    'path',
    'headless',
    'headed',
    'no-reload',
    'debug-port',
    'out',
    'force',
  ]),
  dev: mirageOptions(['out', 'force', 'json']),
  status: ['config', 'site', 'env', 'source-profile', 'project', 'repo', 'json'],
  whoami: ['url', 'config', 'site', 'env', 'json'],
  inspect: MIRAGE_INSPECT_OPTIONS,
  stop: [
    'site',
    'env',
    'source',
    'source-profile',
    'repo',
    'config',
    'portals',
    'project',
    'portal',
    'port',
    'state',
    'solution-root',
    'runtime',
    'timeout',
    'json',
  ],
};

export const AGENT_PAGE_ACTIONS = new Set([
  'state',
  'snapshot',
  'screenshot',
  'viewport',
  'coverage',
  'navigate',
  'reload',
]);

/** The options an agent action accepts; its validation and the CLI's check beside --help both read it. */
export function agentActionOptions(action) {
  const allowed = new Set(['config', 'json', 'help', 'timeout', ...(action === 'sessions' ? [] : ['session'])]);
  if (AGENT_PAGE_ACTIONS.has(action)) allowed.add('page-id');
  for (const option of {
    events: ['after', 'limit'],
    snapshot: ['selector', 'limit', 'styles', 'pierce'],
    screenshot: ['output', 'full-page', 'include-panel'],
    viewport: ['width', 'height'],
    coverage: ['limit', 'samples'],
    navigate: ['path'],
  }[action] ?? [])
    allowed.add(option);
  return allowed;
}

/** The options model-driven inspect accepts; its validation and the CLI's check beside --help both read it. */
export const MODEL_DRIVEN_INSPECT_OPTIONS = new Set([
  'config',
  'project',
  'env',
  'url',
  'path',
  'resource-map',
  'local-simulation',
  'json',
  'event-cursor',
  'include-event-parameters',
]);

const INIT_OPTIONS = {
  name: { type: 'string' },
  site: { type: 'string', multiple: true },
  pack: { type: 'string', multiple: true },
  'no-pack': { type: 'boolean' },
  'default-env': { type: 'string' },
  'source-root': { type: 'string' },
  browser: { type: 'string' },
  toolkit: { type: 'string' },
  'no-vscode': { type: 'boolean' },
  'into-existing': { type: 'boolean' },
  interactive: { type: 'boolean' },
  check: { type: 'boolean' },
  ready: { type: 'boolean' },
  'refresh-editor': { type: 'boolean' },
  'workspace-only': { type: 'boolean' },
  config: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

export const parseInitOptions = (args) => parseOptions({ args, allowPositionals: true, options: INIT_OPTIONS });

const SETUP_OPTIONS = {
  config: { type: 'string' },
  project: { type: 'string' },
  port: { type: 'string' },
  open: { type: 'boolean' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

export const parseSetupOptions = (args) => parseOptions({ args, options: SETUP_OPTIONS });

export const DEMO_OPTIONS = {
  dir: { type: 'string', default: './paqvilo-example' },
  browser: { type: 'string' },
  headless: { type: 'boolean' },
  'debug-port': { type: 'string' },
  scaffold: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

export const SETUP_DOCTOR_OPTIONS = {
  setup: { type: 'boolean' },
  json: { type: 'boolean' },
  config: { type: 'string' },
  // Its choice check refuses an empty value.
  browser: { type: 'string', allowEmpty: true },
  help: { type: 'boolean', short: 'h' },
};

// The top-level analyze help accepts the same options as the Lense command it forwards to.
export const ANALYZE_OPTIONS = Object.fromEntries(
  [...LENSE_COMMAND_OPTIONS.analyze, 'help'].map((key) => [key, LENSE_OPTIONS[key]]),
);
