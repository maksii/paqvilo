import { DataError } from './data-error.mjs';
import { sdkGuidPattern as uuid, sdkValueToRecord } from './plugin-sdk-values.mjs';
import { handoffPluginResponse } from './plugin-response.mjs';
import { recordToSdkEntity } from './plugin-sdk-entity.mjs';
import { pluginStepBypassed } from './plugin-bypass.mjs';
import { pluginStepMatchesEntity } from './plugin-message-admission.mjs';
import { initializePluginOperation, messageNameOf } from './plugin-operation-context.mjs';
import { pluginInvocationSdkParent } from './plugin-execution-lifetime.mjs';
import { fieldKind, statusReasonError } from './dataverse-values.mjs';
import { organizationApiOf } from './plugin-sdk-messages.mjs';
import { cloneStateData } from './state-clone.mjs';
import { caseRows, choicesOf, settleRowCases } from './plugin-step-cases.mjs';
import { isDeepStrictEqual } from 'node:util';
const emptyId = '00000000-0000-0000-0000-000000000000';
const samePrimary = (target, primary) =>
  String(
    sdkValueToRecord({ ...target, attributes: { [primary]: target.attributes[primary] } })[primary] ?? '',
  ).toLowerCase() === String(target.id ?? '').toLowerCase();
const fail = (message, code = 'LocalPluginBulkUnsupported', status = 501, details = undefined) => {
  throw new DataError(message, status, code, details);
};
/** The two drivers share validation, stage ordering and atomic main writes.
 * Tracing: one bulk span per message (docs/design/tracing.md); its per-row reads and writes open no spans of their own. */
export function executeBulkRecords(options) {
  if (!options.store.hasOperationContext())
    return options.store.withOperationContext(() => executeBulkRecords(options));
  return traceBulk(options, () => {
    const steps = bulkSteps(options, false);
    let next = steps.next();
    while (!next.done) next = steps.next(next.value);
    return next.value;
  });
}
export async function executeBulkRecordsAsync(options) {
  if (!options.store.hasOperationContext())
    return options.store.withOperationContext(() => executeBulkRecordsAsync(options));
  return traceBulk(options, async () => {
    const steps = bulkSteps(options, true);
    let next = steps.next();
    while (!next.done) {
      try {
        next = steps.next(await next.value);
      } catch (error) {
        next = steps.throw(error);
      }
    }
    return next.value;
  });
}
function traceBulk(options, run) {
  const traces = options.store.traces;
  if (!traces?.enabled) return run();
  return traces.wrap(
    {
      kind: 'bulk',
      name: `${options.operation === 'updatemultiple' ? 'UpdateMultiple' : 'CreateMultiple'} ${options.entity}`,
      module: 'dataverse',
      operation: options.operation,
      entity: options.entity,
      attributes: { targets: Array.isArray(options.targets) ? options.targets.length : null, entity: options.entity },
    },
    (span) => {
      const output = (result) => {
        span.output(() => ({ ids: result?.ids }));
        return result;
      };
      const result = run();
      return typeof result?.then === 'function' ? result.then(output) : output(result);
    },
  );
}

function* runCatalogPhase({
  catalogue,
  store,
  stage,
  context,
  targets,
  single,
  operation,
  mapping,
  bypassCustomPlugins,
  bypassStepIds,
  recordPhase,
  bulkFrame,
  check,
  responseToken,
  onBulkFrame,
  onSingleStep,
}) {
  let stageStep = null;
  let bulkStarted = false;
  const singleStarted = new Set();
  const entries = catalogue()
    .filter(
      (step) =>
        step.enabled &&
        step.contract?.supportedDeployment !== 1 &&
        !pluginStepBypassed(step, { bypassCustomPlugins, bypassStepIds }, store.pluginPipeline.diagnostic) &&
        pluginStepMatchesEntity(step, mapping.logicalName) &&
        (step.contract?.mode ?? 0) === 0 &&
        step.stage === stage &&
        [single, operation].includes(String(step.message).toLowerCase()),
    )
    .sort(
      (a, b) =>
        Number(String(a.message).toLowerCase() === single) - Number(String(b.message).toLowerCase() === single) ||
        a.rank - b.rank ||
        a.id.localeCompare(b.id),
    );
  const bulkEntries = entries.filter((entry) => String(entry.message).toLowerCase() === operation);
  const singleEntries = entries.filter((entry) => String(entry.message).toLowerCase() === single);
  const scheduled = [
    ...bulkEntries.map((entry) => ({ entry })),
    ...targets.flatMap((_target, index) => singleEntries.map((entry) => ({ entry, index }))),
  ];
  for (const { entry, index } of scheduled) {
    if (index === undefined) {
      const frame = yield store.pluginPipeline({
        ...context,
        changedAttributes: [...new Set(targets.flatMap((target) => Object.keys(target.attributes ?? {})))],
        pluginStepIds: [entry.id],
        continuePhase: bulkStarted,
        ...bulkFrame(),
      });
      bulkStarted = true;
      stageStep = entry;
      onBulkFrame(frame, entry);
      if (stage === 40) handoffPluginResponse(store, operation, mapping.logicalName, frame, responseToken);
    } else {
      yield* recordPhase(stage, context.records, index, context, stageStep, {
        pluginStepIds: [entry.id],
        continuePhase: singleStarted.has(index),
      });
      singleStarted.add(index);
      onSingleStep(index, entry);
    }
    check();
  }
}

