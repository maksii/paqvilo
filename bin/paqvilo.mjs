#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { parseArgs } from 'node:util';

// npm installs the toolkit on other Node versions too (package.json engines), so the requirement is checked here. The
// toolkit's own modules are imported after it: an older Node may be unable to load them.
// A newer major version only gets a warning. The minimum equals MINIMUM_NODE in scripts/ensure-dependencies.mjs, which is
// not imported because help loads declarative modules only.
const MINIMUM_NODE = '26.13.1';
if (process.versions.node.localeCompare(MINIMUM_NODE, 'en', { numeric: true }) < 0) {
  const message = `Paqvilo requires Node.js ${MINIMUM_NODE} or later in the 26.x line; this is Node.js ${process.versions.node}. Install it from https://nodejs.org/en/download`;
  if (process.argv.includes('--json'))
    fs.writeSync(
      1,
      JSON.stringify({ schemaVersion: 1, ok: false, error: { code: 'unsupported_node', message } }) + '\n',
    );
  else fs.writeSync(2, `paqvilo: ${message}\n`);
  process.exit(1);
}
if (!process.versions.node.startsWith('26.'))
  console.error(
    `paqvilo: warning: Paqvilo supports Node.js ${MINIMUM_NODE} or later in the 26.x line; this is Node.js ${process.versions.node}.`,
  );
// Without a proxy setting there is nothing to decide, and help then loads its declarative modules only.
if (process.env.NODE_USE_ENV_PROXY || /env[-_]proxy/.test([process.env.NODE_OPTIONS, ...process.execArgv].join(' ')))
  await (await import('../lense/env-proxy.mjs')).keepLoopbackDirect();
const { parseOptions, SETUP_DOCTOR_OPTIONS, ANALYZE_OPTIONS, LENSE_OPTIONS } = await import('../lense/cli-options.mjs');
const { failedResult, helpText, unknownNameError } = await import('../lense/cli-contract.mjs');
const { MIRAGE_TOOLS, MIRAGE_TOOL_USAGE_EXIT, MIRAGE_LIFECYCLE, MIRAGE_CORE_COMMANDS, mirageToolHelp } =
  await import('../mirage/tool-registry.mjs');
const { printable } = await import('../lense/printable.mjs');
const { parseToolHelp } = await import('../mirage/tool-options.mjs');
const { endOnLostReader, exitOnUnhandledTermination, exitStatus, forwardTerminationSignals } =
  await import('../lense/signal-forwarding.mjs');
endOnLostReader();

const HELP = `paqvilo — Power Platform source development

Usage: paqvilo lense <command> [options]
       paqvilo mirage <command> [options]
       paqvilo init [dir] [options]
       paqvilo setup [--config FILE | --project FILE] [--open]
       paqvilo dataverse <command> [options]
       paqvilo analyze --source DIR | --project FILE | --config FILE [options]
       paqvilo doctor --setup [--json] [--config FILE] [--browser CHANNEL]
       paqvilo --version | -v   Print the toolkit version (also after lense, mirage or dataverse).

  lense   Overlay local sources, inspect resources and browser sessions.
          dev, list, use, doctor, analyze, map, status, audit, resources, verify, agent, model-driven
  mirage  Render exported portals with Liquid and simulated Dataverse on loopback.
          ${[...new Set(['demo', ...MIRAGE_LIFECYCLE, ...MIRAGE_CORE_COMMANDS])].join(', ')}
          ${Object.keys(MIRAGE_TOOLS).join(', ')}
  lense setup and mirage setup are aliases of paqvilo setup.
  doctor  Check installed dependencies and browser readiness.
  analyze Review declared Power Platform sources offline, including standalone projects.
  init    Scaffold a consumer project; --check, --ready and --refresh-editor maintain it.
  setup   Local configuration workspace at /_setup/, including incomplete projects.
  dataverse  Register a provisioning app, plan/apply metadata, publish and export.

Run paqvilo lense --help, paqvilo mirage --help or paqvilo dataverse --help for options.
Every --help also accepts --json.
`;
const DOCTOR_HELP =
  'Usage: paqvilo doctor --setup [--json] [--config FILE] [--browser CHANNEL]\n\n  --setup            Check installed dependencies and browser readiness.\n  --json             Print the readiness report as JSON.\n  --config FILE      Catalogue whose browser is checked (default: ./paqvilo.config.yml when present), read without importing portal sources.\n  --browser CHANNEL  msedge, chrome or chromium, overriding the catalogue.\n  --help, -h         Show this help.\n\nWithout a catalogue or --browser the browser is not checked, and the report says so.';
