import v8 from 'node:v8';
import { clockFunction, onClockChange, stampMs, storeScheduler, systemClock, systemIds } from './runtime-clock.mjs';
import { runWithRequest } from './request-context.mjs';

/** Drain all post-commit consumers to a common quiescent point. A consumer may
 * create work for another consumer, so a single sequential drain is insufficient.
 * The store's scheduler (runtime-clock.mjs) is drained too: its due tasks include the dataverse-async jobs. */
export async function settleCommittedWork(store, runners, { close = false } = {}) {
  const active = [...new Set([...runners, store.scheduler])].filter(Boolean);
  if (close) {
    const boundary = store.committedEventSequence ?? 0;
    for (const runner of active) runner.beginClose(boundary);
  }
  do {
    for (const runner of active) await runner.drain();
    await store.flushCommittedEvents();
  } while (active.some((runner) => runner.status().pending));
  if (close) {
    for (const runner of active) await runner.close();
    store.committedJobs?.close();
  }
}

// asyncoperation values of a durable committed-event job. operationtype 1 is System Event (the
// default), 10 is Workflow (a classic workflow job keeps it for its whole life through `columns.operationtype`).
const SYSTEM_EVENT = 1,
  WORKFLOW = 10;

// The runner's own bookkeeping transactions find their rows by id inside the transaction (DataStore#transact `tracked`).
const TRACKED = { tracked: true };
const READY = 0,
  SUSPENDED = 1,
  LOCKED = 2;
// statuscode of a Suspended job: Waiting (Learn "Asynchronous service": Resume changes Suspended to Ready; "The PostPoneUntil
// column contains a datetime value when the system job changes state from 1 (Suspended) to 0 (Ready)").
const WAITING = 10;
// The longest start latency a setting gives (dataverse asyncStartDelayMs).
const MAX_START_LATENCY_MS = 600_000;
// A wait-until in year 9999 is no time: a waiting or failed classic workflow job waits for a write or a Resume.
const NO_TIME = Date.UTC(9999, 0, 1);
const timeOf = (text) => {
  const until = Date.parse(text ?? '');
  return Number.isFinite(until) && until < NO_TIME ? until : Number.NaN;
};
// ponytail: a job whose transaction rolls back is tried 3 times, then finished Failed; a per-kind retry policy can replace the constant.
const MAX_ATTEMPTS = 3;
// An intentional per-kind retry already durably recorded its own attempt. It
// must not consume the unrelated infrastructure/rollback poison budget.
export const retryCommittedJob = Symbol('retry committed job');
export const wholeSecond = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString();
export const encodeEvent = (event) => v8.serialize(event).toString('base64');
const decodeEvent = (text) => v8.deserialize(Buffer.from(text, 'base64'));
const jobOf = (row) => {
  if (
    (row?.operationtype !== SYSTEM_EVENT && row?.operationtype !== WORKFLOW) ||
    typeof row.data !== 'string' ||
    !row.data.startsWith('{')
  )
    return null;
  try {
    const payload = JSON.parse(row.data);
    return typeof payload?.kind === 'string' ? payload : null;
  } catch {
    return null;
  }
};
const payloadOf = (row) => (row?.statecode === READY ? jobOf(row) : null);
// The position of a job row by id, through the store's primary-key index (data.mjs) when it has one.
const JOB_KEY = { idColumn: 'asyncoperationid' };
const indexOf = (store, rows, id) => {
  const positions = store.rowPositions?.(JOB_KEY, rows, id);
  return positions ? (positions[0] ?? -1) : rows.findIndex((row) => row.asyncoperationid === id);
};

function finishCommittedJobTick({ store, queued, started, seen, retry, clearTick, nextWait, readyJob, kick }) {
  const rows = store.state.tables?.asyncoperation ?? [];
  for (const id of queued) if (!started.has(id) && (seen.has(id) || !readyJob(rows, id))) queued.delete(id);
  for (const id of retry) queued.add(id);
  retry.clear();
  clearTick();
  const wait = nextWait(rows);
  if (wait !== null) kick(wait);
}

function startQueuedCommittedJob(job, kinds, running, execute) {
  const kind = kinds.get(job.payload.kind);
  if (!kind) return null;
  const run = execute(job);
  if (!kind.concurrent) return run;
  running.add(run);
  void run.finally(() => running.delete(run));
  return null;
}

// One turn of the event loop. A job over an in-memory store settles through promises alone, so a chain of jobs would
// otherwise run to its end before any timer, socket or shutdown request is served. The function is captured here:
// a test that replaces the global timers still gets a real turn.
const immediate = setImmediate;
const loopTurn = () => new Promise((resolve) => immediate(resolve));

