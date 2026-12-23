// @test-kind contract: the process trees a killed owner left behind are ended only when they are proved to be its own.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { childGroupRecorder, endLeftoverGroups, endOrphanedGroups } from '../lense/child-groups.mjs';
import { isAlive, lockHost, START_TOKEN_OPTION } from '../lense/process-identity.mjs';
import { answersSignals, isRunning, SKIP_UNCOLLECTED, uncollectedProcess } from './helpers/process-state.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../mirage/testing/owned-fixture.mjs';

const MARKER = 'a'.repeat(32);
const OWNER = { host: 'linux/build', pid: 100, identity: 'owner-start' };
const GROUP = { name: 'worker', pid: 200, identity: 'worker-start', marker: MARKER };

async function stateFolder(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-groups-'));
  ownedFixture(t).remove(() => fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}
const folder = (stateDir) => path.join(stateDir, 'mirage', 'children');
const files = (stateDir) => (fs.existsSync(folder(stateDir)) ? fs.readdirSync(folder(stateDir)) : []);

async function recorded(t, { owner = OWNER, groups = [GROUP] } = {}) {
  const stateDir = await stateFolder(t);
  fs.mkdirSync(folder(stateDir), { recursive: true });
  fs.writeFileSync(path.join(folder(stateDir), '100-0123abcd.json'), JSON.stringify({ version: 1, owner, groups }));
  return stateDir;
}

const endGroup = (pid) => {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    /* it has ended */
  }
};

/** An invented process table: `running` maps a PID to { group, start, marker }. Signals listed in `ends` end the group. */
function processTable(running, { platform = 'linux', ends = ['SIGTERM', 'SIGKILL'] } = {}) {
  const table = new Map(Object.entries(running).map(([pid, entry]) => [Number(pid), entry]));
  const signals = [];
  let now = 0;
  return {
    signals,
    endOne: async (pid) => table.delete(pid),
    add: (pid, entry) => table.set(pid, entry),
    overrides: {
      platform,
      host: OWNER.host,
      isForeign: () => true,
      alive: (pid) => table.has(pid),
      over: async () => false,
      identityOf: async (pid) => table.get(pid)?.start ?? null,
      members: async (group) => [...table].filter(([, entry]) => entry.group === group).map(([pid]) => pid),
      carriesMarker: async (pids, marker) => pids.some((pid) => table.get(pid).marker === marker),
      kill(pid, signal) {
        signals.push([pid, signal]);
        if (ends.includes(signal)) for (const [id, entry] of table) if (entry.group === -pid) table.delete(id);
      },
      sleep: async (ms) => {
        now += ms;
      },
      now: () => now,
    },
  };
}

test('a group whose first process has its recorded start time is ended with everything in it', async (t) => {
  const stateDir = await recorded(t);
  const { signals, overrides } = processTable({
    200: { group: 200, start: 'worker-start' },
    201: { group: 200, start: 'later' },
  });
  assert.deepEqual(await endLeftoverGroups(stateDir, overrides), { ended: [{ name: 'worker', pid: 200 }], kept: [] });
  assert.deepEqual(signals, [[-200, 'SIGTERM']]);
  assert.deepEqual(files(stateDir), [], 'the record of an ended group is removed');
});

test('a group that ignores SIGTERM is killed after its grace', async (t) => {
  const stateDir = await recorded(t);
  const { signals, overrides } = processTable({ 200: { group: 200, start: 'worker-start' } }, { ends: ['SIGKILL'] });
  assert.equal((await endLeftoverGroups(stateDir, overrides)).ended.length, 1);
  assert.deepEqual(signals, [
    [-200, 'SIGTERM'],
    [-200, 'SIGKILL'],
  ]);
});

// @test-kind security: a reused process number must never lead to a signal for a process Paqvilo did not start.
test('a process that reuses the recorded number is never signalled', async (t) => {
  const stateDir = await recorded(t);
  const { signals, overrides } = processTable({ 200: { group: 200, start: 'another-start' } });
  assert.deepEqual(await endLeftoverGroups(stateDir, overrides), { ended: [], kept: [] });
  assert.deepEqual(signals, []);
  assert.deepEqual(files(stateDir), [], 'the recorded group is gone, so its record is removed');
});

