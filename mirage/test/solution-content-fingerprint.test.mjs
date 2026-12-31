// @test-kind contract: the content fingerprint is the designed identity of a Solution load, including its side-file walk
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { writeSolutionAssetEntries } from '../lib/dataverse-solution-assets.mjs';
import { importSolutionData, applySolutionData } from '../lib/solution-data.mjs';
import { emptyState } from '../lib/data.mjs';
import { importSolutionMetadata } from '../lib/solution-metadata.mjs';
import { loadOrganizationSources } from '../lib/solution-runtime-source.mjs';
import {
  solutionContentFingerprint,
  solutionContentPath,
  solutionLayerFiles,
  solutionSideFileHashes,
} from '../lib/solution-content-fingerprint.mjs';
import { settleFileTimes } from './support/file-times.mjs';
import { SolutionFileCache } from '../lib/solution-cache.mjs';
import { scanSolutionSources } from '../lib/solution-schema.mjs';
import { bootstrapProject } from '../lib/project-config.mjs';
import { bootstrapReport, resolveReportInputs } from '../bootstrap-report.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const xml = (name) =>
  `<ImportExportXml><Entities><Entity><Name>sample_item</Name><EntityInfo><entity Name="sample_item"><attributes><attribute><LogicalName>sample_itemid</LogicalName><Type>primarykey</Type></attribute><attribute><LogicalName>${name}</LogicalName><Type>nvarchar</Type></attribute></attributes><EntitySetName>sample_items</EntitySetName></entity></EntityInfo></Entity></Entities></ImportExportXml>`;

test('legacy and source-free metadata omit an unavailable content fingerprint through JSON persistence', async () => {
  const metadata = await importSolutionData([]);
  delete metadata.contentFingerprint;
  const state = applySolutionData(emptyState(), metadata);
  assert.equal(Object.hasOwn(state.simulator.solutionData, 'contentFingerprint'), false);
  assert.deepEqual(JSON.parse(JSON.stringify(state.simulator.solutionData)), state.simulator.solutionData);
});

test('public content fingerprints survive relocation while physical cache identities remain distinct', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paq-content-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const left = path.join(root, 'original'),
    right = path.join(root, 'relocated-and-renamed');
  await fs.mkdir(path.join(left, 'Other'), { recursive: true });
  await fs.writeFile(path.join(left, 'Other', 'Customizations.xml'), xml('name'));
  await fs.cp(left, right, { recursive: true });
  const a = await importSolutionData([left]),
    b = await importSolutionData([right]);
  assert.equal(a.contentFingerprint, b.contentFingerprint);
  assert.equal(a.schema.contentFingerprint, a.contentFingerprint);
  assert.notEqual(a.fingerprint, b.fingerprint);
  assert.equal(
    (await importSolutionMetadata([left])).contentFingerprint,
    (await importSolutionMetadata([right])).contentFingerprint,
  );
  await fs.writeFile(path.join(right, 'Other', 'Customizations.xml'), xml('changed'));
  assert.notEqual(a.contentFingerprint, (await importSolutionData([right])).contentFingerprint);
});

