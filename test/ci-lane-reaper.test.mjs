// @test-kind tooling: a validation run ends the lane trees an interrupted earlier run left running
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { makeTemporaryDirectorySync, removeFixtureDirectory } from '../mirage/testing/owned-fixture.mjs';
import { endLaneTree, pruneRunFolders, reapLanes, runSteps } from '../scripts/ci.mjs';
import { acquireCiWorkspaceLease } from '../scripts/ci-workspace-lease.mjs';
import { isAlive, processIdentity, processIdentityAsync } from '../lense/process-identity.mjs';

// A lane root that starts a grandchild sharing its output, then prints the grandchild's PID as its readiness line.
const LANE_ROOT = [
  "const { spawn } = require('node:child_process');",
  "const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });",
  'console.log(String(grandchild.pid));',
  'setInterval(() => {}, 1000);',
].join('\n');

function fixture(t) {
  const directory = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paq-ci-lane-reaper-'));
  t.after(() => removeFixtureDirectory(directory));
  const runs = path.join(directory, '.paqvilo', 'ci', 'runs');
  const run = path.join(runs, 'run-1');
  fs.mkdirSync(run, { recursive: true });
  const write = (records) => fs.writeFileSync(path.join(run, 'lanes.json'), JSON.stringify(records));
  return { directory, runs, run, write };
}

/** A lane that stays alive until the sentinel file exists. It looks again and again: macOS can drop the event of a change
 * made just after a watch opened, and a lane that waits for that event alone never ends. */
function sentinelLane(sentinel) {
  return [
    "const fs = require('node:fs');",
    `const sentinel = ${JSON.stringify(sentinel)};`,
    'setInterval(() => { if (fs.existsSync(sentinel)) process.exit(0); }, 20);',
  ].join('\n');
}

/** Runs one validation step whose lane stays alive until `finish` is called. Its record lives in `runs/lanes.json`. */
function startLane(directory, runs, label, options = {}) {
  const sentinel = path.join(runs, `${label}.finish`);
  const running = runSteps([{ label, commands: [['-e', sentinelLane(sentinel)]] }], 1, {
    cwd: directory,
    logs: path.join(runs, 'logs'),
    ...options,
  });
  running.catch(() => {}); // reported by finish
  return {
    record: path.join(runs, 'lanes.json'),
    async finish() {
      fs.writeFileSync(sentinel, '');
      await running;
    },
  };
}

/** Resolves once `file` exists. */
async function waitForFile(file) {
  while (!fs.existsSync(file)) await delay(20);
}

test('a validation run ends the lane trees an interrupted earlier run left running', async (t) => {
  const { runs, run, write } = fixture(t);
  // detached as a lane is on POSIX: the lane leads its own process group, which the stop signals.
  const lane = spawn(process.execPath, ['-e', LANE_ROOT], {
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
  });
  t.after(() => lane.kill('SIGKILL'));
  const laneExited = once(lane, 'exit');
  const laneOutputClosed = once(lane.stdout, 'close');
  const [readiness] = await once(readline.createInterface({ input: lane.stdout }), 'line');
  const grandchild = Number(readiness);
  t.after(() => {
    try {
      process.kill(grandchild, 'SIGKILL');
    } catch {
      /* already ended */
    }
  });
  write([{ pid: lane.pid, identity: processIdentity(lane.pid), label: 'unit' }]);

  const stopped = [];
  await reapLanes(runs, {
    stopTree: (pid) => {
      stopped.push(pid);
      return endLaneTree(pid);
    },
  });

  assert.deepEqual(stopped, [lane.pid]);
  await laneExited;
  // The grandchild holds the lane's output pipe, so the pipe closes when the grandchild has exited.
  await laneOutputClosed;
  assert.equal(isAlive(grandchild) && !/\) Z /.test(readStat(grandchild)), false, 'the grandchild ended with its lane');
  assert.equal(fs.existsSync(path.join(run, 'lanes.json')), false, 'the record is removed once its tree has ended');
});

test('a lane record whose PID has another start identity is dropped and its process is not signalled', async (t) => {
  const { runs, run, write } = fixture(t);
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  t.after(() => unrelated.kill('SIGKILL'));
  const unrelatedExited = once(unrelated, 'exit');
  await once(unrelated, 'spawn');
  write([{ pid: unrelated.pid, identity: 'recorded-for-an-earlier-process', label: 'unit' }]);

  const stopped = [];
  await reapLanes(runs, {
    identityOf: () => 'the-identity-of-a-process-that-reused-the-pid',
    stopTree: (pid) => {
      stopped.push(pid);
      return endLaneTree(pid);
    },
  });

  assert.deepEqual(stopped, []);
  assert.equal(isAlive(unrelated.pid), true, 'the unrelated process is left running');
  assert.equal(fs.existsSync(path.join(run, 'lanes.json')), false, 'the stale record is dropped');
  unrelated.kill('SIGKILL');
  await unrelatedExited;
});