test('a grandchild that outlives the first process is ended when it carries the marker of the tree', async (t) => {
  const stateDir = await recorded(t);
  const { signals, overrides } = processTable({ 201: { group: 200, start: 'later', marker: MARKER } });
  assert.equal((await endLeftoverGroups(stateDir, overrides)).ended.length, 1);
  assert.deepEqual(signals, [[-200, 'SIGTERM']]);
});

// @test-kind security: without proof of identity a process group is reported and left alone.
test('a group that cannot be identified is kept, reported and never signalled', async (t) => {
  const stateDir = await recorded(t);
  const { signals, overrides } = processTable({ 201: { group: 200, start: 'later', marker: 'b'.repeat(32) } });
  assert.deepEqual(await endLeftoverGroups(stateDir, overrides), { ended: [], kept: [{ name: 'worker', pid: 200 }] });
  assert.deepEqual(signals, []);
  assert.equal(files(stateDir).length, 1, 'the record stays for a later attempt');
});

test('the trees of a killed owner end by themselves, or are ended within three seconds', async () => {
  const cases = [
    // [when the service ends by itself, the signals that end it, the signals it gets, the longest time it may take]
    [200, [], [], 500],
    [Infinity, ['SIGTERM', 'SIGKILL'], ['SIGTERM'], 1000],
    [Infinity, ['SIGKILL'], ['SIGTERM', 'SIGKILL'], 3000],
  ];
  for (const [selfEnd, ends, expected, limit] of cases) {
    const { signals, overrides } = processTable({ 200: { group: 200, start: 'worker-start' } }, { ends });
    const members = async (group) => (overrides.now() >= selfEnd ? [] : overrides.members(group));
    await endOrphanedGroups({ file: null, groups: [GROUP] }, { ...overrides, members });
    assert.deepEqual(
      signals,
      expected.map((signal) => [-200, signal]),
    );
    assert.ok(overrides.now() < limit, `took ${overrides.now()} ms`);
  }
});

test('the rest of an identified group is ended after its first process, also when the system hides the marker', async (t) => {
  const running = () => ({ 200: { group: 200, start: 'worker-start' }, 201: { group: 200, start: 'later' } });
  const endsFirst = (processes) => ({
    ...processes.overrides,
    // Only the first process ends at SIGTERM.
    async kill(pid, signal) {
      if (signal === 'SIGTERM') await processes.endOne(200);
      processes.overrides.kill(pid, signal);
    },
  });
  const both = [
    [-200, 'SIGTERM'],
    [-200, 'SIGKILL'],
  ];
  const later = processTable(running(), { ends: ['SIGKILL'] });
  const stateDir = await recorded(t);
  assert.equal((await endLeftoverGroups(stateDir, endsFirst(later))).ended.length, 1);
  assert.deepEqual(later.signals, both);
  const orphaned = processTable(running(), { ends: ['SIGKILL'] });
  await endOrphanedGroups({ file: null, groups: [GROUP] }, endsFirst(orphaned));
  assert.deepEqual(orphaned.signals, both);
  // The first process ends by itself, before any signal.
  const selfEnded = processTable(running(), { ends: ['SIGKILL'] });
  const sleep = async (ms) => {
    await selfEnded.endOne(200);
    return selfEnded.overrides.sleep(ms);
  };
  await endOrphanedGroups({ file: null, groups: [GROUP] }, { ...selfEnded.overrides, sleep });
  assert.deepEqual(selfEnded.signals, both);
});

// @test-kind security: a number that another group took over during the grace gets no further signal.
test('a group number that was reused after the first signal is left alone', async () => {
  const processes = processTable({ 200: { group: 200, start: 'worker-start' }, 201: { group: 200, start: 'later' } });
  const kill = (pid, signal) => {
    processes.overrides.kill(pid, signal);
    processes.add(201, { group: 200, start: 'another' });
  };
  await endOrphanedGroups({ file: null, groups: [GROUP] }, { ...processes.overrides, kill });
  assert.deepEqual(processes.signals, [[-200, 'SIGTERM']]);
});

