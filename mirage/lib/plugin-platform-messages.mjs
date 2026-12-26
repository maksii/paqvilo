// Named platform messages a plug-in issues through IOrganizationService.Execute, each with its own plug-in pipeline
// (PreValidation, PreOperation, main operation, PostOperation and the committed asynchronous event), as the recorded
// native corpus shows: Assign, SetState (executed as SetStateDynamicEntity), GrantAccess, ModifyAccess, RevokeAccess,
// RetrievePrincipalAccess, RetrieveSharedPrincipalsAndAccess. Upsert runs no pipeline of its own: its existence query
// and the delegated Create or Update run instead. UpsertMultiple runs no pipeline of its own either: its creates go through
// CreateMultiple, then its updates through UpdateMultiple. DeleteMultiple on a standard table runs PreValidation and refuses
// (405 0x8004023b); on an elastic table it deletes each target. Merge runs the Web API Merge main operation on a table with a Merge message filter and refuses others.
import { awaitPluginIo, drivePluginIo } from './plugin-io.mjs';
import { DataError } from './data-error.mjs';
import { scalar } from './dataverse-values.mjs';
import { isElastic } from './dataverse-elastic.mjs';
import { upsertResults } from './plugin-response.mjs';
import { cloneStateData } from './state-clone.mjs';
import { initializePluginOperation } from './plugin-operation-context.mjs';
import { pluginExecutionLifetime, pluginInvocationSdkParent } from './plugin-execution-lifetime.mjs';
import { nextOperationDepth, pluginImage, pluginExecutionDepth, recordToSdkEntity } from './plugin-clr.mjs';
import {
  mainOperationParent,
  mainOperationStep,
  recordRequestRootChange,
  selectSdkEntryParent,
} from './plugin-sdk-parent.mjs';
import { BUSINESS_ENTITY_IMAGE } from './plugin-images.mjs';
import { changedEntityType, pluginPhaseMatches } from './exported-plugins.mjs';
import { internalStepReference, setInternalStageSource } from './plugin-internal-stage.mjs';
import { pluginEntryStep } from './plugin-message-admission.mjs';
import { authorizeGrant, messageFilters, sdkRecordKey, sdkValueToRecord } from './local-organization-service.mjs';
import { relationshipsOf } from './dataverse-standard.mjs';
import { cascadeAction } from './relationship-cascade.mjs';
import { PLATFORM_TYPES } from './dataverse-operation-contracts.mjs';
import { requestMessage } from './dataverse-sdk-message-catalogue.mjs';
import {
  ACCESS_RIGHTS,
  assertUserEnabled,
  createPrincipals,
  grantAccessNow,
  requireMergePrivilege,
  revokeAccessNow,
} from './dataverse-security.mjs';
import { nextRowVersion } from './dataverse-changes.mjs';
import { upsertRefusal } from './upsert-target.mjs';

const EMPTY = '00000000-0000-0000-0000-000000000000';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHAPES = {
  Assign: ['Target', 'Assignee'],
  SetState: ['EntityMoniker', 'State', 'Status'],
  SetStateDynamicEntity: ['EntityMoniker', 'State', 'Status'],
  GrantAccess: ['Target', 'PrincipalAccess'],
  ModifyAccess: ['Target', 'PrincipalAccess'],
  RevokeAccess: ['Target', 'Revokee'],
  RetrievePrincipalAccess: ['Target', 'Principal'],
  RetrieveSharedPrincipalsAndAccess: ['Target'],
  Upsert: ['Target'],
  UpsertMultiple: ['Targets'],
  DeleteMultiple: ['Targets'],
  Merge: ['Target', 'SubordinateId', 'UpdateContent', 'PerformParentingChecks'],
};
export const isPlatformSdkMessage = (name) => Object.hasOwn(SHAPES, name);

const fail = (message, code = 'LocalPluginSdkUnsupported', status = 501, details) => {
  throw new DataError(message, status, code, details);
};
const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
const reference = (value, name) => {
  if (value?.$type !== 'EntityReference' || !GUID.test(value.id ?? '') || !value.logicalName)
    fail(`SDK ${name} requires a typed EntityReference.`);
  return value;
};
const option = (value, name) => {
  if (value?.$type !== 'OptionSetValue' || !Number.isInteger(value.value))
    fail(`SDK ${name} requires an OptionSetValue.`);
  return value.value;
};
const principalOf = (store, value, name) => {
  const ref = reference(value, name);
  if (
    !['systemuser', 'team'].includes(ref.logicalName) ||
    !store.get(ref.logicalName, ref.id, { admin: true }, { skipPluginRead: true })
  )
    fail('Invalid argument.', 'InvalidArgument', 400, { innerCode: '0x80040203' });
  return ref;
};
const accessMaskOf = (value) => {
  const mask = value?.$type === 'AccessRights' ? value.value : value;
  if (!Number.isInteger(mask) || mask <= 0)
    fail('Invalid access mask.', 'InvalidArgument', 400, { innerCode: '0x80040203' });
  return mask;
};
export const maskOfNames = (names) =>
  String(names ?? '')
    .split(',')
    .map((part) => ACCESS_RIGHTS[part.trim().replace(/Access$/, '')] ?? 0)
    .reduce((mask, right) => mask | right, 0);
/** The request root's record of a sharing change made by the running named message's main operation (GrantAccess,
 * ModifyAccess, RevokeAccess: POADistributionChanged 10760; Merge: 1). */
export const recordSharingChange = (store, table, distribution = 10760) =>
  recordRequestRootChange(store, store.pluginMainOperation?.context?.values?.RequestId?.value, {
    sharing: true,
    table,
    distribution,
  });
const sharesOf = (store, target) =>
  store
    .tableRows('principalobjectaccess')
    .filter((row) => same(row.objectid, target.id) && same(row.objecttypecode, target.logicalName));
const principalIdOf = (row) => row.principalid?.id ?? row.principalid;
/** RetrieveSharedPrincipalsAndAccess's typed PrincipalAccesses output (PrincipalAccess[]: the principal's
 * EntityReference and its AccessRights; native webApiNamed and sdkMessages). target: { logicalName, id }. */
export const principalAccessesOf = (store, target) => ({
  $type: 'SdkArray',
  elementType: 'PrincipalAccess',
  values: sharesOf(store, target).map((share) => {
    const id = principalIdOf(share);
    const team = store.tableRows('team').some((row) => same(row.teamid, id));
    return {
      $type: 'PrincipalAccess',
      principal: { $type: 'EntityReference', logicalName: team ? 'team' : 'systemuser', id, name: null },
      accessMask: Number(share.accessrightsmask),
    };
  }),
});
/** The rights a principal's direct shares of a row give it (a team with only a share answers the shared mask). */
export const sharedMaskOf = (store, logicalName, id, principalId) =>
  sharesOf(store, { logicalName, id })
    .filter((share) => same(principalIdOf(share), principalId))
    .reduce((mask, share) => mask | Number(share.accessrightsmask) | Number(share.inheritedaccessrightsmask ?? 0), 0);
/** AccessRights names (ReadAccess, WriteAccess, ...) of a mask; None when empty. */
export const accessNamesOf = (mask) =>
  Object.keys(ACCESS_RIGHTS)
    .filter((right) => mask & ACCESS_RIGHTS[right])
    .map((right) => `${right}Access`)
    .join(', ') || 'None';

function recordMessageEvent(store, mapping, operation, record, event) {
  if (store.committedEventCandidates || !store.commitStagers?.size)
    store.recordCommittedEvent(mapping.logicalName, operation, record, [], event);
  else
    store
      .transact(() => store.recordCommittedEvent(mapping.logicalName, operation, cloneStateData(record), [], event), {
        skipSaveIfUnchanged: true,
      })
      .catch((error) => {
        if (store.committedEventErrors == null) store.committedEventErrors = [];
        store.committedEventErrors.push({
          code: error.code ?? 'CommitStagerError',
          message: error.message,
        });
      });
}

function* finishMessagePipeline(context, outputs = {}) {
  const {
    store,
    preValidationOnly,
    messageParameters,
    previous,
    record,
    storedRow,
    imageRows,
    imageRecords,
    rowOf,
    phase,
    mapping,
    operation,
    customApi,
    identity,
    bypassCustomAsync,
    bypassStepIds,
    frame,
  } = context;
  if (preValidationOnly) return outputs;
  messageParameters.outputParameters.values = { ...outputs };
  if (previous) Object.assign(record, storedRow() ?? {});
  for (const [property, rows] of Object.entries(imageRows ?? {})) rows.record = rowOf(imageRecords[property]);
  yield* phase(40);
  store.pluginFrames ??= new WeakMap();
  store.pluginFrames.set(record, frame.value);
  const event = {
    customApi,
    target: {},
    previous,
    identity,
    messageEvent: true,
    bypassCustomAsync,
    bypassStepIds,
    // The frame travels with the event: a staged copy of the record no longer finds it in store.pluginFrames.
    frame: frame.value,
  };
  recordMessageEvent(store, mapping, operation, record, event);
  return messageParameters.outputParameters.values;
}

function* advanceMessagePhase(context, stage) {
  const { store, inherited, autoTransact, active, first, frame } = context;
  if (stage !== 10) store.pluginInTransaction = inherited === true || autoTransact;
  if (!active) return { frame, first };
  const initial = first;
  const next =
    (yield* awaitPluginIo(
      store.pluginPipeline({
        store,
        ...(context.awaitIo ? { awaitIo: true } : {}),
        entity: context.entity,
        operation: context.operation,
        stage,
        record: context.record,
        previous: context.previous,
        identity: context.identity,
        changedAttributes: [],
        bypassStepIds: context.bypassStepIds,
        bypassCustomPlugins: context.bypassCustomPlugins,
        bypassCustomAsync: context.bypassCustomAsync,
        customApi: context.customApi,
        messageParameters: context.messageParameters,
        ...(context.imageRows ? { imageRows: context.imageRows } : {}),
        ...(initial ? { initialFrame: frame } : {}),
      }),
    )) ?? frame;
  return { frame: next, first: false };
}

function messageInputValues(inputs, requestTag, inputTag) {
  const values = { ...inputs };
  if (requestTag !== undefined && inputTag) values.tag = requestTag;
  // Native order after the tag: FromSandbox, and UpdateContent for Merge (native mergeAccount).
  for (const name of ['FromSandbox', 'UpdateContent'])
    if (Object.hasOwn(inputs, name)) {
      delete values[name];
      values[name] = inputs[name];
    }
  return values;
}

function messagePrevious(suppliedPrevious, id, empty, storedRow) {
  if (suppliedPrevious !== undefined) return cloneStateData(suppliedPrevious);
  if (id && id !== empty) return storedRow();
  return null;
}

