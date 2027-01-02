import {
  messageNameOf,
  runPluginPhase,
  pluginStepMatchesEntity,
  pluginPhaseMatches,
  pluginStepMatchesAttributes,
} from './exported-plugins.mjs';
import {
  committedJobs,
  liveJob,
  stageCommittedJobs,
  retryCommittedJob,
  traceJob,
  wholeSecond,
} from './committed-work.mjs';
import { clockFunction, isComputerClock, stampMs, systemClock, systemIds } from './runtime-clock.mjs';
import { createRequestContext, runWithRequest } from './request-context.mjs';
import { PLUGIN_MAX_DEPTH, recordToSdkEntity } from './plugin-clr.mjs';
import { multipleMessage, writesTargets } from './plugin-single-multiple.mjs';
import { pluginStepBypassed } from './plugin-bypass.mjs';
import { caseRows, choiceText, chosenGroupStep, chosenStep, decidedStep } from './plugin-step-cases.mjs';
import { stepChoices } from './plugin-execution-lifetime.mjs';
import { DataError } from './data-error.mjs';
import { cloneStateData } from './state-clone.mjs';

// Each run gets its own request context: the starting request's correlation (carried by the committed event, else the chain)
// as the parent, mode async, the writer as principal; a plug-in trace log and nested events then carry that correlation.
// The human facts of an asynchronous step finding (Findings): the step's display name, the table and a sentence.
const stepFacts = (item, itemId, event, outcome) => {
  const name = item?.name ?? itemId;
  const onEntity = event?.entity ? ` on ${event.entity}` : '';
  const detail = item?.message ? ` (${item.message})` : '';
  return {
    name,
    entity: event?.entity ?? item?.entity ?? null,
    message: `${name} ${outcome}${onEntity}${detail}.`,
  };
};
const runContext = (store, event, chain) =>
  createRequestContext({ correlationId: event.correlationId ?? chain.id, clock: store.clock, ids: store.ids }).child({
    mode: 'async',
    principal: event.identity ?? null,
  });

// The Dataverse error number of a failed run: the inner code a plug-in fault carries (plugin-fault.mjs), else 0.
const errorNumber = (error) => {
  const code = error?.details?.innerCode;
  return /^0x[0-9a-f]+$/i.test(code ?? '') ? Number.parseInt(code, 16) | 0 : 0; // NOSONAR: bitwise coercion wraps to signed 32 bits on purpose
};
const sameId = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
// Native asyncRetry (two captures): a step that always throws OperationStatus.Retry executes five times and ends Failed
// with retrycount 4.
const PLUGIN_ATTEMPTS = 5;
// defer() bounds: the organization's asyncStartDelayMs ceiling and a per-run follow-up count.
const MAX_DEFER_MS = 600000,
  MAX_FOLLOW_UPS = 10;
const ISV_ABORTED = 0x80040265 | 0; // NOSONAR: bitwise coercion wraps to signed 32 bits on purpose
const ORGANIZATION_SERVICE_FAULT = 'System.ServiceModel.FaultException`1[Microsoft.Xrm.Sdk.OrganizationServiceFault]';
/** The failure columns of a plug-in job. Native asyncRetry: every plug-in exception (Retry, coded, plain) ends with
 * errorcode 0x80040265 (the authored code is not kept), the authored text as friendlymessage and the plug-in trace block
 * as message; a platform fault the plug-in let through keeps its own code (native asyncLoop: 0x80044182). Local
 * failures outside a plug-in run keep their own code and text. */
function jobFailure(item, error, plugin = true) {
  const text = String(error?.message ?? error),
    code = error?.details?.innerCode,
    isv = ['0x80040265', '0x80040224'].includes(code);
  if (!plugin || !(isv || error?.pluginTraces))
    return { message: text, friendlymessage: text, errorcode: errorNumber(error) };
  const type = item?.typeName ?? '',
    assembly = item?.assemblyName ?? (type.includes('.') ? type.slice(0, type.lastIndexOf('.')) : type),
    lines = error.pluginTraces ?? [];
  // The ordinary exception's native stack frames are the platform's own and are not reproduced.
  const failure =
    code === '0x80040224'
      ? `Exception type: Microsoft.Crm.CrmException\r\nMessage: ${text}\r\n-- End stack trace --\r\n\r\n`
      : `${ORGANIZATION_SERVICE_FAULT}: ${text}`;
  // Native: without trace lines the block between the step and the error is empty (asyncLoop).
  const block = lines.length ? `\t\r\n\t${lines.join('\r\n\t')}\r\n\t\r\n` : '';
  return {
    message: `Plugin Trace:\r\n\r\n[${assembly}: ${type}]\r\n[${item?.id}: ${item?.name}]\r\n\r\n${block}\r\n\r\nError Message:\r\n\r\n${failure}`,
    friendlymessage: text,
    errorcode: isv ? ISV_ABORTED : errorNumber(error),
  };
}

