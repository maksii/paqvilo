// Direct command syntax, independent of runtime setup or input discovery.
import { MIRAGE_INSPECT_OPTIONS } from '../lense/cli-options.mjs';
import { CORRECTION_SWITCH } from './lib/corrections-settings.mjs';
import { RUNTIME_KINDS, choiceMessage } from './lib/runtime-config.mjs';
import { SIMULATION_LEVELS } from './lib/simulation-settings.mjs';
import {
  assertPathOptions,
  assertSourceProfileFlags,
  dataAction,
  joinNegativeValues,
  parseRaw,
} from './tool-options.mjs';

// The options each direct Mirage command accepts: the parser refuses any other, and its help lists exactly these.
const sourceOptions = [
  'source',
  'config',
  'site',
  'env',
  'repo',
  'source-profile',
  'project',
  'portal',
  'solution-root',
  'solution-order',
  'data-model',
  'authorization-model',
  'bootstrap-version',
];
const runtimeOptionNames = ['runtime', 'simulation'];
export const MIRAGE_COMMAND_OPTIONS = Object.freeze({
  inspect: MIRAGE_INSPECT_OPTIONS,
  preflight: [
    ...sourceOptions,
    ...runtimeOptionNames,
    'profile',
    'state',
    'state-dir',
    'preset',
    'preset-mode',
    'pack-module',
    'deployment-profile',
    'corrections',
    'scenario',
    'strict',
    'fail-on',
    'fail-on-rule',
    'summary',
    'json',
  ],
  serve: [
    'profile',
    'dataverse-enabled',
    'dataverse-port',
    ...sourceOptions,
    ...runtimeOptionNames,
    'port',
    'state',
    'state-dir',
    'origin',
    'cdp',
    'preset',
    'preset-mode',
    'refresh-dataset',
    'refresh-rules',
    'apply-configuration',
    'deployment-profile',
    'pack-module',
    'corrections',
    'no-watch',
    'allow-live-writes',
    'node-heap',
    'start-token',
    'json',
  ],
  render: [
    ...sourceOptions,
    ...runtimeOptionNames,
    'state',
    'state-dir',
    'origin',
    'cdp',
    'preset',
    'preset-mode',
    'apply-configuration',
    'deployment-profile',
    'pack-module',
    'corrections',
    'path',
    'output',
  ],
  'capture-stylesheets': [
    ...sourceOptions,
    ...runtimeOptionNames,
    'state',
    'state-dir',
    'origin',
    'cdp',
    'deployment-profile',
    'pack-module',
    'stylesheet',
  ],
  'capture-snippet-composition': [
    ...sourceOptions,
    ...runtimeOptionNames,
    'state',
    'state-dir',
    'origin',
    'cdp',
    'deployment-profile',
    'pack-module',
    'path',
    'parent-snippet',
    'child-snippet',
  ],
  data: [
    ...sourceOptions.filter((option) => option !== 'solution-order'),
    'pack',
    'pack-module',
    'profile',
    'seed',
    'rows',
    'state',
    'out',
    'count',
    'materialize-persona-memberships',
    'json',
  ],
});

/** Every option of the direct Mirage commands; each command admits its own subset (MIRAGE_COMMAND_OPTIONS). */
const MIRAGE_OPTIONS = {
  source: { type: 'string' },
  runtime: { type: 'string' },
  simulation: { type: 'string' },
  repo: { type: 'string' },
  'source-profile': { type: 'string' },
  // The toolkit catalogue file (lense/config.mjs), as the toolkit's own --config.
  config: { type: 'string' },
  site: { type: 'string' },
  // Without --env the catalogue site's defaultEnv applies (lense/config.mjs).
  env: { type: 'string' },
  // runtimePort refuses an empty value.
  port: { type: 'string', default: '8787', allowEmpty: true },
  state: { type: 'string' },
  'state-dir': { type: 'string' },
  origin: { type: 'string' },
  cdp: { type: 'string' },
  'dataverse-enabled': { type: 'boolean' },
  'dataverse-port': { type: 'string' },
  preset: { type: 'string' },
  'preset-mode': { type: 'string' },
  'refresh-dataset': { type: 'string', multiple: true },
  'refresh-rules': { type: 'boolean' },
  'apply-configuration': { type: 'boolean' },
  path: { type: 'string', default: '/' },
  stylesheet: { type: 'string', multiple: true },
  'parent-snippet': { type: 'string' },
  'child-snippet': { type: 'string' },
  output: { type: 'string' },
  local: { type: 'string' },
  'solution-root': { type: 'string', multiple: true },
  'solution-order': { type: 'string' },
  project: { type: 'string' },
  portal: { type: 'string' },
  'deployment-profile': { type: 'string' },
  corrections: { type: 'string' },
  pack: { type: 'string' },
  'pack-module': { type: 'string', multiple: true },
  profile: { type: 'string' },
  seed: { type: 'string' },
  rows: { type: 'string' },
  out: { type: 'string' },
  count: { type: 'string', multiple: true },
  'materialize-persona-memberships': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  json: { type: 'boolean' },
  // preflight: a scenario JSON file { id, requires: [...] } scopes blocking; --strict blocks on every unsatisfied requirement, --fail-on on findings.
  scenario: { type: 'string' },
  strict: { type: 'boolean' },
  'fail-on': { type: 'string' },
  'fail-on-rule': { type: 'string', multiple: true },
  summary: { type: 'boolean' },
  'no-watch': { type: 'boolean' },
  // Live create, update and delete requests are impossible without this runtime flag.
  'allow-live-writes': { type: 'boolean' },
  'node-heap': { type: 'string' },
  // standard or enhanced: the data model of a YAML source (a .powerpages-site export
  // defaults to enhanced); a project portal and a catalogue site set dataModel instead.
  'data-model': { type: 'string' },
  // What else a source can leave out (lib/platform-facts.mjs).
  'authorization-model': { type: 'string' },
  'bootstrap-version': { type: 'string' },
  // Given by the toolkit command that starts and records this runtime (lense/process-identity.mjs).
  'start-token': { type: 'string' },
};

