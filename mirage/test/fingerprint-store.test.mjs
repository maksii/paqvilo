// @test-kind contract: a fingerprint kept between processes is answered only for a tree with the stats it was hashed from, from a folder that is where its path says, and the store removes none but its own files.
// A stored digest replaces hashing every file of the toolkit in each process that starts a runtime. These tests run the
// fingerprint in one process after another on an owned tree and store, and check what each one read.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { createHash } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { settledClockEnv } from './support/file-times.mjs';
import { withProcessSlot } from './process-slots.mjs';
import { cachedImplementationSourceFingerprint, implementationSourceFingerprint } from '../lib/evidence.mjs';
import {
  fingerprintStoreFolder,
  keepsFineTimes,
  readStoredFingerprint,
  writeStoredFingerprint,
} from '../lib/fingerprint-store.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const EVIDENCE = pathToFileURL(fileURLToPath(new URL('../lib/evidence.mjs', import.meta.url))).href;
const FILES = { 'server.mjs': 'export const a = 1;', 'lib/b.mjs': 'export const b = 2;', 'lib/deep/c.txt': 'three' };

// One process: the stored fingerprint of FP_ROOT, and how many of its files were read for it. FP_EDIT names a file that
// is rewritten once the first file's bytes have been read, as another program saving while the hash runs.
const PROGRAM = `
  import fs from 'node:fs/promises';
  import fsSync from 'node:fs';
  const { FP_ROOT: root, FP_STORE: store, FP_EDIT: edit } = process.env;
  const read = fs.readFile;
  let reads = 0;
  fs.readFile = function (file, ...rest) {
    const bytes = Reflect.apply(read, this, [file, ...rest]);
    if (typeof file !== 'string' || !file.startsWith(root)) return bytes;
    reads++;
    return reads === 1 && edit ? bytes.then((value) => (fsSync.writeFileSync(edit, 'changed while hashed'), value)) : bytes;
  };
  const { cachedImplementationSourceFingerprint } = await import(process.env.FP_EVIDENCE);
  const digest = await cachedImplementationSourceFingerprint(root, { store });
  console.log(JSON.stringify({ digest, reads }));
`;

async function fixture(t, files = FILES) {
  const directory = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'fingerprint-store-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const root = path.join(directory, 'tree');
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), content);
  }
  const store = path.join(directory, 'store');
  /** A new process on the tree with the store `at`. `settled` judges the files written moments ago as an unchanged tree is. */
  const fingerprint = ({ settled = true, edit = '', at = store } = {}) =>
    withProcessSlot(
      () =>
        new Promise((resolve, reject) => {
          const env = { ...process.env, FP_ROOT: root, FP_STORE: at, FP_EVIDENCE: EVIDENCE, FP_EDIT: edit };
          execFile(
            process.execPath,
            ['--input-type=module', '-e', PROGRAM],
            { env: settled ? settledClockEnv(env) : env, encoding: 'utf8', windowsHide: true },
            (error, stdout, stderr) =>
              error
                ? reject(new Error(stderr || error.message))
                : resolve(JSON.parse(stdout.trim().split('\n').at(-1))),
          );
        }),
    );
  const entries = async () =>
    ((await fs.readdir(store).catch(() => [])) ?? []).filter((name) => name.endsWith('.json')).sort();
  return { directory, root, store, fingerprint, entries, count: Object.keys(files).length };
}

test('a later process answers the stored digest of an unchanged tree without reading it, and hashes a changed one', async (t) => {
  const { root, fingerprint, entries, count } = await fixture(t);
  const full = await implementationSourceFingerprint(root);
  assert.deepEqual(await fingerprint(), { digest: full, reads: count }, 'the first process hashes every file');
  assert.equal((await entries()).length, 1);
  assert.deepEqual(await fingerprint(), { digest: full, reads: 0 }, 'the next one compares file stats only');
  // Same size, other bytes: only the file times tell.
  await fs.writeFile(path.join(root, 'lib/b.mjs'), 'export const b = 3;');
  const edited = await implementationSourceFingerprint(root);
  assert.notEqual(edited, full);
  assert.deepEqual(await fingerprint(), { digest: edited, reads: count }, 'an edit is never answered from the store');
  assert.deepEqual(await fingerprint(), { digest: edited, reads: 0 });
  await fs.writeFile(path.join(root, 'lib/new.mjs'), 'export const added = true;');
  const added = await implementationSourceFingerprint(root);
  assert.deepEqual(await fingerprint(), { digest: added, reads: count + 1 }, 'an added file is hashed');
  await fs.rm(path.join(root, 'lib/new.mjs'));
  assert.deepEqual(await fingerprint(), { digest: edited, reads: count }, 'a removed file is not answered either');
  assert.equal((await entries()).length, 1, 'one entry per tree');
});

