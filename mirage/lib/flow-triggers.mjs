import {
  inspectFlowTrigger,
  runTrackedFlow,
  triggerPrincipal,
  flowDefinitionHash,
  RECURRENCE_FREQUENCIES,
  zoneParts,
  zonedInstant,
} from './flow-runtime.mjs';
import { flowRunsOf } from './flow-runs.mjs';
import { dataverseConnectorRow } from './connector-runtime.mjs';
import { isColumn, triggerFilter, unknownFilterNames } from './flow-filter-rows.mjs';
import { authorizeGrant, validateServiceProfile } from './local-organization-service.mjs';
import { committedJobs, detached, jobOrigin, jobParent, liveJob, stageCommittedJobs } from './committed-work.mjs';
import { systemIds, storeScheduler } from './runtime-clock.mjs';
import { registerPackExport } from './pack-exports.mjs';
import { customMessageRows } from './custom-process-actions.mjs';
import { createRequestContext, runWithRequest } from './request-context.mjs';
import { cloneStateData } from './state-clone.mjs';
import { untrackedMember } from './state-tracking.mjs';
import { DataError } from './data-error.mjs';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
const definitionOf = (workflow) => workflow?.definition?.properties?.definition ?? workflow?.definition?.definition;
const flowItems = (items) =>
  items().filter((i) => i.kind === 'cloud-flow' && i.contract?.trigger?.kind === 'dataverse');
const hostedRunners = new WeakMap();
// A job run reaches the state only through the store while it runs: its rollback backup copies what it reached.
const TRACKED = { tracked: true, cloneResult: false };
/**
 * The commits of one durable job. The start of its run takes the job's row away and records the run in one commit, so others
 * see the run and can cancel it, and a run that fails is not started a second time.
 */
function jobCommits(store, id) {
  let taken = false,
    unsaved = false;
  const ready = () => {
    const { rows, index } = liveJob(store, id);
    return rows[index]?.statecode === 0 ? { rows, index } : null;
  };
  const take = () => {
    const job = ready();
    if (job) store.removeRow('asyncoperation', job.rows, job.index);
    return Boolean(job);
  };
  return {
    /** fn's answer, or null when the job no longer waits to run. */
    read: (fn) => store.transact(() => (ready() ? fn() : null), { ...TRACKED, skipSaveIfUnchanged: true }),
    async begin(fn) {
      let refused = false;
      try {
        const answer = await store.transact(async () => {
          try {
            if (!take()) throw new DataError('The job of this flow run was cancelled.', 409, 'FlowRunCancelled');
            return await fn();
          } catch (error) {
            refused = true;
            throw error;
          }
        }, TRACKED);
        taken = true;
        return answer;
      } catch (error) {
        // The commit failed: the job is still Ready and runs again.
        unsaved = !refused;
        throw error;
      }
    },
    unsaved: () => unsaved,
    /** Takes the row of a job away whose run did not start. */
    end: () => (taken || unsaved ? null : store.transact(take, TRACKED)),
  };
}
// Tracing (docs/design/tracing.md): a flow job's span is parented explicitly by the span that staged it (remembered by the
// trace store for the job id: committed-work.mjs jobParent), never by the scheduler's inherited context. Without it the job
// is the root of a new trace; the committing request's correlation stays an attribute.
function jobSpan(store, name, parent, attributes = {}) {
  const traces = store.traces;
  if (!traces?.enabled) return null;
  const traceId = parent?.traceId ?? null,
    parentSpanId = parent?.spanId ?? null;
  return traces.start({
    kind: 'job',
    name,
    module: 'jobs',
    operation: 'run',
    async: true,
    traceId,
    parentSpanId,
    origin: jobOrigin(traces, parentSpanId),
    links: parentSpanId ? [{ traceId, spanId: parentSpanId, relation: 'staged-by' }] : [],
    attributes,
  });
}
// The id of a committed event's row (its table's id column), or null.
function rowIdOf(store, event) {
  try {
    const value = event.row?.[store.resolveMapping(event.entity).idColumn];
    return value == null ? null : String(value);
  } catch {
    return null;
  }
}
// A flow job span names its process (D-R3-24, amended): the flow display name alone (trees print "<kind> <name>"), with
// processType cloud-flow, processId and processName.
function nameFlowJob(job, processId, name) {
  job?.set({ processType: 'cloud-flow', processId, processName: name ?? null });
  if (name) job?.setName(name);
}
const within = (store, span, fn) => (span ? store.traces.run(span, fn) : fn());
/** The trigger runner of this DataStore's organization (its trigger hosts), or null. */
export const flowTriggersOf = (store) => (store && hostedRunners.get(store)) ?? null;
// The next occurrence of a recurrence after now: from startTime (or the time it was armed) in whole intervals. Missed
// occurrences are not back-filled. Without startTime the first occurrence is one interval after arming, although a newly
// saved flow natively runs at once; Month follows the calendar path in every zone, but a simple Month recurrence not yet
// started is its start.
export function nextOccurrence({ frequency, interval, start, zone = 'UTC', schedule = null }, now, armedAt = now) {
  if (!schedule && frequency === 'Month' && (start ?? armedAt) > now) return start ?? armedAt;
  if (schedule || frequency === 'Month' || (zone !== 'UTC' && ['Day', 'Week'].includes(frequency)))
    return calendarOccurrence({ frequency, interval, start, zone, schedule }, now, armedAt);
  const anchor = start ?? armedAt,
    step = RECURRENCE_FREQUENCIES[frequency];
  if (anchor > now) return anchor;
  return anchor + (Math.floor((now - anchor) / (step * interval)) + 1) * step * interval;
}
// A Day/Week/Month recurrence with a schedule or a time zone, on wall-clock days in that zone: the first scheduled time after now,
// no sooner than startTime. Unset hours, minutes, week day and month day come from startTime (or the arming time), as documented
// (concepts-schedule-automated-recurring-tasks-workflows#start-time; Day/Week examples, monthDays -1 the last day).
// Guesses: Week intervals counted in Monday-based weeks from the anchor's week, seconds 0 with a schedule, a monthDay past
// the month's end skipping that month.
function calendarOccurrence({ frequency, interval, start, zone, schedule }, now, armedAt) {
  const s = schedule ?? {},
    anchor = start ?? armedAt,
    a = zoneParts(anchor, zone),
    dayOf = (ms) => Math.floor(ms / 86400000),
    week = (day) => Math.floor((day + 3) / 7);
  const anchorDay = dayOf(Date.UTC(a.year, a.month, a.day)),
    from = zoneParts(Math.max(anchor, now), zone),
    first = dayOf(Date.UTC(from.year, from.month, from.day));
  const hours = s.hours ?? [a.hour],
    minutes = s.minutes ?? [a.minute],
    second = schedule ? 0 : a.second;
  // ponytail: a day-by-day scan bounded to 17 years (the documented maximum Month interval is 16); a closed form is the upgrade if it shows in profiles.
  for (let day = first; day < first + 6210; day++) {
    const date = new Date(day * 86400000),
      y = date.getUTCFullYear(),
      m = date.getUTCMonth(),
      d = date.getUTCDate();
    if (
      !scheduledDayDue({
        frequency,
        interval,
        day,
        anchorDay,
        anchor: a,
        schedule: s,
        date,
        year: y,
        month: m,
        dateOfMonth: d,
        week,
      })
    )
      continue;
    const at = scheduledTimeOnDay({ hours, minutes, second, zone, now, anchor, year: y, month: m, day: d });
    if (at !== null) return at;
  }
  return null;
}
function scheduledDayDue({
  frequency,
  interval,
  day,
  anchorDay,
  anchor,
  schedule,
  date,
  year,
  month,
  dateOfMonth,
  week,
}) {
  if (frequency === 'Day') return (day - anchorDay) % interval === 0;
  if (frequency === 'Week')
    return (
      (week(day) - week(anchorDay)) % interval === 0 &&
      (schedule.weekDays ?? [new Date(anchorDay * 86400000).getUTCDay()]).includes(date.getUTCDay())
    );
  return (
    (year * 12 + month - (anchor.year * 12 + anchor.month)) % interval === 0 &&
    (schedule.monthDays ?? [anchor.day]).some(
      (n) => n === dateOfMonth || (n === -1 && dateOfMonth === new Date(Date.UTC(year, month + 1, 0)).getUTCDate()),
    )
  );
}
function scheduledTimeOnDay({ hours, minutes, second, zone, now, anchor, year, month, day }) {
  for (const hour of hours)
    for (const minute of minutes) {
      const at = zonedInstant({ year, month, day, hour, minute, second }, zone);
      if (at > now && at >= anchor) return at;
    }
  return null;
}
/** Pack export flowTriggers: { [connectorId]: { [operationId]: { subscribe(ctx), unsubscribe?(ctx), poll?(ctx) } } } (contract). */
registerPackExport('flowTriggers', {
  check(value, packId) {
    const bad = (message) => {
      throw new Error(`Data pack ${packId}: ${message}`);
    };
    if (!value || typeof value !== 'object' || Array.isArray(value))
      bad('flowTriggers must map connector ids to { operationId: { subscribe, unsubscribe?, poll? } }');
    for (const [connectorId, ops] of Object.entries(value)) {
      if (!/^[\w.-]{1,250}$/.test(connectorId) || !ops || typeof ops !== 'object' || Array.isArray(ops))
        bad(`flowTriggers.${connectorId} must map operation ids to trigger hosts`);
      for (const [operationId, entry] of Object.entries(ops))
        if (
          !operationId.trim() ||
          !entry ||
          typeof entry !== 'object' ||
          typeof entry.subscribe !== 'function' ||
          (entry.unsubscribe !== undefined && typeof entry.unsubscribe !== 'function') ||
          (entry.poll !== undefined && typeof entry.poll !== 'function')
        )
          bad(
            `flowTriggers.${connectorId}.${operationId} needs subscribe(ctx) and optional unsubscribe(ctx), poll(ctx) functions`,
          );
    }
  },
});
function stageActionEvent(event, { hosts, same, cataloged, note, entries, store, stagingOf }) {
  for (const host of hosts.values())
    if (host.kind === 'dataverse-action' && same(event.message, host.message) && same(event.table, host.table)) {
      if (!cataloged(host, event.message)) {
        note('FLOW_TRIGGER_NOT_CATALOGED', {
          operationKey: host.key,
          message: 'The action is not assigned to the trigger catalog and category (catalog, catalogassignment rows).',
        });
        continue;
      }
      entries.push({
        id: (store.ids ?? systemIds).uuid(),
        kind: 'flow-action',
        columns: { name: host.key, correlationid: event.correlationId ?? null },
        key: host.key,
        input: { InputParameters: event.inputs ?? {}, OutputParameters: event.outputs ?? {} },
        staging: stagingOf(event),
        event: {},
      });
    }
}
function skipConfiguredFlow(item, workflow, note) {
  if (item.mode === 'disabled') {
    note('FLOW_TRIGGER_DISABLED', { operationKey: item.key });
    return true;
  }
  if (item.mode === 'placeholder') {
    note('FLOW_TRIGGER_PLACEHOLDER', {
      operationKey: item.key,
      message: 'Source trigger has no enabled local execution choice.',
    });
    return true;
  }
  if (item.mode === 'mock') {
    note('FLOW_TRIGGER_MOCK', {
      operationKey: item.key,
      status: item.configuration?.status ?? 200,
      sourceActivation: workflow.active ?? null,
      message: 'Explicit local mock; original trigger logic and backend connection were not executed.',
    });
    return true;
  }
  return false;
}
// The operations that each change type of a row trigger names.
const CHANGE_TYPES = {
  1: ['create'],
  2: ['delete'],
  3: ['update'],
  4: ['create', 'update'],
  5: ['create', 'delete'],
  6: ['update', 'delete'],
  7: ['create', 'update', 'delete'],
};
/**
 * The flows with a row trigger: `all` in the order of the catalogue, and `tables`, by the table name that the trigger states,
 * with the flows of each operation in `operations`. Both hold { item, at }, `at` being the place in the catalogue. They are built
 * again when `items()` or `workflows()` answers another object, which both hosts do after every change of a flow, its
 * activation or its mode.
 */