const shouldWaitForAutomaticTick = (ticking, manual) => ticking && !manual();
const hasImmediateCommittedJobs = (autoRuns, nextWait) => autoRuns() && nextWait() === 0;
const hasStartLatencyWait = (autoRuns, latencyWait) => autoRuns() && latencyWait() !== null;
const hasQueuedWorkAfterTick = (ticking, running, enqueues, queued) =>
  !ticking && !running.size && !enqueues.size && queued.size;

function selectCommittedWorkDrainAction({
  enqueues,
  running,
  ticking,
  manual,
  autoRuns,
  nextWait,
  latencyWait,
  scheduler,
  kick,
}) {
  if (enqueues.size) return { type: 'enqueues', work: Promise.allSettled(enqueues) };
  if (running.size) return { type: 'running', work: Promise.all(running) };
  if (shouldWaitForAutomaticTick(ticking, manual)) return { type: 'automatic', work: ticking };
  if (ticking) return { type: 'manual', current: ticking, work: scheduler().drain() };
  if (hasImmediateCommittedJobs(autoRuns, nextWait)) {
    kick();
    return { type: 'immediate', work: scheduler().drain() };
  }
  if (hasStartLatencyWait(autoRuns, latencyWait)) return { type: 'latency' };
  return null;
}

/** The one durable runner of committed-event work for a store: async plug-in runs, async web hooks and row-triggered flows.
 * stage() writes Ready asyncoperation rows (System Event unless the entry's columns say otherwise) whose `data` keeps the
 * job kind, its chain and the committed event, so a restart finds them; a single tick on the store's scheduler runs the Ready rows of the registered kinds in
 * table order (FIFO): the next turn with a real scheduler, runDue() with a manual one. A kind registered `concurrent`
 * (a web hook POST) starts in order without blocking the jobs after it. A tick reads only its queued ids; resume() is the
 * one full scan of the table. A run whose transaction rolled back leaves its row Ready: the row counts the attempt in its
 * `data` and is tried again, and the third such attempt finishes it Failed (COMMITTED_JOB_POISONED).
 * stage() runs inside the triggering transaction (a data.mjs commit stager; stageCommittedJobs), so a commit carries its
 * jobs or does not happen; only the kick runs after the commit. With a manual scheduler a tick that waits on a not-yet-due
 * task of that scheduler (a connector retry pause) is blocked: pending() and drain() leave it to a later advance().
 * A kind's run may leave its row Suspended (1, Waiting 10) instead of completing it: a waiting classic workflow. A Suspended
 * row with a postponeuntil turns Ready at that time and runs again; one without waits for wake() (its kind decides when,
 * inside a committing transaction) or a Resume through the Web API (statecode 1 to 0), which the runner sees on commit. Like
 * a postponed Ready row, a Suspended row is never pending. */
