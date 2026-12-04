// @test-kind contract: npm selects the current release on every Node line it has served, and the paqvilo command itself refuses an older Node version than it supports before it loads its own modules, and warns on a newer major version
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { MINIMUM_NODE } from '../scripts/ensure-dependencies.mjs';

const cli = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
const manifestUrl = new URL('../package.json', import.meta.url);
const OWN_MODULES = ['lense/', 'mirage/'].map((folder) => new URL(folder, manifestUrl).href);

test('the published engines range excludes no Node line a release was published for', async () => {
  const manifest = JSON.parse(await fs.readFile(manifestUrl, 'utf8'));
  // npm passes over a release whose range excludes the running Node and installs an older one without a warning.
  assert.equal(manifest.engines.node, '>=22');
});

// Runs the command as if the process were another Node version; `guarded` fails it when a toolkit module is loaded.
async function commandOn(t, version, guarded) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-node-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const preload = path.join(directory, 'other-node.mjs');
  await fs.writeFile(
    preload,
    `import { registerHooks } from 'node:module';
Object.defineProperty(process.versions, 'node', { value: '${version}' });
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (${JSON.stringify(guarded ? OWN_MODULES : [])}.some((root) => resolved.url.startsWith(root))) throw new Error('loaded ' + resolved.url);
    return resolved;
  },
});
`,
  );
  return (...args) =>
    new Promise((resolve) =>
      execFile(
        process.execPath,
        ['--import', pathToFileURL(preload).href, cli, ...args],
        { cwd: directory, encoding: 'utf8', windowsHide: true, signal: t.signal },
        (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }),
      ),
    );
}

test('an older Node version is refused with the found and the required version before toolkit modules load', async (t) => {
  const run = await commandOn(t, '24.22.1', true);
  const [text, json] = await Promise.all([run('mirage', 'demo'), run('doctor', '--setup', '--json')]);
  const message = `Paqvilo requires Node.js ${MINIMUM_NODE} or later in the 26.x line; this is Node.js 24.22.1. Install it from https://nodejs.org/en/download`;
  assert.deepEqual(text, { code: 1, stdout: '', stderr: `paqvilo: ${message}\n` });
  assert.equal(json.code, 1);
  assert.deepEqual(JSON.parse(json.stdout), {
    schemaVersion: 1,
    ok: false,
    error: { code: 'unsupported_node', message },
  });
});

test('a newer major Node version runs the command with one warning on stderr', async (t) => {
  const run = await commandOn(t, '27.0.0', false);
  const [version, json] = await Promise.all([run('--version'), run('not-a-command', '--json')]);
  const warning = `paqvilo: warning: Paqvilo supports Node.js ${MINIMUM_NODE} or later in the 26.x line; this is Node.js 27.0.0.\n`;
  assert.equal(version.code, 0);
  assert.match(version.stdout, /^\d+\.\d+\.\d+\S*\n$/);
  assert.equal(version.stderr, warning);
  assert.equal(JSON.parse(json.stdout).error.code, 'unknown_command', 'stdout holds the JSON answer alone');
  assert.equal(json.stderr, warning);
});

test('a patch or minor version is compared by number', async (t) => {
  const [older, newer] = await Promise.all([commandOn(t, '26.9.0', true), commandOn(t, '26.100.0', false)]);
  const [refused, accepted] = await Promise.all([older('--version'), newer('--version')]);
  assert.equal(refused.code, 1);
  assert.equal(accepted.code, 0);
  assert.equal(accepted.stderr, '');
});