function rowTriggerIndex(items, workflows) {
  let built = null;
  return () => {
    const catalogue = items(),
      definitions = workflows();
    if (built?.catalogue === catalogue && built.definitions === definitions) return built;
    const all = flowItems(() => catalogue).map((item, at) => ({ item, at })),
      tables = new Map();
    for (const entry of all) {
      const { table, message } = inspectFlowTrigger(definitionOf(definitions.get(entry.item.processId)));
      const named = tables.get(table) ?? { all: [], operations: new Map() };
      tables.set(table, named);
      named.all.push(entry);
      for (const operation of CHANGE_TYPES[message] ?? [])
        if (named.operations.has(operation)) named.operations.get(operation).push(entry);
        else named.operations.set(operation, [entry]);
    }
    built = { catalogue, definitions, all, tables };
    return built;
  };
}
/** The logical name of the table that a trigger names, or null for an unknown one. */
function triggerTable(store, table) {
  const { mappings } = store.state;
  const mapping = Object.hasOwn(mappings, table) ? untrackedMember(mappings, table) : null;
  if (mapping) return mapping.logicalName ?? table;
  try {
    return store.resolveMapping(table, { readOnly: true }).logicalName;
  } catch {
    return null;
  }
}
/**
 * Answers the flows that one event of a commit can start, in the order of the catalogue. The names of the tables are read
 * once per commit, because nothing announces a change of a mapping. A flow whose table is unknown is asked about every event,
 * which reports it.
 */
