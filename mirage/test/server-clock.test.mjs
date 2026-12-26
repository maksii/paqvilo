// @test-kind contract: the clock a person moves and what a real scheduler does then (mirage/docs/time.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServerClock } from '../lib/server-clock.mjs';
import {
  createScheduler,
  fixedClock,
  onClockChange,
  realNow,
  releaseAllStamps,
  stampMs,
  systemClock,
  tokenNow,
} from '../lib/runtime-clock.mjs';

const DAY = 86_400_000;
const START = Date.parse('2026-08-12T10:00:00Z');
const advance = (scheduler, clock, by, options = {}) =>
  scheduler.advanceTo(clock.now() + by, {
    move: (ms) => clock.change({ offsetMs: ms - clock.real() }, 'advance'),
    ...options,
  });

test('an unmoved clock is the time of the computer', () => {
  const clock = createServerClock();
  assert.ok(Math.abs(clock.now() - Date.now()) < 50);
  assert.deepEqual([clock.moved, clock.frozen, clock.version], [false, false, 0]);
  assert.equal(clock.change({ offsetMs: 0 }, 'reset'), null, 'no change, no event');
});

test('one event for each change, after it', () => {
  const real = fixedClock(START);
  const clock = createServerClock({ real: real.now });
  const events = [];
  const stop = onClockChange(clock, (event) => events.push({ ...event, seen: clock.now() }));
  clock.change({ offsetMs: 3 * DAY }, 'shift');
  real.advance(1000);
  assert.equal(clock.now(), START + 3 * DAY + 1000, 'a moved time runs on');
  clock.change({ at: START }, 'set');
  real.advance(5000);
  assert.equal(clock.now(), START, 'a frozen time stands still');
  assert.equal(realNow(clock), START + 6000);
  stop();
  clock.change({ offsetMs: 0 }, 'reset');
  assert.deepEqual(events, [
    {
      previous: START,
      current: START + 3 * DAY,
      frozen: false,
      moved: true,
      reason: 'shift',
      version: 1,
      seen: START + 3 * DAY,
    },
    {
      previous: START + 3 * DAY + 1000,
      current: START,
      frozen: true,
      moved: true,
      reason: 'set',
      version: 2,
      seen: START,
    },
  ]);
  for (const other of [systemClock, fixedClock(START), () => 1, null])
    assert.equal(typeof onClockChange(other, assert.fail), 'function', 'a clock without changes');
});

test('tokens keep the time of the computer when the setting says so', () => {
  const clock = createServerClock({ real: () => START });
  clock.change({ offsetMs: DAY }, 'shift');
  assert.equal(tokenNow(clock), START + DAY);
  clock.setTokensReal(true);
  assert.equal(tokenNow(clock), START);
  assert.equal(tokenNow(fixedClock(7)), 7);
});

test('a step back that a person asked for is not held', () => {
  const clock = createServerClock({ real: () => START }),
    holder = {};
  stampMs(holder, clock);
  clock.change({ offsetMs: -2000 }, 'shift');
  assert.equal(stampMs(holder, clock), START, 'a small step back of the computer clock is held');
  releaseAllStamps();
  assert.equal(stampMs(holder, clock), START - 2000);
});

test('a jump runs what became due, a jump back makes it wait, and a frozen time starts nothing', async (t) => {
  const clock = createServerClock(),
    scheduler = createScheduler({ clock }),
    ran = [];
  t.after(() => scheduler.close());
  scheduler.schedule(() => ran.push('hour'), 3_600_000);
  scheduler.schedule(() => ran.push('day'), DAY);
  scheduler.schedule(() => ran.push('real'), 3_600_000, { real: true });
  clock.change({ offsetMs: 2 * 3_600_000 }, 'shift');
  await scheduler.drain();
  assert.deepEqual(ran, ['hour']);
  scheduler.schedule(() => ran.push('soon'), 30);
  clock.change({ at: clock.now() }, 'freeze');
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(ran, ['hour'], 'the time stands before the task');
  clock.change({ offsetMs: -DAY }, 'set');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(ran, ['hour'], 'a day more to wait');
  clock.change({ offsetMs: 3 * 3_600_000 }, 'set');
  await scheduler.drain();
  assert.deepEqual(ran, ['hour', 'soon']);
  assert.deepEqual(
    scheduler.pending().map(({ due }) => due > Date.now()),
    [true, true],
  );
});

