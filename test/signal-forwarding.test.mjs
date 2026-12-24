// @test-kind contract: the shutdown signal counter gives every long-running command the same first, absorbed and forced-exit rule
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  exitStatus,
  forwardTerminationSignals,
  guardShutdownSignals,
  onShutdownSignals,
  shutdownSignalCounter,
} from '../lense/signal-forwarding.mjs';
import { registerRuntimeShutdown } from '../mirage/lib/runtime-shutdown.mjs';

function childRecorder() {
  const kills = [];
  return { kills, child: { kill: (signal) => kills.push(signal) } };
}

function counterWithRecords() {
  const records = { first: [], lines: [], exits: [] };
  const onSignal = shutdownSignalCounter({
    onFirst: (signal) => records.first.push(signal),
    write: (line) => records.lines.push(line),
    exit: (code) => records.exits.push(code),
  });
  return { onSignal, records };
}

test('the first shutdown signal runs the first-signal action once with its name', () => {
  const { onSignal, records } = counterWithRecords();
  onSignal('SIGINT');
  assert.deepEqual(records.first, ['SIGINT']);
  assert.deepEqual(records.lines, []);
  assert.deepEqual(records.exits, []);
});

test('a second shutdown signal is absorbed without running the first-signal action again', () => {
  const { onSignal, records } = counterWithRecords();
  onSignal('SIGINT');
  onSignal('SIGTERM');
  assert.deepEqual(records.first, ['SIGINT']);
  assert.deepEqual(records.lines, []);
  assert.deepEqual(records.exits, []);
});

test('a third SIGINT writes the forced-exit line and exits with 130', () => {
  const { onSignal, records } = counterWithRecords();
  onSignal('SIGINT');
  onSignal('SIGINT');
  onSignal('SIGINT');
  assert.deepEqual(records.first, ['SIGINT']);
  assert.deepEqual(records.lines, ['Forced exit: cleanup did not finish.']);
  assert.deepEqual(records.exits, [130]);
});

test('a third SIGTERM exits with 143 and the first-signal action is not run again', () => {
  const { onSignal, records } = counterWithRecords();
  onSignal('SIGTERM');
  onSignal('SIGTERM');
  onSignal('SIGTERM');
  assert.deepEqual(records.first, ['SIGTERM']);
  assert.deepEqual(records.lines, ['Forced exit: cleanup did not finish.']);
  assert.deepEqual(records.exits, [143]);
});

test('on POSIX a terminal SIGINT is not forwarded to the child, because the process group already delivers it', () => {
  const source = new EventEmitter();
  const { kills, child } = childRecorder();
  const stop = forwardTerminationSignals(child, { platform: 'linux', source });
  source.emit('SIGINT');
  assert.deepEqual(kills, []);
  stop();
  assert.equal(source.listenerCount('SIGINT'), 0);
  assert.equal(source.listenerCount('SIGTERM'), 0);
});

test('on POSIX a SIGTERM is forwarded to the child exactly once with the same signal', () => {
  const source = new EventEmitter();
  const { kills, child } = childRecorder();
  const stop = forwardTerminationSignals(child, { platform: 'linux', source });
  source.emit('SIGTERM');
  assert.deepEqual(kills, ['SIGTERM']);
  stop();
});

test('on Windows neither SIGINT nor SIGTERM is forwarded to the child', () => {
  const source = new EventEmitter();
  const { kills, child } = childRecorder();
  const stop = forwardTerminationSignals(child, { platform: 'win32', source });
  source.emit('SIGINT');
  source.emit('SIGTERM');
  assert.deepEqual(kills, []);
  stop();
});

test('on Windows the wrapper stays until its child has ended after Ctrl+C, Ctrl+Break and a closed window', () => {
  const source = new EventEmitter();
  const { kills, child } = childRecorder();
  const stop = forwardTerminationSignals(child, { platform: 'win32', source });
  // Without a listener the system ends the wrapper, and its child with it.
  for (const signal of ['SIGINT', 'SIGBREAK', 'SIGHUP']) assert.equal(source.emit(signal, signal), true, signal);
  assert.deepEqual(kills, []);
  stop();
  assert.deepEqual(source.eventNames(), []);
});

