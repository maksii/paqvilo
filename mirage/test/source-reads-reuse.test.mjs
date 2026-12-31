// @test-kind contract: a source index lists a folder once per build and a further runtime reuses unchanged source text, each with the answers and the freshness rule of a look at the disk
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PortalSourceCache } from '../lib/portal-source-cache.mjs';
import { SourceStartReads, sourceDirectoryDigest } from '../lib/solution-cache.mjs';
import { SourceChanges } from '../lib/source-changes.mjs';
import { SourceIndexCache } from '../lib/source-index-cache.mjs';
import { createSimulator } from '../server.mjs';
import { settleFileTimes } from './support/file-times.mjs';

function folderWith(t, files) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'paq-source-reads-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return root;
}

/** The calls of `name` on `object` from now on, by their first argument. */
function counted(t, object, name) {
  const original = object[name],
    targets = [];
  const mock = t.mock.method(object, name, function (target, ...rest) {
    targets.push(String(target));
    return original.call(this, target, ...rest);
  });
  return { targets, restore: () => mock.mock.restore() };
}

// Names a file system can find under another spelling, names it finds nowhere and names that are simply absent.
const CANDIDATES = [
  'page.html',
  'PAGE.HTML',
  'Page.Html',
  'page.htm',
  'page.html.',
  'page.html ',
  'page.html..',
  ' page.html',
  'mixed.case.css',
  'Mixed.Case.css',
  'sub',
  'SUB',
  'sub.html',
  'missing.js',
  'missing.customjs.js',
  'nul',
  'NUL',
  'NUL.txt',
  'con.html',
  'com1',
  'lpt9.css',
  'LONG-F~1.HTM',
  'long-f~1.htm',
  'long-file-name-of-a-page.html',
  'page.html::$DATA',
  'page.html:stream',
  'pag\u00e9.html',
  'stra\u00dfe.html',
  'STRA\u00dfE.HTML',
  'strasse.html',
  'STRASSE.HTML',
  'a*b',
  'what?.html',
  'p<ge.html',
  '.',
  '..',
  '',
];

test('a build answers every absent sidecar as a look at the disk does, whatever the spelling', (t) => {
  const plain = folderWith(t, {
    'page.html': 'page',
    'Mixed.Case.css': 'css',
    'long-file-name-of-a-page.html': 'long',
    'sub/inner.html': 'inner',
  });
  const mixed = folderWith(t, { 'page.html': 'page', 'stra\u00dfe.html': 'street', 'sub/inner.html': 'inner' });
  const folders = [
    plain,
    mixed,
    path.join(plain, 'sub'),
    path.join(plain, 'no-such-folder'),
    path.join(plain, 'page.html'),
  ];
  for (const folder of folders) {
    const pass = new SourceIndexCache().begin();
    for (const name of CANDIDATES) {
      const file = path.join(folder, name);
      // Twice: the first answer of a folder lists it, the second comes from the listing.
      for (const attempt of ['first', 'second'])
        assert.equal(pass.absent(file), !fs.existsSync(file), `${attempt} answer for ${JSON.stringify(file)}`);
    }
  }
});

test('a build lists each folder once and looks up only what the listing cannot rule out', (t) => {
  const root = folderWith(t, {
    'one/page.webpage.yml': 'a',
    'one/page.webpage.copy.html': 'b',
    'two/page.webpage.yml': 'c',
  });
  const sidecars = ['copy.html', 'custom_javascript.js', 'custom_css.css', 'summary.html'];
  const files = ['one', 'two'].flatMap((folder) =>
    sidecars.map((suffix) => path.join(root, folder, `page.webpage.${suffix}`)),
  );
  const exists = counted(t, fs, 'existsSync'),
    lists = counted(t, fs, 'readdirSync');
  const pass = new SourceIndexCache().begin();
  const answers = files.map((file) => pass.absent(file));
  exists.restore();
  lists.restore();
  assert.deepEqual(
    answers,
    files.map((file) => !fs.existsSync(file)),
  );
  assert.deepEqual(
    lists.targets.sort(),
    [path.join(root, 'one'), path.join(root, 'two')],
    'one listing for each folder',
  );
  assert.deepEqual(exists.targets, [files[0]], 'only the sidecar that the listing holds is looked up');
});

test('a listing answers for one build: the next build and a late question look at the disk', (t) => {
  const root = folderWith(t, { 'page.webpage.yml': 'a' });
  const cache = new SourceIndexCache();
  const copy = path.join(root, 'page.webpage.copy.html'),
    script = path.join(root, 'page.webpage.custom_javascript.js');
  const first = cache.begin();
  assert.equal(first.absent(copy), true);
  assert.equal(first.absent(script), true);
  fs.writeFileSync(copy, 'copy');
  assert.equal(cache.begin().absent(copy), false, 'a build that overlaps lists the folder for itself');
  first.finish();
  fs.writeFileSync(script, 'script');
  assert.equal(first.absent(script), false, 'after its end the build keeps no listing');
  const next = cache.begin();
  assert.equal(next.absent(copy), false);
  assert.equal(next.absent(script), false);
  fs.rmSync(copy);
  assert.equal(cache.begin().absent(copy), true);
});

