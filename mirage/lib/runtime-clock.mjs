// One clock, id and scheduler source for an organization runtime. The defaults are wall time, random GUIDs and real
// timers; tests and acceptance runs pass fixedClock, sequentialIds and a manual scheduler for reproducible state.
import { assertKnownOptions } from './known-options.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { uuidV5 } from './uuid-v5.mjs';

// setTimeout runs a delay above 2**31 - 1 ms after 1 ms. A longer wait is armed in clamped slices.
export const MAX_TIMER_DELAY = 2 ** 31 - 1;
// runDue refuses to loop forever when tasks keep re-queuing themselves as due.
const MAX_DUE_RUNS = 10000;

export const systemClock = Object.freeze({ now: () => Date.now() });
export const systemIds = Object.freeze({ uuid: () => randomUUID() });
/** The id source of an organization API: its own, else its store's, else the system's (a caller that supplies neither). */
export const idsOf = (api) => api?.ids ?? api?.store?.ids ?? systemIds;

/** A clock that moves only when told to: advance(ms) and set(ms) return the new time. */
export function fixedClock(startMs = Date.parse('2026-01-01T00:00:00.000Z')) {
  let now = Number(startMs);
  if (!Number.isFinite(now)) throw new TypeError('fixedClock needs a start time in epoch milliseconds.');
  return {
    now: () => now,
    advance(ms) {
      now += Number(ms);
      return now;
    },
    set(ms) {
      now = Number(ms);
      return now;
    },
  };
}

/** Deterministic, valid version 5 GUIDs: the namespace GUID over a counter (1, 2, ...). */
export function sequentialIds(namespace = '6ba7b810-9dad-11d1-80b4-00c04fd430c8') {
  let counter = 0;
  uuidV5(namespace, '0'); // refuses an invalid namespace up front
  return { uuid: () => uuidV5(namespace, String(++counter)) };
}

/** The clock as a function of epoch milliseconds, from a function or a { now() } object. */
export const clockFunction = (clock) => (typeof clock === 'function' ? clock : () => clock.now());

// The fault a stored stamp is held across: a wall clock stepped back by an NTP or WSL time resync (lab night medium-20261119
// saw 0.9 to 1.3 s steps on its WSL runners). A larger backward move is a deliberate clock set (fixedClock.set, a reset to an
// earlier time) and is honoured.
const CLOCK_STEP_HOLD_MS = 5000;
let heldStamps = new WeakMap(); // holder -> the last stamp in epoch ms

/** The time in epoch ms for a stored row's stamp: the clock's time, or the holder's last stamp while the clock reads at most
 * CLOCK_STEP_HOLD_MS behind it, so a small backward step never stamps a later row older. One hold per holder, whatever clock
 * object a writer reads (a store's clock, an organization's clock function): rows of two writers never invert, and a clock
 * that reads a different time (an override, a fixed clock) is more than the bound away and stamps at its own time. A reading
 * that is not a finite number is returned as it is and never held. */
export function stampMs(holder, clock = systemClock) {
  const now = Number(clockFunction(clock)());
  if (!Number.isFinite(now) || holder === null || typeof holder !== 'object') return now;
  const last = heldStamps.get(holder);
  const at = last > now && last - now <= CLOCK_STEP_HOLD_MS ? last : now;
  heldStamps.set(holder, at);
  return at;
}

/** Forgets the holder's held stamps: a replaced state starts from the clock again. */
export function releaseStamps(holder) {
  heldStamps.delete(holder);
}

/** Forgets every held stamp: a person moved a server clock, so also a small step back is meant (server-clock.mjs). */
export function releaseAllStamps() {
  heldStamps = new WeakMap();
}

const noStop = () => {};
/**
 * Calls listener({ previous, current, frozen, moved, reason, version }) once for each change of a clock that a person can
 * move (server-clock.mjs); returns a function that ends that. Time that merely passes is no change, and a clock without
 * changes of its own (systemClock, a caller's clock) never calls it: what depends on the time still needs its own limit.
 */
