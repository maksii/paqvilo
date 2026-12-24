// Copy an explicitly requested, invented project and run the normal Mirage browser lifecycle.
import { printableText } from '../printable.mjs';
import { isEntryPoint } from '../entry-point.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { constants, cpSync } from 'node:fs';
import { assertScaffoldPath, prepareScaffoldDirectory } from '../scaffold.mjs';
import { followLauncher, ownedChildOptions } from '../launcher-link.mjs';
import { endOnLostReader, forwardTerminationSignals } from '../signal-forwarding.mjs';
import { installedSchemaComment } from '../config-schema-comment.mjs';
import { helpText, jsonHelpOnly, jsonRequested, optionArguments } from '../cli-contract.mjs';
import { reportCliError } from '../../mirage/cli-output.mjs';
import { DEMO_OPTIONS, parseOptions } from '../cli-options.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const STARTER = path.join(ROOT, 'examples/project');
const MARKER = '.paqvilo/demo.json';
const TEXT_FILES = /\.(?:mjs|js|ts|json|ya?ml|xml|html|css|md|txt|csv)$/i;
const MORE_TEXT_FILES = /\.(?:svg|resx|cs|csproj|config|ps1|cmd|sh|template)$/i;

// A fresh Git checkout must serve the same bytes as the copied scaffold.
// Normalize text at the boundary instead of inheriting the toolkit checkout's autocrlf.
// Files are normalized 32 at a time: one at a time took about 16 s for the demo on a loaded Windows machine.
async function normalizeText(directory) {
  const files = [];
  const walk = async (folder) => {
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile() && (TEXT_FILES.test(entry.name) || MORE_TEXT_FILES.test(entry.name))) files.push(file);
    }
  };
  await walk(directory);
  const normalize = async (file) => {
    const bytes = await fs.readFile(file);
    if (!bytes.includes(0) && bytes.includes(13))
      await fs.writeFile(file, bytes.toString('utf8').replace(/\r\n?/g, '\n'));
  };
  for (let index = 0; index < files.length; index += 32)
    await Promise.all(files.slice(index, index + 32).map(normalize));
}

