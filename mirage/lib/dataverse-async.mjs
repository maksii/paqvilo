// Simulated Dataverse asynchronous service. Its state lives in the store, so it survives a restart (install resumes it).
//  - BulkDelete queues a system job (asyncoperation) and returns its JobId. The job runs on a later tick under the
//    submitter's identity: it collects the QuerySet ids through FetchXML, then deletes active rows through the record
//    handlers or retained snapshots from their own store, with privileges and row access checked. StartDateTime is kept on the
//    job (postponeuntil) and its operation row (nextrun), a later one makes both wait (Suspended, Waiting) until then, and
//    RecurrencePattern queues the next occurrence. Each job has one bulkdeleteoperation row with the counts, and two
//    bulkdeletefailure rows per row it could not delete (the row's own error, and the notice that it kept failing).
//  - A custom API call with Prefer: respond-async is a background operation (backgroundoperations row): 202 with its
//    status monitor location. The status monitor, GET or DELETE on /api/backgroundoperation/<id>, is outside /api/data.
// Tracing (docs/design/tracing.md decision 4): every job here (BulkDelete, api.systemJob, background operations) is staged by
// stageJob, which remembers the submitting span under job:<id>, and runs through runJob: detached from whatever context the
// scheduler inherited, under a `job` span parented by the remembered span (staged-by link; the staging span gets a triggered
// link), else a new root. Callbacks are http-out spans (tracedFetch). A bulk delete's per-row deletes run under one `bulk`
// span and end in one `rows` event, never one span per row.
import { METHODS } from 'node:http';
import { DataError } from './data-error.mjs';
import { nextOccurrence, parseBulkDeleteRecurrence, parseRecurrence } from './dataverse-job-recurrence.mjs';
import { fromBulkDeleteJson, toFetchXml } from './dataverse-soap-query.mjs';
import { dataverseIdentity, ownerColumns } from './dataverse-security.mjs';
import { dataverseError, parseDataverseRoute, parsePrefer } from './dataverse-odata.mjs';
import { isLoopbackUrl, loopbackFetch } from './dataverse-webhooks.mjs';
import { createScheduler, stampMs, systemIds } from './runtime-clock.mjs';
import { committedJobs, detached, jobOrigin } from './committed-work.mjs';
import { tracedFetch } from './trace-hosts.mjs';
import { queryExpressionToFetch } from './plugin-sdk-query.mjs';
import { responsePropertyTypes } from './dataverse-customapi.mjs';
import { isElastic, recordKey } from './dataverse-elastic.mjs';

const BULK_DELETE_TYPE = 13; // asyncoperation.operationtype: Bulk Delete
const WORKFLOW_TYPE = 10;
// asyncoperation.operationtype: Bulk Duplicate Detection. Used by dataverse-duplicates.mjs.
export const BULK_DUPLICATE_TYPE = 8;
// asyncoperation.operationtype labels. 202, 203, 207, 208 and 211 are the solution jobs (dataverse-solutions.mjs,
// dataverse-solution-messages.mjs); 209 and 210 are the language jobs; 63 is the alternate key index job (dataverse-metadata-messages.mjs);
// 95 follows a user's move to another business unit (dataverse-security-messages.mjs).
const OPERATION_TYPES = [
  [BULK_DELETE_TYPE, 'Bulk Delete'],
  [BULK_DUPLICATE_TYPE, 'Bulk Duplicate Detection'],
  [63, 'EntityKey Index Creation'],
  [95, 'Refresh Business Unit for Records Owned By Principal'],
  [202, 'Export Solution Async Operation'],
  [203, 'Import Solution Async Operation'],
  [207, 'DeleteAndPromote Async Operation'],
  [208, 'UninstallSolution Async Operation'],
  [209, 'ProvisionLanguage Async Operation'],
  [210, 'ImportTranslation Async Operation'],
  [211, 'StageAndUpgrade Async Operation'],
].map(([value, label]) => ({ value, label }));
const STATE = { Ready: 0, Suspended: 1, Locked: 2, Completed: 3 };
const STATUS = { WaitingForResources: 0, Waiting: 10, InProgress: 20, Succeeded: 30, Failed: 31, Canceled: 32 };
const CANCELING = 22; // backgroundoperation status Canceling (state Locked); the job status Canceling too
const PAUSING = 21; // job status Pausing (state Locked)
// Status written by each allowed statecode change, keyed "from>to". Anything else is refused.
// Without a live run a Locked job is written straight to Canceled or Waiting; the native behaviour is a guess.
const TRANSITIONS = {
  '0>3': STATUS.Canceled,
  '1>3': STATUS.Canceled,
  '2>3': STATUS.Canceled, // cancel
  '1>0': STATUS.WaitingForResources, // resume
  '2>1': STATUS.Waiting, // pause
};
// A cancel or pause of a Locked job whose run is live is written as its transitional status; the run finishes it at its
// next row (Canceling ends Canceled, Pausing ends Suspended). Both are Locked statuses; the native order of writes is a guess.
const TRANSITIONAL = { '2>3': CANCELING, '2>1': PAUSING };
const JOB_WRITABLE = new Set(['statecode', 'statuscode', 'postponeuntil']);
const NO_COLUMNS = new Set();
const STATUS_OPTIONS = [
  { value: 0, label: 'Waiting For Resources', state: 0 },
  { value: 10, label: 'Waiting', state: 1 },
  { value: 20, label: 'In Progress', state: 2 },
  { value: 21, label: 'Pausing', state: 2 },
  { value: 22, label: 'Canceling', state: 2 },
  { value: 30, label: 'Succeeded', state: 3 },
  { value: 31, label: 'Failed', state: 3 },
  { value: 32, label: 'Canceled', state: 3 },
];
const STATE_OPTIONS = [
  { value: 0, label: 'Ready' },
  { value: 1, label: 'Suspended' },
  { value: 2, label: 'Locked' },
  { value: 3, label: 'Completed' },
];
const BACKGROUND_STATUS_OPTIONS = [
  { value: 0, label: 'Waiting For Resources', state: 0 },
  { value: 20, label: 'In Progress', state: 2 },
  { value: CANCELING, label: 'Canceling', state: 2 },
  { value: 30, label: 'Succeeded', state: 3 },
  { value: 31, label: 'Failed', state: 3 },
  { value: 32, label: 'Canceled', state: 3 },
];
// backgroundoperation states are a picklist of 0, 2 and 3: no Suspended.
const BACKGROUND_STATE_OPTIONS = STATE_OPTIONS.filter((option) => option.value !== STATE.Suspended);
// The state and status columns take their Dataverse types (State, Status, Picklist); a stored mapping that types them int is corrected.
const STATE_COLUMNS = new Set([
  'statecode',
  'statuscode',
  'backgroundoperationstatecode',
  'backgroundoperationstatuscode',
]);
// A column of Mirage's own: no read returns it and no client writes it. A stored mapping that shows it is corrected.
const OWN_COLUMN = { dataverseType: 'nvarchar', validForCreate: false, validForRead: false, validForUpdate: false };
// A cancel of a background operation: Ready or Locked moves to Locked/Canceling, and its run then finishes it as Canceled.
const CANCEL_PATCH = { backgroundoperationstatecode: STATE.Locked, backgroundoperationstatuscode: CANCELING };
const TERMINAL_CANCEL = 'Canceling background operation is not allowed after it is in terminal state.';
// Learn (Background operations, Retries): up to three retries of a failed operation, on an exponential backoff (ms).
const BACKGROUND_RETRY_DELAYS = [1000, 2000, 4000];
const MONITOR = /^\/api\/backgroundoperation\/([^/]+)$/;

const invalid = (message, code = 'InvalidRequest', details) => new DataError(message, 400, code, details);
// The status monitor is a service of its own outside the Web API: indented JSON with a lower-case message, no OData-Version and
// no service-protection headers; its routing refusals are compact {"Message"} (live cov9-cross 1797673239750
// cross.background-status-monitor-get, .unknown-id, .malformed-id, .options, .post, cross.background-status-monitor-delete).
const MONITOR_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'OData-Version': null,
  'x-ms-dop-hint': null,
};
const MONITOR_ALLOW = 'GET,DELETE,OPTIONS,GET,HEAD,POST';
const MONITOR_RETRY_AFTER = '120';
const INVALID = 'The request is invalid.';
const NO_OPERATION = 'Did not find background operation record.';
const GUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const monitorValue = (value, decimal) =>
  decimal && Number.isInteger(value) ? `${value}.0` : JSON.stringify(value, null, 2).replaceAll('\n', '\r\n  ');
// Newtonsoft's indented writer on Windows: CRLF, two spaces, ": " and a Decimal written with its fraction (0.0).
function monitorText(members, decimals = new Set()) {
  const lines = Object.entries(members).map(
    ([name, value]) => `  ${JSON.stringify(name)}: ${monitorValue(value, decimals.has(name))}`,
  );
  return `{\r\n${lines.join(',\r\n')}\r\n}`;
}
const monitorAnswer = (status, body, headers = {}) => ({
  status,
  unmetered: true,
  headers: { ...MONITOR_HEADERS, ...headers },
  body,
});
// The monitor's refusals are its own answers, returned, never an exception's text: each is built from fixed recorded text.
const monitorMessage = (status, message) => monitorAnswer(status, monitorText({ message }));
// The verb named in a 405 is Node's own spelling of it: the HTTP parser accepts only the methods it lists.
const methodNotAllowed = (verb) => {
  const known = METHODS.find((method) => method === verb) ?? 'UNKNOWN';
  const message = `The requested resource does not support http method '${known}'.`;
  return monitorAnswer(405, JSON.stringify({ Message: message }), { Allow: MONITOR_ALLOW });
};
// Parameters are stored as a JSON array of { Key, Value } (backgroundoperation inputparameters and outputparameters).
// A Decimal output keeps its decimal point (live cov10-cross 1797697671590 cross.background-cancel-before-start.row-later:
// {"Key":"AmountReply","Value":0.0}).
const keyValue = ([Key, Value], decimals) =>
  decimals.has(Key) && Number.isInteger(Value)
    ? `{"Key":${JSON.stringify(Key)},"Value":${Value}.0}`
    : JSON.stringify({ Key, Value });
const keyValues = (obj, decimals = new Set()) =>
  `[${Object.entries(obj)
    .map((entry) => keyValue(entry, decimals))
    .join(',')}]`;
// The names of a custom API's Decimal response properties.
const decimalOutputs = (store, name) =>
  new Set(
    [...responsePropertyTypes(store, name)].filter(([, type]) => type === 'Decimal').map(([property]) => property),
  );
// The errorcode columns hold the Dataverse error number as a signed int; 0 when the error carries no Dataverse code.
export const errorNumber = (error) => {
  const code = dataverseError(error, {}).body?.error?.code;
  return /^0x[0-9a-f]+$/i.test(code ?? '') ? Number.parseInt(code, 16) | 0 : 0; // NOSONAR: bitwise coercion wraps to signed 32 bits on purpose
};
// The CSDL of the BulkDelete action; the recipient types are a guess. The EntityContainer import is emitted by the operation registry.
// The second bulkdeletefailure row of a record that could not be deleted: its fixed text and error number (0x80048335).
const BULK_DELETE_KEPT_FAILING = {
  errornumber: -2147187659,
  errordescription:
    'One or more records consistently failed to be deleted. Please check errors, fix (if any user errors and engage Microsoft Support if needed help) and try this action again in dark hours for best results.',
};
const BULK_DELETE_CSDL = `<ComplexType Name="BulkDeleteResponse"><Property Name="JobId" Type="Edm.Guid" /></ComplexType>
<Action Name="BulkDelete">
  <Parameter Name="QuerySet" Type="Collection(mscrm.QueryExpression)" />
  <Parameter Name="JobName" Type="Edm.String" />
  <Parameter Name="SendEmailNotification" Type="Edm.Boolean" />
  <Parameter Name="ToRecipients" Type="Collection(Edm.Int32)" />
  <Parameter Name="CCRecipients" Type="Collection(Edm.Int32)" />
  <Parameter Name="RecurrencePattern" Type="Edm.String" />
  <Parameter Name="StartDateTime" Type="Edm.DateTimeOffset" />
  <ReturnType Type="mscrm.BulkDeleteResponse" Nullable="false" />
</Action>`;