const ANALYZE_HELP = `Usage: paqvilo analyze [--source PATH | --project FILE | --config FILE] [options]

Review declared Power Platform sources locally, including standalone Dataverse projects.
  --source PATH    Review a source folder or supported package without a catalogue.
                   With --config or --site, --source overrides the selected site's portal source; with --all the same folder is applied to every site. Without a catalogue it is a standalone folder.
  --project FILE   Review a Mirage project's declared sources, and the portal it inherits from a catalogue
                   (portals: [] in the project excludes it).
  --config FILE    Select a catalogue and its declared source roots.
  --site NAME      Select a catalogue site, including a standalone runtime.
  --source-profile NAME
                   Use a catalogue site's checked-out sources, or default for its ordinary paths.
  --all            Review every catalogue site's declared sources separately.
  --repo DIR       Override the catalogue source checkout root; cannot be combined with --source or --project alone.
  --env NAME       Select the catalogue environment context; no request is made; cannot be combined with --source or --project alone.
  --deployment-profile ID
                   Deployment profile whose site settings the Web API field check reads (default: the one named like the
                   environment, else the site's default).
  --fail-on LEVEL  none, error (default), warning or hint; incomplete inspection fails.
  --fail-on-unreachable  Count findings in code that nothing uses for --fail-on too.
  --fail-on-rule ID[,ID]
                   Also fail on any finding of these rules, whatever --fail-on is (default: analysis.failOnRules of
                   the site; none: no rule).
  --analysis-limit CEILING=N
                   Raise or lower one static analysis ceiling for this run (repeatable); see docs/static-analysis.md.
  --summary        Only the verdict, the number of findings per severity and rule, and the errors.
  --min-severity LEVEL
                   Leave out the findings below error, warning or hint (default); cannot be combined with --summary.
  --json           Include rule, domain, inventory and separate-evidence capability details.
  --help, -h       Show this help.

Analysis does not run builds, project modules, native tools, flows or live requests.
See docs/static-analysis.md for supported source formats and evidence boundaries.`;
const LENSE_CLI = '../lense/cli.mjs';
// Both forms of mirage inspect are one command; options may precede its name.
const inspectsSources = (items) =>
  parseArgs({ args: items, options: LENSE_OPTIONS, allowPositionals: true, strict: false }).positionals[0] ===
  'inspect';
const argv = process.argv.slice(2);
const [product, ...args] = argv;
// A flag after the option terminator is a positional value, never a request for help/JSON.
const hasFlag = (items, ...flags) =>
  items.slice(0, !items.includes('--') ? items.length : items.indexOf('--')).some((arg) => flags.includes(arg));
function failure(error, code, label = 'paqvilo', items = args) {
  if (hasFlag(items, '--json')) console.log(JSON.stringify(failedResult(error, code)));
  else console.error(printable(`${label}: ${error.message.replace(/[\r\n]+/g, ' ')}`));
  process.exitCode = 1;
}
// An unknown option (unsupported_option), a repeated or malformed one (invalid_argument) and a catalogue that does not
// exist (CONFIG_NOT_FOUND, lense/config.mjs) keep their code whatever the command's fallback code is.
const argumentFailureCode = (error, fallback) =>
  ['invalid_argument', 'unsupported_option', 'CONFIG_NOT_FOUND'].includes(error.code) ? error.code : fallback;