function* runUncataloguedPhase({
  store,
  stage,
  context,
  mapping,
  operation,
  single,
  bypassCustomPlugins,
  bypassStepIds,
  recordPhase,
  bulkFrame,
  check,
  responseToken,
  onBulkFrame,
}) {
  if (store.pluginPipelineActive({ entity: mapping.logicalName, operation, bypassCustomPlugins, bypassStepIds })) {
    const frame = yield store.pluginPipeline({ ...context, ...bulkFrame() });
    onBulkFrame(frame, null);
    if (stage === 40) handoffPluginResponse(store, operation, mapping.logicalName, frame, responseToken);
    check();
  }
  if (
    store.pluginPipelineActive({ entity: mapping.logicalName, operation: single, bypassCustomPlugins, bypassStepIds })
  )
    for (const index of context.targets.keys()) {
      yield* recordPhase(stage, context.records, index, context, null);
      check();
    }
}

function* runBulkPhase({
  stage,
  records,
  store,
  mapping,
  operation,
  single,
  targets,
  previous,
  holder,
  identity,
  portalRequest,
  bypassStepIds,
  systemParameters,
  sdkFromSandbox,
  bypassCustomPlugins,
  concurrencyBehavior,
  delegated,
  awaitIo,
  catalogue,
  recordPhase,
  bulkFrame,
  check,
  responseToken,
  onBulkFrame,
  onSingleStep,
  rowChoices,
}) {
  if (stage !== 10 || delegated) store.pluginInTransaction = true;
  const context = {
    entity: mapping.logicalName,
    operation,
    stage,
    targets,
    previousRecords: previous,
    records,
    rowChoices,
    record: holder,
    identity,
    changedAttributes: [...new Set(targets.flatMap((target) => Object.keys(target.attributes ?? {})))],
    portalRequest,
    bulkOrigin: true,
    bypassStepIds,
    systemParameters,
    sdkFromSandbox,
    bypassCustomPlugins,
    ...(concurrencyBehavior === undefined ? {} : { bulkConcurrencyBehavior: concurrencyBehavior }),
    ...(delegated ? { inheritsRequestTag: false } : {}),
    ...(awaitIo ? { awaitIo: true } : {}),
  };
  if (store.pluginPipeline) {
    if (catalogue)
      yield* runCatalogPhase({
        catalogue,
        store,
        stage,
        context,
        targets,
        single,
        operation,
        mapping,
        bypassCustomPlugins,
        bypassStepIds,
        recordPhase,
        bulkFrame,
        check,
        responseToken,
        onBulkFrame,
        onSingleStep,
      });
    else
      yield* runUncataloguedPhase({
        store,
        stage,
        context,
        mapping,
        operation,
        single,
        bypassCustomPlugins,
        bypassStepIds,
        recordPhase,
        bulkFrame,
        check,
        responseToken,
        onBulkFrame,
      });
  }
  check();
}

function bulkChildInputs(stage, { finalBulkFrame, tagOf, update, concurrencyBehavior }) {
  const own = finalBulkFrame?.mainOperationInputs ?? finalBulkFrame?.inputParameters?.values ?? {},
    values = {};
  if (stage === 10 && tagOf() !== undefined) values.tag = tagOf();
  if (stage === 10 && own.FromSandbox !== undefined) values.FromSandbox = own.FromSandbox;
  const concurrency =
    own.ConcurrencyBehavior ??
    (concurrencyBehavior === undefined ? undefined : { $type: 'ConcurrencyBehavior', value: concurrencyBehavior });
  if (update && concurrency !== undefined) values.ConcurrencyBehavior = structuredClone(concurrency);
  return { $type: 'ParameterCollection', values };
}

/** The context of a bulk message at a stage, which the records it runs see as their parent. */
export function bulkStageContext(stage, step, { operation, mapping, inputParameters, frame, requestIdentity, store }) {
  return {
    operation,
    messageName: messageNameOf(operation),
    entity: mapping.logicalName,
    primaryId: emptyId,
    stage,
    ...(step
      ? {
          owningExtension: {
            $type: 'EntityReference',
            logicalName: 'sdkmessageprocessingstep',
            id: step.id,
            name: step.name ?? null,
          },
        }
      : {}),
    inputParameters,
    sharedVariables: structuredClone(frame?.sharedVariables ?? { $type: 'ParameterCollection', values: {} }),
    frame: requestIdentity(),
    ...(frame?.operationDepth ? { depth: frame.operationDepth } : {}),
    isInTransaction: store.pluginInTransaction === true,
  };
}