test(
  'a group is not taken for ended when the processes cannot be listed',
  { skip: process.platform === 'win32' },
  () => {
    const module = new URL('../lense/child-groups.mjs', import.meta.url).href;
    const script = `const { groupMembers } = await import(${JSON.stringify(module)}); console.log(await groupMembers(+process.argv[1]));`;
    const group = spawnSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).stdout.trim();
    const listed = spawnSync(process.execPath, ['--input-type=module', '-e', script, group], {
      encoding: 'utf8',
      env: { PATH: '/nonexistent' },
    });
    assert.match(listed.stdout, new RegExp(String.raw`\b${group}\b`), listed.stderr);
  },
);

// @test-kind security: the watchdog, like a later stop, signals only a group that is proved to be the recorded one.
test('the watchdog leaves a reused or unidentified group alone and keeps the record of the latter', async (t) => {
  const cases = [
    [{ 200: { group: 200, start: 'another-start' } }, GROUP, 0],
    [{ 201: { group: 200, start: 'later', marker: 'b'.repeat(32) } }, GROUP, 1],
    [{ 200: { group: 200, start: 'worker-start', marker: 'b'.repeat(32) } }, { ...GROUP, identity: null }, 1],
    [{ 1: { group: 1, start: 'worker-start' } }, { ...GROUP, pid: 1 }, 0],
  ];
  for (const [running, group, left] of cases) {
    const stateDir = await recorded(t);
    const [name] = files(stateDir);
    const { signals, overrides } = processTable(running);
    await endOrphanedGroups({ file: path.join(folder(stateDir), name), groups: [group] }, overrides);
    assert.deepEqual(signals, []);
    assert.equal(files(stateDir).length, left);
  }
});

test('a watchdog knows a tree before its start time is read, and is released with the last tree', async (t) => {
  const calls = [];
  const watchdog = () => {
    calls.push('started');
    return {
      announce() {},
      watch: ({ groups }) => calls.push(groups.map(({ pid, identity }) => [pid, identity])),
      release: () => calls.push('released'),
    };
  };
  const first = { pid: 300 };
  const second = { pid: 301 };
  for (const stateDir of [await stateFolder(t), null]) {
    calls.length = 0;
    const recorder = childGroupRecorder(stateDir, { platform: 'linux', identityOf: () => 'start', watchdog });
    recorder.add(first, 'worker', recorder.launch());
    recorder.add(second, 'other', recorder.launch());
    recorder.remove(first);
    recorder.remove(first);
    recorder.remove(second);
    assert.deepEqual(calls, [
      'started',
      [[300, null]],
      [[300, 'start']],
      [
        [300, 'start'],
        [301, null],
      ],
      [
        [300, 'start'],
        [301, 'start'],
      ],
      [[301, 'start']],
      'released',
    ]);
  }
  const windows = childGroupRecorder(null, { platform: 'win32', watchdog: () => assert.fail('the wrapper does it') });
  windows.add(first, 'worker', windows.launch());
  windows.remove(first);
});

test('a watchdog holds the marker of a tree before the tree starts, and a start that fails releases it', () => {
  const calls = [];
  const note = (name) => (trees) => calls.push([name, trees?.starting, trees?.groups.map(({ pid }) => pid)]);
  const watchdog = () => ({ announce: note('announce'), watch: note('watch'), release: note('release') });
  const recorder = childGroupRecorder(null, { platform: 'linux', identityOf: () => 'start', watchdog });
  const first = recorder.launch();
  const second = recorder.launch();
  assert.deepEqual(calls.splice(0), [
    ['announce', [first.marker], []],
    ['announce', [first.marker, second.marker], []],
  ]);
  const child = { pid: 300 };
  recorder.add(child, 'worker', first);
  assert.deepEqual(calls.splice(0), [
    ['watch', [second.marker], [300]],
    ['watch', [second.marker], [300]],
  ]);
  recorder.remove(child);
  assert.deepEqual(calls.splice(0), [], 'the other tree is still being started');
  recorder.add({ pid: undefined }, 'other', second);
  assert.deepEqual(calls.splice(0), [['release', undefined, undefined]]);
});

