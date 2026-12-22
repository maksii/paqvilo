// @test-kind security: a call in a running CLR host reads no unchanged file again, and refuses a prepared, source or snapshot file that changed in any way (LocalPluginSourceChanged)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import syncFs from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { clrHostPoolStatus, closeClrHostPool, executeClrPlugin } from '../lib/plugin-clr.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import { CLR_SKIP, compileClr, toolchainPaths } from './fixtures/clr-sdk.mjs';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const HOST_SOURCE = new URL('../lib/plugin-clr-host.cs', import.meta.url);

async function fixture(t) {
  const root = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-clr-checks-')));
  ownedFixture(t).add(() => closeClrHostPool());
  ownedFixture(t).remove(() => removeFixtureDirectory(root));
  const code = path.join(root, 'Protocol.cs');
  await fs.writeFile(
    code,
    String.raw`using System;public static class Protocol{public static void Main(){while(Console.ReadLine()!=null)Console.WriteLine("{\"kind\":\"result\"}");}}`,
  );
  compileClr(code, path.join(root, 'Protocol.exe'), { target: 'exe' });
  const directory = path.join(root, 'runtime');
  await fs.mkdir(directory);
  const source = path.join(root, 'Original.dll');
  await fs.writeFile(source, 'invented assembly bytes');
  const names = [source, ...toolchainPaths(path.join(root, 'Protocol.exe')), path.join(root, 'Protocol.exe')];
  for (const file of names) await fs.copyFile(file, path.join(directory, path.basename(file)));
  const files = names.map((file) => ({
    path: path.join(directory, path.basename(file)),
    ...(file === source ? { sourcePath: source } : {}),
    sha256: hash(syncFs.readFileSync(file)),
  }));
  const runtime = {
    directory,
    assembly: path.join(directory, 'Original.dll'),
    executable: path.join(directory, 'Protocol.exe'),
    files,
    allowedFiles: files.map((file) => path.basename(file.path)),
    descriptor: { persistentHost: true, typeName: 'Invented.Original' },
    provenance: { hostSourceSha256: hash(await fs.readFile(HOST_SOURCE)) },
  };
  const call = (owner = runtime) => executeClrPlugin(owner, {}, { store: {} }).executionMode;
  // The files are old enough to trust their times: the clock runs ahead of the file system.
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + 10_000);
  const read = t.mock.method(syncFs, 'readSync');
  const readsOf = (run) => {
    const before = read.mock.callCount();
    run();
    return read.mock.callCount() - before;
  };
  const snapshot = async () => {
    const [name] = (await fs.readdir(root)).filter((entry) => entry.startsWith('clr-pool-'));
    return path.join(root, name, 'Original.dll');
  };
  return { runtime, source, call, readsOf, snapshot };
}

test('a call in a running host hashes no unchanged file again', { skip: CLR_SKIP }, async (t) => {
  const { runtime, call, readsOf } = await fixture(t);
  assert.ok(readsOf(call) > 0, 'the start reads every file');
  assert.equal(readsOf(call), 0);
  const [{ pid }] = clrHostPoolStatus();
  // A touched file is read once more and stays accepted.
  await fs.utimes(runtime.assembly, new Date(0), new Date(0));
  assert.ok(readsOf(call) > 0);
  assert.equal(readsOf(call), 0);
  assert.equal(clrHostPoolStatus()[0].pid, pid);
  closeClrHostPool();
  assert.ok(readsOf(call) > 0, 'a new host starts from bytes that were read and hashed again');
  const fresh = { ...runtime, descriptor: { ...runtime.descriptor, persistentHost: false } };
  assert.equal(call(fresh), 'fresh-host');
  assert.ok(readsOf(() => call(fresh)) > 0, 'a fresh host too');
});

test('a file written while its times cannot tell it apart is read on every call', { skip: CLR_SKIP }, async (t) => {
  const { call, readsOf } = await fixture(t);
  t.mock.method(Date, 'now', () => Math.floor(syncFs.statSync(HOST_SOURCE).ctimeMs));
  call();
  assert.ok(readsOf(call) > 0);
});

test('a rewrite that keeps the size and the modification time is refused', { skip: CLR_SKIP }, async (t) => {
  const { runtime, source, call, snapshot } = await fixture(t);
  const rewrite = async (file) => {
    const before = await fs.stat(file);
    const bytes = await fs.readFile(file);
    const changed = Buffer.from(bytes);
    changed[0] ^= 1;
    await fs.writeFile(file, changed);
    await fs.utimes(file, before.atime, before.mtime);
    assert.equal((await fs.stat(file)).size, before.size);
    return () => fs.writeFile(file, bytes);
  };
  for (const target of [() => runtime.assembly, () => source, snapshot]) {
    call();
    call();
    const restore = await rewrite(await target());
    assert.throws(call, (error) => error.code === 'LocalPluginSourceChanged');
    await restore().catch((error) => assert.equal(error.code, 'ENOENT', 'a refused snapshot is removed'));
    assert.equal(call(), 'pooled-fresh-instance', 'the original bytes are accepted again');
  }
});
