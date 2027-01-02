// @test-kind contract: the local disk provider answers what it has on disk: a write or delete that failed changed nothing (mirage/docs/storage-providers.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLocalDiskStorage } from '../lib/storage-local-disk.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const noSpace = () => Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
const isIndex = (file) => path.basename(file).startsWith('index-');

/** Fails the next writes of index.json at one step; `restore()` ends it. */
function failIndex(t, at) {
  const open = fs.open,
    rename = fs.rename;
  const handles = t.mock.method(fs, 'open', async (file, ...rest) => {
    if (at === 'open' && isIndex(file)) throw noSpace();
    const handle = await open(file, ...rest);
    if (!isIndex(file)) return handle;
    const fail = async () => {
      throw noSpace();
    };
    if (at === 'write') handle.writeFile = fail;
    if (at === 'sync') handle.sync = fail;
    return handle;
  });
  const renames = t.mock.method(fs, 'rename', async (from, to) => {
    if (at === 'rename' && isIndex(from)) throw noSpace();
    return rename(from, to);
  });
  return {
    restore() {
      handles.mock.restore();
      renames.mock.restore();
    },
  };
}
/** Counts the writes of index.json. */
function indexWrites(t) {
  const rename = fs.rename;
  const mock = t.mock.method(fs, 'rename', (from, to) => rename(from, to));
  return () => mock.mock.calls.filter(({ arguments: [from] }) => isIndex(from)).length;
}

async function disk(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'storage-faults-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'blobs');
  const open = () => {
    const provider = createLocalDiskStorage({ root });
    ownedFixture(t).add(() => provider.close());
    return provider;
  };
  const files = async (name) => fs.readdir(path.join(root, name));
  return { root, open, files, provider: open() };
}
async function read(provider, key) {
  if (!(await provider.head(key))) return null;
  const chunks = [];
  for await (const chunk of (await provider.get(key)).body) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}
const text = (value) => Buffer.from(value);

for (const at of ['open', 'write', 'sync', 'rename'])
  test(`a write or delete whose index fails at ${at} changes no key, before and after a restart`, async (t) => {
    const { provider, open, files } = await disk(t);
    const { etag } = await provider.put('x/old', text('old'));
    await provider.put('x/shared', text('old'));
    await provider.put('x/other', text('other'));
    const failing = failIndex(t, at);
    await assert.rejects(provider.put('x/old', text('replaced')), { code: 'ENOSPC' });
    await assert.rejects(provider.put('x/new', text('new')), { code: 'ENOSPC' });
    await assert.rejects(provider.put('x/copy', text('old')), { code: 'ENOSPC' });
    await assert.rejects(provider.delete('x/other'), { code: 'ENOSPC' });
    await assert.rejects(
      provider.putMany([
        { key: 'x/other', body: text('batch') },
        { key: 'x/batch', body: text('batch two') },
      ]),
      { code: 'ENOSPC' },
    );
    await assert.rejects(provider.deleteMany([{ key: 'x/old' }, { key: 'x/other' }]), { code: 'ENOSPC' });
    failing.restore();

    const expected = { 'x/old': 'old', 'x/shared': 'old', 'x/other': 'other', 'x/new': null, 'x/copy': null };
    const check = async (current) => {
      for (const [key, value] of Object.entries(expected)) assert.equal(await read(current, key), value, key);
      assert.equal(await current.head('x/batch'), null);
      assert.equal((await current.head('x/old')).etag, etag);
    };
    await check(provider);
    assert.equal((await files('objects')).length, 2, 'no object of a failed write stays');
    assert.deepEqual(await files('tmp'), []);
    // A later write that succeeds saves the index: it must not bring back what failed.
    await provider.put('x/later', text('later'));
    await check(provider);
    await provider.close();
    const reopened = open();
    await check(reopened);
    assert.equal(await read(reopened, 'x/later'), 'later');
  });

test('a batch is stored with one write of the index, and all of it or nothing', async (t) => {
  const { provider, open, files } = await disk(t);
  await provider.put('x/0', text('first'));
  const writes = indexWrites(t);
  const objects = Array.from({ length: 300 }, (_, index) => ({ key: `x/${index}`, body: text(`body ${index % 200}`) }));
  const stored = await provider.putMany(objects);
  assert.equal(writes(), 3, '128 objects per write');
  assert.deepEqual(
    stored.map(({ key, size }) => [key, size]),
    objects.map(({ key, body }) => [key, body.length]),
  );
  assert.equal((await files('objects')).length, 200);
  // A key given twice keeps its last body, and the first one leaves no object.
  await provider.putMany([
    { key: 'x/twice', body: text('one') },
    { key: 'x/twice', body: text('two') },
  ]);
  assert.equal(await read(provider, 'x/twice'), 'two');
  assert.equal((await files('objects')).length, 201);

  const failing = function* () {
    yield { key: 'x/1', body: text('not stored') };
    yield { key: 'x/failing', body: text('not stored either') };
    throw new Error('source failed');
  };
  await assert.rejects(provider.putMany(failing()), /source failed/);
  await assert.rejects(
    provider.putMany([
      { key: 'x/1', body: text('not stored') },
      { key: 'x/2', body: text('x'), options: { ifNoneMatch: '*' } },
    ]),
    { code: 'Conflict' },
  );
  assert.equal(await read(provider, 'x/1'), 'body 1');
  assert.equal(await provider.head('x/failing'), null);
  assert.equal((await files('objects')).length, 201);
  assert.deepEqual(await files('tmp'), []);
  await provider.close();
  assert.equal(await read(open(), 'x/299'), 'body 99');
});

