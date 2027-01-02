// The bulk messages of an elastic table. At PreValidation, PreOperation and PostOperation the steps of the message run once
// and then those of the single message for every row, in the order of the targets (recorded 2026-12-24, two runs). A step
// that fails ends the request: before the main operation no row is written, after it every row stays. A row that is refused
// for its data leaves the request, and the others go on.
import { DataError } from './data-error.mjs';
import { bulkStageContext, checkBulkTargets } from './plugin-bulk.mjs';
import { nextOperationDepth, recordToSdkEntity } from './plugin-clr.mjs';
import { messageFrameFacts } from './plugin-platform-messages.mjs';
import { sdkValueToRecord } from './local-organization-service.mjs';
import { initializePluginOperation } from './plugin-operation-context.mjs';
import { pluginInvocationSdkParent } from './plugin-execution-lifetime.mjs';
import { cloneStateData } from './state-clone.mjs';
import { choicesOf, settleRowCases } from './plugin-step-cases.mjs';
import { isDeepStrictEqual } from 'node:util';

const IDENTITY = ['requestId', 'operationId', 'correlationId', 'createdOn', 'createdOnWire'];
const EMPTY = '00000000-0000-0000-0000-000000000000';

// The steps of one row (data.mjs), for each message.
const ROW_STEPS = {
  createmultiple: (store, table, { data }, ...rest) => store.createSteps(table, data, ...rest),
  updatemultiple: (store, table, { id, data }, ...rest) => store.updateSteps(table, id, data, ...rest),
  deletemultiple: (store, table, { id }, ...rest) => store.removeSteps(table, id, ...rest),
  upsertmultiple: (store, table, { id, data }, ...rest) => store.elasticUpsertSteps(table, id, data, ...rest),
};

// The arguments of a row's stage (data.mjs exportedPluginPhase).
const phaseOf = ({ phase: [, operation, , target, row, previous] }) => ({ operation, target, row, previous });
// Whether the row's steps wait for a stage of the row itself, not for one of a row they write on the way.
const ownPhase = (write, value) => Array.isArray(value) && value[8]?.bulkRow === write.bulkRow;

// Moves a row to its next stage: `phase` is the stage it waits for, `result` or `error` its end.
function* advance(write) {
  const { steps } = write;
  write.phase = null;
  try {
    let next = steps.next();
    while (!next.done && !ownPhase(write, next.value)) {
      let answer, failure;
      try {
        answer = yield next.value;
      } catch (error) {
        failure = error;
      }
      next = failure ? steps.throw(failure) : steps.next(answer);
    }
    if (next.done) write.result = next.value;
    else write.phase = next.value;
  } catch (error) {
    if (!(error instanceof DataError)) throw error;
    write.error = error;
  }
}

// The main operation of a row. What it wrote before it was refused is taken back, and the other rows go on.
function* writeRow(store, write) {
  const savepoint = store.sdkSavepoint({ joined: true });
  try {
    yield* advance(write);
    if (write.error) savepoint.rollback();
    else savepoint.commit();
  } catch (error) {
    savepoint.rollback();
    throw error;
  } finally {
    savepoint.close();
  }
}

// The changes that steps of the message left in a Target reach the row it belongs to.
function applyTarget(store, mapping, stage, write, sent, next) {
  if (isDeepStrictEqual(sent, next)) return;
  const { operation, target, row, previous } = phaseOf(write),
    id = row[mapping.idColumn],
    targetPrimary = target[mapping.idColumn],
    before = cloneStateData(target);
  for (const name of Object.keys(sent))
    if (!Object.hasOwn(next, name)) {
      delete target[name];
      if (operation === 'update' && Object.hasOwn(previous, name)) row[name] = cloneStateData(previous[name]);
      else delete row[name];
    }
  Object.assign(target, next);
  store.applyPluginTarget(mapping, operation, stage, target, row, write.options, { id, targetPrimary });
  store.noteStepColumns(target, before);
}