/** The asyncoperation row of one async step run (operationtype 1, System Event), Ready when the committed event is
 * accepted (committed-work.mjs keeps the event in its `data`), so a restart runs it. Learn's states: Ready (0/0), Locked
 * while running (2/20), then Completed Succeeded (3/30) or Failed (3/31). A succeeded run of a step with asyncautodelete is
 * removed, and so is every run while the Dataverse API is off (systemJobs() false): the row is then only the durable queue entry.
 * Plug-in claims/attempt counts commit before execution; Locked is observable.
 * Explicit Retry returns the same job to Ready for a later local scheduler turn. */
function jobColumns(store, item, event, chain) {
  // Authored OrganizationRequest.RequestId is separate transport metadata.
  const requestId = event.frame?.requestId;
  let idColumn = null;
  try {
    idColumn = store.resolveMapping(event.entity)?.idColumn;
  } catch {
    /* A removed entity has no primary-key column to include. */
  }
  const recordId =
    // A bridged multiple job (plugin-single-multiple.mjs) concerns its single event's row.
    idColumn && !(writesTargets(event.operation) || event.operation === 'retrievemultiple')
      ? (event.row?.[idColumn] ?? null)
      : null;
  return {
    name: item.name ?? item.id,
    owningextensionid: { id: item.id, logical_name: 'sdkmessageprocessingstep', name: item.name },
    regardingobjectid: recordId ? { id: recordId, logical_name: event.entity } : null,
    regardingobjecttypecode: event.entity,
    // Native: all 53 plug-in and web hook job rows have a null primaryentitytype.
    primaryentitytype: null,
    messagename: event.customApi?.name ?? messageNameOf(event.bridgedMessage ?? event.operation),
    // The CorrelationId the job's execution context reports (jobExecutionFrame); chain.id only for a frameless synthetic event.
    correlationid: event.frame?.correlationId ?? event.correlationId ?? chain.id,
    executiontimespan: 0,
    depth: event.frame?.operationDepth ?? chain.depth + 1,
    // Created when its operation's PostOperation began (data.mjs operationMark).
    ...(Number.isFinite(event.operationMark?.at) ? { createdon: wholeSecond(event.operationMark.at) } : {}),
    ...(requestId == null ? {} : { requestid: requestId }),
  };
}

// OperationId/OperationCreatedOn describe this System Job, not the originating
// synchronous operation or the time of an individual retry/delivery attempt.
function jobExecutionFrame(store, id, event) {
  const { rows, index } = liveJob(store, id);
  const createdOn = index < 0 ? null : rows[index].createdon;
  if (typeof createdOn !== 'string' || !Number.isFinite(Date.parse(createdOn)))
    throw new DataError(
      'The queued asynchronous job has no valid creation timestamp.',
      501,
      'LocalPluginAsyncContextUnavailable',
    );
  const operationDepth = rows[index].depth;
  if (!Number.isSafeInteger(operationDepth) || operationDepth < 1)
    throw new DataError(
      'The queued asynchronous job has no valid execution depth.',
      501,
      'LocalPluginAsyncContextUnavailable',
    );
  // The row's correlation (jobColumns) when the event frame has none, so the context and the row agree.
  const correlationId = event.frame?.correlationId ?? rows[index].correlationid ?? null;
  return {
    ...structuredClone(event.frame ?? {}),
    ...(correlationId == null ? {} : { correlationId }),
    operationId: id,
    createdOn,
    // Keep the saved UTC stamp internally; native async contexts expose its
    // clock components as DateTimeKind.Unspecified, including after retries.
    createdOnWire: { $type: 'DateTime', value: createdOn.replace(/Z$/, '') },
    operationDepth,
    delegatedDepth: operationDepth,
    asyncOperation: { id, createdOn, depth: operationDepth },
  };
}
// Claims a Ready job (Locked, In Progress) and returns its finish/cancel; null when the job left Ready (a cancel) or is gone.
// Every job transaction finds its row again by id and reaches the state through the store alone, so its rollback backup
// copies only what the job reached (DataStore#transact `tracked`), not the whole state per job.
const TRACKED = { tracked: true };

// UTC remains wall time. Only elapsed SYSTEM time is monotonic; a virtual clock owns its elapsed time.
function executionTimer(clock, wallNow) {
  const systemElapsed = isComputerClock(clock ?? systemClock);
  const elapsedNow = systemElapsed ? () => performance.now() : wallNow;
  let startedElapsedMs;
  return {
    start(wallStartMs) {
      // Reuse the existing virtual wall sample, rather than advancing a caller-supplied clock again.
      startedElapsedMs = systemElapsed ? elapsedNow() : wallStartMs;
    },
    seconds: () => (elapsedNow() - startedElapsedMs) / 1000,
  };
}