test('an entry that is cut short, of another shape or written for other files is hashed again and replaced', async (t) => {
  const { root, store, fingerprint, entries, count } = await fixture(t);
  const full = await implementationSourceFingerprint(root);
  await fingerprint();
  const [name] = await entries();
  const file = path.join(store, name);
  const text = await fs.readFile(file, 'utf8');
  const valid = JSON.parse(text);
  assert.deepEqual(Object.keys(valid).sort(), ['digest', 'kind', 'root', 'signature', 'version']);
  assert.equal(valid.digest, full);
  // The entry names the folders the digest leaves out: a digest of another coverage is another entry.
  assert.equal(valid.kind, 'implementation without test, test-browser, test-sdk, test-support, test-volume');
  const other = 'f'.repeat(64);
  const untrusted = {
    empty: '',
    'cut short': text.slice(0, text.length - 20),
    'not an entry': 'null',
    'a list': '[]',
    'another version': JSON.stringify({ ...valid, version: 2, digest: other }),
    'another kind': JSON.stringify({ ...valid, kind: 'source', digest: other }),
    // An entry of the time when the digest covered the unshipped test folders too.
    'another coverage rule': JSON.stringify({ ...valid, kind: 'implementation', digest: other }),
    'another tree': JSON.stringify({ ...valid, root: path.dirname(root), digest: other }),
    'other file stats': JSON.stringify({ ...valid, signature: other, digest: other }),
    'no digest': JSON.stringify({ ...valid, digest: undefined }),
    'a digest of another form': JSON.stringify({ ...valid, digest: other.toUpperCase() }),
    'a digest that is not text': JSON.stringify({ ...valid, digest: 7 }),
  };
  for (const [label, content] of Object.entries(untrusted)) {
    await fs.writeFile(file, content);
    assert.deepEqual(await fingerprint(), { digest: full, reads: count }, label);
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), valid, `${label}: replaced by the hashed entry`);
  }
  assert.deepEqual(await fingerprint(), { digest: full, reads: 0 });
});

test('a tree with a file newer than the racy window is hashed by every process and never stored', async (t) => {
  const { root, fingerprint, entries, count } = await fixture(t);
  // A file time ahead of the clock stays inside the window however long the process takes to start.
  const ahead = new Date(Date.now() + 3_600_000);
  await fs.utimes(path.join(root, 'server.mjs'), ahead, ahead);
  const full = await implementationSourceFingerprint(root);
  for (const run of ['first', 'second']) {
    assert.deepEqual(await fingerprint({ settled: false }), { digest: full, reads: count }, run);
    assert.deepEqual(await entries(), [], 'a same-tick rewrite would keep these stats');
  }
});

test('a file saved while the tree is hashed is hashed again by the next process', async (t) => {
  const { root, fingerprint, count } = await fixture(t);
  // The first file's bytes are in the hash when it changes: the stored digest belongs to the stats taken before.
  const during = await fingerprint({ edit: path.join(root, 'lib', 'b.mjs') });
  assert.equal(during.reads, count);
  const after = await implementationSourceFingerprint(root);
  assert.notEqual(during.digest, after, 'the digest of the walk holds the bytes it read');
  assert.deepEqual(await fingerprint(), { digest: after, reads: count });
  assert.deepEqual(await fingerprint(), { digest: after, reads: 0 });
});

test('processes that hash one tree at the same time leave one complete entry', async (t) => {
  const { root, fingerprint, entries, store } = await fixture(t);
  const full = await implementationSourceFingerprint(root);
  // Both find no entry and both write one.
  const results = await Promise.all([fingerprint(), fingerprint()]);
  for (const result of results) assert.equal(result.digest, full);
  assert.equal((await entries()).length, 1);
  assert.deepEqual(
    (await fs.readdir(store)).filter((name) => name.endsWith('.tmp')),
    [],
  );
  assert.deepEqual(await fingerprint(), { digest: full, reads: 0 });
});