function bulkStageSource(stage, step, { operation, mapping, childInputs, finalBulkFrame, requestIdentity, store }) {
  return {
    ...bulkStageContext(stage, step, {
      operation,
      mapping,
      inputParameters: childInputs(stage),
      frame: finalBulkFrame,
      requestIdentity,
      store,
    }),
    ...(stage === 10
      ? {}
      : {
          parent: {
            operation,
            messageName: messageNameOf(operation),
            entity: mapping.logicalName,
            primaryId: emptyId,
            inputParameters: childInputs(10),
            sharedVariables: structuredClone(
              finalBulkFrame?.mainSharedVariables ??
                finalBulkFrame?.sharedVariables ?? { $type: 'ParameterCollection', values: {} },
            ),
            frame: requestIdentity(),
            ...(finalBulkFrame?.operationDepth ? { depth: finalBulkFrame.operationDepth } : {}),
            isInTransaction: true,
          },
        }),
  };
}

function firstBulkFrame(started, operationIdentity) {
  if (started.value) return {};
  started.value = true;
  return { initialFrame: structuredClone(operationIdentity) };
}

function bulkRequestTag(delegated, finalBulkFrame, pluginSdkTag) {
  return delegated ? undefined : (finalBulkFrame?.requestTag ?? pluginSdkTag);
}

function bulkStepAfterFrame(entry, stage, previous) {
  return entry ? { stage, step: entry } : previous;
}

function createSingleFrame(target, index, previous, store, primary) {
  return {
    target: sdkValueToRecord(target),
    record: {
      ...previous[index],
      ...sdkValueToRecord(target),
      [primary]: target.id === emptyId ? store.ids.uuid() : target.id,
    },
  };
}

function bulkCurrencyRates({
  update,
  store,
  mapping,
  writes,
  identity,
  bypassCustomPlugins,
  bypassCustomAsync,
  bypassStepIds,
  getLastSingle,
  getLastBulkStep,
  getFinalBulkFrame,
  singleFrames,
  targets,
  holder,
}) {
  const currency = update ? null : organizationApiOf(store)?.currency;
  return currency?.bulkRates
    ? currency.bulkRates(
        mapping,
        writes.map(({ values }) => values),
        {
          identity,
          options: { bypassCustomPlugins, bypassCustomAsync, bypassStepIds },
          issuer: () => {
            const last = getLastSingle()?.stage === 20 ? getLastSingle().index : targets.length - 1;
            return {
              record: singleFrames[last].record,
              target: singleFrames[last].target,
              frame: singleFrames[last].frame ?? {},
              step: getLastSingle()?.stage === 20 ? getLastSingle().step : null,
              bulk: {
                frame: getFinalBulkFrame() ?? {},
                step: getLastBulkStep()?.stage === 20 ? getLastBulkStep().step : null,
                record: holder,
                targets: structuredClone(targets),
              },
            };
          },
        },
      )
    : null;
}

function validateBulkTargetIdentity(target, { mapping, update, ids, primary, store, allocated }) {
  if (
    target?.$type !== 'Entity' ||
    target.logicalName !== mapping.logicalName ||
    !target.attributes ||
    typeof target.attributes !== 'object' ||
    Array.isArray(target.attributes)
  )
    fail('Bulk Targets must be typed entities of one exact logical table.', 'LocalPluginBulkInput', 400);
  if (update && (!uuid.test(target.id) || target.id === emptyId))
    fail('UpdateMultiple requires each original entity ID.', 'LocalPluginBulkInput', 400);
  target.id ??= emptyId;
  if (Object.hasOwn(target.attributes, primary) && !samePrimary(target, primary))
    fail('Bulk identity belongs to Entity.Id, not a conflicting primary-key attribute.', 'LocalPluginBulkInput', 400);
  let duplicate = false;
  if (target.id !== emptyId) {
    if (!uuid.test(target.id) || (!update && ids.has(target.id.toLowerCase())))
      fail('Duplicate or malformed bulk entity identity.', 'LocalPluginBulkInput', 400);
    target.id = target.id.toLowerCase();
    duplicate = update && ids.has(target.id.toLowerCase());
    ids.add(target.id.toLowerCase());
  }
  // Dataverse allocates a new record's Entity.Id before PreValidation (native sdkSurface CreateMultiple/10), as a
  // single Create's; the key attribute follows at PreOperation.
  if (!update && target.id === emptyId) {
    target.id = store.ids.uuid();
    allocated.add(target);
  }
  return duplicate;
}

function prepareBulkTargets(
  suppliedTargets,
  {
    mapping,
    update,
    ids,
    primary,
    store,
    allocated,
    entity,
    identity,
    authorize,
    single,
    previous,
    targets,
    writeIndexes,
  },
) {
  for (const target of suppliedTargets) {
    // A Target may name its key as an attribute equal to Entity.Id (native Web API bulk bodies carry it).
    const duplicate = validateBulkTargetIdentity(target, { mapping, update, ids, primary, store, allocated });
    const before = update ? store.get(entity, target.id, identity, { skipPluginRead: true }) : null;
    if (update && !before) fail('Bulk target record not found.', 'NotFound', 404);
    const input = sdkValueToRecord(target);
    if (!duplicate) {
      // Grants see the whole row; only the submitted values are a write (a stored one may be a shape no Target carries).
      authorize(single, update ? { ...before, ...input } : input, before, input);
      writeIndexes.push(targets.length);
    }
    previous.push(before);
    targets.push(target);
  }
}