test(
  'the watchdog ends a tree that was started but not yet noted, and nothing else that carries its marker',
  { skip: process.platform === 'win32' && 'process groups are POSIX' },
  async (t) => {
    const mark = childGroupRecorder(null, {
      platform: 'linux',
      watchdog: () => ({ announce() {}, watch() {}, release() {} }),
    }).launch();
    // The tree starts a process that leads a group of its own, as a detached runtime does.
    const script = `const child=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});
    child.once('spawn',()=>console.log(String(child.pid)));setInterval(()=>{},1000);`;
    const start = async (env) => {
      const child = spawn(process.execPath, ['-e', script], {
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, ...env },
      });
      ownedFixture(t).add(() => endGroup(child.pid));
      const own = Number(String((await once(child.stdout, 'data'))[0]));
      ownedFixture(t).add(() => endGroup(own));
      return [child.pid, own];
    };
    const [tree, detached] = await start(mark.env);
    const [other] = await start({ PAQVILO_PROCESS_MARKER: MARKER });
    await endOrphanedGroups({ file: null, groups: [], starting: [mark.marker] });
    assert.deepEqual(await Promise.all([tree, detached, other].map(isRunning)), [false, true, true]);
  },
);

test('the groups of a running owner are left alone, also when its start time cannot be read', async (t) => {
  for (const start of ['owner-start', null]) {
    const stateDir = await recorded(t);
    const { signals, overrides } = processTable({
      100: { group: 100, start },
      200: { group: 200, start: 'worker-start' },
    });
    assert.deepEqual(await endLeftoverGroups(stateDir, overrides), { ended: [], kept: [] });
    assert.deepEqual(signals, []);
    assert.equal(files(stateDir).length, 1);
  }
});

test('an owner number that another process reuses does not protect the left-over groups', async (t) => {
  const stateDir = await recorded(t);
  const { overrides } = processTable({
    100: { group: 100, start: 'another-start' },
    200: { group: 200, start: 'worker-start' },
  });
  assert.equal((await endLeftoverGroups(stateDir, overrides)).ended.length, 1);
});

// @test-kind security: process numbers of another computer on a shared folder mean nothing here.
test('a record of another host is neither acted on nor removed', async (t) => {
  const stateDir = await recorded(t, { owner: { ...OWNER, host: 'linux/other' } });
  const { signals, overrides } = processTable({ 200: { group: 200, start: 'worker-start' } });
  assert.deepEqual(await endLeftoverGroups(stateDir, overrides), { ended: [], kept: [] });
  assert.deepEqual(signals, []);
  assert.equal(files(stateDir).length, 1);
});

// @test-kind security: a damaged or edited record must not turn into kill(0), kill(-1) or a broadcast signal.
test('a record with an unusable process number or marker is ignored', async (t) => {
  for (const change of [{ pid: 1 }, { pid: 0 }, { pid: -5 }, { pid: '200' }, { marker: '' }, { marker: undefined }]) {
    const stateDir = await recorded(t, { groups: [{ ...GROUP, ...change }] });
    const { signals, overrides } = processTable({ 200: { group: 200, start: 'worker-start' } });
    assert.deepEqual(await endLeftoverGroups(stateDir, overrides), { ended: [], kept: [] });
    assert.deepEqual(signals, []);
  }
});

test('Windows ends the recorded wrapper with its tree, by the token on its command line', async (t) => {
  const outcomes = [
    ['ended', { ended: [{ name: 'worker', pid: 200 }], kept: [] }, 0],
    ['other', { ended: [], kept: [] }, 0],
    ['gone', { ended: [], kept: [] }, 0],
    ['refused', { ended: [], kept: [{ name: 'worker', pid: 200 }] }, 1],
    ['unread', { ended: [], kept: [{ name: 'worker', pid: 200 }] }, 1],
  ];
  for (const [answer, expected, left] of outcomes) {
    const stateDir = await recorded(t, { groups: [{ ...GROUP, identity: null }] });
    const { signals, overrides } = processTable({ 200: { group: 200 } }, { platform: 'win32' });
    const asked = [];
    const report = await endLeftoverGroups(stateDir, {
      ...overrides,
      endWindowsTree: async (...args) => (asked.push(args), answer),
    });
    assert.deepEqual(report, expected, answer);
    assert.deepEqual(asked, [[200, MARKER]]);
    assert.deepEqual(signals, [], 'no POSIX group signal is sent on Windows');
    assert.equal(files(stateDir).length, left, answer);
  }
});

