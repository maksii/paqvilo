// @test-kind contract: Paqvilo's cache rule: a start removes the CLR folders of ended processes only, whatever PID they had
import test from 'node:test';
import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { listProcesses, lockHost, processIdentity } from '../../lense/process-identity.mjs';
import { makeClrDirectory, releaseClrDirectory, sweepClrDirectories } from '../lib/clr-cache-owner.mjs';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { clrId, clrProject } from './support/clr-solution.mjs';

const DAY = 24 * 60 * 60 * 1000;

async function cache(t) {
  const root = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-clr-owner-')));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const folder = async (name) => {
    await fs.mkdir(path.join(root, name));
    await fs.writeFile(path.join(root, name, 'Contoso.Plugins.dll'), 'invented');
  };
  // The folders and the record another process left: `owner` is the text or value of its record.
  const left = async (tag, owner) => {
    for (const kind of ['pool', 'run', 'a'.repeat(32)]) await folder(`clr-${kind}-${tag}-AbCd12`);
    if (owner !== undefined)
      await fs.writeFile(
        path.join(root, `owner-${tag}.json`),
        typeof owner === 'string' ? owner : JSON.stringify(owner),
      );
  };
  const tags = async () =>
    [
      ...new Set((await fs.readdir(root)).map((name) => /[0-9a-f]{8}(?=-|\.json)/.exec(name.slice(-20))?.[0] ?? name)),
    ].sort();
  return { root, folder, left, tags };
}

async function runningProcess(t) {
  const child = spawn(process.execPath, ['-e', "console.log('up'); process.stdin.resume()"], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  await once(child.stdout, 'data');
  const end = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
  };
  ownedFixture(t).add(end);
  return { pid: child.pid, identity: processIdentity(child.pid), end };
}

test('a folder names its owner, and the owner record goes with the last folder', async (t) => {
  const { root } = await cache(t);
  // The folder does not wait for the start time of the process: the record names it once it has been read.
  const identity = processIdentity(process.pid),
    read = Promise.withResolvers(),
    reader = { identityOf: () => read.promise };
  const pool = makeClrDirectory(root, 'clr-pool-', reader),
    run = makeClrDirectory(root, 'clr-run-', reader);
  const [record] = (await fs.readdir(root)).filter((name) => name.startsWith('owner-'));
  const tag = record.slice(6, -5);
  assert.match(path.basename(pool), new RegExp(`^clr-pool-${tag}-.{6}$`));
  assert.match(path.basename(run), new RegExp(`^clr-run-${tag}-.{6}$`));
  const recorded = async () => {
    const { machine, ...written } = JSON.parse(await fs.readFile(path.join(root, record), 'utf8'));
    assert.equal(typeof machine, process.platform === 'darwin' ? 'string' : 'undefined');
    return written;
  };
  assert.deepEqual(await recorded(), { host: lockHost(), pid: process.pid }, 'written before the first folder');
  assert.deepEqual(await sweepClrDirectories(root, reader), { removed: [], held: [], kept: [] }, 'they stay meanwhile');
  read.resolve(identity);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await recorded(), {
    host: lockHost(),
    pid: process.pid,
    identity: processIdentity(process.pid),
  });
  assert.deepEqual(await sweepClrDirectories(root), { removed: [], held: [], kept: [] }, 'the own folders stay');
  await fs.rmdir(pool);
  releaseClrDirectory(pool);
  assert.deepEqual((await fs.readdir(root)).sort(), [path.basename(run), record].sort());
  await fs.rmdir(run);
  releaseClrDirectory(run);
  assert.deepEqual(await fs.readdir(root), []);
  assert.ok((await fs.readdir(path.dirname(makeClrDirectory(root, 'clr-pool-')))).length === 2, 'a new record');
});

test('only the folders of a process that ended are removed: a reused PID neither protects nor endangers one', async (t) => {
  const { root, folder, left, tags } = await cache(t);
  const live = await runningProcess(t),
    ended = await runningProcess(t);
  await ended.end();
  const host = lockHost();
  await left('00000001', { host, pid: ended.pid, identity: ended.identity });
  await left('00000002', { host, pid: live.pid, identity: live.identity });
  // The PID of the ended owner now belongs to another program, started at another time.
  await left('00000003', { host, pid: live.pid, identity: ended.identity + ' earlier' });
  // The start of the owner could not be read when it was recorded: a running PID keeps the folders.
  await left('00000004', { host, pid: live.pid, identity: null });
  await left('00000005', { host: 'other/contoso-host', pid: ended.pid, identity: ended.identity });
  await folder('keep');
  await folder('clr-pool-notes');
  const { removed, held } = await sweepClrDirectories(root);
  assert.equal(removed.length, 6);
  assert.deepEqual(held, []);
  assert.deepEqual(await tags(), ['00000002', '00000004', '00000005', 'clr-pool-notes', 'keep']);
  await live.end();
  await sweepClrDirectories(root);
  assert.deepEqual(await tags(), ['00000005', 'clr-pool-notes', 'keep']);
});

