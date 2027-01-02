// Cloud flow run store: one `flowrun` row per run (the standard Dataverse table) plus the replay state in
// state.simulator.flowRuns[runId] = { processId, definitionHash, input, parameters, steps, journal, wait, notResumable,
// traceSealed?, volatile?, depth?, chain?, triggerRow?, answer?, failedAction? }. failedAction names the action that failed the
// run, which the hosted error text of its row does not. triggerRow names the row whose change started the run, also after
// the run's input is dropped. depth and chain are the run's child flow nesting and trigger chain, which its
// resumes go on with; answer is the outcome of its wait, kept until the resume so that a restart does not lose it. volatile is the run's
// tape of volatile draws (utcNow, guid), kept with its suspension: an entry without it resumes with an empty tape.
// Trace ids never enter that state: the trace store remembers a run's first flow-run span as 'flow-run:<runId>'.
//
// A run that waits (delay, approval, webhook) is suspended: its row becomes Waiting and the wait is recorded. Resume is
// deterministic replay: resume() answers the `steps` mock map for executeFlowDefinition, built from the steps configured
// at start, every journalled connector action as { mode: 'mock', status, outputs } and the suspended action's outcome,
// so completed connector calls are not executed again. The run's non-secret flow parameter values are frozen at start and
// replayed on resume; a replay that reaches a live provider call before every journalled path is consumed fails the run
// NotResumable (ReplayDiverged, flow-runtime.mjs). Journal keys carry the occurrence ('path#2'), so a loop body replays each
// iteration. Secure outputs (journalled actions, secure waiting actions and, as sealedInput, what a secured trigger received)
// are sealed in state (AES-256-GCM, flow-vault.mjs, key file under the state directory): a resume, also after a restart over
// the same state directory, replays them; without a state directory the key lives in this process, so a resume after a restart
// is NotResumable naming the action or the trigger.
// An open run has an AbortSignal (signalOf); cancel() aborts it, so the interpreter schedules nothing more and provider calls
// in flight are aborted.
// A parent waiting on a child run (wait kind child) is resumed by the child's completion.
// recover (rearm) ends what a stopped process left open: a Running run that no process executes fails FlowRunInterrupted, since
// its actions may have run without being journalled, and a wait that was already answered is resumed.
//
// Wait timers (timeoutAt, and `until` of a delay) run on the store's scheduler. They are in-memory: rearm() schedules
// them again from the recorded waits after a restart. A durable committed job (committed-work.mjs) runs as soon as it is
// written and has no due time, so it does not carry a timer.
// ponytail: in-memory wait timers re-armed by rearm(); move them to a due-time job row when committedJobs gains one.
// The flowrun status text values and the Approvals timeout outputs are guesses of the native ones.
import { FLOW_RUN_TABLE } from './organization-tables.mjs';
import { DataError } from './data-error.mjs';
import { organizationRecord } from './organization-context.mjs';
import { stampMs, storeScheduler, systemClock, systemIds } from './runtime-clock.mjs';
import { childWithoutResponse, runTrackedFlow, triggerPrincipal } from './flow-runtime.mjs';
import { runOwned } from './dataverse-transaction-context.mjs';
import { flowVault } from './flow-vault.mjs';
import { cloneStateData } from './state-clone.mjs';
import { untrackedMember } from './state-tracking.mjs';
const OPEN = new Set(['Running', 'Waiting']);
const TERMINAL = new Set(['Succeeded', 'Failed', 'Cancelled', 'TimedOut']);
const ACTION_STATUSES = new Set(['Succeeded', 'Failed', 'Skipped', 'TimedOut']);
// https://learn.microsoft.com/power-automate/dataverse/cloud-flow-run-metadata
const DEFAULT_HISTORY_SECONDS = 28 * 24 * 60 * 60;
// child: a parent run waiting on a child flow run (wait.id is the child run id); the child's completion resumes it.
const WAIT_KINDS = new Set(['delay', 'approval', 'webhook', 'child']);
// The outcome of a parent's Workflow action from its child run's end: a Response below 400 succeeds, anything else fails it.
const childOutcome = ({ status, outputs, error }, runId) =>
  status === 'Succeeded' && !(outputs?.statusCode >= 400) // NOSONAR: operand can be NaN or undefined, the negated test differs
    ? { status: 'Succeeded', outputs: outputs ?? {} }
    : {
        status: 'Failed',
        outputs: outputs ??
          childWithoutResponse(status === 'Cancelled' ? 'FlowRunCancelled' : error?.code, runId) ?? {
            error: {
              code: error?.code ?? 'ChildFlowFailed',
              message: error?.message ?? 'The child flow run ended ' + status + '.',
            },
          },
      };
const timedOut = () => ({
  status: 'TimedOut',
  outputs: { error: { code: 'ActionTimedOut', message: 'The action wait timed out.' } },
});
const notWaiting = () => new DataError('The flow run is not waiting.', 409, 'FlowRunNotWaiting');
// The runs this process executes, per DataStore: a Running row outside this set was left by a process that stopped.
const executing = new WeakMap();
const executingOf = (store) => {
  if (!executing.has(store)) executing.set(store, new Set());
  return executing.get(store);
};
const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
// A trigger's row may come from a paged table, which native cloning refuses.
const clone = (value) => (value === undefined ? null : cloneStateData(value));
const timeOf = (value) => {
  if (value == null) return null;
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) throw new DataError('A wait time must be a date.', 400, 'InvalidRequest');
  return ms;
};