/** A process of this test that runs until the test ends it, with the promise of its exit. */
async function idleProcess(t) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  const exited = once(child, 'exit');
  t.after(async () => {
    child.kill('SIGKILL');
    await exited;
  });
  await once(child, 'spawn');
  return child;
}

test('a running lane whose start identity cannot be read keeps its record and its run folder, and is not signalled', async (t) => {
  // macOS reads the identity through ps and Linux through /proc; either read can fail while the process runs.
  for (const platform of ['darwin', 'linux']) {
    const { runs } = fixture(t);
    const run = path.join(runs, 'run-7-unread');
    fs.mkdirSync(run);
    const file = path.join(run, 'lanes.json');
    const lane = await idleProcess(t);
    const records = JSON.stringify([{ pid: lane.pid, identity: 'recorded-when-the-lane-started', label: 'unit' }]);
    fs.writeFileSync(file, records);
    const log = t.mock.method(console, 'log');
    const stopped = [];
    await reapLanes(runs, {
      platform,
      identityOf: () => null,
      stopTree: (pid) => {
        stopped.push(pid);
        return Promise.resolve();
      },
    });
    const messages = log.mock.calls.map((call) => String(call.arguments[0]));
    log.mock.restore();
    assert.deepEqual(stopped, [], platform);
    assert.equal(isAlive(lane.pid), true, `${platform}: the lane is left running`);
    assert.equal(fs.readFileSync(file, 'utf8'), records, `${platform}: its record is kept for the next run`);
    assert.deepEqual(pruneRunFolders(runs, { keep: 0, list: true }), [], `${platform}: its run folder is not removed`);
    assert.ok(
      messages.some((message) => message.includes(`pid ${lane.pid}`) && message.includes('cannot be read')),
      `${platform}: the unread lane is named in the log`,
    );
    assert.equal(
      messages.some((message) => message.includes('has since changed')),
      false,
      `${platform}: an unread identity is not reported as a changed one`,
    );
  }
});

test('a lane record entry that names no PID above 1 is removed, and nothing is ended from it', async (t) => {
  const { runs, run, write } = fixture(t);
  const file = path.join(run, 'lanes.json');
  const lane = await idleProcess(t);
  const identity = 'recorded-when-the-lane-started';
  write([
    { pid: 1, identity, label: 'the first process' },
    { pid: 0, identity, label: 'the group of this process' },
    { pid: -lane.pid, identity, label: 'a group' },
    { pid: lane.pid + 0.5, identity, label: 'a fraction' },
    { pid: String(lane.pid), identity, label: 'a text' },
    { identity, label: 'no number' },
    { pid: lane.pid, identity, label: 'a lane' },
  ]);
  const log = t.mock.method(console, 'log');
  const asked = [],
    stopped = [];
  await reapLanes(runs, {
    // Every PID answers with the recorded identity, so only the entry itself keeps a process from being ended.
    identityOf: (pid) => {
      asked.push(pid);
      return identity;
    },
    stopTree: (pid) => {
      stopped.push(pid);
      return Promise.resolve();
    },
  });
  assert.deepEqual(asked, [lane.pid], 'no identity is read for an entry without a valid PID');
  assert.deepEqual(stopped, [lane.pid], 'only the valid entry is ended');
  const reported = log.mock.calls.filter((call) =>
    String(call.arguments[0]).includes('name no process by a valid PID'),
  );
  assert.equal(reported.length, 1, 'the malformed entries are reported once');
  assert.match(String(reported[0].arguments[0]), /has 6 entries/);
  assert.equal(fs.existsSync(file), false, 'no entry is left');
});

test('the lane stop refuses a number that is no PID of a lane before it signals anything', async () => {
  // Zero, a fraction and a text signal nothing without the refusal either, so no process is at stake here. One and a
  // negative number are never given to the real stop: the test above keeps them from it.
  for (const pid of [0, 2.5, 'lane', null, undefined])
    await assert.rejects(
      endLaneTree(pid),
      { name: 'TypeError', message: /Refusing to end the lane tree/ },
      String(pid),
    );
});