test(
  'after the host name of a Mac changed, the folders of its ended processes are removed and no others',
  { skip: process.platform !== 'darwin' && 'only macOS changes the host name with the network' },
  async (t) => {
    const { root, left, tags } = await cache(t);
    const live = await runningProcess(t);
    const own = makeClrDirectory(root, 'clr-pool-');
    const record = (await fs.readdir(root)).find((name) => name.startsWith('owner-'));
    const { machine } = JSON.parse(await fs.readFile(path.join(root, record), 'utf8'));
    await fs.rmdir(own);
    releaseClrDirectory(own);
    const host = 'darwin/contoso-earlier-name';
    await left('00000001', { host, machine, pid: 2 ** 30, identity: 'ended' });
    await left('00000002', { host, machine, pid: live.pid, identity: live.identity });
    // Another Mac on a shared folder: its processes cannot be judged here.
    await left('00000003', { host, machine: 'f'.repeat(32), pid: 2 ** 30, identity: 'ended' });
    await left('00000004', { host, pid: 2 ** 30, identity: 'ended' });
    await sweepClrDirectories(root);
    assert.deepEqual(await tags(), ['00000002', '00000003', '00000004']);
  },
);

// The names of an older version, a record cut short by a kill, and folders whose record is gone.
async function unowned({ folder, left }) {
  await folder(`clr-${'b'.repeat(64)}-AbCd12`);
  await folder('clr-pool-AbCd12');
  await folder('clr-run-AbCd12');
  await left('00000006', '{"host":');
  await left('00000007');
}
const HOUR = 60 * 60 * 1000;
const listed = (startedAt, text, pid = 4321) => ({ pid, startedAt, text });
const PREPARED = /^clr-[ab]+-/;

test('a folder without a readable owner record is removed only when no process of its time can still run', async (t) => {
  const site = await cache(t);
  const { root, tags } = site;
  await unowned(site);
  const now = Date.now();
  const before = await tags();
  const nothing = { removed: [], held: [] };
  const sweep = async (options) => {
    const { kept, ...swept } = await sweepClrDirectories(root, {
      now,
      bootedAt: now - DAY,
      local: () => true,
      ...options,
    });
    assert.deepEqual(swept, nothing);
    return kept;
  };
  const older = async () => [listed(now - HOUR, 'node node server.mjs')];
  const kept = await sweep({ processes: older });
  assert.equal(kept.length, 9, 'an older Node.js process may be the owner');
  assert.deepEqual(kept[0].pids, [4321]);
  const unseen = await sweep({ processes: async () => null });
  assert.deepEqual([unseen.length, unseen[0].pids], [9, []], 'the processes cannot be listed');
  const users = { local: () => false, processes: async () => [] };
  assert.equal((await sweep(users)).length, 9, 'a process on another computer may use them');
  assert.equal((await sweep({ ...users, now: now + 6 * DAY, bootedAt: now + 5 * DAY })).length, 9);
  assert.deepEqual(await tags(), before);
  // Another computer: a week. This one: its start alone, without a look at the processes.
  const processes = () => assert.fail('no listing is needed');
  await sweepClrDirectories(root, { now: now + 8 * DAY, bootedAt: now + 5 * DAY, local: () => false, processes });
  assert.deepEqual(await fs.readdir(root), []);
  await unowned(site);
  const { removed } = await sweepClrDirectories(root, { now, bootedAt: now + HOUR, local: () => true, processes });
  assert.equal(removed.length, 9);
  assert.deepEqual(await fs.readdir(root), []);
});

test('after a kill the folders of an older version go at the next start, unless a process may still use them', async (t) => {
  const site = await cache(t);
  const { root } = site;
  const now = Date.now();
  const sweep = (entries, options) =>
    sweepClrDirectories(root, {
      now,
      bootedAt: now - DAY,
      local: () => true,
      processes: async () => entries,
      ...options,
    });

  await unowned(site);
  // Programs that are no Node.js process, and a Node.js process that started later.
  const others = [
    listed(now - HOUR, 'zsh zsh -c node server.mjs'),
    listed(now - HOUR, 'tool /opt/node_modules/tool'),
    listed(now + HOUR, 'node /usr/local/bin/node server.mjs'),
    listed(now - HOUR, 'node node start.mjs', process.pid),
  ];
  assert.equal((await sweep(others)).removed.length, 9);
  assert.deepEqual(await fs.readdir(root), []);

  await unowned(site);
  const host = listed(
    now,
    `dotnet dotnet ${path.join(root, 'clr-pool-AbCd12', 'paqvilo-plugin-host.exe')} --persistent`,
  );
  const node = listed(now - HOUR, 'MainThread node server.mjs');
  const later = { now: now + HOUR };
  const beside = await sweep([host, node], later);
  assert.ok(!beside.removed.includes('clr-pool-AbCd12'), 'a host runs from it');
  assert.deepEqual(beside.removed.sort(), [
    'clr-pool-00000006-AbCd12',
    'clr-pool-00000007-AbCd12',
    'clr-run-00000006-AbCd12',
    'clr-run-00000007-AbCd12',
    'clr-run-AbCd12',
  ]);
  assert.ok(beside.kept.every(({ name, pids }) => PREPARED.test(name) && pids[0] === 4321));
  assert.equal(beside.kept.length, 3, 'the prepared folders of a live older version, with no host running');

  // A virtual machine that shares the folder: its processes are not listed, so a host folder may be in use too.
  await fs.mkdir(path.join(root, 'clr-run-EfGh34'));
  const machine = [listed(0, 'com.apple.Virtualization.VirtualMachine')];
  assert.equal((await sweep(machine, { ...later, elsewhere: () => true })).kept.length, 5);
  assert.equal((await sweep(machine, { ...later, elsewhere: () => false })).removed.length, 5);
  assert.deepEqual(await fs.readdir(root), []);
});

