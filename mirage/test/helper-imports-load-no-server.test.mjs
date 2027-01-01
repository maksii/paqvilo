// @test-kind tooling: a test helper that files import for its sources, names or listeners loads the server's modules with the first simulator it starts, not with its own import
import test from 'node:test';
import assert from 'node:assert/strict';
import { trackModules } from './module-loading.mjs';

// Helpers that start a simulator and are also imported by test files that start none.
const HELPERS = [
  './fixtures/source-site.mjs',
  './fixtures/subgrid.mjs',
  './plugin-fixture.mjs',
  './support/solution-web-api.mjs',
  './support/trace-scenario.mjs',
  './support/two-listeners.mjs',
];

test('importing a helper that can start a simulator loads no server module', async (t) => {
  const loaded = trackModules(t, '.');
  for (const helper of HELPERS) {
    await import(helper);
    assert.equal(loaded('server'), false, `${helper} loaded mirage/server.mjs`);
  }
  // The same watch sees the module when it is loaded: the public entry names createSimulator.
  await import('../api.mjs');
  assert.equal(loaded('server'), true);
});
