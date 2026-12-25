// @test-kind contract: the saved state of a source profile is found again however a Windows path is spelled.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { catalogueStateFile, sourceBinding } from '../mirage/lib/source-state.mjs';

function selection(t) {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'paqvilo-Binding-')));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const checkout = path.join(folder, 'Portal Repo');
  fs.mkdirSync(checkout);
  const configFile = path.join(folder, 'paqvilo.config.yml');
  fs.writeFileSync(configFile, '');
  const stateDir = path.join(folder, '.paqvilo');
  const as = (spell) => ({
    configFile: spell(configFile),
    stateDir,
    siteName: 'portal',
    envName: 'dev',
    origin: 'https://portal.example.invalid',
    sourceDir: checkout,
    sourceSelection: { name: 'work', portal: { root: checkout, branch: 'main' } },
    mirageConfig: {},
  });
  return { stateDir, as };
}
const exact = (file) => file;
const lower = (file) => file.toLowerCase();
// The name earlier versions gave the folder: the paths hashed as written. Saved state depends on it.
const written = (cfg) =>
  createHash('sha256')
    .update(
      JSON.stringify([
        cfg.configFile,
        cfg.siteName,
        cfg.envName,
        'power-pages',
        cfg.origin,
        'work',
        [[cfg.sourceDir, 'main'], null, null],
        cfg.sourceDir,
        'derived',
        [],
        undefined,
      ]),
    )
    .digest('hex')
    .slice(0, 24);

test('the binding of paths spelled as the disk has them keeps the name of saved state', (t) => {
  const { as } = selection(t);
  assert.equal(sourceBinding(as(exact)), written(as(exact)));
});

test(
  'another letter case of the catalogue path gives the same binding and state file',
  { skip: process.platform === 'win32' ? false : 'Windows paths ignore letter case' },
  (t) => {
    const { stateDir, as } = selection(t);
    const root = path.join(stateDir, 'simulator');
    assert.equal(sourceBinding(as(lower)), sourceBinding(as(exact)));
    assert.equal(catalogueStateFile(root, as(lower)), catalogueStateFile(root, as(exact)));
  },
);

test('state saved under the written spelling of a path is still used', (t) => {
  const { stateDir, as } = selection(t);
  const saved = path.join(stateDir, 'simulator', 'portal', 'sources', written(as(lower)));
  fs.mkdirSync(saved, { recursive: true });
  assert.equal(sourceBinding(as(lower)), written(as(lower)));
  assert.equal(catalogueStateFile(path.join(stateDir, 'simulator'), as(lower)), path.join(saved, 'state.json'));
});