test('100 folders of an older version need one listing of the processes', async (t) => {
  const { root, folder } = await cache(t);
  for (let index = 0; index < 100; index++)
    await folder(`clr-${index % 2 ? 'pool' : 'b'.repeat(64)}-Ab${String(index).padStart(4, '0')}`);
  let listings = 0;
  const processes = async () => {
    listings++;
    return [listed(0, 'launchd')];
  };
  const { removed } = await sweepClrDirectories(root, { bootedAt: 0, local: () => true, processes });
  assert.deepEqual([removed.length, listings], [100, 1]);
  assert.deepEqual(await fs.readdir(root), []);
});

test('the processes of this computer show a live user of a folder', async (t) => {
  const { root, folder } = await cache(t);
  const inUse = 'clr-pool-AbCd12';
  await folder(inUse);
  const child = spawn(process.execPath, ['-e', "console.log('up'); process.stdin.resume()", path.join(root, inUse)], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const exited = once(child, 'exit');
  ownedFixture(t).add(() => child.kill('SIGKILL'));
  await once(child.stdout, 'data');
  const processes = async () => {
    const all = await listProcesses();
    const entry = all.find(({ pid }) => pid === child.pid);
    assert.ok(Math.abs(entry.startedAt - Date.now()) < HOUR, 'its start time is read');
    // Without the other programs of this computer.
    return [entry];
  };
  const options = { bootedAt: 0, now: Date.now() + HOUR, local: () => true };
  assert.deepEqual(await sweepClrDirectories(root, { ...options, processes }), { removed: [], held: [], kept: [] });
  child.kill('SIGKILL');
  await exited;
  const gone = async () => (await listProcesses()).filter(({ pid }) => pid === child.pid);
  assert.deepEqual((await sweepClrDirectories(root, { ...options, processes: gone })).removed, [inUse]);
});

test('Windows and ps listings are read', async () => {
  const listing = (platform, stdout, status = 0) => listProcesses({ platform, run: async () => ({ status, stdout }) });
  assert.deepEqual(
    await listing(
      'win32',
      '4 1766318400000 System  \r\n88  node.exe C:\\Tools\\node.exe "C:\\Tools\\node.exe" serve\r\nnoise\r\n',
    ),
    [
      { pid: 4, startedAt: 1766318400000, text: 'System' },
      { pid: 88, startedAt: 0, text: 'node.exe C:\\Tools\\node.exe "C:\\Tools\\node.exe" serve' },
    ],
  );
  const ps = '    7 Sun Dec 21 12:00:00 2025     node   node serve.mjs\n';
  assert.deepEqual(await listing('linux', ps), [{ pid: 7, startedAt: 1766318400000, text: 'node   node serve.mjs' }]);
  assert.equal(await listing('linux', ps, 1), null, 'a listing that failed names no process');
  assert.equal(await listing('linux', ''), null);
});

test('a folder that Windows does not let go stays whole', async (t) => {
  const { root, folder } = await cache(t);
  await folder('clr-pool-AbCd12');
  const rename = () => {
    throw Object.assign(new Error('in use'), { code: 'EPERM' });
  };
  const options = { bootedAt: Date.now() + HOUR, local: () => true };
  assert.deepEqual((await sweepClrDirectories(root, { ...options, rename })).held, ['clr-pool-AbCd12']);
  assert.deepEqual(await fs.readdir(root), ['clr-pool-AbCd12'], 'without an owner record of this process');
  assert.deepEqual((await sweepClrDirectories(root, options)).removed, ['clr-pool-AbCd12']);
  assert.deepEqual(await fs.readdir(root), []);
});

test('a folder another process holds open is left with its record, and the next sweep removes it', async (t) => {
  const { root, left } = await cache(t);
  await left('00000008', { host: lockHost(), pid: 2 ** 30, identity: 'ended' });
  const refused = (file, options) =>
    path.basename(file).startsWith('clr-pool-')
      ? Promise.reject(Object.assign(new Error('held'), { code: 'EBUSY' }))
      : fs.rm(file, options);
  const first = await sweepClrDirectories(root, { remove: refused, wait: async () => {} });
  assert.deepEqual([first.removed.length, first.held], [2, ['clr-pool-00000008-AbCd12']]);
  assert.deepEqual((await fs.readdir(root)).sort(), ['clr-pool-00000008-AbCd12', 'owner-00000008.json']);
  assert.deepEqual((await sweepClrDirectories(root)).removed, ['clr-pool-00000008-AbCd12']);
  assert.deepEqual(await fs.readdir(root), []);
});

test(
  'a link with the name of a CLR folder is not followed or removed',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { root, folder } = await cache(t);
    await folder('keep');
    await fs.symlink(path.join(root, 'keep'), path.join(root, 'clr-pool-00000009-AbCd12'));
    await fs.writeFile(
      path.join(root, 'owner-00000009.json'),
      JSON.stringify({ host: lockHost(), pid: 2 ** 30, identity: 'ended' }),
    );
    assert.deepEqual((await sweepClrDirectories(root)).removed, []);
    assert.deepEqual((await fs.readdir(path.join(root, 'keep'))).length, 1);
  },
);

