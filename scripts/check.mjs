// Check first-party JavaScript without executing it, portal traffic, or extra lint dependencies.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { answerHelp } from './script-help.mjs';

answerHelp(process.argv.slice(2), {
  name: 'check',
  usage: `Usage: node scripts/check.mjs   (npm run check also runs check:boundary)
Syntax-checks every first-party JavaScript module with node --check, without executing it. Offline; writes nothing.
Takes no options; --help prints this help.`,
});

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['fixtures', 'node_modules', 'test', 'test-browser'].includes(entry.name)) continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (/\.(?:mjs|js)$/.test(entry.name)) files.push(file);
  }
}
for (const dir of ['bin', 'docker', 'lense', 'prism', 'scripts', 'test', 'test-browser', 'mirage', 'examples'])
  walk(path.join(root, dir));
// One `node --check` per file keeps Node's own format detection; run them on every core, report in file order.
// A hang guard only: a check that never ends is reported as such, never as a syntax error.
const CHECK_HANG_GUARD_MS = 170_000;
const check = (file) =>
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
        resolve(`${path.relative(root, file)}: ${detail}`);
      },
    );
  });
const errors = new Array(files.length);
let next = 0;
await Promise.all(
  Array.from({ length: Math.min(os.availableParallelism(), files.length) }, async () => {
    while (next < files.length) {
      const index = next++;
      errors[index] = await check(files[index]);
    }
  }),
);
const failed = errors.some(Boolean);
for (const error of errors) if (error) console.error(error);
console.log(`Syntax checked ${files.length} JavaScript modules.`);
process.exitCode = failed ? 1 : 0;