const texts = async (cache, files) => Object.fromEntries(await cache.texts(files));

test('a runtime cache takes unchanged text from what another runtime of the process read', async (t) => {
  const root = folderWith(t, { 'a.yml': 'adx_name: A', 'b.html': '<p>B</p>', 'empty.css': '' });
  const files = ['a.yml', 'b.html', 'empty.css'].map((name) => path.join(root, name));
  const clock = settleFileTimes(t);
  const reads = counted(t, fs.promises, 'readFile');
  const first = new PortalSourceCache({ shared: true });
  const expected = { [files[0]]: 'adx_name: A', [files[1]]: '<p>B</p>', [files[2]]: '' };
  assert.deepEqual(await texts(first, files), expected);
  assert.deepEqual(first.stats, { files: 3, checked: 3, read: 3 });
  const second = new PortalSourceCache({ shared: true });
  assert.deepEqual(await texts(second, files), expected);
  assert.deepEqual(
    second.stats,
    { files: 3, checked: 3, read: 0 },
    'every file is compared with the disk, none is read',
  );
  assert.equal(reads.targets.length, 3);

  // What one cache derived from a text stays its own.
  let computed = 0;
  const derive = (cache) => cache.derive(files[0], 'adx_name: A', 'parsed', () => ({ call: ++computed }));
  assert.deepEqual(derive(first), { call: 1 });
  assert.deepEqual(derive(second), { call: 2 });
  assert.deepEqual(derive(second), { call: 2 });

  // An edit is read by every cache that asks next, and the other files are not.
  clock.restore();
  fs.writeFileSync(files[1], '<p>B, edited</p>');
  settleFileTimes(t);
  reads.targets.length = 0;
  const third = new PortalSourceCache({ shared: true });
  assert.deepEqual(await texts(third, files), { ...expected, [files[1]]: '<p>B, edited</p>' });
  assert.deepEqual(reads.targets, [files[1]]);
  assert.deepEqual(await texts(second, files), { ...expected, [files[1]]: '<p>B, edited</p>' });
  assert.deepEqual(reads.targets, [files[1]], 'the edit the third cache read is taken by the second one');
});

test('text of a file that changed too recently is read by every cache', async (t) => {
  const root = folderWith(t, { 'a.yml': 'adx_name: A' });
  const files = [path.join(root, 'a.yml')];
  const reads = counted(t, fs.promises, 'readFile');
  // The clock stands at the time of the file, however long the reads take: the file was written a moment ago, so its
  // stamp proves nothing about what is read after it.
  const stat = fs.statSync(files[0]);
  const written = Math.ceil(Math.max(stat.mtimeMs, stat.ctimeMs));
  t.mock.method(Date, 'now', () => written);
  for (let attempt = 0; attempt < 3; attempt++)
    assert.deepEqual(await texts(new PortalSourceCache({ shared: true }), files), { [files[0]]: 'adx_name: A' });
  assert.equal(reads.targets.length, 3);
});

test('a cache shares text only when it belongs to a runtime, and never a large file', async (t) => {
  const root = folderWith(t, { 'a.yml': 'adx_name: A', 'large.yml': `adx_name: ${'L'.repeat(70 * 1024)}` });
  const small = [path.join(root, 'a.yml')],
    large = [path.join(root, 'large.yml')];
  settleFileTimes(t);
  const reads = counted(t, fs.promises, 'readFile');
  const runtime = () => new PortalSourceCache({ shared: true, changes: new SourceChanges(root).reader() });
  await texts(runtime(), small);
  await texts(runtime(), small);
  assert.equal(reads.targets.length, 1, 'a cache that a runtime made shares');
  await texts(new PortalSourceCache(), small);
  // Following a watcher says nothing about sharing: only the option does.
  await texts(new PortalSourceCache({ changes: new SourceChanges(root).reader() }), small);
  assert.equal(reads.targets.length, 3, 'a cache on its own reads for itself');
  await texts(new PortalSourceCache({ shared: false, changes: new SourceChanges(root).reader() }), small);
  assert.equal(reads.targets.length, 4, 'and so does one that declines');
  const offered = new PortalSourceCache();
  await texts(offered, large);
  fs.writeFileSync(path.join(root, 'b.yml'), 'adx_name: B');
  await texts(offered, [path.join(root, 'b.yml')]);
  reads.targets.length = 0;
  await texts(runtime(), [path.join(root, 'b.yml')]);
  assert.equal(reads.targets.length, 1, 'a cache on its own offers nothing');
  await texts(runtime(), large);
  await texts(runtime(), large);
  assert.equal(reads.targets.length, 3, 'a large file is read again');
});

