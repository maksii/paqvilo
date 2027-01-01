// @test-kind contract: ending a command ends every process it started and no other one, on an invented process table.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { endProcessTree, processTable } from '../lense/process-tree.mjs';
import { statLine } from './helpers/process-state.mjs';

const ENVIRONMENT = 'PAQVILO_STAGE_MARKER=' + 'a'.repeat(32);
const row = (pid, ppid, pgid, extra = {}) => ({
  pid,
  ppid,
  pgid,
  started: `start-${pid}`,
  ended: false,
  marked: false,
  ...extra,
});
const pids = (rows) => rows.map(({ pid }) => pid).sort((a, b) => a - b);

/** `ends` names the signals each PID ends on; by default SIGTERM and SIGKILL. */
function system(rows, { ends = {}, platform = 'darwin', windowsAnswer = 'ended' } = {}) {
  let table = rows;
  let now = 0;
  const signals = [];
  return {
    signals,
    overrides: {
      platform,
      table: async ({ environment }) => {
        assert.equal(environment, ENVIRONMENT);
        return table;
      },
      kill(pid, signal) {
        signals.push([pid, signal]);
        if (!(ends[pid] ?? ['SIGTERM', 'SIGKILL']).includes(signal)) return;
        // Its children go to the first process of the system.
        table = table
          .filter((entry) => entry.pid !== pid)
          .map((entry) => (entry.ppid === pid ? { ...entry, ppid: 1 } : entry));
      },
      endWindowsTree: async (pid) => {
        signals.push([pid, 'tree']);
        return windowsAnswer;
      },
      sleep: async (ms) => {
        now += ms;
      },
      now: () => now,
    },
    left: () => pids(table),
  };
}

const signalled = ({ signals }) => signals.map(([pid]) => pid).sort((a, b) => a - b);

test('the tree holds children, processes of its groups, and marked ones whose parent has gone', async () => {
  const processes = system([
    row(1, 0, 1),
    row(200, 50, 200),
    row(201, 200, 200),
    row(300, 201, 300), // a browser in its own group
    row(301, 1, 300), // of the browser's group, its parent has gone
    row(400, 1, 400, { marked: true }),
    row(500, 50, 500), // another command of the same runner
    row(process.pid, 50, 50, { marked: true }),
  ]);
  await endProcessTree(200, { environment: ENVIRONMENT, graceMs: 300 }, processes.overrides);
  assert.deepEqual(signalled(processes), [200, 201, 300, 301, 400]);
});

test('an ended process still links its children and gets no signal itself', async () => {
  const processes = system([row(1, 0, 1), row(200, 50, 200, { ended: true }), row(201, 200, 201)]);
  await endProcessTree(200, { environment: ENVIRONMENT, graceMs: 300 }, processes.overrides);
  assert.deepEqual(signalled(processes), [201]);
});

test('a PID that another program took over after the first signal is left alone', async () => {
  const processes = system([row(200, 50, 200), row(300, 200, 300)]);
  const reused = [row(1, 0, 1), row(200, 50, 500, { started: 'later' }), row(300, 1, 300, { started: 'later' })];
  let readings = 0;
  const { table } = processes.overrides;
  processes.overrides.table = async (options) => (readings++ ? reused : table(options));
  await endProcessTree(200, { environment: ENVIRONMENT, graceMs: 0 }, processes.overrides);
  assert.equal(readings, 2);
  assert.deepEqual(signalled(processes), [200, 300]);
});

test('a process that ignores SIGTERM is killed after the grace period, also when its parent ended first', async () => {
  const processes = system([row(1, 0, 1), row(200, 50, 200), row(300, 200, 300), row(500, 50, 500)], {
    ends: { 300: ['SIGKILL'] },
  });
  await endProcessTree(200, { environment: ENVIRONMENT, graceMs: 300 }, processes.overrides);
  assert.deepEqual(processes.signals, [
    [200, 'SIGTERM'],
    [300, 'SIGTERM'],
    [300, 'SIGKILL'],
  ]);
  assert.deepEqual(processes.left(), [1, 500]);
});

test('a process that cannot be ended, or a table that cannot be read, is an error', async () => {
  const stuck = system([row(1, 0, 1), row(200, 50, 200)], { ends: { 200: [] } });
  await assert.rejects(
    endProcessTree(200, { environment: ENVIRONMENT, graceMs: 0 }, stuck.overrides),
    /Processes 200 could not be ended/,
  );
  const unread = system([]);
  await assert.rejects(
    endProcessTree(200, { environment: ENVIRONMENT, graceMs: 0 }, unread.overrides),
    /could not be listed/,
  );
  assert.deepEqual(unread.signals, [[-200, 'SIGKILL']]);
});

