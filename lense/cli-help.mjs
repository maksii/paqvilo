import {
  agentActionOptions,
  DATAVERSE_COMMAND_OPTIONS,
  LENSE_COMMAND_OPTIONS,
  MIRAGE_ACTION_OPTIONS,
  MODEL_DRIVEN_INSPECT_OPTIONS,
} from './cli-options.mjs';

// Help stays independent of command implementations, configuration and runtime modules.
const commands = {
  dev: { summary: 'open an environment with local source overlays' },
  list: { summary: 'list catalogue sites, environments and the effective selection' },
  use: { summary: 'remember the site and environment in .env', syntax: ' [site] [environment]' },
  map: { summary: 'map online resources to local source files' },
  status: { summary: 'compare local web files with the selected environment' },
  verify: { summary: 'verify the browser workflow using a temporary source copy' },
  doctor: { summary: 'check configuration, mappings and baseline offline' },
  analyze: { summary: 'review source quality, security and performance offline' },
  audit: { summary: 'inventory exported code and report source mapping gaps offline' },
  resources: { summary: 'discover editable source files and metadata relationships offline' },
  agent: {
    summary: 'inspect or control an owned local session (always JSON)',
    defaultAction: 'sessions',
    actions: [
      'sessions',
      'status',
      'pages',
      'events',
      'state',
      'snapshot',
      'screenshot',
      'navigate',
      'reload',
      'viewport',
      'coverage',
      'stop',
    ],
    actionSummary: {
      sessions: 'list local sessions and their discovery file paths',
      status: 'show the session target and source activity',
      pages: 'list page IDs for this session',
      events: 'read session events and resume with the nextSequence cursor',
      state: 'read the selected page state',
      snapshot: 'inspect elements and optional computed styles',
      screenshot: 'save a new PNG image of the selected page',
      navigate: 'open a path on the selected page’s own origin',
      reload: 'reload the selected page without repeating a form post',
      viewport: 'resize the selected page viewport',
      coverage: 'check which page elements have source evidence',
      stop: 'stop the session and any targets sharing its toolkit-owned browser',
    },
  },
  'model-driven': {
    summary: 'inspect or overlay exported Solution sources',
    actions: ['inspect', 'dev'],
    defaultAction: 'dev',
    optionHelp: {
      project: '  --project <file>  project file declaring the selected Solution sources',
      timeout: '  --timeout <ms>    dev: stop the session after 1..3600000 milliseconds (not supported by inspect)',
      output: '  --output <file>   dev: write a JSON session report when the session stops (not supported by inspect)',
      json: '  --json            inspect: print its report as JSON; with --help: print this help as JSON',
    },
  },
  mirage: {
    summary: 'manage a local simulation runtime',
    actions: ['init', 'start', 'dev', 'status', 'whoami', 'inspect', 'stop'],
    actionSummary: {
      init: 'write the Mirage project file for a catalogue site',
      start: 'start a local Mirage runtime in the background and print its address',
      dev: 'start a local Mirage runtime and open it with the paqvilo panel; it stops when the browser closes',
      status: 'list the local Mirage runtimes, whether they are ready and what they run',
      whoami:
        "ask a loopback address which Mirage serves it: version, instance, site, sources, container and what it runs (--url, else the site's Mirage port or --env)",
      inspect: 'inspect the sources a Mirage runtime would load, offline',
      stop: 'stop the Mirage runtimes this toolkit started',
    },
    optionHelp: {
      timeout:
        '  --timeout <seconds> stop: longest wait for the runtimes to exit, 1..3600; one that still runs then is not\n                    ended and stop exits 2 (default: no limit)',
    },
  },
};

/**
 * Options the overview describes for several commands, described for each command that accepts them: by
 * `mirage <action>`, then by command, then `*`. A missing entry uses the overview's own description.
 */
