// @test-kind contract: the exports docs/public-api.md documents
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertCombinedApi, assertInstalledPublicApi, writeSolutionSources } from '../scripts/package-smoke.mjs';
import { assertPublicExports, loadPublicApi } from './public-api-contract.mjs';

const contract = JSON.parse(fs.readFileSync(new URL('./fixtures/public-api.json', import.meta.url)));
const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url)));

/** Why the exports of `modules` (by entry point) break `pinned` at package `version`; null when they do not. */
function publicApiFailure(pinned, version, modules) {
  const removed = Object.entries(pinned.surfaces).flatMap(([name, symbols]) =>
    symbols.filter((symbol) => !Object.hasOwn(modules[name], symbol)).map((symbol) => `${name}: ${symbol}`),
  );
  const major = Number(version.split('.')[0]);
  if (major !== pinned.major)
    return `test/fixtures/public-api.json pins the exports of major ${pinned.major}, and the package is ${version}. Confirm them for major ${major}: delete the names this major removes on purpose (missing now: ${removed.join(', ') || 'none'}), then set "major": ${major} in that file.`;
  return removed.length ? `Removing an export requires a major version change: ${removed.join(', ')}` : null;
}

test('stable public exports remain available until an intentional major version change', async () => {
  const modules = await loadPublicApi(contract.surfaces);
  const failure = publicApiFailure(contract, pkg.version, modules);
  assert.equal(failure, null, failure ?? undefined);
  // Patch upgrades preserve the existing deep imports as well.
  assert.equal(typeof (await import('paqvilo/mirage/server.mjs')).createSimulator, 'function');
  assert.equal(typeof (await import('paqvilo/lense/config.mjs')).loadCatalogue, 'function');
  assertPublicExports(modules, contract.surfaces);
  const alias = 'paqvilo/mirage/lib/code-apps-client.js';
  const splitClient = { ...modules, [alias]: { ...modules[alias], configure: () => {} } };
  assert.throws(() => assertPublicExports(splitClient, contract.surfaces), /must share configure/);
  const dataverse = 'paqvilo/dataverse';
  const brokenClient = { ...modules, [dataverse]: { ...modules[dataverse], connectedClient: {} } };
  assert.throws(() => assertPublicExports(brokenClient, contract.surfaces), /connectedClient must be a function/);
});

// @test-kind contract: the local Dataverse client and the app API must share a dry-run Solution's rows.
test('the public SDK verifies its organization and writes a record visible through the model-driven app', async (t) => {
  const standalone = fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-solution-'));
  t.after(() => fs.rmSync(standalone, { recursive: true, force: true }));
  writeSolutionSources(standalone);
  const entity = path.join(standalone, 'solution/Entities/x_item/Entity.xml');
  const source = fs.readFileSync(entity, 'utf8');
  await assertCombinedApi(await loadPublicApi(contract.surfaces), standalone);
  assert.equal(fs.readFileSync(entity, 'utf8'), source, 'The dry run must not update the Solution source');
});

// @test-kind tooling: CommonJS resolution alone cannot prove the installed ESM compatibility paths work.
test('installed smoke fails if the server compatibility path only resolves for require', async (t) => {
  const bootstrap = fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-import-'));
  t.after(() => fs.rmSync(bootstrap, { recursive: true, force: true }));
  const packageDir = path.join(bootstrap, 'node_modules/paqvilo');
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(path.join(bootstrap, 'package.json'), '{}');
  fs.writeFileSync(path.join(packageDir, 'entry.mjs'), 'export {};');
  const exports = {
    './*': './entry.mjs',
    './mirage/server.mjs': { require: './entry.mjs', import: './missing-server.mjs' },
  };
  fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ name: 'paqvilo', exports }));
  await assert.rejects(assertInstalledPublicApi(bootstrap), {
    code: 'ERR_MODULE_NOT_FOUND',
    message: /missing-server\.mjs/,
  });
});

test('a removed export fails in every release, and a new major has to confirm the pinned exports', () => {
  const pinned = (major) => ({ major, surfaces: { invented: ['kept', 'removed'] } });
  const all = { invented: { kept: 1, removed: 1 } },
    without = { invented: { kept: 1 } };
  for (const [major, version] of [
    [0, '0.9.9'],
    [1, '1.0.0'],
    [1, '1.0.1'],
  ]) {
    assert.equal(publicApiFailure(pinned(major), version, all), null);
    assert.match(
      publicApiFailure(pinned(major), version, without),
      /requires a major version change: invented: removed/,
    );
  }
  // A fixture still confirmed for 0.x does not pass at 1.x, and the failure says what to do.
  for (const version of ['1.0.0', '1.0.1', '1.0.0-preview.invented.1.gabc']) {
    assert.match(
      publicApiFailure(pinned(0), version, without),
      /missing now: invented: removed\), then set "major": 1/,
    );
    assert.match(publicApiFailure(pinned(0), version, all), /missing now: none\), then set "major": 1/);
  }
});