function invalidBulkTarget(target, index, original, primary, update) {
  return (
    target?.$type !== 'Entity' ||
    target.logicalName !== original[index].logicalName ||
    !target.attributes ||
    typeof target.attributes !== 'object' ||
    Array.isArray(target.attributes) ||
    (Object.hasOwn(target.attributes, primary) && !samePrimary(target, primary)) ||
    !uuid.test(target.id) ||
    ((update || original[index].id !== emptyId) && target.id !== original[index].id)
  );
}

export function checkBulkTargets(targets, original, primary, update) {
  const unique = new Set();
  if (
    targets.length !== original.length ||
    targets.some((target, index) => {
      if (invalidBulkTarget(target, index, original, primary, update)) return true;
      if (target.id !== emptyId) {
        if (!update && unique.has(target.id.toLowerCase())) return true;
        unique.add(target.id.toLowerCase());
      }
      return false;
    })
  )
    fail('Bulk plugin changed the table/count or an existing target identity.', 'LocalPluginBulkInput', 400);
}

const STATE_COLUMNS = ['statecode', 'statuscode'];
const carries = ({ attributes }, name) => Object.hasOwn(attributes, name);

// The entries of every row an UpdateMultiple names again, per row ID; empty when no row is repeated.
function repeatedEntries(targets, writeIndexes) {
  if (targets.length === writeIndexes.length) return new Map();
  const entries = new Map();
  for (const [index, { id }] of targets.entries()) {
    const row = id.toLowerCase();
    if (!entries.has(row)) entries.set(row, []);
    entries.get(row).push(index);
  }
  return entries;
}

const reasonAlone = (target) => carries(target, 'statuscode') && !carries(target, 'statecode');
// The entry with the first statuscode submitted for a row. `derivedStatus` holds the entries whose status Mirage added.
const firstReason = (indexes, targets, derivedStatus) =>
  indexes.find((index) => carries(targets[index], 'statuscode') && !derivedStatus.has(index)) ?? indexes.at(-1);

// The entry whose statuscode a repeated row gets. A statecode in the last entry applies with the statuscode beside it.
// Without one the state stays, and a statuscode is written only when an entry holds it alone: it is then a column like any
// other, so the first one submitted counts, even one sent with a statecode that is ignored.
function statusEntry(indexes, targets, derivedStatus) {
  const last = indexes.at(-1);
  return !carries(targets[last], 'statecode') && indexes.some((index) => reasonAlone(targets[index]))
    ? firstReason(indexes, targets, derivedStatus)
    : last;
}

// The one write of a row named by several entries: their columns are merged and the first value of a column stays, except for
// the state columns above (recorded live 2026-12-22, Web API, two values and two states also from a plug-in).
function mergedValues(indexes, targets, submitted, derivedStatus) {
  const merged = {};
  const claimed = new Set(STATE_COLUMNS);
  for (const index of indexes) {
    const added = Object.keys(targets[index].attributes).filter((name) => !claimed.has(name));
    Object.assign(merged, submitted(index, added));
    for (const name of added) claimed.add(name);
  }
  const status = statusEntry(indexes, targets, derivedStatus);
  return Object.assign(merged, submitted(indexes.at(-1), ['statecode']), submitted(status, ['statuscode']));
}

// Why the first reason of a repeated row does not fit its stored state, or null. -1 and null ask for no particular reason.
function firstReasonError(store, mapping, row, indexes, { targets, previous, derivedStatus, metadata }) {
  const { statuscode } = sdkValueToRecord(targets[firstReason(indexes, targets, derivedStatus)]);
  if (statuscode == null || Number(statuscode) === -1) return null;
  const column = (name) => store.fieldDefinition(mapping.logicalName, name, metadata);
  return statusReasonError(
    mapping,
    { [mapping.idColumn]: row, statecode: previous[indexes[0]].statecode, statuscode },
    column('statecode'),
    column('statuscode'),
  );
}

// Why Dataverse refuses the state columns of a repeated row, or null. An entry with a statuscode alone has the first reason
// of the row checked against the stored state, whatever state another entry asks for. Then a statecode in the last entry
// needs an earlier one: without it Dataverse finds no state in the row it merged before.
function repeatedStateError(store, mapping, row, indexes, entries) {
  const { targets } = entries;
  const message = indexes.some((index) => reasonAlone(targets[index]))
    ? firstReasonError(store, mapping, row, indexes, entries)
    : null;
  if (message) return message;
  const last = indexes.at(-1);
  return carries(targets[last], 'statecode') && indexes.find((index) => carries(targets[index], 'statecode')) === last
    ? `-1 is not a valid state code on ${mapping.logicalName} with Id ${row}.`
    : null;
}

function refuseRepeatedState(store, mapping, writeIndexes, entries) {
  for (const [row, indexes] of repeatedEntries(entries.targets, writeIndexes)) {
    const message = indexes.length > 1 ? repeatedStateError(store, mapping, row, indexes, entries) : null;
    if (message) fail(message, 'InvalidStateCodeStatusCode', 400, { innerCode: '0x80048408' });
  }
}