const sharedOptionHelp = {
  // Inspect starts nothing: these say what it reports and checks.
  preset: {
    'mirage inspect':
      "  --preset <name>   startup preset to check and report (default: the project's or catalogue site's); nothing\n                    is applied",
  },
  'preset-mode': {
    'mirage inspect': '  --preset-mode bootstrap|always  startup preset mode to report; nothing is applied',
  },
  'apply-configuration': {
    'mirage inspect':
      "  --apply-configuration          check as a start that applies the preset's linked configuration",
  },
  portal: { 'mirage inspect': '  --portal <id>     report one portal of --project (default: every portal)' },
  env: {
    'model-driven': '  --env <name>      declared model-driven reference ID',
    '*': '  --env <name>      catalogue environment',
  },
  source: {
    analyze: null,
    'mirage inspect':
      '  --source <dir>    use this extract folder instead of the configured one; no catalogue is read unless\n                    a site is named (--site, --config, --env, --source-profile, PAQVILO_SITE or PAQVILO_ENV)',
    '*': '  --source <dir>    use this extract folder instead of the configured one',
  },
  portals: {
    mirage: '  --portals <selected|all> one Mirage or one per catalogue site (default from config)',
    '*': '  --portals <selected|all> one origin or every catalogue origin (default from config)',
  },
  'cdp-url': {
    '*': '  --cdp-url <url|channel> attach to a running browser: its debugging endpoint, or msedge/chrome when its remote debugging switch is on',
  },
  path: {
    dev: '  --path <urlpath>  optional first tab only',
    verify: '  --path <urlpath>  page to test',
    agent: '  --path <urlpath>  navigate: portal path to open',
    'model-driven dev': '  --path <urlpath>  start path of the app tab',
    'model-driven inspect': '  --path <urlpath>  app path to check; inspect opens no browser',
    'model-driven': '  --path <urlpath>  dev: start path of the app tab; inspect: app path to check',
    'mirage dev': '  --path <urlpath>  optional first tab only',
    mirage: '  --path <urlpath>  dev: optional first tab only',
  },
  url: { 'mirage whoami': '  --url <url>       the address to ask, such as http://127.0.0.1:8787 or localhost:8787' },
  'browser-profile': { '*': '  --browser-profile <name> named persistent toolkit browser profile' },
  profile: {
    'mirage start': '  --profile <name>  startup profile of the site (mirage.profiles)',
    'mirage dev':
      '  --profile <name>  startup profile of the site (mirage.profiles); on a site without startup\n                    profiles the same as --browser-profile',
    mirage:
      '  --profile <name>  start/dev: startup profile of the site (mirage.profiles); dev on a site without\n                    startup profiles: the same as --browser-profile',
    '*': '  --profile <name>  the same as --browser-profile',
  },
  headless: { '*': '  --headless        no browser window' },
  headed: { '*': '  --headed          show the browser window' },
  'no-reload': { '*': '  --no-reload       do not reload tabs when sources change' },
  'debug-port': {
    '*': "  --debug-port <n>  launched browser's debugger port (0 = off; incompatible with CDP attachment)",
  },
  json: {
    ...Object.fromEntries(
      ['start', 'status', 'whoami', 'inspect', 'stop'].map((action) => [
        `mirage ${action}`,
        '  --json            machine readable output',
      ]),
    ),
    mirage: '  --json            machine readable output (not supported by mirage dev)',
    '*': '  --json            machine readable output',
  },
  limit: {
    resources: '  --limit <n>       1..500 entries (default 100)',
    agent: '  --limit <n>       result limit',
  },
  all: {
    doctor: "  --all             check every configured site's default environment offline",
    analyze: "  --all             review every catalogue site's declared sources separately",
    audit: '  --all             inventory every configured portal environment offline',
  },
  'analysis-limit': {
    doctor:
      '  --analysis-limit <ceiling>=<n> raise or lower one static analysis ceiling (files, directories, entries, fileBytes, archiveBytes, totalBytes, roots; repeatable)',
    analyze:
      '  --analysis-limit <ceiling>=<n> raise or lower one ceiling (files, directories, entries, fileBytes, archiveBytes, totalBytes, roots; repeatable)',
  },
  'fail-on': {
    'mirage inspect':
      '  --fail-on <none|error|warning|hint> fail on a finding of this severity or a higher one (default: none)',
    doctor: '  --fail-on <none|error|warning|hint> static analysis threshold (default: none, advisory)',
    analyze: '  --fail-on <none|error|warning|hint> static analysis threshold (default: error)',
  },
  'fail-on-unreachable': {
    '*': '  --fail-on-unreachable  count findings in code that nothing uses (PP-API-006) for --fail-on too',
  },
  'fail-on-rule': {
    '*': '  --fail-on-rule <id>[,<id>] also fail on any finding of these rules, whatever --fail-on is (default: analysis.failOnRules of the site; none: no rule)',
  },
  summary: {
    list: '  --summary         only the sites, the selection and the errors, without the resolved settings',
    audit: '  --summary         only the totals, the number of findings and the errors',
    '*': '  --summary         only the verdict, the number of findings and the errors',
  },
  'min-severity': {
    '*': '  --min-severity <error|warning|hint> leave out the findings below this severity (default: hint)',
  },
  strict: {
    doctor:
      '  --strict          fail on a source checkout on another branch, a deployment profile that is not compared and a stale accepted finding',
    verify: '  --strict          fail on new diagnostics',
    audit: '  --strict          fail on blocked or unmapped resources',
  },
  'startup-timeout': {
    'model-driven':
      '  --startup-timeout <ms> dev: longest start-up silence without progress\n                    (default: 120000; absolute cap 600000 ms)',
    mirage:
      '  --startup-timeout <ms> start/dev: longest start-up silence without progress\n                    (default: mirage.startupTimeout, else 120000; absolute cap 600000 ms)',
    ...Object.fromEntries(
      ['start', 'dev'].map((action) => [
        `mirage ${action}`,
        '  --startup-timeout <ms> longest start-up silence without progress\n                    (default: mirage.startupTimeout, else 120000; absolute cap 600000 ms)',
      ]),
    ),
  },
  'node-heap': {
    '*': "  --node-heap <MB>  heap limit of the runtime's Node process\n                    (default: mirage.nodeHeapMb, else NODE_OPTIONS or Node's own limit)",
  },
  'no-pre-start': { '*': '  --no-pre-start    do not run the mirage.preStart commands' },
  'allow-live-writes': {
    mirage: null,
    '*': "  --allow-live-writes  let the runtime send create, update and delete\n                    requests to the live environment once _sim's live-writes switch is on\n                    (default: off; without it no live write can leave the runtime)",
  },
  site: { 'mirage status': '  --site <name>     only the runtimes of this catalogue site' },
  settings: {
    list: '  --settings        also show every setting .env understands',
    doctor:
      '  --settings        where each Mirage setting of a site comes from, and what applies without the declaration',
  },
  'deployment-profile': {
    doctor:
      '  --deployment-profile <id> with --settings: the configured deployment profile to report\n                    (default: the one that a start uses)',
    analyze:
      "  --deployment-profile <id> deployment profile whose site settings the Web API field check reads\n                    (default: the one named like the environment, else the site's default)",
  },
  project: {
    analyze: "  --project <file>  review a Mirage project's sources and inherited portal (portals: [] excludes it)",
  },
};

