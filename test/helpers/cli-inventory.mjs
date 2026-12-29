// @test-kind contract: parse documented syntax without handing examples to executable command handlers.
import {
  ANALYZE_OPTIONS,
  SETUP_DOCTOR_OPTIONS,
  LENSE_COMMAND_OPTIONS,
  LENSE_OPTIONS,
  DATAVERSE_COMMAND_OPTIONS,
  DATAVERSE_OPTIONS,
  parseInitOptions,
  parseSetupOptions,
  parseOptions,
} from '../../lense/cli-options.mjs';
import { invocationOptions, lenseActions } from '../../lense/cli-help.mjs';
import { parseDemoOptions } from '../../lense/commands/demo.mjs';
import { checkMirageSyntax, parseMirageOptions, MIRAGE_COMMAND_OPTIONS } from '../../mirage/cli-options.mjs';
import { MIRAGE_LIFECYCLE, MIRAGE_CORE_COMMANDS, MIRAGE_TOOLS } from '../../mirage/tool-registry.mjs';
import { TOOL_ACTIONS, parseToolCommand, parseToolHelp } from '../../mirage/tool-options.mjs';
import { checkTraceSyntax } from '../../mirage/trace-options.mjs';
import { checkOperationsSyntax } from '../../mirage/operations-options.mjs';
import { PRISM_COMMAND_OPTIONS, PRISM_OPTIONS } from '../../prism/cli-options.mjs';
import { timeRequest } from '../../mirage/time-options.mjs';

const optionsOf = (options) => (args) => parseOptions({ args, options });
const roots = {
  init: parseInitOptions,
  setup: parseSetupOptions,
  doctor: optionsOf(SETUP_DOCTOR_OPTIONS),
  analyze: optionsOf(ANALYZE_OPTIONS),
  'lense setup': parseSetupOptions,
  'mirage setup': parseSetupOptions,
  'mirage demo': parseDemoOptions,
};
const expand = (prefix, commands, actions) =>
  commands.flatMap((command) => {
    const route = prefix + ' ' + command;
    const names = actions(command);
    return names?.length ? names.map((name) => route + ' ' + name) : [route];
  });
export const routes = [
  ...Object.keys(roots),
  ...expand('lense', Object.keys(LENSE_COMMAND_OPTIONS), lenseActions),
  ...Object.keys(DATAVERSE_COMMAND_OPTIONS).map((name) => 'dataverse ' + name),
  ...Object.keys(PRISM_COMMAND_OPTIONS).map((name) => 'prism ' + name),
  ...MIRAGE_LIFECYCLE.map((name) => 'mirage ' + name),
  ...expand('mirage', MIRAGE_CORE_COMMANDS, (name) => TOOL_ACTIONS[name]),
  ...expand('mirage', Object.keys(MIRAGE_TOOLS), (name) => TOOL_ACTIONS[name]),
];

function checked(route, parsed, allowed, limit = 0) {
  const { values, positionals } = parsed;
  if (positionals.length > limit) throw new Error(`Unexpected argument "${positionals[limit]}" for ${route}`);
  if (allowed)
    for (const key of Object.keys(values)) {
      if (key !== 'help' && !allowed.includes(key)) throw new Error(`--${key} is not supported by ${route}`);
    }
  return { route, values, positionals };
}

function parseLense(argv) {
  const { values, positionals } = parseOptions({ args: argv.slice(1), options: LENSE_OPTIONS, allowPositionals: true });
  const [command, ...rest] = positionals;
  if (!command) return checked('lense', { values, positionals }, ['json']);
  if (!Object.hasOwn(LENSE_COMMAND_OPTIONS, command)) throw new Error('Unknown Lense command: ' + command);
  const actions = lenseActions(command);
  if (command === 'use' && !values.help) {
    for (const [index, key] of ['site', 'env'].entries()) {
      if (rest[index] !== undefined && values[key] !== undefined) throw new Error('Duplicate --' + key);
    }
  }
  const action = actions.length ? rest.shift() : undefined;
  if (action && !actions.includes(action)) throw new Error('Unknown action: ' + action);
  const route = [argv[0], command, action].filter(Boolean).join(' ');
  let allowed = invocationOptions(command, action);
  if (values.help) allowed = [...allowed, 'json'];
  return checked(route, { values, positionals: rest }, allowed, command === 'use' ? 2 : 0);
}

