// Execution context shared by CLR, JavaScript steps, workflow activities and web hooks.
import { initializePluginOperation } from './plugin-operation-context.mjs';
import { cloneStateData } from './state-clone.mjs';
import { randomUUID } from 'node:crypto';
import {
  pluginDepthFault,
  pluginDepthLimit,
  pluginInvocationDepth,
  pluginInvocationSdkParent,
} from './plugin-execution-lifetime.mjs';
import {
  asyncMultipleJobParent,
  asynchronousParentChain,
  clrSdkEntryContext,
  mainOperationParent,
  observedParentChain,
  workflowOperationParent,
} from './plugin-sdk-parent.mjs';
import { delegatedPluginParent } from './plugin-delegation.mjs';
import { internalStageContext, internalStageSource, internalStepReference } from './plugin-internal-stage.mjs';
import {
  BUSINESS_ENTITY_IMAGE,
  PRIMARY_NAME_IMAGE,
  primaryNameAttributes,
  primaryNameSide,
  stageImageSet,
} from './plugin-images.mjs';
import { upsertOutputs } from './plugin-response.mjs';
import { canonicalSdkId as canon, sdkGuidPattern as uuid, typedSdkValue as typed } from './plugin-sdk-values.mjs';
import { pluginImage, recordToSdkEntity } from './plugin-sdk-entity.mjs';
import { formatPipelineTargets } from './plugin-formatted-values.mjs';
import { bridgeTargetInputs, bulkTargetsCollection, writesTargets } from './plugin-single-multiple.mjs';

/**
 * The SYSTEM user a native Delete executes as: its main operation and its PreOperation, PostOperation and asynchronous
 * steps. PreValidation (stage 10) runs as the caller, and so does a Delete a plug-in issued. Null when the caller applies.
 * Shared by the CLR, JavaScript handler and web hook contexts.
 */
