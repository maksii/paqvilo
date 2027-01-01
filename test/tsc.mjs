// Tests type-check through the pinned TypeScript command line and never load the compiler as a library: the
// command line is the interface every TypeScript major keeps.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const compiler = fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url));

/**
 * Runs `tsc <args>` and returns its exit status with everything it printed; a non-zero status does not throw.
 * Diagnostics are always the plain `file(line,column): error TSnnnn: message` form, whatever the terminal or
 * FORCE_COLOR says.
 */
export function tsc(args, options = {}) {
  const result = spawnSync(process.execPath, [compiler, '--pretty', 'false', ...args], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status === null) throw new Error(`tsc was ended by ${result.signal}`);
  return { status: result.status, output: result.stdout + result.stderr };
}

// The first line of a diagnostic that has a place: `file(line,column): error TSnnnn: message`.
const LOCATED = /^(\S.*?)\(\d+,\d+\): \w+ TS\d+: /;

/**
 * Runs `tsc <args> <files>` once and tells its root files apart. Returns `(file) => ({ status, output })`: `output` is
 * what tsc printed about that file, and `status` is the status of the run when it printed anything about it and 0 when
 * it printed nothing, which is what a run with that file alone returns.
 *
 * tsc names the file of every diagnostic it finds in a file, and the lines that explain a diagnostic follow it
 * indented. What it prints about no root file of the run (a declaration file, an option, a failure of the compiler
 * itself) belongs to every root file: each of them gets those lines and the status of the run.
 */
export function tscByFile(args, files, options = {}) {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const key = (file) => {
    const resolved = path.resolve(cwd, file);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const { status, output } = tsc([...args, ...files], options);
  const own = new Map(files.map((file) => [key(file), []]));
  const shared = [];
  let lines = shared;
  for (const line of output.split(/\r?\n/)) {
    if (line === '') continue;
    const located = LOCATED.exec(line);
    if (located) lines = own.get(key(located[1])) ?? shared;
    else if (!/^\s/.test(line)) lines = shared;
    lines.push(line);
  }
  // A failed run that printed nothing tells nothing about any file: none of them passed.
  if (status !== 0 && output.trim() === '') shared.push(`tsc ended with status ${status} and printed nothing`);
  return (file) => {
    const about = own.get(key(file));
    if (!about) throw new Error(`${file} is no root file of this run of tsc`);
    const printed = [...about, ...shared];
    return { status: printed.length ? status : 0, output: printed.map((line) => `${line}\n`).join('') };
  };
}