test('an aborted sweep ends its reads and begins no further removal; the next one finishes its work', async (t) => {
  const { root, left, folder } = await cache(t);
  await left('0000000c', { host: lockHost(), pid: 2 ** 30, identity: 'ended' });
  const before = await fs.readdir(root);
  const stopped = new AbortController(),
    begun = [];
  // The first removal is in progress when the sweep is aborted.
  const remove = async (file, options) => {
    begun.push(path.basename(file));
    stopped.abort();
    await fs.rm(file, options);
  };
  assert.equal((await sweepClrDirectories(root, { remove, signal: stopped.signal })).removed.length, 1);
  assert.equal(begun.length, 1);
  assert.deepEqual(
    await fs.readdir(root),
    before.filter((name) => name !== begun[0]),
    'the record stays with the folders that are left',
  );
  assert.equal((await sweepClrDirectories(root)).removed.length, 2);
  assert.deepEqual(await fs.readdir(root), []);

  await folder('clr-pool-AbCd12');
  const reading = new AbortController();
  const processes = ({ signal }) =>
    new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve(null));
      reading.abort();
    });
  const options = { bootedAt: 0, local: () => true, processes, signal: reading.signal };
  assert.deepEqual(await sweepClrDirectories(root, options), { removed: [], held: [], kept: [] });
  assert.deepEqual(await fs.readdir(root), ['clr-pool-AbCd12'], 'what was not read is not removed');
});

/** A reader of start times for sweepClrDirectories: it records the PIDs it was asked for and answers from `answers`. */
function countedReader(answers = new Map()) {
  const asked = [];
  const identityOf = async (pid, { signal } = {}) => {
    asked.push(pid);
    const answer = answers.get(pid);
    return typeof answer === 'function' ? answer(signal) : (answer ?? null);
  };
  const ownReads = () => asked.filter((pid) => pid === process.pid).length;
  const otherReads = () => asked.filter((pid) => pid !== process.pid);
  return { options: { identityOf }, ownReads, otherReads };
}
test('a cache folder without CLR folders reads no start time, however many starts sweep it', async (t) => {
  const { root, folder } = await cache(t);
  const reader = countedReader();
  const nothing = { removed: [], held: [], kept: [] };
  const absent = path.join(root, 'absent');
  for (let start = 0; start < 5; start++) {
    assert.deepEqual(await sweepClrDirectories(root, reader.options), nothing, 'an empty folder');
    assert.deepEqual(await sweepClrDirectories(absent, reader.options), nothing, 'a folder that does not exist');
  }
  // Entries that are not of the cache are not judged either.
  await folder('keep');
  await folder('clr-pool-notes');
  await fs.writeFile(path.join(root, 'owner-notes.json'), '{}');
  for (let start = 0; start < 5; start++) assert.deepEqual(await sweepClrDirectories(root, reader.options), nothing);
  assert.deepEqual([reader.ownReads(), reader.otherReads()], [0, []]);
  assert.equal((await fs.readdir(root)).length, 3);
});

test('the folders of another process are judged by one read of its start time each', async (t) => {
  const { root, left, tags } = await cache(t);
  const live = await runningProcess(t);
  const host = lockHost();
  await left('00000001', { host, pid: live.pid, identity: live.identity });
  await left('00000002', { host, pid: live.pid, identity: live.identity + ' earlier' });
  // No read tells more about these: a process that has ended, one whose start was not recorded, another computer.
  await left('00000003', { host, pid: 2 ** 30, identity: 'ended' });
  await left('00000004', { host, pid: live.pid, identity: null });
  await left('00000005', { host: 'other/contoso-host', pid: live.pid, identity: live.identity });
  const reader = countedReader(new Map([[live.pid, live.identity]]));
  const { removed, held, kept } = await sweepClrDirectories(root, reader.options);
  assert.deepEqual([removed.length, held, kept], [6, [], []]);
  assert.deepEqual(await tags(), ['00000001', '00000004', '00000005']);
  assert.deepEqual(reader.otherReads(), [live.pid, live.pid], 'the two records that name a start time of a live PID');
  assert.equal(reader.ownReads(), 0, 'a sweep does not read the start time of its own process');
});

/**
 * A reader of start times whose reads answer when the test says so: `started` lists the PID, the signal and the `unref`
 * of each read, and `begun(index)` waits for the read of that index.
 */
function gatedReader() {
  const started = [],
    answers = [],
    begins = [];
  const begin = (index) => (begins[index] ??= Promise.withResolvers());
  const identityOf = (pid, { signal, unref = false } = {}) => {
    const answer = Promise.withResolvers();
    begin(started.length).resolve();
    started.push({ pid, signal, unref });
    answers.push(answer);
    signal?.addEventListener('abort', () => answer.resolve(null), { once: true });
    return answer.promise;
  };
  const answer = (index, identity) => answers[index].resolve(identity);
  return { options: { identityOf }, started, answer, begun: (index) => begin(index).promise };
}