const tinyPortal = {
  'website.yml': 'adx_websiteid: site\nadx_name: Contoso',
  'Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
  'Home.webpage.copy.html': '<p>Home</p>',
  'webrole.yml': '- adx_webroleid: anonymous\n  adx_name: Anonymous Users\n  adx_anonymoususersrole: true',
};
const tinyState = () => ({
  version: 1,
  plugins: [],
  settings: { permissionMode: 'enforce' },
  mappings: { account: { logicalName: 'account', entitySet: 'accounts', idColumn: 'accountid' } },
  tables: { account: [] },
  permissions: [],
});
/** How often each file that `root` holds was the target, by its name; a look for a file that is not there is left out. */
const timesBelow = (root, targets) => {
  const times = {};
  for (const target of targets)
    if (path.dirname(target) === root && fs.existsSync(target))
      times[path.basename(target)] = (times[path.basename(target)] ?? 0) + 1;
  return times;
};

test('a runtime start looks at each source file once, and a further runtime reads none', async (t) => {
  const root = folderWith(t, tinyPortal);
  const once = Object.fromEntries(Object.keys(tinyPortal).map((name) => [name, 1]));
  settleFileTimes(t);
  const reads = counted(t, fs.promises, 'readFile'),
    stats = counted(t, fs.promises, 'stat');
  const start = async () => {
    const simulator = await createSimulator({ sourceDir: root, port: 0, watch: false, initial: tinyState() });
    t.after(() => simulator.close());
    return simulator;
  };
  const first = await start();
  assert.deepEqual(timesBelow(root, reads.targets), once, 'the digest and the import share one read of each file');
  assert.deepEqual(timesBelow(root, stats.targets), once, 'and one stat');
  reads.targets.length = 0;
  const second = await start();
  assert.deepEqual(timesBelow(root, reads.targets), {}, 'the runtime caches share what the first runtime read');
  for (const simulator of [first, second]) {
    const page = await fetch(simulator.url + '/');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<p>Home<\/p>/);
  }
});

test('the digest of a start takes the stat and the text its import took, and reads the rest itself', async (t) => {
  const root = folderWith(t, { 'a.yml': 'adx_name: A', 'unseen.yml': 'adx_name: U' });
  const small = path.join(root, 'a.yml'),
    marked = path.join(root, 'marked.yml'),
    odd = path.join(root, 'odd.bin'),
    unseen = path.join(root, 'unseen.yml'),
    missing = path.join(root, 'missing.yml');
  fs.writeFileSync(marked, Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('adx_name: Märked')]));
  fs.writeFileSync(odd, Buffer.from([0x61, 0xff, 0x62]));
  const calls = [];
  for (const name of ['stat', 'readFile']) {
    const original = fs.promises[name];
    t.mock.method(fs.promises, name, function (target, ...rest) {
      calls.push(
        [name, path.basename(String(target)), ...rest.filter((option) => typeof option === 'string')].join(' '),
      );
      return original.call(this, target, ...rest);
    });
  }
  const reads = new SourceStartReads();
  assert.equal(reads.open, true);
  // The import: its stat, then its text, read as text.
  const stat = await reads.stat(small);
  assert.equal(await reads.text(small), 'adx_name: A');
  assert.equal(stat.size, 11n);
  for (const file of [marked, odd]) {
    await reads.stat(file);
    await reads.text(file);
  }
  await assert.rejects(reads.stat(missing), { code: 'ENOENT' });
  assert.deepEqual(calls, [
    'stat a.yml',
    'readFile a.yml utf8',
    'stat marked.yml',
    'readFile marked.yml utf8',
    'stat odd.bin',
    'readFile odd.bin utf8',
    'stat missing.yml',
  ]);

  // The digest, after the import: the same stat and the bytes of that text, without a look at the disk.
  reads.seal();
  assert.equal(reads.open, false);
  calls.length = 0;
  assert.equal(await reads.stat(small), stat);
  assert.deepEqual(await reads.bytes(small), Buffer.from('adx_name: A'));
  assert.deepEqual(await reads.bytes(marked), fs.readFileSync(marked), 'a byte order mark is part of the text');
  assert.deepEqual(calls, []);
  // Text that may stand for other bytes, a file the import did not read and a look that failed are read from the disk.
  assert.deepEqual(await reads.bytes(odd), Buffer.from([0x61, 0xff, 0x62]));
  assert.equal((await reads.stat(unseen)).size, 11n);
  assert.equal((await reads.bytes(unseen)).toString(), 'adx_name: U');
  fs.writeFileSync(missing, 'adx_name: M');
  assert.equal((await reads.stat(missing)).size, 11n);
  assert.equal((await reads.bytes(missing)).toString(), 'adx_name: M');
  assert.deepEqual(calls, [
    'readFile odd.bin',
    'stat unseen.yml',
    'readFile unseen.yml',
    'stat missing.yml',
    'readFile missing.yml',
  ]);

  // A later import looks at the disk for itself, and so does everything once the start is over.
  fs.writeFileSync(small, 'adx_name: A, edited');
  calls.length = 0;
  assert.equal(await reads.text(small), 'adx_name: A, edited');
  assert.deepEqual(await reads.bytes(small), Buffer.from('adx_name: A'), 'the digest still gets what the import read');
  reads.end();
  assert.equal((await reads.bytes(small)).toString(), 'adx_name: A, edited');
  assert.equal((await reads.stat(small)).size, 19n);
  assert.deepEqual(calls, ['readFile a.yml utf8', 'readFile a.yml', 'stat a.yml']);
});

