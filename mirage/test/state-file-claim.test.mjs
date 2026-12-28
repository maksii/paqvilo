// @test-kind contract: one runtime holds a state file while it runs; a second runtime on that file is refused by name, and a holder that ended holds nothing
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSimulator } from '../api.mjs';
import { claimStateFile, stateFileEndpoints } from '../lib/state-file-claim.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const CLAIM = pathToFileURL(fileURLToPath(new URL('../lib/state-file-claim.mjs', import.meta.url))).href;

async function folder(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-state-claim-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('a second claim on a held state file is refused with the holder, and succeeds after the release', async (t) => {
  const stateFile = path.join(await folder(t), 'state.json');
  const first = await claimStateFile(stateFile);
  ownedFixture(t).add(() => first.release());
  first.describe({ url: 'http://127.0.0.1:4100' });
  await assert.rejects(claimStateFile(stateFile), (error) => {
    assert.equal(error.status, 409);
    assert.equal(error.code, 'StateFileInUse');
    assert.deepEqual(error.holder, { pid: process.pid, url: 'http://127.0.0.1:4100' });
    assert.equal(
      error.message,
      `The state file ${stateFile} is in use by another Mirage runtime (pid ${process.pid}, http://127.0.0.1:4100). Two runtimes cannot write one state file: each would overwrite the other's saves. Stop that runtime, or start this one with --state <other file>.`,
    );
    return true;
  });
  await first.release();
  const second = await claimStateFile(stateFile);
  await second.release();
});

test('a claim is released while a process that asked for its holder keeps its connection open', async (t) => {
  const stateFile = path.join(await folder(t), 'state.json');
  const claim = await claimStateFile(stateFile);
  const [address] = await stateFileEndpoints(stateFile);
  // A suspended process does not end its side either.
  const asking = net.connect({ path: address, allowHalfOpen: true });
  ownedFixture(t).add(() => asking.destroy());
  asking.on('error', () => {});
  const [answer] = await once(asking, 'data');
  assert.equal(JSON.parse(answer).pid, process.pid);
  let waiting;
  const guard = new Promise((resolve) => (waiting = setTimeout(resolve, 10_000, 'still held')));
  assert.equal(await Promise.race([claim.release().then(() => 'released'), guard]), 'released');
  clearTimeout(waiting);
});

test('a claim is released while a process that asked for its holder takes no answer', async (t) => {
  const stateFile = path.join(await folder(t), 'state.json');
  const claim = await claimStateFile(stateFile);
  claim.describe({ url: 'x'.repeat(8 * 1024 * 1024) }); // more than the system buffers for a peer that does not read
  const [address] = await stateFileEndpoints(stateFile);
  const asking = net.connect({ path: address, allowHalfOpen: true });
  ownedFixture(t).add(() => asking.destroy());
  asking.on('error', () => {}).pause();
  await once(asking, 'connect');
  await once(asking, 'readable');
  let waiting;
  const guard = new Promise((resolve) => (waiting = setTimeout(resolve, 10_000, 'still held')));
  assert.equal(await Promise.race([claim.release().then(() => 'released'), guard]), 'released');
  clearTimeout(waiting);
});

test('every spelling of one state file is the same claim, and another file is another claim', async (t) => {
  const dir = await folder(t);
  const stateFile = path.join(dir, 'state.json');
  const viaDots = path.join(dir, 'sub', '..', 'state.json');
  assert.deepEqual(await stateFileEndpoints(viaDots), await stateFileEndpoints(stateFile));
  assert.notDeepEqual(await stateFileEndpoints(path.join(dir, 'other.json')), await stateFileEndpoints(stateFile));
  // Windows names are not case sensitive: the claim is not either. Elsewhere two cases are two files.
  assert.deepEqual(
    await stateFileEndpoints(stateFile.toUpperCase(), { platform: 'win32' }),
    await stateFileEndpoints(stateFile.toLowerCase(), { platform: 'win32' }),
  );
  const held = await claimStateFile(stateFile);
  ownedFixture(t).add(() => held.release());
  await assert.rejects(claimStateFile(viaDots), { code: 'StateFileInUse' });
  const other = await claimStateFile(path.join(dir, 'other.json'));
  await other.release();
});

test('on a file system that ignores letter case, another spelling of an existing state file is the same claim', async (t) => {
  const stateFile = path.join(await folder(t), 'state.json');
  await fs.writeFile(stateFile, '{}');
  const spelled = path.join(path.dirname(stateFile), 'STATE.json');
  const sameFile = await fs.access(spelled).then(
    () => true,
    () => false,
  );
  const held = await claimStateFile(stateFile);
  ownedFixture(t).add(() => held.release());
  // macOS and Windows open the same file; on Linux the other spelling is another file.
  if (sameFile) await assert.rejects(claimStateFile(spelled), { code: 'StateFileInUse' });
  else await (await claimStateFile(spelled)).release();
});

test('runtimes with different temporary folders claim the same file, and one of Mirage 0.9.8 is seen', async (t) => {
  const stateFile = path.join(await folder(t), 'state.json');
  const own = '/tmp/paqvilo-1000';
  const shared = () => own;
  const [socket, ...others] = await stateFileEndpoints(stateFile, { platform: 'linux', tmpdir: own, shared });
  assert.match(socket, /^\/tmp\/paqvilo-1000\/paqvilo-state-[0-9a-f]{32}\.sock$/);
  assert.deepEqual(others, []);
  // sun_path holds 104 bytes on macOS (108 on Linux): a socket with a longer path was never listened on.
  for (const [platform, limit] of [
    ['darwin', 103],
    ['linux', 107],
  ]) {
    const name = path.posix.basename(socket);
    const fits = '/' + 'y'.repeat(limit - name.length - 2);
    assert.deepEqual(await stateFileEndpoints(stateFile, { platform, tmpdir: fits, shared }), [
      socket,
      `${fits}/${name}`,
    ]);
    assert.deepEqual(await stateFileEndpoints(stateFile, { platform, tmpdir: fits + 'y', shared }), [socket]);
  }
  if (process.platform === 'win32') return;
  const temporary = path.join('/tmp', path.basename(path.dirname(stateFile)).slice(-12));
  await fs.mkdir(temporary);
  ownedFixture(t).remove(() => fs.rm(temporary, { recursive: true, force: true }));
  const held = await claimStateFile(stateFile);
  ownedFixture(t).add(() => held.release());
  t.mock.method(os, 'tmpdir', () => temporary);
  await assert.rejects(claimStateFile(stateFile), { code: 'StateFileInUse', holder: { pid: process.pid } });
  await held.release();
  // What 0.9.8 does: one socket in its own temporary folder.
  const earlier = net.createServer((client) => client.on('error', () => {}).end('{"pid":98}'));
  ownedFixture(t).add(() => new Promise((resolve) => earlier.close(resolve)));
  await new Promise((resolve) => earlier.listen(path.join(temporary, path.basename(socket)), resolve));
  await assert.rejects(claimStateFile(stateFile), { code: 'StateFileInUse', holder: { pid: 98 } });
  t.mock.restoreAll();
  await (await claimStateFile(stateFile)).release();
});

test('where /tmp has no private folder, the claim is made in the temporary folder unless that is /tmp', async (t) => {
  const stateFile = path.join(await folder(t), 'state.json');
  const shared = () => {
    throw Object.assign(new Error('read-only file system'), { code: 'EROFS' });
  };
  const addresses = await stateFileEndpoints(stateFile, { platform: 'linux', tmpdir: '/var/own', shared });
  assert.match(addresses.join(' '), /^\/var\/own\/paqvilo-state-[0-9a-f]{32}\.sock$/);
  await assert.rejects(stateFileEndpoints(stateFile, { platform: 'linux', tmpdir: '/tmp', shared }), { code: 'EROFS' });
});

test(
  'a temporary folder that is a link to /tmp, or holds a leftover that cannot be removed, does not block the claim',
  { skip: process.platform === 'win32' && 'a named pipe has no folder' },
  async (t) => {
    const stateFile = path.join(await folder(t), 'state.json');
    const link = path.join(path.dirname(stateFile), 'tmp');
    await fs.symlink('/tmp', link);
    const tmpdir = t.mock.method(os, 'tmpdir', () => link);
    await (await claimStateFile(stateFile)).release();
    const blocked = path.join('/tmp', path.basename(path.dirname(stateFile)).slice(-12));
    await fs.mkdir(blocked);
    ownedFixture(t).remove(() => fs.rm(blocked, { recursive: true, force: true }));
    tmpdir.mock.mockImplementation(() => blocked);
    // fs.rm refuses a folder, as it refuses another account's file in /tmp.
    await fs.mkdir((await stateFileEndpoints(stateFile)).at(-1));
    await (await claimStateFile(stateFile)).release();
  },
);

/** A process that holds `stateFile` until it is killed. */
async function holder(t, stateFile) {
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { claimStateFile } from ${JSON.stringify(CLAIM)};
       const claim = await claimStateFile(process.argv[1]);
       claim.describe({ url: 'http://127.0.0.1:4200' });
       console.log('held');
       setInterval(() => {}, 1000);`,
      stateFile,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  t.after(() => child.kill('SIGKILL'));
  await once(child.stdout, 'data');
  const kill = async () => {
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  };
  return { pid: child.pid, kill };
}

test('a holder that was killed holds nothing: the next claim succeeds without any clean-up', async (t) => {
  const stateFile = path.join(await folder(t), 'state.json');
  const { pid, kill } = await holder(t, stateFile);
  await assert.rejects(claimStateFile(stateFile), (error) => {
    assert.deepEqual(error.holder, { pid, url: 'http://127.0.0.1:4200' });
    return true;
  });
  await kill();
  const claim = await claimStateFile(stateFile);
  await claim.release();
});

test(
  'of two claims that both find the socket of a killed holder, one takes the file and the other is refused',
  { skip: process.platform === 'win32' && 'a named pipe ends with its process' },
  async (t) => {
    const stateFile = path.join(await folder(t), 'state.json');
    await (await holder(t, stateFile)).kill();
    // The first claim has seen that nobody listens. Before it removes the old socket, the second one gets as far as it
    // can: it holds the file, or it waits for its turn.
    const waits = Promise.withResolvers();
    const exec = DatabaseSync.prototype.exec;
    t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
      try {
        return exec.call(this, sql);
      } catch (error) {
        waits.resolve();
        throw error;
      }
    });
    const rm = fs.rm;
    const second = Promise.withResolvers();
    const removal = t.mock.method(fs, 'rm', async (...args) => {
      removal.mock.restore();
      const claim = claimStateFile(stateFile);
      second.resolve(claim);
      await Promise.race([claim.catch(() => {}), waits.promise]);
      return rm(...args);
    });
    const claims = await Promise.allSettled([claimStateFile(stateFile), second.promise]);
    for (const { value } of claims) await value?.release();
    assert.deepEqual(claims.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
    assert.equal(claims.find(({ reason }) => reason).reason.code, 'StateFileInUse');
  },
);

async function portal(t) {
  const root = await folder(t);
  const files = {
    'website.yml': 'adx_websiteid: invented\nadx_name: State claim',
    'Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: main',
    'Main.pagetemplate.yml': 'adx_pagetemplateid: main\nadx_webtemplateid: main',
    'Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'Main.webtemplate.source.html': '<!doctype html><html><body><h1>Invented</h1></body></html>',
  };
  for (const [file, body] of Object.entries(files)) await fs.writeFile(path.join(root, file), body);
  return root;
}

test('a second runtime on the state file of a running one refuses to start and names it; after the first closes it starts', async (t) => {
  const root = await portal(t);
  const stateFile = path.join(root, 'state.json');
  const first = await createSimulator({ sourceDir: root, stateFile, watch: false });
  ownedFixture(t).add(() => first.close());
  await assert.rejects(createSimulator({ sourceDir: root, stateFile, watch: false }), (error) => {
    assert.equal(error.code, 'StateFileInUse');
    assert.ok(error.message.includes(`(pid ${process.pid}, ${first.url})`), error.message);
    return true;
  });
  assert.equal((await fetch(first.url)).status, 200, 'the running runtime is not disturbed');
  await first.close();
  const second = await createSimulator({ sourceDir: root, stateFile, watch: false });
  ownedFixture(t).add(() => second.close());
  assert.equal((await fetch(second.url)).status, 200);
});

test('a runtime that fails to start releases its state file', async (t) => {
  const root = await portal(t);
  const stateFile = path.join(root, 'state.json');
  await fs.writeFile(stateFile, '{"truncated":');
  await assert.rejects(createSimulator({ sourceDir: root, stateFile, watch: false }), /cannot be read/);
  await fs.rm(stateFile);
  const started = await createSimulator({ sourceDir: root, stateFile, watch: false });
  ownedFixture(t).add(() => started.close());
  assert.equal((await fetch(started.url)).status, 200);
});

test('dry-run runtimes keep their state in memory and do not claim the file', async (t) => {
  const root = await portal(t);
  const stateFile = path.join(root, 'state.json');
  const options = { sourceDir: root, stateFile, watch: false, simulation: { level: 'dry-run' } };
  const first = await createSimulator(options);
  ownedFixture(t).add(() => first.close());
  const second = await createSimulator(options);
  ownedFixture(t).add(() => second.close());
  assert.equal((await fetch(second.url)).status, 200);
});
