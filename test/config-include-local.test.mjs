// @test-kind contract: Paqvilo's includeLocal option of loadCatalogue and loadProjectConfig, documented in docs/public-api.md
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadCatalogue, loadConfig, loadDevTargets } from '../lense/api.mjs';
import { loadProjectConfig } from '../mirage/api.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../mirage/testing/owned-fixture.mjs';

async function folder(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'include-local-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(directory));
  const files = {
    'paqvilo.config.yml':
      'defaults:\n  mirage:\n    port: 4100\n    runtime: { kind: dataverse-api }\n' +
      'sites:\n  demo:\n    source: ./portal\n    environments:\n      dev: { url: https://demo.example.invalid }\n',
    'paqvilo.config.local.yml': 'defaults:\n  mirage:\n    port: 4999\n    presetMode: always\n',
    'api.project.yml': 'version: 2\nextends: ./paqvilo.config.yml\nsimulation: { level: dry-run }\n',
    'own.project.yml': 'version: 2\nruntime: { kind: dataverse-api }\nport: 4200\n',
    'own.project.local.yml': 'port: 4888\n',
  };
  for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(directory, name), text);
  return directory;
}

test('includeLocal: false reads the committed files only; by default the personal files apply', async (t) => {
  const directory = await folder(t);
  const config = path.join(directory, 'paqvilo.config.yml');
  for (const [options, expected] of [
    [{}, { catalogue: 4999, own: 4888, inherited: 'always' }],
    [{ includeLocal: true }, { catalogue: 4999, own: 4888, inherited: 'always' }],
    [{ includeLocal: false }, { catalogue: 4100, own: 4200, inherited: undefined }],
  ]) {
    const catalogue = loadCatalogue({ config, ...options }, {});
    const own = await loadProjectConfig(path.join(directory, 'own.project.yml'), { checkSources: false, ...options });
    const extending = await loadProjectConfig(path.join(directory, 'api.project.yml'), {
      checkSources: false,
      ...options,
    });
    assert.deepEqual(
      { catalogue: catalogue.root.defaults.mirage.port, own: own.port, inherited: extending.presetMode },
      expected,
      JSON.stringify(options),
    );
    assert.equal(own.localFile !== undefined, options.includeLocal !== false);
  }
});

test('includeLocal takes a boolean only', async (t) => {
  const directory = await folder(t);
  const config = path.join(directory, 'paqvilo.config.yml');
  assert.throws(() => loadCatalogue({ config, includeLocal: 'false' }), /includeLocal must be true or false/);
  for (const load of [loadConfig, loadDevTargets])
    await assert.rejects(load({ config, includeLocal: false }, {}), /does not know the option 'includeLocal'/);
  await assert.rejects(
    loadProjectConfig(path.join(directory, 'own.project.yml'), { includeLocal: 0 }),
    /includeLocal must be true or false/,
  );
});