function rowTriggerSelection(index, store) {
  const named = Map.groupBy(index.tables, ([table]) => triggerTable(store, table)),
    selected = new Map();
  return ({ entity, operation }) => {
    const key = `${operation} ${entity}`;
    if (!selected.has(key))
      selected.set(
        key,
        [
          ...(named.get(null) ?? []).flatMap(([, flows]) => flows.all),
          ...(named.get(entity) ?? []).flatMap(([, flows]) => flows.operations.get(operation) ?? []),
        ].sort((a, b) => a.at - b.at),
      );
    return selected.get(key);
  };
}
const TRIGGER_MAPPING_FAILED = Symbol('flow-trigger.mapping-failed');
// The mapping of the table of a trigger, or null for a table that the schema does not have.
function triggerMapping(trigger, store) {
  try {
    // A table that is only looked at is not taken by the transaction.
    return store.resolveMapping(trigger.table, { readOnly: true });
  } catch {
    return null;
  }
}
function resolveTriggerMapping(item, trigger, store, note) {
  const mapping = triggerMapping(trigger, store);
  if (mapping) return mapping;
  note('FLOW_TRIGGER_UNSUPPORTED', {
    operationKey: item.key,
    message: 'The source trigger table cannot be bound to the imported schema.',
  });
  return TRIGGER_MAPPING_FAILED;
}
// How often the runs of row triggers may start each other in a row: a local safeguard against an endless loop. A hosted flow
// started itself 13 times in a row without an end (recorded 2026-12-24, two runs); its own limit is not recorded. The cost grows
// with each run alone, so 32 runs end an endless loop within seconds.
const TRIGGER_CHAIN_DEPTH = 32;
function flowTriggerLimitExceeded(chain, runs, limits) {
  return (
    chain.depth >= Math.min(limits.maxDepth ?? TRIGGER_CHAIN_DEPTH, TRIGGER_CHAIN_DEPTH) ||
    runs > Math.min(limits.maxChainRuns ?? 100, 1000)
  );
}
// Findings about the definition of a flow, reported once per flow.
const DEFINITION_FINDINGS = new Set(['FLOW_TRIGGER_SUBSCRIPTION_FAILED', 'FLOW_TRIGGER_FILTER_IGNORED']);
const LOOKUP_TYPES = new Set(['lookup', 'customer', 'owner']);
// The logical name of a lookup that a select column names as _<lookup>_value, or null.
function lookupOfValueName(store, entity, column) {
  const name = /^_(\w+)_value$/.exec(column)?.[1],
    field = name ? store.fieldDefinition(entity, name) : null;
  return LOOKUP_TYPES.has(String(field?.dataverseType ?? field?.type ?? '').toLowerCase()) ? name : null;
}
// Why the subscription of a flow fails, or null: the flow turns on and never runs. Recorded 2026-12-24, two runs each, for added
// rows only with select columns and for modified rows with a lookup named _<lookup>_value, and 2027-01-01, two runs each, for
// added, modified and deleted rows with a select column (in its exact letter case) or a filter column that the table does not have
// and with filter rows that follow a relationship, for deleted rows with either missing column, and for added or deleted rows with a
// missing select column. The other change types that include modified rows follow in select columns, and the other change types in
// filter rows. "Deleted" and "added or deleted" with a select column that the table has are not recorded and run here.
function subscriptionFault(trigger, mapping, store) {
  const fault = selectColumnsFault(trigger, mapping, store) ?? filterRowsFault(trigger, mapping, store);
  if (!fault) return null;
  const { message, advice, missing } = fault;
  return {
    finding: {
      error: { code: '0x80040203', message },
      message: `Power Automate turns this flow on but never runs it, because its trigger cannot subscribe: "${message}". ${advice}`,
    },
    // The names that the schema does not have: { columns } or { filterNames }.
    missing,
  };
}
function selectColumnsFault(trigger, mapping, store) {
  if (!trigger.selectColumns.length) return null;
  const absent = trigger.selectColumns.filter((column) => !isColumn(mapping, column, { store }));
  const updates = CHANGE_TYPES[trigger.message].includes('update');
  if (!updates && trigger.message !== 1 && !absent.length) return null;
  if (!updates)
    return {
      message: 'To use FilteringAttributes, your trigger must include an Update event',
      advice: 'Remove the select columns, or choose a change type that includes modified rows.',
      ...(trigger.message === 1 ? {} : { missing: { columns: absent } }),
    };
  const wrong = trigger.selectColumns.filter(
    (column) => /^_\w+_value$/.test(column) || column !== column.toLowerCase() || absent.includes(column),
  );
  if (!wrong.length) return null;
  const lookups = wrong.map((column) => lookupOfValueName(store, trigger.table, column)).filter(Boolean);
  const spelled = wrong.some((column) => column !== column.toLowerCase() && !absent.includes(column));
  return {
    message: `The following filtering attributes are not valid in entity ${trigger.table}: ${wrong.join(', ')}`,
    advice: lookups.length
      ? `Name the lookup by its logical name in the select columns: ${lookups.join(', ')}.`
      : 'Name columns of the table in the select columns, in their exact letter case.',
    ...(lookups.length || spelled ? {} : { missing: { columns: wrong } }),
  };
}
// Filter rows have no effect on deleted rows, but their names count for the subscription.
const filtersRows = (trigger) =>
  Boolean(trigger.filter) && CHANGE_TYPES[trigger.message].some((operation) => operation !== 'delete');
function filterRowsFault(trigger, mapping, store) {
  if (!trigger.filter) return null;
  let names;
  try {
    names = unknownFilterNames(trigger, store, mapping);
  } catch {
    return null; // Filter rows that cannot be read have their own failure.
  }
  if (!names.length) return null;
  return {
    message: `Exception parsing ${trigger.filter} submitted for attribute filterexpression of callback registration. Target entity: ${trigger.table}. Exception: Microsoft.OData.ODataException: Could not find a property named '${names[0].name}' on type 'CallbackRegistration.${trigger.table}'.`,
    advice: 'Name columns of the table in the filter rows.',
    ...(names.some(({ exists }) => exists)
      ? {}
      : { missing: { filterNames: [...new Set(names.map(({ name }) => name))] } }),
  };
}
// { _<lookup>_type, _statecode_label, _statuscode_label } of a trigger body: the entity set of each lookup in it and the labels
// of its connector row.
function triggerRowExtras(store, row, body) {
  const extras = {};
  for (const name of Object.keys(body)) {
    const table = body[name + '@Microsoft.Dynamics.CRM.lookuplogicalname'],
      set = table ? entitySetOf(store, table) : null;
    if (set) extras[name.replace(/_value$/, '_type')] = set;
  }
  for (const name of ['statecode', 'statuscode']) {
    const label = row[name + '@OData.Community.Display.V1.FormattedValue'];
    if (label != null) extras[`_${name}_label`] = label;
  }
  return extras;
}
function entitySetOf(store, table) {
  try {
    return store.resolveMapping(table).entitySet ?? null;
  } catch {
    return null;
  }
}
// The row that a trigger reads: what synchronous steps wrote after the write is in it, yet modifiedby names the user of the
// write, also when a step updated the row as SYSTEM (recorded 2027-01-01, two runs).
function triggerRow({ row, rowAfterSteps }) {
  if (!rowAfterSteps) return row;
  return { ...rowAfterSteps, ...(row.modifiedby === undefined ? {} : { modifiedby: row.modifiedby }) };
}
// Columns that the recorded bodies do not have; RowVersion stands for versionnumber.
const UNTRIGGERED = new Set(['versionnumber', 'timezoneruleversionnumber', '_owninguser_value']);
const inTriggerBody = ([key, value]) => {
  const [column, annotation] = key.split('@');
  return (
    value != null &&
    column !== '' &&
    !UNTRIGGERED.has(column) &&
    (annotation === undefined || annotation === 'Microsoft.Dynamics.CRM.lookuplogicalname')
  );
};
/**
 * The body of a row trigger (recorded 2026-12-24 and 2027-01-01, two runs each): of an added or modified row its column values
 * without the empty ones, the table of each lookup and no other annotation, of a deleted row only its id. RunAsSystemUserId is the flow owner, the documented default of "Run as".
 */
