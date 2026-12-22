// @test-kind contract: Paqvilo local configuration, administration, storage or runtime behavior
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runStorageContract } from '../testing.mjs';
import { ProviderError, assertProvider } from '../lib/storage-provider.mjs';
import { createLocalDiskStorage } from '../lib/storage-local-disk.mjs';
import { createMemoryStorage } from '../lib/storage-memory.mjs';
import { fixedClock } from '../lib/runtime-clock.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { HOLDS_ON_WINDOWS, holdFile, withoutWaits } from './support/held-file.mjs';

async function localDisk(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'storage-local-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const storage = createLocalDiskStorage({ root: path.join(root, 'blobs') });
  ownedFixture(t).add(() => storage.close());
  return storage;
}

runStorageContract(test, localDisk, { label: 'local-disk' });
// The in-memory provider (lib/storage-memory.mjs), the default for runtimes without a state directory, on wall time and on a far clock.
runStorageContract(
  test,
  (t) => {
    const storage = assertProvider(createMemoryStorage());
    ownedFixture(t).add(() => storage.close());
    return storage;
  },
  { label: 'memory' },
);

// A provider on a fixed clock far from wall time: the contract's SAS expiries come from the same clock.
const farClock = fixedClock(Date.parse('2030-01-01T00:00:00.000Z'));
runStorageContract(
  test,
  async (t) => {
    const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'storage-local-'));
    ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
    const storage = createLocalDiskStorage({ root: path.join(root, 'blobs'), clock: farClock.now });
    ownedFixture(t).add(() => storage.close());
    return storage;
  },
  { label: 'local-disk fixed clock', clock: farClock },
);
runStorageContract(test, () => createMemoryStorage({ clock: farClock }), {
  label: 'memory fixed clock',
  clock: farClock,
});

test('local-disk keeps bytes content-addressed, survives reopen and compacts orphans', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'storage-local-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const blobs = path.join(root, 'blobs');
  const first = createLocalDiskStorage({ root: blobs });
  // Closed explicitly below; also owned so a failed assertion cannot leave it open while the root is removed.
  ownedFixture(t).add(() => first.close());
  const a = await first.put('x/one', Buffer.from('same'));
  const b = await first.put('x/two', Buffer.from('same'));
  assert.equal(a.sha256, b.sha256);
  assert.deepEqual(await fs.readdir(path.join(blobs, 'objects')), [a.sha256]);
  const index = JSON.parse(await fs.readFile(path.join(blobs, 'index.json'), 'utf8'));
  assert.deepEqual(Object.keys(index.entries).sort(), ['x/one', 'x/two']);
  await first.close();

  const second = createLocalDiskStorage({ root: blobs });
  ownedFixture(t).add(() => second.close());
  assert.equal((await second.head('x/one')).etag, a.etag);
  await fs.writeFile(path.join(blobs, 'objects', 'f'.repeat(64)), 'orphan');
  await fs.writeFile(path.join(blobs, 'tmp', 'put-abandoned'), 'partial');
  assert.deepEqual(await second.compact(), { removed: 1, bytes: 6 });
  assert.deepEqual(await fs.readdir(path.join(blobs, 'tmp')), []);
  assert.equal(await second.delete('x/one'), true);
  assert.deepEqual(
    await fs.readdir(path.join(blobs, 'objects')),
    [a.sha256],
    'shared object stays while x/two references it',
  );
  assert.equal(await second.delete('x/two'), true);
  assert.deepEqual(await fs.readdir(path.join(blobs, 'objects')), []);
});

test('local-disk paths never leave the root and SAS uses a configurable base URL', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'storage-local-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const storage = createLocalDiskStorage({
    root,
    ids: () => '/../../../escape',
    sasBaseUrl: 'http://127.0.0.1:5000/_sas/blobs/',
  });
  ownedFixture(t).add(() => storage.close());
  await assert.rejects(
    storage.put('x/key', Buffer.from('x')),
    (e) => e instanceof ProviderError && e.code === 'InvalidKey',
  );
  await assert.rejects(storage.put('../x', Buffer.from('x')), (e) => e.code === 'InvalidKey');
  const url = await storage.sas('x/key', { permission: 'rw' });
  assert.match(url, /^http:\/\/127\.0\.0\.1:5000\/_sas\/blobs\/x\/key\?se=/);
  assert.equal(storage.verifySas(url, { permission: 'w' }).key, 'x/key');
});

test('local-disk enforces maxBytes as TooLarge without publishing a partial object', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'storage-local-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const storage = createLocalDiskStorage({ root, maxBytes: 4 });
  ownedFixture(t).add(() => storage.close());
  await assert.rejects(
    storage.put('x/big', Buffer.from('12345')),
    (e) => e.code === 'TooLarge' && e.status === 413 && e.provider === 'local',
  );
  assert.equal(await storage.head('x/big'), null);
  assert.deepEqual(await fs.readdir(path.join(root, 'tmp')), []);
});

async function storedObject(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'storage-local-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const open = () => {
    const storage = createLocalDiskStorage({ root });
    ownedFixture(t).add(() => storage.close());
    return storage;
  };
  const storage = open();
  const one = await storage.put('x/one', Buffer.from('one'));
  return { root, open, storage, one, index: path.join(root, 'index.json') };
}
const text = async ({ body }) => Buffer.concat(await Array.fromAsync(body)).toString();

test('local-disk writes wait for a program that has the index open for a moment', HOLDS_ON_WINDOWS, async (t) => {
  const { open, storage, index } = await storedObject(t);
  const uploading = holdFile(t, index);
  await storage.put('x/two', Buffer.from('two'));
  assert.equal(uploading.refusals, 2);
  assert.equal(await storage.delete('x/one'), true);
  await storage.close();
  const { items } = await open().list();
  assert.deepEqual(
    items.map((item) => item.key),
    ['x/two'],
  );
});

test('a local-disk write that cannot be saved leaves the stored objects as they were, now and after a restart', async (t) => {
  const { root, open, storage, one, index } = await storedObject(t);
  withoutWaits(t);
  const held = holdFile(t, index, { times: Infinity });
  await assert.rejects(storage.put('x/two', Buffer.from('two')), { code: 'EPERM' });
  await assert.rejects(storage.put('x/one', Buffer.from('changed')), { code: 'EPERM' });
  await assert.rejects(storage.delete('x/one'), { code: 'EPERM' });
  assert.ok(held.refusals < 100, 'every other write waits behind this one, so the wait is bounded');
  const unchanged = async (provider) => {
    assert.equal(await provider.head('x/two'), null);
    assert.deepEqual(await provider.head('x/one'), one);
    assert.equal(await text(await provider.get('x/one')), 'one');
  };
  await unchanged(storage);
  assert.deepEqual(await fs.readdir(path.join(root, 'objects')), [one.sha256]);
  assert.deepEqual(await fs.readdir(path.join(root, 'tmp')), []);
  await storage.close();
  await unchanged(open());
});

test('a local-disk block that cannot be staged leaves no temporary file', async (t) => {
  const { root, storage } = await storedObject(t);
  withoutWaits(t);
  await storage.put('x/blocks', Buffer.from('first'), { blockId: 'a' });
  const [key] = await fs.readdir(path.join(root, 'staging')),
    [block] = await fs.readdir(path.join(root, 'staging', key));
  holdFile(t, path.join(root, 'staging', key, block), { times: Infinity });
  await assert.rejects(storage.put('x/blocks', Buffer.from('again'), { blockId: 'a' }), { code: 'EPERM' });
  assert.deepEqual(await fs.readdir(path.join(root, 'tmp')), []);
});