async function prepareEditorFiles(target) {
  const folder = path.join(target, '.vscode');
  await assertScaffoldPath(folder, { directory: true });
  await fs.mkdir(folder, { recursive: true });
  const info = await fs.lstat(folder);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error(`Demo editor folder must be a regular directory: ${folder}`);
  for (const file of ['.vscode/tasks.json', '.vscode/launch.json', 'paqvilo-demo.code-workspace', 'AGENTS.md']) {
    await assertScaffoldPath(path.join(target, file));
    try {
      await fs.copyFile(path.join(STARTER, file), path.join(target, file), constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

// A virus scanner or indexer can hold a handle in the staging folder for a moment; Windows reports that as a failed rename.
const RENAME_ATTEMPTS = 5;
const RENAME_BACKOFF_MS = 200;
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function renameIntoPlace(staging, target, { rename, wait }) {
  for (let attempt = 1; attempt <= RENAME_ATTEMPTS; attempt++) {
    try {
      await rename(staging, target);
      return;
    } catch (error) {
      if (!TRANSIENT_RENAME_CODES.has(error.code)) throw error;
      if (attempt === RENAME_ATTEMPTS)
        throw new Error(
          `Cannot move the demo from ${staging} to ${target} after ${RENAME_ATTEMPTS} attempts (${error.code}). Close programs that may use the staging folder and run the demo again.`,
          { cause: error },
        );
      await wait(RENAME_BACKOFF_MS * attempt);
    }
  }
}

export async function prepareDemo(directory, { copy = cpSync, rename = fs.rename, wait = sleep } = {}) {
  const target = await assertScaffoldPath(directory, { directory: true });
  let existing = null;
  try {
    existing = await fs.lstat(target);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (existing) {
    const reused = await reuseExistingDemo(target, existing);
    if (reused) return reused;
  }
  // The copy goes into a sibling staging folder, so an interrupted copy never leaves a partial target behind.
  const staging = await prepareScaffoldDirectory(`${target}.partial-${process.pid}`);
  try {
    await copyStarter(staging, copy, target);
    // An empty target from the user is replaced; reuseExistingDemo returned null, so it holds nothing.
    if (existing) await fs.rmdir(target);
    await renameIntoPlace(staging, target, { rename, wait });
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true });
    throw error;
  }
  return { directory: target, created: true };
}

/** The example names the schema of this checkout; the copy names the one installed above it, or none. */
async function adaptSchemaComment(file, folder) {
  const comment = installedSchemaComment('catalogue', folder);
  const text = await fs.readFile(file, 'utf8');
  await fs.writeFile(
    file,
    text.replace(/^# yaml-language-server:.*\n/, () => (comment ? `#${comment}\n` : '')),
  );
}

async function copyStarter(target, copy, destination) {
  for (const name of [
    'portal',
    'solution',
    'code-solution',
    'code-app',
    'metadata',
    'pack',
    'test',
    'components',
    'deployment',
    'baseline',
    '.vscode',
    'paqvilo-demo.code-workspace',
    'paqvilo.config.yml',
    'README.md',
    'AGENTS.md',
  ]) {
    // Synchronous on purpose: on Windows async fs.cp took 20-30 s for the ~2,000-file sample, cpSync under 2 s.
    copy(path.join(STARTER, name), path.join(target, name), {
      recursive: true,
      errorOnExist: true,
      force: false,
      // A development checkout can contain build outputs absent from the npm archive.
      filter: (source) =>
        !path
          .relative(STARTER, source)
          .split(path.sep)
          .some((part) => ['node_modules', '.paqvilo', 'bin', 'obj', 'out', 'coverage'].includes(part)) &&
        !source.endsWith('.log'),
    });
  }
  await fs.copyFile(path.join(STARTER, 'gitignore.template'), path.join(target, '.gitignore'));
  await fs.copyFile(path.join(STARTER, 'gitattributes.template'), path.join(target, '.gitattributes'));
  // Top-level modules the copied scripts import.
  for (const name of ['editor-workspace.mjs', 'cli.mjs'])
    await fs.copyFile(path.join(STARTER, name), path.join(target, name));
  await normalizeText(target);
  await adaptSchemaComment(path.join(target, 'paqvilo.config.yml'), destination);
  const { version, dependencies } = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
  const example = JSON.parse(await fs.readFile(path.join(STARTER, 'package.json'), 'utf8'));
  await fs.writeFile(
    path.join(target, 'package.json'),
    JSON.stringify(
      {
        name: 'paqvilo-example',
        private: true,
        type: 'module',
        scripts: {
          configure: 'paqvilo setup --config ./paqvilo.config.yml --open',
          dev: 'paqvilo mirage dev --config ./paqvilo.config.yml --site example --port 0',
          'dev:debug': 'paqvilo mirage dev --config ./paqvilo.config.yml --site example --port 0 --debug-port 9222',
          lense: 'paqvilo lense dev --config ./paqvilo.config.yml --site example',
          'code-app:mirage': example.scripts['code-app:mirage'],
          'code-app:dev': example.scripts['code-app:dev'],
          test: 'node --test test/*.test.mjs',
        },
        devDependencies: {
          paqvilo: version,
          yaml: dependencies.yaml,
          'playwright-core': dependencies['playwright-core'],
          '@microsoft/power-apps': example.devDependencies['@microsoft/power-apps'],
        },
      },
      null,
      2,
    ) + '\n',
    { flag: 'wx' },
  );
  await fs.mkdir(path.join(target, '.paqvilo'), { recursive: true });
  await fs.writeFile(path.join(target, MARKER), JSON.stringify({ kind: 'paqvilo-example', version: 2 }) + '\n', {
    flag: 'wx',
  });
}

async function interruptedCopies(target) {
  const parent = path.dirname(target);
  const prefix = `${path.basename(target)}.partial-`;
  return (await fs.readdir(parent)).filter((name) => name.startsWith(prefix)).map((name) => path.join(parent, name));
}

function interruptedCopyNote(leftovers) {
  return leftovers.length ? ` An interrupted copy left ${leftovers.join(', ')}. It can be deleted.` : '';
}

async function reuseExistingDemo(target, existing) {
  if (!existing) return null;
  if (!existing.isDirectory() || existing.isSymbolicLink())
    throw new Error(`Demo folder must be a regular directory: ${target}`);
  let marker;
  try {
    marker = JSON.parse(await fs.readFile(path.join(target, MARKER), 'utf8'));
  } catch {
    /* not an owned demo */
  }
  if (marker?.kind === 'paqvilo-example' && marker.version === 2) {
    for (const name of ['paqvilo.config.yml', 'portal/website.yml', 'pack/pack.mjs'])
      await fs.access(path.join(target, name));
    await prepareEditorFiles(target);
    return { directory: target, created: false };
  }
  // Never replace the user's project, including an incomplete earlier copy.
  if ((await fs.readdir(target)).length) {
    const leftovers = await interruptedCopies(target);
    throw new Error(
      `Folder is not a Paqvilo demo: ${target}. Choose a new folder with --dir <path>. No files were changed.${interruptedCopyNote(leftovers)}`,
    );
  }
  return null;
}

function validateDemoOptions(values) {
  if (values.browser && !['msedge', 'chrome', 'chromium'].includes(values.browser))
    throw new Error('--browser must be msedge, chrome or chromium');
  if (
    values['debug-port'] !== undefined &&
    (!/^\d+$/.test(values['debug-port']) || Number(values['debug-port']) > 65535)
  )
    throw new Error('--debug-port must be an integer between 0 and 65535');
  if (values.scaffold && (values.browser !== undefined || values.headless || values['debug-port'] !== undefined))
    throw new Error('--scaffold cannot be combined with browser, headless or debug-port options');
}

const DEMO_HELP = `Usage: paqvilo mirage demo [options]

Copies a populated, editable sample project and opens it in the development browser.
Uses a free loopback port. Re-running keeps source edits and restores the sample dataset.
Close the browser or press Ctrl+C to stop.

  --dir <path>           Folder of the project (default: ./paqvilo-example)
  --browser <channel>    msedge, chrome or chromium
  --headless             No browser window
  --debug-port <n>       Debugger port of the launched browser
  --scaffold             Prepare the project and VS Code workspace without starting a browser
  --json                 print this help as JSON (with --help)
  --help, -h             Show this help`;

/** The demo's options. It prints no JSON result, so `--json` belongs to its help only. */
export function parseDemoOptions(args) {
  const parsed = parseOptions({ args, options: { ...DEMO_OPTIONS, json: { type: 'boolean' } } });
  if (parsed.values.json && !parsed.values.help) throw jsonHelpOnly('mirage demo');
  return parsed;
}

// Every demo start resets the data to the sample; the catalogue's bootstrap mode keeps state for `npm run dev`.
const DEMO_PRESET_ARGUMENTS = Object.freeze(['--preset', 'example-demo', '--preset-mode', 'always']);

async function runDemo() {
  const { values, positionals } = parseDemoOptions(process.argv.slice(2));
  if (positionals.length) throw new Error('demo accepts options only; use --dir <path> to choose its folder');
  if (values.help) {
    console.log(helpText(DEMO_HELP, values.json));
    return;
  }
  validateDemoOptions(values);
  const demo = await prepareDemo(values.dir);
  if (values.scaffold) {
    console.log(
      `Mirage demo ${demo.created ? 'created' : 'reused'}: ${demo.directory}\nOpen ${path.join(demo.directory, 'paqvilo-demo.code-workspace')} in VS Code.\nSelect "Demo: Mirage and browser debugger" in Run and Debug, then press F5.\nNo runtime was started. Source edits stay in the demo folder.`,
    );
    return;
  }
  console.log(`\nMirage demo ${demo.created ? 'created' : 'reused'}: ${demo.directory}
Loading 12 accounts, 24 contacts, field metadata and two notes with an attachment.
Opening the development browser. Keep this terminal running.

1. Click Sign in and choose Alex Example 01.
2. Open Web API, then Arcwell Services. Edit a field and add a related contact.
3. Compare the native list, its views and the Contacts modal.
4. Press Alt+Shift+P for Inspect and Tweaks; use /_sim/ for data and personas.
5. Edit portal/web-files/demo.css and save to see the local change.

6. Compare 14 PCF editors, Liquid components and Extended operations.
   Try a short account or contact name to check plug-in validation.

Each demo start restores the sample dataset. Source edits stay in the demo folder.
Open paqvilo-demo.code-workspace in VS Code for prepared tasks and browser debugging.
Close the browser or press Ctrl+C to stop.\n`);
  const args = [
    path.join(ROOT, 'bin/paqvilo.mjs'),
    'mirage',
    'dev',
    '--config',
    path.join(demo.directory, 'paqvilo.config.yml'),
    '--site',
    'example',
    '--portals',
    'selected',
    '--port',
    '0',
    ...DEMO_PRESET_ARGUMENTS,
  ];
  if (values.browser) args.push('--browser', values.browser);
  if (values.headless) args.push('--headless');
  if (values['debug-port']) args.push('--debug-port', values['debug-port']);
  const child = spawn(process.execPath, args, { cwd: demo.directory, ...ownedChildOptions(), windowsHide: true });
  const stopForwarding = forwardTerminationSignals(child);
  try {
    process.exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) => resolve(code ?? 1));
    });
  } finally {
    stopForwarding();
  }
}

if (isEntryPoint(import.meta.url)) {
  followLauncher();
  endOnLostReader();
  /* NOSONAR: module-level promise chain must not block evaluation */ runDemo().catch((error) => {
    const args = process.argv.slice(2);
    // Only the help has a JSON form, so only a refusal beside --help is a JSON document.
    const help = optionArguments(args).some((arg) => arg === '--help' || arg === '-h');
    if (help && jsonRequested(args)) reportCliError(error, { args });
    else console.error(printableText(`Mirage demo: ${error.message}`));
    process.exitCode = 1;
  });
}