for (const [name, identity] of [
  ['with', OWNER.identity],
  ['without', null],
])
  test(`an owner ${name} a recorded start that ends while it is judged does not keep its trees`, async (t) => {
    const stateDir = await recorded(t, { owner: { ...OWNER, identity } });
    const { signals, overrides } = processTable({
      100: { group: 100, start: OWNER.identity },
      200: { group: 200, start: 'worker-start' },
    });
    // It answers the first question and has gone by the next, so that its start time can no longer be read.
    const answers = [true];
    const report = await endLeftoverGroups(stateDir, {
      ...overrides,
      alive: () => answers.shift() ?? false,
      identityOf: async (pid) => (pid === OWNER.pid ? null : overrides.identityOf(pid)),
    });
    assert.deepEqual(report, { ended: [{ name: 'worker', pid: 200 }], kept: [] });
    assert.deepEqual(signals, [[-200, 'SIGTERM']]);
    assert.deepEqual(files(stateDir), []);
  });

test('an owner whose start cannot be read while it runs keeps its trees', async (t) => {
  const stateDir = await recorded(t);
  const { signals, overrides } = processTable({
    100: { group: 100, start: null },
    200: { group: 200, start: 'worker-start' },
  });
  assert.deepEqual(await endLeftoverGroups(stateDir, overrides), { ended: [], kept: [] });
  assert.deepEqual(signals, []);
  assert.equal(files(stateDir).length, 1);
});

test('an owner that the system is still closing does not keep its trees', async (t) => {
  const stateDir = await recorded(t);
  const { overrides } = processTable({
    100: { group: 100, start: OWNER.identity },
    200: { group: 200, start: 'worker-start' },
  });
  const asked = [];
  const over = async (pid) => asked.push(pid) > 0;
  assert.deepEqual(await endLeftoverGroups(stateDir, { ...overrides, over }), {
    ended: [{ name: 'worker', pid: 200 }],
    kept: [],
  });
  assert.deepEqual(asked, [OWNER.pid]);
});

test('a recorder marks a Windows tree on the command line and a POSIX tree in its environment', async (t) => {
  const stateDir = await stateFolder(t);
  const windows = childGroupRecorder(stateDir, {
    platform: 'win32',
    identityOf: () => assert.fail('Windows start times are not read'),
  });
  const tree = windows.launch();
  assert.deepEqual(tree, { marker: tree.marker, env: {}, args: [START_TOKEN_OPTION, tree.marker] });
  const child = { pid: 300 };
  windows.add(child, 'worker', tree);
  const record = JSON.parse(fs.readFileSync(path.join(folder(stateDir), files(stateDir)[0]), 'utf8'));
  assert.deepEqual(record, {
    version: 1,
    owner: { host: lockHost(), pid: process.pid, identity: null },
    groups: [{ name: 'worker', pid: 300, identity: null, marker: tree.marker }],
  });
  windows.remove(child);
  assert.deepEqual(files(stateDir), [], 'a stopped tree leaves no record');
  const posix = childGroupRecorder(stateDir, { platform: 'linux' }).launch();
  assert.deepEqual(posix, { marker: posix.marker, env: { PAQVILO_PROCESS_MARKER: posix.marker }, args: [] });
});

test('a state folder that cannot be written neither fails a launch nor a stop', async (t) => {
  const stateDir = path.join(await stateFolder(t), 'blocked');
  fs.writeFileSync(stateDir, 'not a folder');
  const recorder = childGroupRecorder(stateDir, {
    platform: 'linux',
    identityOf: () => 'start',
    watchdog: () => ({ announce() {}, watch() {}, release() {} }),
  });
  const child = { pid: 300 };
  recorder.add(child, 'worker', recorder.launch());
  recorder.remove(child);
  assert.deepEqual(await endLeftoverGroups(stateDir), { ended: [], kept: [] });
});