function triggerBody(store, event, mapping, userId) {
  const id = event.row[mapping.idColumn],
    facts = {
      ItemInternalId: id,
      SdkMessage: { create: 'Create', update: 'Update', delete: 'Delete' }[event.operation],
      RunAsSystemUserId: userId,
    };
  if (event.operation === 'delete') return { [mapping.idColumn]: id, ...facts };
  const row = dataverseConnectorRow(store, event.entity, cloneStateData(event.row)),
    body = Object.fromEntries(Object.entries(row).filter(inTriggerBody));
  return {
    ...body,
    ...triggerRowExtras(store, row, body),
    ...facts,
    ...(row.versionnumber == null ? {} : { RowVersion: String(row.versionnumber) }),
  };
}
function checkTriggerActivation(item, workflow, record) {
  if (workflow.active === true) return;
  if (item.configuration?.activation !== 'local-enabled')
    throw new Error(
      'The imported workflow activation state is not Activated. Choose explicit local activation to exercise this source.',
    );
  record('FLOW_TRIGGER_ACTIVATION_OVERRIDE', {
    operationKey: item.key,
    sourceActivation: workflow.active ?? null,
    sourceFile: workflow.file,
    message: 'The local configuration activates this flow; exported activation remains unchanged.',
  });
}
// An update that writes a select column starts the flow. A lookup counts by its logical name, also when it is cleared or bound to
// the same row again (recorded 2026-12-24, two runs); a customer or owner column follows it here (not recorded).
const triggerSelectColumnsMatch = (trigger, event) =>
  trigger.selectColumns.some((name) => event.submittedAttributes.includes(name));
/**
 * Why a supported row trigger starts no run, whatever row is written, as the trigger host finds it out at the first event:
 * { table } for a table, { columns } for select columns and { filterNames } for what filter rows name that the schema does not
 * have, { error } for another subscription that fails and filter rows that cannot be read. A trigger that starts has none of them.
 */
export function rowTriggerFaults(trigger, store, userId = null) {
  const mapping = triggerMapping(trigger, store);
  if (!mapping) return { table: trigger.table };
  const fault = subscriptionFault(trigger, mapping, store);
  if (fault) return fault.missing ?? { error: fault.finding.message };
  if (!filtersRows(trigger)) return {};
  try {
    triggerFilter(trigger, store, userId, mapping);
    return {};
  } catch (error) {
    return { error: `The filter rows of the trigger cannot be read: ${error.message}` };
  }
}
function registeredFlowItem(items, key) {
  const item = flowItems(items).find((candidate) => candidate.key === key);
  if (!item) throw new Error('The flow trigger registration is no longer available.');
  return item;
}
function requireSupportedTrigger(trigger) {
  if (!trigger.supported) throw new Error(trigger.errors.join(' '));
}
function triggerServiceProfile(item, definition, connectionReferences, identities, connectors) {
  const profile = identities().get(item.processId) ?? triggerPrincipal(connectors, definition, connectionReferences);
  validateServiceProfile(profile);
  return profile;
}
function requireTriggerReadGrant(store, profile, event) {
  if (profile.dataverseSecurity) return authorizeGrant(store, profile, event.entity, 'read', event.row);
  const grants = profile.grants.filter((grant) => grant.entity === event.entity && grant.operations.includes('read'));
  if (!grants.some((grant) => !grant.predicate || grant.predicate(cloneStateData(event.row), 'read') === true))
    throw new Error('Trigger backend profile has no matching read grant for the committed source row.');
}
function requireExportedFlowMode(item) {
  if (item.mode !== 'exported')
    throw new Error('Automatic Dataverse triggers support imported definitions, explicit mock or disabled mode.');
}
function recordFlowTriggerAnswer({ answer, workflow, item, event, chain, correlationId, skipped, record, flowFacts }) {
  if (answer.status === 'Skipped') skipped(answer.reason ?? 'Skipped');
  record(answer.status === 'Skipped' ? 'FLOW_TRIGGER_SKIPPED' : 'FLOW_TRIGGER_COMPLETED', {
    ...flowFacts(workflow, item, event.entity, answer.status),
    operationKey: item.key,
    chainId: chain.id,
    correlationId,
    status: answer.status,
    ...(answer.runId ? { runId: answer.runId } : {}),
    sourceFile: item.sourceFile,
    payloadScope: 'Local committed row snapshot; native payload parity requires separate capture',
  });
}
function stageFlowItem(event, item, context) {
  const { workflows, store, note, limits, counts, chainRuns, own, entries } = context;
  if (context.isAfterStopBoundary(event)) {
    note('FLOW_TRIGGER_STOPPED', {
      operationKey: item.key,
      message: 'A new committed root event arrived after the stop boundary.',
    });
    return;
  }
  const workflow = workflows().get(item.processId),
    definition = definitionOf(workflow),
    trigger = inspectFlowTrigger(definition),
    mapping = resolveTriggerMapping(item, trigger, store, note);
  if (mapping === TRIGGER_MAPPING_FAILED) return;
  if (mapping.logicalName !== event.entity || !CHANGE_TYPES[trigger.message]?.includes(event.operation)) return;
  if (skipConfiguredFlow(item, workflow, note)) return;
  // Each flow is judged once per commit.
  if (!context.faults.has(item.key)) context.faults.set(item.key, subscriptionFault(trigger, mapping, store));
  const fault = context.faults.get(item.key);
  if (fault) {
    note('FLOW_TRIGGER_SUBSCRIPTION_FAILED', {
      operationKey: item.key,
      severity: 'warning',
      name: workflow.name ?? item.name ?? null,
      ...fault.finding,
    });
    return;
  }
  // A root event (no chain) starts its own chain, so the rows of one bulk commit never share one chain budget.
  const chain = event.chain ?? { id: (store.ids ?? systemIds).uuid(), depth: 0 },
    // A chain this process no longer counts (a run of it waited and was resumed after a restart) goes on from its recorded runs.
    known = counts.get(chain.id) ?? chainRuns.get(chain.id),
    runs = (known ?? (event.chain ? (flowRunsOf(store)?.chainRuns(chain.id) ?? 0) : 0)) + 1;
  if (flowTriggerLimitExceeded(chain, runs, limits)) {
    note('FLOW_TRIGGER_LIMIT', {
      operationKey: item.key,
      chainId: chain.id,
      depth: chain.depth,
      message: `The flow was not started again: ${chain.depth} runs of row triggers started each other in a row, ${runs - 1} runs in all. This is a local safeguard against an endless loop. End the loop with a trigger condition or filter rows.`,
    });
    return;
  }
  // Committed work is never dropped: every run is a durable Ready job, run FIFO; a large backlog is only reported.
  const backlog = Math.min(limits.maxPending ?? 100, 1000),
    waiting = own.size + entries.length;
  if (waiting >= backlog && waiting % backlog === 0)
    note('FLOW_TRIGGER_BACKLOG', { operationKey: item.key, chainId: chain.id, pending: waiting + 1 });
  counts.set(chain.id, runs);
  entries.push({
    id: (store.ids ?? systemIds).uuid(),
    kind: 'flow',
    columns: {
      name: item.key,
      regardingobjecttypecode: event.entity,
      primaryentitytype: event.entity,
      correlationid: event.correlationId ?? chain.id,
      depth: chain.depth + 1,
    },
    key: item.key,
    chain,
    event,
  });
}
function stageRowEvent(event, context) {
  // A commit is staged in one go: the catalogue stays what it is for all of its events.
  const index = (context.index ??= context.rowTriggers());
  context.selection ??= rowTriggerSelection(index, context.store);
  // After the stop boundary every flow reports the event.
  const flows = context.isAfterStopBoundary(event) ? index.all : context.selection(event);
  for (const { item } of flows) stageFlowItem(event, item, context);
}
const HOSTED_TRIGGERS = new Set(['recurrence', 'connector', 'dataverse-action']);
/** Whether a trigger of this kind has a host of its own, which starts only for a flow that hostEnabled() accepts. */
export const hasTriggerHost = (kind) => HOSTED_TRIGGERS.has(kind);
/** Whether the host of a flow's trigger starts: the flow has the exported mode and explicit local activation. */
export const hostEnabled = (item) => item.mode === 'exported' && item.configuration?.activation === 'local-enabled';
/** Own asynchronous queue for Dataverse row triggers, plus the trigger hosts of Recurrence flows and pack connector
 * triggers (flowTriggers): a host starts when its flow has the exported mode and explicit local activation
 * (configuration.activation 'local-enabled'), at runner creation and on sync(); close() stops every host.
 * Source rows have already been saved before arrival.
 * No callback makes a live request or changes the committed caller response.
 * Every accepted run is a Ready asyncoperation row (System Event) run by the store's one durable job runner
 * (committed-work.mjs), so a restart runs it; the row is removed when the run ends (the run is reported by diagnostics). */