export function committedJobs(store) {
  if (store.committedJobs) return store.committedJobs;
  const kinds = new Map(),
    queued = new Set(),
    started = new Set(),
    enqueues = new Set(),
    running = new Set(),
    retry = new Set(),
    // Suspended rows of registered kinds that turn Ready at their postponeuntil.
    waiting = new Set(),
    // Rows a wake() found Locked (a run in progress may be about to leave them Suspended): woken once they are Suspended.
    pendingWake = new Set(),
    // Rows a wake() turned Ready before their postponeuntil: they run now (waitOf) and keep the time they waited for.
    wokenEarly = new Set();
  // The ids the running tick has already tried: a row made Ready again for one of them runs after that tick (retry).
  let seenNow = null;
  let ticking = null,
    kicked = null,
    closed = false,
    // A host answers false until its organization, plug-in steps and flow run store exist (holdUntil).
    ready = () => true;
  const scheduler = () => storeScheduler(store);
  const nowMs = () => clockFunction(store.clock ?? systemClock)();
  // A stored date, held across a small backward step of the wall clock (runtime-clock.mjs stampMs).
  const now = () => new Date(stampMs(store, store.clock ?? systemClock)).toISOString();
  // A Ready row waits until its start time: the job's internal start latency (data startAfter, plugin-async.mjs; its
  // postponeuntil stays null as natively) or a postponeuntil; 0 when it is due.
  const waitOf = (row) => {
    // A row a write woke before its wait-until (a timed classic workflow wait whose condition now holds) runs now.
    if (row && wokenEarly.has(row.asyncoperationid)) return 0;
    const after = jobOf(row)?.startAfter;
    let until = Number.NaN;
    if (Number.isFinite(after)) {
      // The start latency is a moment of the computer: a frozen or moved-back server time does not make it longer.
      if (store.clock?.frozen || after - nowMs() > MAX_START_LATENCY_MS) return 0;
      until = after;
    }
    // A wait-until in year 9999 (a woken classic workflow job keeps it) does not postpone the row.
    else if (row?.postponeuntil) until = timeOf(row.postponeuntil);
    return Number.isFinite(until) ? Math.max(0, until - nowMs()) : 0;
  };
  const autoRuns = () => {
    const status = scheduler().status();
    return ready() && !status.manual && !status.closed;
  };
  // A moved clock changes which rows are due, and how long the latency of one takes (waitOf).
  const stopClock = onClockChange(store.clock, ({ reason }) => {
    if (reason === 'advance' || !(queued.size || waiting.size)) return;
    kicked = null;
    kick();
  });
  // The jobs that a tick at `due` starts, as a person knows them (runtime-clock.mjs `label`).
  const namesDue = (due) => {
    const rows = store.state.tables?.asyncoperation ?? [];
    const names = [...waiting]
      .filter((id) => suspendedJob(rows, id)?.until <= due)
      .map((id) => rows[indexOf(store, rows, id)]?.name)
      .filter(Boolean);
    return [...new Set(names)].join(', ') || 'background jobs';
  };
  // One scheduled tick at a time: an earlier one replaces a later one (that later one still runs, as a harmless no-op tick).
  // A tick is never a continuation of the task that kicks it (a running tick or job): that task does not await it, so it
  // must not make a manual scheduler count that task as blocked (runtime-clock.mjs) and let settle return mid-job.
  const kick = (delay = 0) => {
    if (closed || !ready()) return;
    const due = nowMs() + delay;
    if (kicked !== null && kicked <= due) return;
    kicked = due;
    if (
      scheduler().schedule(
        () =>
          detached(store, () => {
            if (kicked === due) kicked = null;
            return tick();
          }),
        delay,
        { name: 'committed-jobs', continuation: false, label: () => namesDue(due) },
      ) === null
    )
      kicked = null;
  };
  // Diagnostics go to each distinct sink the registered kinds were given.
  const report = (note) => {
    for (const sink of new Set([...kinds.values()].map((kind) => kind.diagnostic).filter(Boolean))) sink(note);
  };
  const remember = (id, kind, error) => {
    store.committedJobErrors ??= [];
    store.committedJobErrors.push({ id, kind, code: error.code ?? 'CommittedJobError', message: error.message });
    if (store.committedJobErrors.length > 50) store.committedJobErrors.shift();
  };
  const track = (work) => {
    const write = work.catch((error) => remember(null, null, error)).finally(() => enqueues.delete(write));
    enqueues.add(write);
    return write;
  };
  const readyJob = (rows, id) => {
    const index = indexOf(store, rows, id),
      payload = payloadOf(rows[index]);
    return payload && kinds.has(payload.kind) ? { id, payload, index } : null;
  };
  // The queued ids not yet tried in this tick and due, in table order (FIFO).
  const scan = (seen) => {
    if (!ready()) return [];
    const rows = store.state.tables?.asyncoperation ?? [],
      jobs = [];
    for (const id of queued) {
      if (seen.has(id) || started.has(id)) continue;
      const job = readyJob(rows, id);
      if (job && !waitOf(rows[job.index])) jobs.push(job);
    }
    return jobs.sort((a, b) => a.index - b.index);
  };
  // The start latency left of a row that waits only for it (data startAfter); null for a row without one.
  const latencyOf = (row) => (Number.isFinite(jobOf(row)?.startAfter) ? waitOf(row) : null);
  // The shortest wait of the queued Ready rows not started (0: one is due; null: none waits).
  const nextWait = (rows = store.state.tables?.asyncoperation ?? [], of = waitOf) => {
    let wait = null;
    for (const id of queued) {
      const job = started.has(id) ? null : readyJob(rows, id),
        rowWait = job ? of(rows[job.index]) : null;
      if (rowWait !== null) wait = Math.min(wait ?? Infinity, rowWait);
    }
    return wait;
  };
  const latencyWait = () => nextWait(undefined, latencyOf);
  // A Suspended row of a registered kind with a postponeuntil: { index, until } (until in ms), else null.
  const suspendedJob = (rows, id) => {
    const index = indexOf(store, rows, id),
      row = rows[index],
      payload = row?.statecode === SUSPENDED ? jobOf(row) : null,
      until = timeOf(row?.postponeuntil);
    return payload && kinds.has(payload.kind) && Number.isFinite(until) ? { index, until } : null;
  };
  // The shortest wait of the Suspended rows (0: one is due; null: none has a time).
  const suspendedWait = (rows = store.state.tables?.asyncoperation ?? []) => {
    let wait = null;
    for (const id of waiting) {
      const job = suspendedJob(rows, id);
      // A row still Locked is on its way to Suspended (a system job ending Pausing); one in any other state left waiting.
      if (job) wait = Math.min(wait ?? Infinity, Math.max(0, job.until - nowMs()));
      else if (rows[indexOf(store, rows, id)]?.statecode !== LOCKED) waiting.delete(id);
    }
    return wait;
  };
  const firstWait = (rows) => {
    const queuedWait = nextWait(rows),
      timerWait = suspendedWait(rows);
    if (queuedWait === null) return timerWait;
    return timerWait === null ? queuedWait : Math.min(queuedWait, timerWait);
  };
  // A row made Ready while a run of it is in progress or after this tick tried it runs once that run and tick ended: the
  // tick's scan skips the ids it tried, and a run's end drops its id from the queue.
  const requeue = (id) => {
    if (started.has(id) || seenNow?.has(id)) retry.add(id);
    else queued.add(id);
  };
  // Suspended rows whose postponeuntil has come, and Suspended rows a wake() found Locked, turn Ready (Waiting For
  // Resources) and join the queue. A pending wake whose row is still Locked stays pending; any other state drops it.
  const wakeDue = async () => {
    const rows = store.state.tables?.asyncoperation ?? [];
    const due = [...waiting].filter((id) => suspendedJob(rows, id)?.until <= nowMs());
    const woke = [];
    for (const id of pendingWake) {
      if (started.has(id)) continue; // its own run ends it (wakeAfterRun)
      const row = rows[indexOf(store, rows, id)];
      if (row?.statecode === SUSPENDED) woke.push(id);
      if (row?.statecode !== LOCKED) pendingWake.delete(id);
    }
    if (!due.length && !woke.length) return;
    for (const id of [...due, ...woke]) waiting.delete(id);
    const woken = await store.transact(() => {
      const live = store.state.tables?.asyncoperation ?? [],
        ids = [];
      for (const id of new Set([...due, ...woke])) {
        const row = live[indexOf(store, live, id)];
        // A Resume, Cancel or new postponeuntil written meanwhile leaves the row to that change; a woken row needs no time.
        const until = timeOf(row?.postponeuntil);
        const timed = Number.isFinite(until) && until <= nowMs();
        if (row?.statecode !== SUSPENDED || !(timed || woke.includes(id))) continue;
        Object.assign(row, { statecode: READY, statuscode: 0 });
        ids.push(id);
      }
      return ids;
    }, TRACKED);
    for (const id of woken) requeue(id);
  };
  // The end of a run whose row a wake() found Locked: left Suspended, it is woken now (it waited for the write that woke it).
  const wakeAfterRun = async (id) => {
    if (!pendingWake.delete(id)) return;
    const woken = await store.transact(() => {
      const rows = store.state.tables?.asyncoperation ?? [],
        row = rows[indexOf(store, rows, id)];
      if (row?.statecode !== SUSPENDED) return false;
      Object.assign(row, { statecode: READY, statuscode: 0 });
      return true;
    }, TRACKED);
    if (woken) {
      waiting.delete(id);
      retry.add(id);
    }
  };
  // After a run, or a committed write of the row: a Ready row of a registered kind is queued, a timed Suspended one waits.
  const follow = (id) => {
    const rows = store.state.tables?.asyncoperation ?? [];
    if (readyJob(rows, id)) requeue(id);
    else if (suspendedJob(rows, id) && !started.has(id)) waiting.add(id);
  };
  // A row still Ready after its run means the run's transaction rolled back.
  const countAttempt = async (id, kind, failure) => {
    if (!readyJob(store.state.tables?.asyncoperation ?? [], id)) return;
    const message = failure
      ? String(failure.message ?? failure)
      : 'The job did not complete: its transaction was rolled back.';
    let attempts = 0;
    await store.transact(() => {
      const { rows, index } = liveJob(store, id),
        row = rows[index],
        payload = payloadOf(row);
      if (!payload) return;
      attempts = (Number(payload.attempts) || 0) + 1;
      row.data = JSON.stringify({ ...payload, attempts });
      if (attempts >= MAX_ATTEMPTS)
        Object.assign(row, { statecode: 3, statuscode: 31, completedon: now(), message, friendlymessage: message });
    }, TRACKED);
    if (attempts >= MAX_ATTEMPTS)
      report({ code: 'COMMITTED_JOB_POISONED', asyncoperationid: id, kind, attempts, message });
    else if (attempts) retry.add(id);
  };
  const execute = async ({ id, payload }) => {
    started.add(id);
    wokenEarly.delete(id);
    let failure = null,
      outcome;
    try {
      outcome = await kinds.get(payload.kind)?.run({ id, payload, event: decodeEvent(payload.event) });
    } catch (error) {
      failure = error;
      remember(id, payload.kind, error);
    }
    try {
      if (kinds.has(payload.kind)) {
        if (outcome === retryCommittedJob && readyJob(store.state.tables?.asyncoperation ?? [], id)) retry.add(id);
        else await countAttempt(id, payload.kind, failure);
      }
    } catch (error) {
      remember(id, payload.kind, error);
    } finally {
      // A wake that came while this run held the row: the run may have just left it Suspended.
      try {
        await wakeAfterRun(id);
      } catch (error) {
        remember(id, payload.kind, error);
      }
      started.delete(id);
      queued.delete(id);
      // A run that left its row Suspended with a time waits for it (a Ready row left by a rollback is retried above).
      if (suspendedJob(store.state.tables?.asyncoperation ?? [], id)) waiting.add(id);
      // A concurrent run that ends after its tick retries on a tick of its own.
      if (retry.has(id) && !ticking) {
        retry.delete(id);
        queued.add(id);
        kick();
      }
    }
  };
  // createdon is a Dataverse date-time: whole seconds. An entry may carry the time its operation created the job.
  const readyRows = (entries) => {
    const ids = store.ids ?? systemIds,
      stamp = wholeSecond(stampMs(store, store.clock ?? systemClock));
    return entries.map(({ id, kind, columns = {}, event, staging, ...rest }) => ({
      asyncoperationid: id ?? ids.uuid(),
      operationtype: SYSTEM_EVENT,
      statecode: READY,
      statuscode: 0,
      ...columns,
      createdon: columns.createdon ?? stamp,
      data: JSON.stringify({ kind, ...rest, event: encodeEvent(event) }),
    }));
  };
  const manual = () => scheduler().status().manual;
  const tick = () =>
    (ticking ??= (async () => {
      const seen = new Set();
      seenNow = seen;
      try {
        for (;;) {
          await wakeDue();
          let jobs = scan(seen);
          // Jobs a run commits (a plug-in write that triggers a flow) join this tick once their Ready rows are written.
          if (!jobs.length) {
            await store.flushCommittedEvents();
            if (enqueues.size) {
              await Promise.allSettled(enqueues);
              continue;
            }
            jobs = scan(seen);
          }
          if (!jobs.length) break;
          for (const job of jobs) {
            seen.add(job.id);
            const run = startQueuedCommittedJob(job, kinds, running, execute);
            if (!run) continue;
            await run;
            // The next job starts on a later turn of the event loop (FIFO order is kept: nothing else starts a job).
            await loopTurn();
          }
        }
      } finally {
        seenNow = null;
        finishCommittedJobTick({
          store,
          queued,
          started,
          seen,
          retry,
          clearTick: () => (ticking = null),
          nextWait: firstWait,
          readyJob,
          kick,
        });
      }
    })());
  const jobs = (store.committedJobs = {
    /** run({ id, payload, event }) executes one job; it finds its row by id and writes the row's final state itself. */
    register(kind, run, { concurrent = false, diagnostic = null } = {}) {
      kinds.set(kind, { run, concurrent, diagnostic });
      return () => {
        if (kinds.get(kind)?.run === run) kinds.delete(kind);
      };
    },
    /** Inside an open transaction (a commit stager): inserts the Ready rows synchronously, so they commit or roll back with
     * it, and returns the function that starts the runner once that transaction committed (null without entries). */
    stage(entries) {
      if (!entries.length) return null;
      // Tracing (docs/design/tracing.md): each job's parent is the span that recorded its committed event (data.mjs
      // stagingSpan; an entry's own `staging`), else the current span. It is remembered in the trace store, never in the row,
      // once the commit saved, together with the job-staged event on that same span.
      const traces = store.traces?.enabled ? store.traces : null,
        current = traces?.current() ?? null,
        parents = traces ? entries.map((entry) => entry.staging ?? store.stagingSpan?.(entry.event) ?? current) : null;
      const rows = readyRows(entries),
        table = (store.state.tables.asyncoperation ??= []);
      for (const row of rows) store.insertRow('asyncoperation', table, row);
      return () => {
        rows.forEach((row, index) => {
          const parent = parents?.[index];
          if (!parent?.traceId) return;
          traces.remember?.('job:' + row.asyncoperationid, { traceId: parent.traceId, spanId: parent.spanId ?? null });
          if (typeof parent.event === 'function')
            parent.event('job-staged', {
              attributes: {
                kind: entries[index].kind,
                asyncOperationId: row.asyncoperationid,
                chainId: entries[index].chain?.id ?? null,
                chainDepth: entries[index].chain?.depth ?? null,
              },
            });
        });
        for (const row of rows) queued.add(row.asyncoperationid);
        kick();
      };
    },
    /**
     * Inside an open transaction (a commit stager): every Suspended row of a registered kind that `match(row, payload)`
     * accepts turns Ready, so it commits or rolls back with that transaction; returns the function that queues the woken rows
     * once it committed (null when none matched). A waiting classic workflow is woken this way by a change of its record.
     */
    wake(match) {
      const ids = [],
        pending = [],
        rows = store.state.tables?.asyncoperation ?? [];
      for (let index = 0; index < rows.length; index++) {
        const row = rows[index];
        const suspended = row.statecode === SUSPENDED && row.statuscode === WAITING;
        if (!suspended && row.statecode !== LOCKED) continue;
        const payload = jobOf(row);
        if (!payload || !kinds.has(payload.kind) || !match(row, payload)) continue;
        // A Locked row's run may be about to wait: the wake is kept until it ends (wakeAfterRun, wakeDue).
        if (!suspended) {
          pending.push(row.asyncoperationid);
          continue;
        }
        store.mutateRow('asyncoperation', rows, index, { statecode: READY, statuscode: 0 });
        ids.push(row.asyncoperationid);
      }
      if (!ids.length && !pending.length) return null;
      return () => {
        for (const id of ids) {
          wokenEarly.add(id);
          waiting.delete(id);
          requeue(id);
        }
        for (const id of pending) pendingWake.add(id);
        kick();
      };
    },
    /**
     * Follows a job row another runner is ending as Suspended with a postponeuntil (an on-demand workflow run that waits):
     * once the row is Suspended, it turns Ready at that time. Checked on every tick until then.
     */
    watch(id) {
      if (closed) return;
      waiting.add(id);
      const rows = store.state.tables?.asyncoperation ?? [];
      const until = timeOf(rows[indexOf(store, rows, id)]?.postponeuntil);
      kick(Number.isFinite(until) ? Math.max(0, until - nowMs()) : 0);
    },
    /**
     * Holds every job while `isReady()` is false: no job starts, none is pending (settle and close leave it), and its row stays
     * Ready. A starting host holds the runner until its registrations are complete, because a job that ran earlier would find
     * its step without a handler. The host calls start() once isReady() is true.
     */
    holdUntil(isReady) {
      ready = isReady;
    },
    /** Runs the jobs that were staged while the runner was held. Jobs of an earlier process wait for resume(). */
    start() {
      kick();
    },
    /** Finds Ready rows saved before a restart (or imported) and starts the runner. A row left Locked (2/20) by a run that
     * did not finish (a crash during a web hook POST, a failed final write) is Ready again: at-least-once, so a web hook may
     * be delivered twice. One COMMITTED_JOB_RECOVERED diagnostic reports the count. */
    resume() {
      if (closed || !ready()) return;
      const locked = [];
      for (const row of store.state.tables?.asyncoperation ?? []) {
        const id = row.asyncoperationid,
          payload = started.has(id) ? null : jobOf(row);
        if (!payload || !kinds.has(payload.kind)) continue;
        if (row.statecode === READY) queued.add(id);
        else if (row.statecode === LOCKED && row.statuscode === 20) locked.push(id);
        else if (suspendedJob(store.state.tables.asyncoperation, id)) waiting.add(id);
      }
      const timer = suspendedWait();
      if (timer !== null) kick(timer);
      if (locked.length)
        track(
          store
            .transact(() => {
              const rows = store.state.tables?.asyncoperation ?? [];
              let count = 0;
              for (const id of locked) {
                const row = rows[indexOf(store, rows, id)];
                if (row?.statecode !== LOCKED || started.has(id)) continue;
                Object.assign(row, { statecode: READY, statuscode: 0 });
                delete row.startedon;
                count++;
              }
              return count;
            }, TRACKED)
            .then((count) => {
              if (!count) return;
              for (const id of locked) queued.add(id);
              report({
                code: 'COMMITTED_JOB_RECOVERED',
                count,
                message: `${count} job(s) left Locked by an unfinished run are Ready again.`,
              });
              kick();
            }),
        );
      if (queued.size) kick();
    },
    /** Settle close: resume() and kick() run nothing afterwards; enqueued rows wait for the next runtime. */
    close() {
      closed = true;
      stopClock();
    },
    get closed() {
      return closed;
    },
    // A manual scheduler counts a running tick itself (status().pending), and leaves out a blocked one.
    // A postponed row is not pending: like a scheduler timer that is not due, settle does not wait for it. A row that
    // waits only for its start latency is pending: settle waits for it, as a job the platform picks up on its own.
    pending: () =>
      enqueues.size +
      running.size +
      (ticking && !manual() ? 1 : 0) +
      (autoRuns() && (nextWait() === 0 || latencyWait() !== null) ? queued.size : 0),
    async drain() {
      for (;;) {
        await store.flushCommittedEvents();
        // The manual scheduler's drain returns once its running tasks settled or are blocked; a tick still running is blocked.
        const action = selectCommittedWorkDrainAction({
          enqueues,
          running,
          ticking,
          manual,
          autoRuns,
          nextWait,
          latencyWait,
          scheduler,
          kick,
        });
        if (!action) return;
        switch (action.type) {
          case 'enqueues':
          case 'running':
          case 'automatic':
            await action.work;
            continue;
          case 'manual':
            await action.work;
            if (ticking === action.current) return;
            continue;
          case 'immediate':
            await action.work;
            if (hasQueuedWorkAfterTick(ticking, running, enqueues, queued))
              await new Promise((resolve) => setImmediate(resolve));
            continue;
          case 'latency':
            await new Promise((resolve) => setTimeout(resolve, latencyWait()));
            continue;
        }
      }
    },
  });
  // A committed write of a job row through the records pipeline (a Web API Resume, Postpone or Cancel): the runner follows
  // its new state once the write committed.
  if (typeof store.addCommitStager === 'function')
    store.addCommitStager((events) => {
      const ids = events
        .filter((event) => event.entity === 'asyncoperation' && event.operation === 'update')
        .map((event) => event.row?.asyncoperationid)
        .filter((id) => typeof id === 'string');
      if (!ids.length) return null;
      return () => {
        if (closed) return;
        for (const id of ids) follow(id);
        const wait = firstWait();
        if (wait !== null) kick(wait);
      };
    });
  return jobs;
}

