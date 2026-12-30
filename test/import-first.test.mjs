// @test-kind contract: every documented entry of the package can be the first module a program loads
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { trackModules } from '../mirage/test/module-loading.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const { exports } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
// The client files of a code app run in a page.
const entries = Object.entries(exports).filter(
  ([name, { default: file }]) => file?.endsWith('.mjs') && !name.includes('*'),
);

test('each entry loads as the first module of a process', async () => {
  assert.ok(entries.length > 6);
  await Promise.all(
    entries.map(async ([name]) => {
      const script = `await import(${JSON.stringify(name.replace('.', 'paqvilo'))}); process.exit(0);`;
      await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { cwd: root });
    }),
  );
});

test('data packs and acceptance evidence do not load the parity runner or its browser driver', async (t) => {
  const loaded = trackModules(t, '.');
  // CLI discovery loads the registry directly, before the public packs entry or the Dataverse providers.
  const registry = await import('../mirage/lib/preset-registry.mjs');
  const invalid = {
    id: 'invalid',
    name: 'Invalid',
    description: 'Invalid rollup key',
    matches: () => true,
    presets: () => ({}),
    rollups: { bad: () => 1 },
  };
  assert.throws(() => registry.validatePack(invalid), /rollups key 'bad'/);
  const packs = await import('paqvilo/mirage/packs');
  assert.equal(loaded('lib/dataverse-rollup'), false);
  const first = { id: 'first', rollups: { 'Sample.Total': () => 1 } };
  const second = { id: 'second', rollups: { 'sample.total': () => 2 } };
  assert.deepEqual(packs.validatePackExports(first), []);
  assert.throws(() => packs.validatePackExports({ id: 'invalid', rollups: { bad: {} } }), /rollups key 'bad'/);
  assert.throws(
    () => packs.collectPackExport([first, second], 'rollups'),
    /Ambiguous rollups registration for sample.total/,
  );
  await import('../mirage/lib/acceptance-evidence.mjs');
  for (const file of ['parity-suite', 'lib/browser-write-net']) assert.equal(loaded(file), false, file);
  const suite = await import('../mirage/parity-suite.mjs');
  assert.ok(loaded('parity-suite'));
  for (const name of ['DENIED_ROUTE_PATTERNS', 'assertReadOnlyPath', 'validatePlan', 'activatePackDeniedRoutes'])
    assert.equal(packs[name], suite[name], name);
});
