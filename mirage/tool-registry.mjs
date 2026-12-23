/** Public CLI tools, their programs and their argument contracts. */
import { helpText, jsonHelpOnly, jsonRequested, unknownNameError } from '../lense/cli-contract.mjs';
import { assertToolPaths, parseToolHelp, TOOL_SCHEMAS } from './tool-options.mjs';
import { TOOL_HELP, toolHelp } from './tool-help.mjs';
/** The arguments after each tool's name, as its usage line shows them. */
export const MIRAGE_TOOLS = Object.freeze(
  Object.fromEntries(Object.entries(TOOL_HELP).map(([name, { syntax }]) => [name, syntax])),
);
/** The tools whose argument errors exit 2 (docs/cli.md); every other tool's exit 1. */
export const MIRAGE_TOOL_USAGE_EXIT = Object.freeze({
  'render-sweep': 2,
  'portal-matrix': 2,
  'liquid-inventory': 2,
  'liquid-conformance': 2,
});
/** The data command's usage, shown by paqvilo mirage --help and by a data invocation without generate or scaffold. */
export const MIRAGE_DATA_USAGE = `paqvilo mirage data generate --pack PACK_ID [--profile PROFILE] --state FILE [--out FILE] [--seed S]
    [--count NAME=N ...] [--pack-module PATH] [--materialize-persona-memberships]
  paqvilo mirage data scaffold [--profile smoke|dev] --state FILE [--rows N] [--seed S] [--out FILE]
    portal for scaffold or membership materialization: [--site SITE --env ENV --repo PATH] | --project FILE [--portal ID] | --source PORTAL_DIR [--solution-root DIR ...]`;
/** One tool's help: usage, purpose, options and exit status. */
export const mirageToolHelp = toolHelp;
/** The usage a refused tool invocation ends with. */
export const mirageToolUsage = (name) =>
  `Usage: paqvilo mirage ${name} ${MIRAGE_TOOLS[name]}\nRun paqvilo mirage ${name} --help for its options.`;
/** The `paqvilo mirage --help` lines that name every tool with its purpose. */
export const mirageToolOverview = () =>
  ['Public Mirage tools (paqvilo mirage TOOL --help lists the options of one):']
    .concat(Object.entries(TOOL_HELP).map(([name, { purpose }]) => `  ${name}  ${purpose}`))
    .join('\n');
/**
 * A tool without a --json option of its own takes it beside --help alone, and says so as it says every error: one line on
 * stderr. A wrong argument beside it is left to the tool's own parser, which names it.
 */
function withoutJson(name, args) {
  const others = args.filter((arg) => arg !== '--json');
  try {
    parseToolHelp(name, others);
  } catch {
    return others;
  }
  console.error(jsonHelpOnly(`mirage ${name}`).message);
  return process.exit(1);
}
/**
 * The arguments of a tool started as its own script (node mirage/<name>.mjs); --help prints its usage and ends it, except
 * after a `--`, which ends the options. --json without --help ends a tool that has no --json option.
 */
export function toolArguments(name) {
  const args = process.argv.slice(2);
  const end = args.indexOf('--');
  const options = end < 0 ? args : args.slice(0, end);
  if (!options.includes('--help') && !options.includes('-h'))
    return TOOL_SCHEMAS[name].json || !jsonRequested(args) ? args : withoutJson(name, args);
  process.stdout.write(options.includes('--json') ? helpText(mirageToolHelp(name), true) + '\n' : mirageToolHelp(name));
  return process.exit(0);
}
const stripBracketGroups = (text) => {
  const stripped = text.replaceAll(/\[[^[\]]*\]/g, '');
  return stripped === text ? text : stripBracketGroups(stripped);
};
/** The options a tool's usage line lists outside its [ ] groups. */
const requiredToolOptions = (name) =>
  [...stripBracketGroups(MIRAGE_TOOLS[name]).matchAll(/--([\w-]+)/g)].map(([, option]) => option);
/** Refuses a start without a required option, with a malformed URL value or a missing input file, before any input is read. */
export function assertToolOptions(name, values, urlOptions = [], { paths = true } = {}) {
  const missing = requiredToolOptions(name).find((option) => values[option] === undefined);
  if (missing) throw new Error(`--${missing} is required.\n${mirageToolUsage(name)}`);
  const malformed = urlOptions.find((option) => values[option] !== undefined && !URL.canParse(values[option]));
  if (malformed) throw new Error(`--${malformed} must be a valid URL.`);
  // Then every input file or directory the options name must exist (paths: false: the tool checks them later itself).
  if (paths) assertToolPaths(name, values);
}
export const MIRAGE_LIFECYCLE = Object.freeze(['init', 'dev', 'start', 'status', 'whoami', 'stop']);
export const MIRAGE_CORE_COMMANDS = Object.freeze([
  'serve',
  'inspect',
  'render',
  'capture-stylesheets',
  'capture-snippet-composition',
  'data',
  'preflight',
]);
export const MIRAGE_COMMANDS = Object.freeze([
  ...new Set(['demo', ...MIRAGE_LIFECYCLE, ...MIRAGE_CORE_COMMANDS, ...Object.keys(MIRAGE_TOOLS)]),
]);
/** The refusal of a `paqvilo mirage` command that does not exist. */
export const unknownMirageCommand = (command) =>
  unknownNameError(`Unknown command: ${command}. Choose ${MIRAGE_COMMANDS.join(', ')}.`, {
    kind: 'command',
    name: command,
    names: MIRAGE_COMMANDS,
    code: 'unknown_command',
    next: ' Run paqvilo mirage --help for options.',
  });