/** A signal that tells when a sweep begins to wait on it, which is when the sweep has joined the read of a start time. */
function joinedSignal() {
  const controller = new AbortController(),
    joined = Promise.withResolvers();
  const { signal } = controller;
  const listen = signal.addEventListener.bind(signal);
  signal.addEventListener = (type, ...rest) => {
    listen(type, ...rest);
    if (type === 'abort') joined.resolve();
  };
  return { signal, abort: () => controller.abort(), joined: joined.promise };
}

const NOTHING = { removed: [], held: [], kept: [] };
// Every step of a promise that is settled has run after one turn of the event loop.
const settled = () => new Promise((resolve) => setImmediate(resolve));

test('a start time that equals its record is remembered for five minutes, and never ends an owner', async (t) => {
  const { root, left, tags } = await cache(t);
  const live = await runningProcess(t);
  const host = lockHost(),
    now = Date.now();
  await left('00000001', { host, pid: live.pid, identity: live.identity });
  const reader = countedReader(new Map([[live.pid, live.identity]]));
  // The starts of one process that follow each other ask once.
  for (let start = 0; start < 5; start++)
    assert.deepEqual(await sweepClrDirectories(root, { ...reader.options, now: now + start * 1000 }), NOTHING);
  assert.deepEqual(reader.otherReads(), [live.pid]);
  // What is remembered says "runs" only: a record that names another start of the PID is read again, each time.
  await left('00000002', { host, pid: live.pid, identity: live.identity + ' earlier' });
  const held = { ...reader.options, now: now + 6000, remove: refusedPools, wait: async () => {} };
  assert.deepEqual((await sweepClrDirectories(root, held)).held, ['clr-pool-00000002-AbCd12']);
  assert.deepEqual((await sweepClrDirectories(root, held)).held, ['clr-pool-00000002-AbCd12']);
  assert.deepEqual(reader.otherReads(), [live.pid, live.pid, live.pid]);
  assert.equal((await sweepClrDirectories(root, { ...reader.options, now: now + 7000 })).removed.length, 1);
  assert.deepEqual(await tags(), ['00000001']);
  assert.equal(reader.otherReads().length, 4);
  // After five minutes the start time is read again, in either direction of the clock.
  for (const later of [now + 7000 + 5 * 60 * 1000, now + 7000])
    assert.deepEqual(await sweepClrDirectories(root, { ...reader.options, now: later }), NOTHING);
  assert.equal(reader.otherReads().length, 6);
  // A process that has ended is seen without a read, whatever is remembered.
  await live.end();
  assert.equal((await sweepClrDirectories(root, { ...reader.options, now: now + 8000 })).removed.length, 3);
  assert.deepEqual([await tags(), reader.otherReads().length, reader.ownReads()], [[], 6, 0]);
});

test('sweeps that wait for the same start time share one read, which ends when the last of them is aborted', async (t) => {
  const { root, left, tags } = await cache(t);
  const live = await runningProcess(t);
  const record = { host: lockHost(), pid: live.pid, identity: live.identity + ' earlier' };
  await left('00000001', record);
  const reader = gatedReader();
  const sweep = ({ signal } = {}) => sweepClrDirectories(root, { ...reader.options, signal });

  const waiting = [joinedSignal(), joinedSignal(), joinedSignal()];
  const sweeps = waiting.map(sweep);
  await Promise.all(waiting.map(({ joined }) => joined));
  assert.deepEqual(
    reader.started.map(({ pid, unref }) => [pid, unref]),
    [[live.pid, false]],
    'a sweep waits for the start time of another process',
  );
  // An aborted sweep does not know whether the owner has ended, so it removes nothing; the others still wait.
  waiting[0].abort();
  assert.deepEqual(await sweeps[0], NOTHING);
  assert.equal(reader.started[0].signal.aborted, false);
  waiting[1].abort();
  waiting[2].abort();
  assert.deepEqual(await Promise.all(sweeps.slice(1)), [NOTHING, NOTHING]);
  assert.equal(reader.started[0].signal.aborted, true, 'nobody waits for the answer');
  assert.deepEqual(await tags(), ['00000001']);

  // A sweep without a signal keeps the read when the one beside it is aborted, and the answer serves it.
  const open = sweep();
  await reader.begun(1);
  const beside = joinedSignal(),
    aborted = sweep(beside);
  await beside.joined;
  beside.abort();
  assert.deepEqual(await aborted, NOTHING);
  assert.deepEqual([reader.started.length, reader.started[1].signal.aborted], [2, false]);
  reader.answer(1, live.identity);
  assert.equal((await open).removed.length, 3, 'the PID has another process than the recorded one');
  assert.deepEqual(await tags(), []);
});