// The in-flight bulk delete runs of each API (api -> jobId -> run token). install registers it; reset clears it.
const activeRuns = new WeakMap();

// Seeds the system tables as Dataverse-only mappings. An existing mapping keeps its settings; missing fields are added.
// Install and reset share it.
export function seedMappings(store) {
  const user = {
    ownerid: { dataverseType: 'lookup' },
    owninguser: { dataverseType: 'lookup' },
    owningteam: { dataverseType: 'lookup' },
    owningbusinessunit: { dataverseType: 'lookup' },
  };
  const defs = {
    asyncoperation: {
      set: 'asyncoperations',
      id: 'asyncoperationid',
      name: 'name',
      fields: {
        asyncoperationid: { dataverseType: 'uniqueidentifier' },
        name: { dataverseType: 'nvarchar' },
        operationtype: { dataverseType: 'picklist', options: OPERATION_TYPES },
        statecode: { dataverseType: 'state', options: STATE_OPTIONS },
        statuscode: { dataverseType: 'status', statuses: STATUS_OPTIONS },
        message: { dataverseType: 'nvarchar' },
        friendlymessage: { dataverseType: 'nvarchar' },
        errorcode: { dataverseType: 'int' },
        startedon: { dataverseType: 'datetime' },
        completedon: { dataverseType: 'datetime' },
        postponeuntil: { dataverseType: 'datetime' },
        recurrencepattern: { dataverseType: 'nvarchar' },
        recurrencestarttime: { dataverseType: 'datetime' },
        // Mirage's own, for a restart: the request of a bulk delete, and the work of a system job (api.systemJob `saved`).
        submission: OWN_COLUMN,
        savedwork: OWN_COLUMN,
        data: { dataverseType: 'nvarchar' },
        regardingobjectid: { dataverseType: 'lookup' },
        ...user,
      },
    },
    bulkdeleteoperation: {
      set: 'bulkdeleteoperations',
      id: 'bulkdeleteoperationid',
      name: 'name',
      fields: {
        bulkdeleteoperationid: { dataverseType: 'uniqueidentifier' },
        name: { dataverseType: 'nvarchar' },
        asyncoperationid: { dataverseType: 'lookup' },
        successcount: { dataverseType: 'int' },
        failurecount: { dataverseType: 'int' },
        isrecurring: { dataverseType: 'bit' },
        nextrun: { dataverseType: 'datetime' },
        statecode: { dataverseType: 'state', options: STATE_OPTIONS },
        statuscode: { dataverseType: 'status', statuses: STATUS_OPTIONS },
        ...user,
      },
    },
    // name stays as the primary-name column the mapping needs; the other columns follow the bulkdeletefailure table.
    bulkdeletefailure: {
      set: 'bulkdeletefailures',
      id: 'bulkdeletefailureid',
      name: 'name',
      fields: {
        bulkdeletefailureid: { dataverseType: 'uniqueidentifier' },
        name: { dataverseType: 'nvarchar' },
        errornumber: { dataverseType: 'int' },
        errordescription: { dataverseType: 'nvarchar' },
        asyncoperationid: { dataverseType: 'lookup' },
        bulkdeleteoperationid: { dataverseType: 'lookup' },
        regardingobjectid: { dataverseType: 'lookup' },
        orderedqueryindex: { dataverseType: 'int' },
      },
    },
    backgroundoperation: {
      set: 'backgroundoperations',
      id: 'backgroundoperationid',
      name: 'name',
      fields: {
        backgroundoperationid: { dataverseType: 'uniqueidentifier' },
        name: { dataverseType: 'nvarchar' },
        displayname: { dataverseType: 'nvarchar' },
        backgroundoperationstatecode: { dataverseType: 'picklist', options: BACKGROUND_STATE_OPTIONS },
        backgroundoperationstatuscode: { dataverseType: 'picklist', options: BACKGROUND_STATUS_OPTIONS },
        inputparameters: { dataverseType: 'nvarchar' },
        outputparameters: { dataverseType: 'nvarchar' },
        runas: { dataverseType: 'nvarchar' },
        starttime: { dataverseType: 'datetime' },
        endtime: { dataverseType: 'datetime' },
        retrycount: { dataverseType: 'int' },
        errorcode: { dataverseType: 'int' },
        errormessage: { dataverseType: 'nvarchar' },
        ttlinseconds: { dataverseType: 'int' },
        ...user,
      },
    },
  };
  for (const [logical, def] of Object.entries(defs)) {
    const mapping = (store.state.mappings[logical] ??= {
      logicalName: logical,
      entitySet: def.set,
      idColumn: def.id,
      nameColumn: def.name,
      userConfigured: true,
      dataverseOnly: true,
      fields: {},
      relationships: {},
    });
    mapping.fields ??= {};
    for (const [name, type] of Object.entries(def.fields)) {
      const corrected = STATE_COLUMNS.has(name) && mapping.fields[name]?.dataverseType !== type.dataverseType;
      if (corrected || type === OWN_COLUMN) mapping.fields[name] = { ...type };
      else mapping.fields[name] ??= type;
    }
    store.state.tables[logical] ??= [];
  }
}

const sameGuid = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
const rowOf = (store, logical, id) =>
  (store.state.tables[logical] ?? []).find((row) => sameGuid(row[`${logical}id`], id)) ?? null;
const jobOperation = (store, jobId) =>
  (store.state.tables.bulkdeleteoperation ?? []).find((row) =>
    sameGuid(row.asyncoperationid?.id ?? row.asyncoperationid, jobId),
  ) ?? null;

// Completion waiters of asyncoperation rows, per store. whenJobSettled makes an entry for a job that is not Completed yet,
// and settleJobWaiters removes it once the row is Completed (resolved) or gone (rejected).
const jobWaiters = new WeakMap();
const isCompleted = (row) => Number(row?.statecode) === STATE.Completed;
const pendingSettle = () => {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
};

/** Resolves with the asyncoperation row once the job is Completed (Succeeded, Failed or Canceled), whichever path wrote that.
 * A job already Completed resolves at once from its stored row; an unknown job is refused. */
export function whenJobSettled(store, jobId) {
  const row = rowOf(store, 'asyncoperation', jobId);
  if (!row) return Promise.reject(new Error(`System job ${jobId} does not exist.`));
  if (isCompleted(row)) return Promise.resolve(row);
  if (!jobWaiters.has(store)) jobWaiters.set(store, new Map());
  const waiters = jobWaiters.get(store),
    key = String(jobId).toLowerCase();
  if (!waiters.has(key)) waiters.set(key, pendingSettle());
  return waiters.get(key).promise;
}

// Resolves the waiters whose job row is Completed now, and rejects those whose row is gone; both are removed.
function settleJobWaiters(store) {
  const waiters = jobWaiters.get(store);
  if (!waiters) return;
  for (const [key, waiter] of waiters) {
    const row = rowOf(store, 'asyncoperation', key);
    if (!row) {
      waiters.delete(key);
      waiter.reject(new Error(`System job ${key} no longer exists.`));
    } else if (isCompleted(row)) {
      waiters.delete(key);
      waiter.resolve(row);
    }
  }
}

// Rejects every waiter of the store, for close(api): a job that is not settled by then is never settled by this API.
function rejectJobWaiters(store) {
  const waiters = jobWaiters.get(store);
  if (!waiters) return;
  jobWaiters.delete(store);
  for (const [key, waiter] of waiters) waiter.reject(new Error(`System job ${key} was closed before it settled.`));
}

// Settles the waiters once the write that completed a job is durable. Inside a transaction that is the commit of its
// outermost transaction (onCommit runs only after a commit, never after a rollback); outside one the write has committed.
function settleAfterCommit(store) {
  afterCommit(store, () => settleJobWaiters(store));
}

// Runs the action once the write that called it is durable: at the commit of the outermost transaction, or now outside one.
function afterCommit(store, action) {
  if (store.inTransaction()) store.onCommit(action);
  else action();
}

// The schedule columns a write of a job may change, with the write completed as a hosted environment does for a waiting
// recurring bulk delete (recorded 2026-12-22, two runs): null changes nothing; a start time moves the next run to it, and one
// without a pattern ends the recurrence. A pattern on a job without one is refused.
function scheduleColumns(data, existing) {
  const pattern = data.recurrencepattern || null;
  if (pattern !== null && !existing.recurrencepattern) throw notRecurring();
  if (!existing.submission) return NO_COLUMNS;
  if (isCompleted(existing) || heldUntil(existing)) return clearedPattern(data, existing);
  if (![STATE.Ready, STATE.Suspended].includes(Number(existing.statecode))) return NO_COLUMNS;
  if (data.postponeuntil === null) delete data.postponeuntil;
  if (pattern === null) delete data.recurrencepattern;
  else parseBulkDeleteRecurrence(pattern);
  if (!existing.recurrencepattern) return NO_COLUMNS;
  // What a null start time does is not recorded: it stays refused.
  if (data.recurrencestarttime == null) return new Set(['recurrencepattern']);
  data.postponeuntil = data.recurrencestarttime;
  data.recurrencepattern = pattern;
  return new Set(['recurrencepattern', 'recurrencestarttime']);
}

// A start time alone clears the pattern of a completed or canceled job too, which can then be deleted (recorded 2026-12-23,
// four jobs), and of a job that its COUNT holds, which stays as it is (two jobs). Another write of its schedule is not recorded.
function clearedPattern(data, existing) {
  if (!existing.recurrencepattern || data.recurrencestarttime == null || data.recurrencepattern) return NO_COLUMNS;
  data.recurrencepattern = null;
  return new Set(['recurrencepattern', 'recurrencestarttime']);
}

// Refuses the columns a write of a job may not change.
function checkJobColumns(data, existing) {
  const schedule = scheduleColumns(data, existing);
  for (const key of Object.keys(data)) {
    if (!JOB_WRITABLE.has(key) && !schedule.has(key))
      throw invalid(
        `The system job field '${key}' cannot be changed through the Web API. Only statecode, statuscode and postponeuntil can, and the recurrence of a waiting bulk delete that recurs.`,
      );
  }
  // The runs of a COUNT are counted again from the job whose pattern was written.
  if (data.recurrencepattern) data.submission = JSON.stringify({ ...storedObject(existing.submission), runs: 1 });
}

// A refused state change of a job: the code names the target state (Learn "Web service error codes",
// AsyncOperationInvalidStateChange...). The text and the codes of the targets Suspended and Completed are recorded for a job
// at Canceling (2026-12-24, seen on two jobs and on one); the other refusals are not recorded.
const REFUSED_TARGETS = {
  [STATE.Ready]: '0x80044166',
  [STATE.Suspended]: '0x80044167',
  [STATE.Completed]: '0x80044165',
};
const refusedTransition = (existing, to) =>
  invalid(
    `The state transition requested is not valid for the current state. Current state: ${existing.statecode}, current status: ${existing.statuscode}, target state: ${to}.`,
    'InvalidRequest',
    { innerCode: REFUSED_TARGETS[to] ?? '0x80044162' },
  );

