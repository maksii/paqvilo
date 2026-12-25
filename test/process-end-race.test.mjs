// @test-kind contract: a process that ends between two questions about it counts as ended.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ownedSessions, stopOwnedSessions, updateOwnedSessions } from '../lense/commands/mirage.mjs';
import { isAlive } from '../lense/process-identity.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { tempDir } from './fixture.mjs';

const PID = 4242;
const failure = (code) => Object.assign(new Error(code), { code });

/** isAlive() on Linux, where signal 0 gets `answers` in turn (an error code, or null) and /proc shows `stat`, or nothing. */
function aliveOnLinux(t, answers, stat) {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  const kill = t.mock.method(process, 'kill', () => {
    const code = answers.shift();
    if (code) throw failure(code);
    return true;
  });
  const read = t.mock.method(fs, 'readFileSync', () => {
    if (stat) return stat;
    throw failure('ENOENT');
  });
  try {
    return isAlive(PID);
  } finally {
    kill.mock.restore();
    read.mock.restore();
    Object.defineProperty(process, 'platform', platform);
  }
}

test('a process that is collected while its state is read has ended', (t) => {
  assert.equal(aliveOnLinux(t, [null, 'ESRCH']), false);
  assert.equal(aliveOnLinux(t, ['EPERM', 'ESRCH']), false);
});

test('a process that Linux is removing has ended, and one with a running thread has not', (t) => {
  const stat = (state, threads) => `${PID} (node (x)) ${[state, ...Array(16).fill(0), threads, 0, 12345].join(' ')}`;
  assert.equal(aliveOnLinux(t, [null], stat('X', 1)), false);
  assert.equal(aliveOnLinux(t, [null], stat('Z', 1)), false);
  assert.equal(aliveOnLinux(t, [null], stat('Z', 2)), true);
  assert.equal(aliveOnLinux(t, [null], stat('S', 1)), true);
});

test('a process whose state the system hides still runs', (t) => {
  assert.equal(aliveOnLinux(t, [null, null]), true);
  assert.equal(aliveOnLinux(t, ['EPERM', 'EPERM']), true);
});

/** The report of a stop of one recorded runtime, and the PIDs that are recorded after it. */
async function stopRecorded(t, { alive, identityOf, kill = () => {} }) {
  const root = await tempDir('paqvilo-end-race-');
  ownedFixture(t).remove(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = { ownershipFile: path.join(root, 'sessions.json'), discoveryRoot: path.join(root, 'simulator') };
  await updateOwnedSessions(paths, () => [{ pid: PID, processIdentity: 'recorded', ready: true }]);
  const report = await stopOwnedSessions({ paths, pids: [PID], alive, identityOf, kill });
  return { report, recorded: (await ownedSessions(paths)).map((entry) => entry.pid) };
}
const pidsOf = (entries) => entries.map((entry) => entry.pid);

test('a stop reports a runtime as stopped that is collected while the stop looks at it for the last time', async (t) => {
  let ended = false;
  // The wait and the check before SIGKILL see that it ended; the last look finds its number once more.
  const answers = [false, false, true];
  const { report, recorded } = await stopRecorded(t, {
    alive: () => !ended || (answers.shift() ?? false),
    identityOf: async () => (ended ? null : 'recorded'),
    kill: () => {
      ended = true;
    },
  });
  assert.deepEqual(answers, [], 'the last look was taken');
  assert.deepEqual(report.remaining, []);
  assert.deepEqual(pidsOf(report.stopped), [PID]);
  assert.deepEqual(recorded, []);
});

test('a stop prunes the record of a runtime that ends while its identity is read', async (t) => {
  let ended = false;
  const { report, recorded } = await stopRecorded(t, {
    alive: () => !ended,
    identityOf: async () => {
      ended = true;
      return null;
    },
  });
  assert.deepEqual(report.unverified, []);
  assert.deepEqual(pidsOf(report.pruned), [PID]);
  assert.deepEqual(recorded, []);
});

test('a stop keeps a runtime that runs on although its identity cannot be read', async (t) => {
  const { report, recorded } = await stopRecorded(t, { alive: () => true, identityOf: async () => null });
  assert.deepEqual(pidsOf(report.unverified), [PID]);
  assert.deepEqual(recorded, [PID]);
});
