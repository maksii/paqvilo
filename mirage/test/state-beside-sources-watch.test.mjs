// @test-kind contract: Mirage's own source watcher leaves out what Mirage writes beside a state file and nothing else in that folder; no native behaviour is claimed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { stateOutputFilter } from '../lib/state-output.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { passFileEvents, passFileTimes } from './support/file-times.mjs';
import { onlySentinelReloads } from './support/source-sentinel.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const ID = '11111111-1111-4111-8111-111111111111';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// No event reports an ignored change. Each claim that a write starts no reload is proven by the edits of a watched source
// that follow it (support/source-sentinel.mjs): every one of them is read by one reload pass, alone. No wait is timed.
// The pause only paces the reads of a state that no event announces; a state that never comes is ended by the runner's
// --test-timeout.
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
  passFileTimes(root);
  return root;
}

const HOSTS = {
  'Power Pages': {
    options: (root) => ({ sourceDir: path.join(root, 'portal'), solutionRoots: [path.join(root, 'solution')] }),
    source: 'portal/Home.webpage.yml',
    edited: (round) => PAGE(`Edited ${'again '.repeat(round)}`),
    folders: ['.', 'portal'],
  },
  standalone: {
    options: (root) => ({ runtime: { kind: 'model-driven' }, solutionRoots: [path.join(root, 'solution')] }),
    source: 'solution/Entities/x_item/Entity.xml',
    edited: (round) => ENTITY(`Edited ${'again '.repeat(round)}`),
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
        const findings = async () => (await (await fetch(`${sim.url}/_sim/api/diagnostics`)).json()).diagnostics;
        const reloads = async () => (await findings()).filter((item) => /RELOAD|REFRESHED/.test(item.code)).length;
        const before = await reloads();
        let at = await sim.sourcesSettled();
        const written = (await fs.stat(stateFile)).mtimeMs;
        await sim.store.update('x_item', ID, { x_name: 'Saved' }, { admin: true });
        await sim.store.save();
        assert.notEqual((await fs.stat(stateFile)).mtimeMs, written, 'the save wrote the file');
        // The state file is in a watched root or in none: the source edited after it is reported through the same watch.
        const source = path.join(root, host.source);
        at = await onlySentinelReloads(sim, at, source, host.edited(0), 'a save starts no reload');
        assert.ok((await reloads()) > before, 'the source edit reloads');
        at = await onlySentinelReloads(sim, at, source, host.edited(1), 'the save of the reload starts no other');
        await onlySentinelReloads(sim, at, source, host.edited(2), 'nor does a late notice of that save');
        // The portal host names what each reload read.
        const read = (await findings())
          .filter((item) => item.code === 'SOURCES_RELOADED')
          .map((item) => item.changed.map((changed) => path.basename(changed)));
        if (name === 'Power Pages') assert.notEqual(read.length, 0);
        for (const files of read) assert.deepEqual(files, [path.basename(source)]);
        assert.equal(sim.store.tableRows('x_item')[0].x_name, 'Saved');
      },
    );

const PACK = (settings = '') =>
  `export default { id: 'contoso', name: 'Contoso', description: 'x', matches: () => true, presets: () => ({}), ${settings} };`;
const DATA_FILES =
  "dataFiles: [{ file: 'data.json', tables: { x_item: { path: ['records'], idColumn: 'x_itemid' } } }]";
const records = (x_name) => [{ x_itemid: ID, x_name }];
const PACK_FOLDERS = {
  'the state': { stateFile: 'pack/state.json', initial: { tables: { x_item: records('Before') } } },
  'pack DATA': { stateFile: 'state/state.json', dataFiles: DATA_FILES, simulation: { level: 'simulation' } },
};
for (const [name, host] of Object.entries(HOSTS))
  for (const [saved, { stateFile, dataFiles, ...options }] of Object.entries(PACK_FOLDERS))
    test(
      `${name}: a save of ${saved} beside the pack module is no changed pack file, an edit of a person is`,
      { timeout: SCENARIO_HANG_GUARD_MS },
      async (t) => {
        // Persistence refuses DATA files below a symbolic link (macOS /var).
        const root = await fs.realpath(await workspace(t));
        const inPack = (file) => path.join(root, 'pack', file);
        await fs.mkdir(path.join(root, 'pack'));
        await fs.writeFile(inPack('pack.mjs'), PACK(dataFiles));
        await fs.writeFile(inPack('data.json'), JSON.stringify({ records: records('Before') }));
        await passFileEvents(path.join(root, 'pack'));
        passFileTimes(root);
        const sim = await createSimulator({
          ...host.options(root),
          ...options,
          projectRoot: root,
          dataPacks: [{ module: inPack('pack.mjs') }],
          stateFile: path.join(root, stateFile),
          port: 0,
          watch: false,
        });
        ownedFixture(t).add(() => sim.close());
        const changed = async () => {
          const { diagnostics } = await (await fetch(`${sim.url}/_sim/api/diagnostics`)).json();
          return diagnostics
            .filter((item) => item.code === 'PACK_FILE_CHANGED')
            .map((item) => path.basename(item.file));
        };
        await sim.store.update('x_item', ID, { x_name: 'Saved' }, { admin: true });
        await sim.store.save();
        assert.match(await fs.readFile(dataFiles ? inPack('data.json') : path.join(root, stateFile), 'utf8'), /Saved/);
        // The helper modules are saved after it, one after the notice of the other: each notice shows that the watch of
        // the folder has passed the save, and the second that the look at the saved file has ended as well.
        for (const helper of ['helper.mjs', 'helper-2.mjs']) {
          await fs.writeFile(inPack(helper), 'export {};');
          await eventually(async () => (await changed()).includes(helper));
        }
        assert.deepEqual(await changed(), ['helper.mjs', 'helper-2.mjs']);
        await fs.writeFile(inPack('data.json'), JSON.stringify({ records: records('Edited') }));
        await eventually(async () => (await changed()).includes('data.json'));
      },
    );