test('content identity uses relative filenames, logical layer identities and selected order across path separators', () => {
  const layer = (dir, name, hash) => ({
    dir,
    solution: { uniqueName: name, version: '1' },
    documents: [{ file: `${dir}/Entities/item/Entity.xml`, hash }],
  });
  const a = layer('C:\\old\\solution', 'core', 'a'),
    relocated = layer('/new/solution', 'core', 'a'),
    b = layer('/other', 'patch', 'b');
  assert.equal(solutionContentFingerprint([a]), solutionContentFingerprint([relocated]));
  assert.equal(solutionContentPath(a, 'C:\\old\\solution\\Entities\\item\\Entity.xml'), 'Entities/item/Entity.xml');
  assert.equal(
    solutionContentPath({ dir: '/old/export.zip' }, '/old/export.zip!/Entities/item/Entity.xml'),
    'Entities/item/Entity.xml',
  );
  assert.equal(
    solutionContentPath({ dir: '/checkout!/source' }, '/checkout!/source/Entities/item/Entity.xml'),
    'Entities/item/Entity.xml',
  );
  assert.equal(
    solutionContentPath(
      { dir: '/checkout!/source/export.zip' },
      '/checkout!/source/export.zip!/Entities/item/Entity.xml',
    ),
    'Entities/item/Entity.xml',
  );
  assert.equal(
    solutionContentPath({ dir: '/source' }, '/source/Entities/item!/Entity.xml'),
    'Entities/item!/Entity.xml',
  );
  assert.notEqual(solutionContentFingerprint([a, b]), solutionContentFingerprint([b, a]));
  assert.notEqual(
    solutionContentFingerprint([a]),
    solutionContentFingerprint([{ ...a, solution: { uniqueName: 'renamed' } }]),
  );
  assert.notEqual(
    solutionContentFingerprint([a]),
    solutionContentFingerprint([
      { ...a, documents: [{ ...a.documents[0], file: `${a.dir}/Entities/item/Renamed.xml` }] },
    ]),
  );
  assert.notEqual(
    solutionContentFingerprint([a, b]),
    solutionContentFingerprint([a, { ...b, documents: [{ ...b.documents[0], hash: 'a' }] }]),
  );
});

test('a ZIP layer listing never inflates entries outside the requested folders and is memoised per archive stamp', async (t) => {
  // The reuse assertions below concern files written moments ago.
  settleFileTimes(t);
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'fingerprint-zip-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const archive = path.join(root, 'invented.zip'),
    msappName = 'CanvasApps/x_app_DocumentUri.msapp';
  const write = async (flow) => {
    const zip = writeSolutionAssetEntries([
      { name: 'workflows/x_flow.json', data: Buffer.from(flow) },
      { name: msappName, data: randomBytes(5 * 1024 * 1024) },
    ]);
    // Corrupt the 5 MB .msapp payload: any inflate/CRC of it fails, so a successful listing proves it was skipped.
    zip[zip.indexOf(Buffer.from(msappName)) + msappName.length + 1024] ^= 0xff;
    await fs.writeFile(archive, zip);
  };
  await write('{"v":1}');
  const layer = { type: 'zip', dir: archive };
  const first = solutionLayerFiles(layer, /^workflows$/i);
  assert.deepEqual(
    first.map((file) => [file.name, file.read().toString()]),
    [['workflows/x_flow.json', '{"v":1}']],
  );
  assert.equal(solutionLayerFiles(layer, /^workflows$/i)[0], first[0]);
  assert.deepEqual(
    solutionLayerFiles(layer).map((file) => file.name),
    ['workflows/x_flow.json'],
  );
  assert.throws(() => solutionLayerFiles(layer, /^canvasapps$/i), /CRC/);
  await write('{"v":22}');
  assert.equal(
    solutionLayerFiles(layer, /^workflows$/i)[0]
      .read()
      .toString(),
    '{"v":22}',
  );
});

test('catalogs and assignments contribute the same content identity in folders and archives', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'fingerprint-catalog-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = { type: 'directory', dir: root };
  const archive = { type: 'zip', dir: path.join(root, 'test.zip') };
  const entries = [];
  const add = async (name, text) => {
    const data = Buffer.from(text);
    entries.push({ name, data });
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), data);
    await fs.writeFile(archive.dir, writeSolutionAssetEntries(entries));
    const fingerprint = solutionContentFingerprint([folder]);
    assert.equal(solutionContentFingerprint([archive]), fingerprint);
    return fingerprint;
  };
  const before = solutionContentFingerprint([folder]);
  const catalog = await add('Catalogs/x_events/catalog.xml', '<catalog uniquename="x_events"/>');
  assert.notEqual(catalog, before);
  const assignments = await add('Assets/catalogassignments.xml', '<catalogassignments/>');
  assert.notEqual(assignments, catalog);
  assert.equal(await add('Assets/unrelated.xml', '<data/>'), assignments);
});