test('readers during many writes get a whole entry or none, and no part of a write stays', async (t) => {
  const { store } = await fixture(t);
  const entry = { kind: 'implementation', root: path.join(store, 'tree'), signature: 'a'.repeat(64) };
  const digests = Array.from({ length: 48 }, (_, index) => createHash('sha256').update(String(index)).digest('hex'));
  const seen = [];
  await Promise.all(
    digests.flatMap((digest) => [
      writeStoredFingerprint(store, { ...entry, digest }),
      readStoredFingerprint(store, entry).then((value) => seen.push(value)),
    ]),
  );
  for (const value of seen) assert.ok(value === null || digests.includes(value), String(value));
  assert.ok(digests.includes(await readStoredFingerprint(store, entry)), 'a complete entry is in place');
  assert.equal(await readStoredFingerprint(store, { ...entry, signature: 'b'.repeat(64) }), null);
  const names = await fs.readdir(store);
  assert.equal(names.length, 1, names.join(', '));
  assert.match(names[0], /^[0-9a-f]{32}\.json$/);
});

test('a store that cannot be used leaves the digest as hashed', async (t) => {
  const { directory, root } = await fixture(t);
  const blocked = path.join(directory, 'file');
  await fs.writeFile(blocked, 'not a folder');
  const entry = { kind: 'implementation', root, signature: 'a'.repeat(64) };
  for (const store of [blocked, path.join(blocked, 'below')]) {
    await writeStoredFingerprint(store, { ...entry, digest: 'd'.repeat(64) });
    assert.equal(await readStoredFingerprint(store, entry), null);
    assert.equal(
      await cachedImplementationSourceFingerprint(root, { store }),
      await implementationSourceFingerprint(root),
    );
  }
  assert.equal(await fs.readFile(blocked, 'utf8'), 'not a folder');
  assert.deepEqual((await fs.readdir(directory)).sort(), ['file', 'tree']);
});

const DAY = 24 * 60 * 60 * 1000;
const link = (target, name) => fs.symlink(target, name, process.platform === 'win32' ? 'junction' : 'dir');
/** The files of a folder with their text; a folder or link in it by its kind. */
async function contents(folder) {
  const found = {};
  for (const entry of await fs.readdir(folder, { withFileTypes: true }))
    found[entry.name] = entry.isFile() ? await fs.readFile(path.join(folder, entry.name), 'utf8') : 'not a file';
  return found;
}
async function writeOld(file, content) {
  await fs.writeFile(file, content);
  const old = new Date(Date.now() - 40 * DAY);
  await fs.utimes(file, old, old);
}

test('a write removes its own entries and interrupted writes older than a month, and no other file', async (t) => {
  const { directory, store } = await fixture(t);
  const entry = (root) => ({ kind: 'implementation', root, signature: 'a'.repeat(64), digest: 'd'.repeat(64) });
  await writeStoredFingerprint(store, entry('first'));
  const [first] = await fs.readdir(store);
  assert.match(first, /^[0-9a-f]{32}\.json$/);
  const old = new Date(Date.now() - 40 * DAY);
  await fs.utimes(path.join(store, first), old, old);
  const interrupted = `${first}.4242.0b7a52a0-3c0e-4f0a-9d8e-5a1b2c3d4e5f.tmp`;
  await writeOld(path.join(store, interrupted), 'cut sh');
  // As old, and ending as the files of the store do, but not names it writes.
  const foreign = [
    'package.json',
    'state.tmp',
    'interrupted.json.1.x.tmp',
    `${'g'.repeat(32)}.json`,
    `${'a'.repeat(31)}.json`,
    `x${first}`,
    `${first}.bak`,
    `${first}.4242.tmp`,
    'notes.txt',
  ];
  for (const name of foreign) await writeOld(path.join(store, name), 'of something else');
  // Its own names that are not files: a folder, and a link to a folder with an old file.
  const folder = `${'b'.repeat(32)}.json`,
    linked = `${'c'.repeat(32)}.json`;
  await fs.mkdir(path.join(store, folder));
  await writeOld(path.join(store, folder, 'kept.json'), 'kept');
  const outside = path.join(directory, 'outside');
  await fs.mkdir(outside);
  await writeOld(path.join(outside, `${'d'.repeat(32)}.json`), 'kept');
  await link(outside, path.join(store, linked));

  await writeStoredFingerprint(store, entry('recent'));
  await writeStoredFingerprint(store, entry('second'));
  assert.equal(await readStoredFingerprint(store, entry('first')), null);
  assert.equal(await readStoredFingerprint(store, entry('recent')), 'd'.repeat(64));
  assert.equal(await readStoredFingerprint(store, entry('second')), 'd'.repeat(64));
  const left = await fs.readdir(store);
  assert.equal(left.includes(first), false, 'the expired entry');
  assert.equal(left.includes(interrupted), false, 'the expired part of a write');
  assert.deepEqual(
    left.filter((name) => !/^[0-9a-f]{32}\.json$/.test(name) || [folder, linked].includes(name)).sort(),
    [...foreign, folder, linked].sort(),
  );
  assert.deepEqual(await fs.readdir(path.join(store, folder)), ['kept.json']);
  assert.deepEqual(await fs.readdir(outside), [`${'d'.repeat(32)}.json`], 'a link is not followed');
});