// @test-kind contract: on Windows a recorded lane is ended through the held-handle helper and its answer decides the record
test('Windows lane reaping ends a lane through its held handle and keeps only records it could not end', async (t) => {
  for (const [answer, kept] of [
    ['ended', false],
    ['gone', false],
    ['other', false],
    ['refused', true],
    ['unread', true],
  ]) {
    const { runs, run, write } = fixture(t);
    const file = path.join(run, 'lanes.json');
    write([{ pid: process.pid, identity: 'recorded-identity', label: answer }]);
    const calls = [];
    await reapLanes(runs, {
      platform: 'win32',
      endRecorded: async (...args) => (calls.push(args), answer),
    });
    assert.deepEqual(calls, [[process.pid, 'recorded-identity', { tree: true }]], answer);
    const remaining = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).map(({ label }) => label) : [];
    assert.deepEqual(remaining, kept ? [answer] : [], answer);
  }
});

test('a validation lane is recorded while it runs, and its record is removed when it ends', async (t) => {
  const { directory, runs } = fixture(t);
  const lane = startLane(directory, runs, 'recorded');
  await waitForFile(lane.record);
  const [entry] = JSON.parse(fs.readFileSync(lane.record, 'utf8'));
  assert.equal(entry.label, 'recorded');
  assert.equal(typeof entry.identity, 'string', 'the record carries the lane process start identity');
  assert.equal(isAlive(entry.pid), true);
  await lane.finish();
  assert.equal(fs.existsSync(lane.record), false, 'the record is removed once the lane has ended');
});

test('a lane whose start identity cannot be read is logged and never recorded', async (t) => {
  const { directory, runs } = fixture(t);
  const log = t.mock.method(console, 'log');
  const lane = startLane(directory, runs, 'unidentified', { laneIdentity: async () => null });
  await lane.finish();
  assert.equal(fs.existsSync(lane.record), false, 'no record is written without an identity');
  const messages = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.ok(
    messages.some(
      (message) => message.includes('"unidentified" is not recorded') && message.includes('cannot be read'),
    ),
    'the unrecorded lane is named in the log',
  );
});

test('a lane of the current run is not reaped while it runs', async (t) => {
  const { directory, runs } = fixture(t);
  const lane = startLane(directory, runs, 'live');
  try {
    await waitForFile(lane.record);
    const [entry] = JSON.parse(fs.readFileSync(lane.record, 'utf8'));
    const stopped = [];
    await reapLanes(runs, {
      stopTree: (pid) => {
        stopped.push(pid);
        return endLaneTree(pid);
      },
    });
    assert.deepEqual(stopped, []);
    assert.equal(isAlive(entry.pid), true, 'the running lane is left alone');
    assert.equal(fs.existsSync(lane.record), true, 'its record is kept');
  } finally {
    await lane.finish();
  }
});

test('a corrupt lane record is logged once and removed, and nothing is ended from it', async (t) => {
  const { runs, run } = fixture(t);
  const file = path.join(run, 'lanes.json');
  fs.writeFileSync(file, '{"pid": ');
  const log = t.mock.method(console, 'log');
  const stopped = [];
  await reapLanes(runs, {
    stopTree: (pid) => {
      stopped.push(pid);
      return Promise.resolve();
    },
  });
  assert.deepEqual(stopped, []);
  assert.equal(fs.existsSync(file), false, 'the corrupt record is removed');
  const unreadable = log.mock.calls.filter((call) => String(call.arguments[0]).includes('is unreadable'));
  assert.equal(unreadable.length, 1, 'the corrupt record is reported once');
});

test('listing the run folders to remove changes no lane record and logs nothing', (t) => {
  const { runs } = fixture(t);
  const records = {
    'run-11-corrup': '{"pid": ',
    'run-12-nopids': JSON.stringify([{ pid: 1, identity: 'invented', label: 'unit' }]),
  };
  for (const [name, text] of Object.entries(records)) {
    fs.mkdirSync(path.join(runs, name));
    fs.writeFileSync(path.join(runs, name, 'lanes.json'), text);
  }
  const log = t.mock.method(console, 'log');
  const listed = pruneRunFolders(runs, { keep: 0, list: true });
  const logged = log.mock.callCount();
  log.mock.restore();
  for (const [name, text] of Object.entries(records)) {
    assert.ok(listed.includes(path.join(runs, name)), `${name} names no lane, so it is listed`);
    assert.equal(
      fs.readFileSync(path.join(runs, name, 'lanes.json'), 'utf8'),
      text,
      `${name}: its record is as it was`,
    );
  }
  assert.equal(logged, 0);
});