export function messageFrameFacts(store, frameFacts, platformParent, requestTag, depth, acceptLanguage, autoTransact) {
  return {
    ...frameFacts,
    // The tag stays where values placed it, after the message's own inputs (native named messages: Target, ..., tag),
    // not prepended by the step layers.
    inputTagConsumed: true,
    requestTag,
    operationDepth: depth,
    ...(platformParent ? { delegatedParentContext: platformParent, delegatedDepth: depth, exactDepth: true } : {}),
    suppliedRequestId: store.pluginRequestId,
    sharedVariables: {
      $type: 'ParameterCollection',
      values: {
        ...(store.pluginODataChangeset && !(store.pluginParentContext ?? pluginInvocationSdkParent(store))
          ? { IsODataTransaction: true, ODataChangesetRequestCount: store.pluginODataChangeset.requestCount }
          : {}),
        AcceptLang: acceptLanguage,
        IsAutoTransact: autoTransact,
        ...(requestTag === undefined ? {} : { tag: requestTag }),
      },
    },
  };
}

/**
 * Runs one named message through the plug-in pipeline of its registered steps: PreValidation (10), PreOperation (20),
 * the main operation `main()` (stage 30, whose nested record pipelines run at this message's depth with the stage-30
 * context as parent, as natively), PostOperation (40) with main's outputs, then the committed event that queues the
 * asynchronous steps. inputs are SDK wire values; the request tag is appended as natively. Answers the outputs.
 */
function runMessagePipeline(store, options) {
  return drivePluginIo(messagePipelineSteps(store, options));
}

function* messagePipelineSteps(
  store,
  {
    awaitIo = false,
    message,
    entity,
    id,
    inputs,
    identity,
    depth = nextOperationDepth(store),
    acceptLanguage = '',
    bypassStepIds,
    bypassCustomPlugins = false,
    bypassCustomAsync = false,
    main = () => ({}),
    // A message the platform refuses after PreValidation (DeleteMultiple on a standard table): only stage 10 runs, and
    // main runs the per-record PreValidation it delegates, with the stage-10 context as their parent.
    preValidationOnly = false,
    // A message an internal platform stage issues (runRetrieveExchangeRate) has no PreValidation stage, no tag input,
    // outputs the platform computed before PreOperation and a frame that joins the issuing operation (frame).
    preValidation = true,
    inputTag = true,
    outputs: initialOutputs = {},
    frame: frameFacts = {},
    record: suppliedRecord,
    // The platform frame the message runs under when no plug-in issued it (a PATCH statecode's Upsert main operation).
    parentContext: platformParent,
    // Reads run outside the automatic transaction (native sdkMessages: RetrievePrincipalAccess and
    // RetrieveSharedPrincipalsAndAccess report IsAutoTransact false).
    autoTransact = true,
    // Other records of the message an image can hold (registration messagePropertyName: Merge's SubordinateId), by
    // property: the row id on the message's table. Target stays the message's own record.
    imageRecords = {},
    // The message's row before the operation when the caller already wrote it (a PATCH statecode's
    // SetStateDynamicEntity).
    previous: suppliedPrevious,
  },
) {
  // An unbound message (PrimaryEntityName none) has no table and an empty PrimaryEntityId.
  const operation = message.toLowerCase(),
    mapping =
      entity == null || entity === 'none' ? { logicalName: 'none', idColumn: 'id' } : store.resolveMapping(entity),
    record = suppliedRecord ?? { [mapping.idColumn]: id ?? EMPTY },
    customApi = { name: message, platformMessage: true, bindingType: 0, parameters: [], properties: [] },
    requestTag = store.pluginSdkTag;
  // The message's row before the operation (pre images, the Assign primary-name image) and, for PostOperation, after
  // it: registered images of Assign, SetState and the sharing messages hold the record (Microsoft Learn image table).
  const storedRow = () =>
    cloneStateData(store.tableRows(mapping.logicalName).find((row) => same(row[mapping.idColumn], id)) ?? null);
  const previous = messagePrevious(suppliedPrevious, id, EMPTY, storedRow);
  const rowOf = (rowId) =>
    cloneStateData(store.tableRows(mapping.logicalName).find((row) => same(row[mapping.idColumn], rowId)) ?? null);
  const imageRows = Object.keys(imageRecords).length
    ? Object.fromEntries(
        Object.entries(imageRecords).map(([property, rowId]) => [property, { previous: rowOf(rowId), record: null }]),
      )
    : null;
  const values = messageInputValues(inputs, requestTag, inputTag);
  const messageParameters = {
    inputParameters: { $type: 'ParameterCollection', values },
    outputParameters: { $type: 'ParameterCollection', values: { ...initialOutputs } },
  };
  const active =
    Boolean(store.pluginPipeline) &&
    store.pluginPipelineActive({ entity: mapping.logicalName, operation, bypassCustomPlugins, bypassStepIds });
  const parentContext = platformParent ?? store.pluginParentContext ?? pluginInvocationSdkParent(store);
  let frame = messageFrameFacts(store, frameFacts, platformParent, requestTag, depth, acceptLanguage, autoTransact);
  const inherited = store.pluginInTransaction;
  let first = true;
  const phase = function* (stage) {
    const next = yield* advanceMessagePhase(
      {
        store,
        awaitIo,
        inherited,
        autoTransact,
        active,
        first,
        frame,
        entity: mapping.logicalName,
        operation,
        record,
        previous,
        identity,
        bypassStepIds,
        bypassCustomPlugins,
        bypassCustomAsync,
        customApi,
        messageParameters,
        imageRows,
      },
      stage,
    );
    frame = next.frame;
    first = next.first;
  };
  try {
    if (preValidation) yield* phase(10);
    if (!preValidationOnly) yield* phase(20);
    initializePluginOperation(frame, store, parentContext);
    const executionUser = store.pluginExecutionUserId ?? identity?.systemUserId ?? identity?.id ?? null;
    const mainContext = {
      $type: 'ExecutionContext',
      values: {
        MessageName: message,
        PrimaryEntityName: mapping.logicalName,
        SecondaryEntityName: 'none',
        PrimaryEntityId: { $type: 'Guid', value: record[mapping.idColumn] },
        Stage: preValidationOnly ? 10 : 30,
        Mode: 0,
        Depth: depth,
        IsInTransaction: !preValidationOnly && store.pluginInTransaction === true,
        IsolationMode: 2,
        ...(executionUser ? { UserId: { $type: 'Guid', value: executionUser } } : {}),
        InitiatingUserId:
          parentContext?.values?.InitiatingUserId ??
          (executionUser ? { $type: 'Guid', value: executionUser } : undefined),
        CorrelationId: { $type: 'Guid', value: frame.correlationId },
        OperationId: { $type: 'Guid', value: frame.operationId },
        RequestId: { $type: 'Guid', value: frame.requestId },
        OperationCreatedOn: cloneStateData(frame.createdOnWire),
        InputParameters: cloneStateData(messageParameters.inputParameters),
        OutputParameters: { $type: 'ParameterCollection', values: {} },
        SharedVariables: cloneStateData(frame.sharedVariables ?? { $type: 'ParameterCollection', values: {} }),
        ParentContext: parentContext ?? null,
        PreEntityImages: { $type: 'EntityImageCollection', values: {} },
        PostEntityImages: { $type: 'EntityImageCollection', values: {} },
      },
    };
    // Record pipelines the main operation starts belong to this message (exported-plugins.mjs runPluginPhase).
    const previousMain = store.pluginMainOperation;
    store.pluginMainOperation = {
      context: mainContext,
      depth,
      namedMessage: true,
      ...(preValidationOnly ? { preValidationOnly: true } : {}),
    };
    const frameRef = {
      get value() {
        return frame;
      },
    };
    const finish = (outputs = {}) =>
      finishMessagePipeline(
        {
          store,
          preValidationOnly,
          messageParameters,
          previous,
          record,
          storedRow,
          imageRows,
          imageRecords,
          rowOf,
          phase,
          mapping,
          operation,
          customApi,
          identity,
          bypassCustomAsync,
          bypassStepIds,
          frame: frameRef,
        },
        outputs,
      );
    let outputs;
    try {
      outputs = yield* awaitPluginIo(main());
    } finally {
      store.pluginMainOperation = previousMain;
    }
    return yield* finish(outputs ?? undefined);
  } catch (error) {
    store.markPluginTransactionFailure?.(error);
    throw error;
  } finally {
    store.pluginInTransaction = inherited;
  }
}

// The calling plug-in's context and depth: the delegated creates, updates and existence query of Upsert and UpsertMultiple
// run there, with its context as their parent (recorded corpus).
function callerDelegation(store) {
  const caller = store.pluginParentContext ?? pluginInvocationSdkParent(store);
  return (
    caller && {
      context: caller,
      depth: Math.max(Number(caller.values?.Depth ?? 1), pluginExecutionDepth()),
      exactDepth: true,
      keepsRequestTag: true,
    }
  );
}

/**
 * IOrganizationService.Execute of a named platform message from a plug-in. service is the caller's local organization
 * service; invoke(method, args) runs a record SDK method (Create, Update, RetrieveMultiple) as the plug-in would.
 * Authorization is the run-as user's security roles, or the explicit profile grants when the store has no security model
 * (authorizeGrant): Assign checks Write (update) and Assign on the target row, SetState checks Write, the sharing changes
 * check Share, the access queries check Read.
 */
export function executePlatformSdkMessage(args) {
  return drivePluginIo(platformMessageSteps(args));
}