test('a root that is no PID of a command is refused before the table is read or anything is signalled', async () => {
  // Processes that a tree led by the first process, or by its group, would take in.
  const rows = [row(1, 0, 1), row(60, 1, 1), row(61, 60, 61), row(200, 50, 200)];
  for (const platform of ['darwin', 'linux', 'win32'])
    for (const root of [1, 0, -1, -200, 1.5, '200', Number.NaN, Infinity, 2 ** 53, null, undefined]) {
      // An unread table gets the group of the root killed, so both a read and an unread one are tried.
      for (const table of [rows, []]) {
        const processes = system(table, { platform });
        let reads = 0;
        const read = processes.overrides.table;
        processes.overrides.table = (options) => {
          reads += 1;
          return read(options);
        };
        await assert.rejects(
          endProcessTree(root, { environment: ENVIRONMENT, graceMs: 0 }, processes.overrides),
          { name: 'TypeError', message: /Refusing to end the process tree/ },
          `${platform} ${String(root)}`,
        );
        assert.deepEqual(processes.signals, [], `${platform} ${String(root)}`);
        assert.equal(reads, 0, `${platform} ${String(root)}`);
        assert.deepEqual(processes.left(), pids(table));
      }
    }
  // The smallest PID a command can have still leads a tree that is ended.
  const smallest = system([row(1, 0, 1), row(2, 1, 2), row(3, 2, 2)]);
  await endProcessTree(2, { environment: ENVIRONMENT, graceMs: 0 }, smallest.overrides);
  assert.deepEqual(smallest.left(), [1]);
});

test('Windows ends the tree of the wrapper and reports a refusal', async () => {
  const options = { environment: ENVIRONMENT, graceMs: 5000 };
  for (const windowsAnswer of ['ended', 'gone']) {
    const processes = system([], { platform: 'win32', windowsAnswer });
    await endProcessTree(200, options, processes.overrides);
    assert.deepEqual(processes.signals, [[200, 'tree']]);
  }
  const refused = system([], { platform: 'win32', windowsAnswer: 'refused' });
  await assert.rejects(endProcessTree(200, options, refused.overrides), /could not be ended \(refused\)/);
});

test('the process table of this system lists this process', { skip: process.platform === 'win32' }, async () => {
  const own = (await processTable()).find(({ pid }) => pid === process.pid);
  assert.equal(own.ppid, process.ppid);
  assert.equal(own.ended, false);
  assert.ok(own.started);
});

for (const platform of ['linux', 'darwin'])
  test(`the process table of ${platform} tells running, ending and ended processes apart`, async (t) => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
    t.after(() => Object.defineProperty(process, 'platform', descriptor));
    if (platform === 'linux') {
      const lines = {
        // 0x400000 is another flag of the kernel (PF_RANDOMIZE), 0x4 the one of a process that is shutting down.
        '/proc/10/stat': statLine({ pid: 10, state: 'S', flags: 0x400000 }),
        '/proc/11/stat': statLine({ pid: 11, state: 'R', flags: 0x400004 }),
        '/proc/12/stat': statLine({ pid: 12, state: 'Z', flags: 0x400004 }),
      };
      t.mock.method(fs, 'readdirSync', () => ['10', '11', '12', 'self']);
      t.mock.method(fs, 'readFileSync', (file) => lines[file]);
    } else {
      const started = 'Mon Jan  5 10:00:00 2026';
      const stdout = `10 1 10 Ss+ ${started}\n11 1 11 ?E ${started}\n12 1 12 Z ${started}\n`;
      const list = t.mock.method(childProcess, 'execFile', (_file, _args, _options, done) => done(null, stdout));
      syncBuiltinESMExports();
      t.after(() => {
        list.mock.restore();
        syncBuiltinESMExports();
      });
    }
    const states = (await processTable()).map(({ pid, ended, ending }) => ({ pid, ended, over: ended || ending }));
    assert.deepEqual(states, [
      { pid: 10, ended: false, over: false },
      { pid: 11, ended: false, over: true },
      { pid: 12, ended: true, over: true },
    ]);
  });