export function deleteExecutionUser(store, operation, stage) {
  if (operation !== 'delete' || stage === 10 || store.pluginParentContext || pluginInvocationSdkParent(store))
    return null;
  return store.tableRows('systemuser').find((row) => row.fullname === 'SYSTEM')?.systemuserid ?? null;
}
/* NOSONAR: single-pass routine, splitting it would change shared state */ export function clrContext({
  runtime,
  store,
  step,
  entity,
  operation,
  stage,
  target,
  record,
  previous,
  frame,
  depth,
  bridged = false,
}) {
  // A message an internal platform stage issues (plugin-internal-stage.mjs) sees the issuing operation's PreOperation
  // context, as a PreOperation step would see it then, reported as that stage: built once, kept for later stages.
  const internal = !frame.internalParentBuilt && internalStageSource(record);
  if (internal) {
    const issuing = clrContext({
      runtime,
      store,
      step: internal.step ?? { ...internalStepReference(internal.owner, internal.message), contract: { mode: 0 } },
      entity: internal.entity,
      operation: internal.operation,
      stage: 20,
      target: internal.target,
      record: internal.record,
      previous: internal.previous ?? null,
      frame: internal.frame,
      depth,
    });
    let parentContext = internalStageContext(clrSdkEntryContext(issuing), internal.stage, internal.userId);
    // A CreateMultiple's issuing record context sits under the bulk message's PreOperation context reported as stage
    // 25 (native currency): the last CreateMultiple/20 step's view, with the request's Targets, as the caller's user.
    if (internal.bulk) {
      const bulkIssuing = clrContext({
        runtime,
        store,
        step: internal.bulk.step ?? {
          ...internalStepReference(internal.owner, 'CreateMultiple'),
          contract: { mode: 0 },
        },
        entity: internal.entity,
        operation: 'createmultiple',
        stage: 20,
        target: {},
        record: internal.bulk.record,
        previous: null,
        frame: internal.bulk.frame,
        depth,
      });
      parentContext = {
        ...parentContext,
        values: { ...parentContext.values, ParentContext: internalStageContext(clrSdkEntryContext(bulkIssuing), 25) },
      };
    }
    frame.delegatedParentContext = parentContext;
    frame.internalParentBuilt = true;
  }
  const descriptor = runtime.descriptor,
    context = descriptor.context,
    parent = frame.delegatedParentContext ?? store.pluginParentContext ?? pluginInvocationSdkParent(store),
    primary = entity && !(frame.customApi && entity === 'none') ? store.resolveMapping(entity).idColumn : null;
  let contextDepth;
  if (frame.exactDepth) contextDepth = frame.delegatedDepth;
  else if (frame.delegatedParentContext)
    contextDepth = Math.max(
      depth,
      pluginInvocationDepth(store) + 1,
      frame.delegatedDepth ?? 0,
      frame.operationDepth ?? 0,
    );
  else
    contextDepth = Math.max(
      depth,
      pluginInvocationDepth(store) + 1,
      frame.operationDepth ?? 0,
      parent ? Number(parent.values.Depth) + 1 : 0,
    );
  const workflowParent = frame.delegatedParentContext ? null : workflowOperationParent(store, contextDepth),
    // An asynchronous step's SDK request has no ParentContext (asyncOriginParent).
    chainParent = workflowParent ?? (parent?.rootOrigin ? null : parent || null);
  // An asynchronous step is no operation: the write that queued it has passed the limit of its own chain.
  if ((step.contract?.mode ?? 0) !== 1 && contextDepth > pluginDepthLimit()) throw pluginDepthFault();
  const preValidationParent =
    stage !== 10 &&
    (step.contract?.mode ?? 0) === 0 &&
    ['create', 'update', 'delete', 'createmultiple', 'updatemultiple'].includes(operation) &&
    frame.preValidationContext;
  if (preValidationParent && !frame.preValidationSharedDetached) {
    const prior = frame.sharedVariables?.values ?? {};
    frame.sharedVariables = {
      $type: 'ParameterCollection',
      values: Object.hasOwn(prior, 'tag') ? { tag: prior.tag } : {},
    };
    frame.preValidationSharedDetached = true;
  }
  // FormattedValues are the calling user's (plugin-formatted-values.mjs).
  const formatUserId =
    store.pluginExecutionUserId ??
    frame.callerIdentity?.systemUserId ??
    context.executionUserId ??
    descriptor.serviceProfile.userId;
  const image = (row, registration) => pluginImage(store, entity, row, registration, formatUserId);
  const asynchronous = (step.contract?.mode ?? 0) === 1,
    crud = ['create', 'update', 'delete'].includes(operation),
    bulk = writesTargets(operation),
    primaryNameOn = primaryNameSide(operation),
    nameColumn = primary ? store.resolveMapping(entity).nameColumn : null;
  // The platform's own image for asynchronous registrations: the row's primary name and key, from the row before the
  // operation for Delete and Assign (native crud, sdkMessages).
  const asyncPrimaryName = (row) => {
    if (!row || !nameColumn) return null;
    const columns = [nameColumn, primary];
    return recordToSdkEntity(store, entity, primaryNameAttributes(row, nameColumn, primary), {
      allColumns: false,
      columns,
    });
  };
  // The row a registered image holds: the record of its message property (Merge SubordinateId: the subordinate row,
  // native mergeAccount), else the message's own record (Target).
  const imageRow = (registration, row, post) => {
    const rows = registration.messagePropertyName && frame.imageRows?.[registration.messagePropertyName];
    if (!rows) return row;
    if (post) return rows.record;
    return rows.previous;
  };
  const collectImages = (registrations, post, target) => {
    for (const registration of registrations) {
      const row = imageRow(registration, post ? record : previous, post);
      if ((post ? [1, 2] : [0, 2]).includes(registration.type) && row)
        target[registration.alias || registration.name] = image(row, registration);
    }
    return target;
  };
  const postAvailable = stage === 40 && operation !== 'delete';
  const preImages = collectImages(step.images ?? [], false, {}),
    postImages = postAvailable ? collectImages(step.images ?? [], true, {}) : {};
  // A bulk-origin *Multiple step's own collections hold no primary-name image (native bulk); its Context4 sets do.
  // A single-origin *Multiple lane names its one target's row (native crud ev 1648/1653).
  const laneRow = () => {
    const id = frame.targets?.[0]?.id ?? record?.bulkIds?.[0];
    return (
      (primaryNameOn === 'pre' ? frame.previousRecords?.[0] : frame.records?.[0]) ??
      store.tableRows(entity).find((row) => canon(row[primary]) === canon(id))
    );
  };
  if (asynchronous && primaryNameOn && !(bulk && frame.bulkOrigin)) {
    let sourceRow;
    if (bulk) sourceRow = laneRow();
    else if (primaryNameOn === 'pre') sourceRow = previous;
    else sourceRow = record;
    const name = asyncPrimaryName(sourceRow);
    if (name) (primaryNameOn === 'pre' ? preImages : postImages)[PRIMARY_NAME_IMAGE] = name;
  }
  // IPluginExecutionContext4 collections: the stage's image set as this step sees it (runPluginPhase stageImages,
  // plugin-images.mjs stageImageSet); without one, the step's own registrations. Each entry is rendered from the row
  // before the operation (pre) or the saved row (post, PostOperation only).
  const stageSet = (viewStage) =>
    frame.stageImages?.[viewStage] ??
    (viewStage === stage
      ? stageImageSet({
          stage,
          steps: [{ images: step.images ?? [], asynchronous }],
          primaryName: primaryNameOn,
        })
      : { pre: {}, post: {} });
  const renderImage = (source, row, post) => {
    if (!row) return null;
    if (source.platform === PRIMARY_NAME_IMAGE) return asyncPrimaryName(row);
    if (source.platform === BUSINESS_ENTITY_IMAGE) return image(row, { attributes: source.attributes, exact: true });
    return image(imageRow(source, row, post), source);
  };
  const renderImages = (entries, row, post = false) =>
    Object.fromEntries(
      Object.entries(entries ?? {})
        .map(([alias, source]) => [alias, renderImage(source, row, post)])
        .filter(([, value]) => value),
    );
  // One collection per record: a single-record message has one, a *Multiple message one per target; none when every
  // set is empty (native crud and bulk: [] before PostOperation and without registered or platform images).
  const imageArray = (sets) => ({
    $type: 'EntityImageCollectionArray',
    values: sets.some((values) => Object.keys(values).length)
      ? sets.map((values) => ({ $type: 'EntityImageCollection', values }))
      : [],
  });
  const stageCollection = (viewStage, post) => {
    const set = stageSet(viewStage),
      postRows = viewStage === 40 && operation !== 'delete';
    if (bulk)
      return imageArray(
        (frame.targets ?? []).map((_, index) => {
          if (!post) return renderImages(set.pre, frame.previousRecords?.[index]);
          if (!postRows) return {};
          return renderImages(set.post, frame.records?.[index], true);
        }),
      );
    if (!post) return imageArray([renderImages(set.pre, previous)]);
    if (!postRows) return imageArray([{}]);
    return imageArray([renderImages(set.post, record, true)]);
  };
  const messageName =
    frame.customApi?.name ??
    {
      retrievemultiple: 'RetrieveMultiple',
      createmultiple: 'CreateMultiple',
      updatemultiple: 'UpdateMultiple',
      upsertmultiple: 'UpsertMultiple',
      onexternalcreated: 'OnExternalCreated',
      onexternalupdated: 'OnExternalUpdated',
      onexternaldeleted: 'OnExternalDeleted',
    }[operation] ??
    // A bridged step runs the single message's pipeline under its own multiple message name.
    (bridged ? operation[0].toUpperCase() + operation.slice(1) + 'Multiple' : null) ??
    operation[0].toUpperCase() + operation.slice(1);
  const externalParameters = frame.externalEvent
    ? {
        PreImage: frame.externalEvent.previous ? recordToSdkEntity(store, entity, frame.externalEvent.previous) : null,
        ChangedFields: {
          $type: 'PrimitiveArray',
          elementType: 'String',
          values: frame.externalEvent.changedAttributes,
        },
      }
    : {};
  // A nested context clears the portal facts, except a real-time workflow's operation, which keeps its portal call's.
  const portalRequest = frame.portalRequest === true && (!parent || frame.portalInherited === true),
    portalContactId =
      portalRequest && uuid.test(frame.portalContactId ?? '')
        ? frame.portalContactId
        : '00000000-0000-0000-0000-000000000000';
  // Identities as the platform reports them. UserId is the executing principal: an impersonating step, a nested
  // SDK service's user, else the Dataverse caller (a portal request's is the site's host application user when it
  // exists; the descriptor's identity stands in for replay callers and a portal without one). The initiating/authenticated values belong to the original caller and pass down nested contexts.
  const caller = frame.callerIdentity?.dataverse ? frame.callerIdentity : null,
    user = (id) =>
      id
        ? store
            .tableRows('systemuser')
            .find((row) => String(row.systemuserid).toLowerCase() === String(id).toLowerCase())
        : null,
    inherited = (key) => parent?.values?.[key],
    guidOf = (value) => value?.value ?? value ?? null,
    empty = '00000000-0000-0000-0000-000000000000';
  const callerUserId =
      deleteExecutionUser(store, operation, stage) ??
      store.pluginPlatformUserId ??
      store.pluginExecutionUserId ??
      caller?.systemUserId ??
      // A portal request: the site's host application user (plugin-portal-caller.mjs, hosted F2).
      frame.portalCallerUserId ??
      context.executionUserId ??
      descriptor.serviceProfile.userId,
    executionUserId = step.impersonatingUserId ?? callerUserId,
    // A plug-in's SDK call runs as its service's user, which is also the nested contexts' InitiatingUserId (recorded native
    // sdkSurface and readNested: SYSTEM for CreateOrganizationService(null), the caller for Guid.Empty).
    initiatingUserId =
      store.pluginExecutionUserId ??
      guidOf(inherited('InitiatingUserId')) ??
      caller?.systemUserId ??
      frame.portalCallerUserId ??
      context.initiatingUserId ??
      executionUserId,
    authenticatedUserId = guidOf(inherited('AuthenticatedUserId')) ?? caller?.dataverse?.callerId ?? initiatingUserId,
    businessUnitId =
      guidOf(inherited('BusinessUnitId')) ??
      (caller || frame.portalCallerUserId
        ? guidOf(user(initiatingUserId)?.businessunitid?.id ?? user(initiatingUserId)?.businessunitid)
        : null) ??
      context.businessUnitId,
    objectId = (id) => user(id)?.azureactivedirectoryobjectid ?? empty,
    sameUser = (a, b) => a != null && b != null && String(a).toLowerCase() === String(b).toLowerCase();
  // The initiating user's application: a nested context initiated by its parent's initiating user keeps the parent's
  // (CreateOrganizationService(Guid.Empty)); the request's own acting user (also an impersonated one) reports the
  // caller's application; any other initiating user (SYSTEM, another user) its own application id, else Guid.Empty
  // (native bypassHeaders MSCRMCallerID, readNested and sdkSurface run-as contexts).
  const initiatingApplicationId =
    (sameUser(guidOf(inherited('InitiatingUserId')), initiatingUserId)
      ? inherited('InitiatingUserApplicationId')
      : undefined) ??
    typed(
      'Guid',
      (sameUser(caller?.systemUserId, initiatingUserId) ? caller?.dataverse?.appId : null) ??
        user(initiatingUserId)?.applicationid ??
        empty,
    );
  const identityFacts = {
    UserAzureActiveDirectoryObjectId: typed('Guid', objectId(executionUserId)),
    InitiatingUserAzureActiveDirectoryObjectId: typed('Guid', objectId(initiatingUserId)),
    InitiatingUserApplicationId: initiatingApplicationId,
    AuthenticatedUserId: typed('Guid', authenticatedUserId),
    // A request a plug-in issues through its IOrganizationService, and the asynchronous jobs it queues, report no user
    // agent (native depth, faults, sdkMessages and customApi, also at Depth 1); others report the caller's.
    InitiatingUserAgent:
      (frame.sdkIssued ?? Boolean(store.pluginParentContext || pluginInvocationSdkParent(store)))
        ? ''
        : (inherited('InitiatingUserAgent') ?? caller?.dataverse?.userAgent ?? null),
    EnvironmentId: context.environmentId ?? store.state?.dataverse?.environmentId ?? null,
    TenantId: typed('Guid', context.tenantId ?? store.state?.dataverse?.tenantId ?? empty),
    // True exactly when the initiating user is an application user (native: every context of native-r2).
    IsApplicationUser: context.isApplicationUser ?? Boolean(user(initiatingUserId)?.applicationid),
  };
  // The main operation populates system results once. Keep custom values and
  // subsequent PostOperation replacements across ranks for every message shape.
  frame.outputParameters ??= { $type: 'ParameterCollection', values: {} };
  initializePluginOperation(frame, store, parent, { createdOn: context.operationCreatedOn });
  // Create's PreOperation/PostOperation collection carries the platform's telemetry root (a JSON string).
  // A bulk CreateMultiple's collections have none (native bulk); each delegated Create's have.
  if (operation === 'create' && stage !== 10 && !asynchronous && !frame.telemetryRootSeeded) {
    frame.sharedVariables ??= { $type: 'ParameterCollection', values: {} };
    frame.sharedVariables.values.telemetryrootcontext ??= JSON.stringify({
      serviceRequestId: frame.requestId,
      correlationId: frame.correlationId,
      activityVector: '00',
      clientCorrelation: {
        clientPrincipalId: identityFacts.InitiatingUserAzureActiveDirectoryObjectId.value,
        clientTenantId: identityFacts.TenantId.value,
        clientAppIdId: guidOf(identityFacts.InitiatingUserApplicationId),
        organizationId: context.organizationId ?? store.state?.dataverse?.organizationId ?? empty,
      },
    });
    frame.telemetryRootSeeded = true;
  }
  if (stage === 40 && !frame.systemOutputsPopulated) {
    let values;
    if (operation === 'create') values = { id: typed('Guid', record[primary]) };
    else if (operation === 'createmultiple')
      values = { Ids: { $type: 'GuidArray', values: record.bulkIds.map((value) => typed('Guid', value)) } };
    else if (operation === 'retrieve') values = { BusinessEntity: frame.entity };
    else if (operation === 'retrievemultiple') values = { BusinessEntityCollection: frame.collection };
    else values = upsertOutputs({ store, entity, operation, record, previous, frame });
    frame.outputParameters = { $type: 'ParameterCollection', values: { ...frame.outputParameters.values, ...values } };
    frame.systemOutputsPopulated = true;
  }
  // Reads requested outside a plug-in carry the client's app-module and annotation inputs (Web API reads natively;
  // the app module is empty outside a model-driven app).
  // Explicit descriptor observations (portalInputParameters) keep precedence.
  const outsidePlugin = !store.pluginParentContext && !pluginInvocationSdkParent(store);
  // The platform's own reads (an Upsert's existence query, an N:N intersect check; frame.internalRead) carry the
  // app-module inputs, also inside a plug-in, and never IncludeAnnotations (recorded native crud, associate, sdkMessages).
  /** @type {Record<string, unknown>} */
  const readRequestParameters = Object.fromEntries(
    Object.entries(
      !outsidePlugin && !frame.internalRead
        ? {}
        : {
            ...(frame.delegatedParentContext || frame.internalRead ? {} : { IncludeAnnotations: false }),
            ...(operation === 'retrievemultiple'
              ? { AppModuleId: typed('Guid', empty), IsAppModuleContext: false }
              : {}),
          },
    ).filter(([key]) => !(portalRequest && Object.hasOwn(context.portalInputParameters ?? {}, key))),
  );
  // A Retrieve an SDK request or a platform main operation issues has the SDK input shape (recorded native async Depth 2
  // and mergeAccount reads): RelatedEntitiesQuery null, ReturnNotifications false, no IncludeAnnotations.
  const sdkShapedRead =
    operation === 'retrieve' && (frame.sdkIssued === true || !outsidePlugin || frame.platformRead === true);
  /* NOSONAR: single-pass routine, splitting it would change shared state */ const buildInputValues = () => {
    const inputValues = {
      ...(frame.requestTag === undefined || frame.inputTagConsumed ? {} : { tag: frame.requestTag }),
      ...(portalRequest ? (context.portalInputParameters ?? {}) : {}),
      ...frame.inputParameters?.values,
    };
    let operationInputs;
    if (frame.customApi) operationInputs = frame.inputParameters?.values ?? {};
    else if (frame.associationParameters != null) operationInputs = frame.associationParameters;
    else if (bulk) {
      const targets =
        stage === 40 &&
        frame.inputParametersStage === 40 &&
        frame.inputParameters?.values?.Targets?.$type === 'EntityCollection'
          ? frame.inputParameters.values.Targets.entities
          : frame.targets;
      operationInputs = {
        Targets: bulkTargetsCollection(entity, targets, { submitted: stage === 10 && !asynchronous }),
      };
    } else if (operation === 'retrievemultiple') operationInputs = { Query: frame.query, ...readRequestParameters };
    else if (operation === 'retrieve') {
      let relatedEntitiesQuery;
      if (Object.hasOwn(frame.inputParameters?.values ?? {}, 'RelatedEntitiesQuery'))
        relatedEntitiesQuery = frame.inputParameters.values.RelatedEntitiesQuery;
      else if (sdkShapedRead) relatedEntitiesQuery = null;
      else
        relatedEntitiesQuery = cloneStateData(
          frame.relatedEntitiesQuery ?? { $type: 'RelationshipQueryCollection', values: [] },
        );
      operationInputs = {
        Target: frame.retrieveTarget ?? {
          $type: 'EntityReference',
          logicalName: entity,
          id: record[primary],
        },
        ColumnSet: { $type: 'ColumnSet', ...frame.columns },
        RelatedEntitiesQuery: relatedEntitiesQuery,
      };
      if (sdkShapedRead) operationInputs.ReturnNotifications = false;
      else if (readRequestParameters.IncludeAnnotations !== undefined) {
        operationInputs.IncludeAnnotations = false;
        operationInputs.ReturnNotifications = false;
      }
    } else {
      let requestTarget;
      if (operation === 'delete') {
        requestTarget = {
          $type: 'EntityReference',
          logicalName: entity,
          id: record[primary],
        };
        if (stage === 10 && frame.targetKeyAttributes)
          requestTarget.keyAttributes = cloneStateData(frame.targetKeyAttributes);
      } else if (
        stage === 40 &&
        frame.inputParametersStage === 40 &&
        frame.inputParameters?.values?.Target?.$type === 'Entity'
      )
        requestTarget = frame.inputParameters.values.Target;
      else {
        const targetRecord = {
          ...target,
          ...(operation === 'create' && stage === 10 && Object.hasOwn(target, primary)
            ? {}
            : { [primary]: record[primary] }),
        };
        let targetColumns;
        if (operation === 'create' && stage === 10)
          targetColumns = {
            allColumns: false,
            columns: Object.keys(target ?? {}),
            submitted: true,
            target: true,
          };
        else
          targetColumns = {
            allColumns: true,
            submitted: stage === 10 && operation === 'create',
            target: true,
            postOperation: stage === 40,
          };
        requestTarget = {
          ...recordToSdkEntity(store, entity, targetRecord, targetColumns),
          id: frame.inputParameters?.values?.Target?.id ?? record[primary],
        };
      }
      operationInputs = { Target: requestTarget };
    }
    return { ...inputValues, ...operationInputs, ...externalParameters };
  };
  const primaryEntityId = () => {
    if (
      (asynchronous && frame.customApi && !frame.customApi.platformMessage) ||
      ['associate', 'disassociate'].includes(operation) ||
      (bridged && asynchronous && operation === 'delete')
    )
      return '00000000-0000-0000-0000-000000000000';
    if (primary) return record[primary] ?? '00000000-0000-0000-0000-000000000000';
    return '00000000-0000-0000-0000-000000000000';
  };
  const buildContext = () => {
    const values = {
      InterfaceVersion: runtime.provenance?.contextInterfaceVersion ?? 7,
      ...identityFacts,
      IsPortalsClientCall: portalRequest,
      PortalsContactId: typed('Guid', portalContactId),
    };
    frame.requestId ??= parent?.values?.RequestId?.value ?? randomUUID();
    values.RequestId = typed('Guid', frame.requestId);
    // Native reports 'none' for every message observed (CRUD, reads, bulk, association, named messages).
    values.SecondaryEntityName = context.secondaryEntityName ?? 'none';
    values.Stage = stage;
    values.Mode = step.contract?.mode ?? 0;
    values.Depth = contextDepth;
    values.MessageName = messageName;
    values.PrimaryEntityName = ['associate', 'disassociate'].includes(operation) ? 'none' : entity;
    values.PrimaryEntityId = typed('Guid', primaryEntityId());
    values.UserId = typed('Guid', executionUserId);
    values.InitiatingUserId = typed('Guid', initiatingUserId);
    values.OrganizationId = typed('Guid', context.organizationId ?? store.state?.dataverse?.organizationId);
    values.OrganizationName = context.organizationName ?? store.state?.dataverse?.uniqueName ?? '';
    values.BusinessUnitId = typed('Guid', businessUnitId);
    frame.correlationId ??= parent?.values.CorrelationId?.value ?? randomUUID();
    values.CorrelationId = typed('Guid', frame.correlationId);
    values.OperationId = typed('Guid', frame.operationId);
    values.OperationCreatedOn = cloneStateData(frame.createdOnWire);
    // An ExecuteMultiple request's PreValidation runs outside the caller's transaction (sdkRootOperationParent).
    values.IsInTransaction =
      stage === 10 && parent?.ownTransaction && contextDepth === Number(parent.values.Depth) + 1
        ? false
        : store.pluginInTransaction === true;
    values.IsExecutingOffline = false;
    values.IsOfflinePlayback = false;
    values.IsolationMode = step.isolationMode ?? 2;
    // Native asynchronous contexts do not name their step.
    values.OwningExtension = {
      $type: 'EntityReference',
      logicalName: 'sdkmessageprocessingstep',
      id: step.id,
      name: asynchronous ? null : step.name,
    };
    values.ParentContext = chainParent;
    values.PreEntityImagesCollection = stageCollection(stage, false);
    values.PostEntityImagesCollection = stageCollection(stage, true);
    return values;
  };
  const answer = {
    ...(frame.sdkFrameworkSource ? { sdkFrameworkSource: frame.sdkFrameworkSource } : {}),
    expectedAssemblyName: step.assemblyName ?? null,
    context: buildContext(),
    inputParameters: {
      $type: 'ParameterCollection',
      values: buildInputValues(),
    },
    outputParameters: frame.outputParameters,
    sharedVariables: frame.sharedVariables ?? { $type: 'ParameterCollection', values: {} },
    preImages,
    postImages,
  };
  if (frame.delegatedSourceOperation) {
    const source = frame.delegatedSourceOperation;
    const caller =
      store.pluginExecutionUserId ??
      source.identity?.systemUserId ??
      (source.identity?.admin ? source.identity.id : null) ??
      context.initiatingUserId ??
      descriptor.serviceProfile.userId;
    // An asynchronous job of a delegated record keeps the chain its synchronous step saw above the delegating frames
    // (native sdkSurface: Update/40 < UpdateMultiple/40 < UpdateMultiple/30 < Update/40 < Update/30 for an SDK
    // UpdateMultiple a PostOperation step issued).
    // Natively those caller frames lose their Context4 image collections in the job (native and native-r2 sdkSurface:
    // Update/40 < UpdateMultiple/40 < UpdateMultiple/30 < Update/40 [] < Update/30 []).
    const callerChain = (node) =>
      node?.values
        ? {
            $type: 'ExecutionContext',
            values: {
              ...node.values,
              PreEntityImagesCollection: { $type: 'EntityImageCollectionArray', values: [] },
              PostEntityImagesCollection: { $type: 'EntityImageCollectionArray', values: [] },
              ParentContext: callerChain(node.values.ParentContext),
            },
          }
        : null;
    answer.context.ParentContext = delegatedPluginParent(
      source,
      asynchronous
        ? { ...answer.context, ParentContext: answer.context.ParentContext ?? callerChain(frame.asyncCallerParent) }
        : answer.context,
      caller,
    );
    // A delegated record's job sees the UpsertMultiple main operation without its Targets, as the bulk frames
    // (native bulk: Create/40 < Create/30 [] < Create/30 [tag], the last the relabelled UpsertMultiple/30).
    if (asynchronous) answer.context.ParentContext = cloneStateData(answer.context.ParentContext);
    if (asynchronous)
      for (let level = answer.context.ParentContext; level?.values; level = level.values.ParentContext)
        if (level.values.MessageName === 'UpsertMultiple' && level.values.InputParameters?.values?.Targets) {
          const { Targets: _, ...inputs } = level.values.InputParameters.values; // NOSONAR: binding is excluded from the rest object or is a placeholder
          level.values.InputParameters = { $type: 'ParameterCollection', values: inputs };
        }
    // A single-origin *Multiple lane's parent is the single message's main operation with its image set (native crud
    // UpdateMultiple PreOperation/PostOperation: Update/30 [pre, PreBusinessEntity]).
    if (bulk && source.operation === operation.replace(/multiple$/, '') && frame.mainImages)
      answer.context.ParentContext.values.PreEntityImagesCollection = imageArray([
        renderImages(frame.mainImages.pre, frame.previousRecords?.[0]),
      ]);
  }
  // PreOperation and PostOperation (and the asynchronous copies) see the main operation as their parent. A record
  // operation a named message's main operation delegates sees that message's stage-30 context instead (native
  // sdkMessages: Update/20/d2 < Assign/30/d2 < Update/40/d1).
  // A bulk CreateMultiple/UpdateMultiple has its own main operation too (native bulk: CreateMultiple/30).
  if ((crud || bulk) && stage !== 10 && !frame.delegatedSourceOperation && !frame.namedMainOperation)
    answer.context.ParentContext = mainOperationParent({
      frame,
      // A bridged multiple step's parent is the single message's main operation.
      context: bridged
        ? { ...answer.context, MessageName: operation[0].toUpperCase() + operation.slice(1) }
        : answer.context,
      parent: asynchronous ? (frame.mainOuterParent ?? frame.asyncCallerParent ?? null) : chainParent,
      userId: executionUserId,
      objectId,
      inputs: () =>
        bulk
          ? { ...cloneStateData(frame.mainOperationInputs ?? {}), Targets: cloneStateData(frame.mainOperationTargets) }
          : {
              ...cloneStateData(frame.mainOperationInputs ?? {}),
              Target:
                operation === 'delete'
                  ? {
                      $type: 'EntityReference',
                      logicalName: entity,
                      id: record[primary],
                      // The main operation's Target is the PreValidation one, alternate key included (recorded native upsert).
                      ...(frame.targetKeyAttributes
                        ? { keyAttributes: cloneStateData(frame.targetKeyAttributes) }
                        : {}),
                    }
                  : {
                      ...recordToSdkEntity(
                        store,
                        entity,
                        operation === 'create' && Object.hasOwn(frame.mainOperationTarget ?? {}, primary)
                          ? frame.mainOperationTarget
                          : { ...frame.mainOperationTarget, [primary]: record[primary] },
                        operation === 'create'
                          ? { allColumns: false, columns: Object.keys(frame.mainOperationTarget ?? {}) }
                          : { allColumns: true },
                      ),
                      id: record[primary],
                    },
            },
      // The main operation's set: the final PreValidation images plus PreBusinessEntity (runPluginPhase mainImages).
      images: imageArray([renderImages((frame.mainImages ?? stageSet(10)).pre, previous)]),
    });
  // The Create main operation's Target names the key it allocated after PreValidation (native upsert and
  // nested-SDK creates: the Create/30 parent Target carries the primary-key attribute).
  const mainParentTarget = answer.context.ParentContext?.values?.InputParameters?.values?.Target;
  if (
    operation === 'create' &&
    crud &&
    stage !== 10 &&
    !frame.delegatedSourceOperation &&
    mainParentTarget?.$type === 'Entity' &&
    record[primary] != null &&
    !Object.hasOwn(mainParentTarget.attributes ?? {}, primary)
  )
    mainParentTarget.attributes = {
      ...mainParentTarget.attributes,
      ...recordToSdkEntity(store, entity, { [primary]: record[primary] }).attributes,
    };
  if (!asynchronous && (crud || bulk) && stage !== 10)
    frame.mainOuterParent ??= chainParent ? cloneStateData(chainParent) : null;
  // An asynchronous job sees the synchronous step parent chain as its own operation (plugin-sdk-parent.mjs).
  if (asynchronous)
    answer.context.ParentContext = asynchronousParentChain(
      answer.context.ParentContext ?? frame.asyncCallerParent,
      answer.context,
    );
  answer.context.ParentContext =
    asyncMultipleJobParent(frame, operation, entity, answer.context) ?? answer.context.ParentContext;
  // A named message's main operation reports the user its delegated record operation runs as (native sdkMessages:
  // Assign/30 carries the SYSTEM user of its owner Update, and an impersonating step's user, as Update/30 does).
  if (frame.namedMainOperation && !asynchronous && answer.context.ParentContext?.values)
    answer.context.ParentContext = {
      $type: 'ExecutionContext',
      values: {
        ...answer.context.ParentContext.values,
        UserId: typed('Guid', executionUserId),
        UserAzureActiveDirectoryObjectId: typed('Guid', objectId(executionUserId)),
      },
    };
  // A new root operation of an earlier request (asyncOriginParent, sdkRootOperationParent) does not show that request's
  // root changes (native asyncLoop and bulkRequests: their Create/30 roots have no ChangedEntityTypes).
  if (parent?.rootOrigin) frame.ownRoot = true;
  const requestRoot = () => {
    if (frame.ownRoot) return undefined;
    if (asynchronous) return { get: () => frame.requestRootAtPostOperation ?? null };
    return store.pluginRequestRoots;
  };
  answer.context.ParentContext = observedParentChain(
    answer.context.ParentContext,
    answer.context,
    objectId,
    // A new root operation hides the originating request's root changes; otherwise a job reports the request root as
    // it stood when its operation's PostOperation began (requestRootSnapshot).
    requestRoot(),
  );
  formatPipelineTargets(store, {
    entity,
    operation,
    stage,
    frame,
    userId: formatUserId,
    values: answer.inputParameters.values,
    currencyId: bulk ? undefined : record?.transactioncurrencyid,
  });
  answer.inputParameters.values = nativeInputOrder(answer.inputParameters.values);
  if (bridged) {
    answer.inputParameters.values = bridgeTargetInputs(answer.inputParameters.values, entity);
    // A bridged DeleteMultiple names its Targets before ConcurrencyBehavior (native crud, depth, async).
    if (operation === 'delete' && Object.hasOwn(answer.inputParameters.values, 'ConcurrencyBehavior')) {
      const { ConcurrencyBehavior: behavior, ...rest } = answer.inputParameters.values;
      answer.inputParameters.values = { ...rest, ConcurrencyBehavior: behavior };
    }
  }
  if (answer.sharedVariables?.values)
    answer.sharedVariables = { ...answer.sharedVariables, values: nativeSharedOrder(answer.sharedVariables.values) };
  for (let level = answer.context.ParentContext; level?.values; level = level.values.ParentContext) {
    const { InputParameters: inputs, SharedVariables: shared } = level.values;
    if (inputs?.values) inputs.values = nativeInputOrder(inputs.values);
    if (shared?.values) shared.values = nativeSharedOrder(shared.values);
  }
  return answer;
}