export function createFlowRunStore({
  store,
  clock = store?.clock ?? systemClock,
  ids = store?.ids ?? systemIds,
  scheduler = null,
  limits = {},
  diagnostic = () => {},
  approvals = null,
  resumeRun = null,
  stateDirectory = null,
  vault = flowVault(stateDirectory),
  flowName = () => null,
} = {}) {
  if (!store || typeof store.transact !== 'function') throw new TypeError('createFlowRunStore requires a DataStore');
  const keepRuns = limits.keepRuns ?? 200,
    keepJournals = limits.keepJournals ?? 50;
  const now = () => +clock.now();
  const iso = (ms) => new Date(ms).toISOString();
  const timers = new Map(); // runId -> scheduler handle
  // Process memory only, never state: the answers of child runs that ended before their parent recorded the wait on them, and
  // the cancellation controller of each open run.
  const childAnswers = new Map(),
    controllers = new Map(),
    active = executingOf(store);
  // A secure outcome in state is { status, secure: true, sealed } (views show { status, secure: true } only).
  const sealedEntry = (status, outputs, attempts) => ({
    status,
    secure: true,
    sealed: vault.seal(clone(outputs ?? {})),
    ...(Array.isArray(attempts) ? { attempts: clone(attempts) } : {}),
  });
  const viewJournal = (journal) =>
    journal && Object.fromEntries(Object.entries(journal).map(([path, { sealed, ...entry }]) => [path, clone(entry)]));
  const tasks = () => scheduler ?? storeScheduler(store);
  const runs = () => {
    store.state.simulator ??= {};
    store.state.simulator.flowRuns ??= {};
    return store.state.simulator.flowRuns;
  };
  /** The entry of a run to change, inside a write. */
  const runEntry = (id) => (Object.hasOwn(runs(), id) ? runs()[id] : undefined);
  /** The same to read only: no rollback point of a transaction copies it (state-tracking.mjs). */
  const readEntry = (id) => {
    const all = untrackedMember(store.state.simulator, 'flowRuns');
    return all && Object.hasOwn(all, id) ? untrackedMember(all, id) : undefined;
  };
  /** The flow of a run, as a person knows it. */
  const nameOf = (id) => flowName(readEntry(id)?.processId) ?? 'a waiting flow run';
  const table = () => (store.state.tables.flowrun ??= []);
  // Locally tracked runs use the default partition. Other partitions may repeat their IDs.
  const localRun = (row) => row.partitionid == null;
  const indexOf = (id) => table().findIndex((row) => localRun(row) && same(row.flowrunid, id));
  // start() appends each run, so table order is start order: newest first is that order reversed. starttime is for display
  // only, so a wall clock stepped back (an NTP or WSL time resync) cannot reorder runs or make pruning drop the newest one.
  const newestFirst = (rows) => rows.toReversed();
  // Joins the caller's transaction (a flow run inside a committed write) or runs its own. Every callback takes its rows and
  // entries again, so its rollback copies only the tables it reaches (DataStore#transact `tracked`).
  const write = (fn) => store.transact(fn, { nested: true, tracked: true });
  const notFound = () => new DataError('The flow run does not exist.', 404, 'FlowRunNotFound');
  const entryOf = (id) => {
    const index = indexOf(id),
      entry = runEntry(id);
    if (index < 0 || !entry) throw notFound();
    return { index, row: table()[index], entry };
  };
  const setRow = (index, values) => store.mutateRow('flowrun', table(), index, values);
  // The trace and span of a run's first flow-run span (a run resumed after a restart: its resume span), while the trace
  // store remembers it (flow-runtime.mjs runTrackedFlow).
  const traceOf = (id) => {
    const first = store.traces?.recall?.('flow-run:' + id);
    return first?.traceId ? { traceId: first.traceId, traceSpanId: first.spanId ?? null } : {};
  };

  // Reads use the same elastic expiry filter as Dataverse. Mutations still address the backing table by index.
  const visibleRows = () => store.tableRows(FLOW_RUN_TABLE).filter(localRun);
  const view = (id) => viewRow(visibleRows().find((row) => same(row.flowrunid, id)));
  function viewRow(row, { journal = true } = {}) {
    if (!row) return null;
    const id = row.flowrunid;
    const entry = readEntry(id);
    if (!entry) return null;
    return {
      id: row.flowrunid,
      processId: row.workflowid,
      status: row.status,
      starttime: row.starttime,
      endtime: row.endtime ?? null,
      triggertype: entry.trigger ?? row.triggertype ?? null,
      triggerRow: clone(entry.triggerRow),
      correlationId: row.correlationid ?? null,
      errorCode: row.errorcode ?? null,
      errorMessage: row.errormessage ?? null,
      failedAction: clone(entry.failedAction),
      definitionHash: entry.definitionHash ?? null,
      wait: clone(entry.wait),
      notResumable: entry.notResumable ?? null,
      journalPruned: Boolean(entry.journalPruned),
      ...traceOf(id),
      ...(journal ? { journal: viewJournal(entry.journal) } : {}),
    };
  }

  const disarm = (id) => {
    if (timers.has(id)) {
      tasks().cancel(timers.get(id));
      timers.delete(id);
    }
  };
  function arm(id, wait) {
    disarm(id);
    const due = [
      wait.timeoutAt != null && ['timeout', timeOf(wait.timeoutAt)],
      wait.kind === 'delay' && wait.until != null && ['until', timeOf(wait.until)],
    ]
      .filter(Boolean)
      .sort((a, b) => a[1] - b[1])[0];
    if (!due) return;
    // A suspended run's wake-up: nothing in process awaits it (the run and a parent waiting on it are suspended), so it is
    // not a continuation of the task that armed it (runtime-clock.mjs), such as the committed job that ran the flow.
    const handle = tasks().schedule(() => fire(id, wait.id, due[0]), Math.max(0, due[1] - now()), {
      name: 'flow-run-wait',
      continuation: false,
      label: () => nameOf(id),
    });
    if (handle !== null) timers.set(id, handle);
  }
  // A due wait: a delay ends Succeeded, a timeout ends TimedOut (runAfter ['TimedOut'] branches run on resume). An answer that
  // was already recorded wins over the time, so the run never ends TimedOut on an approval that says Approved.
  async function fire(id, waitId, reason) {
    timers.delete(id);
    const current = () => {
      const entry = runEntry(id);
      return entry?.wait?.id === waitId && table()[indexOf(id)]?.status === 'Waiting' ? entry : null;
    };
    if (!current()) return;
    if (reason === 'timeout' && current().wait.kind === 'approval') await approvals?.close?.(waitId, 'TimedOut');
    const entry = current();
    if (!entry) return;
    const ended = endedWait({ entry, wait: entry.wait });
    let outcome = reason === 'timeout' ? timedOut() : { status: 'Succeeded' };
    if (ended?.status) outcome = ended;
    if (resumeRun) return resumeRun(id, outcome, { waitId });
    if (reason === 'timeout')
      return api.complete(id, {
        status: 'TimedOut',
        error: { code: 'ActionTimedOut', message: 'The action wait timed out.' },
      });
    diagnostic({ code: 'FLOW_RESUME_NOT_WIRED', runId: id, waitId });
  }

  // The recorded answer of a wait (sealed for a secure action), kept until the resume takes it.
  const keepAnswer = (entry, outcome) => {
    entry.answer ??= entry.wait.secure ? { sealed: vault.seal(clone(outcome)) } : clone(outcome);
  };
  // The recorded outcome of a wait that ended without its run being resumed, null while it is still open.
  function endedWait({ entry, wait }) {
    if (entry.answer) {
      const answer = entry.answer.sealed ? vault.open(entry.answer.sealed) : clone(entry.answer);
      return answer ?? { unreadable: true };
    }
    if (wait.kind === 'approval' && typeof approvals?.outputs === 'function') {
      const status = approvals.get(wait.id)?.status ?? 'Pending';
      if (status === 'Pending') return null;
      if (status === 'TimedOut') return timedOut();
      if (status === 'Cancelled') return { cancelled: true };
      return { status: 'Succeeded', outputs: approvals.outputs(wait.id) };
    }
    if (wait.kind !== 'child') return null;
    const child = table()[indexOf(wait.id)];
    if (!child)
      return childOutcome({
        status: 'Failed',
        error: { code: 'FlowRunNotFound', message: 'The child flow run is no longer in the run history.' },
      });
    // A child whose row in the run history was edited to an end, which the Web API allows, leaves only its status and error.
    return TERMINAL.has(child.status)
      ? childOutcome({ status: child.status, error: { code: child.errorcode, message: child.errormessage } }, wait.id)
      : null;
  }
  const recoverRun = async (id, waitId) => {
    timers.delete(id);
    const row = table()[indexOf(id)],
      entry = runEntry(id);
    if (!entry || !row) return;
    if (waitId === null) {
      if (row.status !== 'Running' || active.has(id)) return;
      diagnostic({ code: 'FLOW_RUN_INTERRUPTED', runId: id, processId: entry.processId });
      await api.complete(id, {
        status: 'Failed',
        error: {
          code: 'FlowRunInterrupted',
          message: 'The flow run was interrupted: the runtime stopped while it ran. Its finished actions stay done.',
        },
      });
      return;
    }
    const outcome =
      row.status === 'Waiting' && entry.wait?.id === waitId ? endedWait({ entry, wait: entry.wait }) : null;
    if (outcome?.cancelled) await api.complete(id, { status: 'Cancelled' });
    else if (outcome?.unreadable)
      await api.complete(id, {
        status: 'Failed',
        error: {
          code: 'NotResumable',
          message: 'The flow run cannot resume: SecureOutputs (action ' + entry.wait.actionPath + ').',
        },
      });
    else if (outcome) await resumeRun(id, outcome, { waitId });
  };
  // Recovery runs on the scheduler, so rearm() stays a synchronous read of the state.
  const scheduleRecovery = (id, waitId) => {
    const handle = tasks().schedule(
      () =>
        recoverRun(id, waitId).catch((error) =>
          diagnostic({
            code: 'FLOW_RUN_RECOVERY_FAILED',
            runId: id,
            error: { code: error?.code ?? 'FlowRunRecoveryFailed', message: error?.message },
          }),
        ),
      0,
      { name: 'flow-run-recovery', continuation: false, label: () => nameOf(id) },
    );
    if (handle !== null) timers.set(id, handle);
  };

  // Bounds: remove the oldest completed runs beyond keepRuns; drop journals and inputs of completed runs beyond keepJournals;
  // drop finished approvals beyond keepRuns (every Pending one stays).
  // ponytail: every write of a run visits the names of all kept runs, so these bounded sizes keep its cost flat.
  function pruneIn() {
    const all = runs(),
      rows = table();
    const tracked = newestFirst(rows.filter((row) => localRun(row) && readEntry(row.flowrunid)));
    const remove = new Set(
      tracked
        .slice(keepRuns)
        .filter((row) => TERMINAL.has(row.status))
        .map((row) => row.flowrunid),
    );
    for (let i = rows.length - 1; i >= 0; i--)
      if (localRun(rows[i]) && remove.has(rows[i].flowrunid)) {
        delete all[rows[i].flowrunid];
        store.removeRow('flowrun', rows, i);
      }
    let pruned = 0;
    for (const row of tracked.filter((r) => !remove.has(r.flowrunid) && TERMINAL.has(r.status)).slice(keepJournals)) {
      if (readEntry(row.flowrunid).journalPruned) continue;
      Object.assign(runEntry(row.flowrunid), {
        journal: null,
        steps: null,
        input: null,
        parameters: null,
        volatile: null,
        journalPruned: true,
      });
      pruned++;
    }
    let approvalsPruned = 0;
    const approvalMap = store.state.simulator?.approvals;
    if (approvalMap) {
      // Newest completionDate first; equal dates (a stamp held across a small clock step) list the later created first.
      const finished = Object.entries(approvalMap)
        .filter(([, approval]) => approval?.status !== 'Pending')
        .reverse()
        .sort(([, a], [, b]) => String(b?.completionDate ?? '').localeCompare(String(a?.completionDate ?? '')));
      for (const [id] of finished.slice(keepRuns)) {
        delete approvalMap[id];
        approvalsPruned++;
      }
    }
    if (pruned || remove.size || approvalsPruned)
      diagnostic({
        code: 'FLOW_RUN_JOURNAL_PRUNED',
        journals: pruned,
        runs: remove.size,
        approvals: approvalsPruned,
        keepRuns,
        keepJournals,
      });
    return { runs: remove.size, journals: pruned, approvals: approvalsPruned };
  }

  const api = {
    scheduler: tasks,
    /** The sealing vault of this runtime's state directory (flow-vault.mjs): flow callback keys use it too. */
    vault,
    /** The host's replay entry point; timers call it with the wait outcome. */
    setResumeRun(fn) {
      resumeRun = typeof fn === 'function' ? fn : null;
    },

    /** parameters: the run's resolved non-secret flow parameter values (never a Secret one); resume() answers them. */
    /** background: an on-demand run that completes without a Response (resume() answers it back). */
    /** sealed: the run captures no trace payloads (flow-runtime.mjs flowSealed, or a sealed parent); its resume keeps it. */
    /** secureInput: the trigger keeps what it received secret, so state has the input only sealed. */
    /** depth, chain ({ id, depth }): the run's child flow nesting and its row-trigger chain (resume() answers them back). */
    async start({
      processId,
      trigger = null,
      input = {},
      correlationId = null,
      definitionHash = null,
      steps = {},
      parameters = null,
      background = false,
      sealed = false,
      secureInput = false,
      depth = 0,
      chain = null,
      target = null,
    } = {}) {
      if (typeof processId !== 'string' || !processId)
        throw new DataError('A flow run needs its workflow id.', 400, 'InvalidRequest');
      const id = ids.uuid(),
        at = iso(stampMs(store, clock));
      const triggerName = trigger == null ? null : String(trigger);
      const recurring = triggerName === 'Recurrence';
      await write(() => {
        store.insertRow('flowrun', table(), {
          flowrunid: id,
          name: id,
          workflowid: processId,
          workflow: processId,
          status: 'Running',
          starttime: at,
          createdon: at,
          modifiedon: at,
          endtime: null,
          triggertype: recurring ? 'Scheduled' : triggerName,
          correlationid: correlationId ?? id,
        });
        runs()[id] = {
          processId,
          ...(recurring ? { trigger: triggerName } : {}),
          definitionHash,
          ...(secureInput ? { input: null, sealedInput: vault.seal(clone(input)) } : { input: clone(input) }),
          parameters: clone(parameters),
          steps: clone(steps),
          journal: {},
          wait: null,
          notResumable: null,
          ...(background ? { background: true } : {}),
          ...(sealed ? { traceSealed: true } : {}),
          ...(depth ? { depth } : {}),
          ...(chain ? { chain: { id: chain.id, depth: chain.depth } } : {}),
          ...(target?.entity ? { triggerRow: { table: target.entity, id: target.recordId ?? null } } : {}),
        };
        active.add(id);
      });
      return view(id);
    },

    /** Records that an open run's Power Pages caller no longer waits for its Response (exported-operations.mjs): kept with the
     * run, so the run's Response action fails also on a resume after a restart (flow-runtime.mjs context.responseClosed). */
    closeResponse(runId) {
      return write(() => {
        const entry = runEntry(runId),
          row = table()[indexOf(runId)];
        if (entry && row && !TERMINAL.has(row.status)) entry.responseClosed = true;
      });
    },
    /** Whether closeResponse recorded the run. */
    responseClosed(runId) {
      return readEntry(runId)?.responseClosed === true;
    },

    /** The AbortSignal of an open run (created on first use); cancel() aborts it. */
    signalOf(runId) {
      if (!controllers.has(runId)) controllers.set(runId, new AbortController());
      return controllers.get(runId).signal;
    },

    /** Records one executed connector action (attempts: its retry attempts); actionPath carries its loop iteration ('path#2' for the
     * second iteration of a loop body). Secure outputs are sealed (flow-vault.mjs), never written in clear. */
    journal(runId, actionPath, { status = 'Succeeded', outputs = {}, secure = false, attempts = null } = {}) {
      if (!ACTION_STATUSES.has(status)) throw new DataError('Invalid journalled action status.', 400, 'InvalidRequest');
      return write(() => {
        const { row, entry } = entryOf(runId);
        if (row.status !== 'Running')
          throw new DataError('Only a running flow run journals actions.', 409, 'FlowRunNotRunning');
        const repeated = Object.hasOwn(entry.journal ?? {}, actionPath);
        entry.journal ??= {};
        entry.journal[actionPath] = secure
          ? sealedEntry(status, outputs, attempts)
          : { status, outputs: clone(outputs), ...(Array.isArray(attempts) ? { attempts: clone(attempts) } : {}) };
        if (repeated && !entry.notResumable) {
          entry.notResumable = 'RepeatedAction';
          diagnostic({ code: 'FLOW_RUN_NOT_RESUMABLE', runId, actionPath, reason: 'RepeatedAction' });
        }
      });
    },

    async suspend(runId, { actionPath, wait, volatile } = {}) {
      if (typeof actionPath !== 'string' || !actionPath)
        throw new DataError('A suspended run needs its action path.', 400, 'InvalidRequest');
      if (!wait || !WAIT_KINDS.has(wait.kind) || typeof wait.id !== 'string' || !wait.id)
        throw new DataError('A wait needs a kind (delay, approval, webhook) and an id.', 400, 'InvalidRequest');
      const recorded = {
        kind: wait.kind,
        id: wait.id,
        actionPath,
        ...(wait.until != null ? { until: iso(timeOf(wait.until)) } : {}),
        ...(wait.timeoutAt != null ? { timeoutAt: iso(timeOf(wait.timeoutAt)) } : {}),
        ...(wait.assignedTo != null ? { assignedTo: clone(wait.assignedTo) } : {}),
        ...(wait.secure ? { secure: true } : {}),
      };
      let ended = null;
      await write(() => {
        const { index, row, entry } = entryOf(runId);
        if (row.status !== 'Running')
          throw new DataError('Only a running flow run can wait.', 409, 'FlowRunNotRunning');
        // A child wait: the child run records its owner (parent run, action path); a child that already ended resumes it now.
        if (wait.kind === 'child') {
          // Completion can already have discarded the history row. The pending answer belongs to the parent.
          ended = childAnswers.get(wait.id);
          if (!ended || indexOf(wait.id) >= 0) {
            const child = entryOf(wait.id);
            child.entry.parent = { runId, actionPath };
            if (TERMINAL.has(child.row.status)) ended ??= { status: child.row.status };
          }
          childAnswers.delete(wait.id);
        }
        setRow(index, { status: 'Waiting', modifiedon: iso(stampMs(store, clock)) });
        entry.wait = recorded;
        entry.volatile = clone(volatile ?? {});
        delete entry.answer;
        if (ended) keepAnswer(entry, childOutcome(ended, recorded.id));
      });
      active.delete(runId);
      arm(runId, recorded);
      if (ended && resumeRun) await resumeRun(runId, childOutcome(ended, recorded.id));
      return view(runId);
    },

    /** Turns a Waiting run back to Running and answers the replay inputs: { steps, input, parameters, replay, processId, correlationId,
     * definitionHash, depth, chain }; replay lists the journalled action paths the run must consume as mocks before any live
     * provider call. waitId names the wait the outcome answers: another current wait is FlowRunNotWaiting. */
    async resume(runId, outcome = {}, { definitionHash, waitId = null } = {}) {
      const status = outcome.status ?? 'Succeeded';
      if (!ACTION_STATUSES.has(status)) throw new DataError('Invalid wait outcome status.', 400, 'InvalidRequest');
      const { row, entry } = entryOf(runId);
      const answers = (wait) => waitId === null || wait?.id === waitId;
      if (row.status !== 'Waiting' || !answers(entry.wait)) throw notWaiting();
      // A sealed secure output that this runtime's key cannot open (a memory-only runtime after a restart) names its action.
      const opened = Object.fromEntries(
        Object.entries(entry.journal ?? {})
          .filter(([, done]) => done.secure)
          .map(([path, done]) => [path, vault.open(done.sealed)]),
      );
      const secureAt = Object.entries(opened).find(([, value]) => value === undefined)?.[0];
      const input = entry.sealedInput ? vault.open(entry.sealedInput) : entry.input;
      const reason =
        entry.notResumable ??
        (entry.sealedInput && input === undefined ? 'SecureOutputs (trigger)' : null) ??
        (secureAt ? 'SecureOutputs (action ' + secureAt + ')' : null) ??
        (definitionHash && entry.definitionHash && definitionHash !== entry.definitionHash
          ? 'DefinitionChanged'
          : null);
      if (reason) {
        await api.complete(runId, {
          status: 'Failed',
          error: { code: 'NotResumable', message: 'The flow run cannot resume: ' + reason + '.' },
        });
        throw new DataError('The flow run cannot resume: ' + reason + '.', 409, 'NotResumable');
      }
      disarm(runId);
      return write(() => {
        // The real guard: a second resume of the same wait may have answered between the check above and this write.
        const { index, row: current, entry: live } = entryOf(runId);
        if (current.status !== 'Waiting' || !live.wait || !answers(live.wait)) throw notWaiting();
        // A secure waiting action (secureData outputs): state keeps { status, secure: true }, the answer stays in process memory.
        if (live.wait.secure) {
          live.journal[live.wait.actionPath] = sealedEntry(status, outcome.outputs);
          opened[live.wait.actionPath] = clone(outcome.outputs ?? {});
        }
        // The end of a Wait has no outputs.
        else {
          const outputs = outcome.outputs ?? (live.wait.kind === 'delay' ? null : {});
          live.journal[live.wait.actionPath] = { status, outputs: clone(outputs) };
        }
        live.wait = null;
        delete live.answer;
        active.add(runId);
        setRow(index, { status: 'Running', modifiedon: iso(stampMs(store, clock)) });
        // journal answers every occurrence-keyed entry (flow-runtime.mjs replays 'path#2' for a loop body's second run); steps
        // keeps the first-occurrence mocks for callers that execute the replay directly. Neither is written to state.
        const journal = Object.fromEntries(
          Object.entries(live.journal).map(([path, done]) => [
            path,
            { status: done.status, outputs: clone(done.secure ? opened[path] : done.outputs) },
          ]),
        );
        const mocks = Object.fromEntries(
          Object.entries(journal)
            .filter(([path]) => !/#[\d.]+$/.test(path))
            .map(([path, done]) => [path, { mode: 'mock', ...clone(done) }]),
        );
        return {
          steps: { ...clone(live.steps ?? {}), ...mocks },
          configured: clone(live.steps ?? {}),
          journal,
          input: clone(input),
          parameters: clone(live.parameters ?? null),
          replay: Object.keys(live.journal),
          processId: live.processId,
          correlationId: table()[index].correlationid,
          definitionHash: live.definitionHash ?? null,
          background: Boolean(live.background),
          sealed: live.traceSealed === true,
          volatile: clone(live.volatile ?? {}),
          depth: live.depth ?? 0,
          chain: live.chain ? clone(live.chain) : null,
        };
      });
    },

    /** failedAction: the action that failed the run (flow-runtime.mjs failedActionOf). */
    /** outputs: a child run's Response ({ statusCode, headers, body }); the parent waiting on it resumes with it. */
    async complete(runId, { status = 'Succeeded', error = null, outputs = null, failedAction = null } = {}) {
      if (!TERMINAL.has(status))
        throw new DataError('A completed flow run needs a terminal status.', 400, 'InvalidRequest');
      disarm(runId);
      let parent = null;
      let unretained;
      await write(() => {
        const { index, row, entry } = entryOf(runId);
        if (TERMINAL.has(row.status)) return; // a run cancelled meanwhile keeps its status
        const at = stampMs(store, clock);
        // An open row backs a resumable execution. Only completed history is eligible for elastic-table expiry.
        const ttl = organizationRecord(store)?.flowruntimetoliveinseconds ?? DEFAULT_HISTORY_SECONDS;
        setRow(index, {
          status,
          endtime: iso(at),
          modifiedon: iso(at),
          ...(ttl > 0 ? { ttlinseconds: ttl } : {}),
          duration: Math.max(0, at - Date.parse(row.starttime)),
          ...(error
            ? { errorcode: String(error.code ?? 'FlowRunFailed'), errormessage: String(error.message ?? '') }
            : {}),
        });
        Object.assign(entry, { wait: null, input: null, parameters: null });
        if (failedAction) entry.failedAction = clone(failedAction);
        delete entry.sealedInput;
        delete entry.answer;
        // Only a parent still Waiting on this child run is resumed (a cancelled parent is left alone).
        const owner = entry.parent ? runEntry(entry.parent.runId) : null,
          ownerRow = entry.parent ? table()[indexOf(entry.parent.runId)] : null;
        if (ownerRow?.status === 'Waiting' && owner?.wait?.kind === 'child' && same(owner.wait.id, runId)) {
          parent = entry.parent;
          keepAnswer(owner, childOutcome({ status, outputs, error }, runId));
        }
        // ponytail: a child that ends before its parent recorded the wait hands its answer over in memory, bounded to 200 runs.
        else if (!entry.parent && row.triggertype === 'ChildFlow') {
          childAnswers.set(runId, { status, outputs: clone(outputs), error: clone(error) });
          if (childAnswers.size > 200) childAnswers.delete(childAnswers.keys().next().value);
        }
        if (ttl === 0) {
          unretained = view(runId);
          store.removeRow('flowrun', table(), index);
          delete runs()[runId];
        }
        pruneIn();
      });
      controllers.delete(runId);
      active.delete(runId);
      if (parent && resumeRun) await resumeRun(parent.runId, childOutcome({ status, outputs, error }, runId));
      return unretained ?? view(runId);
    },

    async cancel(runId) {
      const { row, entry } = entryOf(runId);
      if (!OPEN.has(row.status)) return false;
      // Abort first: the interpreter stops scheduling and provider calls in flight end before the row write queues.
      controllers.get(runId)?.abort(new DataError('The flow run was cancelled.', 409, 'FlowRunCancelled'));
      if (entry.wait?.kind === 'approval') await approvals?.close?.(entry.wait.id, 'Cancelled');
      await api.complete(runId, { status: 'Cancelled' });
      return true;
    },
    async cancelAll(processId) {
      let count = 0;
      for (const run of api.list({ processId })) if (OPEN.has(run.status) && (await api.cancel(run.id))) count++;
      return count;
    },

    get: (runId) => view(runId),
    /** Whether the state still holds the run: a reset or a preset removes it. */
    recorded: (runId) => readEntry(runId) !== undefined,
    list({ processId, status } = {}) {
      return newestFirst(
        visibleRows().filter(
          (row) =>
            readEntry(row.flowrunid) &&
            (!processId || same(row.workflowid, processId)) &&
            (!status || row.status === status),
        ),
      ).map((row) => viewRow(row, { journal: false }));
    },
    /** Waiting runs and their waits; state 'overdue' or 'pending' filters by timeoutAt against the clock. */
    waits({ state } = {}) {
      const at = now();
      return visibleRows()
        .filter((row) => row.status === 'Waiting' && readEntry(row.flowrunid)?.wait)
        .map((row) => {
          const wait = readEntry(row.flowrunid).wait;
          return {
            runId: row.flowrunid,
            processId: row.workflowid,
            ...clone(wait),
            overdue: wait.timeoutAt != null && Date.parse(wait.timeoutAt) <= at,
          };
        })
        .filter((w) => !state || (state === 'overdue') === w.overdue);
    },
    /** Keeps the answer of a wait with its run before the resume that takes it is scheduled (the first answer stays). */
    keepAnswer: (runId, waitId, outcome) =>
      write(() => {
        const entry = runEntry(runId);
        if (entry?.wait?.id === waitId) keepAnswer(entry, outcome);
      }),
    /** The recorded row-triggered runs of one trigger chain (flow-triggers.mjs counts them against maxChainRuns). */
    chainRuns: (chainId) =>
      (store.state.tables.flowrun ?? []).filter(
        (row) => localRun(row) && row.triggertype === 'Automated' && readEntry(row.flowrunid)?.chain?.id === chainId,
      ).length,
    /** Schedules the timers of every recorded wait again (after a restart or a state load) and recovers what the stopped
     * process left: interrupted runs end Failed and waits that already have their answer resume. Returns the number armed. */
    rearm() {
      let count = 0;
      for (const row of table())
        if (localRun(row) && row.status === 'Running' && readEntry(row.flowrunid)) {
          const id = row.flowrunid;
          if (!active.has(id) && !timers.has(id)) scheduleRecovery(id, null);
        }
      for (const wait of api.waits()) {
        if (timers.has(wait.runId)) continue;
        if (resumeRun && endedWait({ entry: readEntry(wait.runId), wait })) scheduleRecovery(wait.runId, wait.id);
        else if (wait.timeoutAt != null || wait.until != null) {
          arm(wait.runId, wait);
          count++;
        }
      }
      return count;
    },
    prune: () => write(pruneIn),
    close() {
      for (const id of [...timers.keys()]) disarm(id); // NOSONAR: cancellation can mutate the timer map while iterating
    },
    describe,
  };
  return api;
}

const REPEATED = Symbol('repeated answer');
// The host's run store per DataStore (attach): the row-trigger runner and the portal cloud-flow route find it here.
const attached = new WeakMap();
/** The run store attached to this DataStore's organization, or null (then flows run untracked, as without a store). */
export const flowRunsOf = (store) => (store && attached.get(store)) ?? null;

/**
 * The host composition (organization-host.mjs): a run store whose resumeRun replays a waiting run through runTrackedFlow with
 * the flow's current source and choices (flowOf = host cloudFlow); each action takes the organization's change slot and a
 * store transaction for its own commit. attach(api) sets api.flowRuns and api.resumeRun (sim-flow-routes.mjs), registers the store for flowRunsOf and
 * re-arms recorded wait timers (unless `rearm: false`); close() stops the timers (only this store's scheduler handles) and unregisters.
 * Every kind of run (row trigger, ExecuteWorkflow, portal request, child flow) replays the same way: its input, steps and
 * journal are in the run state, and the definition, identity and connections come from flowOf(processId).
 */
export function createHostFlowRuns({
  store,
  clock = null,
  ids = null,
  scheduler = null,
  limits,
  diagnostic = () => {},
  approvals = null,
  flowOf,
  stateDirectory = null,
}) {
  let change = (fn) => fn();
  const runs = createFlowRunStore({
    store,
    ...(clock ? { clock } : {}),
    ...(ids ? { ids } : {}),
    scheduler,
    limits,
    diagnostic,
    approvals,
    stateDirectory,
    flowName: (processId) => flowOf?.(processId)?.name,
  });
  // Requests held for a waiting run's Response (exported-operations.mjs awaitPortalFlowResponse): runId -> settle callbacks.
  const responseWaiters = new Map();
  // The answers of runs that ended inside their own suspend() (their child had already ended), before the request could wait
  // for them. Taken by awaitResponse; ponytail: a run that no request waits for leaves its answer here, bounded to 200 runs.
  const earlyAnswers = new Map(),
    suspending = new Set();
  let closed = false;
  const settleWaiters = (runId, value) => {
    const waiters = responseWaiters.get(runId);
    responseWaiters.delete(runId);
    for (const settle of waiters ?? []) settle(value);
    return Boolean(waiters);
  };
  // A reset or a preset that removes a waiting run cancels the requests held for its Response: nothing resumes it.
  const releaseRemoved = () => {
    for (const runId of responseWaiters.keys())
      if (!runs.recorded(runId)) settleWaiters(runId, { status: 'Cancelled' });
  };
  const stopReleasing = store.onReplaced?.(releaseRemoved);
  // Release HTTP requests before a host drains its handlers. Durable run timers belong to the later store close.
  const closeResponses = () => {
    closed = true;
    for (const runId of responseWaiters.keys()) settleWaiters(runId);
  };
  // The open runs whose Power Pages caller no longer waits for their Response (its request timed out, or it never waited):
  // their Response action fails (flow-runtime.mjs context.responseClosed). The mark is in process memory at once and in the
  // run's state entry (the store's closeResponse), so a resume after a restart fails that Response too.
  const closedResponses = new Set();
  const storeCloseResponse = runs.closeResponse,
    storeResponseClosed = runs.responseClosed;
  const closeResponse = (runId) => {
    closedResponses.add(String(runId));
    return Promise.resolve(storeCloseResponse(runId)).catch((error) =>
      diagnostic({
        code: 'FLOW_RUN_RESPONSE_CLOSE_FAILED',
        runId,
        error: { code: error?.code ?? 'FlowRunWriteFailed', message: error?.message },
      }),
    );
  };
  const responseClosed = (runId) => closedResponses.has(String(runId)) || storeResponseClosed(runId);
  /**
   * The answer of the run's next resume that answers its Response or ends it, or { status: 'TimedOut' } once timeoutMs
   * passed on the store scheduler (the runtime clock). The run itself keeps running after a timeout, and its Response action
   * then fails: the request no longer waits for it.
   */
  function awaitResponse(runId, timeoutMs) {
    if (earlyAnswers.has(runId)) {
      const answer = earlyAnswers.get(runId);
      earlyAnswers.delete(runId);
      return Promise.resolve(answer);
    }
    return new Promise((resolve, reject) => {
      const scheduler = runs.scheduler();
      const waiters = responseWaiters.get(runId) ?? new Set();
      let handle = null;
      const settle = (value) => {
        if (handle !== null) scheduler.cancel(handle);
        handle = null;
        // Shutdown releases the request without cancelling or timing out the durable flow run.
        if (value === undefined)
          reject(new DataError('The flow response host has closed.', 503, 'FlowResponseHostClosed'));
        else resolve(value);
      };
      if (closed) return settle();
      handle = scheduler.schedule(
        () => {
          if (responseWaiters.get(runId) !== waiters || !waiters.delete(settle)) return;
          handle = null;
          if (!waiters.size) responseWaiters.delete(runId);
          // closeResponse reports a failed write itself; a failure of that report rejects the wait, so it surfaces.
          closeResponse(runId).then(() => resolve({ status: 'TimedOut' }), reject);
        },
        timeoutMs,
        // The caller waits on its own clock, wherever the server's time stands.
        { name: 'flow-response-timeout', real: true },
      );
      if (handle === null) return settle();
      waiters.add(settle);
      responseWaiters.set(runId, waiters);
    });
  }
  // waitId: the wait the outcome answers, by default the one the run has now. A second answer of a wait (a repeated request, or
  // one at the moment its timer fires) changes nothing: not the run's next wait and not the requests held for its Response.
  async function resumeRun(runId, outcome, { waitId = runs.get(runId)?.wait?.id ?? null } = {}) {
    const answer = await resumeOnce(runId, outcome, waitId);
    if (answer === REPEATED) return null;
    // A run that waits again without having answered keeps its held requests; any other answer (a Response, the run's end,
    // a failed resume as null) settles them.
    if (answer?.status !== 'Waiting' || answer.response) {
      const settled = answer ?? { status: 'Failed' };
      if (!settleWaiters(runId, settled) && suspending.has(runId)) {
        earlyAnswers.set(runId, settled);
        if (earlyAnswers.size > 200) earlyAnswers.delete(earlyAnswers.keys().next().value);
      }
    }
    return answer;
  }
  async function resumeOnce(runId, outcome, waitId) {
    try {
      const run = runs.get(runId),
        flow = run ? flowOf(run.processId) : null;
      if (run && !flow?.definition) {
        if (run.status === 'Waiting')
          await runs.complete(runId, {
            status: 'Failed',
            error: {
              code: 'NotResumable',
              message: 'The flow run cannot resume: its definition is no longer in the sources.',
            },
          });
        throw new DataError(
          'The flow run cannot resume: its definition is no longer in the sources.',
          409,
          'NotResumable',
        );
      }
      return await runTrackedFlow({
        runs,
        flowOf,
        resume: { runId, outcome, waitId },
        processId: run?.processId,
        name: flow?.name ?? null,
        commit: (fn) => change(() => store.transact(fn, { cloneResult: false, tracked: true })),
        definition: flow?.definition,
        store,
        serviceProfile:
          flow?.serviceProfile ?? triggerPrincipal(flow?.connectors, flow?.definition, flow?.connectionReferences),
        steps: flow?.steps,
        connectors: flow?.connectors,
        connectionReferences: flow?.connectionReferences,
        secrets: flow?.secrets,
        diagnostic,
      });
    } catch (error) {
      if (error.code === 'FlowRunNotWaiting') {
        diagnostic({
          code: 'FLOW_RUN_RESUME_IGNORED',
          severity: 'info',
          runId,
          waitId,
          message: 'This wait was already answered.',
        });
        return REPEATED;
      }
      diagnostic({
        code: 'FLOW_RUN_RESUME_FAILED',
        runId,
        error: { code: error.code ?? 'FlowResumeFailed', message: error.message },
        ...(error.failedAction ? { failedAction: error.failedAction } : {}),
      });
      return null;
    }
  }
  runs.setResumeRun(resumeRun);
  const closeTimers = runs.close;
  const cancelRun = runs.cancel;
  const suspendRun = runs.suspend;
  const completeRun = runs.complete;
  return Object.assign(runs, {
    flowOf,
    resumeRun,
    async suspend(runId, wait) {
      suspending.add(runId);
      try {
        return await suspendRun(runId, wait);
      } finally {
        suspending.delete(runId);
      }
    },
    awaitResponse,
    closeResponses,
    closeResponse,
    responseClosed,
    async complete(runId, outcome) {
      closedResponses.delete(String(runId));
      return completeRun(runId, outcome);
    },
    // A cancelled run answers the requests held for it as cancelled.
    async cancel(runId) {
      const cancelled = await cancelRun(runId);
      if (cancelled) settleWaiters(runId, { status: 'Cancelled' });
      return cancelled;
    },
    attach(api, { rearm = true } = {}) {
      closed = false;
      // Each action of a resumed run takes the change slot for its own commit.
      if (typeof api?.change === 'function') change = (fn) => api.change(() => runOwned(fn));
      api.flowRuns = runs;
      api.resumeRun = resumeRun;
      attached.set(store, runs);
      // A starting host arms the recorded waits itself, once a resumed run can use everything it needs.
      if (rearm) runs.rearm();
      return runs;
    },
    close() {
      if (attached.get(store) === runs) attached.delete(store);
      stopReleasing?.();
      closeResponses();
      closeTimers();
    },
  });
}

/** Capability record: local run mechanics are behaviour; native outcome and run-history parity are contract. */
export function describe() {
  return {
    name: 'flow-runs',
    version: 1,
    kind: 'organization-module',
    level: 'behaviour',
    operations: [
      { name: 'runRows', level: 'behaviour' },
      { name: 'journal', level: 'behaviour' },
      { name: 'waits', level: 'behaviour' },
      { name: 'resumeReplay', level: 'behaviour' },
      { name: 'waitTimeouts', level: 'behaviour' },
      { name: 'childFlowWaits', level: 'behaviour' },
      { name: 'approvalOutcomeShape', level: 'contract' },
      { name: 'runHistoryApiParity', level: 'contract' },
    ],
    requires: ['table:flowrun', 'scheduler'],
    principal: 'none',
    stateOwner: 'store:tables.flowrun+state:simulator.flowRuns',
    lifecycle: 'in-process',
  };
}