export function createFlowTriggerRunner({
  store,
  items,
  workflows,
  identities,
  diagnostic = () => {},
  limits = {},
  acceptedChains = new Set(),
  connectors = null,
  secrets = null,
}) {
  const chainRuns = new Map(),
    own = new Set(),
    jobs = committedJobs(store),
    rowTriggers = rowTriggerIndex(items, workflows);
  let closed = false,
    closing = false,
    stopSequence = Infinity;
  const told = new Set();
  const record = (code, entry) => {
    const finding = code + ' ' + entry.operationKey;
    if (DEFINITION_FINDINGS.has(code) && told.has(finding)) return;
    told.add(finding);
    diagnostic({ code, ...entry });
  };
  // The human facts of a trigger finding (Findings): the flow's display name, the trigger table and a sentence.
  const flowFacts = (workflow, item, entity, status) => {
    const name = workflow?.name ?? item.name ?? item.processId ?? item.key;
    const onEntity = entity ? ` on ${entity}` : '';
    return {
      name,
      entity: entity ?? null,
      message: `${name} ${String(status ?? 'ran').toLowerCase()}${onEntity}.`,
    };
  };
  // Every deleted row starts the flow, whatever its filter rows say (recorded 2026-12-24, two runs, for a trigger of deleted
  // rows only; the change types that also include deleted rows follow it here, not recorded).
  const filterIgnored = (workflow, item) =>
    record('FLOW_TRIGGER_FILTER_IGNORED', {
      operationKey: item.key,
      severity: 'info',
      name: workflow.name ?? item.name ?? null,
      message:
        'The filter rows of the trigger have no effect on deleted rows, as in Power Automate: every deleted row starts the flow.',
    });
  const run = async ({ id, payload: { key, chain, attempts }, event: committed }) => {
    const event = { ...committed, row: triggerRow(committed) };
    // The run joins the committing request's correlation as an asynchronous child of it.
    const correlationId = event.correlationId ?? chain.id;
    const job = jobSpan(store, key, jobParent(store, id), {
      kind: 'flow',
      jobId: id,
      attempt: (Number(attempts) || 0) + 1,
      chainId: chain.id,
      depth: chain.depth + 1,
      correlationId,
    });
    // The trigger row (D-R3-1): the job and flow-run spans name its table and id, so record filters find the run.
    const target = { entity: event.entity ?? null, recordId: rowIdOf(store, event) };
    if (target.entity) job?.setEntity(target.entity, target.recordId);
    const skipped = (reason) => {
      job?.event('flow-trigger-skipped', { attributes: { reason } });
      return null;
    };
    await runWithRequest(
      createRequestContext({
        correlationId,
        depth: chain.depth + 1,
        mode: 'async',
        ids: store.ids,
        clock: store.clock,
        ...(job ? { traceId: job.traceId, spanId: job.spanId } : {}),
      }),
      () => within(store, job, () => store.withOperationContext(() => runJob(), { fresh: true })),
    )
      .catch((error) => {
        job?.fail(error);
        record('FLOW_TRIGGER_QUEUE_FAILED', { operationKey: key, error: { code: error.code, message: error.message } });
      })
      .finally(() => {
        job?.end();
        own.delete(id);
      });

    async function runJob() {
      const work = jobCommits(store, id);
      store.flowChain = { id: chain.id, depth: chain.depth + 1 };
      try {
        const prepared = await work.read(prepare);
        if (prepared) {
          const { item, workflow, ...flow } = prepared;
          const answer = await runTrackedFlow({
            ...flow,
            runs: flowRunsOf(store),
            processId: item.processId,
            name: workflow.name ?? null,
            trigger: 'Automated',
            store,
            steps: item.configuration?.steps,
            connectors: connectors ?? undefined,
            secrets,
            context: { correlationId },
            target,
            begin: work.begin,
            diagnostic: (d) => record(d.code, { ...d, operationKey: item.key, chainId: chain.id, correlationId }),
          });
          recordFlowTriggerAnswer({
            answer,
            workflow,
            item,
            event,
            chain,
            correlationId,
            skipped,
            record,
            flowFacts,
          });
        }
      } catch (error) {
        if (work.unsaved()) throw error;
        job?.fail(error);
        record('FLOW_TRIGGER_FAILED', {
          operationKey: key,
          chainId: chain.id,
          error: { code: error.code ?? 'LocalFlowTriggerUnsupported', message: error.message },
          ...(error.failedAction ? { failedAction: error.failedAction } : {}),
        });
      }
      await work.end();
    }
    // What the run needs, or null when it does not start.
    function prepare() {
      const item = registeredFlowItem(items, key);
      const workflow = workflows().get(item.processId),
        definition = definitionOf(workflow),
        trigger = inspectFlowTrigger(definition),
        mapping = store.resolveMapping(trigger.table, { readOnly: true });
      nameFlowJob(job, item.processId, workflow?.name);
      requireSupportedTrigger(trigger);
      checkTriggerActivation(item, workflow, record);
      const connectionReferences = workflow.definition?.properties?.connectionReferences;
      const serviceProfile = triggerServiceProfile(item, definition, connectionReferences, identities, connectors);
      requireTriggerReadGrant(store, serviceProfile, event);
      if (event.operation === 'update' && trigger.selectColumns.length && !triggerSelectColumnsMatch(trigger, event))
        return skipped('SelectColumns');
      if (trigger.filter && event.operation === 'delete') filterIgnored(workflow, item);
      else if (trigger.filter && !triggerFilter(trigger, store, serviceProfile.userId, mapping)(event.row))
        return skipped('FilterExpression');
      requireExportedFlowMode(item);
      const input = triggerBody(store, event, mapping, serviceProfile.userId);
      return { item, workflow, definition, connectionReferences, serviceProfile, input };
    }
  };
  const unregister = jobs.register('flow', run);
  const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
  // One durable "When an action is performed" job, as a row-trigger job: a restart before it ran still runs it (committedJobs
  // resume).
  const runAction = ({ id, payload: { key, input, attempts } }) => {
    const job = jobSpan(store, key, jobParent(store, id), {
      kind: 'flow-action',
      jobId: id,
      attempt: (Number(attempts) || 0) + 1,
    });
    const runJob = async () => {
      const work = jobCommits(store, id);
      const current = await work.read(() => candidates().get(key) ?? {});
      if (!current) return;
      if (current.item) nameFlowJob(job, current.item.processId, current.workflow?.name);
      const hash = current.definition ? flowDefinitionHash(current.definition) : null,
        host = hosts.get(key) ?? { key, kind: 'dataverse-action', hash };
      await start(host, { input, trigger: 'Automated', begin: work.begin });
      await work.end();
    };
    return within(store, job, runJob)
      .catch((error) => {
        job?.fail(error);
        record('FLOW_TRIGGER_QUEUE_FAILED', { operationKey: key, error: { code: error.code, message: error.message } });
      })
      .finally(() => job?.end());
  };
  const unregisterAction = jobs.register('flow-action', runAction);
  // Selection runs inside the committing transaction (a data.mjs commit stager): the Ready rows commit or roll back with
  // the triggering rows. Chain counters, diagnostics and the runner start apply only after that commit.
  const stage = (events, { sequence = 0 } = {}) => {
    if (closed) return null;
    // Tracing: a skipped trigger is a flow-trigger-skipped event on the span that recorded the committed event (else the
    // current one), emitted with the diagnostics once the commit saved. A flow-action job names that span as its staging.
    const traces = store.traces?.enabled ? store.traces : null,
      current = traces?.current() ?? null,
      stagingOf = (event) => (traces ? (store.stagingSpan?.(event) ?? current) : null);
    let source = null;
    const entries = [],
      notes = [],
      counts = new Map(),
      note = (code, entry) => notes.push([code, entry, code === 'FLOW_TRIGGER_BACKLOG' ? null : stagingOf(source)]);
    const stageContext = {
      isAfterStopBoundary: (event) => closing && sequence > stopSequence && !acceptedChains.has(event.chain?.id),
      workflows,
      store,
      note,
      limits,
      counts,
      chainRuns,
      own,
      entries,
      rowTriggers,
      faults: new Map(),
      hosts,
      cataloged,
      same,
      stagingOf,
    };
    for (const event of events) {
      if (event.messageEvent) continue;
      source = event;
      // A committed custom API action (dataverse-customapi.mjs): one durable job per enabled "When an action is performed" host.
      if (event.operation === 'action') {
        stageActionEvent(event, stageContext);
        continue;
      }
      stageRowEvent(event, stageContext);
    }
    return stageCommittedJobs(store, {
      entries,
      diagnostics: notes,
      report: ([code, entry, staging]) => {
        if (typeof staging?.event === 'function')
          staging.event('flow-trigger-skipped', {
            attributes: { reason: code, operationKey: entry.operationKey ?? null },
          });
        record(code, entry);
      },
      counts,
      ledger: { runs: chainRuns, accepted: acceptedChains, own },
    });
  };
  // "When an action is performed" lists the actions of a Catalog and a Category: a category is a second-level catalog row whose
  // parentcatalogid is the catalog, and a catalogassignment row assigns a custom API to the category
  // (https://learn.microsoft.com/power-automate/dataverse/action-trigger,
  // https://learn.microsoft.com/power-apps/developer/data-platform/catalog-catalogassignment). A trigger without catalog and
  // category matches by action name only. Not known natively: whether the exported catalog and category values are unique names
  // or ids (both are accepted), and the stored column of the polymorphic assignment object (object, customapiid or objectid).
  // Catalog rows come from the Solution (source-organization-extensions.mjs: catalogs/ and Assets/catalogassignments.xml).
  // An organization whose catalog table has no row at all (no Solution ships a catalog) cannot be checked: the trigger fires by action
  // name and FLOW_TRIGGER_CATALOG_UNCHECKED says so once per host.
  function cataloged(host, message) {
    if (host.catalog == null && host.category == null) return true;
    const rows = (name) => {
        try {
          return store.tableRows(name) ?? [];
        } catch {
          return [];
        }
      },
      catalogs = rows('catalog'),
      named = (value) => catalogs.find((r) => [r.uniquename, r.catalogid, r.name].some((v) => same(v, value)));
    if (!catalogs.length) {
      if (!host.catalogNoted) {
        host.catalogNoted = true;
        record('FLOW_TRIGGER_CATALOG_UNCHECKED', {
          operationKey: host.key,
          message:
            'No catalog rows are loaded; the action trigger matches by action name without its catalog and category assignment.',
        });
      }
      return true;
    }
    const catalog = named(host.catalog),
      category = named(host.category);
    if (!catalog || !category || !same(category.parentcatalogid, catalog.catalogid)) return false;
    const api = customMessageRows(store).find((r) => same(r.uniquename, message));
    return (
      Boolean(api) &&
      rows('catalogassignment').some(
        (a) =>
          same(a.catalogid, category.catalogid) &&
          ([a.object, a.customapiid, a.objectid].some((v) => same(v, api.customapiid)) ||
            (same(a.objectname, api.uniquename) &&
              String(a.objectidtype ?? 'customapi').toLowerCase() === 'customapi')),
      )
    );
  }
  const unsubscribe = store.addCommitStager(stage);
  const drain = () => jobs.drain();
  const beginClose = (sequence) => {
    closing = true;
    stopSequence = Math.min(stopSequence, sequence ?? store.committedEventSequence ?? 0);
  };

  // ---- trigger hosts: Recurrence (behaviour) and pack connector triggers (contract)
  const hosts = new Map(),
    scheduler = () => storeScheduler(store),
    now = () => Number(store.clock?.now?.() ?? Date.now());
  const candidates = () => {
    const result = new Map();
    for (const item of items())
      if (item.kind === 'cloud-flow') {
        const workflow = workflows().get(item.processId),
          definition = definitionOf(workflow);
        if (!definition) continue;
        const trigger = inspectFlowTrigger(definition, { connectors });
        if (trigger.kind === 'http' || hasTriggerHost(trigger.kind))
          result.set(item.key, { item, workflow, definition, trigger });
      }
    return result;
  };
  // One hosted run: a tracked run (trigger type Recurrence or Automated), reported by FLOW_TRIGGER_* diagnostics.
  // job: the occurrence's job span, failed (with the run's own error) when the run fails.
  async function start(host, { input, trigger, job = null, begin }) {
    const current = candidates().get(host.key);
    if (closed || !current || !hostEnabled(current.item) || flowDefinitionHash(current.definition) !== host.hash) {
      record('FLOW_TRIGGER_STOPPED', {
        operationKey: host.key,
        message: 'The flow is no longer enabled for local trigger hosting.',
      });
      return null;
    }
    const { item, workflow, definition } = current,
      connectionReferences = workflow.definition?.properties?.connectionReferences,
      correlationId = (store.ids ?? systemIds).uuid();
    try {
      const profile =
        identities().get(item.processId) ?? triggerPrincipal(connectors, definition, connectionReferences);
      const answer = await runTrackedFlow({
        runs: flowRunsOf(store),
        processId: item.processId,
        name: workflow.name ?? null,
        trigger,
        definition,
        input,
        store,
        serviceProfile: profile,
        steps: item.configuration?.steps,
        connectors: connectors ?? undefined,
        connectionReferences,
        secrets,
        context: { correlationId },
        begin,
        diagnostic: (d) => record(d.code, { ...d, operationKey: item.key, correlationId }),
      });
      record(answer?.status === 'Skipped' ? 'FLOW_TRIGGER_SKIPPED' : 'FLOW_TRIGGER_COMPLETED', {
        ...flowFacts(workflow, item, null, answer?.status ?? null),
        operationKey: item.key,
        trigger: host.kind,
        correlationId,
        status: answer?.status ?? null,
        ...(answer?.runId ? { runId: answer.runId } : {}),
      });
      return answer;
    } catch (error) {
      record('FLOW_TRIGGER_FAILED', {
        operationKey: item.key,
        trigger: host.kind,
        correlationId,
        error: { code: error.code ?? 'LocalFlowTriggerFailed', message: error.message },
        ...(error.failedAction ? { failedAction: error.failedAction } : {}),
      });
      job?.fail(error);
      return null;
    }
  }
  // One hosted occurrence (a recurrence tick, a connector-trigger poll, a pack trigger's fire()): its own job root named
  // after the flow (the display name alone, D-R3-24), detached from the context that scheduled or fired it (D-R3-6), so it
  // never inherits an ended span. staging: the running span a fire() came from, which stages the job (explicit parent, staged-by link).
  const occurrence = (host, attributes, fn, staging = null) =>
    detached(store, async () => {
      const name = workflows().get(host.processId)?.name || host.key,
        job = jobSpan(store, name, staging, { processId: host.processId, ...attributes });
      try {
        return await within(store, job, () => fn(job));
      } finally {
        job?.end();
      }
    });
  const scheduleOf = ({ frequency, interval, zone = 'UTC', schedule = null }) =>
    `Every ${interval} ${frequency}${zone && zone !== 'UTC' ? ' ' + zone : ''}${schedule ? ' ' + JSON.stringify(schedule) : ''}`;
  const following = (host) => (host.next = nextOccurrence(host.recurrence, now(), host.armedAt));
  const arm = (host, fn) => {
    if (following(host) === null) {
      record('FLOW_TRIGGER_SCHEDULE_EMPTY', {
        operationKey: host.key,
        message: 'The recurrence schedule has no occurrence in the next 17 years.',
      });
      return;
    }
    // An occurrence runs detached (committed-work.mjs): it never joins the context that armed the schedule. Its root names the
    // trigger (recurrence, or poll for a polling connector trigger), the schedule and the occurrence it stands for.
    host.handle = scheduler().schedule(
      async () => {
        host.handle = null;
        if (hosts.get(host.key) !== host) return;
        await occurrence(
          host,
          {
            kind: 'flow-schedule',
            trigger: host.kind === 'recurrence' ? 'recurrence' : 'poll',
            schedule: scheduleOf(host.recurrence),
            scheduledFor: new Date(host.next).toISOString(),
            ...(host.connectorId ? { connectorId: host.connectorId, operationId: host.operationId } : {}),
          },
          fn,
        );
        if (hosts.get(host.key) === host) arm(host, fn);
      },
      Math.max(0, host.next - now()),
      {
        name: 'flow-recurrence',
        recurrence: host.key,
        label: () => workflows().get(host.processId)?.name || host.key,
        again() {
          host.armedAt = Math.min(host.armedAt, now());
          return (following(host) ?? now()) - now();
        },
      },
    );
  };
  const context = (host) => ({
    processId: host.processId,
    operationKey: host.key,
    connectorId: host.connectorId,
    operationId: host.operationId,
    parameters: structuredClone(host.parameters ?? {}),
    clock: store.clock ?? null,
    // A pack trigger's fire(body) may come from a timer, a callback or a request: it runs as its own detached occurrence,
    // staged by the span it was called from while that span runs (never by an ended one).
    fire: (body) => {
      const caller = store.traces?.enabled ? store.traces.current() : null;
      return occurrence(
        host,
        { kind: 'flow-trigger', trigger: 'connector', connectorId: host.connectorId, operationId: host.operationId },
        (job) =>
          start(host, {
            input: body && typeof body === 'object' && !Array.isArray(body) ? body : {},
            trigger: 'Automated',
            job,
          }),
        caller?.spanId && caller.status === 'running' ? { traceId: caller.traceId, spanId: caller.spanId } : null,
      );
    },
  });
  async function startHost(key, { item, definition, trigger }, connectors) {
    const host = {
      key,
      processId: item.processId,
      kind: trigger.kind,
      hash: flowDefinitionHash(definition),
      armedAt: now(),
      next: null,
      handle: null,
    };
    hosts.set(key, host);
    if (trigger.kind === 'recurrence') {
      host.recurrence = trigger.recurrence;
      arm(host, (job) => start(host, { input: {}, trigger: 'Recurrence', job }));
      return;
    }
    // "When an action is performed": the committed custom API action event (dataverse-customapi.mjs invoke) is staged by stage()
    // as a durable flow-action job for this host; the run's trigger body is the action's InputParameters and OutputParameters
    // (https://learn.microsoft.com/power-automate/dataverse/action-trigger#using-dynamic-content-and-action-inputs--outputs;
    // body/OutputParameters in https://learn.microsoft.com/power-platform/alm/extend-pipelines#triggers). The other body fields
    // of the native notification are not reproduced. The action must be assigned to the trigger's category (cataloged()).
    if (trigger.kind === 'dataverse-action') {
      Object.assign(host, {
        message: trigger.message,
        table: trigger.table,
        catalog: trigger.catalog,
        category: trigger.category,
      });
      return;
    }
    const raw = Object.values(definition.triggers)[0],
      entry = connectors.flowTriggers(trigger.connectorId, trigger.operationId);
    Object.assign(host, {
      connectorId: trigger.connectorId,
      operationId: trigger.operationId,
      parameters: raw.inputs?.parameters ?? {},
      entry,
    });
    try {
      host.subscription = await entry.subscribe(context(host));
    } catch (error) {
      hosts.delete(key);
      record('FLOW_TRIGGER_SUBSCRIBE_FAILED', {
        operationKey: key,
        error: { code: error.code ?? 'FlowTriggerSubscribeFailed', message: error.message },
      });
      return;
    }
    if (trigger.polling) {
      host.recurrence = trigger.recurrence;
      // A poll failure fails the occurrence's job span with the pack's own error, beside the diagnostic.
      arm(host, async (job) => {
        try {
          const found = await entry.poll({ ...context(host), subscription: host.subscription }),
            bodies = Array.isArray(found) ? found : [];
          job?.set({ found: bodies.length });
          for (const body of bodies) await start(host, { input: body, trigger: 'Automated', job });
        } catch (error) {
          const failure = { code: error.code ?? 'FlowTriggerPollFailed', message: error.message };
          record('FLOW_TRIGGER_POLL_FAILED', { operationKey: key, error: failure });
          job?.fail(failure);
        }
      });
    }
  }
  async function stopHost(key) {
    const host = hosts.get(key);
    if (!host) return;
    hosts.delete(key);
    if (host.handle !== null && host.handle !== undefined) scheduler().cancel(host.handle);
    if (host.entry?.unsubscribe)
      try {
        await host.entry.unsubscribe({ ...context(host), subscription: host.subscription });
      } catch (error) {
        record('FLOW_TRIGGER_UNSUBSCRIBE_FAILED', {
          operationKey: key,
          error: { code: error.code ?? 'FlowTriggerUnsubscribeFailed', message: error.message },
        });
      }
  }
  // Hosts follow the operation choices when syncTriggers() runs: at runner creation and when the host applies operation
  // overrides. GET /_sim/api/flow-triggers only lists them (list()).
  /** Starts the hosts of newly enabled Recurrence/connector-trigger flows and stops the others; answers list(). */
  async function syncTriggers() {
    if (closed || closing) return list();
    let found;
    try {
      found = candidates();
    } catch (error) {
      record('FLOW_TRIGGER_SYNC_FAILED', {
        error: { code: error.code ?? 'FlowTriggerSyncFailed', message: error.message },
      });
      return list();
    }
    /* NOSONAR: snapshot copy guards against mutation while iterating */ for (const [key, host] of [...hosts]) {
      const want = found.get(key);
      if (!want?.trigger.supported || !hostEnabled(want.item) || flowDefinitionHash(want.definition) !== host.hash)
        await stopHost(key);
    }
    for (const [key, want] of found)
      if (!hosts.has(key) && want.trigger.supported && want.trigger.kind !== 'http' && hostEnabled(want.item))
        await startHost(key, want, connectors);
    return list(found);
  }
  /** The trigger hosts: one entry per Recurrence, HTTP Request and connector-trigger flow. */
  function list(found = null) {
    try {
      found ??= candidates();
    } catch {
      found = new Map();
    }
    return [...found.values()].map(({ item, trigger }) => {
      const host = hosts.get(item.key);
      let state = 'inactive';
      if (trigger.kind === 'http') {
        if (trigger.supported && item.mode === 'exported') state = 'on-demand';
      } else if (host) {
        state = trigger.kind === 'recurrence' || host.recurrence ? 'scheduled' : 'subscribed';
      }
      return {
        operationKey: item.key,
        processId: item.processId,
        kind: trigger.kind,
        supported: trigger.supported,
        mode: item.mode,
        activation: item.configuration?.activation ?? null,
        state,
        ...(host?.next != null ? { nextRun: new Date(host.next).toISOString() } : {}),
        ...(trigger.connectorId ? { connectorId: trigger.connectorId, operationId: trigger.operationId } : {}),
        ...(trigger.supported ? {} : { errors: trigger.errors }),
        ...(!host && trigger.kind !== 'http' && trigger.supported && !hostEnabled(item)
          ? { reason: 'Needs the exported mode and explicit local activation.' }
          : {}),
      };
    });
  }
  const runner = {
    drain,
    beginClose,
    syncTriggers,
    triggers: () => list(),
    async close() {
      beginClose();
      for (const key of [...hosts.keys()]) await stopHost(key); // NOSONAR: snapshot copy guards against mutation while iterating
      await drain();
      closed = true;
      unsubscribe();
      unregister();
      unregisterAction();
      chainRuns.clear();
      if (hostedRunners.get(store) === runner) hostedRunners.delete(store);
    },
    status: () => ({ pending: jobs.pending(), closed }),
  };
  hostedRunners.set(store, runner);
  syncTriggers().catch((error) =>
    record('FLOW_TRIGGER_SYNC_FAILED', {
      error: { code: error.code ?? 'FlowTriggerSyncFailed', message: error.message },
    }),
  );
  return runner;
}