// The columns whose value is dropped from the entries of one repeated row.
function ignoredColumns(indexes, targets, primary, derivedStatus) {
  const entries = indexes.map((index) => targets[index]);
  const status = targets[statusEntry(indexes, targets, derivedStatus)];
  const writer = (name) => {
    if (name === 'statuscode') return status;
    return name === 'statecode' ? entries.at(-1) : entries.find((entry) => carries(entry, name));
  };
  const ignored = new Set();
  for (const index of indexes)
    for (const [name, value] of Object.entries(targets[index].attributes)) {
      const submitted = name !== primary && !(name === 'statuscode' && derivedStatus.has(index));
      const kept = writer(name);
      if (submitted && !(carries(kept, name) && isDeepStrictEqual(kept.attributes[name], value))) ignored.add(name);
    }
  return ignored;
}

// Dataverse answers a repeated row like any other: the finding is the only trace of the values it drops. It names the
// columns of the request, without their values.
function reportRepeatedTargets(store, mapping, primary, targets, writeIndexes, derivedStatus, upsert) {
  if (targets.length === writeIndexes.length) return;
  const rows = [...repeatedEntries(targets, writeIndexes).values()].filter((indexes) => indexes.length > 1);
  const ignored = new Set(rows.flatMap((indexes) => [...ignoredColumns(indexes, targets, primary, derivedStatus)]));
  store.onFinding?.({
    code: 'UPDATE_MULTIPLE_TARGET_REPEATED',
    severity: 'warning',
    table: mapping.logicalName,
    rows: rows.length,
    repeatedTargets: targets.length - writeIndexes.length,
    ignoredColumns: [...ignored].sort((left, right) => left.localeCompare(right)),
    message:
      `${upsert ? 'UpsertMultiple' : 'UpdateMultiple'} on ${mapping.logicalName} names a row more than once. Dataverse merges ` +
      'the columns of its entries and keeps the first value of each. The state changes only with a statecode in the last ' +
      'entry and in an earlier one; the last entry then sets statecode and statuscode. The other values are ignored ' +
      'without an error.',
  });
}

function prepareAuthorizedBulkWrite(
  index,
  { targets, repeated, stamped, derivedStatus, update, primary, store, entity, identity, single, authorize },
) {
  const target = targets[index];
  const submitted = (entry, names = null) => {
    const { attributes } = targets[entry];
    const kept = names?.filter((name) => Object.hasOwn(attributes, name)).map((name) => [name, attributes[name]]);
    const record = sdkValueToRecord(
      kept ? { ...targets[entry], attributes: Object.fromEntries(kept) } : targets[entry],
    );
    // Stamps no step changed are the main operation's to derive again.
    for (const [name, value] of Object.entries(stamped[entry]))
      if (isDeepStrictEqual(record[name], value)) delete record[name];
    if (update) delete record[primary];
    return record;
  };
  const entries = update ? repeated.get(target.id.toLowerCase()) : null;
  const values = entries?.length > 1 ? mergedValues(entries, targets, submitted, derivedStatus) : submitted(index);
  const current = update ? store.get(entity, target.id, identity, { skipPluginRead: true }) : null;
  if (update && !current) fail('Bulk target was removed during PreOperation.', 'NotFound', 404);
  authorize(single, update ? { ...current, ...values } : values, current, values);
  return { index, target, values };
}

function stampedBulkTargets(targets, preOperationStamps, primary, store, mapping) {
  return targets.map((target, index) => {
    const values = Object.fromEntries(
      Object.entries(preOperationStamps[index] ?? {}).filter(([name]) => !Object.hasOwn(target.attributes, name)),
    );
    // Every record's key attribute from PreOperation on (native bulk and sdkSurface CreateMultiple/UpdateMultiple/20).
    if (!Object.hasOwn(target.attributes, primary) && target.id !== emptyId) values[primary] = target.id;
    const encoded = recordToSdkEntity(store, mapping.logicalName, values, { allColumns: true, target: true });
    target.attributes = { ...target.attributes, ...encoded.attributes };
    // As the Target carries them, so an unchanged stamp compares equal below.
    return sdkValueToRecord({ ...encoded, attributes: encoded.attributes });
  });
}

function updateFinalBulkTargets(finalBulkFrame, targets) {
  if (
    finalBulkFrame?.inputParametersStage === 40 &&
    finalBulkFrame.inputParameters?.values?.Targets?.$type === 'EntityCollection'
  )
    finalBulkFrame.inputParameters.values.Targets.entities = structuredClone(targets);
}