function parseTool(command, args) {
  const positional = Object.hasOwn(TOOL_ACTIONS, command);
  const parsed =
    args.includes('--help') || args.includes('-h')
      ? parseToolHelp(command, args)
      : parseToolCommand(command, args, { allowPositionals: positional });
  if (command === 'time' && !parsed.positionals.length) parsed.positionals.push('show');
  const [action, ...rest] = parsed.positionals;
  if (positional && !parsed.values.help && !TOOL_ACTIONS[command].includes(action))
    throw new Error('Expected an action of mirage ' + command);
  if (command === 'trace' && !parsed.values.help) checkTraceSyntax(action, rest, parsed.values);
  if (command === 'operations' && !parsed.values.help) checkOperationsSyntax(parsed.positionals, parsed.values);
  const route = ['mirage', command, action].filter(Boolean).join(' ');
  if (command === 'time' && !parsed.values.help) {
    timeRequest(parsed.positionals, parsed.values);
    return checked(route, { ...parsed, positionals: rest }, null, rest.length);
  }
  const values = ['mirage trace show', 'mirage operations set'].includes(route) ? 1 : 0;
  return checked(route, { ...parsed, positionals: rest }, null, values);
}

function parseMirage(argv) {
  const [, command, ...args] = argv;
  if (MIRAGE_LIFECYCLE.includes(command)) {
    const parsed = parseLense(['lense', ...argv]);
    return { ...parsed, route: 'mirage ' + command };
  }
  if (Object.hasOwn(MIRAGE_TOOLS, command)) return parseTool(command, args);
  const parsed = parseMirageOptions(argv.slice(1));
  const [name, action] = parsed.positionals;
  if (name === 'help' || (!name && (parsed.values.help || !command))) return { ...parsed, route: 'mirage' };
  if (!name) {
    checkMirageSyntax(parsed);
    return { ...parsed, route: 'mirage serve' };
  }
  if (!Object.hasOwn(MIRAGE_COMMAND_OPTIONS, name)) throw new Error('Unknown Mirage command: ' + name);
  checkMirageSyntax(parsed);
  if (name === 'data' && !action && !parsed.values.help) throw new Error('Expected a data action');
  return { ...parsed, route: ['mirage', name, action].filter(Boolean).join(' ') };
}

function parseDataverse(root, command, args) {
  const { required, optional } = DATAVERSE_COMMAND_OPTIONS[command];
  const parsed = checked(root, parseOptions({ args, options: DATAVERSE_OPTIONS }), [...required, ...optional]);
  if (!parsed.values.help)
    for (const key of required) {
      if (!parsed.values[key]?.trim()) throw new Error(`--${key} required for ${root}`);
    }
  return parsed;
}

export function parseInvocation(argv) {
  const [group, command, ...args] = argv;
  const root = Object.hasOwn(roots, group) ? group : group + ' ' + command;
  if (Object.hasOwn(roots, root))
    return checked(root, roots[root](argv.slice(root.split(' ').length)), null, root === 'init' ? 1 : 0);
  if (
    ['mirage', 'lense', 'dataverse', 'prism'].includes(group) &&
    ['--version', '-v'].includes(command) &&
    !args.length
  )
    return { route: group };
  if (group === 'prism') {
    if (Object.hasOwn(PRISM_COMMAND_OPTIONS, command))
      return checked(root, parseOptions({ args, options: PRISM_OPTIONS }), PRISM_COMMAND_OPTIONS[command]);
    if (command && !['--help', '-h', 'help'].includes(command)) throw new Error('Unknown Prism command: ' + command);
    return checked(group, parseOptions({ args, options: PRISM_OPTIONS }), ['json']);
  }
  if (group === 'lense') return parseLense(argv);
  if (group === 'mirage') return parseMirage(argv);
  if (group === 'dataverse' && Object.hasOwn(DATAVERSE_COMMAND_OPTIONS, command))
    return parseDataverse(root, command, args);
  const options = { help: LENSE_OPTIONS.help };
  if (group === 'dataverse') {
    if (command && !['--help', '-h'].includes(command)) throw new Error('Unknown Dataverse command: ' + command);
    return checked(group, parseOptions({ args, options: { ...options, json: DATAVERSE_OPTIONS.json } }));
  }
  options.version = { type: 'boolean', short: 'v' };
  if (argv.includes('--help')) options.json = LENSE_OPTIONS.json;
  return checked('paqvilo', parseOptions({ args: argv, options }));
}