/**
 * The one staging step of every committed-event consumer (plug-in steps and web hooks, flow triggers, classic workflows),
 * called inside a data.mjs commit stager: the Ready rows of `entries` (kind defaulted to `kind`) are inserted into the
 * committing transaction, and the returned function, which data.mjs runs only after that commit, applies the consumer's
 * bookkeeping: `ledger` ({ runs, accepted, own }) takes the per-chain run `counts` (bounded maps) and the staged job ids,
 * each buffered diagnostic goes to `report`, then the runner starts. Nothing of it happens when the transaction rolls back;
 * with no entry and no diagnostic it returns null, so the commit is not forced to save.
 */
export function stageCommittedJobs(
  store,
  { kind = null, entries, diagnostics = [], report = () => {}, counts = null, ledger = null },
) {
  if (!entries.length && !diagnostics.length) return null; // nothing staged: the commit is not forced to save
  const start = committedJobs(store).stage(kind ? entries.map((entry) => ({ kind, ...entry })) : entries);
  return () => applyCommittedJobStage({ entries, counts, ledger, diagnostics, report, start });
}

function applyCommittedJobStage({ entries, counts, ledger, diagnostics, report, start }) {
  if (ledger) {
    for (const [id, count] of counts ?? []) {
      ledger.runs.set(id, count);
      ledger.accepted.add(id);
      if (ledger.accepted.size > 2000) ledger.accepted.delete(ledger.accepted.values().next().value);
      if (ledger.runs.size > 1000) ledger.runs.delete(ledger.runs.keys().next().value);
    }
    for (const entry of entries) ledger.own.add(entry.id);
  }
  for (const note of diagnostics) report(note);
  start?.();
}

