// @test-kind contract: Paqvilo's own rule: a start reads the start time of a process (PowerShell on Windows) only to judge the CLR folders it finds, so a project without such folders starts no program for it
// @test-process own: once a process knows its own start time it never reads it again
// A test that runs after such a read cannot tell whether a start would have begun one.
import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { lockHost } from '../../lense/process-identity.mjs';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';

const STARTS = 4;

const READER = /^(?:powershell(?:\.exe)?|ps)$/i;

/** The programs this process starts to read processes, from now on: each as its name and arguments in one text. */
function startedPrograms(t) {
  const started = [];
  const { execFile } = childProcess;
  t.mock.method(childProcess, 'execFile', function (file, args, ...rest) {
    const name = path.basename(String(file));
    if (READER.test(name)) started.push([name, ...(Array.isArray(args) ? args : [])].join(' '));
    return execFile.call(this, file, args, ...rest);
  });
  // A module that imported execFile by name gets the counting one, and the original again after the test.
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return started;
}

/** A project with a site; `cache` is its folder of CLR assemblies, which a start sweeps and which does not exist yet. */
async function project(t) {
  const dir = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-clr-reads-')));
  ownedFixture(t).remove(() => removeFixtureDirectory(dir));
  await fs.mkdir(path.join(dir, 'portal'));
  await fs.writeFile(path.join(dir, 'portal/website.yml'), 'adx_websiteid: fixture\nadx_name: Invented site');
  const cache = path.join(dir, '.paqvilo', 'plugin-assemblies');
  const start = async () => {
    const app = await createSimulator({ sourceDir: path.join(dir, 'portal'), projectRoot: dir, port: 0, watch: false });
    ownedFixture(t).add(() => app.close());
    return app;
  };
  return { cache, start };
}

/** Resolves `looked()` each time the named call of fs/promises has answered for `folder`: the sweep of a start got there. */
function looks(t, method, folder) {
  let waiting = Promise.withResolvers();
  const original = fs[method];
  t.mock.method(fs, method, async function (file, ...rest) {
    try {
      return await original.call(this, file, ...rest);
    } finally {
      if (path.resolve(String(file)) === folder) waiting.resolve();
    }
  });
  return async () => {
    await waiting.promise;
    waiting = Promise.withResolvers();
    // What the sweep does with the answer follows without a further read.
    await turn();
    await turn();
  };
}

test('starts in a project without CLR folders start no program that reads a process', async (t) => {
  const started = startedPrograms(t);
  const { cache, start } = await project(t);
  // The cache folder does not exist: a start looks no further than the first folder of its path that is missing.
  const absent = looks(t, 'lstat', path.dirname(cache));
  for (let index = 0; index < STARTS; index++) {
    const app = await start();
    await absent();
    await app.close();
  }
  await fs.mkdir(cache, { recursive: true });
  const empty = looks(t, 'readdir', cache);
  for (let index = 0; index < STARTS; index++) {
    const app = await start();
    await empty();
    await app.close();
  }
  // Entries that are no CLR folder of the cache are not judged.
  await fs.mkdir(path.join(cache, 'clr-pool-notes'));
  await fs.writeFile(path.join(cache, 'notes.json'), '{}');
  const app = await start();
  await empty();
  await app.close();
  assert.deepEqual(started, []);
  assert.deepEqual((await fs.readdir(cache)).sort(), ['clr-pool-notes', 'notes.json']);
});

test('a start that finds the folder of another process reads the start time of that process once', async (t) => {
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await once(other, 'spawn');
  ownedFixture(t).add(() => {
    other.kill();
  });
  const started = startedPrograms(t);
  const { cache, start } = await project(t);
  // What a killed runtime left, whose process number another program has now: only its start time tells.
  await fs.mkdir(path.join(cache, 'clr-pool-0000000a-AbCd12'), { recursive: true });
  const record = { host: lockHost(), pid: other.pid, identity: '1' };
  await fs.writeFile(path.join(cache, 'owner-0000000a.json'), JSON.stringify(record));
  // The sweep has read the start time once the folder and its record are gone.
  const gone = looks(t, 'rm', path.join(cache, 'owner-0000000a.json'));
  const app = await start();
  await gone();
  await app.close();
  assert.deepEqual(await fs.readdir(cache), []);
  // The read names the process by its number, however its command spells that (lense/process-identity.mjs).
  const reads = (pid) => started.filter((program) => new RegExp(String.raw`(?<!\d)${pid}(?!\d)`).test(program)).length;
  // Linux reads /proc; elsewhere one program reads the process that is judged, and none the start itself.
  const expected = process.platform === 'linux' ? [0, 0] : [1, 1];
  assert.deepEqual([reads(other.pid), started.length], expected, started.join('\n'));

  // The cache is empty again: the next starts read nothing.
  const before = started.length;
  const empty = looks(t, 'readdir', cache);
  for (let index = 0; index < STARTS; index++) {
    const next = await start();
    await empty();
    await next.close();
  }
  assert.equal(started.length, before);
});
