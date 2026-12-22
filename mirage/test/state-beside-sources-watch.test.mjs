// @test-kind contract: Mirage's own source watcher leaves out what Mirage writes beside a state file and nothing else in that folder; no native behaviour is claimed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { stateOutputFilter } from '../lib/state-output.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const ID = '11111111-1111-4111-8111-111111111111';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// No event reports an ignored change: the quiet window covers write stability, poll and debounce (standalone-watch.test.mjs).
// On a slower host a wrong reload makes the test pass weakly, never fail spuriously; the reload that follows proves the watcher.
const NO_RELOAD_WINDOW_MS = 1000;
async function eventually(check) {
  while (!(await check())) await pause(50);
}

const ENTITY = (label) =>
  `<Entity><Name>x_item</Name><EntityInfo><entity Name="x_item"><LocalizedNames><LocalizedName description="${label}" languagecode="1033"/></LocalizedNames><EntitySetName>x_items</EntitySetName><PrimaryIdAttribute>x_itemid</PrimaryIdAttribute><PrimaryNameAttribute>x_name</PrimaryNameAttribute><attributes><attribute PhysicalName="x_itemid"><Name>x_itemid</Name><Type>primarykey</Type></attribute><attribute PhysicalName="x_name"><Name>x_name</Name><Type>nvarchar</Type></attribute></attributes></entity></EntityInfo></Entity>`;
const PAGE = (title) => `adx_webpageid: home\nadx_name: ${title}\nadx_partialurl: /\nadx_isroot: true`;
const FILES = {
  'solution/Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>InventedBeside</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  'solution/Entities/x_item/Entity.xml': ENTITY('Before'),
  'portal/website.yml': 'adx_websiteid: site\nadx_name: Invented',
  'portal/Home.webpage.yml': PAGE('Home'),
};

async function workspace(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'state-beside-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), content);
  }
  return root;
}

const HOSTS = {
  'Power Pages': {
    options: (root) => ({ sourceDir: path.join(root, 'portal'), solutionRoots: [path.join(root, 'solution')] }),
    source: 'portal/Home.webpage.yml',
    edited: PAGE('Edited'),
    folders: ['.', 'portal'],
  },
  standalone: {
    options: (root) => ({ runtime: { kind: 'model-driven' }, solutionRoots: [path.join(root, 'solution')] }),
    source: 'solution/Entities/x_item/Entity.xml',
    edited: ENTITY('Edited'),
    folders: ['.', 'solution', 'solution/Entities/x_item'],
  },
};
for (const [name, host] of Object.entries(HOSTS))
  for (const folder of host.folders)
    // Hang guard only: it starts a runtime and waits for a reload.
    test(
      `${name}: with the state file in ${folder}, a source edit reloads and a save does not`,
      { timeout: SCENARIO_HANG_GUARD_MS },
      async (t) => {
        const root = await workspace(t);
        const stateFile = path.join(root, folder, 'state.json');
        const sim = await createSimulator({
          ...host.options(root),
          projectRoot: root,
          stateFile,
          initial: { tables: { x_item: [{ x_itemid: ID, x_name: 'Before' }] } },
          port: 0,
          watch: true,
        });
        ownedFixture(t).add(() => sim.close());
        // Each reload records a finding.
        const reloads = async () => {
          const { diagnostics } = await (await fetch(`${sim.url}/_sim/api/diagnostics`)).json();
          return diagnostics.filter((item) => /RELOAD|REFRESHED/.test(item.code)).length;
        };
        const before = await reloads();
        const written = (await fs.stat(stateFile)).mtimeMs;
        await sim.store.update('x_item', ID, { x_name: 'Saved' }, { admin: true });
        await sim.store.save();
        assert.notEqual((await fs.stat(stateFile)).mtimeMs, written, 'the save wrote the file');
        await pause(NO_RELOAD_WINDOW_MS);
        assert.equal(await reloads(), before, 'a save starts no reload');
        await fs.writeFile(path.join(root, host.source), host.edited);
        await eventually(async () => (await reloads()) > before);
        const after = await reloads();
        await pause(NO_RELOAD_WINDOW_MS);
        assert.equal(await reloads(), after, 'the save of the reload starts no other');
        assert.equal(sim.store.tableRows('x_item')[0].x_name, 'Saved');
      },
    );

test('only the files Mirage writes beside a state file are its output', () => {
  const folder = path.join(path.parse(process.cwd()).root, 'invented', 'work');
  const data = path.join(folder, 'pack', 'data.json');
  const isOutput = stateOutputFilter({
    stateFile: path.join(folder, 'state.json'),
    files: [data],
    storageRoots: ['files'],
  });
  const uuid = '22222222-2222-4222-8222-222222222222';
  for (const name of [
    'state.json',
    `state.json.paqvilo-${uuid}.tmp`,
    'state.json.lock',
    'state.json.records/page-1.bin',
    'state.json.pack-transaction.json',
    'cache/solution-sources.json',
    `cache/portal-sources.json.${uuid}.tmp`,
    'assets/manifest.json',
    `assets/${'a'.repeat(64)}.bin`,
    `assets/staging-${uuid}/x.bin`,
    'blobs/index.json',
    'files/objects/aa/bb',
    'evidence/latest/run.json',
    'traces/2026-01-01.ndjson',
    'azure-endpoints/keys.json',
    'connector-scripts/build/a.json',
    'mirage-vault.key',
    'dataverse-ca.pem',
    'dataverse-ca.crt',
    'session-12.json',
    'pack/data.json',
    'pack/data.json.lock',
  ])
    assert.equal(isOutput(path.join(folder, name)), true, name);
  for (const name of [
    '.',
    'state.jsonx',
    'other.json',
    'Home.webpage.yml',
    'Assets/powerpagesites.xml',
    'assets',
    'cache/Page.webpage.yml',
    'objects/a.xml',
    'index.json',
    'pack/pack.mjs',
    'web-files/state.json',
    'evidence/notes.xml',
    'files/Page.webpage.yml',
  ])
    assert.equal(isOutput(path.join(folder, name)), false, name);
  assert.equal(isOutput(path.join(folder, '..', 'blobs', 'x')), false, 'another folder');
  const own = stateOutputFilter({ stateFile: path.join(folder, 'state.json'), storageRoots: ['.'] });
  assert.equal(own(path.join(folder, 'objects', 'a')), true, 'a storage root that is the folder itself');
  assert.equal(own(path.join(folder, 'Home.webpage.yml')), false);
  assert.equal(stateOutputFilter({})(path.join(folder, 'state.json')), false, 'a runtime without a state file');
});