test('advance runs due work in due order at its own time, with what that work queues', async (t) => {
  const clock = createServerClock({ real: () => START }),
    scheduler = createScheduler({ clock }),
    ran = [];
  t.after(() => scheduler.close());
  const note = (name) => ran.push([name, (clock.now() - START) / 3_600_000]);
  scheduler.schedule(() => note('third'), 3 * 3_600_000);
  scheduler.schedule(async () => {
    note('first');
    await new Promise((resolve) => setImmediate(resolve));
    scheduler.schedule(() => note('second'), 3_600_000);
  }, 3_600_000);
  scheduler.schedule(() => note('later'), 5 * 3_600_000);
  // A task that waits for one of its own does not hold up the others.
  scheduler.schedule(async () => {
    await new Promise((resolve) => scheduler.schedule(resolve, 2 * 3_600_000));
    note('resumed');
  }, 1000);
  const result = await advance(scheduler, clock, 4 * 3_600_000);
  assert.deepEqual(ran, [
    ['first', 1],
    ['second', 2],
    ['resumed', 2 + 1 / 3600],
    ['third', 3],
  ]);
  assert.deepEqual(result, { ran: 5, skipped: [] });
  assert.equal(clock.now(), START + 4 * 3_600_000);
  assert.equal(scheduler.pending().length, 1);
});

test('a year ahead runs a recurrence up to the bound and once more at the end', async (t) => {
  const clock = createServerClock({ real: () => START }),
    scheduler = createScheduler({ clock }),
    ran = [];
  t.after(() => scheduler.close());
  let single = 0;
  const arm = () => {
    const next = START + (Math.floor((clock.now() - START) / 3_600_000) + 1) * 3_600_000;
    scheduler.schedule(
      () => {
        ran.push(clock.now());
        arm();
      },
      next - clock.now(),
      { name: 'hourly', recurrence: 'hourly' },
    );
  };
  arm();
  scheduler.schedule(() => (single = clock.now()), 200 * DAY);
  const result = await advance(scheduler, clock, 365 * DAY, { maxRuns: 5 });
  assert.deepEqual(
    ran.map((at) => (at - START) / 3_600_000),
    [1, 2, 3, 4, 5, 365 * 24],
  );
  assert.equal(single, START + 200 * DAY, 'other work still runs at its own time');
  assert.deepEqual(result, { ran: 7, skipped: ['hourly'] });
  assert.deepEqual(
    scheduler.pending().map(({ due }) => (due - START) / 3_600_000),
    [365 * 24 + 1],
  );
});

test('work that queues itself without end stops the advance, not the runtime', async (t) => {
  const clock = createServerClock({ real: () => START }),
    scheduler = createScheduler({ clock });
  t.after(() => scheduler.close());
  let on = true;
  const again = () => on && scheduler.schedule(again, 1, { name: 'loop' });
  again();
  const result = await advance(scheduler, clock, DAY);
  on = false;
  assert.deepEqual(result, { ran: 10_000, skipped: ['loop'] });
  assert.equal(clock.now(), START + DAY);
});

test('after a stop nothing that the time made due starts, and the work of requests goes on', async (t) => {
  const clock = createServerClock({ real: () => START }),
    scheduler = createScheduler({ clock }),
    ran = [];
  t.after(() => scheduler.close());
  let stopped = false;
  const recur = () =>
    scheduler.schedule(() => (ran.push('recurrence'), recur()), DAY / 24, { name: 'hourly', recurrence: 'hourly' });
  recur();
  scheduler.schedule(() => {
    ran.push('last');
    stopped = true;
    scheduler.schedule(() => ran.push('request'), 0);
  }, DAY / 24);
  scheduler.schedule(() => ran.push('same time'), DAY / 24);
  await advance(scheduler, clock, DAY, { stopped: () => stopped, maxRuns: 1 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(ran, ['recurrence', 'last', 'request']);
});

test('a task that hangs holds an advance up to its bound, whatever else goes on', async (t) => {
  const clock = createServerClock({ real: () => START }),
    scheduler = createScheduler({ clock });
  t.after(() => scheduler.close());
  scheduler.schedule(() => new Promise(() => {}), 1000);
  let other = 0;
  const noise = setInterval(() => scheduler.schedule(() => (other += 1), 0), 10);
  t.after(() => clearInterval(noise));
  const ended = advance(scheduler, clock, 5000, { taskMs: 100 });
  const late = new Promise((resolve) => setTimeout(resolve, 5000, 'still waiting').unref());
  assert.notEqual(await Promise.race([ended, late]), 'still waiting');
  assert.ok(other > 0);
});

test('after a stop a running task still gets the part of it that it waits for', async (t) => {
  const clock = createServerClock(),
    scheduler = createScheduler({ clock });
  t.after(() => scheduler.close());
  let stopped = false,
    finished = false;
  scheduler.schedule(async () => {
    await new Promise((resolve) => setImmediate(resolve));
    const part = new Promise((resolve) => scheduler.schedule(resolve, 50));
    stopped = true;
    await part;
    finished = true;
  }, DAY / 24);
  await advance(scheduler, clock, DAY, { stopped: () => stopped });
  await scheduler.drain();
  assert.equal(finished, true);
});
