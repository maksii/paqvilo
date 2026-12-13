import { isEntryPoint } from '../entry-point.mjs';
import path from 'node:path';
import { parseOptions } from '../cli-options.mjs';
import { choose } from '../prompt.mjs';
import { paqviloCommand } from '../command-hint.mjs';

// Loaded by the operation that needs them: each brings in the catalogue schema and with it every Mirage setting parser
// (some 300 modules), which help and argument errors never use.
const scaffold = () => import('../project-scaffold.mjs');
const check = () => import('../project-check.mjs');
const editor = () => import('../project-editor.mjs');

export const INIT_HELP = `Usage: paqvilo init [dir] [options]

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
  --check                Read-only completion diagnostics, file:line; exits 1 if unfinished
  --ready                Offline configured-project gate: completion, adoption, paths and doctor
  --refresh-editor       Refresh generated editor files from the resolved catalogue
  --workspace-only       With refresh, update only the ignored workspace file
  --config <file>        Catalogue for check/ready/refresh (default: ./paqvilo.config.yml)
  --json                 Machine-readable schemaVersion: 1 report
  --help, -h             Show this help

Edited editor files are preserved; refresh writes *.generated.json alternatives.
Use TODO(paqvilo-init) markers for values the project owner must fill in.
--check permits configuration before exports are cloned. --ready checks every site/profile,
never imports pack modules or contacts portals; doctor may write ignored local cache/probes.
`;

function validateInitValues(values) {
  for (const [key, value] of Object.entries(values)) {
    const entries = Array.isArray(value) ? value : [value];
    if (entries.some((item) => typeof item === 'string' && !item.trim()))
      throw new Error(`--${key} must not be empty or whitespace`);
  }
}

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

function printReadyReport(report, config) {
  const fallback = `Complete this item; run ${readyCheckCommand(report, config)} for file:line guidance.`;
  for (const group of ['completion', 'adoption', 'paths'])
    for (const item of report[group].diagnostics)
      console.log(`${item.file ?? '.'}${item.line ? ':' + item.line : ''}: [${item.code}] ${item.action ?? fallback}`);
  for (const site of report.doctor.sites)
    console.log(
      `${site.ready ? 'READY' : 'ERROR'} ${site.site}: offline Lense/Sources/Mirage checks; ${site.profiles.filter((profile) => !profile.valid).length} invalid profile(s).`,
    );
  if (!report.doctor.ok) {
    // The catalogue the gate read, so the hint runs against the same one from the working directory.
    const catalogue = path.resolve(report.directory, config ?? 'paqvilo.config.yml');
    const doctor = paqviloCommand(['lense', 'doctor'], {
      script: 'doctor',
      extra: ['--all', '--mirage'],
      config: catalogue,
    });
    console.log(`Offline doctor gate failed; run ${doctor} for detailed local diagnostics.`);
  }
  console.log(
    report.ok
      ? 'Configured project is ready for local preview and acceptance checks.'
      : 'Configured project is not ready.',
  );
}

function printCheckReport(report) {
  for (const item of report.todo)
    console.log(
      `${item.file}${item.line ? ':' + item.line : ''}: ${item.severity ?? 'error'} [${item.kind}] ${item.text}`,
    );
  console.log(report.ok ? 'Project scaffold is complete.' : `${report.todo.length} unfinished scaffold item(s).`);
}

function printGeneratedReport(report) {
  console.log(
    `Project: ${report.directory}\nCreated ${report.created.length}, updated ${report.updated?.length ?? 0}, skipped ${report.skipped.length} file(s).`,
  );
  for (const file of report.skipped) console.log(`Kept existing: ${file}`);
  for (const item of report.conflicts ?? []) console.log(`Kept edited ${item.file}; review ${item.generated}.`);
  for (const change of report.scriptChanges ?? []) {
    console.log(
      `Script ${change.action}: ${change.name}${change.requiresReview ? ' (preserve custom command; manual review)' : ''}. ${change.reason}`,
    );
    if (change.proposed) console.log(`  Proposed: ${change.proposed}`);
  }
  for (const warning of report.pathWarnings ?? [])
    console.log(`${warning.file}: [${warning.code}] ${warning.field}: ${warning.action}`);
  if (typeof report.adoption === 'string') console.log(report.adoption);
  if (report.next) console.log(`Next: ${report.next.join(' → ')}`);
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

export function parseInitOptions(args) {
  return parseOptions({
    args,
    allowPositionals: true,
    options: {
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
    },
  });
}

export async function runInit(args = process.argv.slice(2)) {
  const { values, positionals } = parseInitOptions(args);
  if (values.help) {
    console.log(INIT_HELP);
    return 0;
  }
  validateInitValues(values);
  validateInitPositionals(positionals);
  validateInitOperations(values);
  const directory = path.resolve(positionals[0] ?? '.');
  let report;
  if (values.check) report = (await check()).checkProject(directory, { config: values.config });
  else if (values.ready) report = await (await check()).readyProject(directory, { config: values.config });
  else if (values['refresh-editor'])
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
  runInit()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => /* NOSONAR: module-level promise chain must not block evaluation */ {
      if (process.argv.includes('--json'))
        console.log(
          JSON.stringify({
            schemaVersion: 1,
            ok: false,
            error: { code: error.code ?? 'INIT_FAILED', message: error.message },
          }),
        );
      else console.error(`paqvilo init: ${error.message.replace(/[\r\n]+/g, ' ')}`);
      process.exitCode = 1;
    });
}
