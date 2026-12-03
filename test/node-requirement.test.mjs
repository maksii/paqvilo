// @test-kind contract: npm selects the current release on every Node line it has served, and the paqvilo command itself refuses a Node version it does not support, before it loads its own modules
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';

const cli = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
const OWN_MODULES = ['../lense/', '../mirage/'].map((folder) => new URL(folder, import.meta.url).href);

test('the published engines range excludes no Node line a release was published for', async () => {
  const manifest = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
  // npm passes over a release whose range excludes the running Node and installs an older one without a warning.
  assert.equal(manifest.engines.node, '>=22');
});

test('an unsupported Node version is refused with the found and the required version before toolkit modules load', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-node-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const preload = path.join(directory, 'other-node.mjs');
  await fs.writeFile(
    preload,
    `import { registerHooks } from 'node:module';
Object.defineProperty(process.versions, 'node', { value: '24.22.1' });
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (${JSON.stringify(OWN_MODULES)}.some((root) => resolved.url.startsWith(root))) throw new Error('loaded ' + resolved.url);
    return resolved;
  },
});
`,
  );
  const run = (...args) =>
    new Promise((resolve) =>
      execFile(
        process.execPath,
        ['--import', pathToFileURL(preload).href, cli, ...args],
        { cwd: directory, encoding: 'utf8', windowsHide: true, signal: t.signal },
        (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }),
      ),
    );
  const [text, json] = await Promise.all([run('mirage', 'demo'), run('doctor', '--setup', '--json')]);
  const message =
    'Paqvilo requires Node.js 26.13.1 or later in the 26.x line; this is Node.js 24.22.1. Install it from https://nodejs.org/en/download';
  assert.deepEqual(text, { code: 1, stdout: '', stderr: `paqvilo: ${message}\n` });
  assert.equal(json.code, 1);
  assert.deepEqual(JSON.parse(json.stdout), {
    schemaVersion: 1,
    ok: false,
    error: { code: 'unsupported_node', message },
  });
});