test('side-file hashes persist across restarts and changed, added or removed side files change the fingerprint', async (t) => {
  const settled = settleFileTimes(t);
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'fingerprint-side-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const solution = path.join(root, 'solution'),
    cacheFile = path.join(root, '.paqvilo', 'solution-cache.json'),
    script = path.join(solution, 'WebResources', 'x_', 'script.js'),
    added = path.join(solution, 'Workflows', 'x_flow.json'),
    archive = path.join(root, 'invented.zip');
  await fs.mkdir(path.join(solution, 'Other'), { recursive: true });
  await fs.mkdir(path.dirname(script), { recursive: true });
  await fs.writeFile(path.join(solution, 'Other', 'Customizations.xml'), xml('name'));
  await fs.writeFile(script, 'invented();');
  await fs.writeFile(
    archive,
    writeSolutionAssetEntries([{ name: 'workflows/x_flow.json', data: Buffer.from('{"invented":1}') }]),
  );
  const zip = { type: 'zip', dir: archive, solution: { uniqueName: 'archive' } };
  // One restart: a fresh cache object over the persisted file; the side hashes it supplies, then a save.
  const restart = async (edit = () => {}) => {
    const cache = await SolutionFileCache.open(cacheFile);
    const scan = await scanSolutionSources([solution], { cache });
    edit(cache);
    const layers = [...scan.layers, zip];
    const value = solutionContentFingerprint(layers, { cache });
    await cache.save();
    return { value, uncached: solutionContentFingerprint(layers) };
  };
  const first = await restart();
  assert.equal(first.value, first.uncached);
  assert.equal((await restart()).value, first.value);
  // A stored hash for an unchanged stamp is used as is: an unchanged side file is stat'ed, never read.
  const tampered = await restart((cache) => {
    cache.entries.get(script).hash = 'invented stored hash';
  });
  assert.notEqual(tampered.value, first.value);
  assert.equal(tampered.uncached, first.value);
  const listing = await restart((cache) => {
    cache.entries.get(archive).results['side-files@2'] = [['workflows/x_flow.json', 'invented stored hash']];
  });
  assert.notEqual(listing.value, first.value, 'An unchanged archive reuses its stored side-file listing');
  // The tampered entries were saved: restore real hashes by changing the files' stamps.
  settled.restore();
  await fs.writeFile(script, 'invented(); // edited');
  const changed = await restart();
  assert.equal(changed.value, changed.uncached);
  assert.notEqual(changed.value, first.value, 'A changed side file changes the fingerprint');
  await fs.writeFile(script, 'invented();');
  await fs.writeFile(
    archive,
    writeSolutionAssetEntries([{ name: 'workflows/x_flow.json', data: Buffer.from('{"invented":1}') }]),
  );
  const restored = await restart();
  assert.equal(restored.value, first.value);
  await fs.mkdir(path.dirname(added), { recursive: true });
  await fs.writeFile(added, '{}');
  const grown = await restart();
  assert.equal(grown.value, grown.uncached);
  assert.notEqual(grown.value, first.value, 'An added side file changes the fingerprint');
  await fs.rm(added);
  assert.equal((await restart()).value, first.value, 'A removed side file restores the fingerprint');
});