test('a process reads its own start time once, beside its work, for the records of all its cache folders', async (t) => {
  const roots = [(await cache(t)).root, (await cache(t)).root, (await cache(t)).root];
  const own = processIdentity(process.pid),
    reader = gatedReader();
  const recorded = async (root) => {
    const records = (await fs.readdir(root)).filter((name) => name.startsWith('owner-'));
    assert.equal(records.length, 1);
    const { machine, ...written } = JSON.parse(await fs.readFile(path.join(root, records[0]), 'utf8'));
    assert.equal(typeof machine, process.platform === 'darwin' ? 'string' : 'undefined');
    return written;
  };
  const unnamed = { host: lockHost(), pid: process.pid },
    named = { ...unnamed, identity: own };
  // Nothing waits for the read, which does not keep the process running: the folders and their records are there at once.
  const made = [
    makeClrDirectory(roots[0], 'clr-run-', reader.options),
    makeClrDirectory(roots[1], 'clr-pool-', reader.options),
    makeClrDirectory(roots[0], 'clr-pool-', reader.options),
  ];
  assert.deepEqual(
    reader.started.map(({ pid }) => pid),
    [process.pid],
  );
  assert.equal(reader.started[0].unref, true);
  assert.deepEqual([await recorded(roots[0]), await recorded(roots[1])], [unnamed, unnamed]);
  // A record without a start time keeps its folders: for the sweeps of this process, and for a start that does not know
  // the record as its own (another process, or this one before the answer).
  const foreign = path.join(roots[2], 'clr-pool-0000000a-AbCd12');
  await fs.mkdir(foreign);
  await fs.copyFile(
    path.join(
      roots[0],
      (await fs.readdir(roots[0])).find((name) => name.startsWith('owner-')),
    ),
    path.join(roots[2], 'owner-0000000a.json'),
  );
  for (const root of roots) assert.deepEqual(await sweepClrDirectories(root, reader.options), NOTHING);
  assert.equal(reader.started.length, 1, 'the sweeps began no further read');

  // The records go before the answer: the read is kept, and it serves every later record of the process.
  fsSync.rmSync(made[1], { recursive: true });
  releaseClrDirectory(made[1]);
  assert.deepEqual(await fs.readdir(roots[1]), []);
  assert.equal(reader.started[0].signal.aborted, false);
  reader.answer(0, own);
  await settled();
  assert.deepEqual(await recorded(roots[0]), named, 'the record that waited names the start time');
  made[1] = makeClrDirectory(roots[1], 'clr-run-', reader.options);
  assert.deepEqual(await recorded(roots[1]), named, 'a later record names it at once');
  assert.equal(reader.started.length, 1);
  // The copy of the record names this process as it runs now.
  await fs.copyFile(
    path.join(
      roots[0],
      (await fs.readdir(roots[0])).find((name) => name.startsWith('owner-')),
    ),
    path.join(roots[2], 'owner-0000000a.json'),
  );
  assert.deepEqual(await sweepClrDirectories(roots[2], reader.options), NOTHING);
  assert.equal(reader.started.length, 1);

  for (const folder of made) {
    fsSync.rmSync(folder, { recursive: true });
    releaseClrDirectory(folder);
  }
  assert.deepEqual([await fs.readdir(roots[0]), await fs.readdir(roots[1])], [[], []]);
});

test('a read of the own start time that fails leaves the records without it, and the next record asks again', async (t) => {
  const { root } = await cache(t);
  const reader = gatedReader();
  const first = makeClrDirectory(root, 'clr-run-', reader.options);
  const [record] = (await fs.readdir(root)).filter((name) => name.startsWith('owner-'));
  const before = await fs.readFile(path.join(root, record), 'utf8');
  reader.answer(0, null);
  await settled();
  assert.equal(await fs.readFile(path.join(root, record), 'utf8'), before);
  assert.deepEqual(await sweepClrDirectories(root, reader.options), NOTHING);
  fsSync.rmSync(first, { recursive: true });
  releaseClrDirectory(first);
  const second = makeClrDirectory(root, 'clr-run-', reader.options);
  assert.equal(reader.started.length, 2);
  reader.answer(1, processIdentity(process.pid));
  await settled();
  fsSync.rmSync(second, { recursive: true });
  releaseClrDirectory(second);
  assert.deepEqual(await fs.readdir(root), []);
});

/** A removal that another program refuses for the pool folders, as Windows does while a host runs from one. */
async function refusedPools(file, options) {
  if (path.basename(file).startsWith('clr-pool-'))
    throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY', path: file });
  await fs.rm(file, options);
}