// Native ParameterCollections enumerate as the platform fills them (native and native-r2: no order difference between
// the captures): the request's own parameters, the request tag and FromSandbox, then the parameters the platform adds
// (a bridged multiple message's Targets replaces its Target last); SharedVariables start with IsAutoTransact,
// AcceptLang, tag and DefaultsAddedFlag, then the entries steps and the main operation add.
const LATE_INPUTS = [
  'ConcurrencyBehavior',
  'IncludeAnnotations',
  'ReturnNotifications',
  'AppModuleId',
  'IsAppModuleContext',
  'UpdateContent',
  'BypassCustomPluginExecution',
  'BypassBusinessLogicExecution',
  'BypassBusinessLogicExecutionStepIds',
];
function nativeInputOrder(values) {
  // An SDK Retrieve's RelatedEntitiesQuery is the platform's (after the tag); a Web API Retrieve names it.
  const late = Object.hasOwn(values, 'IncludeAnnotations') ? LATE_INPUTS : ['RelatedEntitiesQuery', ...LATE_INPUTS];
  const keys = Object.keys(values),
    order = [
      ...keys.filter((key) => key !== 'tag' && key !== 'FromSandbox' && !late.includes(key)),
      ...['tag', 'FromSandbox'].filter((key) => Object.hasOwn(values, key)),
      ...keys.filter((key) => late.includes(key)),
    ];
  return Object.fromEntries(order.map((key) => [key, values[key]]));
}
function nativeSharedOrder(values) {
  const first = ['IsAutoTransact', 'AcceptLang', 'tag', 'DefaultsAddedFlag'].filter((key) =>
    Object.hasOwn(values, key),
  );
  return Object.fromEntries(
    [...first, ...Object.keys(values).filter((key) => !first.includes(key))].map((key) => [key, values[key]]),
  );
}