const agentOptionHelp = {
  session: '  --session <file>  required discovery file from agent sessions',
  'page-id': '  --page-id <id>    required page identifier from agent pages',
  path: '  --path <urlpath>  required path on the selected origin',
  output: '  --output <file.png> required new file, existing files are preserved',
  timeout: '  --timeout <ms>    2000..120000 ms (default 35000)',
  width: '  --width <n>       320..4096 pixels (default 1440)',
  height: '  --height <n>      240..4096 pixels (default 900)',
  json: '  --json            agent output is always JSON',
};
const agentActionHelp = {
  sessions: { timeout: '  --timeout <ms>    probe each session for up to 2000..120000 ms (default 35000)' },
  events: { limit: '  --limit <n>       1..500 events (default 100)' },
  snapshot: { limit: '  --limit <n>       1..200 elements (default 100)' },
  coverage: { limit: '  --limit <n>       1..50000 elements (default 20000)' },
};

export function lenseActions(command) {
  return commands[command]?.actions ?? [];
}

function commandOptions(command, selected) {
  const options = LENSE_COMMAND_OPTIONS[command];
  if (selected && command === 'mirage') return MIRAGE_ACTION_OPTIONS[selected];
  if (selected && command === 'agent') {
    const allowed = agentActionOptions(selected);
    return options.filter((name) => allowed.has(name));
  }
  return options;
}

// An overview can describe multiple actions. Supplied flags must belong to the one that would run.
export function invocationOptions(command, action) {
  const selected = action ?? (command === 'mirage' ? 'status' : commands[command].defaultAction);
  if (command === 'model-driven') {
    if (selected === 'inspect') return [...MODEL_DRIVEN_INSPECT_OPTIONS];
    return LENSE_COMMAND_OPTIONS[command].filter(
      (key) => !['json', 'event-cursor', 'include-event-parameters'].includes(key),
    );
  }
  return commandOptions(command, selected);
}

function optionDocumentation(overview) {
  const documentation = new Map();
  let current;
  for (const line of overview.split('\n')) {
    const option = /^ {2}--([\w-]+)/.exec(line);
    if (option) {
      current = [line];
      documentation.set(option[1], current);
    } else if (current && /^ {3,}\S/.test(line)) current.push(line);
    else current = undefined;
  }
  return documentation;
}