test('a member that inherited the lease does not reap the lanes of its owner', async (t) => {
  const { directory, runs } = fixture(t);
  const lane = startLane(directory, runs, 'owned');
  try {
    await waitForFile(lane.record);
    const [entry] = JSON.parse(fs.readFileSync(lane.record, 'utf8'));
    const stopped = [];
    await runSteps([], 1, {
      cwd: directory,
      logs: path.join(runs, 'logs'),
      // The marker an inherited member sees names the owner, which is another process.
      environment: { PAQ_CI_WORKSPACE_LEASE: JSON.stringify({ root: directory, pid: process.ppid, token: 'owner' }) },
      stopTree: (pid) => {
        stopped.push(pid);
        return endLaneTree(pid);
      },
    });
    assert.deepEqual(stopped, []);
    assert.equal(isAlive(entry.pid), true, 'the owner lane keeps running');
  } finally {
    await lane.finish();
  }
});

test('a lease whose owner has ended is taken over, and the orphaned lane it left is reaped', async (t) => {
  const { directory, runs } = fixture(t);
  const lock = path.join(directory, '.paqvilo', 'ci', 'workspace.lock');
  const ended = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore', windowsHide: true });
  await once(ended, 'exit');
  fs.mkdirSync(path.join(lock, 'members'), { recursive: true });
  fs.writeFileSync(
    path.join(lock, 'owner.json'),
    JSON.stringify({
      root: fs.realpathSync(directory),
      pid: ended.pid,
      token: 'ended-run',
      identity: 'the-identity-the-ended-owner-had',
    }),
  );
  const orphan = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: process.platform !== 'win32',
    stdio: 'ignore',
    windowsHide: true,
  });
  t.after(() => {
    try {
      orphan.kill('SIGKILL');
    } catch {
      /* already ended */
    }
  });
  const orphanExited = once(orphan, 'exit');
  await once(orphan, 'spawn');
  fs.writeFileSync(
    path.join(runs, 'lanes.json'),
    JSON.stringify([{ pid: orphan.pid, identity: processIdentity(orphan.pid), label: 'orphan' }]),
  );

  const environment = {};
  const release = await acquireCiWorkspaceLease(directory, environment);
  assert.equal(JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8')).pid, process.pid, 'taken over');
  await runSteps([], 1, { cwd: directory, logs: path.join(runs, 'logs'), environment });
  await orphanExited;
  assert.equal(fs.existsSync(path.join(runs, 'lanes.json')), false, 'the orphan record is removed');
  await release();
});

test('a lane that could not be ended keeps its record and run folder; the coverage directories of earlier runs go all the same', async (t) => {
  const { directory, runs } = fixture(t);
  const run = path.join(runs, 'run-3-kept00');
  fs.mkdirSync(path.join(run, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(run, 'logs', 'unit.log'), 'what the lane wrote so far');
  const lane = await idleProcess(t);
  const identity = 'recorded-when-the-lane-started';
  const records = JSON.stringify([{ pid: lane.pid, identity, label: 'unit' }]);
  fs.writeFileSync(path.join(run, 'lanes.json'), records);
  // Nothing reads a coverage directory, so the one of the lane that still runs is removed with the others.
  const temporary = path.join(directory, 'temporary');
  const checkout = createHash('sha256').update(fs.realpathSync(directory)).digest('hex').slice(0, 12);
  const leftover = path.join(temporary, `paqvilo-v8-coverage-${checkout}-left`);
  fs.mkdirSync(leftover, { recursive: true });
  fs.writeFileSync(path.join(leftover, 'coverage-1.json'), '{}');
  const log = t.mock.method(console, 'log');
  await runSteps([{ label: 'unit', commands: [{ args: ['-e', '0'], coverage: true }] }], 1, {
    cwd: directory,
    temporary,
    environment: { PAQ_CI_WORKSPACE_LEASE: JSON.stringify({ root: directory, pid: process.pid, token: 'owner' }) },
    identityOf: () => identity,
    stopTree: () => Promise.reject(new Error('the lane refused to end')),
  });
  const messages = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.ok(messages.some((message) => message.includes('did not end (the lane refused to end)')));
  assert.equal(isAlive(lane.pid), true);
  assert.equal(fs.readFileSync(path.join(run, 'lanes.json'), 'utf8'), records, 'the next run tries the lane again');
  assert.equal(fs.readFileSync(path.join(run, 'logs', 'unit.log'), 'utf8'), 'what the lane wrote so far');
  assert.deepEqual(fs.readdirSync(temporary), [], 'no coverage directory of the checkout is left');
});

// A closed terminal sends SIGHUP; the run stops for it as for an interrupt and a termination.
for (const [signal, exitCode] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
  ['SIGHUP', 129],
])
  test(`a run that gets ${signal} ends its lanes, removes their records and releases its lease before it exits`, (t) =>
    interruptedRun(t, signal, exitCode));