/** Runs fn outside every trace and request context (a scheduler tick, a timer), so nothing it starts inherits the span of
 * the request that scheduled it; job runners build their own context. */
export const detached = (store, fn) =>
  runWithRequest(null, () => (typeof store?.traces?.detached === 'function' ? store.traces.detached(fn) : fn()));
/** The { traceId, spanId } a staged job remembered (committed-work stage), or null: the job span is then a new root. */
export const jobParent = (store, id) => (id ? (store?.traces?.recall?.('job:' + id) ?? null) : null);

// Every job runs on the job runner (origin host 'job', as flow jobs); a staged job keeps the staging span's portal and preset.
export const jobOrigin = (traces, parentSpanId) => {
  const parent = parentSpanId ? traces.span(parentSpanId)?.origin : null;
  return { host: 'job', portal: parent?.portal ?? null, preset: parent?.preset ?? null };
};

/**
 * The staging half of a traced job (docs/design/tracing.md decision 4): remembers the current span under `key`
 * (`job:<id>`) for the runner and records a `job-staged` event on it. Nothing happens at level off or without a current
 * span (the job then starts a new root). A remembered overflow handle keeps the job in its full trace.
 */
export function stageJob(store, key, attributes = {}) {
  const traces = store?.traces;
  if (!traces?.enabled) return;
  const staging = traces.current();
  if (!staging?.traceId) return;
  traces.remember(key, { traceId: staging.traceId, spanId: staging.spanId ?? null });
  staging.event('job-staged', { attributes });
}