test('one Solution load walks each side folder once and computes its content fingerprint once', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'fingerprint-walk-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const solution = path.join(root, 'solution');
  await fs.mkdir(path.join(solution, 'Other'), { recursive: true });
  await fs.mkdir(path.join(solution, 'WebResources', 'x_'), { recursive: true });
  await fs.writeFile(path.join(solution, 'Other', 'Customizations.xml'), xml('name'));
  await fs.writeFile(path.join(solution, 'WebResources', 'x_', 'script.js'), 'invented();');
  const readdirSync = syncFs.readdirSync;
  const walked = [];
  t.mock.method(syncFs, 'readdirSync', (dir, options) => {
    const relative = path.relative(solution, String(dir));
    if (relative.split(path.sep)[0] === 'WebResources') walked.push(relative.split(path.sep).join('/'));
    return readdirSync(dir, options);
  });
  await loadOrganizationSources({ solutionRoots: [solution], cacheFile: path.join(root, '.paqvilo', 'solution.json') });
  assert.deepEqual(
    walked.sort(),
    ['WebResources', 'WebResources/x_'],
    'each side folder is read once per load, not once per fingerprint',
  );
});

test('a Solution load reports the metadata content fingerprint and sees a side-file edit on the next load', async (t) => {
  const settled = settleFileTimes(t);
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'fingerprint-reload-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const solution = path.join(root, 'solution'),
    script = path.join(solution, 'WebResources', 'x_', 'script.js');
  await fs.mkdir(path.join(solution, 'Other'), { recursive: true });
  await fs.mkdir(path.dirname(script), { recursive: true });
  await fs.writeFile(path.join(solution, 'Other', 'Customizations.xml'), xml('name'));
  await fs.writeFile(script, 'invented();');
  const first = await loadOrganizationSources({ solutionRoots: [solution] });
  assert.equal(first.metadata.contentFingerprint, (await importSolutionMetadata([solution])).contentFingerprint);
  settled.restore();
  await fs.writeFile(script, 'invented(); // edited');
  const second = await loadOrganizationSources({ solutionRoots: [solution] });
  assert.notEqual(second.metadata.contentFingerprint, first.metadata.contentFingerprint);
  assert.equal(second.metadata.contentFingerprint, (await importSolutionMetadata([solution])).contentFingerprint);
});

// One Solution with a side file and a portal with one page, under a fresh temporary root.
async function sideFolderLoad(t, prefix) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const solution = path.join(root, 'solution'),
    portal = path.join(root, 'portal'),
    script = path.join(solution, 'WebResources', 'x_', 'script.js');
  const files = {
    [path.join(solution, 'Other', 'Customizations.xml')]: xml('name'),
    [script]: 'invented();',
    [path.join(portal, 'website.yml')]: 'adx_name: Invented\nadx_websiteid: 6a0f0c2e-0000-4000-8000-000000000098\n',
    [path.join(portal, 'web-pages', 'home', 'Home.webpage.yml')]:
      'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: main',
    [path.join(portal, 'page-templates', 'Main.pagetemplate.yml')]: 'adx_pagetemplateid: main\nadx_webtemplateid: main',
    [path.join(portal, 'web-templates', 'Main.webtemplate.yml')]: 'adx_webtemplateid: main\nadx_name: Main',
    [path.join(portal, 'web-templates', 'Main.webtemplate.source.html')]: '<p>home</p>',
  };
  for (const [file, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, body);
  }
  return { solution, portal, script };
}

// Records each read of the WebResources side folder. The second read of one load rewrites the script first, so a
// second walk would hash different bytes than the first one did.
function observeSideWalks(t, solution, script) {
  const readdirSync = syncFs.readdirSync;
  const walked = [];
  t.mock.method(syncFs, 'readdirSync', (dir, options) => {
    const relative = path.relative(solution, String(dir)).split(path.sep).join('/');
    if (relative === 'WebResources' || relative.startsWith('WebResources/')) walked.push(relative);
    if (relative === 'WebResources' && walked.filter((name) => name === relative).length === 2)
      syncFs.writeFileSync(script, 'invented(); // edited during the load');
    return readdirSync(dir, options);
  });
  return walked;
}

