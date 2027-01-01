// @test-kind contract: the file watcher's library, an ES module, loads on every supported Node.js: with the first watcher where Node.js can require() an ES module, and with the watcher module where it cannot
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { makeTemporaryDirectorySync, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { boundedCommand } from './helpers/bounded-command.mjs';

const watchFiles = pathToFileURL(path.resolve(import.meta.dirname, '../lense/watch-files.mjs')).href;
// Reports whether chokidar is loaded once the module is, then watches a folder with it.
const script = `
  import { registerHooks } from 'node:module';
  let loaded = false;
  registerHooks({
    load(url, context, next) {
      if (url.includes('/node_modules/chokidar/')) loaded = true;
      return next(url, context);
    },
  });
  const { chokidarWatch } = await import(${JSON.stringify(watchFiles)});
  const withModule = loaded;
  const watcher = chokidarWatch(process.argv[1], { ignoreInitial: true, depth: 0 });
  await new Promise((resolve) => watcher.once('ready', resolve));
  await watcher.close();
  console.log(JSON.stringify({ requires: String(process.features.require_module), withModule, watched: loaded }));
`;

test('chokidar loads with the first watcher, and with the watcher module where Node.js cannot require() an ES module', async (t) => {
  const folder = fs.realpathSync(makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-watch-loading-')));
  ownedFixture(t).remove(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const run = async (...options) => {
    const result = await boundedCommand(t, process.execPath, [
      ...options,
      '--input-type=module',
      '--eval',
      script,
      folder,
    ]);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(String(result.stdout));
  };
  assert.deepEqual(await run(), { requires: 'true', withModule: false, watched: true });
  // Node.js 22.0 to 22.11 are in the supported range (package.json engines) and require() no ES module. This option
  // gives the running Node.js that behaviour.
  const legacy = '--no-experimental-require-module';
  if (!process.allowedNodeEnvironmentFlags.has(legacy)) return t.skip(`this Node.js has no ${legacy}`);
  assert.deepEqual(await run(legacy), { requires: 'false', withModule: true, watched: true });
});