function claimJob(store, id, item, systemJobs, diagnostic, { pluginAttempt = false } = {}) {
  const clockMs = () => clockFunction(store.clock ?? systemClock)();
  // A stored date, held across a small backward step of the wall clock (runtime-clock.mjs stampMs).
  const now = () => new Date(stampMs(store, store.clock ?? systemClock)).toISOString();
  // UTC stamps follow the configured wall clock. System elapsed time follows the monotonic clock so a host
  // correction cannot make executiontimespan negative or inflate it. Virtual clocks retain their own elapsed time.
  const execution = executionTimer(store.clock, clockMs);
  // retry, finish, cancel and stepMissing accumulate each claimed attempt's elapsed seconds; a removed row takes no time.
  let startedMs = null;
  const addExecution = (row) => {
    if (startedMs === null) return;
    row.executiontimespan = Math.round(((row.executiontimespan ?? 0) + execution.seconds()) * 1000) / 1000;
  };
  const { rows, index } = liveJob(store, id);
  if (index < 0 || rows[index].statecode !== 0) return null;
  let attempt;
  if (pluginAttempt) {
    const payload = JSON.parse(rows[index].data);
    const previous = payload.pluginAttempts ?? 0;
    if (!Number.isSafeInteger(previous) || previous < 0 || previous > PLUGIN_ATTEMPTS)
      throw new Error('Invalid durable asynchronous plug-in attempt count.');
    if (previous === PLUGIN_ATTEMPTS) {
      if (!systemJobs()) {
        store.removeRow('asyncoperation', rows, index);
        return null;
      }
      const exhausted = 'The asynchronous plug-in exhausted its five execution attempts.';
      Object.assign(rows[index], {
        statecode: 3,
        statuscode: 31,
        completedon: now(),
        message: payload.pluginLastFailure?.message ?? exhausted,
        friendlymessage: payload.pluginLastFailure?.friendlymessage ?? payload.pluginLastFailure?.message ?? exhausted,
        errorcode: payload.pluginLastFailure?.errorcode ?? 0,
      });
      diagnostic({ code: 'PLUGIN_ASYNC_RETRY_EXHAUSTED', stepId: item?.id, asyncoperationid: id, attempts: previous });
      return null;
    }
    attempt = previous + 1;
    rows[index].data = JSON.stringify({ ...payload, pluginAttempts: attempt });
  }
  startedMs = clockMs();
  execution.start(startedMs);
  Object.assign(rows[index], {
    statecode: 2,
    statuscode: 20,
    startedon: new Date(startedMs).toISOString(),
    ...(pluginAttempt ? { retrycount: attempt - 1 } : {}),
  });
  const autodelete =
    store.tableRows('sdkmessageprocessingstep').find((row) => sameId(row.sdkmessageprocessingstepid, item?.id))
      ?.asyncautodelete === true;
  // A web hook finishes in a later transaction: an isolated commit or a rollback in between replaces the state, so the row is found again by id.
  const live = () => {
    const found = liveJob(store, id);
    if (found.index < 0) diagnostic({ code: 'PLUGIN_ASYNC_JOB_MISSING', stepId: item?.id, asyncoperationid: id });
    return found;
  };
  return {
    attempt,
    retry(error) {
      if (!attempt || attempt >= PLUGIN_ATTEMPTS) return false;
      const { rows, index } = live();
      if (index < 0) return false;
      const row = rows[index],
        payload = JSON.parse(row.data);
      addExecution(row);
      row.data = JSON.stringify({
        ...payload,
        pluginLastFailure: jobFailure(item, error),
      });
      Object.assign(row, { statecode: 0, statuscode: 0, message: null, friendlymessage: null, errorcode: null });
      delete row.startedon;
      delete row.completedon;
      return true;
    },
    recover() {
      const { rows, index } = live();
      if (index >= 0 && rows[index].statecode === 2 && rows[index].statuscode === 20) {
        Object.assign(rows[index], { statecode: 0, statuscode: 0 });
        delete rows[index].startedon;
      }
    },
    finish(error) {
      const { rows, index } = live();
      if (index < 0) return;
      if (!systemJobs() || (!error && autodelete)) {
        store.removeRow('asyncoperation', rows, index);
        return;
      }
      addExecution(rows[index]);
      Object.assign(
        rows[index],
        error
          ? {
              statecode: 3,
              statuscode: 31,
              completedon: now(),
              ...jobFailure(item, error, pluginAttempt),
            }
          : { statecode: 3, statuscode: 30, completedon: now() },
      );
    },
    // A web hook the simulator cannot deliver in any form is Canceled (statuscode 32), with the message as its reason.
    cancel(message, friendlymessage = message) {
      const { rows, index } = live();
      if (index < 0) return;
      if (!systemJobs()) {
        store.removeRow('asyncoperation', rows, index);
        return;
      }
      addExecution(rows[index]);
      Object.assign(rows[index], {
        statecode: 3,
        statuscode: 32,
        completedon: now(),
        message,
        friendlymessage,
      });
    },
    // Native asyncStepDeleted (two captures): a job whose step was deleted after it was queued fails 0x8004418b.
    stepMissing() {
      const { rows, index } = live();
      if (index < 0) return;
      if (!systemJobs()) {
        store.removeRow('asyncoperation', rows, index);
        return;
      }
      addExecution(rows[index]);
      Object.assign(rows[index], {
        statecode: 3,
        statuscode: 31,
        completedon: now(),
        message: 'Could not find plugin step description.',
        friendlymessage: null,
        errorcode: 0x8004418b | 0, // NOSONAR: bitwise coercion wraps to signed 32 bits on purpose
      });
    },
  };
}