// "When an HTTP request is received" callback URLs (https://learn.microsoft.com/azure/connectors/connectors-native-reqres): each
// flow has its own random HMAC-SHA256 key, sealed in state.simulator.flowCallbackKeys (flow-vault.mjs), and its URL carries the
// signature of the flow, trigger and the sp, sv and api-version values as sig. The URL of a trigger that checks the token of its
// caller has api-version only (recorded 2026-12-23).
// The native URL shape and signed content are a guess; locally the URL is served under this host's /_sim/api/flow-triggers.
const CALLBACK_API_VERSION = '2016-06-01';
const callbackId = (processId) =>
  String(processId ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
async function callbackKey(store, vault, processId, create) {
  const keys = () => store.state.simulator?.flowCallbackKeys ?? {},
    id = callbackId(processId),
    opened = keys()[id] ? vault.open(keys()[id]) : undefined;
  if (opened || !create) return opened ? Buffer.from(opened.key, 'base64') : null;
  const key = randomBytes(32);
  await store.transact(
    () => {
      store.state.simulator ??= {};
      store.state.simulator.flowCallbackKeys ??= {};
      store.state.simulator.flowCallbackKeys[id] = vault.seal({ key: key.toString('base64') });
    },
    { nested: true },
  );
  return key;
}
const signature = (key, processId, triggerName, sp, sv, version) =>
  createHmac('sha256', key)
    .update([callbackId(processId), triggerName, sp, sv, version].join('\n'))
    .digest('base64url');
/** The callback URL of a flow's Request trigger on origin: { method, url }, signed unless `signed` is false (the key is
 * created on first use). */
export async function flowCallbackUrl({ store, vault, processId, triggerName, origin, method = null, signed = true }) {
  const url = new URL(
    '/_sim/api/flow-triggers/' +
      encodeURIComponent(callbackId(processId)) +
      '/triggers/' +
      encodeURIComponent(triggerName) +
      '/paths/invoke',
    origin,
  );
  url.searchParams.set('api-version', CALLBACK_API_VERSION);
  if (signed) {
    const key = await callbackKey(store, vault, processId, true),
      sp = '/triggers/' + triggerName + '/run',
      sv = '1.0';
    url.searchParams.set('sp', sp);
    url.searchParams.set('sv', sv);
    url.searchParams.set('sig', signature(key, processId, triggerName, sp, sv, CALLBACK_API_VERSION));
  }
  return { method: method ?? 'POST', url: url.href };
}
/** The signature in a callback request's query: 'valid', 'invalid' or 'none' (constant-time comparison). */
export async function verifyFlowCallback({ store, vault, processId, triggerName, query }) {
  const sig = query.get('sig');
  if (!sig) return 'none';
  const key = await callbackKey(store, vault, processId, false);
  if (
    !key ||
    query.get('sp') !== '/triggers/' + triggerName + '/run' ||
    query.get('sv') !== '1.0' ||
    query.get('api-version') !== CALLBACK_API_VERSION
  )
    return 'invalid';
  const expected = Buffer.from(
      signature(key, processId, triggerName, query.get('sp'), query.get('sv'), query.get('api-version')),
    ),
    given = Buffer.from(sig);
  return expected.length === given.length && timingSafeEqual(expected, given) ? 'valid' : 'invalid';
}

/** Capability record: Recurrence hosting is behaviour; pack connector trigger hosting is a contract seam. */
export function describe() {
  return {
    name: 'flow-triggers',
    version: 1,
    kind: 'organization-module',
    level: 'behaviour',
    operations: [
      { name: 'dataverseRowTriggers', level: 'behaviour' },
      { name: 'recurrence', level: 'behaviour' },
      { name: 'httpRequestOnDemand', level: 'behaviour' },
      { name: 'httpRequestCallbackUrl', level: 'behaviour' },
      { name: 'connectorTriggers', level: 'contract' },
      { name: 'recurrenceSchedule', level: 'behaviour' },
      { name: 'businessEventsTrigger', level: 'behaviour' },
    ],
    requires: ['scheduler', 'flow-runs'],
    principal: 'flow',
    stateOwner: 'store:tables.flowrun',
    lifecycle: 'in-process',
  };
}
