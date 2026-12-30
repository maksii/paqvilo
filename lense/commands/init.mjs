import { printable, printableText } from '../printable.mjs';
import { isEntryPoint } from '../entry-point.mjs';
import path from 'node:path';
import { failedResult, helpText } from '../cli-contract.mjs';
import { parseInitOptions } from '../cli-options.mjs';
import { choose } from '../prompt.mjs';
import { paqviloCommand } from '../command-hint.mjs';
import { endOnLostReader } from '../signal-forwarding.mjs';

// Loaded by the operation that needs them: each brings in the catalogue schema and with it every Mirage setting parser
// (some 300 modules), which help and argument errors never use.
const scaffold = () => import('../project-scaffold.mjs');
const check = () => import('../project-check.mjs');
const editor = () => import('../project-editor.mjs');

const INIT_HELP = `Usage: paqvilo init [dir] [options]

Create an empty consumer project. Pure file generation: no install, browser or network.
Unlike mirage init, this creates the catalogue, project scripts, packs and tests.

  --name <slug>          Package/pack name (default: target folder basename)
  --site <id>            Repeat for several sites (default: portal)
  --pack <id>            Repeat for several packs (default: project name)
  --no-pack              Omit pack modules and the bound runtime adapter
  --default-env <name>   Placeholder environment (default: dev)
  --source-root <path>   Export/Solution root (default: ./sources)
  --browser <channel>    msedge (default), chrome or chromium
  --toolkit <spec>       Paqvilo dependency specification (default: ^installed-version)
  --no-vscode            Omit editor/workspace files
  --into-existing        Add only missing files; never overwrite
  --interactive          Ask for the browser in an interactive terminal
  --check                Read-only completion diagnostics, file:line; exits 1 if unfinished,
                         also for a personal project file or chosen state folder Git does not ignore
  --ready                Offline configured-project gate: completion, adoption, paths and doctor
  --refresh-editor       Refresh generated editor files from the resolved catalogue
  --workspace-only       With refresh, update only the workspace file (needs no scaffold marker)
  --config <file>        Catalogue for check/ready/refresh (default: ./paqvilo.config.yml)
  --json                 Machine-readable schemaVersion: 1 report
  --help, -h             Show this help

Edited editor files are preserved; refresh writes *.generated.json alternatives.
Use TODO(paqvilo-init) markers for values the project owner must fill in.
--check permits configuration before exports are cloned. --ready checks every site/profile,
never imports pack modules or contacts portals; doctor may write ignored local cache/probes.
`;

function validateInitPositionals(positionals) {
  if (positionals.some((item) => !item.trim()))
    throw new Error('init target directory must not be empty or whitespace');
  if (positionals.length > 1) throw new Error('init accepts at most one target directory');
}

function validateInitOperations(values) {
  if ([values.check, values.ready, values['refresh-editor']].filter(Boolean).length > 1)
    throw new Error('--check, --ready and --refresh-editor are separate operations');
  if (values['workspace-only'] && !values['refresh-editor'])
    throw new Error('--workspace-only requires --refresh-editor');
  const generationOptions = [
    'name',
    'site',
    'pack',
    'no-pack',
    'default-env',
    'source-root',
    'browser',
    'toolkit',
    'no-vscode',
    'into-existing',
    'interactive',
  ];
  if (
    (values.check || values.ready || values['refresh-editor']) &&
    generationOptions.some((key) => values[key] !== undefined)
  )
    throw new Error('Generation options cannot be combined with check/ready/editor refresh');
  if (values.config && !values.check && !values.ready && !values['refresh-editor'])
    throw new Error('--config applies only to --check, --ready and --refresh-editor');
  if (values.interactive && values.json) throw new Error('--interactive cannot be combined with --json');
}

/** The init --check command for the project the gate read, as it runs from the working directory. */
function readyCheckCommand(report, config) {
  // init resolves --config from the project folder: a project elsewhere is named with its catalogue spelled out.
  if (path.relative(process.cwd(), report.directory) === '')
    return paqviloCommand(['init', '--check'], { script: 'check:scaffold', config });
  // The catalogue the gate read, so the hint runs against the same one from the working directory.
  const catalogue = path.resolve(report.directory, config ?? 'paqvilo.config.yml');
  return paqviloCommand(['init', '--check'], { extra: [report.directory, ...(config ? ['--config', catalogue] : [])] });
}

/** Prints a text report; file names and messages of the project are untrusted text for a terminal. */
const print = (text) => console.log(printableText(text));