/** Local post-save queue for explicitly selected source mode-1 registrations.
 * Each SDK write is independent. A later job failure cannot reject the original
 * caller or undo completed SDK requests. This is not the Dataverse async service.
 * Every accepted run is a Ready asyncoperation row run by the store's one durable job runner (committed-work.mjs); the
 * row stays after the run while systemJobs() is true (the Dataverse API is on). */
export function createAsyncPluginRunner({
  store,
  items,
  handlers,
  runtimes,
  clrUploads,
  webhooks = null,
  diagnostic = () => {},
  limits = {},
  acceptedChains = new Set(),
  systemJobs = () => false,
  // False while the host still composes its steps and handlers: a registered step then looks like a placeholder.
  ready = () => true,
  // Calibration knob: milliseconds a staged job waits before it may start (an internal start time in the job's data;
  // postponeuntil stays null, as natively). 0 starts it on the next scheduler turn; an organization's default is
  // ASYNC_START_DELAY_MS (dataverse-settings.mjs).
  startDelayMs = () => 0,
}) {
  const runs = new Map(),
    own = new Set(),
    jobs = committedJobs(store);
  let closed = false,
    closing = false,
    stopSequence = Infinity;
  const itemOf = (id) => items().find((item) => sameId(item.id, id)) ?? null;
  // The durable event is a snapshot; execution choices remain local/current.
  // This is a simulator admission contract, not a native queue snapshot policy.
  const skippedRegistration = (item, event, kind, jobId) => {
    const skip = (message, code) => {
      if (code)
        diagnostic({
          code,
          severity: 'warning',
          stepId: item.id,
          ...(item.stepCase ? { stepCase: item.stepCase } : {}),
          message: item.stepCase ? `${message} ${choiceText(item.stepCase)}` : message,
        });
      return message;
    };
    // Native asyncStepDisabled: a step disabled before its queued job started cancels the job with no message and the
    // platform's skip notice as friendly message.
    if (!item.enabled || item.mode === 'disabled') {
      skip('Simulator: this asynchronous step is disabled; nothing was executed.', 'PLUGIN_STEP_DISABLED');
      return [null, `Skipping Async Operation '${jobId}' Sdk processing step '${item.id}' is in disabled state`];
    }
    if (item.mode === 'placeholder')
      return skip(
        'Simulator: this asynchronous step has no local handler; nothing was executed.',
        'PLUGIN_STEP_PLACEHOLDER',
      );
    if (item.unsupported && item.mode !== 'mock')
      return skip(
        `Simulator: unsupported registration, nothing was executed. ${item.unsupported}`,
        'PLUGIN_STEP_UNSUPPORTED',
      );
    if ((kind === 'webhook') !== (item.mode === 'webhook'))
      return 'Simulator: this asynchronous step changed its delivery kind; nothing was executed.';
    if (
      !pluginPhaseMatches([item], {
        store,
        entity: event.entity,
        operation: event.operation,
        stage: 40,
        changedAttributes: event.submittedAttributes ?? [],
        asyncExecution: true,
        bypassStepIds: event.bypassStepIds,
        bypassCustomPlugins: event.bypassCustomAsync,
        diagnostic,
        bridgedMessage: event.bridgedMessage ?? null,
      })
    )
      return 'Simulator: this asynchronous registration no longer matches its queued message; nothing was executed.';
    return null;
  };
  // An asynchronous web hook is delivered after commit. Its System Job is Locked while the POST runs, then Succeeded, Failed, or Canceled
  // (32: an endpoint the simulator does not contact, with a WEBHOOK_NOT_CONTACTED diagnostic, or a contract other than 8).
  const deliverWebhook = async ({ id, payload: { itemId, chain }, event }, span) => {
    const item = itemOf(itemId);
    try {
      let job = null;
      await store.transact(() => {
        job = claimJob(store, id, item, systemJobs, diagnostic);
      }, TRACKED);
      if (!job) return;
      try {
        if (!item) {
          await store.transact(() => job.stepMissing(), TRACKED);
          return;
        }
        const skipped = skippedRegistration(item, event, 'webhook', id);
        if (skipped) {
          await store.transact(() => job.cancel(...[skipped].flat()), TRACKED);
          return;
        }
        if (!webhooks) {
          diagnostic({ code: 'WEBHOOK_NOT_DELIVERED', stepId: itemId, reason: 'no-adapter' });
          await store.transact(
            () => job.cancel('Simulator: no asynchronous webhook delivery adapter is configured.'),
            TRACKED,
          );
          return;
        }
        const answer = await webhooks.afterCommit({
          item,
          entity: event.entity,
          operation: event.operation,
          stage: 40,
          target: cloneStateData(event.target ?? {}),
          record: cloneStateData(event.row),
          previous: cloneStateData(event.previous ?? null),
          identity: structuredClone(event.identity ?? {}),
          // The operation's portal caller (exported-plugins.mjs), as the synchronous web hook context reports it.
          portalCaller: event.frame?.portalCallerUserId ?? null,
          changedAttributes: event.submittedAttributes,
          customApi: event.customApi,
          bypassStepIds: event.bypassStepIds,
          associationParameters: event.associationParameters,
          initialFrame: jobExecutionFrame(store, id, event),
          targets: event.targets,
          previousRecords: event.previousRecords,
          records: event.records,
          bridged: Boolean(event.bridgedMessage),
          depth: chain.depth + 1,
          correlationId: event.correlationId ?? chain.id,
          diagnostic,
        });
        await store.transact(() => (answer?.canceled ? job.cancel(answer.canceled) : job.finish(null)), TRACKED);
        diagnostic({
          code: 'PLUGIN_ASYNC_COMPLETED',
          ...stepFacts(item, itemId, event, 'completed'),
          stepId: itemId,
          chainId: chain.id,
          sourceFile: item.sourceFile,
          mode: item.mode,
        });
      } catch (error) {
        span?.fail(error);
        await store.transact(() => job.finish(error), TRACKED);
        diagnostic({
          code: 'PLUGIN_ASYNC_FAILED',
          ...stepFacts(item, itemId, event, `failed: ${error.message}`),
          stepId: itemId,
          chainId: chain.id,
          error: { code: error.code ?? 'LocalPluginAsyncError', message: error.message },
        });
      }
    } catch (error) {
      diagnostic({
        code: 'PLUGIN_ASYNC_QUEUE_FAILED',
        stepId: itemId,
        error: { code: error.code, message: error.message },
      });
      throw error;
    } finally {
      own.delete(id);
    }
  };
  // A pack handler's follow-ups (defer): later jobs of the same step, staged only when its run succeeds. A local model of
  // work an external service finishes after the step (no native System Job of the step corresponds to them).
  const stageFollowUps = (item, event, chain, followUps) => {
    if (!followUps.length) return null;
    const now = clockFunction(store.clock ?? systemClock)();
    const entries = followUps.map(({ delayMs, data }) => {
      const followUp = { ...event, deferred: { delayMs, data }, operationMark: undefined };
      return {
        id: (store.ids ?? systemIds).uuid(),
        kind: 'plugin',
        // A postponement, not a start latency (committed-work.mjs): settle and close do not wait for it, so a pending
        // follow-up stays for the next start instead of running during shutdown.
        columns: {
          ...jobColumns(store, item, followUp, chain),
          ...(delayMs > 0 ? { postponeuntil: new Date(now + delayMs).toISOString() } : {}),
        },
        itemId: item.id,
        chain,
        event: followUp,
      };
    });
    return stageCommittedJobs(store, { entries, report: diagnostic, ledger: { runs, accepted: acceptedChains, own } });
  };
  const deferCollector =
    (followUps) =>
    (delayMs, data = null) => {
      if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > MAX_DEFER_MS)
        throw new DataError(
          `defer(delayMs) takes whole milliseconds from 0 to ${MAX_DEFER_MS}.`,
          400,
          'LocalPluginDeferInvalid',
        );
      if (followUps.length >= MAX_FOLLOW_UPS)
        throw new DataError(
          `A handler run defers at most ${MAX_FOLLOW_UPS} follow-ups.`,
          400,
          'LocalPluginDeferInvalid',
        );
      let copy;
      try {
        copy = structuredClone(data);
      } catch {
        throw new DataError('defer(delayMs, data) needs cloneable data.', 400, 'LocalPluginDeferInvalid');
      }
      followUps.push({ delayMs, data: copy });
    };
  // The step as the operation chose it for this record (plugin-step-cases.mjs). `failure` is why it cannot be told.
  const itemForEvent = (itemId, event) => {
    const item = itemOf(itemId);
    if (!item) return { item };
    return decidedStep(item, () =>
      writesTargets(event.operation)
        ? chosenGroupStep(item, caseRows({ ...event, rowChoices: event.rowStepCases }), store)
        : chosenStep(item, {
            record: event.row,
            target: event.target ?? {},
            choices: { ...event.stepCases },
            store,
          }),
    );
  };
  const runStep = async ({ id, payload: { itemId, chain }, event }, span) => {
    const { item, failure } = itemForEvent(itemId, event);
    let job = null,
      retrying = false,
      startFollowUps = null;
    const followUps = [];
    try {
      // Persist the claim/attempt before invoking external original code. A
      // restart cannot reset the four-attempt budget, even after a crash.
      await store.transact(() => {
        job = claimJob(store, id, item, systemJobs, diagnostic, { pluginAttempt: true });
      }, TRACKED);
      if (!job) return;
      // A CLR job owns an operation context, not a transaction. The host waits for
      // each SDK request to commit before answering it. Keep the step trace with
      // the final status, including a failed attempt or a transition back to Ready.
      const independent = item?.mode === 'clr';
      const traces = [];
      const finish = (transition) => {
        if (!independent) return transition();
        return store.transact(() => {
          for (const write of traces) write();
          transition();
        }, TRACKED);
      };
      const execute = async () => {
        store.flowChain = { id: chain.id, depth: chain.depth + 1 };
        store.pluginInTransaction = false;
        store.pluginParentContext = null;
        store.pluginSdkTag = event.frame?.requestTag;
        // The SDK run-as user and the platform user that queued the step (data.mjs recordCommittedEvent), not the request's.
        store.pluginExecutionUserId = event.executionUserId ?? undefined;
        store.pluginPlatformUserId = event.platformUserId ?? undefined;
        try {
          if (!item) return finish(() => job.stepMissing());
          if (failure) throw failure;
          const skipped = skippedRegistration(item, event, 'plugin', id);
          if (skipped) return finish(() => job.cancel(...[skipped].flat()));
          let executed = false;
          const record = cloneStateData(event.row);
          // The other steps of the stage, for its images.
          stepChoices.set(record, { ...event.stepCases });
          await runPluginPhase({
            store,
            awaitIo: true,
            stageTrace: independent ? (write) => traces.push(write) : undefined,
            items: [item],
            // The stage's Context4 image sets as they stood at this job's slot; a delegated record's job has none (native bulk).
            stageItems: event.fromBulk ? null : items(),
            handlers,
            runtimes,
            clrUploads,
            entity: event.entity,
            operation: event.operation,
            stage: 40,
            target: cloneStateData(event.target ?? {}),
            record,
            previous: cloneStateData(event.previous ?? null),
            identity: structuredClone(event.identity ?? {}),
            changedAttributes: event.submittedAttributes,
            customApi: event.customApi,
            bypassStepIds: event.bypassStepIds,
            bypassCustomPlugins: event.bypassCustomAsync,
            associationParameters: event.associationParameters,
            query: structuredClone(event.query),
            collection: structuredClone(event.collection),
            columns: structuredClone(event.columns),
            holder: structuredClone(event.holder),
            targets: event.targets,
            previousRecords: event.previousRecords,
            records: event.records,
            rowChoices: event.rowStepCases,
            initialFrame: jobExecutionFrame(store, id, event),
            // A record a bulk message delegated, and a main operation's own Update, have no ConcurrencyBehavior input
            // (recorded corpus: bulk; sdkMessages, soapMessages and mergeAccount jobs).
            ...(event.fromBulk || event.omitConcurrencyBehavior ? { concurrencyBehavior: null } : {}),
            bridgedMessage: event.bridgedMessage ?? null,
            asyncExecution: true,
            deferJob: deferCollector(followUps),
            deferred: event.deferred ?? null,
            diagnostic,
            onStepExecuted: () => {
              executed = true;
            },
          });
          return finish(() => {
            // A run that executed nothing (an unsupported registration, or a placeholder) never reports success: its System Job is Canceled.
            if (!executed)
              job.cancel('Simulator: this asynchronous step completed without executing a handler or mock.');
            else {
              job.finish(null);
              startFollowUps = stageFollowUps(item, event, chain, followUps);
            }
            diagnostic({
              code: 'PLUGIN_ASYNC_COMPLETED',
              ...stepFacts(item, itemId, event, 'completed'),
              stepId: itemId,
              chainId: chain.id,
              sourceFile: item.sourceFile,
              mode: item.mode,
            });
          });
        } catch (error) {
          span?.fail(error);
          return finish(() => {
            if (error.details?.sourceException?.operationStatus === 'Retry' && job.retry(error)) {
              retrying = true;
              diagnostic({
                code: 'PLUGIN_ASYNC_RETRY_REQUESTED',
                stepId: itemId,
                chainId: chain.id,
                attempt: job.attempt,
                maxAttempts: PLUGIN_ATTEMPTS,
              });
              return;
            }
            job.finish(error);
            diagnostic({
              code: 'PLUGIN_ASYNC_FAILED',
              ...stepFacts(item, itemId, event, `failed: ${error.message}`),
              stepId: itemId,
              chainId: chain.id,
              error: { code: error.code ?? 'LocalPluginAsyncError', message: error.message },
            });
          });
        }
      };
      if (independent) await store.withOperationContext(execute, { fresh: true });
      else await store.transact(execute, TRACKED);
      startFollowUps?.();
      return retrying ? retryCommittedJob : undefined;
    } catch (error) {
      if (job) await store.transact(() => job.recover(), TRACKED);
      diagnostic({
        code: 'PLUGIN_ASYNC_QUEUE_FAILED',
        stepId: itemId,
        error: { code: error.code, message: error.message },
      });
      throw error;
    } finally {
      if (!retrying) own.delete(id);
    }
  };
  // The job span (committed-work.mjs traceJob) parents explicitly by the staging span; the request context names it too.
  const inContext = (run) => (job) => {
    // A step the host has not registered yet is no placeholder: its job stays Ready, with no attempt counted.
    if (!ready()) return retryCommittedJob;
    return traceJob(
      store,
      job,
      (span) =>
        runWithRequest(
          runContext(store, job.event, job.payload.chain).with({
            traceId: span?.traceId ?? null,
            spanId: span?.spanId ?? null,
          }),
          () => run(job, span),
        ),
      { name: itemOf(job.payload.itemId)?.name ?? null },
    );
  };
  // A rethrown transaction failure reaches the job runner, which counts the attempt (committed-work.mjs).
  const unregister = [
    jobs.register('plugin', inContext(runStep), { diagnostic }),
    jobs.register('webhook', inContext(deliverWebhook), { concurrent: true, diagnostic }),
  ];
  // Native corpus (async, crud, ownerAndState, sdkMessages, asyncDeletedRow): an asynchronous step or web hook whose row is
  // deleted before its job starts never executes, for every message (Create, Update, the bridged multiples, Assign,
  // SetStateDynamicEntity, sharing), also when a retry waits; jobs regarding other rows still run. Inside the deleting
  // transaction, every waiting plug-in and web hook job regarding the row ends Canceled (3/32) without errorcode or
  // message, with the platform's friendly message (native asyncDeletedRow, two captures).
  // Answers the ids of those jobs. They stop waiting once the transaction committed: a rollback keeps them.
  const failWaitingWrites = (event) => {
    let idColumn;
    try {
      idColumn = store.resolveMapping(event.entity)?.idColumn;
    } catch {
      return [];
    }
    const rowId = idColumn && event.row?.[idColumn],
      rows = store.state.tables?.asyncoperation ?? [],
      ended = [];
    if (!rowId) return ended;
    for (let index = rows.length - 1; index >= 0; index--) {
      const job = rows[index];
      if (
        job.statecode !== 0 ||
        job.regardingobjectid?.logical_name !== event.entity ||
        !sameId(job.regardingobjectid?.id, rowId) ||
        !/"kind":"(?:plugin|webhook)"/.test(String(job.data ?? ''))
      )
        continue;
      ended.push(job.asyncoperationid);
      if (!systemJobs()) store.removeRow('asyncoperation', rows, index);
      else
        store.mutateRow('asyncoperation', rows, index, {
          statecode: 3,
          statuscode: 32,
          completedon: new Date(clockFunction(store.clock ?? systemClock)()).toISOString(),
          message: null,
          friendlymessage: 'This system job was canceled because a referenced record was deleted.',
          errorcode: null,
        });
    }
    return ended;
  };
  const selectAsyncSteps = (event) =>
    items()
      .filter(
        (item) =>
          item.enabled &&
          item.contract?.supportedDeployment !== 1 &&
          item.contract?.mode === 1 &&
          pluginStepMatchesEntity(item, event.entity, store) &&
          (String(item.message).toLowerCase() === event.operation ||
            (!event.fromBulk && String(item.message).toLowerCase() === multipleMessage(event.operation))) &&
          item.stage === 40 &&
          !pluginStepBypassed(
            item,
            { bypassCustomPlugins: event.bypassCustomAsync, bypassStepIds: event.bypassStepIds },
            diagnostic,
          ) &&
          pluginStepMatchesAttributes(item, {
            store,
            entity: event.entity,
            operation: event.operation,
            changedAttributes: event.submittedAttributes,
          }) &&
          (event.operation !== 'onexternalupdated' ||
            !item.filteringAttributes.length ||
            item.filteringAttributes.some((name) =>
              event.submittedAttributes.includes(String(name).trim().toLowerCase()),
            )),
      )
      .sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id));
  const queueAsyncStep = (event, item, { counts, entries, notes, start }) => {
    // A single-origin event queues its paired multiple message's steps as jobs of the same operation.
    const source = event.frame?.asyncSourceParent;
    const invocation =
      String(item.message).toLowerCase() === event.operation
        ? event
        : {
            ...event,
            bridgedMessage: multipleMessage(event.operation),
            ...(source?.target
              ? {
                  frame: {
                    ...event.frame,
                    asyncSourceParent: {
                      ...source,
                      inputParameters: {
                        $type: 'ParameterCollection',
                        values: {
                          ...source.inputParameters?.values,
                          Target: recordToSdkEntity(store, event.entity, source.target, {
                            allColumns: true,
                            target: true,
                          }),
                        },
                      },
                    },
                  },
                }
              : {}),
          };
    const chain = event.chain ?? { id: (store.ids ?? systemIds).uuid(), depth: 0 },
      count = (counts.get(chain.id) ?? runs.get(chain.id) ?? 0) + 1;
    // Native asyncLoop: the depth fault stops the next asynchronous level.
    if (chain.depth >= Math.min(limits.maxDepth ?? PLUGIN_MAX_DEPTH, PLUGIN_MAX_DEPTH)) {
      notes.push({ code: 'PLUGIN_ASYNC_LIMIT', stepId: item.id, chainId: chain.id });
      return;
    }
    const backlog = Math.min(limits.maxPending ?? 100, 1000),
      waiting = own.size + entries.length;
    if (waiting >= backlog && waiting % backlog === 0)
      notes.push({ code: 'PLUGIN_ASYNC_BACKLOG', pending: waiting + 1, stepId: item.id, chainId: chain.id });
    counts.set(chain.id, count);
    entries.push({
      id: (store.ids ?? systemIds).uuid(),
      kind: item.mode === 'webhook' ? 'webhook' : 'plugin',
      columns: jobColumns(store, item, invocation, chain),
      ...start,
      itemId: item.id,
      chain,
      event: invocation,
    });
  };
  // Selection runs inside the committing transaction (a data.mjs commit stager): the Ready rows commit or roll back with
  // the triggering rows. Chain counters, diagnostics and the runner start apply only after that commit.
  const stage = (events, { sequence = 0 } = {}) => {
    if (closed) return null;
    const entries = [],
      notes = [],
      ended = [],
      counts = new Map(),
      delay = Number(startDelayMs()) || 0,
      start = delay > 0 ? { startAfter: clockFunction(store.clock ?? systemClock)() + delay } : {};
    // Jobs are created in operation order, so an outer operation's jobs precede those of the nested operations its
    // PostOperation steps ran, although the nested ones committed their events first (native depth.json).
    const ordered = [...events].sort((a, b) => (a.operationMark?.sequence ?? 0) - (b.operationMark?.sequence ?? 0));
    for (const committed of ordered) {
      // An elastic upsert commits a created or an updated row, but only the steps of its own message run.
      const event = committed.pluginMessage ? { ...committed, operation: committed.pluginMessage } : committed;
      if (event.operation === 'delete') ended.push(...failWaitingWrites(event));
      if (closing && sequence > stopSequence && !acceptedChains.has(event.chain?.id)) {
        notes.push({
          code: 'PLUGIN_ASYNC_STOPPED',
          message: 'A new committed root event arrived after the stop boundary.',
        });
        continue;
      }
      for (const item of selectAsyncSteps(event)) queueAsyncStep(event, item, { counts, entries, notes, start });
    }
    const staged = stageCommittedJobs(store, {
      entries,
      diagnostics: notes,
      report: diagnostic,
      counts,
      ledger: { runs, accepted: acceptedChains, own },
    });
    if (!ended.length) return staged;
    return () => {
      for (const id of ended) own.delete(id);
      staged?.();
    };
  };
  const unsubscribe = store.addCommitStager(stage);
  const drain = () => jobs.drain();
  const beginClose = (sequence) => {
    closing = true;
    stopSequence = Math.min(stopSequence, sequence ?? store.committedEventSequence ?? 0);
  };
  return {
    drain,
    beginClose,
    async close() {
      beginClose();
      await drain();
      closed = true;
      unsubscribe();
      for (const stop of unregister) stop();
      runs.clear();
    },
    status: () => ({ pending: jobs.pending(), closed }),
  };
}