// A job that its COUNT holds has no run that could finish a pause: it waits (1/10) at once, with the time of its next run in
// postponeuntil, as a job without a COUNT does. A job that would not run again, because its pattern was cleared, is not
// paused. None of this is recorded.
const pausedHeldJob = (existing, postponeuntil) => {
  const submission = { ...storedObject(existing.submission), order: PAUSED };
  delete submission.heldUntil;
  return {
    statecode: STATE.Suspended,
    statuscode: STATUS.Waiting,
    postponeuntil,
    submission: JSON.stringify(submission),
  };
};
function pauseHeldJob(data, existing, held) {
  if (!existing.recurrencepattern || data.recurrencepattern === null) throw notRecurring();
  Object.assign(data, pausedHeldJob(existing, data.postponeuntil ?? held));
}

// A pause or resume of a waiting bulk delete, kept in the job's submission (recorded 2026-12-24, two jobs that had not run):
// the pause changes nothing that a client can see, and the resume starts the job at once although its date is still to come.
// That a paused job does not start on its date is not recorded. A resume that names a new time waits for it (not recorded).
function keepOrder(data, existing) {
  if (!existing.submission || !('statecode' in data) || Number(existing.statecode) !== STATE.Suspended) return;
  const submission = storedObject(data.submission ?? existing.submission);
  delete submission.order;
  if (data.statecode === STATE.Suspended) submission.order = PAUSED;
  if (data.statecode === STATE.Ready && data.postponeuntil == null) submission.order = RESUMED;
  data.submission = JSON.stringify(submission);
}

// Checks an update against the transition table and fills the status the transition writes. `running` is whether the job
// has a live run: a cancel or pause of a running job writes its transitional status (see TRANSITIONAL).
function checkJobUpdate(data, existing, running) {
  checkJobColumns(data, existing);
  if (!('statecode' in data) && !('statuscode' in data)) return;
  const from = Number(existing.statecode);
  const to = 'statecode' in data ? Number(data.statecode) : from;
  if (to === from) {
    if ('statuscode' in data && Number(data.statuscode) !== Number(existing.statuscode)) {
      throw invalid(`A system job in state ${from} cannot change its status by itself.`);
    }
    return;
  }
  const key = `${from}>${to}`;
  // A job that is being canceled takes no other state.
  const status = Number(existing.statuscode) === CANCELING ? undefined : TRANSITIONS[key];
  if (status === undefined) throw refusedTransition(existing, to);
  if ('statuscode' in data && Number(data.statuscode) !== status)
    throw invalid(`A system job moving to state ${to} takes status ${status}.`);
  if (running && TRANSITIONAL[key] !== undefined) {
    data.statecode = from;
    data.statuscode = TRANSITIONAL[key];
    return;
  }
  data.statecode = to;
  data.statuscode = status;
  // Hosted, two captures of a waiting workflow job; its errorcode and message stay. Other jobs and states are not recorded.
  if (key === '1>3' && Number(existing.operationtype) === WORKFLOW_TYPE)
    data.friendlymessage = 'This system job was canceled as a result of a user action.';
}

// The QueryExpression model of a QuerySet item. DataSource is not part of the query model: the job reads it (see collectIds).
const queryOf = (item) => {
  const query = { ...item };
  delete query.DataSource;
  return fromBulkDeleteJson(query);
};
// DataSource "retained" is the long-term store. Only "default" and "retained" are documented.
const RETAINED_SOURCE = /^retained$/i;
const SOURCES = /^(?:default|retained)$/i;
// The columns that name a row: an id of an elastic table names one together with its partition.
const keyColumns = (mapping) => [mapping.idColumn, ...(isElastic(mapping) ? ['partitionid'] : [])];
// A QuerySet item of a plug-in's SDK BulkDeleteRequest (QueryExpression[], Learn BulkDeleteRequest.QuerySet), stored as the
// FetchXML of the query with only the table's key columns selected and no paging (the job pages it). Its conditions and
// links are checked now, as the plug-in SDK's own QueryExpression execution checks them.
function sdkQuerySetItem(store, query) {
  if (query?.$type !== 'QueryExpression' || typeof query.entityName !== 'string')
    throw invalid('Each BulkDelete QuerySet item must be a QueryExpression.');
  if (query.dataSource != null && !SOURCES.test(query.dataSource))
    throw invalid(`The QuerySet DataSource '${query.dataSource}' is not supported.`);
  const mapping = store.resolveMapping(query.entityName);
  const FetchXml = queryExpressionToFetch(
    { ...query, columnSet: { allColumns: false, columns: keyColumns(mapping) }, orders: [], pageInfo: undefined },
    store,
  );
  return { EntityName: mapping.logicalName, DataSource: query.dataSource ?? null, FetchXml };
}

// odata.callback; url="<url>" is read from the raw Prefer header, since parsePrefer keeps only the flags it applies.
function callbackOf(header) {
  const text = [header ?? ''].flat().join(',');
  return /odata\.callback\s*;\s*url\s*=\s*"([^"]*)"/i.exec(text)?.[1] ?? null;
}

// The identity the router gives a caller, rebuilt from the submitter's row so a job can run after a restart.
function identityFor(store, user) {
  const { hierarchy, userHierarchy, ...identityData } = dataverseIdentity(store, user);
  const dataverse = Object.defineProperties(
    { accessMode: user.accessmode, callerId: user.systemuserid, ...identityData },
    { hierarchy: { value: hierarchy }, userHierarchy: { value: userHierarchy } },
  );
  return {
    admin: true,
    id: user.systemuserid,
    systemUserId: user.systemuserid,
    businessUnitId: identityData.businessUnitId,
    dataverse,
  };
}

// The organization's scheduler (runtime-clock.mjs) clamps long delays, tracks its tasks and is closed with the API. An API
// object without one (a direct install in a test) gets its own, keyed by the API: several simulators can share a process.
// The organization's scheduler is the store's shared one (committed jobs and flow runs use it too): an API keeps the handles
// it scheduled there, so closing it cancels only its own tasks.
const fallbackSchedulers = new WeakMap(),
  ownHandles = new WeakMap(),
  closedApis = new WeakSet();
const schedulerOf = (api) => {
  if (api.scheduler) return api.scheduler;
  if (!fallbackSchedulers.has(api)) fallbackSchedulers.set(api, createScheduler({ clock: api.clock ?? Date.now }));
  return fallbackSchedulers.get(api);
};
/** Default schedule: the next turn of the event loop, or after delayMs on an unref'd timer, through the API's scheduler. */
export function defaultSchedule(api, task, delayMs = 0, { recurrence = null, label = null } = {}) {
  if (closedApis.has(api)) return;
  const scheduler = schedulerOf(api);
  // A job start is never awaited by the task that queues it (an async plug-in's BulkDelete, a system job): it does not make
  // that task count as blocked on a manual scheduler (runtime-clock.mjs continuation).
  if (scheduler === fallbackSchedulers.get(api)) {
    scheduler.schedule(task, delayMs, { name: 'dataverse-async', continuation: false, recurrence, label });
    return;
  }
  if (!ownHandles.has(api)) ownHandles.set(api, new Set());
  const handles = ownHandles.get(api);
  const handle = scheduler.schedule(
    () => {
      handles.delete(handle);
      return task();
    },
    delayMs,
    { name: 'dataverse-async', continuation: false, recurrence, label },
  );
  if (handle !== null) handles.add(handle);
}
/** Stops the API's tasks: its own fallback scheduler is closed, its tasks on a shared one are cancelled; nothing is scheduled again. */
export function close(api) {
  closedApis.add(api);
  fallbackSchedulers.get(api)?.close();
  for (const handle of ownHandles.get(api) ?? []) api.scheduler?.cancel(handle);
  ownHandles.delete(api);
  rejectJobWaiters(api.store);
}
// Milliseconds until a postponed job's time; 0 when it is not postponed or already due.
const waitFor = (now, postponeuntil) => (postponeuntil ? Math.max(0, Date.parse(postponeuntil) - now) : 0);
// A BulkDelete request's StartDateTime as its job keeps it: truncated to whole seconds, also when it is now or already
// past; `waits` when that time is still to come. Without a StartDateTime the job has no time.
function startTimeOf(body, now) {
  const at = body.StartDateTime ? Date.parse(body.StartDateTime) : Number.NaN;
  if (!Number.isFinite(at)) return { postponeuntil: null, waits: false };
  const second = Math.floor(at / 1000) * 1000;
  return { postponeuntil: new Date(second).toISOString(), waits: second > now };
}
// The last pause or resume of a waiting bulk delete job (keepOrder), as its submission keeps it.
const PAUSED = 'pause';
const RESUMED = 'resume';
const orderOf = (row) => storedObject(row.submission).order;
// The time a bulk delete job waits for; a resumed one waits for none.
const dueTime = (row) => (orderOf(row) === RESUMED ? null : row.postponeuntil);
// A bulk delete job that waits (Suspended, Waiting) for its time: the StartDateTime of its request or its next date. One that
// was paused while it waited or during a run (startedon) stays Suspended until it is resumed.
const awaitsStart = (row) =>
  row?.statecode === STATE.Suspended &&
  row.statuscode === STATUS.Waiting &&
  Boolean(row.submission && row.postponeuntil) &&
  row.startedon == null &&
  orderOf(row) !== PAUSED;
// The object a job row keeps as JSON text; an imported state can hold text that is not one, which reads as an empty object.
function storedObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}
// The time of the next run of a job that its COUNT holds In Progress (waitForNextRun), or null.
const heldUntil = (row) =>
  row?.submission && Number(row.statecode) === STATE.Locked ? (storedObject(row.submission).heldUntil ?? null) : null;
// ponytail: a plain POST with no retry; a failed callback is logged and the operation keeps its result.
const postCallback = (traces, url, body) =>
  tracedFetch(traces, {
    module: 'jobs',
    operation: 'callback',
    url,
    fetch: loopbackFetch,
    init: {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    },
  });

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
  });
}

// The staff actor of a job that runs under a user's identity (the submitter of a bulk delete or system job).
const userActor = (user, id = user?.systemuserid) =>
  id ? { kind: user?.applicationid ? 'app' : 'staff', id: String(id), name: user?.fullname ?? null } : null;
// The entity and record id a regardingobjectid lookup names ({ id, logical_name }), else nulls.
const regardingOf = (value) =>
  value && typeof value === 'object'
    ? { entity: value.logical_name ?? null, recordId: value.id ?? null }
    : { entity: null, recordId: value ?? null };

// reset runs on every reseed (/_sim/ reset, state import) inside the change queue, so it writes through the store only.
// Clearing the run tokens stops in-flight runs at their next row (their job rows are gone). Timers already queued find no
// row and return. ponytail: an imported state's Ready or Locked jobs run again only after a restart (install resumes them).
export async function reset(api) {
  activeRuns.get(api)?.clear();
  const result = await api.store.transact(() => seedMappings(api.store));
  settleJobWaiters(api.store);
  return result;
}

function finishBulkDeleteSpan(span, done) {
  if (done?.statuscode === STATUS.Canceled)
    span?.end({ status: 'cancelled', attributes: { jobStatus: done.statuscode } });
  else span?.set({ jobStatus: done?.statuscode ?? null });
}

// The operation's result as row values: its output, or its error. The @odata.context annotation is not an output.
async function invokeOutcome(op, call, decimals) {
  try {
    const result = await op.handle(call);
    const output = { ...(result?.backgroundOutputs ?? result?.body) };
    delete output['@odata.context'];
    return { backgroundoperationstatuscode: STATUS.Succeeded, outputparameters: keyValues(output, decimals) };
  } catch (error) {
    return {
      backgroundoperationstatuscode: STATUS.Failed,
      errorcode: errorNumber(error),
      errormessage: error.message,
    };
  }
}