const worker = `import http from 'node:http';
http
  .createServer((request, response) => {
    if (request.url === '/work') console.log('worked');
    response.end('ready');
  })
  .listen(Number(process.env.PORT), '127.0.0.1');
await (await import('node:fs/promises')).writeFile('port.txt', process.env.PORT);`;
for (const [name, host] of Object.entries(HOSTS))
  for (const logFile of [true, 'worker.log'])
    test(
      `${name}: with logFile ${logFile} among the sources, a line of a companion service starts no reload`,
      { timeout: SCENARIO_HANG_GUARD_MS },
      async (t) => {
        const root = await workspace(t);
        await fs.writeFile(path.join(root, 'worker.mjs'), worker);
        const folder = path.join(root, path.dirname(host.source));
        const companionServices = [
          { name: 'worker', command: [process.execPath, 'worker.mjs'], port: 0, readinessPath: '/', logFile },
        ];
        const sim = await createSimulator({
          ...host.options(root),
          projectRoot: root,
          stateFile: path.join(folder, 'state.json'),
          ...(name === 'standalone' ? { companionServices } : { startupProfile: { companionServices } }),
          port: 0,
          watch: true,
        });
        ownedFixture(t).add(() => sim.close());
        let at = await sim.sourcesSettled();
        const file = path.join(folder, logFile === true ? 'mirage/companions/worker.log' : logFile);
        await eventually(async () => await fs.readFile(path.join(root, 'port.txt'), 'utf8').catch(() => ''));
        const port = Number(await fs.readFile(path.join(root, 'port.txt'), 'utf8'));
        await fetch(`http://127.0.0.1:${port}/work`);
        await eventually(async () => (await fs.readFile(file, 'utf8')).includes('worked'));
        // The log is in the folder of this source: both are reported through the same watch.
        const source = path.join(root, host.source);
        at = await onlySentinelReloads(sim, at, source, host.edited(0), 'the line starts no reload');
        await onlySentinelReloads(sim, at, source, host.edited(1), 'nor does a late notice of it');
      },
    );

test('process records and logs in the state directory are output, wherever that directory is', () => {
  const stateDir = path.join(path.parse(process.cwd()).root, 'invented', 'work');
  const isOutput = stateOutputFilter({ stateDir, services: [{ logFile: 'logs/worker.log' }, { logFile: true }, {}] });
  for (const name of [
    'mirage/children/12-ab.json',
    'mirage/children/12-ab.json.tmp',
    'mirage/companions/portal/worker.log',
    'mirage/logs/startup-1.log',
    'mirage/sessions.json',
    'mirage/record-folders.json',
    'simulator/session-12.json',
    'logs/worker.log',
  ])
    assert.equal(isOutput(path.join(stateDir, name)), true, name);
  for (const name of ['logs/other.log', 'mirage/Page.webpage.yml', 'simulator/a.json', 'state.json', 'mirage'])
    assert.equal(isOutput(path.join(stateDir, name)), false, name);
  // Creating the folder of such output changes no source, although sources in it are watched.
  for (const name of ['mirage', 'simulator', 'logs'])
    assert.equal(isOutput.parentFolder('addDir', path.join(stateDir, name)), true, name);
  assert.equal(isOutput.parentFolder('addDir', path.join(stateDir, 'web-pages')), false);
  assert.equal(isOutput.parentFolder('add', path.join(stateDir, 'logs')), false);
});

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
    'implicit-grant/a1000000-0000-4000-8000-000000000001.pem',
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