export const onClockChange = (clock, listener) => clock?.onChange?.(listener) ?? noStop;
/** Whether the time of a clock comes from the computer, moved or not; a caller's clock (fixedClock) has a time of its own. */
export const isComputerClock = (clock) => clock === systemClock || typeof clock?.real === 'function';
/** The time of the computer behind a clock, for durations and evidence; a caller's clock is its own. */
export const realNow = (clock = systemClock) => clock.real?.() ?? Number(clockFunction(clock)());
/** A time `ms` of a clock as the computer writes it, for what another program compares with its own time. */
export const computerTime = (clock, ms) => (clock.moved ? ms - clock.now() + clock.real() : ms);
/** The time that tokens are dated and checked with (setting `time.tokens`). */
export const tokenNow = (clock = systemClock) => clock.tokenNow?.() ?? Number(clockFunction(clock)());

// The scheduler task whose code is running, so schedule() knows which task queued a continuation.
const currentTask = new AsyncLocalStorage();
// libuv requests (file system, socket writes, connects, DNS) in flight: a task waiting on one is still making progress.
const IO_REQUEST = /Req|WriteWrap|ShutdownWrap|ConnectWrap|QueryWrap|SendWrap/;
const ioPending = () => process.getActiveResourcesInfo().some((name) => IO_REQUEST.test(name));
const turn = () => new Promise((resolve) => setImmediate(resolve));

const LATE = Symbol('the bound of a task passed');
/**
 * Tracked tasks on one clock. Real mode runs a task on the next turn (delay 0) or after its delay on an unref'd timer, and
 * arms its timers anew when the clock is moved (onClockChange): a task that became due runs at once, and none starts while
 * the time stands still before it. `real: true` marks a wait on the computer's time (a request's time-out, a retry pause),
 * which a moved clock leaves alone; a manual scheduler has one time only and ignores it. advanceTo(target, options) lets the
 * time pass at once: see there.
 * manual mode only queues them, and runDue()/advance(ms) run the due ones in due order. close() cancels every task and
 * refuses new ones. faults({ task, name, attempt }) may return an Error: that attempt does not run the task, is counted
 * in status().faults and the task is queued again as due now (return null to let the next attempt run).
 * Manual mode: a running task that queued a task of its own which has not finished (a connector retry pause, a flow
 * Response timeout) may be waiting on it, unless it was queued with `continuation: false`, so runDue() runs due tasks
 * without waiting for that task, and a task still queued and not due makes it blocked once a quiet turn passes (no task
 * settled or queued, no I/O request in flight). runDue(), advance()
 * and drain() return with blocked tasks still running; status().blocked counts them and status().pending leaves them
 * out. A later advance() that makes the continuation due runs it, and the blocked task then finishes.
 * ponytail: "blocked" is judged from continuations the task queued and process-wide I/O activity, not from what the task
 * awaits; a task waiting on unrelated I/O that never completes keeps runDue() waiting. Explicit wait handles would be exact.
 */
