// @test-kind contract: a remembered start time of a process ID answers for a record only where a new read could not answer otherwise (it is later than the record allows, or the record is too new for any later start), each record is compared by its own time, and a process ID that another program took is read anew instead of being judged the recorded owner
import assert from 'node:assert/strict';
import test from 'node:test';
import { recordedPidReused, startedLater } from '../lense/mirage-ownership.mjs';

const HOUR = 3_600_000;
/** A reader of start times that answers `started()` and counts its reads; every test has its own reader and PID. */
function reader(started) {
  const reads = [];
  const startTimeOf = async (pid) => {
    reads.push(pid);
    return started();
  };
  return { reads, options: { platform: 'win32', startTimeOf } };
}

test('the records one runner rewrites under its process ID share one read of its start time while they are new', async (t) => {
  const pid = 910_001;
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const began = now - HOUR;
  const { reads, options } = reader(() => began);
  assert.equal(await recordedPidReused(pid, began + 1_000, options), false, 'the runner itself');
  // The runner rewrites its record, and a page asks about each within the two seconds in which a process that started
  // after the record still counts as its own: no program can have started later than that yet.
  for (const step of [1, 2, 3]) {
    t.mock.timers.setTime(now + step * 3_000);
    assert.equal(await recordedPidReused(pid, now + step * 3_000 - 1_500, options), false, 'the runner itself');
    assert.equal(await recordedPidReused(pid, now + step * 3_000 - 2_000, options), false, 'two seconds old');
  }
  assert.equal(reads.length, 1);
  // Another process is read for itself, however new its record is.
  assert.equal(await recordedPidReused(pid + 1, now + 9_000, options), false);
  assert.deepEqual(reads, [pid, pid + 1]);
  // The remembered start lasts as long as an answer about one record: 30 seconds after its read the ID is read again.
  t.mock.timers.setTime(now + 30_000);
  assert.equal(await recordedPidReused(pid, now + 29_000, options), false);
  assert.deepEqual(reads, [pid, pid + 1, pid]);
});

test('each record is compared with the remembered start by its own time', async () => {
  const pid = 910_011;
  const began = Date.now() - HOUR;
  const { reads, options } = reader(() => began);
  assert.equal(await startedLater(pid, began + 1_000, options), false, 'written by this process');
  // Records of the process that had this ID before: the remembered start is later than their time allows, and so is
  // the start of any program that got the ID since.
  assert.equal(await startedLater(pid, began - HOUR, options), true);
  assert.equal(await startedLater(pid, began - 2_001, options), true);
  assert.equal(reads.length, 1);
  // Up to two seconds after a record's time is no later start; that record is old, so the ID is read for it.
  assert.equal(await startedLater(pid, began - 2_000, options), false);
  assert.equal(reads.length, 2);
});

test('a start that cannot be read is not remembered, and proves nothing', async () => {
  const pid = 910_021;
  const written = Date.now() - HOUR;
  let started = null;
  const { reads, options } = reader(() => started);
  assert.equal(await startedLater(pid, written, options), false);
  // A record written just now is asked about as well: nothing is remembered that could answer for it.
  assert.equal(await startedLater(pid, Date.now(), options), false);
  assert.equal(reads.length, 2);
  started = written + 60_000;
  assert.equal(await startedLater(pid, written + 1, options), true);
  assert.equal(reads.length, 3);
});

test('another reader of start times does not answer from what the first one read', async () => {
  const pid = 910_031;
  const written = Date.now() - HOUR;
  const first = reader(() => written - 5_000);
  const second = reader(() => written + 60_000);
  assert.equal(await startedLater(pid, written, first.options), false);
  assert.equal(await startedLater(pid, written + 1, second.options), true);
  assert.deepEqual([first.reads.length, second.reads.length], [1, 1]);
});

test('a process ID that ended and was taken by another program within 30 seconds is not judged the recorded owner', async (t) => {
  const pid = 910_041;
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const runner = now - HOUR;
  let started = runner;
  const { reads, options } = reader(() => started);
  const records = { first: runner + 1_000, rewritten: now - 10_000, last: now - 5_000 };
  assert.equal(await startedLater(pid, records.first, options), false, 'the runner itself');
  assert.equal(reads.length, 1);
  // The runner ends and another program gets its ID: the start of that ID is a later one from now on.
  started = now + 1_000;
  t.mock.timers.setTime(now + 4_000);
  // The remembered start of the runner is not later than the rewritten record, but the record is older than two
  // seconds: a later program can have the ID, so the ID is read, and the program that has it is not the owner.
  assert.equal(await startedLater(pid, records.rewritten, options), true);
  assert.equal(reads.length, 2);
  // The start read just now also answers for the other records of the runner, without another read: the one asked about
  // before, and one never asked about.
  assert.equal(await startedLater(pid, records.first, options), true);
  assert.equal(await startedLater(pid, records.last, options), true);
  // What the new program records itself is its own: its start is not later than its record, which is new.
  assert.equal(await startedLater(pid, now + 3_000, options), false);
  assert.equal(reads.length, 2);
  // An ID that was found reused stays so.
  t.mock.timers.setTime(now + 120_000);
  assert.equal(await startedLater(pid, records.first, options), true);
  assert.equal(reads.length, 2);
});
