// The package smoke test copies this file into the consumer. Bare imports then use that installation's ESM exports.
import assert from 'node:assert/strict';

const client = 'paqvilo/mirage/code-apps/client';
const legacyClient = 'paqvilo/mirage/lib/code-apps-client.js';
const server = 'paqvilo/mirage/server.mjs';
const config = 'paqvilo/lense/config.mjs';

export async function loadPublicApi(surfaces) {
  const modules = {};
  for (const entry of [...Object.keys(surfaces), server, config]) modules[entry] = await import(entry);
  return modules;
}

// Name-only checks and the argument tests would both accept a function replaced by a constant.
const constants = {
  dataClient: 'object',
  BROWSER_HANG_GUARD_MS: 'number',
  CHROMIUM_DISABLED_FEATURES: 'array',
  CHROMIUM_DEFAULT_DISABLED_FEATURES: 'string',
  STORAGE_CONTRACT_CASES: 'array',
  analysisRules: 'array',
  analysisCapabilities: 'array',
  DENIED_ROUTE_PATTERNS: 'array',
  PACK_EXPORTS: 'object',
};

export function assertPublicExports(modules, surfaces) {
  for (const [entry, names] of Object.entries(surfaces)) {
    for (const name of names) {
      const value = modules[entry][name];
      const expected = constants[name] ?? 'function';
      const actual = Array.isArray(value) ? 'array' : typeof value;
      assert.ok(value !== null && actual === expected, `${entry}: ${name} must be a ${expected}`);
    }
  }
  assert.deepEqual([...surfaces[legacyClient]].sort(), [...surfaces[client]].sort());
  for (const [primary, alias, names] of [
    [client, legacyClient, surfaces[client]],
    ['paqvilo/mirage', server, ['createSimulator']],
    ['paqvilo/lense', config, ['loadCatalogue']],
    ['paqvilo/mirage', 'paqvilo/mirage/packs', ['discoverPacks', 'loadPack', 'presetLibrary']],
    ['paqvilo/mirage', 'paqvilo/mirage/fixtures', ['readStateFile']],
  ])
    for (const name of names) {
      assert.ok(Object.hasOwn(modules[primary], name), `${primary} must export ${name}`);
      assert.equal(modules[alias][name], modules[primary][name], `${alias} must share ${name} with ${primary}`);
    }
}