async function interruptedRun(t, signal, exitCode) {
  const { directory, runs } = fixture(t);
  const lock = path.join(directory, '.paqvilo', 'ci', 'workspace.lock');
  const ci = new URL('../scripts/ci.mjs', import.meta.url).href;
  const lease = new URL('../scripts/ci-workspace-lease.mjs', import.meta.url).href;
  // Wait for both workers to own a running lane before interrupting. Give the scheduler time to finish
  // before releasing the lease, so a lane wrongly started on close cannot escape detection at process exit.
  const script = `
    import fs from 'node:fs';
    import path from 'node:path';
    import { setTimeout as delay } from 'node:timers/promises';
    import { acquireCiWorkspaceLease } from ${JSON.stringify(lease)};
    import { endOnShutdown, runSteps } from ${JSON.stringify(ci)};
    const directory = ${JSON.stringify(directory)};
    const runs = ${JSON.stringify(runs)};
    const record = path.join(runs, 'lanes.json');
    const environment = {};
    const release = await acquireCiWorkspaceLease(directory, environment);
    // On POSIX a graceful stop can return zero. Even then the next command in that lane must not run.
    const active = ['-e', [
      'process.on("SIGTERM", () => process.exit(0));',
      'require("node:fs").writeFileSync(process.pid + ".ready", "");',
      'setInterval(() => {}, 1000);',
    ].join(' ')];
    const queued = ['-e', 'require("node:fs").writeFileSync("unexpected", "")'];
    const steps = [
      { label: 'first', commands: [active, queued] },
      { label: 'second', commands: [active, queued] },
      { label: 'queued', commands: [queued] },
      { label: 'exclusive', commands: [queued], exclusive: true },
    ];
    endOnShutdown(async () => {
      fs.writeSync(1, 'outcome ' + await running + '\\n');
      await release();
    });
    const running = runSteps(steps, 2, {
      cwd: directory,
      logs: path.join(runs, 'logs'),
      environment,
    }).then(() => 'completed', (error) => error.message);
    let lanes;
    for (;;) {
      lanes = fs.existsSync(record) ? JSON.parse(fs.readFileSync(record, 'utf8')) : [];
      if (lanes.length === 2 && lanes.every(({ pid }) => fs.existsSync(path.join(directory, pid + '.ready')))) break;
      await delay(20);
    }
    for (const lane of lanes) fs.writeSync(1, 'lane-pid ' + lane.pid + '\\n');
    // The system ends a process that does not listen for the signal, and its lanes run on. Here that is reported and
    // the run is interrupted instead, so the lanes of a failed test end too.
    const signal = ${JSON.stringify(signal)};
    if (process.listenerCount(signal)) process.emit(signal, signal);
    else {
      fs.writeSync(1, 'unhandled ' + signal + '\\n');
      process.emit('SIGINT', 'SIGINT');
    }
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  let errors = '';
  child.stderr.on('data', (chunk) => (errors += chunk));
  const [code] = await once(child, 'close');
  const lanePids = Array.from(output.matchAll(/^lane-pid (\d+)$/gm), (match) => Number(match[1]));
  assert.equal(new Set(lanePids).size, 2, `the child reported both lane PIDs ${errors}`);
  assert.doesNotMatch(output, /^unhandled /m, `the run listens for ${signal}`);
  assert.equal(code, exitCode, `the run exits with the ${signal} code`);
  for (const pid of lanePids) {
    assert.ok(Number.isInteger(pid) && pid > 0);
    assert.equal(isAlive(pid), false, 'its lane tree has ended');
  }
  assert.match(output, /^outcome Validation interrupted\.$/m);
  assert.equal(fs.existsSync(path.join(directory, 'unexpected')), false, 'no further command runs');
  assert.deepEqual(
    fs.readdirSync(path.join(runs, 'logs')).sort((a, b) => a.localeCompare(b)),
    ['first.log', 'second.log'],
    'no queued work starts',
  );
  assert.equal(fs.existsSync(path.join(runs, 'lanes.json')), false, 'its lane record is removed');
  assert.equal(fs.existsSync(lock), false, 'its workspace lease is released');
}

/** The /proc stat line of a process, or '' where /proc is not available. */
function readStat(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return '';
  }
}

test('the asynchronous process identity read agrees with the synchronous one', async () => {
  const identity = processIdentity(process.pid);
  assert.match(identity, /\S/, 'this process has a readable identity');
  assert.equal(await processIdentityAsync(process.pid), identity);
  assert.equal(await processIdentityAsync(0), null);
});