/** An option's description without the leading name of the command or action it is shown for. */
function withoutCommandQualifier(text, command) {
  const name = command.replaceAll('-', String.raw`\-`);
  return text.replace(new RegExp(String.raw`(?<=^ {2}--\S+(?: \S+)?\s+)${name}(?:: | (?=[\w/-]+: ))`), '');
}

/** The selected command's existing option contract, without loading or executing it. */
export function lenseCommandHelp(command, action, overview) {
  const definition = commands[command];
  const selected = lenseActions(command).includes(action) ? action : undefined;
  const executable = command === 'mirage' ? 'paqvilo mirage' : `paqvilo lense ${command}`;
  let syntax = definition.syntax ?? '';
  if (definition.actions) syntax = ` ${selected ?? definition.actions.join('|')}`;
  const defaultNote = !selected && definition.defaultAction ? ` (default: ${definition.defaultAction})` : '';
  const actionSummary = selected && definition.actionSummary?.[selected];
  const title = actionSummary
    ? `${executable} ${selected} — ${actionSummary}`
    : `${executable} — ${definition.summary}`;
  // An action's help lists what that action accepts, the overview of a command what any of its actions accepts.
  const accepted = selected ? invocationOptions(command, selected) : commandOptions(command);
  const forAction = (text) =>
    selected ? withoutCommandQualifier(text, selected).replace(/ \(not supported by [^)]*\)$/, '') : text;
  const descriptions =
    selected && command === 'agent' ? { ...agentOptionHelp, ...agentActionHelp[selected] } : definition.optionHelp;
  const documentation = optionDocumentation(overview);
  const options = accepted.map((name) => {
    if (descriptions?.[name]) return forAction(descriptions[name]);
    const shared = sharedOptionHelp[name] ?? {};
    const specific = [`${command} ${selected}`, command, '*'].find((key) => Object.hasOwn(shared, key));
    if (specific && shared[specific] !== null) return forAction(shared[specific]);
    const lines = documentation.get(name);
    if (!lines) throw new Error(`Missing help for --${name}`);
    return forAction(withoutCommandQualifier(lines.join('\n'), command));
  });
  if (!accepted.includes('json')) options.push('  --json            print this help as JSON (with --help)');
  options.push('  --help, -h        show this command help');
  return `${title}\n\nUsage: ${executable}${syntax} [options]${defaultNote}\n\nOptions\n${options.join('\n')}\n`;
}

const readsLive = 'Live environment: reads only; it changes nothing in Dataverse.';
const writesLive = (what) => `Live environment: WRITES — ${what}.`;
const dataverseCommands = {
  register: {
    summary: 'register a provisioning application with the active PAC administrator profile',
    access: writesLive(
      'creates an Entra application and its Dataverse application user through PAC, then saves its protected connection',
    ),
    notes:
      'Refused with REGISTRATION_EXISTS when a *.json file beside --connection records this environment or name, or when\nthe tenant already lists an application with this name; reuse it with inspect or verify.',
  },
  inspect: {
    summary: 'show a connection file without its credentials',
    access: 'Live environment: not contacted; reads only the --connection file.',
  },
  connect: {
    summary: 'finish a partial registration with the same application and its client secret',
    access:
      'Live environment: reads only (verifies the application identity and its roles); writes the --connection file and\nupdates the --registration file.',
  },
  verify: { summary: 'verify the application identity and organisation of a connection', access: readsLive },
  plan: {
    summary: 'plan the metadata a manifest declares',
    access:
      'Live environment: not contacted without --connection (offline payload plan); with it, reads only and changes\nnothing in Dataverse.',
  },
  apply: {
    summary: 'create the missing manifest components; incompatible existing metadata is refused, nothing is deleted',
    access: writesLive('creates tables, columns, choices, keys, relationships, forms and views'),
  },
  publish: {
    summary: 'publish only the tables and choices the manifest declares',
    access: writesLive('publishes customisations'),
  },
  keys: {
    summary: 'report asynchronous alternate-key activation; exits 2 until every key is Active',
    access: readsLive,
  },
  'audit-lookups': {
    summary: 'complete auditing on the declared custom lookups after relationship creation',
    access: writesLive('updates the audit setting of declared lookup columns'),
  },
  'scope-solutions': {
    summary: 'narrow declared table roots to explicit subcomponents before exporting',
    access: writesLive('changes the components of the declared Solutions'),
  },
  export: {
    summary: 'export an unmanaged Solution and optionally unpack it with PAC',
    access: `${readsLive} Writes the --out ZIP (and --unpack folder) locally.`,
  },
  'data-plan': {
    summary: 'inventory a fixture catalogue offline, or reconcile it read-only with --connection',
    access:
      'Live environment: not contacted without --connection; with it, reads only and changes nothing in Dataverse.',
  },
  'data-apply': {
    summary: 'create missing fixture rows and links; drift is refused, nothing is deleted',
    access: writesLive('creates rows and associations'),
  },
  'data-compare': {
    summary: 'compare controlled fields and exact association sets; exits 2 when they differ',
    access: readsLive,
  },
  'data-query': {
    summary: 'run the catalogue FetchXML queries under this application identity; exits 2 when a query fails',
    access: readsLive,
  },
};