function* recordBulkPhase({
  stage,
  records,
  index,
  context,
  step,
  extra,
  targets,
  singleFrames,
  previous,
  store,
  mapping,
  single,
  primary,
  stageSource,
}) {
  const target = targets[index];
  const singleFrame = singleFrames[index],
    values = sdkValueToRecord(target);
  for (const key of Object.keys(singleFrame.target)) delete singleFrame.target[key];
  Object.assign(singleFrame.target, values);
  if (stage === 40) Object.assign(singleFrame.record, records[index]);
  else Object.assign(singleFrame.record, previous[index], values);
  singleFrame.frame = yield store.pluginPipeline({
    ...context,
    operation: single,
    target: singleFrame.target,
    record: singleFrame.record,
    previous: previous[index],
    changedAttributes: Object.keys(singleFrame.target),
    targets: undefined,
    previousRecords: undefined,
    records: undefined,
    rowChoices: undefined,
    // A record a bulk message delegates has neither the request tag nor ConcurrencyBehavior (recorded corpus).
    inheritsRequestTag: false,
    concurrencyBehavior: null,
    bulkParent: stageSource(stage, step),
    ...extra,
  });
  const encoded = recordToSdkEntity(store, mapping.logicalName, singleFrame.target, {
    allColumns: true,
    target: true,
    postOperation: stage === 40,
  });
  if (!Object.hasOwn(target.attributes, primary) || !samePrimary(encoded, primary)) delete encoded.attributes[primary];
  target.attributes = encoded.attributes;
}

/* NOSONAR: single-pass routine, splitting it would change shared state */ function* writeBulkRecords({
  writes,
  rows,
  update,
  primary,
  singleFrames,
  write,
  store,
  entity,
  identity,
  options,
  currencyRates,
  postWriteEffects,
}) {
  const { bypassCustomPlugins, bypassCustomAsync, bypassStepIds } = options;
  for (const { index, target, values } of writes) {
    const data = update
      ? values
      : { ...values, [primary]: target.id === emptyId ? singleFrames[index].record[primary] : target.id };
    let result;
    if (write)
      result = write(update, target.id, data, {
        bypassCustomPlugins,
        // Every record ran its own message's steps in the phases above.
        skipPluginPipeline: true,
        stepChoices: choicesOf(singleFrames[index].record),
        deferCommittedEvent: true,
        bypassCustomAsync,
        bypassStepIds,
        postWriteEffects,
        targetIndex: index,
        ...(currencyRates ? { currencyRates } : {}),
      });
    else if (update)
      result = store.updateRecord(entity, target.id, data, identity, {
        coerce: true,
        bypassCustomPlugins,
        // Every record ran its own message's steps in the phases above.
        skipPluginPipeline: true,
        stepChoices: choicesOf(singleFrames[index].record),
        deferCommittedEvent: true,
        bypassCustomAsync,
        bypassStepIds,
      });
    else
      result = store.createRecord(entity, data, identity, {
        ...(currencyRates ? { currencyRates } : {}),
        coerce: true,
        bypassCustomPlugins,
        // Every record ran its own message's steps in the phases above.
        skipPluginPipeline: true,
        stepChoices: choicesOf(singleFrames[index].record),
        deferCommittedEvent: true,
        bypassCustomAsync,
        bypassStepIds,
      });
    rows[index] = yield result;
    if (!update) target.id = rows[index][primary];
  }
}

function restoreBulkUpdateRows(update, writeIndexes, targets, rows) {
  if (!update) return;
  const persisted = new Map(writeIndexes.map((index) => [targets[index].id, rows[index]]));
  for (const [index, target] of targets.entries()) rows[index] ??= persisted.get(target.id);
}

function updateMoneyAttributes(row, target, previous, moneyColumn) {
  const derived = {};
  const moneyKeys = Object.keys(target.attributes).filter((name) => !name.endsWith('_base') && moneyColumn(name));
  for (const name of moneyKeys)
    if (Object.hasOwn(row, `${name}_base`) || Object.hasOwn(previous, `${name}_base`))
      derived[`${name}_base`] = cloneStateData(row[`${name}_base`] ?? null);
  if (
    moneyKeys.length &&
    Object.hasOwn(row, 'exchangerate') &&
    !isDeepStrictEqual(row.exchangerate, previous.exchangerate)
  )
    derived.exchangerate = cloneStateData(row.exchangerate);
  return derived;
}

function createMoneyAttributes(row, moneyColumn) {
  const derived = {};
  for (const name of Object.keys(row))
    if (name.endsWith('_base') && moneyColumn(name.slice(0, -5))) derived[name] = cloneStateData(row[name]);
  if (Object.hasOwn(row, 'exchangerate')) derived.exchangerate = cloneStateData(row.exchangerate);
  return derived;
}

function fillBulkMoneyAttributes({ writeIndexes, rows, targets, previous, update, moneyColumn, store, mapping }) {
  for (const index of writeIndexes) {
    const row = rows[index],
      target = targets[index];
    const derived = update
      ? updateMoneyAttributes(row, target, previous[index], moneyColumn)
      : createMoneyAttributes(row, moneyColumn);
    const missing = Object.fromEntries(
      Object.entries(derived).filter(([name]) => !Object.hasOwn(target.attributes, name)),
    );
    if (Object.keys(missing).length)
      target.attributes = {
        ...target.attributes,
        ...recordToSdkEntity(store, mapping.logicalName, missing, { allColumns: true, target: true }).attributes,
      };
  }
}