class BulkMessage {
  constructor(store, mapping, operation, identity, options) {
    Object.assign(this, { store, mapping, operation, identity, options });
    this.holder = { [mapping.idColumn]: EMPTY };
    this.request = {};
    initializePluginOperation(this.request, store, store.pluginParentContext ?? pluginInvocationSdkParent(store));
  }
  /** The message's context at a stage, the parent of the single message of each row. */
  parent(stage) {
    const { store, mapping, operation, frame, request } = this,
      tag = store.pluginSdkTag;
    return bulkStageContext(stage, null, {
      operation,
      mapping,
      frame,
      store,
      inputParameters: { $type: 'ParameterCollection', values: tag === undefined ? {} : { tag } },
      requestIdentity: () => cloneStateData(Object.fromEntries(IDENTITY.map((key) => [key, (frame ?? request)[key]]))),
    });
  }
  // The Targets of the message, as SDK entities.
  targetsOf(stage, rows) {
    const { store, mapping } = this,
      primary = mapping.idColumn;
    return rows.map(({ target, row }) => {
      const entity = recordToSdkEntity(
        store,
        mapping.logicalName,
        { ...target, [primary]: row[primary] },
        { allColumns: true, target: true, postOperation: stage === 40 },
      );
      if (!Object.hasOwn(target, primary)) delete entity.attributes[primary];
      return entity;
    });
  }
  // What the main operation leaves for the outputs of the message (exported-plugins.mjs, plugin-response.mjs).
  noteResults(rows) {
    const { holder, mapping, operation } = this,
      idOf = (row) => row[mapping.idColumn];
    if (operation === 'createmultiple') holder.bulkIds = rows.map(({ row }) => idOf(row));
    if (operation === 'upsertmultiple')
      holder.upserted = rows.map(({ row, previous }) => ({ created: previous === null, id: idOf(row) }));
  }
  // DeleteMultiple names its rows only: it runs as the messages without a record in Targets do.
  deleteFacts(rows) {
    const { store, mapping, options } = this,
      tag = store.pluginSdkTag;
    this.deletion ??= {
      customApi: { name: 'DeleteMultiple', platformMessage: true, bindingType: 0, parameters: [], properties: [] },
      messageParameters: {
        inputParameters: {
          $type: 'ParameterCollection',
          values: {
            Targets: {
              $type: 'EntityReferenceCollection',
              values: rows.map(({ row }) => ({
                $type: 'EntityReference',
                logicalName: mapping.logicalName,
                id: row[mapping.idColumn],
                name: null,
              })),
            },
            ...(tag === undefined ? {} : { tag }),
          },
        },
        outputParameters: { $type: 'ParameterCollection', values: {} },
      },
    };
    if (!this.frame) {
      const depth = nextOperationDepth(store),
        language = options.pluginAcceptLanguage ?? '';
      Object.assign(this.request, messageFrameFacts(store, {}, null, tag, depth, language, false));
    }
    return { previous: null, ...this.deletion };
  }
  writeFacts(stage, rows, targets) {
    return {
      targets,
      previousRecords: rows.map(({ previous }) => previous),
      records: stage === 40 ? rows.map(({ row }) => row) : [],
      rowChoices: rows.map(({ row }) => choicesOf(row)),
      bulkOrigin: true,
    };
  }
  // UpdateMultiple has this Boolean at PostOperation; which value it has is not recorded.
  readBefore(stage) {
    return this.operation === 'updatemultiple' && stage === 40 ? { bulkReadBeforeUpdate: true } : {};
  }
  // The committed event of the message, taken before its PostOperation steps: a step that fails there keeps its jobs.
  recordEvent(changedAttributes, { targets, previousRecords, records, customApi }) {
    const { store, mapping, options } = this;
    store.recordCommittedEvent(mapping.logicalName, this.operation, this.holder, changedAttributes, {
      ...(customApi ? { customApi, previous: null } : { targets, previousRecords, records }),
      identity: this.identity,
      bypassCustomAsync: options.bypassCustomAsync === true,
      bypassStepIds: options.bypassStepIds,
      target: {},
      frame: this.frame ?? this.request,
      messageEvent: true,
    });
    store.keepElasticEvent(mapping);
  }
  *run(stage, writes) {
    const { store, mapping, operation, options, holder } = this,
      logical = mapping.logicalName;
    if (!store.pluginPipeline || !store.pluginPipelineActive({ entity: logical, operation })) return;
    const rows = writes.map(phaseOf),
      deletes = operation === 'deletemultiple',
      targets = deletes ? [] : this.targetsOf(stage, rows),
      original = targets.map(({ id, logicalName }) => ({ id, logicalName })),
      sent = targets.map((target) => sdkValueToRecord(cloneStateData(target))),
      changedAttributes = deletes ? [] : [...new Set(rows.flatMap(({ target }) => Object.keys(target)))],
      facts = deletes ? this.deleteFacts(rows) : this.writeFacts(stage, rows, targets);
    if (stage === 40) {
      this.noteResults(rows);
      this.recordEvent(changedAttributes, facts);
    }
    this.frame = yield (awaitIo) =>
      store.pluginPipeline({
        ...facts,
        entity: logical,
        operation,
        stage,
        record: holder,
        identity: this.identity,
        changedAttributes,
        portalRequest: options.portalRequest === true,
        acceptLanguage: options.pluginAcceptLanguage ?? '',
        bypassCustomPlugins: options.bypassCustomPlugins,
        bypassCustomAsync: options.bypassCustomAsync === true,
        bypassStepIds: options.bypassStepIds,
        systemParameters: options.systemParameters,
        ...this.readBefore(stage),
        ...(this.frame ? {} : { initialFrame: cloneStateData(this.request) }),
        ...(awaitIo ? { awaitIo: true } : {}),
      });
    if (stage === 40 || deletes) return;
    checkBulkTargets(targets, original, mapping.idColumn, true);
    for (const [index, write] of writes.entries())
      applyTarget(store, mapping, stage, write, sent[index], sdkValueToRecord(targets[index]));
  }
}