test('a store folder that is a link is not used: nothing behind it is answered, written or removed', async (t) => {
  const { directory, root, store, fingerprint, entries, count } = await fixture(t);
  const full = await implementationSourceFingerprint(root);
  await fingerprint();
  const [name] = await entries();
  const valid = JSON.parse(await fs.readFile(path.join(store, name), 'utf8'));
  // The folder of something else: old files, and an entry planted there for this very tree and its file stats.
  const elsewhere = path.join(directory, 'elsewhere');
  await fs.mkdir(elsewhere);
  const planted = JSON.stringify({ ...valid, digest: 'f'.repeat(64) });
  await writeOld(path.join(elsewhere, 'package.json'), '{}');
  await writeOld(path.join(elsewhere, 'state.tmp'), 'state');
  await writeOld(path.join(elsewhere, `${'e'.repeat(32)}.json`), '{}');
  await fs.writeFile(path.join(elsewhere, name), planted);
  const before = await contents(elsewhere);
  assert.equal(Object.keys(before).length, 4);
  const linked = path.join(directory, 'linked');
  await link(elsewhere, linked);
  // The link as the store, and as a folder on the way to it.
  for (const at of [linked, path.join(linked, 'below')]) {
    assert.deepEqual(await fingerprint({ at }), { digest: full, reads: count }, 'hashed, as without a store');
    assert.equal(await readStoredFingerprint(at, valid), null);
    await writeStoredFingerprint(at, { ...valid, digest: full });
    assert.deepEqual(await contents(elsewhere), before);
  }
  // The same entry in a folder that is where its path says is answered: the store is a cache of this account's files,
  // not a proof of them (fingerprint-store.mjs says what it is trusted for).
  const own = path.join(directory, 'own');
  await fs.mkdir(own);
  await fs.writeFile(path.join(own, name), planted);
  assert.deepEqual(await fingerprint({ at: own }), { digest: 'f'.repeat(64), reads: 0 });
});

/** Resolves once a walk of file stats that ends after this call has given its caller the stats. */
function statWalk() {
  const walks = channel('paqvilo.metadata-walk');
  return new Promise((resolve) => {
    const seen = (event) => {
      if (event.stage !== 'finished') return;
      walks.unsubscribe(seen);
      setImmediate(resolve);
    };
    walks.subscribe(seen);
  });
}
/** A digest asked for now, whose bytes are read once `begin` is called; `walked` resolves when its stats are taken. */
function askedNow(root, store = null) {
  let begin;
  const walked = statWalk();
  const storeLater = new Promise((resolve) => {
    begin = () => resolve(store);
  });
  return { digest: cachedImplementationSourceFingerprint(root, { storeLater }), begin, walked };
}

test('a digest whose bytes are read later is that of the files as they were, or of no tree at all', async (t) => {
  const { root } = await fixture(t);
  const before = await implementationSourceFingerprint(root);
  const unchanged = askedNow(root);
  await unchanged.walked;
  unchanged.begin();
  assert.equal(await unchanged.digest, before);

  // A runtime module edited after the import and before the first start: the edited file was never loaded.
  const changed = askedNow(root);
  await changed.walked;
  await fs.writeFile(path.join(root, 'lib/b.mjs'), 'export const b = 30;');
  const after = await implementationSourceFingerprint(root);
  assert.notEqual(after, before);
  changed.begin();
  const answer = await changed.digest;
  assert.match(answer, /^[0-9a-f]{64}$/);
  assert.notEqual(answer, after, 'the edited files are not answered as the earlier ones');
  assert.notEqual(answer, before, 'and the earlier bytes can no longer be read');
  assert.equal(await cachedImplementationSourceFingerprint(root), after, 'the tree itself has its digest as before');
});