test('a batch ends at 32 MiB of bodies, which it holds in memory', async (t) => {
  const { provider } = await disk(t);
  const writes = indexWrites(t);
  const body = (index) => Buffer.alloc(16 * 1024 * 1024, index + 1);
  let taken = 0;
  const seen = [];
  const objects = function* () {
    for (; taken < 5; taken += 1) {
      seen.push(writes());
      yield { key: `x/${taken}`, body: body(taken) };
    }
  };
  await provider.putMany(objects());
  assert.deepEqual(seen, [0, 0, 1, 1, 2]);
  assert.equal(writes(), 3);
  assert.deepEqual((await provider.list('x/')).items.length, 5);
});

test('compact removes only what this provider wrote', async (t) => {
  const { provider, root } = await disk(t);
  await provider.put('x/kept', text('kept'));
  // The root of a storage named "tmp" or "objects" is one of these folders.
  for (const name of ['tmp/index.json', 'objects/index.json']) await fs.writeFile(path.join(root, name), '{}');
  const own = ['index-backup.json', 'put-notes.txt', `put-${randomUUID()}.txt`];
  for (const name of own) await fs.writeFile(path.join(root, 'tmp', name), 'of a person');
  for (const name of [`put-${randomUUID()}`, `index-${randomUUID()}.json`])
    await fs.writeFile(path.join(root, 'tmp', name), 'partial');
  await fs.writeFile(path.join(root, 'objects', 'a'.repeat(64)), 'stray');
  assert.deepEqual(await provider.compact(), { removed: 1, bytes: 5 });
  assert.deepEqual((await fs.readdir(path.join(root, 'tmp'))).toSorted(), ['index.json', ...own].toSorted());
  assert.equal(await fs.readFile(path.join(root, 'objects', 'index.json'), 'utf8'), '{}');
  assert.equal(await read(provider, 'x/kept'), 'kept');
});

test('deleting many keys writes the index once and keeps what changed since it was listed', async (t) => {
  const { provider, files } = await disk(t);
  await provider.putMany(
    Array.from({ length: 20 }, (_, index) => ({ key: `x/${index}`, body: text(`body ${index}`) })),
  );
  const listed = (await provider.list('x/')).items;
  await provider.put('x/3', text('put again'));
  const writes = indexWrites(t);
  const deleted = await provider.deleteMany([
    ...listed.map(({ key, etag }) => ({ key, ifMatch: etag })),
    { key: 'x/unknown', ifMatch: '*' },
  ]);
  assert.equal(writes(), 1);
  assert.equal(deleted.length, 19);
  assert.equal(await read(provider, 'x/3'), 'put again');
  assert.equal((await files('objects')).length, 1);
  assert.deepEqual(await provider.deleteMany([{ key: 'x/3', ifMatch: '"other"' }]), []);
  assert.equal(writes(), 1, 'nothing to delete writes nothing');
});

test('a staged block that cannot be kept leaves no temporary file', async (t) => {
  const { provider, files } = await disk(t);
  await provider.head('x/any');
  const mkdir = t.mock.method(fs, 'mkdir', async () => {
    throw noSpace();
  });
  await assert.rejects(provider.put('x/blocks', text('block'), { blockId: 'one' }), { code: 'ENOSPC' });
  mkdir.mock.restore();
  assert.deepEqual(await files('tmp'), []);
  await assert.rejects(provider.commit('x/blocks', ['one']), { code: 'NotFound' });
});

for (const step of ['open', 'lstat'])
  test(`a read answers for the object as it is when another call changes it before the file's ${step}`, async (t) => {
    const { provider } = await disk(t);
    /** Runs `change` once, right before the read takes that step on an object's file. */
    const before = (change) => {
      const original = fs[step];
      const mock = t.mock.method(fs, step, async (file, ...rest) => {
        if (!String(file).includes(`${path.sep}objects${path.sep}`)) return original(file, ...rest);
        mock.mock.restore();
        await change();
        return original(file, ...rest);
      });
    };
    await provider.put('x/gone', text('gone'));
    before(() => provider.delete('x/gone'));
    await assert.rejects(provider.get('x/gone'), { code: 'NotFound' });
    await provider.put('x/replaced', text('first'));
    before(() => provider.put('x/replaced', text('second')));
    assert.equal(await read(provider, 'x/replaced'), 'second');
  });