function recordBulkEvents({
  rows,
  targets,
  previous,
  identity,
  singleFrames,
  bypassCustomAsync,
  bypassStepIds,
  writeIndexes,
  store,
  mapping,
  single,
  operation,
  holder,
  finalBulkFrame,
}) {
  const written = new Set(writeIndexes);
  for (const [index, row] of rows.entries()) {
    store.recordCommittedEvent(mapping.logicalName, single, row, Object.keys(targets[index].attributes), {
      target: sdkValueToRecord(targets[index]),
      previous: previous[index],
      identity,
      frame: singleFrames[index].frame ?? {},
      bypassCustomAsync,
      bypassStepIds,
      fromBulk: true,
      messageEvent: !written.has(index),
    });
  }
  store.recordCommittedEvent(
    mapping.logicalName,
    operation,
    holder,
    [...new Set(targets.flatMap((target) => Object.keys(target.attributes)))],
    {
      target: {},
      targets,
      previousRecords: previous,
      records: rows,
      identity,
      frame: finalBulkFrame ?? {},
      messageEvent: true,
      bypassCustomAsync,
      bypassStepIds,
    },
  );
}

function* runPostWriteEffects(postWriteEffects, runPostEffect) {
  for (const effect of postWriteEffects) yield runPostEffect ? runPostEffect(effect) : effect();
}