const notRecurring = () =>
  invalid('Cannot update job because it is not a recurring job.', 'InvalidRequest', { innerCode: '0x80044168' });

// The delete of a bulk delete job (recorded 2026-12-23, two jobs each): its recurrence pattern holds it, also once it has
// completed or was canceled. Without one a waiting or completed job is deleted, except a waiting job whose pattern was
// cleared. Jobs of other kinds were not recorded.
function checkJobDelete(existing) {
  if (!existing.submission) return;
  const recurs = Boolean(existing.recurrencepattern);
  if (isCompleted(existing)) {
    if (!recurs) return;
    throw invalid(
      "You can't cancel or delete this system job because it's required by the system. You can only pause, resume, or postpone this job.",
      'InvalidRequest',
      { innerCode: '0x80044f02' },
    );
  }
  if (!recurs && Number(existing.statecode) === STATE.Suspended) {
    if (existing.recurrencestarttime == null) return;
    throw notRecurring();
  }
  throw invalid('Cannot delete async operation unless it is in Completed state.', 'InvalidRequest', {
    innerCode: '0x8004416a',
  });
}

function checkBulkSystemWrite(operation) {
  if (operation !== 'create' && operation !== 'update') return;
  throw invalid('The bulk deletion operation is written by the system and is read-only.'); // Native message and status not known.
}

function checkBackgroundSystemWrite(operation, data, existing) {
  if (operation === 'create')
    throw invalid('Background operations are created by requests sent with Prefer: respond-async.');
  if (operation !== 'update') return;
  // The documented cancel: statuscode 22 (Canceling), with statecode 2 (Locked) when it is given. Anything else is refused.
  const cancelKeys = new Set(['backgroundoperationstatecode', 'backgroundoperationstatuscode']);
  const onlyCancel =
    Object.keys(data).every((key) => cancelKeys.has(key)) &&
    Number(data.backgroundoperationstatuscode) === CANCELING &&
    (!('backgroundoperationstatecode' in data) || Number(data.backgroundoperationstatecode) === STATE.Locked);
  if (!onlyCancel)
    throw invalid(
      'A background operation can only be changed through the Web API to cancel it (backgroundoperationstatuscode 22).',
    );
  if (Number(existing?.backgroundoperationstatecode) === STATE.Completed) throw invalid(TERMINAL_CANCEL);
  Object.assign(data, CANCEL_PATCH);
}

// A job that its COUNT holds, after a restart: it has no run to finish, and start() waits for its next day. An earlier
// version left a paused one at Pausing, where nothing finished it.
function recoverHeldJob(row, held) {
  if (row.statuscode !== PAUSING) return true;
  if (row.recurrencepattern) Object.assign(row, pausedHeldJob(row, held));
  else row.statuscode = STATUS.InProgress;
  return false;
}

// One asyncoperation row after a restart. Returns true when the row is Ready again and its job must be started.
function recoverAsyncOperation(row, stamp) {
  if (row.statecode !== STATE.Ready && row.statecode !== STATE.Locked) return false;
  const held = heldUntil(row);
  if (held) return recoverHeldJob(row, held);
  // A durable committed-event job keeps its kind and event in data; its own runner recovers it (committed-work.mjs).
  if (row.data != null) return false;
  if (!row.submission && !storedObject(row.savedwork).work) {
    Object.assign(row, {
      statecode: STATE.Completed,
      statuscode: STATUS.Failed,
      completedon: stamp(),
      message: 'The system job was interrupted by a restart.',
    });
    return false;
  }
  // A cancel or pause requested before the restart is finished here: its run cannot continue.
  if (row.statecode === STATE.Locked && row.statuscode === CANCELING) {
    Object.assign(row, { statecode: STATE.Completed, statuscode: STATUS.Canceled, completedon: stamp() });
    return false;
  }
  if (row.statecode === STATE.Locked && row.statuscode === PAUSING) {
    Object.assign(row, { statecode: STATE.Suspended, statuscode: STATUS.Waiting });
    return false;
  }
  Object.assign(row, { statecode: STATE.Ready, statuscode: STATUS.WaitingForResources });
  return true;
}
function failInterruptedBackgroundOperation(row, stamp) {
  if (row.backgroundoperationstatecode === STATE.Completed) return;
  Object.assign(row, {
    backgroundoperationstatecode: STATE.Completed,
    backgroundoperationstatuscode: STATUS.Failed,
    endtime: stamp(),
    errormessage: 'The background operation was interrupted by a restart.',
  });
}

/**
 * Registers the BulkDelete action, the background operation call path and the system-table write rules.
 * options.schedule(task, delayMs) runs a task on a later tick (tests inject their own); options.pageSize is the FetchXML
 * page used to collect ids; options.notify(url, body) posts a callback.
 * The router calls runInBackground before each registered operation; see that export.
 */