const toolkitVersion = () => JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).version;
if (['lense', 'mirage', 'dataverse'].includes(product) && args.length === 1 && ['--version', '-v'].includes(args[0])) {
  // The products are part of the toolkit and share its version.
  console.log(toolkitVersion());
} else if (['--version', '-v', '--help', '-h'].includes(product)) {
  try {
    const { values } = parseOptions({
      args: argv,
      options: {
        version: { type: 'boolean', short: 'v' },
        help: { type: 'boolean', short: 'h' },
        ...(hasFlag(argv, '--help', '-h') ? { json: { type: 'boolean' } } : {}),
      },
    });
    console.log(values.help ? helpText(HELP, values.json) : toolkitVersion());
  } catch (error) {
    failure(error, argumentFailureCode(error, 'INVALID_ARGUMENT'), 'paqvilo', argv);
  }
} else if (product === undefined) {
  console.log(HELP);
} else if (product === 'setup' || (['lense', 'mirage'].includes(product) && args[0] === 'setup')) {
  const setupArgs = product === 'setup' ? args : args.slice(1);
  try {
    process.exitCode = await (await import('../lense/commands/setup.mjs')).runSetup(setupArgs);
  } catch (error) {
    failure(error, argumentFailureCode(error, 'SETUP_FAILED'), 'paqvilo setup', setupArgs);
  }
} else if (product === 'init') {
  try {
    process.exitCode = await (await import('../lense/commands/init.mjs')).runInit(args);
  } catch (error) {
    failure(error, error.code ?? 'INIT_FAILED', 'paqvilo init');
  }
} else if (product === 'doctor') {
  try {
    const { values } = parseOptions({
      args,
      options: SETUP_DOCTOR_OPTIONS,
    });
    if (values.help) console.log(helpText(DOCTOR_HELP, values.json));
    else {
      if (!values.setup) {
        const { paqviloCommand } = await import('../lense/command-hint.mjs');
        throw new Error(`doctor requires --setup. Run ${paqviloCommand(['doctor', '--help'])} for options.`);
      }
      let browser = values.browser;
      let unreadable;
      if (browser !== undefined && !['msedge', 'chrome', 'chromium'].includes(browser))
        throw new Error('--browser must be msedge, chrome or chromium');
      if (browser === undefined) {
        // --config, else the working directory's catalogue as the other commands find it.
        const local = 'paqvilo.config.yml';
        const config = values.config ?? (fs.existsSync(local) ? local : undefined);
        if (config) {
          const { loadCatalogue } = await import('../lense/config.mjs');
          try {
            const catalogue = loadCatalogue({ config });
            browser = catalogue.settings.values.PAQVILO_BROWSER ?? catalogue.root.browser.channel;
          } catch (error) {
            // An explicit --config must load. The working directory's catalogue may be an unfinished project, which
            // the setup page sends here: the other checks still run and the browser is reported as not checked.
            if (values.config !== undefined) throw error;
            unreadable = String(error.message)
              .replace(/[\r\n]+/g, ' ')
              .trim()
              .replace(/:$/, '');
          }
        }
      }
      if (browser !== undefined && !['msedge', 'chrome', 'chromium'].includes(browser))
        throw new Error('--browser must be msedge, chrome or chromium');
      let browserNotChecked;
      if (!browser) {
        const { paqviloCommand } = await import('../lense/command-hint.mjs');
        const check = paqviloCommand(['doctor', '--setup'], { extra: ['--browser', '<channel>'] });
        const reason = unreadable
          ? `paqvilo.config.yml in this folder could not be read: ${unreadable}`
          : 'no --browser, and no paqvilo.config.yml in this folder names one';
        browserNotChecked = `Browser: not checked (${reason}). Check it with: ${check} (msedge, chrome or chromium), or with --config FILE.`;
      }
      // Without a browser to check, the report says so: a JSON report gains prerequisites.browserNotChecked.
      const capture = Boolean(browserNotChecked && values.json);
      const child = spawn(
        process.execPath,
        [
          fileURLToPath(new URL('../scripts/ensure-dependencies.mjs', import.meta.url)),
          '--check',
          ...(values.json ? ['--json'] : []),
          ...(browser ? ['--browser', browser] : []),
        ],
        { stdio: ['inherit', capture ? 'pipe' : 'inherit', 'inherit'], windowsHide: true },
      );
      let output = '';
      if (capture) child.stdout.on('data', (chunk) => (output += chunk));
      child.on('close', (code, signal) => {
        process.exitCode = exitStatus(code, signal);
        if (capture) {
          let report;
          try {
            report = JSON.parse(output);
          } catch {
            process.stdout.write(output);
            return;
          }
          if (report.prerequisites) report.prerequisites.browserNotChecked = browserNotChecked;
          console.log(JSON.stringify(report, null, 2));
        } else if (browserNotChecked && !values.json) console.log(browserNotChecked);
      });
      child.on('error', (error) => {
        failure(error, 'SETUP_CHECK_FAILED', 'paqvilo doctor');
      });
    }
  } catch (error) {
    failure(error, argumentFailureCode(error, 'SETUP_CHECK_FAILED'), 'paqvilo doctor');
  }
} else if (product === 'analyze' && hasFlag(args, '--help', '-h')) {
  try {
    const { values } = parseOptions({
      args,
      options: ANALYZE_OPTIONS,
    });
    console.log(helpText(ANALYZE_HELP, values.json));
  } catch (error) {
    failure(error, argumentFailureCode(error, 'INVALID_ARGUMENT'), 'paqvilo analyze');
  }
} else if (product === 'mirage' && Object.hasOwn(MIRAGE_TOOLS, args[0]) && hasFlag(args, '--help', '-h')) {
  try {
    // Validate the operational schema without importing or executing the operation.
    const { values } = parseToolHelp(args[0], args.slice(1));
    console.log(helpText(mirageToolHelp(args[0]), values.json));
  } catch (error) {
    // An unknown option is unsupported_option everywhere; the tools' other help-time refusals keep INVALID_ARGUMENT.
    failure(error, error.code === 'unsupported_option' ? error.code : 'INVALID_ARGUMENT', `paqvilo mirage ${args[0]}`);
    // With --help as without it, a refused argument exits with the tool's own argument-error code.
    process.exitCode = MIRAGE_TOOL_USAGE_EXIT[args[0]] ?? 1;
  }
} else if (!['lense', 'mirage', 'dataverse', 'analyze'].includes(product)) {
  const error = unknownNameError(
    `Unknown command ${JSON.stringify(product)}. Choose lense, mirage, dataverse, analyze, init, setup or doctor.`,
    {
      kind: 'command',
      name: product,
      names: ['lense', 'mirage', 'dataverse', 'analyze', 'init', 'setup', 'doctor'],
      next: ' Run paqvilo --help for options.',
    },
  );
  failure(error, 'unknown_command', 'paqvilo', argv);
} else {
  const lifecycle = new Set(MIRAGE_LIFECYCLE);
  const tools = new Set(Object.keys(MIRAGE_TOOLS));
  let program, forwarded;
  if (product === 'dataverse') {
    program = '../lense/dataverse/cli.mjs';
    forwarded = args;
  } else if (product === 'analyze') {
    program = LENSE_CLI;
    forwarded = ['analyze', ...args];
  } else if (product === 'lense') {
    program = LENSE_CLI;
    forwarded = args;
  } else if (args[0] === 'demo') {
    program = '../lense/commands/demo.mjs';
    forwarded = args.slice(1);
  } else if (lifecycle.has(args[0]) || inspectsSources(args)) {
    program = LENSE_CLI;
    forwarded = ['mirage', ...args];
  } else if (tools.has(args[0])) {
    program = `../mirage/${args[0]}.mjs`;
    forwarded = args.slice(1);
  } else {
    program = '../mirage/cli.mjs';
    forwarded = args.length ? args : ['--help'];
  }
  // `serve` and `preflight` load the sources in a process of their own, whose heap limit has to be known when it starts.
  // Their help loads nothing.
  const loads =
    program === '../mirage/cli.mjs' &&
    (['serve', 'preflight'].includes(forwarded[0]) || forwarded[0].startsWith('-')) &&
    !hasFlag(forwarded, '--help', '-h');
  // A runtime, or the demo that starts one, ends with this process.
  const owned = loads || program === '../lense/commands/demo.mjs';
  if (!owned) {
    // Every other command runs in this process: the lense command line (lense, analyze and the Mirage lifecycle), the
    // Mirage commands and tools and the Dataverse commands. A second Node process only to relay its arguments, output
    // and exit code cost every command a process start.
    process.argv.splice(1, Infinity, fileURLToPath(new URL(program, import.meta.url)), ...forwarded);
    // A signal that ends the lense command line or the Functions host when nothing handles it ends it with the exit
    // code of that signal. Windows reports a console interrupt by its own exit code. The other programs keep the
    // default action of Node.js, as in the process they had: a listener would run only when the program returns to its
    // event loop, so Ctrl+C would not interrupt one that computes; the default ends it at once, and a shell reports
    // the same 130 (143 for SIGTERM).
    if (program === LENSE_CLI || program === '../mirage/functions-host.mjs') exitOnUnhandledTermination();
    // `mirage demo` owns the dev command it starts.
    (await import('../lense/launcher-link.mjs')).followLauncher();
    await import(program);
  } else {
    const heap = loads ? await (await import('../mirage/lib/serve-heap.mjs')).serveHeap(forwarded) : null;
    const { programNodeOptions } = await import('../lense/program-node-options.mjs');
    const nodeOptions = [...programNodeOptions(), ...(heap ? [`--max-old-space-size=${heap}`] : [])];
    const entry = fileURLToPath(new URL(program, import.meta.url));
    const child = spawn(process.execPath, [...nodeOptions, entry, ...forwarded], {
      ...(await import('../lense/launcher-link.mjs')).ownedChildOptions(),
      windowsHide: true,
    });
    child.on('error', (error) => {
      failure(error, 'SPAWN_FAILED');
    });
    // A terminal interrupt is also sent to the child; allow its browser/runtime cleanup to finish.
    const stopForwarding = forwardTerminationSignals(child);
    child.on('exit', (code, signal) => {
      stopForwarding();
      process.exitCode = exitStatus(code, signal);
      // Node aborts when its heap is full; its own message is above this one.
      if (loads && (signal === 'SIGABRT' || code === 134))
        console.error(
          forwarded[0] === 'preflight'
            ? 'paqvilo: preflight aborted. If its heap was full, raise the limit with mirage.nodeHeapMb (without it NODE_OPTIONS=--max-old-space-size=<MB> applies).'
            : 'paqvilo: the runtime aborted. If its heap was full, raise the limit with --node-heap <MB> or mirage.nodeHeapMb (without them NODE_OPTIONS=--max-old-space-size=<MB> applies).',
        );
    });
  }
}
