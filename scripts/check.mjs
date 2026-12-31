// Check first-party JavaScript without executing it, portal traffic, or extra lint dependencies.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import vm from 'node:vm';
import { execFile } from 'node:child_process';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { isEntryPoint } from '../lense/entry-point.mjs';
import { answerHelp } from './script-help.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The first-party JavaScript modules below `base`. */
export function firstPartyModules(base = root) {
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['fixtures', 'node_modules', 'test', 'test-browser'].includes(entry.name)) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(?:mjs|js)$/.test(entry.name)) files.push(file);
    }
  }
  for (const dir of ['bin', 'docker', 'lense', 'scripts', 'test', 'test-browser', 'mirage', 'examples'])
    walk(path.join(base, dir));
  return files;
}

const COMPILE_JOB = 'paqviloSyntaxCompile';
const CJS_PARAMETERS = ['exports', 'require', 'module', '__filename', '__dirname'];

/**
 * What a package.json that was read and parsed says of the .js files below it: "module", "commonjs", "none" without a
 * type, or "unknown" for a manifest Node may refuse or read another way (not an object, a name or a type that is not
 * a string, a type other than those two).
 */
function manifestType(manifest) {
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) return 'unknown';
  if (Object.hasOwn(manifest, 'name') && typeof manifest.name !== 'string') return 'unknown';
  if (!Object.hasOwn(manifest, 'type')) return 'none';
  return manifest.type === 'module' || manifest.type === 'commonjs' ? manifest.type : 'unknown';
}

/**
 * The compile thread: compiles each file the way `node --check` does, a module (.mjs, or .js in a package of type
 * "module") as a source text module and a script (.cjs, or any other .js) as a CommonJS function body, and answers
 * with the positions of the files it did not pass. It passes a file only when Node certainly would, and leaves every
 * other one to `node --check`: a file that does not compile, whatever the compiler throws; a file whose format Node
 * would find out from its text; a file with another extension; a .js file whose package.json is missing below a
 * node_modules directory, cannot be read, is not JSON or is "unknown" to manifestType. The file is taken at its real
 * path, as Node takes it.
 */
function compileFiles(files) {
  const types = new Map();
  const packageType = (dir) => {
    if (types.has(dir)) return types.get(dir);
    let type = 'unknown';
    try {
      // Node ends its search at a node_modules directory.
      if (path.basename(dir) !== 'node_modules')
        type = manifestType(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')));
    } catch (error) {
      const parent = path.dirname(dir);
      if (error?.code === 'ENOENT') type = parent === dir ? 'none' : packageType(parent);
    }
    types.set(dir, type);
    return type;
  };
  const fileType = (file) => {
    const extension = path.extname(file);
    if (extension === '.mjs') return 'module';
    if (extension === '.cjs') return 'commonjs';
    return extension === '.js' ? packageType(path.dirname(file)) : 'unknown';
  };
  const left = [];
  for (const [index, file] of files.entries()) {
    try {
      const type = fileType(fs.realpathSync(file));
      if (type === 'unknown') throw new Error('left to node --check');
      const source = fs.readFileSync(file, 'utf8');
      // eslint-disable-next-line n/no-unsupported-features/node-builtins -- A thread without it leaves every file to node --check.
      if (type === 'module') /* NOSONAR: compiled, never run */ new vm.SourceTextModule(source, { identifier: file });
      else vm.compileFunction(source, CJS_PARAMETERS, { filename: file });
    } catch {
      left.push(index);
    }
  }
  return left;
}

/** The positions in `files` that the compile thread did not pass; all of them when the thread cannot do its work. */
function notCompiled(files) {
  return new Promise((resolve) => {
    const all = () => resolve([...files.keys()]);
    let worker;
    try {
      // Source text modules are compiled through node:vm, which needs this flag; the thread alone gets it. Its stack
      // is smaller than the one `node --check` compiles on (984 KiB of the main thread; a thread keeps 192 KiB of
      // its megabyte in reserve), so a source too deeply nested for Node is not passed here.
      worker = new Worker(fileURLToPath(import.meta.url), {
        workerData: { [COMPILE_JOB]: files },
        execArgv: ['--experimental-vm-modules', '--disable-warning=ExperimentalWarning'],
        resourceLimits: { stackSizeMb: 1 },
      });
    } catch {
      return all();
    }
    let answered = false;
    worker.on('message', (left) => {
      answered = true;
      resolve(left);
    });
    worker.on('error', all);
    worker.on('exit', () => {
      if (!answered) all();
    });
  });
}

// A hang guard only: a check that never ends is reported as such, never as a syntax error.
const CHECK_HANG_GUARD_MS = 170_000;
const check = (base, file) =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--check', file],
      { encoding: 'utf8', windowsHide: true, timeout: CHECK_HANG_GUARD_MS },
      (error, _, stderr) => {
        if (!error) return resolve(null);
        let detail = stderr;
        if (error.killed) detail = `node --check did not finish within ${CHECK_HANG_GUARD_MS / 1000} s`;
        else if (typeof error.code === 'string') detail = error.message;
        resolve(`${path.relative(base, file)}: ${detail}`);
      },
    );
  });

/**
 * The syntax error report of each of `files`, in order; null for a file that passes. One thread compiles every file
 * with the compiler `node --check` uses; a file it does not pass gets its own `node --check`, on every core, which
 * decides and words the report. So a report is always Node's own, and starting a process per file is kept for the
 * files that need one.
 */
export async function syntaxErrors(files, base = root) {
  const errors = new Array(files.length).fill(null);
  const left = await notCompiled(files);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(os.availableParallelism(), left.length) }, async () => {
      while (next < left.length) {
        const index = left[next++];
        errors[index] = await check(base, files[index]);
      }
    }),
  );
  return errors;
}

const compileJob = isMainThread ? undefined : workerData?.[COMPILE_JOB];
if (compileJob) parentPort.postMessage(compileFiles(compileJob));
else if (isMainThread && isEntryPoint(import.meta.url)) {
  answerHelp(process.argv.slice(2), {
    name: 'check',
    usage: `Usage: node scripts/check.mjs   (npm run check also runs check:boundary)
Syntax-checks every first-party JavaScript module without executing it: compiles each as node --check does, and runs
node --check itself on a module that does not compile, which reports the error. Offline; writes nothing.
Takes no options; --help prints this help.`,
  });
  const files = firstPartyModules();
  const errors = await syntaxErrors(files);
  for (const error of errors) if (error) console.error(error);
  console.log(`Syntax checked ${files.length} JavaScript modules.`);
  process.exitCode = errors.some(Boolean) ? 1 : 0;
}