test(
  'real process trees: the recorded one ends with its orphaned grandchild, an unrelated group survives',
  { skip: process.platform === 'win32' && 'process groups are POSIX; Windows ends the wrapper tree by its token' },
  async (t) => {
    const stateDir = await stateFolder(t);
    const recorder = childGroupRecorder(stateDir);
    const mark = recorder.launch();
    const script = `const {spawn}=require('node:child_process');
      const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
      console.log(String(child.pid));if(process.argv[1]==='leave')child.once('spawn',()=>process.exit(0));else setInterval(()=>{},1000);`;
    const start = (...args) =>
      spawn(process.execPath, ['-e', script, ...args], {
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        // Hosted CI forces colours, and console.log colours a number then: the PID is printed as a string.
        env: { ...process.env, FORCE_COLOR: '1', ...mark.env },
      });
    const owner = ownedFixture(t);
    // The first process of the recorded tree ends by itself, so only the marker can identify what is left of the group.
    const tree = start('leave');
    owner.add(() => {
      try {
        process.kill(-tree.pid, 'SIGKILL');
      } catch {
        /* ended by the code under test */
      }
    });
    recorder.add(tree, 'worker', mark);
    const [output] = await once(tree.stdout, 'data');
    const grandchild = Number(String(output));
    if (tree.exitCode === null) await once(tree, 'exit');
    assert.ok(isAlive(grandchild), 'the grandchild outlives its parent');
    const other = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' });
    owner.add(() => process.kill(-other.pid, 'SIGKILL'));
    // The owner of the record, this process, still runs: nothing may happen until it is recorded as gone.
    assert.deepEqual(await endLeftoverGroups(stateDir), { ended: [], kept: [] });
    const file = path.join(folder(stateDir), files(stateDir)[0]);
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    record.owner.identity = 'an owner that has ended';
    record.groups.push({ name: 'reused', pid: other.pid, identity: 'an earlier start', marker: 'c'.repeat(32) });
    fs.writeFileSync(file, JSON.stringify(record));
    assert.deepEqual(await endLeftoverGroups(stateDir), { ended: [{ name: 'worker', pid: tree.pid }], kept: [] });
    assert.equal(await isRunning(grandchild), false);
    assert.ok(isAlive(other.pid), 'a group whose number was reused is not signalled');
  },
);

test('a tree whose ended process nobody collects counts as ended', { skip: SKIP_UNCOLLECTED }, async (t) => {
  const stateDir = await stateFolder(t);
  const recorder = childGroupRecorder(stateDir, { pid: 2 ** 30 }); // an owner that does not run
  const mark = recorder.launch();
  const worker = await uncollectedProcess(t, mark.env);
  recorder.add({ pid: worker.pid }, 'worker', mark);
  await worker.stopParent();
  assert.deepEqual(await endLeftoverGroups(stateDir), { ended: [{ name: 'worker', pid: worker.pid }], kept: [] });
  assert.ok(answersSignals(worker.pid), 'nobody has collected it');
  assert.equal(await isRunning(worker.pid), false);
});

test('the trees of a killed owner that nobody has collected are ended', { skip: SKIP_UNCOLLECTED }, async (t) => {
  const stateDir = await stateFolder(t);
  const owner = await uncollectedProcess(t);
  const recorder = childGroupRecorder(stateDir, { pid: owner.pid });
  const mark = recorder.launch();
  const worker = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, ...mark.env },
  });
  const exited = once(worker, 'exit');
  ownedFixture(t).add(async () => {
    worker.kill('SIGKILL');
    await exited;
  });
  recorder.add(worker, 'worker', mark);
  assert.deepEqual(await endLeftoverGroups(stateDir), { ended: [], kept: [] }, 'the owner still runs');
  await owner.stopParent();
  await owner.end();
  assert.deepEqual(await endLeftoverGroups(stateDir), { ended: [{ name: 'worker', pid: worker.pid }], kept: [] });
  assert.deepEqual(files(stateDir), []);
  await exited;
});
