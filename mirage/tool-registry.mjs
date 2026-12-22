/** Public CLI tools, their programs and their argument contracts. */
import { assertToolPaths, toolOptionLines, toolOptionsHelp } from './tool-options.mjs';
export const MIRAGE_TOOLS = Object.freeze({
  'bootstrap-report':
    '(--site ID [--config FILE --env ID --repo DIR --source-profile NAME --profile ID] | --source DIR | --project FILE [--portal ID]) [--solution-root DIR ...] [--solution-order derived|explicit] [--deployment-profile NAME] [--data-model standard|enhanced] [--lcid N] [--state FILE] [--json] [--output FILE] [--no-cache] [--all-fields]',
  'render-sweep': toolOptionsHelp('render-sweep'),
  'liquid-inventory': toolOptionsHelp('liquid-inventory'),
  'webapi-inventory': toolOptionsHelp('webapi-inventory'),
  'portal-matrix': toolOptionsHelp('portal-matrix'),
  'parity-suite':
    '((--local LOOPBACK_ORIGIN | --source DIR | --site ID) --out DIR | --reclassify FILE | --list) [--config FILE] [--env ID] [--repo DIR] [--state FILE] [--preset NAME] [--origin HTTPS_ORIGIN] [--cdp LOOPBACK_URL] [--local-owned] [--anonymous-browser owned|cdp] [--scenarios FILE] [--core | --no-core] [--pack ID ...] [--packs auto|all|none] [--pack-module FILE ...] [--only IDS] [--tags TAGS] [--exclude-tags TAGS] [--label NAME] [--delay-ms N] [--work-dir DIR] [--persona-contact ID] [--no-persona] [--browser NAME] [--ids FILE] [--deployment-profile NAME]',
  'baseline-suite':
    'capture|compare --matrix FILE --out DIRECTORY [--side live|mirage] [--config FILE --site ID] [--ids FILE] [--allow-writes] [--allowlist FILE] [--second-live LABEL] [--evidence-changes FILE] [--label NAME] [--only IDS|@FILE] [--all-scenarios] [--env ID] [--source DIR] [--state FILE] [--headed] [--work-dir DIR] [--live LABEL] [--mirage LABEL] (LABEL: the label a capture was saved under; compare reads live and mirage by default)',
  'liquid-conformance': '--suite FILE [--rules FILE] [--json | --markdown] [--out FILE] [--timeout MS]',
  acceptance:
    '--local LOOPBACK_ORIGIN --plan FILE [--origin HTTPS_ORIGIN --cdp LOOPBACK_URL] [--output DIRECTORY] [--requires NAME ...] [--strict]',
  'enrich-reference': '--state FILE --origin HTTPS_ORIGIN --cdp LOOPBACK_URL --plan FILE',
  'reference-parity':
    '--local LOOPBACK_ORIGIN --origin HTTPS_ORIGIN --cdp LOOPBACK_URL --plan FILE --output DIRECTORY [--local-contact ID | --local-configured-persona] [--local-role NAME ...]',
  'query-inventory': '--portal DIRECTORY [--json]',
  'functions-host':
    '--app DIR [--port PORT] [--timer NAME=INTERVAL]... [--to TOPIC/SUBSCRIPTION=VALUE]... [--max-delivery-count N] [--services FILE] [--service-bus runtime|in-process | --broker FILE]',
  verify: '--local LOOPBACK_ORIGIN --origin HTTPS_ORIGIN --cdp LOOPBACK_URL [--path /] --output DIRECTORY',
  'verify-storage': '[--json] (disposable 600,000-row storage/performance check; about 2 GiB free memory)',
  'capture-shell':
    '--config FILE [--site ID] [--env ID | --all] [--path /] [--cdp LOOPBACK_URL] [--timeout MILLISECONDS] [--no-rich-text] [--strict] [--json]',
  trace: `list|show (TRACE_ID|PREFIX|--latest [filters])|spans|stats|settings|clear|flush|export|watch ${toolOptionsHelp('trace')}`,
});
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
export const mirageToolHelp = (name) => `Usage: paqvilo mirage ${name} ${MIRAGE_TOOLS[name]}\n${toolOptionLines(name)}`;
/**
 * The arguments of a tool started as its own script (node mirage/<name>.mjs); --help prints its usage and ends it, except
 * after a `--`, which ends the options.
 */
export function toolArguments(name) {
  const args = process.argv.slice(2);
  const end = args.indexOf('--');
  const options = end < 0 ? args : args.slice(0, end);
  if (!options.includes('--help') && !options.includes('-h')) return args;
  process.stdout.write(mirageToolHelp(name));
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
  if (missing) throw new Error(`--${missing} is required.\n${mirageToolHelp(name)}`.trimEnd());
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
export function unknownMirageCommand(command) {
  const distance = (candidate) => editDistance(command, candidate);
  const closest = [...MIRAGE_COMMANDS].sort((a, b) => distance(a) - distance(b))[0];
  // At most two edits, and at most half of the longer word. Adjacent transpositions
  // count as two edits (for example strat -> start).
  const threshold = Math.min(2, Math.floor(Math.max(command.length, closest.length) / 2));
  const suggestion = distance(closest) <= threshold ? ` Closest command: ${closest}.` : '';
  return `Unknown command: ${command}. Choose ${MIRAGE_COMMANDS.join(', ')}.${suggestion} Run paqvilo mirage --help for options.`;
}