/**
 * The running half: work(span) runs detached (outside every span and request context the scheduler inherited) under a
 * `job` span (module `jobs`, operation `run`, async, origin host `job`) named by the process display name alone
 * (D-R3-24), parented by the span stageJob remembered for `key` (a `staged-by` link on the job, a `triggered` link on the staging span), else a new root. A throw or
 * rejection fails the span; work may fail or end it itself (a job that records its failure on its row). span is null
 * without tracing.
 */
export function runJob(
  store,
  { key = null, name, kind, entity = null, recordId = null, actor = null, attributes = {} },
  work,
) {
  return detached(store, () => {
    const traces = store?.traces;
    if (!traces?.enabled) return work(null);
    const parent = key ? traces.recall(key) : null,
      traceId = parent?.traceId ?? null,
      parentSpanId = parent?.spanId ?? null;
    const span = traces.start({
      kind: 'job',
      name: name ?? kind,
      module: 'jobs',
      operation: 'run',
      entity,
      recordId,
      async: true,
      traceId,
      parentSpanId,
      origin: jobOrigin(traces, parentSpanId),
      ...(actor ? { actor } : {}),
      links: parentSpanId ? [{ traceId, spanId: parentSpanId, relation: 'staged-by' }] : [],
      // D-R3-24: processType and processName name the process, as committed-work.mjs traceJob does.
      attributes: { kind, processType: kind, processName: name ?? null, ...attributes },
    });
    if (parentSpanId && span.spanId)
      traces.link(parentSpanId, { traceId: span.traceId, spanId: span.spanId, relation: 'triggered' });
    return runJobSpan(traces, span, work);
  });
}