test('one project bootstrap walks each side folder once and its schema, metadata and data share one fingerprint', async (t) => {
  const { solution, portal, script } = await sideFolderLoad(t, 'fingerprint-project-');
  const walked = observeSideWalks(t, solution, script);
  const project = await bootstrapProject({
    portals: [{ id: 'portal', sourceDir: portal }],
    solutionRoots: [solution],
    lcid: 1033,
  });
  const [{ metadata, solutionData }] = project.portals;
  assert.deepEqual(walked.sort(), ['WebResources', 'WebResources/x_'], 'each side folder is read once per load');
  assert.equal(solutionData.schema.contentFingerprint, solutionData.contentFingerprint);
  assert.equal(metadata.contentFingerprint, solutionData.contentFingerprint);
});

test('one bootstrap report walks each side folder once', async (t) => {
  const { solution, portal, script } = await sideFolderLoad(t, 'fingerprint-report-');
  const walked = observeSideWalks(t, solution, script);
  await bootstrapReport(await resolveReportInputs({ source: portal, 'solution-root': [solution] }), { noCache: true });
  assert.deepEqual(walked.sort(), ['WebResources', 'WebResources/x_'], 'each side folder is read once per load');
});

test('a further runtime of the process takes the side-file hashes it has, and a changed file is hashed again', async (t) => {
  // Under the real clock the files written here are too recent for any stamp to be reused.
  settleFileTimes(t);
  const root = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'fingerprint-runtimes-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const solution = path.join(root, 'solution'),
    script = path.join(solution, 'WebResources', 'x_', 'script.js'),
    archive = path.join(root, 'invented.zip');
  await fs.mkdir(path.dirname(script), { recursive: true });
  await fs.writeFile(script, 'invented();');
  await fs.writeFile(
    archive,
    writeSolutionAssetEntries([{ name: 'workflows/x_flow.json', data: Buffer.from('{"invented":1}') }]),
  );
  const layers = [
    { type: 'directory', dir: solution, solution: { uniqueName: 'folder' } },
    { type: 'zip', dir: archive, solution: { uniqueName: 'archive' } },
  ];
  // Every read of a side file or an archive opens it; a stamp comparison does not.
  const opened = [];
  const openSync = syncFs.openSync;
  t.mock.method(syncFs, 'openSync', (file, ...rest) => {
    opened.push(path.basename(String(file)));
    return openSync(file, ...rest);
  });
  // Each runtime scans with a cache of its own, which knows nothing when the project keeps none.
  const runtime = () => {
    const cache = new SolutionFileCache();
    return { cache, hashes: solutionSideFileHashes(layers, cache) };
  };
  const sha256 = (value) => createHash('sha256').update(value).digest('hex');
  const first = runtime();
  assert.deepEqual(opened.splice(0).sort(), ['invented.zip', 'script.js']);
  assert.deepEqual(first.hashes.get(solution), [['WebResources/x_/script.js', sha256('invented();')]]);
  assert.deepEqual(first.hashes.get(archive), [['workflows/x_flow.json', sha256('{"invented":1}')]]);
  const second = runtime();
  assert.deepEqual(opened, [], 'the second runtime reads no side file the process has hashed');
  assert.deepEqual(second.hashes, first.hashes);
  // Its cache holds them as if it had hashed them, for the next start to load.
  assert.equal(second.cache.entries.get(script).hash, sha256('invented();'));
  assert.deepEqual(second.cache.entries.get(archive).results['side-files@2'], first.hashes.get(archive));
  assert.deepEqual(solutionSideFileHashes(layers), first.hashes, 'as without a cache');
  assert.deepEqual(opened, []);
  // Another size: a stamp that differs whatever the resolution of the file times.
  await fs.writeFile(script, 'invented(); // edited');
  const third = runtime();
  assert.deepEqual(opened.splice(0), ['script.js'], 'only the changed file is read');
  assert.deepEqual(third.hashes.get(solution), [['WebResources/x_/script.js', sha256('invented(); // edited')]]);
  assert.deepEqual(third.hashes.get(archive), first.hashes.get(archive));
  assert.deepEqual(runtime().hashes, third.hashes);
  assert.deepEqual(opened, []);
});