export function createScheduler({ clock = systemClock, manual = false, faults = null, ...unknown } = {}) {
  assertKnownOptions('createScheduler(options)', unknown, ['clock', 'manual', 'faults']);
  const now = clockFunction(clock);
  const tasks = new Map(); // handle -> { task, name, due, delay, order, attempt, timer, immediate }
  const running = new Set(); // entries of started tasks, each with its settle promise (entry.tracked)
  let closed = false,
    stepping = false,
    sequence = 0,
    executed = 0,
    faulted = 0,
    failed = 0,
    progress = 0,
    wake = null;
  // Every schedule and every settle is progress, and wakes a manual runDue()/drain() waiting for some.
  const progressed = () => {
    progress += 1;
    if (wake) {
      const resolve = wake.resolve;
      wake = null;
      resolve();
    }
  };
  const woken = () => {
    wake ??= Promise.withResolvers();
    return wake.promise;
  };

  const disarm = (entry) => {
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.immediate) clearImmediate(entry.immediate);
    entry.timer = entry.immediate = null;
  };
  const arm = (handle, entry, delay) => {
    if (manual || (stepping && !entry.real)) return;
    if (delay > 0) {
      if (clock.frozen && !entry.real) return;
      entry.remaining = delay;
      const fire = () => {
        entry.remaining -= Math.min(entry.remaining, MAX_TIMER_DELAY);
        if (entry.remaining > 0) {
          entry.timer = setTimeout(fire, Math.min(entry.remaining, MAX_TIMER_DELAY));
          entry.timer.unref?.();
          return;
        }
        entry.timer = null;
        execute(handle);
      };
      entry.timer = setTimeout(fire, Math.min(delay, MAX_TIMER_DELAY));
      entry.timer.unref?.();
    } else
      entry.immediate = setImmediate(() => {
        entry.immediate = null;
        execute(handle);
      });
  };
  function execute(handle) {
    const entry = tasks.get(handle);
    if (!entry || closed) return Promise.resolve();
    tasks.delete(handle);
    disarm(entry);
    entry.attempt += 1;
    const fault = faults?.({ task: entry.task, name: entry.name, attempt: entry.attempt }) ?? null;
    if (fault) {
      faulted += 1;
      entry.due = now();
      entry.delay = 0;
      tasks.set(handle, entry);
      arm(handle, entry, 0);
      return Promise.resolve();
    }
    executed += 1;
    running.add(entry); // before the task starts, so what it queues synchronously counts as its continuation
    let result;
    try {
      result = Promise.resolve(currentTask.run(entry, entry.task));
    } catch (error) {
      result = Promise.reject(error);
    }
    entry.tracked = result
      .then(
        () => {},
        () => {
          failed += 1;
        },
      )
      .finally(() => {
        running.delete(entry);
        entry.children = null;
        progressed();
      });
    return entry.tracked;
  }
  // A running task with a continuation it queued that is still queued, or running and itself waiting.
  const waiting = (entry) =>
    Boolean(entry.children) &&
    [...entry.children].some((child) => tasks.get(child.order) === child || (running.has(child) && waiting(child)));
  // Moved clock, real mode: every waiting timer is set again for the time that is left now.
  const rearm = (admitted = () => true) => {
    if (closed || stepping) return;
    for (const [handle, entry] of tasks) {
      if (entry.real || entry.immediate || !admitted(entry)) continue;
      disarm(entry);
      arm(handle, entry, Math.max(0, entry.due - now()));
    }
  };
  const followClock = ({ previous, current }) => {
    // A time that a recurrence already reached comes again, so it counts its next one from the earlier time.
    if (current < previous)
      for (const entry of tasks.values()) if (entry.again) entry.due = current + Math.max(0, entry.again());
    rearm();
  };
  const stopClock = manual ? () => {} : onClockChange(clock, followClock);
  const blocked = () => {
    let count = 0;
    for (const entry of running) if (waiting(entry)) count += 1;
    return count;
  };
  // True when a task settled or was queued during a quiet check: two turns without either and without I/O in flight.
  const settles = async () => {
    for (let quiet = 0; quiet < 2;) {
      const before = progress;
      await turn();
      if (progress !== before) return true;
      quiet = ioPending() ? 0 : quiet + 1;
    }
    return false;
  };
  // Manual mode: waits until every running task has settled or is blocked; with runTasks it also runs the due tasks, a
  // task that is not waiting finishing before the next starts (FIFO).
  async function quiesce(runTasks) {
    let count = 0;
    for (;;) {
      const active = [...running].filter((entry) => !waiting(entry));
      if (active.length) {
        await Promise.race([...active.map((entry) => entry.tracked), woken()]);
        continue;
      }
      const next = runTasks && !closed ? due() : null;
      if (next) {
        if (++count > MAX_DUE_RUNS)
          throw new Error(
            `The scheduler ran ${MAX_DUE_RUNS} due tasks in one runDue(); a task keeps re-queuing itself.`,
          );
        execute(next[0]);
        continue;
      }
      if (!running.size || !(await settles())) return count;
    }
  }
  const due = (at = now(), admitted = () => true) => {
    let next = null;
    for (const [handle, entry] of tasks)
      if (
        entry.due <= at &&
        admitted(entry) &&
        (!next || entry.due < next[1].due || (entry.due === next[1].due && entry.order < next[1].order))
      )
        next = [handle, entry];
    return next;
  };
  const labelOf = (entry) => entry.label?.() || entry.name || 'work of the runtime';
  const immediates = () => {
    let count = 0;
    for (const entry of tasks.values()) if (entry.immediate) count += 1;
    return count;
  };
  const scheduler = {
    manual,
    clock,
    // continuation: false marks a task the scheduling task never awaits (a durable wake-up such as the next committed-job
    // tick or a suspended flow run's wait timer), so it never makes that task count as blocked.
    // recurrence: the identity of a repeating task, whose occurrences one advanceTo() bounds together; again(): its delay
    // counted from now, asked for when the clock was moved back. label(): what a person calls the work, such as the name of a
    // flow, asked for when it is shown.
    schedule(
      task,
      delayMs = 0,
      { name = null, continuation = true, real = false, recurrence = null, again = null, label = null, ...extra } = {},
    ) {
      assertKnownOptions('scheduler.schedule(task, delayMs, options)', extra, [
        'name',
        'continuation',
        'real',
        'recurrence',
        'again',
        'label',
      ]);
      if (typeof task !== 'function') throw new TypeError('A scheduled task must be a function.');
      if (closed) return null;
      const delay = Math.max(0, Number(delayMs) || 0),
        handle = ++sequence;
      const entry = {
        task,
        name,
        real: real && !manual,
        recurrence,
        again,
        label,
        due: now() + delay,
        delay,
        order: handle,
        attempt: 0,
        timer: null,
        immediate: null,
        children: new Set(),
        tracked: null,
      };
      tasks.set(handle, entry);
      const parent = currentTask.getStore();
      if (continuation !== false && parent?.children && running.has(parent)) parent.children.add(entry);
      progressed();
      arm(handle, entry, delay);
      return handle;
    },
    cancel(handle) {
      const entry = tasks.get(handle);
      if (!entry) return false;
      disarm(entry);
      return tasks.delete(handle);
    },
    pending: () =>
      [...tasks]
        .map(([handle, entry]) => ({ handle, name: entry.name, due: entry.due, attempt: entry.attempt }))
        .sort((a, b) => a.due - b.due || a.handle - b.handle),
    /** What is due until `target` in the order of advanceTo(), as `{ name, due }` with the names a person knows. */
    dueUntil: (target) =>
      [...tasks.values()]
        .filter((entry) => !entry.real && entry.due <= target)
        .sort((a, b) => a.due - b.due || a.order - b.order)
        .map((entry) => ({ name: labelOf(entry), due: entry.due })),
    /** Manual mode: runs every task due at the clock's time, one after another, including tasks they queue as due, and
     * returns once the started tasks settled or are blocked. */
    runDue() {
      if (!manual)
        return Promise.reject(new Error('runDue() is for a manual scheduler; a real scheduler runs its own tasks.'));
      return quiesce(true);
    },
    /** Manual mode: moves the clock forward, then runs the tasks that became due. */
    advance(ms) {
      if (typeof clock?.advance !== 'function')
        throw new Error('advance(ms) needs a clock with advance(ms), such as fixedClock().');
      clock.advance(ms);
      return scheduler.runDue();
    },
    /**
     * Real mode: lets the time pass up to `target` at once. The tasks due until then run one after another in due order,
     * each at its own time: `move(ms)` sets the clock, and a task is awaited before the next starts, unless it waits for one
     * that comes later or longer than `taskMs` of the computer's time. A recurrence runs at most `maxRuns` times; its next
     * occurrence then waits for `target`, where it runs once more and the ones missed in between are skipped. Resolves to
     * `{ ran, skipped }`: the tasks run, and the labels of the recurrences that reached the bound. No task starts any more
     * once `stopped()` says so.
     */
    async advanceTo(target, { move, maxRuns = 100, taskMs = 60_000, stopped = () => false, ...extra } = {}) {
      assertKnownOptions('scheduler.advanceTo(target, options)', extra, ['move', 'maxRuns', 'taskMs', 'stopped']);
      if (typeof move !== 'function')
        throw new TypeError('advanceTo(target, { move }) needs a function that sets the clock.');
      if (manual) throw new Error('advanceTo() is for a real scheduler; a manual one has advance(ms).');
      if (stepping) throw new Error('The time already advances.');
      stepping = true;
      const runs = new Map(),
        held = new Set(),
        skipped = new Set();
      let ran = 0;
      // Tasks of the computer's time keep their timers; every other one waits for its turn here.
      for (const entry of tasks.values()) if (!entry.real) disarm(entry);
      const step = async ([handle, entry]) => {
        if (entry.recurrence !== null) runs.set(entry.recurrence, (runs.get(entry.recurrence) ?? 0) + 1);
        ran += 1;
        const tracked = execute(handle);
        // The bound is for this task: other work that goes on beside it gives it no more time.
        let timer, first;
        const bound = new Promise((resolve) => (timer = setTimeout(resolve, taskMs, LATE)));
        while (first !== LATE && running.has(entry) && !waiting(entry))
          first = await Promise.race([tracked, woken(), bound]);
        clearTimeout(timer);
        if (first === LATE) return; // the task goes on beside the next ones
        await turn(); // what the task started without awaiting it is queued now
      };
      const ended = () => closed || stopped();
      const admitted = (entry) => {
        if (entry.real) return false;
        if (entry.recurrence === null || (runs.get(entry.recurrence) ?? 0) < maxRuns) return true;
        held.add(entry);
        return false;
      };
      const passTime = async () => {
        for (let next = due(target, admitted); next && !ended(); next = due(target, admitted)) {
          // Tasks that keep queuing themselves: what is left starts at the target like any other work that is due.
          if (ran >= MAX_DUE_RUNS) {
            skipped.add(labelOf(next[1]));
            return;
          }
          if (next[1].due > now()) move(next[1].due);
          await step(next);
        }
      };
      try {
        // Work of a request that is under way queues what it needs first.
        await turn();
        await passTime();
        if (!ended() && target > now()) move(target);
        for (const entry of held) if (!ended() && tasks.get(entry.order) === entry) await step([entry.order, entry]);
      } finally {
        stepping = false;
        // After a stop only what is under way goes on: the work of requests, and the parts that a running task waits for. What
        // the time made due waits for the next start.
        const stop = stopped();
        const awaited = (entry) => [...running].some((task) => task.children?.has(entry));
        rearm((entry) => !stop || entry.delay === 0 || awaited(entry));
      }
      for (const entry of held) skipped.add(labelOf(entry));
      return { ran, skipped: [...skipped] };
    },
    /** Waits for running tasks, and in real mode for tasks queued for the next turn. Timers that are not due are not awaited. */
    async drain() {
      if (manual) {
        await quiesce(false);
        return;
      }
      for (;;) {
        if (running.size) await Promise.all([...running].map((entry) => entry.tracked));
        else if (!manual && !closed && immediates()) await new Promise((resolve) => setImmediate(resolve));
        else return;
      }
    },
    beginClose() {},
    close() {
      closed = true;
      stopClock();
      for (const entry of tasks.values()) disarm(entry);
      tasks.clear();
    },
    status: () => {
      const stuck = manual ? blocked() : 0;
      return {
        manual,
        closed,
        pending: running.size - stuck + (manual || closed ? 0 : immediates()),
        scheduled: tasks.size,
        running: running.size,
        blocked: stuck,
        executed,
        faults: faulted,
        failures: failed,
      };
    },
  };
  return scheduler;
}

/**
 * The store's one scheduler: the given one when the store has no open scheduler, else the store's (created on first use).
 * A closed scheduler stays the store's, so a stray call after close starts nothing; `reopen: true` replaces it.
 */
export function storeScheduler(store, scheduler = null, { reopen = false } = {}) {
  const closed = Boolean(store.scheduler?.status().closed);
  if (scheduler) {
    if (!store.scheduler || closed) store.scheduler = scheduler;
    return scheduler;
  }
  if (!store.scheduler || (closed && reopen)) store.scheduler = createScheduler({ clock: store.clock ?? systemClock });
  return store.scheduler;
}
