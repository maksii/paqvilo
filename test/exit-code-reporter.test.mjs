// @test-kind tooling: the reporter beside the readable one names how the process of a crashed test file ended
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tempDirSync } from './fixture.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const readScripts = (directory) =>
  JSON.parse(fs.readFileSync(path.join(root, directory, 'package.json'), 'utf8')).scripts;

test('a crashed test file is named with its exit code, a failed test is not', (t) => {
  const directory = tempDirSync('paqvilo-exit-codes-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const files = {
    'crash.test.mjs': 'process.exit(77);',
    'fails.test.mjs': "import test from 'node:test'; test('no', () => { throw new Error('expected'); });",
    'passes.test.mjs': "import test from 'node:test'; test('yes', () => {});",
  };
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(directory, name), text);
  const { NODE_TEST_CONTEXT: _outer, ...env } = process.env;
  for (const [folder, script] of [
    ['', 'test'],
    ['', 'test:browser'],
    ['mirage', 'test'],
    ['mirage', 'test:browser'],
  ]) {
    const reporters = readScripts(folder)
      [script].split(' ')
      .filter((word) => word.startsWith('--test-reporter'));
    const run = spawnSync(
      process.execPath,
      ['--test', ...reporters, ...Object.keys(files).map((name) => path.join(directory, name))],
      { cwd: path.join(root, folder), env, encoding: 'utf8', windowsHide: true },
    );
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stdout, /✔ yes/);
    assert.match(run.stdout, /✖ no/);
    assert.match(run.stderr, /^Test process of .*crash\.test\.mjs ended with exit code 77 after \d+ ms\.\n$/);
  }
});