/**
 * The steps of the request, for the record-write drivers of data.mjs. `operation` is the message in lower case and `rows`
 * are { id, data, options }, as the steps of its single message take them. Answers for each row { result } (what those
 * steps answer) or { error }. A step that fails is thrown.
 */
export function* elasticBulkSteps(store, mapping, operation, rows, identity, options) {
  const inherited = store.pluginInTransaction,
    message = new BulkMessage(store, mapping, operation, identity, options);
  const writes = rows.map((row) => {
    const write = {};
    // The parent of the row's steps, and the place of its committed event until its PostOperation steps start.
    write.bulkRow = { parent: (stage) => message.parent(stage), hold: (record) => (write.record = record) };
    // The single message has no ConcurrencyBehavior (recorded).
    write.options = { ...row.options, bulkRow: write.bulkRow, omitConcurrencyBehavior: true };
    write.steps = ROW_STEPS[operation](store, mapping.logicalName, row, identity, write.options);
    return write;
  });
  try {
    for (const write of writes) yield* advance(write);
    for (const stage of [10, 20, 40]) {
      const open = writes.filter(({ phase }) => phase);
      if (!open.length) break;
      settleRowCases(store.pluginPipeline?.steps?.() ?? [], {
        store,
        entity: mapping.logicalName,
        operation: phaseOf(open[0]).operation,
        stage,
        rows: () => open.map(phaseOf).map(({ row, target }) => ({ record: row, target })),
      });
      yield* message.run(stage, open);
      for (const write of open) {
        if (stage === 40) write.record?.();
        yield write.phase;
      }
      for (const write of open) yield* stage === 20 ? writeRow(store, write) : advance(write);
    }
  } finally {
    for (const { steps } of writes) steps.return();
    store.pluginInTransaction = inherited;
  }
  return writes.map(({ result, error }) => ({ result, error }));
}
