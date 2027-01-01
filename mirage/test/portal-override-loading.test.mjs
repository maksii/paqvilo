// @test-kind contract: validating presets and persona overrides requires no site environment or secret resolution.
import assert from 'node:assert/strict';
import test from 'node:test';
import { trackModules } from './module-loading.mjs';

test('personas and experiments validate portal overrides without loading secret providers', async (t) => {
  const loaded = trackModules(t);
  const { validatePersonaCatalog } = await import('../lib/persona-catalog.mjs');
  const { validateExperiment } = await import('../lib/experiment-presets.mjs');
  const portalOverrides = { settings: { Title: false } };
  const contexts = [{ id: 'variant', label: 'Variant', portalOverrides }];
  const message = /Portal values require a string or null value/;
  assert.throws(() => validatePersonaCatalog({ version: 1, groups: [], personas: [], contexts }), message);
  assert.throws(() => validateExperiment({ id: 'variant', name: 'Variant', portalOverrides }), message);
  for (const name of ['secret-resolver', 'config-keys']) assert.ok(!loaded(name), 'loaded ' + name);
});