function printReadyReport(report, config) {
  const fallback = `Complete this item; run ${readyCheckCommand(report, config)} for file:line guidance.`;
  for (const group of ['completion', 'adoption', 'paths'])
    for (const item of report[group].diagnostics)
      print(`${item.file ?? '.'}${item.line ? ':' + item.line : ''}: [${item.code}] ${item.action ?? fallback}`);
  for (const site of report.doctor.sites) {
    print(
      `${site.ready ? 'READY' : 'ERROR'} ${site.site}: offline Lense/Sources/Mirage checks; ${site.profiles.filter((profile) => !profile.valid).length} invalid profile(s).`,
    );
    // Codes and fixed advice only: the text of a doctor error can quote configured values.
    for (const code of new Set(site.diagnostics.map((item) => item.code)))
      print(`  [${code}] ${site.diagnostics.find((item) => item.code === code).action ?? 'See the doctor output.'}`);
  }
  if (!report.doctor.ok) {
    // The catalogue the gate read, so the hint runs against the same one from the working directory.
    const catalogue = path.resolve(report.directory, config ?? 'paqvilo.config.yml');
    const doctor = paqviloCommand(['lense', 'doctor'], {
      script: 'doctor',
      extra: ['--all', '--mirage'],
      config: catalogue,
    });
    print(`Offline doctor gate failed; run ${doctor} for detailed local diagnostics.`);
  }
  print(
    report.ok
      ? 'Configured project is ready for local preview and acceptance checks.'
      : 'Configured project is not ready.',
  );
}

function printCheckReport(report) {
  for (const item of report.todo)
    print(`${item.file}${item.line ? ':' + item.line : ''}: ${item.severity ?? 'error'} [${item.kind}] ${item.text}`);
  print(report.ok ? 'Project scaffold is complete.' : `${report.todo.length} unfinished scaffold item(s).`);
}

function printGeneratedReport(report) {
  print(
    `Project: ${report.directory}\nCreated ${report.created.length}, updated ${report.updated?.length ?? 0}, skipped ${report.skipped.length} file(s).`,
  );
  for (const file of report.skipped) print(`Kept existing: ${file}`);
  for (const item of report.conflicts ?? []) print(`Kept edited ${item.file}; review ${item.generated}.`);
  for (const change of report.scriptChanges ?? []) {
    print(
      `Script ${change.action}: ${change.name}${change.requiresReview ? ' (preserve custom command; manual review)' : ''}. ${change.reason}`,
    );
    if (change.proposed) print(`  Proposed: ${change.proposed}`);
  }
  for (const warning of report.pathWarnings ?? [])
    print(`${warning.file}: [${warning.code}] ${warning.field}: ${warning.action}`);
  if (typeof report.adoption === 'string') print(report.adoption);
  if (report.next) print(`Next: ${report.next.join(' → ')}`);
}

async function generateInitProject(directory, values) {
  if (values.interactive)
    values.browser ??= await choose(
      'Browser for this project?',
      ['msedge', 'chrome', 'chromium'].map((value) => ({ value })),
      'msedge',
      '--browser',
    );
  try {
    return await (
      await scaffold()
    ).prepareProject(directory, {
      name: values.name,
      sites: values.site,
      packs: values.pack,
      noPack: values['no-pack'],
      defaultEnv: values['default-env'],
      sourceRoot: values['source-root'],
      browser: values.browser,
      toolkit: values.toolkit,
      noVscode: values['no-vscode'],
      intoExisting: values['into-existing'],
    });
  } catch (error) {
    if (values.name === undefined && error.message.startsWith('--name must '))
      error.message += '; supply --name with a valid slug when the directory name is unsuitable';
    throw error;
  }
}

export async function runInit(args = process.argv.slice(2)) {
  const { values, positionals } = parseInitOptions(args);
  if (values.help) {
    console.log(helpText(INIT_HELP, values.json));
    return 0;
  }
  validateInitPositionals(positionals);
  validateInitOperations(values);
  const directory = path.resolve(positionals[0] ?? '.');
  let report;
  if (values.check) report = await (await check()).completionReport(directory, { config: values.config });
  else if (values.ready) {
    const { readyProject } = await import('../project-readiness.mjs');
    report = await readyProject(directory, { config: values.config });
  } else if (values['refresh-editor'])
    report = await (
      await editor()
    ).refreshEditor(directory, {
      config: values.config,
      workspaceOnly: values['workspace-only'],
    });
  else report = await generateInitProject(directory, values);
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else if (values.ready) printReadyReport(report, values.config);
  else if (values.check) printCheckReport(report);
  else printGeneratedReport(report);
  return report.ok ? 0 : 1;
}

if (isEntryPoint(import.meta.url)) {
  endOnLostReader();
  runInit()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => /* NOSONAR: module-level promise chain must not block evaluation */ {
      if (process.argv.includes('--json'))
        console.log(JSON.stringify(failedResult(error, error.code ?? 'INIT_FAILED')));
      else console.error(printable(`paqvilo init: ${error.message.replace(/[\r\n]+/g, ' ')}`));
      process.exitCode = 1;
    });
}