export function parseMirageOptions(argv) {
  const options = MIRAGE_OPTIONS;
  return parseRaw(
    { args: joinNegativeValues(argv, options), allowPositionals: true, tokens: true, options },
    {
      scriptDefaults: ([command = 'serve']) => command === 'serve',
      accepted: ([command = 'serve']) => MIRAGE_COMMAND_OPTIONS[command],
    },
  );
}

// The input files and directories a command names must exist; checked after the option and value checks, before reading.
const INPUT_PATHS = {
  config: 'file',
  project: 'file',
  source: 'dir',
  repo: 'dir',
  'solution-root': 'solution-root',
  scenario: 'file',
  'pack-module': 'module',
};
export const assertInputPaths = (args) => assertPathOptions(args, INPUT_PATHS);

/** The options with a fixed list of values. The refusal names the option; one of a configured value names its key. */
const VALUE_CHOICES = {
  runtime: RUNTIME_KINDS,
  simulation: SIMULATION_LEVELS,
  'preset-mode': ['bootstrap', 'always'],
  corrections: CORRECTION_SWITCH,
  'data-model': ['standard', 'enhanced'],
  'authorization-model': ['standard', 'enhanced'],
  'bootstrap-version': ['3', '5'],
  'fail-on': ['none', 'error', 'warning', 'hint'],
};
export function assertValueChoices(args) {
  for (const [option, choices] of Object.entries(VALUE_CHOICES))
    if (args[option] !== undefined && !choices.includes(args[option]))
      throw new Error(choiceMessage(`--${option}`, choices, args[option]));
}

/** Refuses options that select a source in two ways, or a part of a source that is not selected. */
export function assertSourceSelection(args) {
  assertSourceProfileFlags(args);
  if (args['source-profile'] && args['source-profile'] !== 'default' && args.source && !args.site)
    throw new Error('--source-profile with --source requires --site to select the remaining components.');
  if (args.portal && !args.project) throw new Error('--portal selects a portal from --project.');
  if (args.project && args.source) throw new Error('Use either --project or --source, not both.');
}

export function checkMirageSyntax({ positionals, tokens, values }) {
  const [command = 'serve', ...rest] = positionals;
  if (command !== 'data' && positionals.length > 1)
    throw new Error(`Unexpected positional argument: ${positionals[1]}`);
  // Defaults are not evidence that an option was supplied: inspect only parser tokens.
  const matrix = MIRAGE_COMMAND_OPTIONS;
  const isCapture = ['capture-stylesheets', 'capture-snippet-composition'].includes(command);
  // Every help screen can be printed as JSON, also of a command without a JSON result.
  const allowed = new Set([...matrix[command], 'help', ...(values.help ? ['json'] : [])]);
  for (const token of tokens) {
    if (token.kind === 'option' && !allowed.has(token.name))
      throw Object.assign(
        new Error(
          isCapture && token.name === 'preset'
            ? `${command} does not apply presets. Apply --preset when starting serve.`
            : `--${token.name} is not supported by mirage ${command}`,
        ),
        { code: 'unsupported_option' },
      );
  }
  if (command === 'data' && rest.length) dataAction(rest, values);
  return isCapture;
}