/** Each option's description: by command, then `*`. */
const dataverseOptionHelp = {
  connection: {
    register: '  --connection <file>   connection file to create under an ignored .paqvilo directory',
    connect: '  --connection <file>   connection file to create under an ignored .paqvilo directory',
    plan: '  --connection <file>   reconcile against this connection (read-only)',
    'data-plan': '  --connection <file>   reconcile against this connection (read-only)',
    '*': '  --connection <file>   connection file written by register or connect',
  },
  name: { '*': '  --name <name>         application name' },
  role: {
    connect: '  --role <role>         security role to record (default: the registration role)',
    '*': '  --role <role>         security role of the application user (default: System Customizer)',
  },
  environment: {
    '*': '  --environment <url>   HTTPS organisation origin; must be the active PAC environment',
  },
  'allow-additional-application': {
    '*': '  --allow-additional-application  skip the existing-registration checks and create another application',
  },
  'update-labels': {
    '*': '  --update-labels       also change display labels/descriptions of declared tables and columns (plan: labelsOnly)',
  },
  registration: {
    '*': '  --registration <file> registration file register saved beside the connection (under .paqvilo)',
  },
  'secret-file': { '*': '  --secret-file <file>  file holding the client secret (under .paqvilo)' },
  'consume-secret-file': { '*': '  --consume-secret-file  delete the secret file after the connection is saved' },
  manifest: { '*': '  --manifest <file>     Dataverse manifest JSON' },
  catalogue: { '*': '  --catalogue <file>    fixture catalogue JSON' },
  solution: { '*': '  --solution <name>     unique name of the Solution to export' },
  unpack: { '*': '  --unpack <directory>  unpack the exported ZIP into this folder with PAC' },
  out: {
    plan: '  --out <file>          save the plan and print only its summary (unless --json)',
    'data-plan': '  --out <file>          save the report and print only its summary (unless --json)',
    'data-compare': '  --out <file>          save the report and print only its summary (unless --json)',
    'data-query': '  --out <file>          save the report and print only its summary (unless --json)',
    export: '  --out <file>          ZIP file to create; it must not exist',
    '*': '  --out <file>          journal file to create; it must not exist (default: .paqvilo/dataverse/)',
  },
  json: {
    plan: '  --json                print the full result, also with --out; errors as JSON',
    'data-plan': '  --json                print the full result, also with --out; errors as JSON',
    'data-compare': '  --json                print the full result, also with --out; errors as JSON',
    'data-query': '  --json                print the full result, also with --out; errors as JSON',
    '*': '  --json                print errors as JSON',
  },
};

/** One `paqvilo dataverse` command's help, listing exactly the options DATAVERSE_COMMAND_OPTIONS accepts. */
export function dataverseCommandHelp(command) {
  const { summary, access, notes } = dataverseCommands[command];
  const { required, optional } = DATAVERSE_COMMAND_OPTIONS[command];
  const describe = (name) => {
    const text = dataverseOptionHelp[name];
    return text[Object.hasOwn(text, command) ? command : '*'];
  };
  const usage = required
    .map((name) => `--${name} <${['name', 'solution'].includes(name) ? 'name' : 'file'}>`)
    .join(' ');
  return [
    `paqvilo dataverse ${command} — ${summary}`,
    '',
    `Usage: paqvilo dataverse ${command} ${usage} [options]`,
    '',
    access,
    ...(notes ? [notes] : []),
    '',
    'Required',
    ...required.map(describe),
    '',
    'Options',
    ...optional.map(describe),
    '  --help, -h            show this command help',
    '',
    'Exit codes: 0 success; 1 failure, including an option this command does not accept' +
      (/exits 2/.test(summary) ? '; 2 the check did not pass' : '') +
      '.',
    '',
  ].join('\n');
}