test('Ctrl+Break and a closed window ask for a shutdown on Windows; elsewhere Ctrl+Break does not exist', () => {
  const heard = (platform) => {
    const source = new EventEmitter();
    const signals = [];
    const stop = onShutdownSignals((signal) => signals.push(signal), { source, platform });
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) source.emit(signal, signal);
    stop();
    assert.deepEqual(source.eventNames(), []);
    return signals;
  };
  assert.deepEqual(heard('win32'), ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']);
  assert.deepEqual(heard('linux'), ['SIGINT', 'SIGTERM', 'SIGHUP']);
});

test('a third Ctrl+Break forces the exit with the status of that signal', () => {
  const { onSignal, records } = counterWithRecords();
  for (let count = 0; count < 3; count++) onSignal('SIGBREAK');
  assert.deepEqual(records.exits, [149]);
});

/** A schedule whose timers fire only when the test says so. */
function heldTimers() {
  const timers = new Set();
  return {
    timers,
    schedule(callback, ms) {
      const timer = { callback, ms };
      timers.add(timer);
      return () => timers.delete(timer);
    },
    fire() {
      for (const timer of [...timers]) {
        timers.delete(timer);
        timer.callback();
      }
    },
  };
}

test('on POSIX a terminal signal reaches a child that still runs after its grace exactly once', () => {
  for (const signal of ['SIGINT', 'SIGHUP']) {
    const source = new EventEmitter();
    const { kills, child } = childRecorder();
    const clock = heldTimers();
    const stop = forwardTerminationSignals(child, { platform: 'linux', source, schedule: clock.schedule });
    source.emit(signal);
    source.emit(signal);
    assert.deepEqual([kills.length, clock.timers.size], [0, 1], 'the child first gets its grace');
    clock.fire();
    source.emit(signal);
    clock.fire();
    assert.deepEqual(kills, [signal]);
    stop();
    assert.equal(source.listenerCount(signal), 0);
  }
});

test('on POSIX a child that ends within the grace gets no forwarded signal', () => {
  const source = new EventEmitter();
  const { kills, child } = childRecorder();
  const clock = heldTimers();
  const stop = forwardTerminationSignals(child, { platform: 'linux', source, schedule: clock.schedule });
  source.emit('SIGINT');
  stop();
  clock.fire();
  assert.deepEqual(kills, []);
});

test('a process ended by a hang-up reports 129', () => {
  assert.equal(exitStatus(null, 'SIGHUP'), 129);
  assert.equal(exitStatus(null, 'SIGINT'), 130);
  assert.equal(exitStatus(null, 'SIGTERM'), 143);
  assert.equal(exitStatus(null, 'SIGKILL'), 1);
  assert.equal(exitStatus(0, null), 0);
});

test('repeated hang-ups of one closing terminal never force the exit', () => {
  const { onSignal, records } = counterWithRecords();
  for (let count = 0; count < 5; count++) onSignal('SIGHUP');
  assert.deepEqual(records, { first: ['SIGHUP'], lines: [], exits: [] });
});

test('a hang-up interrupts guarded work, and a lost terminal does not end its cleanup', async () => {
  const source = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
  await guardShutdownSignals(
    async (signal) => {
      source.emit('SIGHUP');
      assert.equal(signal.aborted, true);
      // Without a listener this event would be thrown, as a write to a closed terminal is in a real process.
      source.stdout.emit('error', new Error('EIO'));
      source.stderr.emit('error', new Error('EIO'));
    },
    () => {},
    { source, exit: () => assert.fail('the work ends by itself') },
  );
  assert.equal(source.listenerCount('SIGHUP'), 0);
});

test('a runtime closes once on repeated signals and keeps them handled until it has closed', async () => {
  const owner = Object.assign(new EventEmitter(), { stderr: { write: () => {} } });
  const { promise: closed, resolve } = Promise.withResolvers();
  const closing = Promise.withResolvers();
  let closes = 0;
  const exits = [];
  const shutdown = registerRuntimeShutdown({
    owner,
    discovery: 'no-such-discovery.json',
    close: () => {
      closes++;
      closing.resolve();
      return closed;
    },
    exit: (code) => exits.push(code),
  });
  owner.emit('SIGINT');
  owner.emit('SIGINT');
  await closing.promise;
  assert.equal(closes, 1);
  assert.equal(owner.listenerCount('SIGINT'), 1, 'the default action would end the process during its cleanup');
  resolve();
  await shutdown.stop();
  await new Promise((done) => setImmediate(done));
  assert.deepEqual([closes, exits], [1, [0]]);
  assert.equal(owner.listenerCount('SIGINT') + owner.listenerCount('SIGTERM') + owner.listenerCount('SIGHUP'), 0);
});