test('a digest and the import of one start agree on what a file held, and an edit after it is seen', async (t) => {
  const held = { 'a.yml': 'adx_name: A', 'b.html': '<p>B</p>' };
  const root = folderWith(t, held);
  const files = Object.keys(held).map((name) => path.join(root, name));
  const clock = settleFileTimes(t);
  // The digest of the same files in another folder: a look at the disk that no earlier digest of `root` answers.
  const expected = await sourceDirectoryDigest(folderWith(t, held));
  const reads = counted(t, fs.promises, 'readFile');
  const startReads = new SourceStartReads();
  const cache = new PortalSourceCache({ reads: startReads });
  const read = await texts(cache, files);
  startReads.seal();
  // An edit between the import and the digest: the digest is the one of what the import read.
  clock.restore();
  fs.writeFileSync(files[0], 'adx_name: A, edited at once');
  const digest = await sourceDirectoryDigest(root, { reads: startReads });
  startReads.end();
  assert.deepEqual(read, { [files[0]]: 'adx_name: A', [files[1]]: '<p>B</p>' });
  assert.deepEqual(reads.targets.toSorted(), files, 'one read of each file for both');
  assert.equal(digest, expected);
  // The stamp the cache kept is the one of its stat before the read: an unchanged file is not read again, an edited
  // one is, by the cache and by the next digest.
  settleFileTimes(t);
  reads.targets.length = 0;
  assert.deepEqual(await texts(cache, files), { ...read, [files[0]]: 'adx_name: A, edited at once' });
  assert.deepEqual(reads.targets, [files[0]]);
  assert.notEqual(await sourceDirectoryDigest(root), expected);
});

test('text another runtime read answers for no file that is gone or that changed', async (t) => {
  const root = folderWith(t, { 'a.yml': 'adx_name: A', 'b.yml': 'adx_name: B', 'c.yml': 'adx_name: C' });
  const [gone, edited, kept] = ['a.yml', 'b.yml', 'c.yml'].map((name) => path.join(root, name));
  const clock = settleFileTimes(t);
  await texts(new PortalSourceCache({ shared: true }), [gone, edited, kept]);
  const refused = (file) => (error) => {
    assert.equal(error.code, 'PORTAL_SOURCE_READ_FAILED');
    assert.ok(error.message.includes(file));
    return true;
  };
  fs.rmSync(gone);
  await assert.rejects(new PortalSourceCache({ shared: true }).texts([gone, kept]), refused(gone));
  // An edited file is read, so a read that fails refuses the call, whether the edit is a moment or a while old.
  clock.restore();
  fs.writeFileSync(edited, 'adx_name: B, edited');
  const readFile = fs.promises.readFile;
  const attempts = [];
  const failing = t.mock.method(fs.promises, 'readFile', (file, ...rest) => {
    attempts.push(String(file));
    return String(file) === edited
      ? Promise.reject(Object.assign(new Error('input/output error'), { code: 'EIO' }))
      : readFile.call(fs.promises, file, ...rest);
  });
  await assert.rejects(new PortalSourceCache({ shared: true }).texts([edited]), refused(edited));
  assert.deepEqual(attempts, [edited]);
  settleFileTimes(t);
  attempts.length = 0;
  await assert.rejects(new PortalSourceCache({ shared: true }).texts([edited, kept]), refused(edited));
  assert.deepEqual(attempts, [edited], 'of the files that are a while old, only the edited one is opened');
  failing.mock.restore();
  assert.deepEqual(await texts(new PortalSourceCache({ shared: true }), [edited, kept]), {
    [edited]: 'adx_name: B, edited',
    [kept]: 'adx_name: C',
  });
});