/* NOSONAR */ function* platformMessageSteps({ store, profile, service, request, parameters, options = {}, invoke }) {
  const name = request.requestName,
    shape = SHAPES[name];
  const allowed = new Set([
    ...shape,
    'tag',
    'BypassCustomPluginExecution',
    'BypassBusinessLogicExecution',
    'BypassBusinessLogicExecutionStepIds',
    ...(name === 'Upsert' ? ['SolutionUniqueName'] : []),
  ]);
  if (Object.keys(parameters).some((key) => !allowed.has(key)) || shape.some((key) => !Object.hasOwn(parameters, key)))
    fail('Unsupported SDK Execute request or parameters: ' + name);
  if (parameters.SolutionUniqueName != null && typeof parameters.SolutionUniqueName !== 'string')
    fail('SDK SolutionUniqueName requires a string.', 'LocalPluginSdkUnsupported', 501);
  const respond = (results = {}) => ({ $type: 'OrganizationResponse', responseName: name, custom: true, results });
  const identity = { id: profile.userId, systemUserId: profile.userId, admin: true };
  const fromSandbox = options.sdkFromSandbox === true ? { FromSandbox: true } : {};
  const pipelineOptions = {
    awaitIo: options.awaitIo,
    identity,
    bypassStepIds: options.bypassStepIds,
    bypassCustomPlugins: options.bypassCustomPlugins === true,
    bypassCustomAsync: options.bypassCustomAsync === true,
  };
  const existing = (target, operation) => {
    const row = store.get(target.logicalName, target.id, { admin: true }, { skipPluginRead: true });
    if (!row)
      fail(`${target.logicalName} With Id = ${target.id} Does Not Exist`, 'NotFound', 404, { innerCode: '0x80040217' });
    authorizeGrant(store, profile, target.logicalName, operation, row);
    return row;
  };
  // The main operation's own Update: no PreValidation stage, no ConcurrencyBehavior or FromSandbox input and no nested
  // SetStateDynamicEntity (recorded native Assign and SetState).
  const innerUpdate = (target, values, writeOptions = {}) =>
    service.messageUpdate(target.logicalName, target.id, values, {
      skipPreValidation: true,
      omitConcurrencyBehavior: true,
      stateMessage: false,
      sdkFromSandbox: false,
      ...writeOptions,
    });
  const named = function* (inputs, target, main, imageRecords) {
    const autoTransact = !['RetrievePrincipalAccess', 'RetrieveSharedPrincipalsAndAccess'].includes(name);
    const run = () =>
      runMessagePipeline(store, {
        message: name === 'SetState' ? 'SetStateDynamicEntity' : name,
        entity: target.logicalName,
        id: target.id,
        inputs: { ...inputs, ...fromSandbox },
        main,
        imageRecords,
        autoTransact,
        ...pipelineOptions,
      });
    // Enter before stage 20 marks the message transactional. Only a completed SDK request may advance
    // an independent PreValidation caller's rollback point, never the message's internal Update.
    if (!autoTransact) return yield* awaitPluginIo(run());
    return options.awaitIo ? yield store.sdkMutationAsync(run) : store.sdkMutation(run);
  };
  switch (name) {
    case 'Assign': {
      const target = reference(parameters.Target, 'Target'),
        assignee = principalOf(store, parameters.Assignee, 'Assignee');
      // A Dataverse user who does not read the row is refused as such, before its Write (recorded for the SOAP message).
      if (profile.dataverseSecurity) existing(target, 'read');
      authorizeGrant(store, profile, target.logicalName, 'assign', existing(target, 'update'));
      const assign = function* () {
        // Natively the Assign main operation updates the owner as the organization's system user.
        const system = store.tableRows('systemuser').find((row) => row.fullname === 'SYSTEM');
        const previous = store.pluginPlatformUserId;
        if (system) store.pluginPlatformUserId = system.systemuserid;
        try {
          yield* awaitPluginIo(
            innerUpdate(
              target,
              { ownerid: { id: assignee.id, logical_name: assignee.logicalName } },
              { assignOwner: true },
            ),
          );
        } finally {
          store.pluginPlatformUserId = previous;
        }
      };
      yield* named({ Target: parameters.Target, Assignee: parameters.Assignee }, target, () => drivePluginIo(assign()));
      return respond();
    }
    case 'SetState':
    case 'SetStateDynamicEntity': {
      const target = reference(parameters.EntityMoniker, 'EntityMoniker'),
        state = option(parameters.State, 'State'),
        status = option(parameters.Status, 'Status');
      existing(target, 'update');
      const outputs = yield* named(
        { EntityMoniker: parameters.EntityMoniker, State: parameters.State, Status: parameters.Status },
        target,
        () => {
          const update = innerUpdate(target, { statecode: state, ...(status === -1 ? {} : { statuscode: status }) });
          const done = () => ({ IsValid: true });
          return typeof update?.then === 'function' ? update.then(done) : done();
        },
      );
      return respond(name === 'SetState' ? {} : outputs);
    }
    case 'GrantAccess':
    case 'ModifyAccess':
    case 'RevokeAccess': {
      const target = reference(parameters.Target, 'Target');
      existing(target, 'share');
      const access = parameters.PrincipalAccess;
      if (name !== 'RevokeAccess' && access?.$type !== 'PrincipalAccess')
        fail('SDK PrincipalAccess requires a typed value.');
      const principal = principalOf(
        store,
        name === 'RevokeAccess' ? parameters.Revokee : access.principal,
        'Principal',
      );
      const inputs =
        name === 'RevokeAccess'
          ? { Target: parameters.Target, Revokee: parameters.Revokee }
          : { Target: parameters.Target, PrincipalAccess: parameters.PrincipalAccess };
      yield* named(inputs, target, () => {
        // The request's root collection records the sharing change (native sdkMessages root after each message,
        // webApiNamed: principalobjectaccess, then the shared table).
        recordSharingChange(store, target.logicalName);
        const share = {
          target: { logical: target.logicalName, id: target.id },
          principal: { id: principal.id, logical_name: principal.logicalName },
        };
        if (name === 'RevokeAccess') revokeAccessNow(store, share);
        else
          grantAccessNow(
            store,
            { ...share, mask: accessMaskOf(access.accessMask) },
            { replace: name === 'ModifyAccess' },
          );
      });
      return respond();
    }
    case 'RetrievePrincipalAccess': {
      const target = reference(parameters.Target, 'Target'),
        principal = principalOf(store, parameters.Principal, 'Principal'),
        row = existing(target, 'read');
      return respond(
        yield* named({ Target: parameters.Target, Principal: parameters.Principal }, target, () => {
          const principals = createPrincipals(store),
            subject = store.get(principal.logicalName, principal.id, { admin: true }, { skipPluginRead: true });
          if (principal.logicalName === 'systemuser') assertUserEnabled(store, subject, { caller: profile.userId });
          const granted =
            principal.logicalName === 'team'
              ? principals.teamAccess({ team: subject, entity: target.logicalName, row })
              : principals.principalAccess({ user: subject, entity: target.logicalName, row });
          // A direct share's rights are the principal's rights on the row (native: a team with only a share answers
          // the shared mask).
          const shared = sharesOf(store, target)
            .filter((share) => same(principalIdOf(share), principal.id))
            .reduce(
              (mask, share) => mask | Number(share.accessrightsmask) | Number(share.inheritedaccessrightsmask ?? 0),
              0,
            );
          return { AccessRights: { $type: 'AccessRights', value: maskOfNames(granted) | shared } };
        }),
      );
    }
    case 'RetrieveSharedPrincipalsAndAccess': {
      const target = reference(parameters.Target, 'Target');
      existing(target, 'read');
      return respond(
        yield* named({ Target: parameters.Target }, target, () => ({
          PrincipalAccesses: principalAccessesOf(store, target),
        })),
      );
    }
    case 'Upsert': {
      // Native runs no Upsert pipeline for an SDK UpsertRequest of a standard table: a RetrieveMultiple by the target's key
      // decides between the Create and Update pipelines (recorded corpus). An elastic row has the steps of Upsert, without
      // that read (recorded 2026-12-24, two runs).
      const target = parameters.Target;
      if (target?.$type !== 'Entity' || !target.logicalName) fail('SDK Upsert requires a typed Target Entity.');
      const mapping = store.resolveMapping(target.logicalName);
      // A Target by alternate key (Entity.KeyAttributes): the key must be one the table declares (store.findByKey, as
      // the Web API's key segments); the existence query filters on the key columns (recorded native sdkSurface).
      const keys = Object.keys(target.keyAttributes ?? {}).length ? target.keyAttributes : null;
      if (keys) store.findByKey(mapping, sdkRecordKey(store, mapping.logicalName, target));
      else if (!GUID.test(target.id ?? '') || target.id === EMPTY)
        fail(
          'SDK Upsert requires a Target with a primary key value or key attributes.',
          'LocalPluginSdkUnsupported',
          501,
        );
      if (isElastic(mapping)) {
        const { RecordCreated, Target } = yield* awaitPluginIo(invoke('Upsert', [target]));
        return respond({ RecordCreated, Target });
      }
      const conditions = Object.entries(keys ?? { [mapping.idColumn]: { $type: 'Guid', value: target.id } }).map(
        ([attributeName, value]) => ({ attributeName, operatorName: 'Equal', values: [value] }),
      );
      // Natively both run at the calling plug-in's depth, with its context as their parent (recorded corpus).
      const previousMain = store.pluginMainOperation,
        delegated = callerDelegation(store);
      // The existence query is the platform's own read (app-module inputs, no IncludeAnnotations; recorded sdkMessages).
      if (delegated) store.pluginMainOperation = { ...delegated, internalRead: true };
      let created,
        id = target.id;
      try {
        const found = yield* awaitPluginIo(
          invoke('RetrieveMultiple', [
            {
              $type: 'QueryExpression',
              entityName: mapping.logicalName,
              columnSet: { allColumns: false, columns: [] },
              criteria: { operatorName: 'And', conditions, filters: [] },
              orders: [],
              linkEntities: [],
              topCount: 2,
              distinct: false,
              noLock: false,
            },
          ]),
        );
        created = !found?.entities?.length;
        const refusal = keys
          ? upsertRefusal(store, mapping, {
              id: target.id,
              key: keys,
              keyRow: found?.entities?.[0],
              definitionOf: (name) =>
                store.fieldDefinition(mapping.logicalName, name, store.recordPipeline?.readFields),
            })
          : null;
        if (refusal) throw refusal;
        if (delegated) store.pluginMainOperation = delegated;
        if (!keys) yield* awaitPluginIo(invoke(created ? 'Create' : 'Update', [target]));
        else {
          // By key, as the Web API upsert: a create keeps the Target's values and adds the key values it lacks (native
          // Create Target: the attributes, then the key column, no KeyAttributes); an update addresses the found row and
          // writes what the Target carries, its key columns too.
          const attributes = { ...target.attributes };
          for (const [name, value] of Object.entries(keys))
            if (created && !Object.hasOwn(attributes, name)) attributes[name] = value;
          const written = yield* awaitPluginIo(
            invoke(created ? 'Create' : 'Update', [
              { ...target, id: created ? (target.id ?? EMPTY) : found.entities[0].id, keyAttributes: {}, attributes },
            ]),
          );
          id = created ? (written?.value ?? written) : found.entities[0].id;
        }
      } finally {
        store.pluginMainOperation = previousMain;
      }
      return respond({
        RecordCreated: created,
        Target: { $type: 'EntityReference', logicalName: mapping.logicalName, id, name: null },
      });
    }
    case 'UpsertMultiple': {
      const targets = parameters.Targets;
      if (targets?.$type !== 'EntityCollection' || !Array.isArray(targets.entities))
        fail('Bulk SDK request requires a typed Targets EntityCollection.');
      const entities = targets.entities;
      if (!entities.length) throw emptyBulk();
      const logical = entities[0]?.logicalName;
      if (entities.some((entity) => entity?.$type !== 'Entity' || entity.logicalName !== logical))
        throw unsupportedMessage('UpsertMultiple', 'none');
      const mapping = store.resolveMapping(logical),
        filters = messageFilters(store, mapping.logicalName);
      if (filters && !filters.has('upsertmultiple')) throw unsupportedMessage('UpsertMultiple', mapping.logicalName);
      // Each target is an existing row (by its id, or by its key attributes as Upsert) or a new one.
      const plan = entities.map((target) => {
        const keys = Object.keys(target.keyAttributes ?? {}).length ? target.keyAttributes : null;
        const row = keys
          ? (store.findByKey(mapping, sdkRecordKey(store, logical, target)) ?? null)
          : (GUID.test(target.id ?? '') &&
              target.id !== EMPTY &&
              store.get(logical, target.id, { admin: true }, { skipPluginRead: true })) ||
            null;
        if (!keys) return { row, write: target };
        // By key, as Upsert: an update writes the columns it carries, a create adds the key values it lacks.
        const attributes = { ...target.attributes };
        for (const [name, value] of Object.entries(keys))
          if (!row && !Object.hasOwn(attributes, name)) attributes[name] = value;
        return {
          row,
          write: { ...target, id: row ? row[mapping.idColumn] : target.id, keyAttributes: {}, attributes },
        };
      });
      // Creates run before updates, both at the calling plug-in's depth (as Upsert's delegated writes).
      const previousMain = store.pluginMainOperation,
        delegated = callerDelegation(store);
      let createdIds = [];
      if (delegated) store.pluginMainOperation = delegated;
      try {
        const creates = plan.filter(({ row }) => !row).map(({ write }) => write),
          updates = plan.filter(({ row }) => row).map(({ write }) => write);
        if (creates.length) {
          const created = yield* awaitPluginIo(
            invoke('CreateMultiple', [{ $type: 'EntityCollection', entities: creates }]),
          );
          createdIds = created.values.map((item) => item.value);
        }
        if (updates.length)
          yield* awaitPluginIo(invoke('UpdateMultiple', [{ $type: 'EntityCollection', entities: updates }]));
      } finally {
        store.pluginMainOperation = previousMain;
      }
      let next = 0;
      return respond({
        Results: upsertResults(
          mapping.logicalName,
          plan.map(({ row }) => ({ created: !row, id: row ? row[mapping.idColumn] : createdIds[next++] })),
        ),
      });
    }
    case 'DeleteMultiple': {
      const targets = parameters.Targets;
      if (targets?.$type !== 'EntityReferenceCollection' || !Array.isArray(targets.values))
        fail('SDK DeleteMultiple requires a typed Targets EntityReferenceCollection.');
      if (!targets.values.length) throw emptyBulk();
      const refs = targets.values.map((value) => reference(value, 'Targets')),
        logical = refs[0].logicalName;
      if (refs.some((ref) => ref.logicalName !== logical)) throw unsupportedMessage('DeleteMultiple', 'none');
      const mapping = store.resolveMapping(logical),
        rows = refs.map((ref) => existing(ref, 'delete'));
      // A standard table runs DeleteMultiple's PreValidation and each target's Delete PreValidation, then refuses.
      if (!isElastic(mapping))
        yield* awaitPluginIo(
          refuseDeleteMultiple(store, {
            awaitIo: options.awaitIo,
            mapping,
            rows,
            identity,
            options: { bypassStepIds: options.bypassStepIds, bypassCustomPlugins: options.bypassCustomPlugins },
          }),
        );
      // An elastic table deletes each target and continues after a refusal, then throws the first (Web API elasticBulk).
      let firstError;
      for (const ref of refs)
        try {
          // Invoked as the plug-in's Delete: the logical name, then the reference.
          yield* awaitPluginIo(invoke('Delete', [ref.logicalName, ref]));
        } catch (error) {
          if (!(error instanceof DataError)) throw error;
          firstError ??= error;
        }
      if (firstError) throw firstError;
      return respond();
    }
    case 'Merge': {
      const target = reference(parameters.Target, 'Target');
      // The table's Merge message filter makes Merge available (native sdkMerge: none on a custom table, 0x80040800).
      if (!messageFilters(store, target.logicalName)?.has('merge'))
        throw unsupportedMessage('Merge', target.logicalName);
      const subordinate = {
        logicalName: target.logicalName,
        id: parameters.SubordinateId?.$type === 'Guid' ? parameters.SubordinateId.value : null,
      };
      const content = parameters.UpdateContent;
      if (!GUID.test(subordinate.id ?? ''))
        fail('SDK Merge requires a SubordinateId Guid of another record.', 'InvalidArgument', 400, {
          innerCode: '0x80040203',
        });
      if (same(subordinate.id, target.id))
        mergeFault('0x80045305', 'Merge cannot be performed on master and sub-entities that are identical.');
      if (content != null && content.$type !== 'Entity') fail('SDK Merge UpdateContent requires an Entity.');
      if (typeof parameters.PerformParentingChecks !== 'boolean')
        fail('The PerformParentingChecks parameter is required.', 'InvalidArgument', 400, { innerCode: '0x80040203' });
      const mapping = store.resolveMapping(target.logicalName),
        targetRow = existing(target, 'update'),
        subordinateRow = existing(subordinate, 'update');
      if (profile.dataverseSecurity && profile.dataverseSecurity !== 'system')
        requireMergePrivilege(
          store,
          store.recordPipeline.organizationApi.principals,
          profile.dataverseSecurity,
          target.logicalName,
        );
      const values = Object.fromEntries(
        Object.entries(sdkValueToRecord(content ?? { $type: 'Entity', attributes: {} })).filter(
          ([column]) => column !== mapping.idColumn,
        ),
      );
      // The main operation is the Web API Merge's (dataverse-record-messages.mjs): the same changes, as Updates.
      yield* named(
        {
          Target: parameters.Target,
          SubordinateId: parameters.SubordinateId,
          UpdateContent: content,
          PerformParentingChecks: parameters.PerformParentingChecks,
        },
        target,
        () => {
          const changes = mergeChanges(store, mapping, targetRow, subordinateRow, {
            content: values,
            performParentingChecks: parameters.PerformParentingChecks,
          });
          return writeMerge(
            store,
            { mapping, changes, identity, awaitIo: options.awaitIo },
            {
              update: (id, data) => innerUpdate({ logicalName: target.logicalName, id }, data),
              moveChild: ({ childMapping, row, rel }) =>
                innerUpdate(
                  { logicalName: childMapping.logicalName, id: row[childMapping.idColumn] },
                  { [rel.to]: { id: target.id, logical_name: mapping.logicalName } },
                ),
            },
          );
        },
        // An image registered on SubordinateId holds the subordinate row (native mergeAccount).
        { SubordinateId: subordinate.id },
      );
      return respond();
    }
  }
}

