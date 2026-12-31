// @test-kind tooling: the CLR test fixture's strong-name key (one per checkout, so signed fixture builds come from the compile cache) and its publication between test processes
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { inspectAssembly } from '../lib/clr-assembly-reader.mjs';
import { CLR_SKIP, compileClr, strongNameKey } from './fixtures/clr-sdk.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';

// A private key store and compile cache per test: the checkout's own key and cache are neither read nor written.
async function workspace(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paq-signing-key-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(root));
  await fs.mkdir(path.join(root, 'keys'));
  return { root, store: path.join(root, 'keys', 'test-signing-key.snk'), cache: path.join(root, 'cache') };
}

// The size of a 1024-bit CryptoAPI PRIVATEKEYBLOB.
const KEY_BYTES = 596;
const cacheEntries = async (cache) => (await fs.readdir(cache).catch(() => [])).sort();

test('one store hands every caller the same key, and a fresh key is new each time', async (t) => {
  const { root, store } = await workspace(t);
  const read = (name, options) => fs.readFile(strongNameKey(path.join(root, name), options));
  const [first, second] = [await read('first.snk', { store }), await read('second.snk', { store })];
  assert.equal(first.length, KEY_BYTES);
  assert.deepEqual(second, first, 'the second caller gets the key the first one published');
  assert.deepEqual(await fs.readFile(store), first);
  const [fresh, fresher] = [
    await read('fresh.snk', { store, fresh: true }),
    await read('fresher.snk', { store, fresh: true }),
  ];
  assert.equal(fresh.length, KEY_BYTES);
  assert.notDeepEqual(fresh, first, 'a fresh key is not the stored one');
  assert.notDeepEqual(fresher, fresh);
  assert.deepEqual(await fs.readFile(store), first, 'a fresh key never replaces the stored one');
});

test('a stored key that is not a whole key is replaced by a whole one', async (t) => {
  const { root, store } = await workspace(t);
  await fs.writeFile(store, Buffer.alloc(100, 7));
  const key = await fs.readFile(strongNameKey(path.join(root, 'key.snk'), { store }));
  assert.equal(key.length, KEY_BYTES);
  assert.deepEqual(await fs.readFile(store), key);
  assert.deepEqual(await fs.readdir(path.dirname(store)), ['test-signing-key.snk'], 'no temporary file stays');
});

test('callers that start at the same moment all get one key', async (t) => {
  const { root, store } = await workspace(t);
  const gate = new SharedArrayBuffer(4),
    count = 4;
  // Each thread loads the fixture, reports ready and waits at the gate, so all of them ask for the key together.
  const source = `
    const { workerData, parentPort } = require('node:worker_threads');
    import(workerData.fixture).then(({ strongNameKey }) => {
      parentPort.postMessage('ready');
      Atomics.wait(new Int32Array(workerData.gate), 0, 0);
      strongNameKey(workerData.file, { store: workerData.store });
      parentPort.postMessage('done');
    });`;
  const files = Array.from({ length: count }, (unused, index) => path.join(root, `racer-${index}.snk`));
  const workers = files.map(
    (file) =>
      new Worker(source, {
        eval: true,
        workerData: { fixture: new URL('./fixtures/clr-sdk.mjs', import.meta.url).href, gate, file, store },
      }),
  );
  ownedFixture(t).add(() => Promise.all(workers.map((worker) => worker.terminate())));
  const failed = Promise.race(workers.map((worker) => once(worker, 'error').then(([error]) => Promise.reject(error))));
  const answers = (expected) =>
    Promise.all(
      workers.map(async (worker) => assert.equal((await once(worker, 'message', { signal: t.signal }))[0], expected)),
    );
  await Promise.race([answers('ready'), failed]);
  const done = answers('done');
  Atomics.store(new Int32Array(gate), 0, 1);
  Atomics.notify(new Int32Array(gate), 0);
  await Promise.race([done, failed]);
  const stored = await fs.readFile(store);
  assert.equal(stored.length, KEY_BYTES);
  for (const file of files) assert.deepEqual(await fs.readFile(file), stored, path.basename(file));
  assert.deepEqual(await fs.readdir(path.dirname(store)), ['test-signing-key.snk'], 'no temporary file stays');
});

test(
  'two signed builds of one source start the compiler once; a fresh key is served by no other key and caches nothing',
  { skip: CLR_SKIP },
  async (t) => {
    const { root, store, cache } = await workspace(t);
    const source = path.join(root, 'Signed.cs');
    await fs.writeFile(source, 'namespace Invented { public sealed class Signed { public int Value = 7; } }');
    let compilers = 0;
    const run = (...call) => {
      compilers += 1;
      return spawnSync(...call);
    };
    const build = async (folder, keyFile, file = source) => {
      await fs.mkdir(path.join(root, folder));
      const bytes = await fs.readFile(
        compileClr(file, path.join(root, folder, 'Invented.Signed.dll'), { keyFile, run, cache }),
      );
      return { bytes, token: inspectAssembly(bytes).publicKeyToken };
    };
    // Two callers, each with its own copy of the key file, as two tests have.
    const first = await build('first', strongNameKey(path.join(root, 'first.snk'), { store })),
      second = await build('second', strongNameKey(path.join(root, 'second.snk'), { store }));
    assert.equal(compilers, 1, 'the second signed build of the same inputs starts no compiler');
    assert.match(first.token, /^[0-9a-f]{16}$/, 'the build is strong-name signed');
    assert.equal(second.token, first.token);
    assert.deepEqual(second.bytes, first.bytes);

    const cached = await cacheEntries(cache);
    assert.equal(cached.length, 1);
    const freshKey = strongNameKey(path.join(root, 'fresh.snk'), { store, fresh: true });
    const fresh = await build('fresh', freshKey);
    assert.equal(compilers, 2, 'a build with another key is not the cached output of the stored key');
    assert.match(fresh.token, /^[0-9a-f]{16}$/);
    assert.notEqual(fresh.token, first.token);
    await build('fresh-again', freshKey);
    assert.equal(compilers, 3, 'a fresh key is new per run: its builds start the compiler every time');
    assert.deepEqual(await cacheEntries(cache), cached, 'and publish no cache entry');

    const third = await build('third', strongNameKey(path.join(root, 'third.snk'), { store }));
    assert.equal(compilers, 3, 'the stored key still gets its cached output');
    assert.deepEqual(third.bytes, first.bytes);

    // Signed later with the public key of an existing assembly: that key is the same in every run, so it is cached too.
    const start = first.bytes.indexOf(Buffer.from('0024000004800000', 'hex')),
      publicKey = path.join(root, 'Signed.publickey'),
      delayed = path.join(root, 'Delayed.cs');
    await fs.writeFile(publicKey, first.bytes.subarray(start, start + 12 + first.bytes.readUInt32LE(start + 8)));
    await fs.writeFile(
      delayed,
      '[assembly: System.Reflection.AssemblyDelaySign(true)]\nnamespace Invented { public sealed class Signed {} }',
    );
    const later = await build('later', publicKey, delayed),
      again = await build('later-again', publicKey, delayed);
    assert.equal(compilers, 4, 'the second build with the same public key starts no compiler');
    assert.equal(later.token, first.token, 'it has the identity of the assembly whose key it took');
    assert.deepEqual(again.bytes, later.bytes);
  },
);
