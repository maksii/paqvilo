// UpsertMultiple on an elastic table. At PreValidation, PreOperation and PostOperation its own steps run once and then the
// Upsert steps of every row, without a transaction (recorded 2026-12-24, two runs). A row that fails leaves the request
// and the others go on, as the other bulk messages of an elastic table do.
import { DataError } from './data-error.mjs';
import { bulkStageContext, checkBulkTargets } from './plugin-bulk.mjs';
import { recordToSdkEntity } from './plugin-clr.mjs';
import { sdkValueToRecord } from './local-organization-service.mjs';
import { initializePluginOperation } from './plugin-operation-context.mjs';
import { pluginInvocationSdkParent } from './plugin-execution-lifetime.mjs';
import { cloneStateData } from './state-clone.mjs';
import { isDeepStrictEqual } from 'node:util';

const OPERATION = 'upsertmultiple';
const IDENTITY = ['requestId', 'operationId', 'correlationId', 'createdOn', 'createdOnWire'];
const EMPTY = '00000000-0000-0000-0000-000000000000';

// Moves a row to its next stage: `phase` is the stage it waits for, `result` or `error` its end.
function advance(write, step) {
  write.phase = null;
  try {
    const next = step(write.steps);
    if (next.done) write.result = next.value;
    else write.phase = next.value;
  } catch (error) {
    if (!(error instanceof DataError)) throw error;
    write.error = error;
  }
}

// The arguments of a row's stage (data.mjs elasticUpsertSteps).
const phaseOf = ({ phase: [, , , target, row, previous] }) => ({ target, row, previous });

// The changes that steps of the message left in a Target reach the row it belongs to.
function applyTarget(store, mapping, stage, write, sent, next) {
  if (isDeepStrictEqual(sent, next)) return;
  const { target, row } = phaseOf(write),
    id = row[mapping.idColumn],
    targetPrimary = target[mapping.idColumn];
  for (const name of Object.keys(sent))
    if (!Object.hasOwn(next, name)) {
      delete target[name];
      delete row[name];
    }
  Object.assign(target, next);
  store.applyPluginTarget(mapping, 'upsert', stage, target, row, write.options, { id, targetPrimary });
}

class UpsertMultipleMessage {
  constructor(store, mapping, identity, options) {
    Object.assign(this, { store, mapping, identity, options });
    this.holder = { [mapping.idColumn]: EMPTY };
    this.request = {};
    initializePluginOperation(this.request, store, store.pluginParentContext ?? pluginInvocationSdkParent(store));
  }
  /** The message's context at a stage, the parent of each row's Upsert. */
  parent(stage) {
    const { store, mapping, frame, request } = this,
      tag = store.pluginSdkTag;
    return bulkStageContext(stage, null, {
      operation: OPERATION,
      mapping,
      frame,
      store,
      inputParameters: { $type: 'ParameterCollection', values: tag === undefined ? {} : { tag } },
      requestIdentity: () => cloneStateData(Object.fromEntries(IDENTITY.map((key) => [key, (frame ?? request)[key]]))),
    });
  }
  *run(stage, writes) {
    const { store, mapping, options, holder } = this,
      logical = mapping.logicalName;
    if (!store.pluginPipeline || !store.pluginPipelineActive({ entity: logical, operation: OPERATION })) return;
    if (stage !== 10) store.pluginInTransaction = false;
    const rows = writes.map(phaseOf),
      targets = rows.map(({ target, row }) =>
        recordToSdkEntity(
          store,
          logical,
          { ...target, [mapping.idColumn]: row[mapping.idColumn] },
          { allColumns: true, target: true, postOperation: stage === 40 },
        ),
      ),
      original = targets.map(({ id, logicalName }) => ({ id, logicalName })),
      sent = targets.map((target) => sdkValueToRecord(cloneStateData(target))),
      changedAttributes = [...new Set(rows.flatMap(({ target }) => Object.keys(target)))],
      facts = {
        targets,
        previousRecords: rows.map(({ previous }) => previous),
        records: stage === 40 ? rows.map(({ row }) => row) : [],
        identity: this.identity,
        bypassCustomAsync: options.bypassCustomAsync === true,
        bypassStepIds: options.bypassStepIds,
      };
    if (stage === 40) {
      holder.upserted = rows.map(({ row, previous }) => ({ created: previous === null, id: row[mapping.idColumn] }));
      store.recordCommittedEvent(logical, OPERATION, holder, changedAttributes, {
        ...facts,
        target: {},
        frame: this.frame ?? this.request,
        messageEvent: true,
      });
      store.keepElasticEvent(mapping);
    }
    this.frame = yield (awaitIo) =>
      store.pluginPipeline({
        ...facts,
        entity: logical,
        operation: OPERATION,
        stage,
        record: holder,
        changedAttributes,
        bulkOrigin: true,
        portalRequest: options.portalRequest === true,
        acceptLanguage: options.pluginAcceptLanguage ?? '',
        bypassCustomPlugins: options.bypassCustomPlugins,
        systemParameters: options.systemParameters,
        ...(this.frame ? {} : { initialFrame: cloneStateData(this.request) }),
        ...(awaitIo ? { awaitIo: true } : {}),
      });
    if (stage === 40) return;
    checkBulkTargets(targets, original, mapping.idColumn, true);
    for (const [index, write] of writes.entries())
      applyTarget(store, mapping, stage, write, sent[index], sdkValueToRecord(targets[index]));
  }
}

function* runRow(write) {
  let failure = null;
  try {
    yield write.phase;
  } catch (error) {
    failure = error;
  }
  advance(write, (steps) => (failure ? steps.throw(failure) : steps.next()));
}

/**
 * The steps of the request, for the record-write drivers of data.mjs. `rows` are { id, data, options }, as
 * elasticUpsertSteps takes them. Answers for each row { result: { created, row } } or { error }.
 */
export function* elasticUpsertMultipleSteps(store, mapping, rows, identity, options) {
  const inherited = store.pluginInTransaction,
    message = new UpsertMultipleMessage(store, mapping, identity, options);
  const writes = rows.map(({ id, data, options: own }) => {
    const rowOptions = { ...own, bulkParent: (stage) => message.parent(stage) };
    return {
      options: rowOptions,
      steps: store.elasticUpsertSteps(mapping.logicalName, id, data, identity, rowOptions),
    };
  });
  try {
    for (const write of writes) advance(write, (steps) => steps.next());
    for (const stage of [10, 20, 40]) {
      const open = writes.filter(({ phase }) => phase);
      if (!open.length) break;
      yield* message.run(stage, open);
      for (const write of open) yield* runRow(write);
    }
  } finally {
    store.pluginInTransaction = inherited;
  }
  return writes.map(({ result, error }) => ({ result, error }));
}