const SYSTEM_PARAMETERS = new Set([
  'tag',
  'BypassCustomPluginExecution',
  'BypassBusinessLogicExecution',
  'BypassBusinessLogicExecutionStepIds',
]);
const ODATA_TYPE = /^#?(?:Microsoft\.Dynamics\.CRM\.|mscrm\.)/;

/**
 * An SDK value for a Web API (or SOAP-relayed) message parameter that has no typed parameter metadata here: GUID text as a
 * Guid, an @odata.type object as an EntityReference when it names only its key (else an Entity), other JSON as it is.
 * ponytail: no CSDL-typed conversion (Int64, Decimal, DateTime, Money arrive as their JSON form). Upgrade: map the
 * operation's declared Edm parameter types.
 */
function linkedRow(value) {
  const tail = /\(([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)$/i.exec(value);
  if (!tail) return null;
  let start = tail.index;
  while (start > 0 && /\w/.test(value[start - 1])) start--;
  while (start < tail.index && !/[a-z_]/i.test(value[start])) start++;
  return start < tail.index ? [undefined, value.slice(start, tail.index), tail[1]] : null;
}
function entryValue(store, value) {
  if (typeof value === 'string' && GUID.test(value)) return { $type: 'Guid', value };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  // An @odata.id reference (a function's parameter alias) names its row by entity set and key.
  const linked = linkedRow(typeof value['@odata.id'] === 'string' ? value['@odata.id'] : '');
  if (linked)
    return {
      $type: 'EntityReference',
      logicalName: store.resolveMapping(linked[1]).logicalName,
      id: linked[2].toLowerCase(),
      name: null,
    };
  const type = value['@odata.type'];
  if (typeof type !== 'string') return cloneStateData(value);
  const mapping = store.resolveMapping(type.replace(ODATA_TYPE, ''));
  const columns = Object.fromEntries(Object.entries(value).filter(([name]) => !name.includes('@')));
  const id = columns[mapping.idColumn];
  if (Object.keys(columns).length === 1 && id != null)
    return { $type: 'EntityReference', logicalName: mapping.logicalName, id, name: null };
  return recordToSdkEntity(store, mapping.logicalName, columns);
}

// An SDK request value as the Web API body or function parameter value of the same operation.
function sdkToWebValue(store, value) {
  if (Array.isArray(value)) return value.map((item) => sdkToWebValue(store, item));
  if (!value || typeof value !== 'object') return value;
  switch (value.$type) {
    case 'Guid':
    case 'DateTime':
      return value.value;
    case 'OptionSetValue':
      return value.value;
    case 'Money':
    case 'Decimal':
    case 'Int64':
    case 'Double':
      return Number(value.value);
    case 'EntityReference':
      return { '@odata.id': `${store.resolveMapping(value.logicalName).entitySet}(${value.id})` };
    case 'Entity':
      return {
        '@odata.type': `#Microsoft.Dynamics.CRM.${value.logicalName}`,
        ...Object.fromEntries(Object.entries(value.attributes ?? {}).map(([k, v]) => [k, sdkToWebValue(store, v)])),
      };
    case 'EntityReferenceCollection':
    case 'GuidArray':
    case 'PrimitiveArray':
    case 'Array':
    case 'SdkArray':
      return (value.values ?? []).map((item) => sdkToWebValue(store, item));
    default:
      return cloneStateData(value);
  }
}
// The SDK value of a response property from the platform contract's Edm type (dataverse-operation-contracts.mjs).
const RESPONSE_TYPES = new Map(
  PLATFORM_TYPES.filter(([tag, attributes]) => tag === 'ComplexType' && attributes.Name.endsWith('Response')).map(
    ([, attributes, ...members]) => [
      attributes.Name,
      new Map(members.filter(([tag]) => tag === 'Property').map(([, member]) => [member.Name, member.Type])),
    ],
  ),
);
function webToSdkValue(store, type, value) {
  if (value == null) return null;
  switch (type) {
    case 'Edm.DateTimeOffset':
    case 'Edm.Date':
      return { $type: 'DateTime', value: new Date(value).toISOString() };
    case 'Edm.Guid':
      return { $type: 'Guid', value: String(value) };
    case 'Edm.Decimal':
      return { $type: 'Decimal', value: String(value) };
    case 'Edm.Int64':
      return { $type: 'Int64', value: String(value) };
    case 'Edm.Double':
      return { $type: 'Double', value: Number(value) };
    case 'Edm.Int32':
    case 'Edm.Boolean':
    case 'Edm.String':
      return value;
    default:
      return entryParameters(store, { value }).value ?? null;
  }
}

// Microsoft.Crm.Sdk.Messages requests whose Web API operation is bound to a row the request names by another parameter
// (bound: [table, parameter]; the official request classes AddMembersTeamRequest TeamId/MemberIds, SendEmailRequest
// EmailId, ...), or whose parameters the Web API names differently (body: the Web API values of the SDK parameters).
const memberBody = ({ MemberIds }) => ({
  Members: (Array.isArray(MemberIds) ? MemberIds : (MemberIds?.values ?? [])).map((item) => ({
    '@odata.type': 'Microsoft.Dynamics.CRM.systemuser',
    systemuserid: item?.value ?? item,
  })),
});
// A request that names a row by its Guid where the Web API operation takes a reference to it.
const rowBody =
  (parameter, table) =>
  ({ [`${parameter}Id`]: id, ...rest }) => ({
    ...rest,
    ...(id == null
      ? {}
      : { [parameter]: { '@odata.type': `Microsoft.Dynamics.CRM.${table}`, [`${table}id`]: id.value ?? id } }),
  });
const SDK_REQUESTS = {
  AddMembersTeam: { bound: ['team', 'TeamId'], body: memberBody },
  RemoveMembersTeam: { bound: ['team', 'TeamId'], body: memberBody },
  RetrieveTeamPrivileges: { bound: ['team', 'TeamId'] },
  SendEmail: { bound: ['email', 'EmailId'] },
  DeliverPromoteEmail: { bound: ['email', 'EmailId'] },
  AddToQueue: { bound: ['queue', 'DestinationQueueId'], body: rowBody('SourceQueue', 'queue') },
  AddPrivilegesRole: { bound: ['role', 'RoleId'] },
  ReplacePrivilegesRole: { bound: ['role', 'RoleId'] },
  RemovePrivilegeRole: { bound: ['role', 'RoleId'], body: rowBody('Privilege', 'privilege') },
  AddUserToRecordTeam: { bound: ['systemuser', 'SystemUserId'], body: rowBody('TeamTemplate', 'teamtemplate') },
  RemoveUserFromRecordTeam: { bound: ['systemuser', 'SystemUserId'], body: rowBody('TeamTemplate', 'teamtemplate') },
  CopySystemForm: {
    bound: ['systemform', 'SourceId'],
    response: (_store, body) => ({ Id: { $type: 'Guid', value: body.formid } }),
  },
  // The Web API answers the new record's data as its body; InitializeFromResponse carries it as Entity.
  InitializeFrom: { response: (store, body, parameters) => ({ Entity: initializedEntity(store, body, parameters) }) },
};
/** How the Microsoft.Crm.Sdk.Messages request of this name maps to its Web API operation: { bound, body, response }, if it differs. */
export const sdkRequestContract = (name) => (Object.hasOwn(SDK_REQUESTS, name) ? SDK_REQUESTS[name] : undefined);
function registeredOperation(api, name, target) {
  const find = (kind, binding) => api.registry.find({ name, kind, binding, entity: target?.logicalName ?? undefined });
  return (
    (target && (find('action', 'entity') ?? find('function', 'entity'))) ??
    find('action', 'unbound') ??
    find('function', 'unbound')
  );
}

function operationUser(store, profile) {
  return profile.dataverseSecurity && profile.dataverseSecurity !== 'system'
    ? profile.dataverseSecurity
    : (store.tableRows('systemuser').find((row) => same(row.systemuserid, profile.userId)) ?? {
        systemuserid: profile.userId,
      });
}

function operationValues(store, contract, parameters, op) {
  return Object.fromEntries(
    Object.entries(contract?.body ? contract.body(parameters) : parameters)
      .filter(
        ([key]) =>
          !SYSTEM_PARAMETERS.has(key) &&
          key !== contract?.bound?.[1] &&
          !(op.binding === 'entity' && !contract?.bound && key === 'Target'),
      )
      .map(([key, value]) => [key, sdkToWebValue(store, value)]),
  );
}

function operationBound(store, target, op) {
  if (op.binding !== 'entity') return undefined;
  const mapping = store.resolveMapping(target.logicalName),
    row = store.get(target.logicalName, target.id, { admin: true }, { skipPluginRead: true });
  if (!row)
    fail(`${target.logicalName} With Id = ${target.id} Does Not Exist`, 'NotFound', 404, { innerCode: '0x80040217' });
  return { mapping, id: target.id, row };
}

function initializedEntity(store, body, parameters) {
  const logical = String(parameters.TargetEntityName ?? ''),
    values = {};
  for (const [key, value] of Object.entries(body)) {
    const bind = /^(\w+)@odata\.bind$/.exec(key);
    if (!bind) {
      if (!key.startsWith('@')) values[key] = value;
      continue;
    }
    // A bound navigation names the lookup column it sets (dataverse-record-messages.mjs initializeFrom).
    const reference = /^\/?(\w+)\(([^)]+)\)$/.exec(String(value));
    const rel = store.resolveMapping(logical).relationships?.[bind[1]];
    if (!reference) continue;
    const target = store.resolveMapping(reference[1]);
    values[rel?.from ?? bind[1]] = { id: reference[2], logical_name: target.logicalName };
  }
  return recordToSdkEntity(store, logical, values);
}

const asynchronousOperation = (name) =>
  new DataError(
    `The ${name} operation is asynchronous; a plug-in's synchronous SDK Execute cannot wait for it.`,
    501,
    'LocalPluginSdkUnsupported',
  );
// An async function, or one bound with bind: refused before the message's steps and the handler run.
const isAsyncHandler = (handler) => handler[Symbol.toStringTag] === 'AsyncFunction';

// Runs an operation's handler for a caller that cannot wait. Any other handler that answers a promise, or opens a store
// transaction (whose answer is one), is refused when it does: its execution is closed, so what it does later cannot
// reach the organization either.
function answerNow(store, name, run) {
  const refusal = () => asynchronousOperation(name);
  const execution = pluginExecutionLifetime(store, undefined, undefined, { refuseTransaction: refusal });
  let answer;
  try {
    answer = execution.run(run);
  } catch (error) {
    execution.close('refused');
    throw error;
  }
  if (typeof answer?.then === 'function') {
    execution.close('refused');
    Promise.resolve(answer).catch(() => {});
    throw refusal();
  }
  execution.answered();
  return answer;
}

/**
 * IOrganizationService.Execute of a message that is a registered Web API action or function of the same name (its
 * Microsoft.Crm.Sdk.Messages request): the message's pipeline runs at the caller's depth + 1 (PreValidation,
 * PreOperation, main, PostOperation, committed asynchronous event) around the operation's own handler, which receives
 * the request parameters as its body (action) or function parameters, Target as the bound row, and the run-as user.
 * Answers the response typed from the platform contract's <Name>Response, or undefined when no operation has the name.
 * A handler that answers a promise (one awaiting a store transaction) cannot finish inside the synchronous SDK call.
 */
export function executeOperationSdkMessage({ store, profile, request, parameters, options = {} }) {
  const api = store.recordPipeline?.organizationApi,
    name = request.requestName,
    contract = sdkRequestContract(name);
  if (!api?.registry) return undefined;
  const boundId = contract?.bound && parameters[contract.bound[1]];
  if (contract?.bound && (boundId?.$type !== 'Guid' || !GUID.test(boundId.value ?? '')))
    fail(`SDK ${name} requires the ${contract.bound[1]} Guid.`, 'InvalidArgument', 400, { innerCode: '0x80040203' });
  let target;
  if (boundId) target = { $type: 'EntityReference', logicalName: contract.bound[0], id: boundId.value, name: null };
  else if (parameters.Target?.$type === 'EntityReference') target = parameters.Target;
  else target = null;
  const op = registeredOperation(api, name, target);
  if (!op?.main) return undefined;
  const user = operationUser(store, profile);
  const identity = { id: user.systemuserid, systemUserId: user.systemuserid, admin: true };
  const values = operationValues(store, contract, parameters, op);
  const bound = operationBound(store, target, op);
  if (isAsyncHandler(op.main)) throw asynchronousOperation(name);
  const origin = api.origin ?? 'http://localhost',
    version = 'v9.2',
    url = new URL(`${origin}/api/data/${version}/${name}`);
  const context = {
    method: op.kind === 'function' ? 'GET' : 'POST',
    url,
    origin,
    version,
    headers: {},
    user,
    caller: user,
    identity,
    ...(op.kind === 'function' ? { params: values, functionParameters: values } : { body: values }),
    ...(bound ? { target: bound } : {}),
    bypassStepIds: options.bypassStepIds,
    bypassCustomPlugins: options.bypassCustomPlugins === true,
    bypassCustomAsync: options.bypassCustomAsync === true,
  };
  const responseTypes = RESPONSE_TYPES.get(`${name}Response`) ?? new Map();
  // The response carries the outputs as PostOperation leaves them.
  // A handler's synchronous variant (registration sdk) writes inside the caller's transaction, as an SDK record write does.
  context.sdkWrite = (fn) =>
    store.sdkMutation(() => {
      store.promoteRowTransaction();
      return fn();
    });
  const results = runMessagePipeline(store, {
    awaitIo: options.awaitIo,
    // The request's sdkmessage (AddMembersTeam runs AddMembers: dataverse-sdk-message-catalogue.mjs).
    message: requestMessage(name),
    entity: target?.logicalName ?? 'none',
    id: target?.id,
    inputs: {
      ...Object.fromEntries(Object.entries(parameters).filter(([key]) => !SYSTEM_PARAMETERS.has(key))),
      ...(options.sdkFromSandbox === true ? { FromSandbox: true } : {}),
    },
    identity,
    bypassStepIds: options.bypassStepIds,
    bypassCustomPlugins: options.bypassCustomPlugins === true,
    bypassCustomAsync: options.bypassCustomAsync === true,
    main: () => {
      const answer = answerNow(store, name, () => op.main(context));
      const body = answer?.body && typeof answer.body === 'object' && !Buffer.isBuffer(answer.body) ? answer.body : {};
      if (contract?.response) return contract.response(store, body, parameters);
      return Object.fromEntries(
        Object.entries(body)
          .filter(([key]) => !key.startsWith('@'))
          .map(([key, value]) => [key, webToSdkValue(store, responseTypes.get(key), value)]),
      );
    },
  });
  const response = (values) => ({ $type: 'OrganizationResponse', responseName: name, results: values ?? {} });
  return typeof results?.then === 'function' ? results.then(response) : response(results);
}

/** The typed InputParameters of an entry point's request values (system parameters and annotations left out). */
export function entryParameters(store, values = {}) {
  return Object.fromEntries(
    Object.entries(values ?? {})
      .filter(([name]) => !name.startsWith('@') && !name.includes('@odata.') && !SYSTEM_PARAMETERS.has(name))
      .map(([name, value]) => [name, entryValue(store, value)]),
  );
}

/** Whether an entry point of the message has a registered step to run for the request table (entity; else the request's Target). */
export const entryMessageActive = (store, message, entity, context = {}) =>
  Boolean(pluginEntryStep(store, message, context, entity));

/**
 * Runs a named message that a Web API action or function, or a SOAP request, invokes through its plug-in pipeline at the
 * request's depth (PreValidation, PreOperation, main(), PostOperation, the committed asynchronous event), as the SDK
 * path does (executePlatformSdkMessage). main may answer a promise; it answers the message's typed outputs. The entry
 * point's request identity, Accept-Language and bypass choices apply. Answers a promise of the outputs.
 */
export async function runEntryMessage(store, { message, entity, id, inputs, context = {}, main, imageRecords }) {
  const header = (name) => context.headers?.get?.(name) ?? context.headers?.[name];
  return runMessagePipeline(store, {
    awaitIo: true,
    message,
    entity: entity ?? 'none',
    id,
    inputs,
    identity: context.identity ?? {},
    acceptLanguage: header('accept-language') ?? context.identity?.dataverse?.acceptLanguage ?? '',
    bypassStepIds: context.bypassStepIds,
    bypassCustomPlugins: context.bypassCustomPlugins === true,
    bypassCustomAsync: context.bypassCustomAsync === true,
    // The access reads run outside the automatic transaction, as on the SDK path (native sdkMessages).
    autoTransact: !['RetrievePrincipalAccess', 'RetrieveSharedPrincipalsAndAccess'].includes(message),
    imageRecords,
    main,
  });
}

// Never copied by a merge: ownership, audit and state columns.
const MERGE_SYSTEM_COLUMNS = new Set([
  'createdby',
  'createdon',
  'createdonbehalfby',
  'modifiedby',
  'modifiedon',
  'modifiedonbehalfby',
  'ownerid',
  'owninguser',
  'owningteam',
  'owningbusinessunit',
  'versionnumber',
  'statecode',
  'statuscode',
  'masterid',
]);
const refOf = (value) => (value !== null && typeof value === 'object' ? value.id : value);

// Microsoft Learn web service error codes, Merge* and NoIncidentMergeHavingSameParent.
function mergeFault(innerCode, message) {
  fail(message, 'InvalidRequest', 400, { innerCode });
}

function checkMergeParent(left, right) {
  if (refOf(right) == null) return;
  if (refOf(left) == null) mergeFault('0x80045317', 'Merge warning: sub-entity might lose parenting.');
  const differentTypes = left.logical_name && right.logical_name && !same(left.logical_name, right.logical_name);
  if (!same(refOf(left), refOf(right)) || differentTypes)
    mergeFault('0x80045316', 'Merge warning: sub-entity will be differently parented.');
}

function checkMergeParents(logicalName, relationships, targetRow, subRow, parentingChecks) {
  if (logicalName === 'incident') {
    const left = refOf(targetRow.parentcaseid);
    const right = refOf(subRow.parentcaseid);
    if (left && right && !same(left, right))
      mergeFault('0x8003f450', 'Child cases having different parent case associated can not be merged.');
    return;
  }
  if (!parentingChecks) return;
  if (logicalName === 'account') return checkMergeParent(targetRow.parentaccountid, subRow.parentaccountid);
  if (logicalName === 'contact') return checkMergeParent(targetRow.parentcustomerid, subRow.parentcustomerid);
  // Other SDK tables can expose Merge through their message filter. Keep the existing different-parent check.
  for (const [nav, rel] of relationships) {
    if (rel.many || rel.entity !== logicalName) continue;
    const column = rel.from ?? nav;
    if (refOf(targetRow[column]) != null) checkMergeParent(targetRow[column], subRow[column]);
  }
}

function checkMergeHierarchy(store, mapping, targetRow, subRow, updates, boundParent) {
  const { logicalName, idColumn } = mapping;
  const column = logicalName === 'account' ? 'parentaccountid' : 'parentcustomerid';
  const parentId = (value) => (value?.logical_name && !same(value.logical_name, logicalName) ? null : refOf(value));
  const parent = Object.hasOwn(updates, column) ? updates[column] : targetRow[column];
  let next = parentId(boundParent === undefined ? parent : boundParent);
  if (!next) return;
  // Reparenting the subordinate's children can also put the surviving row under itself.
  const visited = new Set([targetRow[idColumn], subRow[idColumn]].map((id) => String(id).toLowerCase()));
  const rows = store.tableRows(logicalName);
  while (next) {
    const key = String(next).toLowerCase();
    if (visited.has(key)) {
      if (logicalName === 'contact') mergeFault('0x80040509', 'Loop exists in the contacts hierarchy.');
      mergeFault('0x80045300', 'Merge could create cyclical parenting.');
    }
    visited.add(key);
    next = parentId(rows[store.rowIndex(mapping, rows, next)]?.[column]);
  }
}

function checkMergeRecords(store, mapping, targetRow, subRow) {
  const { logicalName, idColumn } = mapping;
  if (!['account', 'contact', 'lead', 'incident'].includes(logicalName)) return;
  if (Number(scalar(targetRow.statecode) ?? 0) !== 0 || Number(scalar(subRow.statecode) ?? 0) !== 0)
    mergeFault('0x80045304', 'Merge cannot be performed on entity that is inactive.');
  if (logicalName !== 'account' && logicalName !== 'contact') return;
  const active = store
    .tableRows('quote')
    .some(
      (quote) =>
        Number(scalar(quote.statecode)) === 1 &&
        same(quote.customerid?.logical_name, logicalName) &&
        same(refOf(quote.customerid), subRow[idColumn]),
    );
  if (active) mergeFault('0x80045302', 'Merge cannot be performed on sub-entity that has active quote.');
}

function mergeDeactivation(mapping, definition) {
  // Cases are canceled as Merged. Leads are disqualified using the configured default status for that state.
  if (mapping.logicalName === 'incident') return { statecode: 2, statuscode: 2000 };
  const statecode = mapping.logicalName === 'lead' ? 2 : 1;
  const facts = (field) => ({ ...field, ...field?.columnMetadata });
  const state = facts(definition('statecode'));
  const explicit =
    (state.states ?? state.options ?? []).find((option) => Number(option.value) === statecode)?.defaultStatus ??
    mapping.stateStatusDefaults?.[statecode];
  if (explicit != null) return { statecode, statuscode: explicit };
  const status = facts(definition('statuscode'));
  const reasons = (status.statuses ?? status.options ?? []).filter((option) => Number(option.state) === statecode);
  if (reasons.length === 1) return { statecode, statuscode: reasons[0].value };
  if (mapping.logicalName === 'lead') return { statecode, statuscode: 4 };
  return { statecode };
}

function mergeChildren(store, relationships, mapping, subRow, idColumn) {
  const children = [];
  for (const [, rel] of relationships) {
    // Only a relationship whose Merge cascades moves its rows (Learn: Cascade, the only option on a mergeable table).
    // A system job regarding the subordinate is not a child record the merge moves (native mergeAccount: the Merge
    // answers 204 while the scenario's asynchronous jobs still wait, and they run afterwards).
    if (
      !rel.many ||
      rel.intersect ||
      cascadeAction(rel.cascade, 'merge') === 'NoCascade' ||
      rel.entity === 'asyncoperation'
    )
      continue;
    const childMapping = store.resolveMapping(rel.entity);
    for (const row of store.tableRows(childMapping.logicalName)) {
      const type = row[rel.to]?.logical_name;
      if (type && !same(type, mapping.logicalName)) continue;
      const left = refOf(row[rel.to]),
        right = refOf(subRow[rel.from ?? idColumn]);
      if (left != null && right != null && same(left, right)) children.push({ childMapping, row, rel });
    }
  }
  return children;
}

/**
 * The writes of a Merge main operation, for the Web API and the SDK (recorded native mergeAccount): target gets the
 * subordinate's values it lacks and content (the UpdateContent columns; an incident merge ignores them), the subordinate
 * is deactivated (the inactive state with its default status) and then marked merged into the target (masterid and
 * merged, when declared), and the child rows of every relationship whose Merge cascades ({ childMapping, row, rel };
 * rel.to is the child's lookup column) move to the target. Optional parenting checks warn about a changed or lost
 * parent. They cannot disable the hierarchy rules. metadataFields: the runtime column definitions (Web API).
 */
export function mergeChanges(
  store,
  mapping,
  targetRow,
  subRow,
  { content = {}, performParentingChecks = false, metadataFields, boundParent } = {},
) {
  const { idColumn } = mapping,
    fields = mapping.fields ?? {},
    relationships = Object.entries(relationshipsOf(store, mapping.logicalName, mapping.relationships));
  checkMergeRecords(store, mapping, targetRow, subRow);
  checkMergeParents(mapping.logicalName, relationships, targetRow, subRow, performParentingChecks);
  const copied = Object.fromEntries(
    Object.keys(fields)
      .filter(
        (name) =>
          name !== idColumn && !MERGE_SYSTEM_COLUMNS.has(name) && subRow[name] != null && targetRow[name] == null,
      )
      .map((name) => [name, subRow[name]]),
  );
  // Exported metadata nests column facts under columnMetadata; runtime definitions may hold them at the top level.
  const definition = (column) => store.fieldDefinition(mapping.logicalName, column, metadataFields);
  const declared = (column) => Object.hasOwn(fields, column) || Boolean(definition(column));
  const target = mapping.logicalName === 'incident' ? copied : { ...copied, ...content };
  if (mapping.logicalName === 'account' || mapping.logicalName === 'contact')
    checkMergeHierarchy(store, mapping, targetRow, subRow, target, boundParent);
  const children = mergeChildren(store, relationships, mapping, subRow, idColumn);
  return {
    targetId: targetRow[idColumn],
    subordinateId: subRow[idColumn],
    target,
    deactivation: mergeDeactivation(mapping, definition),
    mergedMark: {
      ...(declared('masterid') ? { masterid: { id: targetRow[idColumn], logical_name: mapping.logicalName } } : {}),
      ...(declared('merged') ? { merged: true } : {}),
    },
    children,
  };
}

/**
 * Runs the writes of mergeChanges in the native order (recorded native mergeAccount): the target only when it gains
 * values, the subordinate's deactivating Update, the platform's internal stage-50 reads of it (runMergeDeactivationReads),
 * the merged mark, then each child move. update(id, values) writes a row of the merged table and moveChild(child) a child
 * row; both are synchronous (SDK) or answer promises (Web API), and so does this.
 */
export function writeMerge(store, { mapping, changes, identity, awaitIo }, { update, moveChild }) {
  const targetId = changes.targetId,
    subordinateId = changes.subordinateId;
  const steps = [];
  if (Object.keys(changes.target).length) steps.push(() => update(targetId, changes.target));
  steps.push(() => update(subordinateId, changes.deactivation));
  if (store.pluginPipeline)
    steps.push(() => {
      const after = store.tableRows(mapping.logicalName).find((row) => same(row[mapping.idColumn], subordinateId));
      return drivePluginIo(
        runMergeDeactivationReads(store, {
          awaitIo,
          mapping,
          row: after,
          target: Object.fromEntries(
            [...Object.keys(changes.deactivation), 'modifiedon', 'modifiedby', 'modifiedonbehalfby']
              .filter((name) => Object.hasOwn(after, name))
              .map((name) => [name, after[name]]),
          ),
          identity,
        }),
      );
    });
  if (Object.keys(changes.mergedMark).length) steps.push(() => update(subordinateId, changes.mergedMark));
  for (const child of changes.children) steps.push(() => moveChild(child));
  // The row that stays holds the newer version of the two (live gaps ops.merge-accounts, both recordings).
  steps.push(() => {
    const row = store.tableRows(mapping.logicalName).find((item) => same(item[mapping.idColumn], targetId));
    if (store.state.rowVersion != null && row?.versionnumber != null) row.versionnumber = nextRowVersion(store);
  });
  return steps.reduce(
    (previous, step) => (typeof previous?.then === 'function' ? previous.then(step) : step()),
    undefined,
  );
}

/**
 * The platform's refusal of a message on a table whose message filters lack it, or of a bulk message whose targets are
 * not one table (recorded native fault 0x80040800; the Web API's boundAction gives the same text for a mixed table).
 */
function unsupportedMessage(message, logical) {
  return new DataError(
    `The '${message}' method does not support entities of type '${logical}'. MessageProcessorCache returned MessageProcessor.Empty. `,
    400,
    `${message}Unsupported`,
    { innerCode: '0x80040800' },
  );
}

/** A bulk message without targets (recorded native fault 0x80040216). */
function emptyBulk() {
  return new DataError('Custom state is not set for entity type crmbaseentity.', 400, 'InvalidRequest', {
    innerCode: '0x80040216',
  });
}

/**
 * The RetrieveExchangeRate the platform's MultiCurrencyPlugin issues at internal stage 25 of a Create or Update that
 * writes a money value (recorded native crud and currency): PreOperation and PostOperation (no PreValidation, even with a
 * registered step) inside the issuer's transaction, at its depth and request, executing as SYSTEM for the caller, with
 * TransactionCurrencyId as the only input and the ExchangeRate output already present at PreOperation; the asynchronous
 * steps queue once the issuer commits. ParentContext is the issuer's PreOperation context reported as stage 25
 * (plugin-internal-stage.mjs). Answers the ExchangeRate the message ends with (a PostOperation step may replace it).
 * A CreateMultiple runs it once per request (dataverse-currency.mjs bulkRates; bulk names the issuing contexts): its
 * parent is the last record's Create/20 step context, under the last CreateMultiple/20 step context reported as stage 25
 * (native currency, both captures).
 */
export function runRetrieveExchangeRate(
  store,
  {
    mapping,
    operation: issuer = 'create',
    row,
    previous = null,
    target,
    currencyId,
    rate,
    identity,
    options = {},
    bulk = null,
  },
) {
  const issuerMessage = issuer === 'update' ? 'Update' : 'Create';
  const entity = 'transactioncurrency',
    operation = 'retrieveexchangerate',
    bypass = { bypassStepIds: options.bypassStepIds, bypassCustomPlugins: options.bypassCustomPlugins === true };
  if (!store.pluginPipeline || !store.pluginPipelineActive({ entity, operation, ...bypass })) return rate;
  const system = store.tableRows('systemuser').find((user) => user.fullname === 'SYSTEM')?.systemuserid;
  const callerId = identity?.systemUserId ?? identity?.id ?? null,
    executing = system ?? callerId;
  const issuing = bulk ? bulk.frame : (store.pluginFrames?.get(row) ?? {}),
    outer = issuing.delegatedParentContext ?? store.pluginParentContext ?? pluginInvocationSdkParent(store) ?? null,
    depth = issuing.operationDepth ?? nextOperationDepth(store);
  issuing.callerIdentity ??= identity;
  initializePluginOperation(issuing, store, outer, { requestId: issuing.suppliedRequestId ?? store.pluginRequestId });
  const guid = (value) => ({ $type: 'Guid', value });
  const stepReference = (step) =>
    step && { $type: 'EntityReference', logicalName: 'sdkmessageprocessingstep', id: step.id, name: step.name ?? null };
  const id = row[mapping.idColumn],
    owner = stepReference(bulk?.step) ?? internalStepReference('MultiCurrencyPlugin', issuerMessage),
    initiating = outer?.values?.InitiatingUserId ?? guid(callerId ?? executing);
  // The issuing Create's PreOperation context for steps that are not CLR (a CLR step builds the full one itself).
  const createValues = {
    MessageName: issuerMessage,
    PrimaryEntityName: mapping.logicalName,
    SecondaryEntityName: 'none',
    PrimaryEntityId: guid(id),
    Stage: bulk ? 20 : 25,
    Mode: 0,
    Depth: depth,
    IsInTransaction: true,
    IsolationMode: 2,
    UserId: guid(executing),
    InitiatingUserId: initiating,
    RequestId: guid(issuing.requestId),
    OperationId: guid(issuing.operationId),
    CorrelationId: guid(issuing.correlationId),
    OperationCreatedOn: cloneStateData(issuing.createdOnWire),
    InputParameters: {
      $type: 'ParameterCollection',
      values: { Target: recordToSdkEntity(store, mapping.logicalName, { ...target, [mapping.idColumn]: id }) },
    },
    OutputParameters: { $type: 'ParameterCollection', values: {} },
    SharedVariables: cloneStateData(issuing.sharedVariables ?? { $type: 'ParameterCollection', values: {} }),
    PreEntityImages: { $type: 'EntityImageCollection', values: {} },
    PostEntityImages: { $type: 'EntityImageCollection', values: {} },
    OwningExtension: owner,
  };
  // A CreateMultiple's: its last PreOperation step context reported as stage 25, with the request's Targets.
  const bulkLevel = bulk && {
    $type: 'ExecutionContext',
    values: {
      ...createValues,
      MessageName: 'CreateMultiple',
      PrimaryEntityId: guid(EMPTY),
      Stage: 25,
      UserId: initiating,
      InputParameters: {
        $type: 'ParameterCollection',
        values: {
          Targets: { $type: 'EntityCollection', entityName: mapping.logicalName, entities: bulk.bulk.targets },
        },
      },
      SharedVariables: cloneStateData(bulk.bulk.frame.sharedVariables ?? { $type: 'ParameterCollection', values: {} }),
      OwningExtension: stepReference(bulk.bulk.step) ?? internalStepReference('MultiCurrencyPlugin', 'CreateMultiple'),
      ParentContext: outer,
    },
  };
  createValues.ParentContext =
    bulkLevel ||
    mainOperationParent({
      frame: issuing,
      context: { ...createValues, ParentContext: outer },
      parent: outer,
      userId: executing,
      objectId: () => EMPTY,
      inputs: () => ({
        ...cloneStateData(issuing.mainOperationInputs ?? {}),
        Target: recordToSdkEntity(
          store,
          mapping.logicalName,
          { ...(issuing.mainOperationTarget ?? target), [mapping.idColumn]: id },
          { allColumns: false, columns: [...Object.keys(issuing.mainOperationTarget ?? target), mapping.idColumn] },
        ),
      }),
    });
  const record = { [store.resolveMapping(entity).idColumn]: EMPTY };
  setInternalStageSource(record, {
    entity: mapping.logicalName,
    operation: issuer,
    message: issuerMessage,
    previous,
    target,
    record: row,
    frame: issuing,
    stage: bulk ? 20 : 25,
    owner: 'MultiCurrencyPlugin',
    userId: executing,
    ...(bulk ? { step: bulk.step, bulk: bulk.bulk } : {}),
  });
  const exchangeRate = (value) => ({ $type: 'Decimal', value: Number(value).toFixed(12) });
  // SYSTEM executes through the pipeline identity; the caller stays the initiating user (an SDK run-as user, which
  // store.pluginExecutionUserId models, would initiate too).
  {
    const outputs = runMessagePipeline(store, {
      message: 'RetrieveExchangeRate',
      entity,
      record,
      inputs: { TransactionCurrencyId: guid(currencyId) },
      outputs: { ExchangeRate: exchangeRate(rate) },
      // The caller's request facts stay (application, user agent); SYSTEM executes, also the asynchronous steps.
      identity: { ...identity, id: executing, systemUserId: executing, admin: true },
      depth,
      acceptLanguage: issuing.sharedVariables?.values?.AcceptLang ?? options.pluginAcceptLanguage ?? '',
      ...bypass,
      bypassCustomAsync: options.bypassCustomAsync === true,
      preValidation: false,
      inputTag: false,
      frame: {
        requestId: issuing.requestId,
        operationId: issuing.operationId,
        correlationId: issuing.correlationId,
        createdOn: issuing.createdOn,
        createdOnWire: cloneStateData(issuing.createdOnWire),
        delegatedParentContext: { $type: 'ExecutionContext', values: createValues },
        delegatedDepth: depth,
        exactDepth: true,
      },
      main: () => ({ ExchangeRate: exchangeRate(rate) }),
    });
    const answered = Number(outputs?.ExchangeRate?.value ?? outputs?.ExchangeRate);
    return Number.isFinite(answered) && answered > 0 ? answered : rate;
  }
}

/**
 * The platform's internal stage-50 step of the Merge's subordinate deactivation ("Update of acton card for account",
 * recorded native mergeAccount events 25-30 in both captures): after the deactivating Update's PostOperation, as SYSTEM
 * for the caller and inside the Merge's transaction, it runs a RetrieveMultiple of the subordinate's open action cards
 * and a Retrieve of the subordinate (all columns), each through its read pipeline (10/20/40 and its asynchronous
 * steps). Their ParentContext is Update/50 < Merge/30, every level at one below the Merge's depth, sharing its request.
 * `row` is the subordinate after the Update (`target`: the Update's Target columns). A Merge without its own pipeline
 * (no Merge step) has no main-operation frame to report, so its reads run without that parent chain.
 * ponytail: the Update/50 frame carries no Context4 image collections; native lists the Update's PreBusinessEntity and
 * AsynchronousStepPrimaryName there.
 */
function* runMergeDeactivationReads(store, { mapping, row, target, identity, awaitIo }) {
  const id = row[mapping.idColumn],
    guid = (value) => ({ $type: 'Guid', value });
  const system = store.tableRows('systemuser').find((user) => user.fullname === 'SYSTEM')?.systemuserid;
  const callerId = identity?.systemUserId ?? identity?.id ?? null,
    executing = system ?? callerId;
  const merge = store.pluginMainOperation?.namedMessage ? store.pluginMainOperation : null;
  const depth = (merge?.depth ?? nextOperationDepth(store) - 1) + 1;
  // Local organizations hold no action cards; the platform table the query reads exists empty.
  store.state.tables.actioncard ??= [];
  let delegated = null;
  if (merge) {
    const mergeValues = merge.context.values,
      initiating = guid(executing);
    const parent = {
      $type: 'ExecutionContext',
      values: { ...cloneStateData(mergeValues), Depth: depth, InitiatingUserId: initiating },
    };
    delegated = {
      $type: 'ExecutionContext',
      values: {
        ...cloneStateData(mergeValues),
        MessageName: 'Update',
        PrimaryEntityName: mapping.logicalName,
        PrimaryEntityId: guid(id),
        Stage: 50,
        Depth: depth,
        IsInTransaction: true,
        UserId: guid(callerId ?? executing),
        InitiatingUserId: initiating,
        InputParameters: {
          $type: 'ParameterCollection',
          values: {
            Target: recordToSdkEntity(
              store,
              mapping.logicalName,
              { ...target, [mapping.idColumn]: id },
              { allColumns: false, columns: [mapping.idColumn, ...Object.keys(target)] },
            ),
          },
        },
        OutputParameters: { $type: 'ParameterCollection', values: {} },
        OwningExtension: internalStepReference('Update of acton card for account', 'Update'),
        PreEntityImages: { $type: 'EntityImageCollection', values: {} },
        PostEntityImages: { $type: 'EntityImageCollection', values: {} },
        ParentContext: parent,
      },
    };
  }
  const previousMain = store.pluginMainOperation,
    reader = { ...identity, id: executing, systemUserId: executing, admin: true };
  store.pluginMainOperation = delegated
    ? { context: delegated, depth, exactDepth: true, internalRead: true, keepsRequestTag: true }
    : previousMain;
  try {
    yield* awaitPluginIo(
      store.query('actioncard', {}, reader, undefined, {
        awaitIo,
        sdkQuery: {
          $type: 'QueryExpression',
          entityName: 'actioncard',
          columnSet: {
            allColumns: false,
            columns: ['startdate', 'expirydate', 'state', 'cardtypeid', 'data', 'referencetokens', 'cardtype'],
          },
          criteria: {
            operatorName: 'And',
            conditions: [
              { attributeName: 'regardingobjectid', operatorName: 'Equal', values: [id] },
              { attributeName: 'state', operatorName: 'NotEqual', values: [2] },
            ],
            filters: [],
          },
          orders: [],
          linkEntities: [],
          distinct: false,
          noLock: false,
        },
      }),
    );
    yield* awaitPluginIo(
      store.get(mapping.logicalName, id, reader, { awaitIo, sdkColumns: { allColumns: true, columns: [] } }),
    );
  } finally {
    store.pluginMainOperation = previousMain;
  }
}

/** The SetStateDynamicEntity pipeline of an Update that sets statecode (data.mjs commitUpdateSteps), one level below it,
 * in the Update's request and correlation. Under a bare Web API PATCH it runs beneath that request's Upsert main
 * operation, at its own depth (native ownerAndState: SetStateDynamicEntity/10/d2 < Upsert/30/d2, one RequestId and
 * OperationId). Under a plain Update (PATCH with If-Match) it runs beneath two Update/30 frames at its depth (native
 * imagesOrder): the Update's main operation as it then stands (the written Target with its modification stamps, the
 * PreOperation inputs and shared variables, the final PreOperation images, its own ObjectModel step and a new
 * OperationCreatedOn) over the main operation PreOperation and PostOperation steps see. */
export function runStateMessage(store, mapping, row, identity, options = {}, { target = {}, previous = null } = {}) {
  const scalar = (value) => Number(value?.value ?? value);
  const id = row[mapping.idColumn],
    update = store.pluginFrames?.get(row),
    depth = (update?.operationDepth ?? nextOperationDepth(store)) + 1;
  const request = Object.fromEntries(
    [
      ['RequestId', update?.requestId],
      ['OperationId', update?.operationId ?? update?.requestId],
      ['CorrelationId', update?.correlationId],
    ]
      .filter(([, value]) => value != null)
      .map(([name, value]) => [name, { $type: 'Guid', value }]),
  );
  // The Upsert parent's Target carries no FormattedValues (native ownerAndState: {}), unlike the state labels the
  // framework source's Target lists.
  const { formattedValues: _, ...parentTarget } = update?.sdkFrameworkSource?.target ?? {}; // NOSONAR: binding is excluded from the rest object or is a placeholder
  let parentContext;
  if (update?.sdkFrameworkSource)
    parentContext = selectSdkEntryParent(
      {
        $type: 'ExecutionContext',
        values: {
          Stage: 20,
          Mode: 0,
          Depth: depth,
          ...request,
          ...(update.createdOnWire ? { OperationCreatedOn: cloneStateData(update.createdOnWire) } : {}),
        },
      },
      { ...update.sdkFrameworkSource, target: parentTarget },
    );
  else if (update?.requestId && !update.delegatedParentContext)
    parentContext = updateOperationFrames(store, mapping, row, identity, { update, request, depth, target, previous });
  return runMessagePipeline(store, {
    awaitIo: options.awaitIo,
    message: 'SetStateDynamicEntity',
    entity: mapping.logicalName,
    id,
    inputs: {
      EntityMoniker: { $type: 'EntityReference', logicalName: mapping.logicalName, id, name: null },
      State: { $type: 'OptionSetValue', value: scalar(row.statecode) },
      Status: { $type: 'OptionSetValue', value: scalar(row.statuscode) },
      ...(options.sdkFromSandbox === true ? { FromSandbox: true } : {}),
    },
    identity,
    depth,
    parentContext,
    ...(update?.requestId
      ? {
          frame: {
            requestId: update.requestId,
            operationId: update.operationId ?? update.requestId,
            correlationId: update.correlationId,
          },
        }
      : {}),
    acceptLanguage: options.pluginAcceptLanguage ?? '',
    bypassStepIds: options.bypassStepIds,
    bypassCustomPlugins: options.bypassCustomPlugins === true,
    bypassCustomAsync: options.bypassCustomAsync === true,
    previous: options.previousRow ?? previous,
    main: () => {
      // The state change is the write of this main operation: from its PostOperation on, the Update's root lists the
      // table and, when the Update queues asynchronous work, the job attachment (native imagesOrder:
      // SetStateDynamicEntity/40 sees Update/30 with ChangedEntityTypes, its PreValidation and PreOperation do not).
      if (update?.requestId && !update.sdkFrameworkSource)
        recordRequestRootChange(store, update.requestId, {
          table: changedEntityType(store, 'update', mapping.logicalName),
          asyncQueued: pluginPhaseMatches(store.pluginPipeline?.steps?.() ?? [], {
            store,
            entity: mapping.logicalName,
            operation: 'update',
            stage: 40,
            changedAttributes: Object.keys(target),
            asyncExecution: true,
            bypassStepIds: options.bypassStepIds ?? [],
            bypassCustomPlugins: options.bypassCustomPlugins === true,
            diagnostic: () => {},
          }),
        });
      return { IsValid: true };
    },
  });
}

/** The two Update/30 frames above the SetStateDynamicEntity of a plain Update (runStateMessage). */
function updateOperationFrames(store, mapping, row, identity, { update, request, depth, target, previous }) {
  const entity = mapping.logicalName,
    id = row[mapping.idColumn],
    userId = store.pluginExecutionUserId ?? identity?.systemUserId ?? identity?.id ?? EMPTY,
    objectId = (user) =>
      store.tableRows('systemuser').find((entry) => same(entry.systemuserid, user))?.azureactivedirectoryobjectid ??
      EMPTY;
  const images = (set) => {
    const values = Object.fromEntries(
      Object.entries(set?.pre ?? {})
        .map(([alias, source]) => [
          alias,
          pluginImage(
            store,
            entity,
            previous,
            source.platform === BUSINESS_ENTITY_IMAGE ? { attributes: source.attributes, exact: true } : source,
            userId,
          ),
        ])
        .filter(([, value]) => value),
    );
    return {
      $type: 'EntityImageCollectionArray',
      values: Object.keys(values).length ? [{ $type: 'EntityImageCollection', values }] : [],
    };
  };
  const outer = store.pluginParentContext ?? pluginInvocationSdkParent(store) ?? null;
  const context = {
    MessageName: 'Update',
    PrimaryEntityName: entity,
    SecondaryEntityName: 'none',
    PrimaryEntityId: { $type: 'Guid', value: id },
    Stage: 30,
    Mode: 0,
    Depth: depth,
    IsInTransaction: true,
    IsolationMode: 2,
    ...request,
    ...(update.createdOnWire ? { OperationCreatedOn: cloneStateData(update.createdOnWire) } : {}),
    ParentContext: outer,
  };
  const main = mainOperationParent({
    frame: update,
    context,
    parent: outer,
    userId,
    objectId,
    inputs: () => ({
      ...cloneStateData(update.mainOperationInputs ?? {}),
      Target: recordToSdkEntity(store, entity, { ...(update.mainOperationTarget ?? target), [mapping.idColumn]: id }),
    }),
    images: images(update.mainImages),
  });
  // Every level reports the state message's depth (native imagesOrder: Update/30/d2 < Update/30/d2).
  main.values.Depth = depth;
  const stamps = Object.fromEntries(
    ['modifiedon', 'modifiedby', 'modifiedonbehalfby'].map((name) => [name, cloneStateData(row[name] ?? null)]),
  );
  const now = new Date(Math.floor((store.clock?.now() ?? Date.now()) / 1000) * 1000).toISOString();
  const concurrency = update.inputParameters?.values?.ConcurrencyBehavior;
  return {
    $type: 'ExecutionContext',
    values: {
      ...cloneStateData(main.values),
      InputParameters: {
        $type: 'ParameterCollection',
        values: {
          // A message Target: references without names and no formatted values (native imagesOrder).
          Target: {
            ...recordToSdkEntity(
              store,
              entity,
              { ...target, [mapping.idColumn]: id, ...stamps },
              { allColumns: true, target: true },
            ),
            formattedValues: {},
          },
          ...(concurrency ? { ConcurrencyBehavior: cloneStateData(concurrency) } : {}),
        },
      },
      SharedVariables: cloneStateData(update.sharedVariables ?? { $type: 'ParameterCollection', values: {} }),
      OwningExtension: mainOperationStep('Update', entity, 'state'),
      OperationCreatedOn: { $type: 'DateTime', value: now.replace(/Z$/, '') },
      PreEntityImagesCollection: images(update.operationImages),
      ParentContext: main,
    },
  };
}

/**
 * DeleteMultiple on a standard (non-elastic) table: the platform runs the PreValidation stage of DeleteMultiple and of
 * each target's Delete, then refuses with 405 0x8004023b (recorded native corpus). Nothing is deleted.
 */
export function refuseDeleteMultiple(store, { mapping, rows, identity, options = {}, awaitIo = false }) {
  const request = runMessagePipeline(store, {
    awaitIo,
    message: 'DeleteMultiple',
    entity: mapping.logicalName,
    id: EMPTY,
    inputs: {
      Targets: {
        $type: 'EntityReferenceCollection',
        values: rows.map((row) => ({
          $type: 'EntityReference',
          logicalName: mapping.logicalName,
          id: row[mapping.idColumn],
          name: null,
        })),
      },
    },
    identity,
    acceptLanguage: options.pluginAcceptLanguage ?? '',
    bypassStepIds: options.bypassStepIds,
    bypassCustomPlugins: options.bypassCustomPlugins === true,
    preValidationOnly: true,
    main: () => {
      const steps = deletePreValidationSteps(mapping, rows, identity, options);
      return awaitIo ? store.awaitRecordSteps(steps) : store.runRecordSteps(steps);
    },
  });
  const refuse = () => {
    throw new DataError('DeleteMultiple has not yet been implemented', 405, 'NotImplemented', {
      innerCode: '0x8004023b',
    });
  };
  return awaitIo ? Promise.resolve(request).then(refuse) : refuse();
}

function* deletePreValidationSteps(mapping, rows, identity, options) {
  for (const row of rows) {
    const target = { [mapping.idColumn]: row[mapping.idColumn] };
    yield [
      mapping,
      'delete',
      10,
      target,
      cloneStateData(row),
      cloneStateData(row),
      identity,
      Object.keys(target),
      // Native: the per-record Delete has only its Target as input (no ConcurrencyBehavior).
      { ...options, bulkOrigin: true, omitConcurrencyBehavior: true },
    ];
  }
}