test('a digest whose bytes are read later comes from the store when it holds the earlier stats', async (t) => {
  const { root, store, fingerprint, count } = await fixture(t);
  const full = await implementationSourceFingerprint(root);
  assert.deepEqual(await fingerprint(), { digest: full, reads: count }, 'another process hashed and stored the tree');
  const read = fs.readFile;
  let reads = 0;
  t.mock.method(fs, 'readFile', (file, ...rest) => {
    if (String(file).startsWith(root)) reads++;
    return read(file, ...rest);
  });
  const asked = askedNow(root, store);
  await asked.walked;
  // The stored digest belongs to the stats taken at the call, whatever the tree holds when it is read.
  await fs.writeFile(path.join(root, 'lib/b.mjs'), 'export const b = 30;');
  asked.begin();
  assert.equal(await asked.digest, full);
  assert.equal(reads, 0, 'no file of the tree is read');
});

// The rule alone: a volume that keeps a fraction of a second gives every file a change time with one, so no tree of
// such a volume (every volume these tests run on) can show the other case.
test('file times of whole seconds are too coarse to keep a digest between processes', () => {
  // The modification time of every file of an installed package (1985-10-26T08:15:00Z), FAT (two seconds), HFS+ (one).
  for (const coarse of [0n, 499_162_500_000_000_000n, 1_700_000_000_000_000_000n, 1_700_000_002_000_000_000n])
    assert.equal(keepsFineTimes(coarse), false, String(coarse));
  for (const fine of [1n, 1_700_000_000_000_000_100n, 1_700_000_000_500_000_000n, 1_700_000_001_999_999_999n])
    assert.equal(keepsFineTimes(fine), true, String(fine));
});

test('the store is a folder that only this account writes, spelled as the file system does', async (t) => {
  const { directory } = await fixture(t);
  assert.equal(fingerprintStoreFolder(), fingerprintStoreFolder(), 'one answer per process');
  // Windows: local application data in the user profile. The rule reads paths only, so it is the same on every host.
  const profile = path.join(directory, 'profile'),
    local = path.join(profile, 'AppData', 'Local');
  await fs.mkdir(local, { recursive: true });
  const windows = (env) => fingerprintStoreFolder({ platform: 'win32', env, home: profile, tmpdir: directory });
  const expected = path.join(local, 'paqvilo', 'fingerprints');
  assert.equal(windows({ LOCALAPPDATA: local }), expected);
  assert.equal(windows({}), expected, 'where Windows puts it, when the variable is not set');
  assert.equal(windows({ LOCALAPPDATA: `${local}${path.sep}.${path.sep}` }), expected);
  if (process.platform === 'win32') assert.equal(windows({ LOCALAPPDATA: local.toUpperCase() }), expected);
  await assert.rejects(fs.stat(path.join(local, 'paqvilo')), { code: 'ENOENT' });
  // Outside the profile another account may write: the temporary folder itself, a folder that does not exist, the
  // profile as a whole, and a link in the profile that leads out of it.
  const shared = path.join(directory, 'shared');
  await fs.mkdir(shared);
  await link(shared, path.join(profile, 'Redirected'));
  for (const elsewhere of [
    directory,
    shared,
    path.join(directory, 'absent'),
    profile,
    path.join(profile, 'Redirected'),
  ])
    assert.equal(windows({ LOCALAPPDATA: elsewhere }), null, elsewhere);
  assert.deepEqual(await fs.readdir(shared), []);

  if (process.platform === 'win32') return;
  const own = path.join(directory, `paqvilo-${process.getuid()}`);
  assert.equal(fingerprintStoreFolder({ tmpdir: directory }), path.join(own, 'fingerprints'));
  assert.equal((await fs.stat(own)).mode & 0o777, 0o700);
  // Another account could write an entry into a folder that is open to it.
  await fs.chmod(own, 0o777);
  assert.equal(fingerprintStoreFolder({ tmpdir: directory }), null);
  await fs.rm(own, { recursive: true });
  await fs.symlink(directory, own);
  assert.equal(fingerprintStoreFolder({ tmpdir: directory }), null, 'a link is not this account’s folder');
});
