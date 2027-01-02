// Runs a node:test example of a guide in a folder of its own, where `paqvilo` is this checkout.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withProcessSlot } from '../../mirage/test/process-slots.mjs';
import { HIDES_CHILD_WINDOW } from './child-console.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));

/** The code blocks below a heading of any level, up to the next heading. */
export function docBlocks(file, heading) {
  const text = fs.readFileSync(path.join(root, file), 'utf8').replaceAll('\r\n', '\n');
  const start = new RegExp(`^#+ ${RegExp.escape(heading)}$`, 'm').exec(text);
  if (!start) throw new Error(`${file} has no heading "${heading}"`);
  const rest = text.slice(start.index + start[0].length);
  const blocks = [];
  for (const match of rest.matchAll(/^```\w+\n(.*?)^```$|^#+ /gms)) {
    if (match[1] === undefined) break;
    blocks.push(match[1]);
  }
  return blocks;
}

/** Makes this checkout and the packages it uses importable from `directory`, as an installation does. */
export function linkPackage(directory, packages = []) {
  fs.mkdirSync(path.join(directory, 'node_modules'), { recursive: true });
  fs.symlinkSync(root, path.join(directory, 'node_modules', 'paqvilo'), 'junction');
  for (const name of packages)
    fs.symlinkSync(
      fs.realpathSync(path.join(root, 'node_modules', name)),
      path.join(directory, 'node_modules', name),
      'junction',
    );
}

/** `{ status, output }` of `node --test <file>` in `directory`. */
export function childTest(directory, file) {
  // Inside a test process, node:test would report to the parent instead of running on its own.
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  return withProcessSlot(
    () =>
      new Promise((resolve) => {
        execFile(
          process.execPath,
          ['--test', '--test-reporter=tap', file],
          { cwd: directory, env, encoding: 'utf8', windowsHide: HIDES_CHILD_WINDOW },
          (error, stdout, stderr) => resolve({ status: error ? error.code : 0, output: stdout + stderr }),
        );
      }),
  );
}