export async function install(
  api,
  {
    schedule = (task, delayMs, options) => defaultSchedule(api, task, delayMs, options),
    pageSize = 5000,
    notify = (url, body) => postCallback(api.store.traces, url, body),
  } = {},
) {
  const { store } = api;
  seedMappings(store);
  // A stored date, held across a small backward step of the wall clock (runtime-clock.mjs stampMs).
  const stamp = () => new Date(stampMs(store, api.clock)).toISOString();
  const uuid = () => (api.ids ?? systemIds).uuid();
  // The callbacks reach the state through the store only, so a job step backs up the tables it touches, not the whole state.
  // Every write of the module settles the waiters of the jobs it completes, once the write has committed.
  const write = async (fn) => {
    const result = await api.change(() => store.transact(fn, { tracked: true }));
    settleAfterCommit(store);
    return result;
  };
  // A bulk delete job's operation row reports the job's state and status.
  const mirrorState = (job) => {
    const op = jobOperation(store, job.asyncoperationid),
      rows = store.state.tables.bulkdeleteoperation;
    if (op)
      store.mutateRow('bulkdeleteoperation', rows, rows.indexOf(op), {
        statecode: job.statecode,
        statuscode: job.statuscode,
      });
  };
  const setRow = (logical, id, patch) =>
    write(() => {
      const row = rowOf(store, logical, id);
      if (row) Object.assign(row, patch);
      if (row && logical === 'asyncoperation' && 'statecode' in patch) mirrorState(row);
    });
  // Raises a count of the job's operation row, through the store's row operations: inside an open transaction it commits or
  // rolls back with it.
  const countRow = (jobId, field) => {
    const rows = store.state.tables.bulkdeleteoperation ?? [],
      index = rows.indexOf(jobOperation(store, jobId));
    if (index >= 0) store.mutateRow('bulkdeleteoperation', rows, index, { [field]: (rows[index][field] ?? 0) + 1 });
    return rows[index];
  };
  // A journaled write of single rows: it does not copy the tables it leaves alone.
  const writeRows = (fn) => api.change(() => store.transact(fn, { incremental: true }));
  // A task on a later tick; a failure is logged rather than thrown into the scheduler.
  const defer = (task, delayMs = 0, options = {}) =>
    schedule(
      () => task().catch((error) => api.log?.('dataverse async task failed', { message: error?.message })),
      delayMs,
      { label: () => 'a system job', ...options },
    );
  // jobId -> the token of its latest planned start: a job whose time was moved starts at the new time only, and once.
  const planned = new Map();
  const planStart = (jobId, delayMs = 0, options = {}) => {
    const token = {};
    planned.set(jobId, token);
    defer(
      async () => {
        if (planned.get(jobId) !== token) return;
        planned.delete(jobId);
        await start(jobId);
      },
      delayMs,
      { ...options, label: () => rowOf(store, 'asyncoperation', jobId)?.name ?? 'a system job' },
    );
  };
  const isCustomApi = (name) => store.tableRows('customapi').some((row) => row.uniquename === name);
  const active = new Map(); // jobId -> the token of the run allowed to continue; a newer run supersedes older ones
  activeRuns.set(api, active);
  const systemStarts = new Map(); // jobId -> the task that starts a system job; kept until the job completes, for a resume
  // requestId of a run's deletes -> { jobId, live, target }, read by the delete hooks: its live check, and the row it deletes
  // now until that row is counted.
  const liveRuns = new Map();

  // One bulk delete job and its operation row, Ready or waiting for a later StartDateTime (`waits`). The submission (QuerySet and submitter ids, no tokens) is kept on the
  // job row, so the job runs again after a restart. The submitting span stages the job; a recurring job's next run
  // (waitForNextRun) is a new root, so a recurrence never keeps joining the first trace.
  async function enqueue(
    submission,
    { name, postponeuntil = null, waits = false, recurrencepattern = null, recurrencestarttime = null },
  ) {
    const jobId = uuid();
    const [job, operation] = bulkDeleteRows(jobId, submission, {
      name,
      postponeuntil,
      waits,
      recurrencepattern,
      recurrencestarttime,
    });
    await write(() => {
      store.state.tables.asyncoperation.push(job);
      store.state.tables.bulkdeleteoperation.push(operation);
    });
    stageJob(store, `job:${jobId}`, { kind: 'bulk-delete', asyncOperationId: jobId });
    planStart(jobId, waitFor(api.clock(), postponeuntil));
    return jobId;
  }

  // The asyncoperation row of a bulk delete job and its bulkdeleteoperation row: Ready, or Suspended (Waiting) while the
  // request's StartDateTime is still to come. Both rows carry that time and the same state.
  function bulkDeleteRows(jobId, submission, { name, postponeuntil, waits, recurrencepattern, recurrencestarttime }) {
    const owner = ownerColumns(store, { id: submission.callerId, logical_name: 'systemuser' });
    const state = waits
      ? { statecode: STATE.Suspended, statuscode: STATUS.Waiting }
      : { statecode: STATE.Ready, statuscode: STATUS.WaitingForResources };
    return [
      {
        asyncoperationid: jobId,
        name,
        operationtype: BULK_DELETE_TYPE,
        ...state,
        postponeuntil,
        recurrencepattern,
        recurrencestarttime,
        submission: JSON.stringify(submission),
        ...owner,
      },
      {
        bulkdeleteoperationid: uuid(),
        asyncoperationid: jobId,
        name,
        successcount: 0,
        failurecount: 0,
        isrecurring: Boolean(recurrencepattern),
        nextrun: postponeuntil,
        ...state,
        ...owner,
      },
    ];
  }

  // A plug-in's SDK BulkDeleteRequest (executeOperationSdkMessage): the same job, written inside the calling plug-in's
  // transaction, so it exists only if that transaction commits; its run is queued once the transaction has committed.
  function enqueueInTransaction(write, submission, options) {
    const jobId = uuid();
    const [job, operation] = bulkDeleteRows(jobId, submission, options);
    write(() => {
      store.state.tables.asyncoperation ??= [];
      store.insertRow('asyncoperation', store.state.tables.asyncoperation, job);
      store.state.tables.bulkdeleteoperation ??= [];
      store.insertRow('bulkdeleteoperation', store.state.tables.bulkdeleteoperation, operation);
    });
    stageJob(store, `job:${jobId}`, { kind: 'bulk-delete', asyncOperationId: jobId });
    afterCommit(store, () => planStart(jobId, waitFor(api.clock(), options.postponeuntil)));
    return jobId;
  }

  // A system job for another module (duplicate detection): one Ready asyncoperation row, then work() on a later tick under the
  // same state machine as BulkDelete. work() returns the job's message. A job that is not Ready when its tick comes (cancelled,
  // or suspended until resumed) does not start. A restart fails the job (see the restart pass), unless it names `saved`:
  // { work, input } is kept on its row, and api.savedJobs[work](input) does the work again after a restart, so that work can be
  // repeated. A postponed or recurring system job is not modelled.
  // ponytail: a system job paused while its work runs runs that work again when it is resumed; native resume is not known.
  // columns: extra asyncoperation values (dataverse-workflows.mjs). A work() error with jobStatus 32 ends the job Canceled.
  // removeSucceeded(id): removes the row of a job that succeeded, inside the write that would complete it.
  api.systemJob = async (
    { name, operationtype, regardingobjectid = null, callerId, columns = {}, removeSucceeded = null, saved = null },
    work,
  ) => {
    const jobId = uuid();
    const owner = ownerColumns(store, { id: callerId, logical_name: 'systemuser' });
    await write(() => {
      store.state.tables.asyncoperation.push({
        asyncoperationid: jobId,
        name,
        operationtype,
        statecode: STATE.Ready,
        statuscode: STATUS.WaitingForResources,
        regardingobjectid,
        ...(saved ? { savedwork: JSON.stringify(saved) } : {}),
        ...columns,
        ...owner,
      });
    });
    stageJob(store, `job:${jobId}`, { kind: 'system-job', asyncOperationId: jobId });
    const regarding = columns.regardingobjectid ?? regardingobjectid;
    keepSystemStart(jobId, { name, operationtype, regarding, callerId, removeSucceeded }, work);
    defer(systemStarts.get(jobId));
    return jobId;
  };

  function keepSystemStart(jobId, { name, operationtype, regarding, callerId, removeSucceeded = null }, work) {
    const traced = {
      key: `job:${jobId}`,
      name,
      kind: 'system-job',
      ...regardingOf(regarding),
      actor: userActor(api.principals?.byId?.(callerId), callerId),
      attributes: { jobId, operationType: operationtype ?? null },
    };
    const start = () => {
      forgetIfDone(jobId);
      // A row that took a committed-job payload (a waiting workflow run handed over) is resumed by that runner.
      const row = rowOf(store, 'asyncoperation', jobId);
      if (row?.statecode !== STATE.Ready || row.data != null) return Promise.resolve();
      return runJob(store, traced, (span) => runSystemJob(jobId, work, span, removeSucceeded));
    };
    systemStarts.set(jobId, start);
  }

  // A system job of an earlier process whose row keeps its work: it starts on that row, also when a user resumes it.
  function keepSavedStart(row) {
    const { work, input } = storedObject(row.savedwork);
    if (!work) return;
    const { name, operationtype, regardingobjectid: regarding, ownerid } = row;
    keepSystemStart(row.asyncoperationid, { name, operationtype, regarding, callerId: ownerid?.id ?? ownerid }, () =>
      api.savedJobs[work](input),
    );
  }

  // The task that starts a system job is dropped once the job has completed or its row is gone. A suspended job keeps it
  // for its resume.
  const forgetIfDone = (jobId) => {
    const row = rowOf(store, 'asyncoperation', jobId);
    if (!row || row.statecode === STATE.Completed || row.data != null) systemStarts.delete(jobId);
  };

  // The row values a system job takes when its work() returns: the status a cancel or pause written during the run asks for.
  const systemJobEnd = (row, message) => {
    if (row.statuscode === CANCELING)
      return { statecode: STATE.Completed, statuscode: STATUS.Canceled, completedon: stamp() };
    if (row.statuscode === PAUSING) return { statecode: STATE.Suspended, statuscode: STATUS.Waiting };
    return { statecode: STATE.Completed, statuscode: STATUS.Succeeded, completedon: stamp(), message: message ?? null };
  };

  // The status a system job's failed work ends with: the error's own jobStatus, else Canceled when a cancel was held
  // during the run (the row is Canceling), else Failed.
  const failedJobStatus = (error, row) =>
    error?.jobStatus ?? (row?.statuscode === CANCELING ? STATUS.Canceled : STATUS.Failed);

  // A system job's run. It is registered as active while work() runs, so a cancel or pause written meanwhile is held
  // (checkJobUpdate) and the row takes the status that request asked for when work() returns. Work already done is kept.
  async function runSystemJob(jobId, work, span, removeSucceeded) {
    const token = {};
    active.set(jobId, token);
    try {
      await setRow('asyncoperation', jobId, {
        statecode: STATE.Locked,
        statuscode: STATUS.InProgress,
        startedon: stamp(),
      });
      const message = await work();
      span?.output(() => ({ message: message ?? null }));
      await write(() => {
        const row = rowOf(store, 'asyncoperation', jobId);
        if (!row) return;
        const end = systemJobEnd(row, message);
        if (removeSucceeded && end.statuscode === STATUS.Succeeded) removeSucceeded(jobId);
        else Object.assign(row, end);
      });
      // A row that took a committed-job payload (a waiting workflow run handed over) is that runner's from now on.
      if (rowOf(store, 'asyncoperation', jobId)?.data != null) committedJobs(store).watch(jobId);
    } catch (error) {
      const statuscode = failedJobStatus(error, rowOf(store, 'asyncoperation', jobId));
      await setRow('asyncoperation', jobId, {
        statecode: STATE.Completed,
        statuscode,
        completedon: stamp(),
        // An error may carry the job's own message apart from its friendly one (the index job of a key does).
        message: error.jobMessage ?? error.message,
        friendlymessage: error.message,
        errorcode: errorNumber(error),
      });
      // The row records the failure; the span says so too (a Canceled job ends cancelled).
      span?.end({
        status: statuscode === STATUS.Canceled ? 'cancelled' : 'error',
        error,
        attributes: { jobStatus: statuscode },
      });
    } finally {
      if (active.get(jobId) === token) active.delete(jobId);
      forgetIfDone(jobId);
    }
  }

  // The FetchXML of one page of a QuerySet item (`page` null: the item is not paged): its own FetchXML, or the FetchXML
  // of its QueryExpression `model`, which also carries the retained data source.
  function pageFetchXml({ item, model, mapping, retained, page }) {
    if (!model) {
      if (page == null) return item.FetchXml;
      return item.FetchXml.replace(/^<fetch\b/i, `<fetch count="${pageSize}" page="${page}"`);
    }
    const xml = toFetchXml(
      { ...model, pageInfo: page == null ? undefined : { count: pageSize, pageNumber: page } },
      { primaryIdOf: () => mapping.idColumn },
    );
    return retained ? xml.replace(/<fetch\b/i, '<fetch datasource="retained"') : xml;
  }

  // Collects every row a QuerySet item selects, page by page, before any delete (rows created later are not deleted).
  async function collectIds(job, item, queryIndex) {
    const retained = RETAINED_SOURCE.test(item.DataSource ?? '');
    const mapping = store.resolveMapping(item.EntityName);
    // A plug-in's SDK QuerySet item is kept as the FetchXML of its QueryExpression (sdkQuerySetItem), without paging.
    const model = item.FetchXml == null ? queryOf(item) : null;
    if (model && isElastic(mapping))
      model.columnSet = {
        ...model.columnSet,
        columns: [...new Set([...(model.columnSet?.columns ?? []), ...keyColumns(mapping)])],
      };
    const paged = model ? model.topCount == null : !/^<fetch\b[^>]*\btop=/i.test(item.FetchXml);
    const ids = [];
    for (let page = 1; ; page += 1) {
      const xml = pageFetchXml({ item, model, mapping, retained, page: paged ? page : null });
      const path = `/api/data/${job.version}/${mapping.entitySet}`;
      const url = new URL(`${job.origin}${path}`);
      url.searchParams.set('fetchXml', xml);
      const res = await api.records.handle({
        method: 'GET',
        route: parseDataverseRoute(path),
        url,
        origin: job.origin,
        version: job.version,
        prefer: parsePrefer(undefined),
        headers: {},
        user: job.user,
        caller: job.caller,
        identity: job.identity,
        requestId: job.requestId,
      });
      const rows = res.body?.value ?? [];
      for (const row of rows)
        ids.push({ mapping, id: row[mapping.idColumn], key: recordKey(mapping, row), queryIndex, retained });
      if (!paged || rows.length < pageSize) return ids;
    }
  }

  // Every row the job's queries select, once: a link to several rows and a second query both select a row again. The first
  // query that selects it is the one its failure names. A retained snapshot and an active row of one id are two targets, and
  // so are the partitions of an elastic id, whose names are case-sensitive.
  async function collectTargets(job, querySet) {
    const targets = new Map();
    for (const [queryIndex, item] of querySet.entries())
      for (const target of await collectIds(job, item, queryIndex)) {
        const key = String(target.key).replace(target.id, String(target.id).toLowerCase());
        const named = `${target.mapping.logicalName} ${target.retained} ${key}`;
        if (!targets.has(named)) targets.set(named, target);
      }
    return [...targets.values()];
  }
  /** The ids one QueryExpression selects as the caller `c`, each once, in the query's order (dataverse-duplicates.mjs). */
  api.queryRowIds = async (c, query) => (await collectTargets(c, [query])).map((target) => target.id);

  // One delete through the record handlers under the submitter's identity: the same privilege and row checks as a DELETE.
  async function deleteRow(job, mapping, key) {
    const path = `/api/data/${job.version}/${mapping.entitySet}(${key})`;
    await api.records.handle({
      method: 'DELETE',
      route: parseDataverseRoute(path),
      url: new URL(`${job.origin}${path}`),
      origin: job.origin,
      version: job.version,
      prefer: parsePrefer(undefined),
      headers: {},
      user: job.user,
      caller: job.caller,
      identity: job.identity,
      requestId: job.requestId,
    });
  }

  // Retained snapshots are independent of active records, even when their ids match. Do not invoke active CRUD,
  // cascade, recycle-bin or plug-in hooks. Recheck authorization and cancellation inside the serialized write.
  async function deleteRetainedRow(job, mapping, id) {
    await write(() => {
      const run = liveRuns.get(job.requestId);
      if (!run?.live()) throw new DataError('The bulk delete run has stopped.', 400, 'InvalidRequest');
      const rows = store.state.dataverse?.retained?.[mapping.logicalName] ?? [];
      const index = rows.findIndex((row) => String(row[mapping.idColumn]).toLowerCase() === String(id).toLowerCase());
      if (index < 0) throw new DataError(`The retained ${mapping.logicalName} record does not exist.`, 404, 'NotFound');
      for (const operation of ['read', 'delete'])
        api.principals.authorize({ user: job.user, entity: mapping.logicalName, operation, mapping, row: rows[index] });
      rows.splice(index, 1);
      countRow(run.jobId, 'successcount');
      run.target = null;
    });
  }

  // A row the run could not delete is counted and kept as two failure rows, each with the operation, the QuerySet index and the row:
  // the row's own Dataverse error number and message, and the notice that the row kept failing.
  async function recordFailure(jobId, mapping, id, error, queryIndex) {
    await writeRows(() => {
      const op = countRow(jobId, 'failurecount');
      const own = {
        errornumber: errorNumber(error),
        errordescription: `1 record(s) failed to be deleted. Error: ${error.message}`,
      };
      for (const reported of [own, BULK_DELETE_KEPT_FAILING])
        store.insertRow('bulkdeletefailure', store.state.tables.bulkdeletefailure, {
          bulkdeletefailureid: uuid(),
          name: `${mapping.logicalName} ${id}`,
          ...reported,
          asyncoperationid: jobId,
          bulkdeleteoperationid: op?.bulkdeleteoperationid ?? null,
          regardingobjectid: { id, logical_name: mapping.logicalName },
          orderedqueryindex: queryIndex,
        });
    });
  }

  // A bulk delete whose stored request cannot be read, as an imported state can hold one, deletes nothing.
  const failUnreadable = (jobId) =>
    setRow('asyncoperation', jobId, {
      statecode: STATE.Completed,
      statuscode: STATUS.Failed,
      completedon: stamp(),
      message: 'The stored request of this bulk delete cannot be read.',
    });

  // Runs a queued job. A job that is no longer Ready (cancelled or paused) does not start; a postponed job waits for its
  // time, and one that waited for its StartDateTime turns Ready when that time comes. A run stops at its next row when the
  // job leaves Locked or another run has taken over.
  async function start(jobId) {
    const row = rowOf(store, 'asyncoperation', jobId);
    const waited = awaitsStart(row);
    const held = row?.statuscode === STATUS.InProgress && row.recurrencepattern ? heldUntil(row) : null;
    if (row?.statecode !== STATE.Ready && !waited && !held) return;
    const wait = waitFor(api.clock(), held ?? dueTime(row));
    if (wait > 0) return planStart(jobId, wait);
    const submission = storedObject(row.submission);
    delete submission.heldUntil;
    delete submission.order;
    if (!Array.isArray(submission.querySet)) return failUnreadable(jobId);
    if (waited)
      await setRow('asyncoperation', jobId, { statecode: STATE.Ready, statuscode: STATUS.WaitingForResources });
    const tables = [...new Set(submission.querySet.map((item) => String(item.EntityName ?? '').toLowerCase()))];
    return runJob(
      store,
      {
        key: `job:${jobId}`,
        name: row.name,
        kind: 'bulk-delete',
        entity: tables.length === 1 ? tables[0] : null,
        actor: userActor(api.principals?.byId?.(submission.callerId), submission.callerId),
        attributes: {
          jobId,
          operationType: BULK_DELETE_TYPE,
          tables,
          recurring: Boolean(row.recurrencepattern),
        },
      },
      (span) => runBulkDelete(jobId, submission, tables, span),
    );
  }

  const isStored = ({ mapping, id, key, retained }) => {
    if (retained)
      return (store.state.dataverse?.retained?.[mapping.logicalName] ?? []).some((row) =>
        sameGuid(row[mapping.idColumn], id),
      );
    return store.rowIndex(mapping, store.state.tables[mapping.logicalName] ?? [], key) >= 0;
  };

  // A bulk delete skips a system job that its recurrence pattern holds (recorded 2026-12-23); its counts were not recorded.
  const isHeldJob = ({ mapping, id }) => {
    const row = mapping.logicalName === 'asyncoperation' ? rowOf(store, 'asyncoperation', id) : null;
    return Boolean(row?.submission && row.recurrencepattern);
  };

  // A row that is gone when its turn comes, as a child the cascade of an earlier delete removed, is a success when the
  // same query selected it; a later query does not select it, so it is not counted at all (recorded 2026-12-22, two runs).
  // Only a row this store holds can be found gone: a virtual table's rows are its provider's.
  async function deleteBulkTargets(targets, live, counts, job, jobId) {
    const stored = new Set(targets.filter(isStored));
    const isGone = (target) => stored.has(target) && !isStored(target);
    for (const selected of Map.groupBy(targets, ({ queryIndex }) => queryIndex).values()) {
      for (const target of selected.filter((row) => !isGone(row) && !isHeldJob(row))) {
        // A row refused because the run stopped (reset, cancel or a newer run) is not a failure of the job.
        const outcome = live() ? await deleteBulkTarget(target, { live, isGone, job, jobId }) : { stopped: true };
        if (outcome.stopped) {
          counts.stopped = true;
          return;
        }
        if (outcome.error) {
          counts.failed += 1;
          counts.firstError ??= outcome.error;
        } else counts.deleted += 1;
      }
    }
  }

  // Deletes one selected row and counts it on the job: {} for a success, { error } for a failure, { stopped } when the run
  // ended meanwhile.
  async function deleteBulkTarget(target, { live, isGone, job, jobId }) {
    const { mapping, id, key, queryIndex, retained } = target;
    const run = liveRuns.get(job.requestId);
    const countSuccess = () => writeRows(() => void countRow(jobId, 'successcount'));
    run.target = { logical: mapping.logicalName, id };
    try {
      if (retained) await deleteRetainedRow(job, mapping, id);
      else await deleteRow(job, mapping, key);
      // The delete counts its row in its own transaction; this covers one whose table answers without the write hooks.
      if (run.target) await countSuccess();
    } catch (error) {
      if (!live()) return { stopped: true };
      if (!isGone(target)) {
        await recordFailure(jobId, mapping, id, error, queryIndex);
        return { error: `${error?.code ?? 'Error'}: ${error?.message ?? error}` };
      }
      await countSuccess();
    }
    return {};
  }

  /* NOSONAR */ async function runBulkDelete(jobId, submission, tables, span) {
    const token = {};
    const requestId = uuid();
    active.set(jobId, token);
    // A cancel or pause request moves the job to Canceling or Pausing, so the run stops at its next row.
    const live = () => {
      const current = rowOf(store, 'asyncoperation', jobId);
      return (
        active.get(jobId) === token && current?.statecode === STATE.Locked && current.statuscode === STATUS.InProgress
      );
    };
    liveRuns.set(requestId, { jobId, live, target: null });
    let owned;
    try {
      const user = api.principals.byId(submission.callerId);
      if (!user)
        throw new DataError('The user who submitted this bulk delete no longer exists.', 400, 'InvalidRequest');
      await setRow('asyncoperation', jobId, {
        statecode: STATE.Locked,
        statuscode: STATUS.InProgress,
        startedon: stamp(),
        submission: JSON.stringify(submission),
      });
      const job = {
        origin: submission.origin,
        version: submission.version,
        user,
        caller: user,
        identity: identityFor(store, user),
        requestId,
      };
      const targets = await collectTargets(job, submission.querySet);
      const counts = { deleted: 0, failed: 0, stopped: false, firstError: null };
      const rowsEvent = (target) =>
        target?.event('rows', {
          attributes: {
            operation: 'delete',
            targets: targets.length,
            deleted: counts.deleted,
            failed: counts.failed,
            stopped: counts.stopped,
            ...(counts.firstError ? { firstError: counts.firstError } : {}),
          },
        });
      if (span && targets.length)
        await store.traces.wrap(
          {
            kind: 'bulk',
            name: `BulkDelete ${tables.join(', ')}`,
            module: 'dataverse',
            operation: 'delete',
            entity: tables.length === 1 ? tables[0] : null,
            attributes: { message: 'BulkDelete', targets: targets.length, tables },
          },
          async (bulk) => {
            await deleteBulkTargets(targets, live, counts, job, jobId);
            rowsEvent(bulk);
          },
        );
      else {
        await deleteBulkTargets(targets, live, counts, job, jobId);
        rowsEvent(span);
      }
      span?.set({ deleted: counts.deleted, failed: counts.failed });
      // The run that is still active finishes the job: a cancel or pause requested while it ran ends Canceled or Suspended.
      const ended = rowOf(store, 'asyncoperation', jobId);
      if (active.get(jobId) === token && ended?.statecode === STATE.Locked) {
        if (ended.statuscode === PAUSING)
          await setRow('asyncoperation', jobId, { statecode: STATE.Suspended, statuscode: STATUS.Waiting });
        else if (ended.statuscode === CANCELING)
          await setRow('asyncoperation', jobId, {
            statecode: STATE.Completed,
            statuscode: STATUS.Canceled,
            completedon: stamp(),
          });
        else
          await setRow('asyncoperation', jobId, {
            statecode: STATE.Completed,
            statuscode: STATUS.Succeeded,
            completedon: stamp(),
          });
      }
    } catch (error) {
      if (active.get(jobId) === token) {
        await setRow('asyncoperation', jobId, {
          statecode: STATE.Completed,
          statuscode: STATUS.Failed,
          completedon: stamp(),
          message: error.message,
          errorcode: errorNumber(error),
        });
      }
      span?.fail(error);
    } finally {
      // Only the run still active at its end owns the job; a superseded run must not queue a second occurrence.
      owned = active.get(jobId) === token;
      if (owned) active.delete(jobId);
      liveRuns.delete(requestId);
    }
    const done = rowOf(store, 'asyncoperation', jobId);
    // The job span ends with the row's outcome: Canceled is cancelled, Suspended (paused) ok with its status.
    finishBulkDeleteSpan(span, done);
    if (owned && isCompleted(done) && done.statuscode !== STATUS.Canceled && done.recurrencepattern)
      await waitForNextRun(jobId, submission);
  }

  // The job of a pattern goes on after a run, and the run is left behind as a completed job of its own (recorded 2026-12-23,
  // two runs). Without a COUNT the job waits for its next date, counted from the start of the pattern. With a COUNT it stays
  // In Progress without a new date, whatever is written to postponeuntil; the next run then comes on its natural day, which
  // is not recorded. The last run of a COUNT completes the job itself.
  async function waitForNextRun(jobId, submission) {
    const job = rowOf(store, 'asyncoperation', jobId);
    // A job saved by an earlier release keeps its pattern, also one in lower case or with another frequency than daily.
    const rule = parseRecurrence(job.recurrencepattern.toUpperCase());
    const { runs = 1 } = submission;
    if (rule.count !== null && runs >= rule.count) return;
    const start = Date.parse(job.recurrencestarttime ?? stamp());
    const next = nextOccurrence(start, Math.max(start, api.clock()), rule);
    if (!next) return;
    await write(() => {
      leaveRun(jobId);
      const row = rowOf(store, 'asyncoperation', jobId);
      const counted = rule.count !== null;
      Object.assign(row, {
        ...(counted
          ? { statecode: STATE.Locked, statuscode: STATUS.InProgress }
          : { statecode: STATE.Suspended, statuscode: STATUS.Waiting, startedon: null, postponeuntil: next }),
        completedon: null,
        message: null,
        errorcode: null,
        submission: JSON.stringify({ ...submission, runs: runs + 1, ...(counted ? { heldUntil: next } : {}) }),
      });
      const operation = jobOperation(store, jobId);
      if (operation) Object.assign(operation, { successcount: 0, failurecount: 0, nextrun: row.postponeuntil });
      mirrorState(row);
    });
    store.traces?.forget?.(`job:${jobId}`); // the next run does not belong to the request that made the job
    planStart(jobId, waitFor(api.clock(), next), { recurrence: `bulk-delete:${jobId}` });
  }

  // The finished run of a recurring job as rows of its own: the job, its operation with the counts, and its failures.
  function leaveRun(jobId) {
    const { asyncoperation, bulkdeleteoperation, bulkdeletefailure } = store.state.tables;
    const own = { asyncoperationid: uuid() };
    const single = { recurrencepattern: null, recurrencestarttime: null };
    asyncoperation.push({ ...rowOf(store, 'asyncoperation', jobId), ...own, ...single });
    const operation = jobOperation(store, jobId);
    if (!operation) return;
    const moved = { ...own, bulkdeleteoperationid: uuid() };
    bulkdeleteoperation.push({ ...operation, ...moved, isrecurring: false });
    for (const failure of bulkdeletefailure ?? [])
      if (sameGuid(failure.asyncoperationid, jobId)) Object.assign(failure, moved);
  }

  // The times of a BulkDelete request's job. RecurrenceStartTime is the start of the pattern: a StartDateTime still to
  // come, else the submission time.
  const jobTimes = (body, recurrence) => {
    const { postponeuntil, waits } = startTimeOf(body, api.clock());
    if (!recurrence) return { postponeuntil, waits, recurrencepattern: null, recurrencestarttime: null };
    return {
      postponeuntil,
      waits,
      recurrencepattern: body.RecurrencePattern,
      recurrencestarttime: waits ? postponeuntil : stamp(),
    };
  };

  api.registry.register({
    name: 'BulkDelete',
    kind: 'action',
    binding: 'unbound',
    csdl: BULK_DELETE_CSDL,
    async handle(ctx) {
      // prvBulkDelete is held only by System Administrator (dataverse-security.mjs), so it is checked before anything else.
      /* NOSONAR */ if (!(api.principals.privileges(ctx.user).get('prvBulkDelete') > 0))
        throw api.principals.deniedError(ctx.user, 'prvBulkDelete', 'asyncoperation');
      const body = ctx.body;
      if (!body || typeof body !== 'object' || !Array.isArray(body.QuerySet) || body.QuerySet.length === 0) {
        throw invalid('QuerySet is required and must list at least one query.');
      }
      const recurrence = parseBulkDeleteRecurrence(body.RecurrencePattern);
      // ponytail: SendEmailNotification and the recipients are accepted and ignored.
      for (const item of body.QuerySet) {
        queryOf(item); // refuses unsupported keys
        // The refusal's native message and code are not known.
        if (item.DataSource != null && !SOURCES.test(item.DataSource))
          throw invalid(`The QuerySet DataSource '${item.DataSource}' is not supported.`);
        const mapping = store.resolveMapping(item.EntityName);
        api.principals.authorize({ user: ctx.user, entity: mapping.logicalName, operation: 'read', mapping });
        api.principals.authorize({ user: ctx.user, entity: mapping.logicalName, operation: 'delete', mapping });
      }
      const name = typeof body.JobName === 'string' && body.JobName ? body.JobName : 'Bulk Delete';
      const jobId = await enqueue(
        { querySet: body.QuerySet, callerId: ctx.caller.systemuserid, origin: ctx.origin, version: ctx.version },
        { name, ...jobTimes(body, recurrence) },
      );
      return { status: 200, body: { JobId: jobId } };
    },
    // A plug-in's IOrganizationService.Execute(BulkDeleteRequest) (plugin-platform-messages.mjs executeOperationSdkMessage):
    // Learn BulkDeleteRequest. The same checks and job as the action, answered synchronously: the job rows are written in
    // the caller's transaction and the job runs on the scheduler after that commit, as the run-as user (ctx.caller).
    sdk(ctx) {
      const mayBulkDelete = api.principals.privileges(ctx.user).get('prvBulkDelete') > 0;
      if (!mayBulkDelete) throw api.principals.deniedError(ctx.user, 'prvBulkDelete', 'asyncoperation');
      const body = ctx.body ?? {};
      if (!Array.isArray(body.QuerySet) || body.QuerySet.length === 0)
        throw invalid('QuerySet is required and must list at least one query.');
      const recurrence = parseBulkDeleteRecurrence(body.RecurrencePattern);
      const querySet = body.QuerySet.map((query) => {
        const item = sdkQuerySetItem(store, query);
        const mapping = store.resolveMapping(item.EntityName);
        api.principals.authorize({ user: ctx.user, entity: mapping.logicalName, operation: 'read', mapping });
        api.principals.authorize({ user: ctx.user, entity: mapping.logicalName, operation: 'delete', mapping });
        return item;
      });
      const jobId = enqueueInTransaction(
        ctx.sdkWrite,
        { querySet, callerId: ctx.caller.systemuserid, origin: ctx.origin, version: ctx.version },
        {
          name: typeof body.JobName === 'string' && body.JobName ? body.JobName : 'Bulk Delete',
          ...jobTimes(body, recurrence),
        },
      );
      return { status: 200, body: { JobId: jobId } };
    },
  });

  // Cascades run synchronously here, so no cascade job row exists: the answer is an empty job name and id (recorded
  // native operations-functions RetrieveCascade*AsyncJobId).
  const NO_CASCADE_JOB = '00000000-0000-0000-0000-000000000000';
  const requiredGuid = (value, name) => {
    if (value == null || value === '') throw invalid(`${name} is required.`); // Native message text not known.
    return value;
  };
  api.registry.register({
    name: 'RetrieveCascadeAssignAsyncJobId',
    kind: 'function',
    binding: 'unbound',
    csdl: `<ComplexType Name="RetrieveCascadeAssignAsyncJobIdResponse"><Property Name="AsyncJobName" Type="Edm.String" Unicode="false" /><Property Name="AsyncJobId" Type="Edm.Guid" /></ComplexType>
<Function Name="RetrieveCascadeAssignAsyncJobId">
  <Parameter Name="ParentEntityId" Type="Edm.Guid" Nullable="false" />
  <ReturnType Type="mscrm.RetrieveCascadeAssignAsyncJobIdResponse" Nullable="false" />
</Function>`,
    async handle(ctx) {
      requiredGuid(ctx.params?.ParentEntityId, 'ParentEntityId');
      return { status: 200, body: { AsyncJobName: '', AsyncJobId: NO_CASCADE_JOB } };
    },
  });
  api.registry.register({
    name: 'RetrieveCascadeDeleteAsyncJobId',
    kind: 'function',
    binding: 'unbound',
    csdl: `<ComplexType Name="RetrieveCascadeDeleteAsyncJobIdResponse"><Property Name="AsyncJobName" Type="Edm.String" Unicode="false" /><Property Name="AsyncJobId" Type="Edm.Guid" /></ComplexType>
<Function Name="RetrieveCascadeDeleteAsyncJobId">
  <Parameter Name="ParentEntityIds" Type="Collection(Edm.Guid)" Nullable="false" />
  <ReturnType Type="mscrm.RetrieveCascadeDeleteAsyncJobIdResponse" Nullable="false" />
</Function>`,
    async handle(ctx) {
      const ids = ctx.params?.ParentEntityIds;
      if (!Array.isArray(ids)) throw invalid('ParentEntityIds must be a collection of ids.'); // Native message text not known.
      return { status: 200, body: { AsyncJobName: '', AsyncJobId: NO_CASCADE_JOB } };
    },
  });
  // A business event the platform raises when a background operation completes; the docs say not to call it directly.
  // The native direct-call result is not known; the parameters are checked and the call changes nothing.
  // ponytail: no plug-in subscribes to it here, so no event is delivered.
  api.registry.register({
    name: 'OnBackgroundOperationComplete',
    kind: 'action',
    binding: 'unbound',
    csdl: `<Action Name="OnBackgroundOperationComplete">
  <Parameter Name="CallbackUrl" Type="Edm.String" />
  <Parameter Name="BackgroundOperationId" Type="Edm.Guid" Nullable="false" />
  <Parameter Name="PayloadType" Type="Edm.Int32" Nullable="false" />
  <Parameter Name="LocationUrl" Type="Edm.String" Nullable="false" />
  <ReturnType Type="mscrm.OnBackgroundOperationCompleteResponse" Nullable="false" />
</Action>
<ComplexType Name="OnBackgroundOperationCompleteResponse" />`,
    async handle(ctx) {
      const body = typeof ctx.body === 'string' ? JSON.parse(ctx.body || '{}') : (ctx.body ?? {});
      requiredGuid(body.BackgroundOperationId, 'BackgroundOperationId');
      if (!body.LocationUrl) throw invalid('LocationUrl is required.'); // Native message text not known.
      if (!rowOf(store, 'backgroundoperation', body.BackgroundOperationId)) {
        throw new DataError(
          `backgroundoperation With Id = ${body.BackgroundOperationId} Does Not Exist`,
          404,
          'NotFound',
        ); // Native message text not known.
      }
      return { status: 204 };
    },
  });

  // Background operations. A respond-async call is answered 202 once its row exists; the call runs on a later tick under
  // the caller's identity, and its output or error becomes the row's result.
  const monitorOf = (origin, id) => `${origin}/api/backgroundoperation/${id}`;

  // A run that failed is queued again after its backoff while retries remain and no cancel has arrived meanwhile.
  const retryable = (id, patch, attempt) =>
    patch.backgroundoperationstatuscode === STATUS.Failed &&
    attempt < BACKGROUND_RETRY_DELAYS.length &&
    rowOf(store, 'backgroundoperation', id)?.backgroundoperationstatuscode !== CANCELING;

  // The row waits for its retry Locked and In Progress (2/20), with its start time and the retry count raised; the retry is
  // queued on the backoff for this attempt (live cov10-cross 1797697671590 cross.background-operation-failure-monitor.row
  // and .row-later: 2/20, retrycount 1, for each failure mode, 65 s and 5 min after the start).
  async function queueRetry(id, op, call, callback, location, attempt) {
    await setRow('backgroundoperation', id, { retrycount: attempt + 1 });
    queueBackground(id, op, call, callback, location, { delayMs: BACKGROUND_RETRY_DELAYS[attempt], retry: true });
  }
  // A queued run starts on a Ready row, or on a row that waits In Progress for its retry.
  const runnable = (row, retry) =>
    row.backgroundoperationstatecode === STATE.Ready ||
    (retry &&
      row.backgroundoperationstatecode === STATE.Locked &&
      row.backgroundoperationstatuscode === STATUS.InProgress);

  async function runBackground(id, op, call, callback, location, { span = null, retry = false } = {}) {
    const current = rowOf(store, 'backgroundoperation', id);
    if (!current) return;
    let patch = { backgroundoperationstatuscode: STATUS.Canceled };
    if (current.backgroundoperationstatuscode !== CANCELING) {
      if (!runnable(current, retry)) return;
      await setRow('backgroundoperation', id, {
        backgroundoperationstatecode: STATE.Locked,
        backgroundoperationstatuscode: STATUS.InProgress,
        starttime: stamp(),
      });
      // A cancel that arrives while the operation runs does not stop it: Dataverse keeps the started result.
      patch = await invokeOutcome(op, call, decimalOutputs(store, op.name));
      const attempt = current.retrycount ?? 0;
      if (retryable(id, patch, attempt)) {
        await queueRetry(id, op, call, callback, location, attempt);
        return span?.end();
      }
    }
    await setRow('backgroundoperation', id, {
      backgroundoperationstatecode: STATE.Completed,
      endtime: stamp(),
      ...patch,
    });
    // The job span carries the outcome the monitor reports: the output parameters, or the failure.
    if (patch.backgroundoperationstatuscode === STATUS.Succeeded)
      span?.output(() => ({ outputParameters: JSON.parse(patch.outputparameters ?? '[]') }));
    const settle = () => {
      if (patch.backgroundoperationstatuscode === STATUS.Canceled) return span?.end({ status: 'cancelled' });
      if (patch.backgroundoperationstatuscode === STATUS.Failed)
        return span?.end({
          status: 'error',
          error: { code: `0x${(patch.errorcode >>> 0).toString(16)}`, message: patch.errormessage },
        });
      return span?.end();
    };
    if (!callback) return settle();
    // The callback carries the status and any error, never the output: the receiver reads the output from the monitor.
    const done = rowOf(store, 'backgroundoperation', id);
    const body = {
      location,
      backgroundOperationId: id,
      backgroundOperationStateCode: done.backgroundoperationstatecode,
      backgroundOperationStatusCode: done.backgroundoperationstatuscode,
    };
    if (done.errorcode != null)
      Object.assign(body, {
        backgroundOperationErrorCode: done.errorcode,
        backgroundOperationErrorMessage: done.errormessage,
      });
    try {
      await notify(callback, body);
    } catch (error) {
      api.log?.('background operation callback failed', { id, message: error?.message });
    }
    settle();
  }

  // Queues a background operation's run on a later tick, or after delayMs for a retry. A row a reset removed, or one no
  // longer runnable (and not being canceled), runs nothing and opens no job span.
  function queueBackground(id, op, call, callback, location, { delayMs = 0, retry = false } = {}) {
    defer(() => {
      const queued = rowOf(store, 'backgroundoperation', id);
      if (!queued || (queued.backgroundoperationstatuscode !== CANCELING && !runnable(queued, retry)))
        return Promise.resolve();
      return runJob(
        store,
        {
          key: `job:${id}`,
          name: op.name,
          kind: 'background-operation',
          actor: userActor(call.user),
          attributes: { backgroundOperationId: id, message: op.name, callback: callback !== null },
        },
        (span) => runBackground(id, op, call, callback, location, { span, retry }),
      );
    }, delayMs);
  }

  // The router's hook for a registered operation: a respond-async call to a custom API is queued and answered 202; any
  // other call resolves to null and runs as usual.
  api.backgroundOperations = {
    async submit(call, op) {
      if (!call.prefer?.respondAsync || !isCustomApi(op.name)) return null;
      const callback = callbackOf(call.headers?.prefer);
      // Callbacks go only to a loopback address (the shared guard); anything else is refused before the request is queued.
      if (callback !== null && !isLoopbackUrl(callback)) {
        throw invalid('The callback URI must be a loopback address in this simulator.', 'InvalidCallbackUri', {
          innerCode: '0x8009732A',
        }); // Native message text not known.
      }
      const mapping = store.resolveMapping('backgroundoperation');
      api.principals.authorize({ user: call.user, entity: 'backgroundoperation', operation: 'read', mapping });
      api.principals.authorize({ user: call.user, entity: 'backgroundoperation', operation: 'write', mapping });
      // The request is validated before it is queued: a refusal answers now and creates no row.
      op.prepare?.(call);
      const id = uuid();
      const owner = ownerColumns(store, { id: call.caller.systemuserid, logical_name: 'systemuser' });
      const location = monitorOf(call.origin, id);
      await write(() => {
        store.state.tables.backgroundoperation.push({
          backgroundoperationid: id,
          name: op.name,
          displayname: op.name,
          backgroundoperationstatecode: STATE.Ready,
          backgroundoperationstatuscode: STATUS.WaitingForResources,
          inputparameters: keyValues({ ...call.params, ...call.body }),
          runas: call.user.systemuserid,
          retrycount: 0,
          ...owner,
        });
      });
      stageJob(store, `job:${id}`, { kind: 'background-operation', backgroundOperationId: id });
      queueBackground(id, op, call, callback, location);
      const headers = {
        Location: location,
        'x-ms-dyn-backgroundoperationid': id,
        'Preference-Applied': callback === null ? 'respond-async' : 'callback',
      };
      return callback === null
        ? {
            status: 202,
            // The operation answers for the service, without the Web API's own headers (live gaps headers.prefer-respond-async).
            headers: {
              ...headers,
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'private',
              Expires: null,
              'OData-Version': null,
              'X-Content-Type-Options': null,
            },
          }
        : { status: 202, headers, body: { backgroundOperationId: id, location } };
    },
  };

  // The status monitor sits outside /api/data, so the router passes the caller it resolved from the bearer token (c.caller).
  async function statusMonitor(c) {
    if (!c.caller) throw new DataError('Authentication is required.', 401, 'Unauthorized');
    // The verb as sent: HEAD reaches the extension routes as GET (live cov9-cross cross.background-status-monitor-get.head).
    const verb = c.req?.method ?? c.method;
    if (verb !== 'GET' && verb !== 'DELETE') return methodNotAllowed(verb);
    const id = MONITOR.exec(c.url.pathname)[1];
    if (!GUID.test(id)) return monitorAnswer(400, JSON.stringify({ Message: INVALID }));
    const mapping = store.resolveMapping('backgroundoperation');
    const operation = c.method === 'DELETE' ? 'write' : 'read';
    api.principals.authorize({ user: c.caller, entity: 'backgroundoperation', operation, mapping });
    const row = rowOf(store, 'backgroundoperation', id);
    if (!row) return monitorMessage(404, NO_OPERATION);
    // The operation's own row decides, as a record read or write of the row does (owner or sufficient access level).
    api.principals.authorize({ user: c.caller, entity: 'backgroundoperation', operation, mapping, row });
    if (c.method === 'DELETE') {
      if (row.backgroundoperationstatecode === STATE.Completed) return monitorMessage(409, TERMINAL_CANCEL);
      await setRow('backgroundoperation', id, CANCEL_PATCH);
      return monitorAnswer(
        200,
        monitorText({
          backgroundOperationStateCode: CANCEL_PATCH.backgroundoperationstatecode,
          backgroundOperationStatusCode: CANCEL_PATCH.backgroundoperationstatuscode,
        }),
      );
    }
    // The output parameters come first, then the state and status (live cov9-cross cross.background-status-monitor-get).
    const outputs =
      row.backgroundoperationstatuscode === STATUS.Succeeded && row.outputparameters
        ? Object.fromEntries(JSON.parse(row.outputparameters).map((param) => [param.Key, param.Value]))
        : {};
    const body = {
      ...outputs,
      backgroundOperationStateCode: row.backgroundoperationstatecode,
      backgroundOperationStatusCode: row.backgroundoperationstatuscode,
    };
    if (row.errorcode != null)
      Object.assign(body, {
        backgroundOperationErrorCode: row.errorcode,
        backgroundOperationErrorMessage: row.errormessage,
      });
    const decimals = decimalOutputs(store, row.name);
    // An operation still queued or running tells the poller when to ask again (live cov9-cross 1797673239750
    // cross.background-status-monitor-get.early at 0/0 and cross.background-status-monitor-delete.fresh.after at 2/20).
    const pending = row.backgroundoperationstatecode === STATE.Completed ? {} : { 'Retry-After': MONITOR_RETRY_AFTER };
    return monitorAnswer(200, monitorText(body, decimals), pending);
  }
  // Every method reaches the monitor, which answers the ones it does not serve itself.
  api.addRoute((pathname) => MONITOR.test(pathname), statusMonitor);

  function checkAsyncSystemWrite(existing, operation, data) {
    if (operation === 'create') throw invalid('System jobs are created by their actions, not through the Web API.'); // Native message and status not known.
    if (operation !== 'update') return;
    const before = Number(existing?.statecode);
    const running = active.has(existing.asyncoperationid);
    const held = running ? null : heldUntil(existing);
    // A job that its COUNT holds In Progress is canceled as a running one, and stays at Canceling (recorded 2026-12-23, twice).
    checkJobUpdate(data, existing, running || held !== null);
    if (held !== null && data.statuscode === PAUSING) pauseHeldJob(data, existing, held);
    keepOrder(data, existing);
    // Resume: a system job starts again on the next tick, if the write survives (a rollback leaves it Suspended and its start
    // does nothing); a bulk delete is planned once the write committed (afterWrite).
    if (before === STATE.Suspended && Number(data.statecode) === STATE.Ready) {
      // The resuming request stages the run (its trace shows the job it restarted).
      if (existing.submission) {
        stageJob(store, `job:${existing.asyncoperationid}`, {
          kind: 'bulk-delete',
          asyncOperationId: existing.asyncoperationid,
          resumed: true,
        });
      } else if (systemStarts.has(existing.asyncoperationid)) defer(systemStarts.get(existing.asyncoperationid));
    }
  }

  function checkSystemBeforeWrite(c, mapping, operation, data, existing) {
    // A row of a bulk delete run is refused once that run is no longer live (a reset, a cancel or a newer run), even if it
    // was queued before the change: the reseeded row with the same id is not deleted by the stale run.
    if (operation === 'delete') {
      const run = liveRuns.get(c.requestId);
      if (run && !run.live()) throw invalid('The bulk delete run stopped before this row was deleted.');
      if (mapping.logicalName === 'asyncoperation') checkJobDelete(existing);
      return;
    }
    const logical = mapping.logicalName;
    if (logical === 'bulkdeleteoperation' || logical === 'bulkdeletefailure') {
      checkBulkSystemWrite(operation);
      return;
    }
    if (logical === 'backgroundoperation') {
      checkBackgroundSystemWrite(operation, data, existing);
      return;
    }
    if (logical !== 'asyncoperation') return;
    checkAsyncSystemWrite(existing, operation, data);
  }

  // Rules for the system tables. Jobs and background operations are created by their actions only; the operation and
  // failure rows are read-only; a background operation can be changed only to cancel it.
  api.recordHooks.add('beforeWrite', (c, mapping, { operation, data, existing }) =>
    checkSystemBeforeWrite(c, mapping, operation, data, existing),
  );
  // A Web API write of an asyncoperation row (a cancel that completes a job before its tick) settles its waiters and drops the
  // start task of a job it completed. Inside a transaction both wait for the commit of its outermost transaction.
  // The row a bulk delete run deletes is counted in the transaction of its delete: the count and the row agree after a crash.
  api.recordHooks.add('afterWrite', (c, mapping, { operation, id }) => {
    const run = operation === 'delete' ? liveRuns.get(c.requestId) : null;
    if (run?.target?.logical === mapping.logicalName && sameGuid(run.target.id, id)) {
      countRow(run.jobId, 'successcount');
      run.target = null;
    }
    if (mapping.logicalName !== 'asyncoperation') return;
    // A cancel, pause or resume of a bulk delete job shows on its operation row too.
    const row = rowOf(store, 'asyncoperation', id);
    if (row?.submission) mirrorState(row);
    // A resumed job, or one whose time was moved, starts at the time its row has now.
    if (row?.submission && operation === 'update' && (row.statecode === STATE.Ready || awaitsStart(row)))
      afterCommit(store, () => planStart(row.asyncoperationid, waitFor(api.clock(), dueTime(row))));
    settleAfterCommit(store);
    afterCommit(store, () => forgetIfDone(id));
  });

  // A restart. A bulk delete still Ready or Locked runs again, since its submission is on its row; one that waits for its
  // StartDateTime is queued for it again. A system job that keeps its work on its row (savedwork) runs again too. Another one
  // still Ready or Locked is failed: its work is not kept, so it cannot run again. A background operation still in flight is
  // failed for the same reason: its request was not kept. ponytail: no re-run of background work.
  const resumed = [];
  await write(() => {
    for (const row of store.state.tables.asyncoperation) {
      if (recoverAsyncOperation(row, stamp) || awaitsStart(row)) resumed.push(row.asyncoperationid);
      if (row.submission) mirrorState(row);
      if (row.savedwork && row.statecode !== STATE.Completed) keepSavedStart(row);
    }
    for (const row of store.state.tables.backgroundoperation) failInterruptedBackgroundOperation(row, stamp);
  });
  // An organization starts them after its composition is committed (dataverse-organization.mjs resume).
  const startSaved = () => {
    for (const id of resumed)
      if (systemStarts.has(id)) defer(systemStarts.get(id));
      else planStart(id);
  };
  if (api.savedWork) api.savedWork.push(startSaved);
  else startSaved();
}

/** Router hook: resolves to the 202 for a respond-async call to a custom API, or null when the operation runs as usual. */
export const runInBackground = (api, call, op) => api.backgroundOperations?.submit(call, op) ?? null;

/** Capability record for the capability registry; dataverse-extensions.mjs adds the operations install registered. */
export function describe() {
  return {
    name: 'dataverse-async',
    version: 1,
    kind: 'dataverse-extension',
    level: 'behaviour',
    reason:
      'BulkDelete system jobs and background operations run on the local scheduler; a bulk delete recurs by days only, as online.',
    operations: [
      {
        name: 'RetrieveCascadeAssignAsyncJobId',
        level: 'contract',
        reason: 'Cascades run synchronously here, so the answer is the empty id.',
      },
      {
        name: 'RetrieveCascadeDeleteAsyncJobId',
        level: 'contract',
        reason: 'Cascades run synchronously here, so the answer is the empty id.',
      },
      {
        name: 'OnBackgroundOperationComplete',
        level: 'contract',
        reason: 'Parameters are checked and the call changes nothing; no event is delivered.',
      },
    ],
    requires: [],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  };
}