/**
 * Runs one committed job under its `job` span (docs/design/tracing.md), parented explicitly by the staging span the trace
 * store remembered for its id (jobParent), else a new root, never by the context the scheduler inherited; async: true marks
 * the new execution segment. run(span) does the work (span is null without a trace store); a throw or rejection fails the
 * span, and a second or later attempt records a retry event. The plug-in, web hook and classic workflow kinds use it.
 * The span is named by the process it runs, its display name alone (D-R3-24 as amended: the kind `job` already says it is a
 * job, so a tree line reads `job <process display name>`), with attributes processType (the job kind
 * unless the runner names one), processId (the runner's, else the workflow definition or plug-in step of the payload) and
 * processName (the runner's name, else the asyncoperation row's name); and the record of its triggering event (D-R3-1).
 */
export function traceJob(
  store,
  { id, payload, event },
  run,
  { name = null, processType = null, processId = null, attributes = {} } = {},
) {
  const traces = store.traces;
  if (!traces?.enabled) return run(null);
  const parent = jobParent(store, id),
    traceId = parent?.traceId ?? null,
    parentSpanId = parent?.spanId ?? null,
    kind = payload?.kind ?? null,
    attempt = (Number(payload?.attempts) || 0) + 1;
  const job = id && store.state ? liveJob(store, id) : null;
  const processName = name ?? job?.rows[job.index]?.name ?? kind ?? 'committed';
  const entity = event?.entity || null;
  let recordId = null;
  try {
    recordId = entity && event?.row ? (event.row[store.resolveMapping(entity).idColumn] ?? null) : null;
  } catch {
    // A table the organization no longer maps: the job names no record.
  }
  const span = traces.start({
    kind: 'job',
    name: processName,
    module: 'jobs',
    operation: 'run',
    entity,
    recordId: recordId?.id ?? recordId,
    async: true,
    traceId,
    parentSpanId,
    origin: jobOrigin(traces, parentSpanId),
    links: parentSpanId ? [{ traceId, spanId: parentSpanId, relation: 'staged-by' }] : [],
    attributes: {
      kind,
      processType: processType ?? kind,
      processId: processId ?? payload?.definitionId ?? payload?.itemId ?? null,
      processName,
      jobId: id ?? null,
      attempt,
      chainId: payload?.chain?.id ?? null,
      depth: payload?.chain?.depth ?? null,
      ...attributes,
    },
  });
  // The staging span names the job it triggered (D-R3-6): its triggered link, the reverse of the job's staged-by link.
  if (parentSpanId && span.spanId)
    traces.link(parentSpanId, { traceId: span.traceId, spanId: span.spanId, relation: 'triggered' });
  if (attempt > 1) span.event('retry', { attributes: { attempt } });
  return runJobSpan(traces, span, run);
}

function runJobSpan(traces, span, work) {
  let result;
  try {
    result = traces.run(span, () => work(span));
  } catch (error) {
    span.fail(error);
    throw error;
  }
  return Promise.resolve(result).then(
    (value) => {
      span.end();
      return value;
    },
    (error) => {
      span.fail(error);
      throw error;
    },
  );
}

/** The asyncoperation row of a durable job, found again by id: a commit in between may have replaced the state. */
export function liveJob(store, id) {
  const rows = store.state.tables.asyncoperation ?? [];
  return { rows, index: indexOf(store, rows, id) };
}