function* bulkSteps(
  {
    store,
    entity,
    operation,
    targets: suppliedTargets,
    // Per target, the values the main operation stamps (audit, ownership, state): the Targets show them from
    // PreOperation on, and the write derives them again where no step changed them.
    preOperationStamps = [],
    identity,
    authorize,
    responseToken,
    write,
    runPostEffect,
    bypassCustomPlugins = false,
    bypassCustomAsync = false,
    bypassStepIds = [],
    systemParameters,
    sdkFromSandbox = false,
    portalRequest = false,
    concurrencyBehavior,
    // A bulk message another message delegates (UpsertMultiple): inside its transaction, without the request tag.
    delegated = false,
    // The indexes of targets whose status reason was derived from their state, not submitted.
    derivedStatus = new Set(),
    // The columns of a table that only its solution metadata declares.
    metadata,
  },
  awaitIo,
) {
  const mapping = store.resolveMapping(entity),
    primary = mapping.idColumn,
    update = operation === 'updatemultiple',
    single = update ? 'update' : 'create';
  if (
    !['createmultiple', 'updatemultiple'].includes(operation) ||
    !Array.isArray(suppliedTargets) ||
    !suppliedTargets.length
  )
    fail('Bulk SDK targets must contain one or more records of one supported message.');
  const catalogue = store.pluginPipeline?.steps;
  const previous = [],
    targets = [],
    writeIndexes = [],
    ids = new Set(),
    // Targets whose Entity.Id the platform allocated: a step may still name their identity, as at an empty Entity.Id.
    allocated = new Set();
  prepareBulkTargets(suppliedTargets, {
    mapping,
    update,
    ids,
    primary,
    store,
    allocated,
    entity,
    identity,
    authorize,
    single,
    previous,
    targets,
    writeIndexes,
  });
  const original = targets.map((target) => ({
      id: allocated.has(target) ? emptyId : (target.id ?? emptyId),
      logicalName: target.logicalName,
    })),
    holder = { [primary]: emptyId },
    inherited = store.pluginInTransaction;
  const singleFrames = targets.map((target, index) => createSingleFrame(target, index, previous, store, primary));
  let finalBulkFrame;
  // One request identity for the bulk message and every record it delegates (native bulk: all contexts of one request,
  // queued jobs included, share RequestId and CorrelationId).
  const operationIdentity = {};
  // A bulk message UpsertMultiple's main operation runs shares its request (dataverse-records.mjs).
  initializePluginOperation(
    operationIdentity,
    store,
    store.pluginParentContext ??
      pluginInvocationSdkParent(store) ??
      (store.pluginMainOperation?.bulkWrapper ? store.pluginMainOperation.context : null),
  );
  const bulkFrameStarted = { value: false };
  // The step that ran last on the bulk message and on a delegated record (an internal stage's issuing contexts).
  let lastBulkStep = null,
    lastSingle = null;
  const bulkFrame = () => firstBulkFrame(bulkFrameStarted, operationIdentity);
  const requestIdentity = () => {
    const source = finalBulkFrame ?? operationIdentity;
    return Object.fromEntries(
      ['requestId', 'operationId', 'correlationId', 'createdOn', 'createdOnWire']
        .filter((key) => source[key] !== undefined)
        .map((key) => [key, structuredClone(source[key])]),
    );
  };
  // The bulk message's context of a stage, which every delegated record's step sees as its parent: PreValidation's has
  // only the request tag as input, PreOperation's and PostOperation's none and the CreateMultiple/30 main operation as
  // their own parent (native bulk; owned by the bulk step that ran last in that stage).
  const tagOf = () => bulkRequestTag(delegated, finalBulkFrame, store.pluginSdkTag);
  // A delegated record sees the bulk message's inputs without Targets: PreValidation's and the main operation's tag,
  // FromSandbox and ConcurrencyBehavior, PreOperation's and PostOperation's ConcurrencyBehavior (native bulk, sdkSurface:
  // UpdateMultiple/20 [ConcurrencyBehavior] < UpdateMultiple/30 [tag, FromSandbox, ConcurrencyBehavior]).
  const childInputs = (stage) => bulkChildInputs(stage, { finalBulkFrame, tagOf, update, concurrencyBehavior });
  const stageSource = (stage, step) =>
    bulkStageSource(stage, step, { operation, mapping, childInputs, finalBulkFrame, requestIdentity, store });
  // One record's pipeline at a stage, under the bulk message's stage context.
  const recordPhase = (stage, records, index, context, step, extra = {}) =>
    recordBulkPhase({
      stage,
      records,
      index,
      context,
      step,
      extra,
      targets,
      singleFrames,
      previous,
      store,
      mapping,
      single,
      primary,
      stageSource,
    });
  const check = () => checkBulkTargets(targets, original, primary, update);
  // Reported before any step or stamp changes the Targets.
  if (update) {
    refuseRepeatedState(store, mapping, writeIndexes, { targets, previous, derivedStatus, metadata });
    reportRepeatedTargets(store, mapping, primary, targets, writeIndexes, derivedStatus, delegated);
  }
  const phase = function* (stage, records) {
    const rowChoices = singleFrames.map(({ record }) => choicesOf(record));
    settleRowCases(catalogue?.() ?? [], {
      store,
      entity: mapping.logicalName,
      operation: single,
      stage,
      // A new record has its id before its steps run, as in a single Create.
      rows: () =>
        caseRows({ targets, previousRecords: previous, records, rowChoices }).map((row, index) => ({
          ...row,
          record: { ...row.record, [primary]: singleFrames[index].record[primary] },
        })),
    });
    yield* runBulkPhase({
      stage,
      records,
      store,
      mapping,
      operation,
      single,
      targets,
      previous,
      holder,
      identity,
      portalRequest,
      bypassStepIds,
      systemParameters,
      sdkFromSandbox,
      bypassCustomPlugins,
      concurrencyBehavior,
      delegated,
      awaitIo,
      catalogue,
      recordPhase,
      rowChoices,
      bulkFrame,
      check,
      responseToken,
      onBulkFrame: (frame, entry) => {
        lastBulkStep = bulkStepAfterFrame(entry, stage, lastBulkStep);
        finalBulkFrame = frame;
      },
      onSingleStep: (index, step) => {
        lastSingle = { stage, index, step };
      },
    });
  };
  try {
    yield* phase(10, []);
    const stamped = stampedBulkTargets(targets, preOperationStamps, primary, store, mapping);
    yield* phase(20, []);
    // Preimages retain the original request snapshot. Authorization must see
    // current rows after every stage20 SDK side effect, for every target before
    // the first bulk primary write.
    const repeated = update ? repeatedEntries(targets, writeIndexes) : new Map();
    const writes = writeIndexes.map((index) =>
      prepareAuthorizedBulkWrite(index, {
        targets,
        repeated,
        stamped,
        derivedStatus,
        update,
        primary,
        store,
        entity,
        identity,
        single,
        authorize,
      }),
    );
    // A CreateMultiple's platform currency step runs RetrieveExchangeRate once for the request, before the first
    // record's main operation (native currency: under the last record's Create/20 < CreateMultiple/25 < /30); the
    // records' main operations price their base amounts with its rates (dataverse-currency.mjs).
    const currencyRates = bulkCurrencyRates({
      update,
      store,
      mapping,
      writes,
      identity,
      bypassCustomPlugins,
      bypassCustomAsync,
      bypassStepIds,
      getLastSingle: () => lastSingle,
      getLastBulkStep: () => lastBulkStep,
      getFinalBulkFrame: () => finalBulkFrame,
      singleFrames,
      targets,
      holder,
    });
    const rows = new Array(targets.length),
      postWriteEffects = [];
    yield* writeBulkRecords({
      writes,
      rows,
      update,
      primary,
      singleFrames,
      targets,
      write,
      store,
      entity,
      identity,
      options: { bypassCustomPlugins, bypassCustomAsync, bypassStepIds },
      currencyRates,
      postWriteEffects,
    });
    restoreBulkUpdateRows(update, writeIndexes, targets, rows);
    // The currency columns the main operation derived on each written row reach the stage-40 and async Targets, as a
    // single Create's and Update's do (dataverse-currency.mjs; commitUpdateSteps and createStepsCore).
    const moneyColumn = (name) => fieldKind(store.fieldDefinition(mapping.logicalName, name)) === 'money';
    fillBulkMoneyAttributes({ writeIndexes, rows, targets, previous, update, moneyColumn, store, mapping });
    holder.bulkIds = rows.map((row) => row[primary]);
    yield* phase(40, rows);
    updateFinalBulkTargets(finalBulkFrame, targets);
    recordBulkEvents({
      rows,
      targets,
      previous,
      identity,
      singleFrames,
      bypassCustomAsync,
      bypassStepIds,
      writeIndexes,
      store,
      mapping,
      single,
      operation,
      holder,
      finalBulkFrame,
    });
    yield* runPostWriteEffects(postWriteEffects, runPostEffect);
    return { rows, ids: holder.bulkIds, outputParameters: finalBulkFrame?.outputParameters };
  } finally {
    store.pluginInTransaction = inherited;
  }
}