test('a folder that stays held costs six removals whatever it holds, and one released meanwhile is removed', async (t) => {
  const { root, left } = await cache(t);
  const ended = { host: lockHost(), pid: 2 ** 30, identity: 'ended' };
  await left('00000001', ended);
  // The held file lies three folders down.
  const deep = path.join(root, 'clr-pool-00000001-AbCd12', 'a', 'b', 'c');
  await fs.mkdir(deep, { recursive: true });
  await fs.writeFile(path.join(deep, 'Contoso.Plugins.dll'), 'invented');
  const calls = [],
    waits = [];
  const options = (release) => ({
    wait: async (milliseconds) => void waits.push(milliseconds),
    remove: async (file, how) => {
      calls.push([path.basename(file), how]);
      if (path.basename(file).startsWith('clr-pool-') && calls.length <= release)
        throw Object.assign(new Error('EPERM: operation not permitted, unlink'), {
          code: 'EPERM',
          path: path.join(deep, 'Contoso.Plugins.dll'),
        });
      await fs.rm(file, how);
    },
  });
  const first = await sweepClrDirectories(root, options(Infinity));
  assert.deepEqual([first.removed.length, first.held], [2, ['clr-pool-00000001-AbCd12']]);
  const pool = calls.filter(([name]) => name.startsWith('clr-pool-'));
  // Each attempt is one removal that does not retry by itself, so the depth of the held file does not multiply them.
  assert.deepEqual(pool, Array(6).fill(['clr-pool-00000001-AbCd12', { recursive: true, force: true }]));
  assert.deepEqual(waits, [100, 200, 300, 400, 500]);
  assert.deepEqual((await fs.readdir(root)).sort(), ['clr-pool-00000001-AbCd12', 'owner-00000001.json']);

  // The program lets go between two attempts of the next start.
  calls.length = waits.length = 0;
  assert.deepEqual(await sweepClrDirectories(root, options(2)), {
    removed: ['clr-pool-00000001-AbCd12'],
    held: [],
    kept: [],
  });
  assert.deepEqual([calls.length, waits], [3, [100, 200]]);
  assert.deepEqual(await fs.readdir(root), []);

  // A refusal that waiting cannot cure is not tried again, and an aborted sweep begins no further attempt.
  await left('00000002', ended);
  calls.length = waits.length = 0;
  const denied = async (file, how) => {
    calls.push(path.basename(file));
    if (path.basename(file).startsWith('clr-pool-')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    await fs.rm(file, how);
  };
  assert.deepEqual((await sweepClrDirectories(root, { remove: denied, wait: options().wait })).held, [
    'clr-pool-00000002-AbCd12',
  ]);
  assert.deepEqual([calls.filter((name) => name.startsWith('clr-pool-')).length, waits], [1, []]);
  const stopped = new AbortController();
  calls.length = 0;
  const swept = await sweepClrDirectories(root, {
    remove: refusedPools,
    signal: stopped.signal,
    wait: async (milliseconds, signal) => {
      waits.push(milliseconds);
      stopped.abort();
      signal.throwIfAborted();
    },
  });
  assert.deepEqual([swept, waits], [{ removed: [], held: ['clr-pool-00000002-AbCd12'], kept: [] }, [100]]);
});

test('a runtime closes while the removal of an old folder never ends, and the next start removes the folder', async (t) => {
  const { root: project } = await cache(t);
  const folder = 'clr-pool-0000000d-AbCd12',
    root = path.join(project, '.paqvilo/plugin-assemblies');
  await fs.mkdir(path.join(project, 'portal'));
  await fs.writeFile(path.join(project, 'portal/website.yml'), 'adx_websiteid: fixture\nadx_name: Invented site');
  await fs.mkdir(path.join(root, folder), { recursive: true });
  await fs.writeFile(path.join(root, folder, 'Contoso.Plugins.dll'), 'invented');
  const record = { host: lockHost(), pid: 2 ** 30, identity: 'ended' };
  await fs.writeFile(path.join(root, 'owner-0000000d.json'), JSON.stringify(record));
  const start = async () => {
    const app = await createSimulator({ sourceDir: path.join(project, 'portal'), projectRoot: project, watch: false });
    ownedFixture(t).add(() => app.close());
    return app;
  };
  const begun = Promise.withResolvers(),
    { rm } = fs;
  const stuck = t.mock.method(fs, 'rm', (file, options) => {
    if (path.basename(String(file)) !== folder) return rm(file, options);
    begun.resolve();
    return new Promise(() => {});
  });
  const app = await start();
  await begun.promise;
  await app.close();
  stuck.mock.restore();
  assert.deepEqual((await fs.readdir(root)).sort(), [folder, 'owner-0000000d.json'], 'the owner is still on record');
  const removed = t.mock.method(fs, 'rm');
  const next = await start();
  while ((await fs.readdir(root)).length) await delay(20);
  await next.close();
  assert.ok(removed.mock.calls.some(({ arguments: [file] }) => path.basename(String(file)) === folder));
});

test('processes that start at once leave the folders of each other alone', async (t) => {
  const { root, left } = await cache(t);
  await left('0000000a', { host: lockHost(), pid: 2 ** 30, identity: 'ended' });
  const starter = path.join(root, 'starter.mjs');
  await fs.writeFile(
    starter,
    `import fs from 'node:fs';
import { makeClrDirectory, releaseClrDirectory, sweepClrDirectories } from ${JSON.stringify(new URL('../lib/clr-cache-owner.mjs', import.meta.url).href)};
process.once('message', async (root) => {
  const own = [];
  for (let round = 0; round < 25; round++) {
    const sweep = sweepClrDirectories(root);
    const directory = makeClrDirectory(root, 'clr-pool-');
    fs.writeFileSync(directory + '/file', 'x');
    own.push(directory);
    if (round % 3 === 0) { fs.rmSync(own[0], { recursive: true }); releaseClrDirectory(own.shift()); }
    await sweep;
  }
  process.send(own.every((directory) => fs.existsSync(directory + '/file')));
});
setInterval(() => {}, 1000); // runs until it is killed
process.send('ready');
`,
  );
  const starters = Array.from({ length: 3 }, () => fork(starter));
  ownedFixture(t).add(() => starters.forEach((child) => child.kill('SIGKILL')));
  await Promise.all(starters.map((child) => once(child, 'message')));
  const answers = starters.map((child) => once(child, 'message'));
  for (const child of starters) child.send(root);
  assert.deepEqual(
    (await Promise.all(answers)).map(([intact]) => intact),
    [true, true, true],
  );
  assert.ok(!(await fs.readdir(root)).some((name) => name.includes('0000000a')), 'the ended owner is swept');
  const exits = starters.map((child) => once(child, 'exit'));
  for (const child of starters) child.kill('SIGKILL');
  await Promise.all(exits);
  await sweepClrDirectories(root);
  assert.deepEqual(await fs.readdir(root), ['starter.mjs']);
});

for (const [name, host] of [
  ['portal', {}],
  ['project', { sourceDir: undefined, runtime: { kind: 'dataverse-api' } }],
])
  test(
    `after a kill and a restart only the folders of running runtimes exist: ${name}`,
    { skip: CLR_SKIP },
    async (t) => {
      const { dir, options } = await clrProject(t, {
        types: ['Stamp'],
        source: `public sealed class Stamp : Step {
        protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
          ((Entity)ctx.InputParameters["Target"])["x_name"] = "Stamped";
        }
      }`,
        steps: [{ n: 20, type: 'Stamp', entity: 'x_item', stage: 20 }],
      });
      const initial = {
        version: 1,
        mappings: {
          x_item: { entitySet: 'x_items', idColumn: 'x_itemid', fields: { x_name: { dataverseType: 'nvarchar' } } },
        },
        tables: { x_item: [] },
        permissions: [],
        plugins: [],
      };
      const settings = { ...options, ...host, initial, projectRoot: dir };
      const root = path.join(dir, '.paqvilo', 'plugin-assemblies');
      const stamped = async (app, id) => {
        await app.store.create('x_item', { x_itemid: clrId(id) }, { admin: true });
        return app.store.tableRows('x_item').at(-1).x_name;
      };
      const folders = async () => (await fs.readdir(root)).sort();
      const start = async (stateFile) => {
        const app = await createSimulator({ ...settings, stateFile: path.join(dir, stateFile) });
        ownedFixture(t).add(() => app.close());
        return app;
      };
      // Another runtime of the same project keeps running through all of this.
      const other = await start('other.json');
      assert.equal(await stamped(other, 1), 'Stamped');
      const live = await folders();
      assert.equal(live.length, 3, 'the prepared assembly, the host and the owner record');

      const killed = fork(fileURLToPath(new URL('./support/clr-runtime-child.mjs', import.meta.url)));
      ownedFixture(t).add(() => killed.kill('SIGKILL'));
      killed.send({ ...settings, stateFile: path.join(dir, 'killed.json'), row: { x_itemid: clrId(2) } });
      assert.deepEqual(await once(killed, 'message'), ['Stamped', undefined]);
      const exited = once(killed, 'exit');
      killed.kill('SIGKILL');
      await exited;
      assert.equal((await folders()).length, 6);

      const app = await start('killed.json');
      assert.equal(await stamped(app, 3), 'Stamped');
      await app.close();
      assert.deepEqual(await folders(), live);
      assert.equal(await stamped(other, 4), 'Stamped');
      await other.close();
      assert.deepEqual(await folders(), []);
    },
  );

test('a start names the folders of an older version that a live process may use', async (t) => {
  const { root: dir } = await cache(t);
  const root = path.join(dir, '.paqvilo', 'plugin-assemblies');
  const prepared = path.join(root, `clr-${'b'.repeat(64)}-AbCd12`);
  // The older version: a Node.js process that started before it made the folder.
  await runningProcess(t);
  await fs.mkdir(prepared, { recursive: true });
  await fs.mkdir(path.join(dir, 'portal'));
  await fs.writeFile(path.join(dir, 'portal', 'website.yml'), 'adx_websiteid: fixture\nadx_name: Invented site');
  const app = await createSimulator({
    sourceDir: path.join(dir, 'portal'),
    stateFile: path.join(dir, 'state.json'),
    projectRoot: dir,
    port: 0,
    watch: false,
  });
  ownedFixture(t).add(() => app.close());
  // The sweep runs beside the start. The number of looks only bounds a failure.
  let kept;
  for (let look = 0; !kept && look < 400; look++) {
    await delay(25);
    const { diagnostics } = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
    kept = diagnostics.find((entry) => entry.code === 'PLUGIN_CLR_FOLDERS_KEPT');
  }
  assert.ok(kept, 'the kept folder is reported');
  const { severity, folders, message } = kept;
  assert.deepEqual([severity, folders], ['info', [prepared]]);
  assert.ok(message.startsWith(`1 CLR folder(s) in ${root} do not name the process that made them.`), message);
  assert.deepEqual(await fs.readdir(root), [path.basename(prepared)]);
});
