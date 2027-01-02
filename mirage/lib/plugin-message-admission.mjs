import { requestMessage } from './dataverse-sdk-message-catalogue.mjs';
import { isElastic } from './dataverse-elastic.mjs';
import { canonicalPluginKey as canonical } from './solution-plugin-document.mjs';
import { DataError } from './data-error.mjs';
import { pluginStepBypassed } from './plugin-bypass.mjs';
import { possibleModes } from './operation-keys.mjs';

const messages = new Set([
  'create',
  'update',
  'delete',
  'retrieve',
  'retrievemultiple',
  'createmultiple',
  'updatemultiple',
  'associate',
  'disassociate',
]);
// Native accepts steps on these messages but does not execute them for a standard table: the platform runs Upsert as
// Create/Update, UpsertMultiple as CreateMultiple/UpdateMultiple and SetState as SetStateDynamicEntity (recorded native corpus).
// An upsert of an elastic table runs its Upsert and UpsertMultiple steps in the record pipeline (data.mjs elasticUpsertSteps).
const NEVER_EXECUTED_MESSAGES = new Set(['upsert', 'upsertmultiple', 'setstate']);

/** Whether the step is registered on Upsert or UpsertMultiple. */
export const pluginStepOnUpsert = (step) => ['upsert', 'upsertmultiple'].includes(String(step.message).toLowerCase());

// Every other named message runs a generic pipeline at the entry points that perform it (Web API actions and functions,
// the SOAP requests relayed to them, Web API sharing and Merge, SOAP Assign: plugin-platform-messages.mjs
// runEntryMessage). A message no local entry point performs never fires, so its step never runs.
export function pluginMessageHasPipeline(step) {
  return Boolean(step.customApi || String(step.message ?? '').trim());
}

// Record-backed simulations of named platform messages do not execute those
// messages' registered plug-ins. Never silently skip an explicitly chosen step
// while applying the underlying writes. This is an admission failure, not a
// substitute implementation of the missing native message pipeline.
export function assertPluginMessageAdmission(store, message, context = {}, entity) {
  const selected = pluginEntryStep(store, message, context, entity, { resolved: true });
  if (!selected) return;
  const { step, logical } = selected,
    pipeline = store.pluginPipeline;
  const details = {
    stepId: step.id,
    messageName: message,
    entity: logical,
    bindingQualification: logical == null ? 'request-table-unresolved' : 'request-table-resolved',
  };
  pipeline.diagnostic?.({ code: 'PLUGIN_MESSAGE_PIPELINE_UNAVAILABLE', severity: 'error', ...details });
  throw new DataError(
    `The ${message} plug-in pipeline is not implemented. Configured step ${step.id} cannot be skipped.${logical == null ? ' The request table binding is unresolved.' : ''}`,
    501,
    'LocalPluginUnsupported',
    details,
  );
}

/**
 * The registered step a named message's entry point would execute for the request (context: request body/params,
 * bypass choices; entity: the request table), or null: enabled, server-deployed, not a record, custom API or
 * never-executed message. resolved: answer { step, logical } with the canonical table.
 */
export function pluginEntryStep(store, message, context = {}, entity, { resolved = false } = {}) {
  const name = String(message).toLowerCase();
  if (NEVER_EXECUTED_MESSAGES.has(name)) return null;
  const pipeline = store?.pluginPipeline;
  const candidates = (pipeline?.steps?.() ?? []).filter(
    (item) =>
      item.enabled &&
      item.contract?.supportedDeployment !== 1 &&
      !['placeholder', 'disabled'].includes(item.mode) &&
      String(item.message).toLowerCase() === name &&
      !item.customApi &&
      !messages.has(name) &&
      !/^onexternal(created|updated|deleted)$/.test(name),
  );
  if (!candidates.length) return null;
  const target =
    context.body?.Target ?? context.body?.EntityMoniker ?? context.params?.Target ?? context.params?.EntityMoniker;
  const type = target?.logicalName ?? target?.LogicalName ?? target?.['@odata.type'];
  const requestedEntity =
    entity ??
    context.target?.mapping?.logicalName ??
    context.mapping?.logicalName ??
    (type == null ? null : String(type).replace(/^#?Microsoft\.Dynamics\.CRM\./, ''));
  const logical =
    requestedEntity == null || requestedEntity === 'none'
      ? (requestedEntity ?? null)
      : (store?.resolveMapping?.(requestedEntity)?.logicalName ?? requestedEntity);
  const step = candidates.find(
    (item) =>
      (logical == null || item.entity == null || item.entity === 'none' || item.entity === logical) &&
      !pluginStepBypassed(
        item,
        {
          bypassCustomPlugins:
            (item.contract?.mode === 1 ? context.bypassCustomAsync : context.bypassCustomPlugins) === true,
          bypassStepIds: context.bypassStepIds ?? [],
        },
        pipeline.diagnostic,
      ),
  );
  if (!step) return null;
  return resolved ? { step, logical } : step;
}

/** Whether the registration of a step covers the table. A step on Upsert or UpsertMultiple covers elastic tables only. */
export function pluginStepMatchesEntity(step, entity, store = null) {
  if (pluginStepOnUpsert(step) && !isElastic(store?.state?.mappings?.[entity])) return false;
  return (
    (step.customApi && (step.customApi.bindingType === 0 ? !entity || entity === 'none' : step.entity === entity)) ||
    step.entity === entity ||
    (step.unfiltered === true &&
      !step.customApi &&
      step.entity == null &&
      step.messageFilterId == null &&
      pluginMessageHasPipeline(step))
  );
}

export function pluginStepMatchesAttributes(item, { store, entity, operation, changedAttributes = [] }) {
  // Create filters on the attributes its Target carries (native: a POST without the filtered column does not run the
  // step); only Update adds the table's id column, which the Update Target always carries.
  const filtered = ['create', 'createmultiple', 'update', 'updatemultiple'].includes(operation);
  if (!filtered || !item.filteringAttributes?.length) return true;
  const attributes = new Set(changedAttributes.map((name) => canonical(name)));
  if (store && entity && ['update', 'updatemultiple'].includes(operation))
    attributes.add(canonical(store.resolveMapping(entity).idColumn));
  return item.filteringAttributes.some((name) => attributes.has(canonical(name)));
}

export function matchingPluginSteps(
  items,
  {
    store,
    entity,
    operation,
    stage,
    changedAttributes = [],
    asyncExecution = false,
    ignoreFiltering = false,
    bypassStepIds = [],
    bypassCustomPlugins = false,
    diagnostic,
    bridgedMessage = null,
  },
) {
  return items.filter(
    (item) =>
      item.enabled &&
      item.contract?.supportedDeployment !== 1 &&
      (item.contract?.mode === 1) === asyncExecution &&
      pluginStepMatchesEntity(item, entity, store) &&
      (String(item.message).toLowerCase() === operation ||
        (bridgedMessage != null && String(item.message).toLowerCase() === bridgedMessage)) &&
      item.stage === stage &&
      (ignoreFiltering || pluginStepMatchesAttributes(item, { store, entity, operation, changedAttributes })) &&
      !pluginStepBypassed(item, { bypassStepIds, bypassCustomPlugins }, diagnostic),
  );
}

/** Metadata admission is shared by synchronous phases and queued delivery. */
export function pluginPhaseMatches(items, context) {
  return matchingPluginSteps(items, context).length > 0;
}

/** Handlers and CLR can make arbitrary backend writes. Mocks only change the tracked target or response. */
export function pluginPhaseRequiresCheckpoint(items, context) {
  return matchingPluginSteps(items, context).some(
    (item) => possibleModes(item).some((mode) => ['handler', 'clr'].includes(mode)) && !item.unsupported,
  );
}

const stages = { 10: 'PreValidation', 20: 'PreOperation', 40: 'PostOperation' };

export { stages as pluginStages };

// An impersonated step runs with the impersonated user as UserId (every handler and the CLR context implement it).
function pluginExecutionIssue(step) {
  if (![0, 1].includes(step.mode)) return { issue: 'Execution mode is missing or unsupported.' };
  const external = /^onexternal(created|updated|deleted)$/.test(String(step.message).toLowerCase());
  const customApi = step.customApi;
  if (
    customApi &&
    (!customApi.allowedCustomProcessingStepType || (customApi.allowedCustomProcessingStepType === 1 && step.mode !== 1))
  )
    return { issue: 'The custom API does not allow this processing step execution mode.', customApi };
  if (external && (step.mode !== 1 || step.stage !== 40))
    return { issue: 'External virtual-table events require asynchronous PostOperation execution.', customApi };
  if (step.mode === 1 && step.stage !== 40)
    return {
      issue:
        'Asynchronous execution supports post-commit stage 40 mutation and external virtual-table event registrations.',
      customApi,
    };
  if (!stages[step.stage]) return { issue: 'Only synchronous stages 10, 20 and 40 are simulated.', customApi };
  return { issue: null, customApi };
}

function pluginPipelineIssue(step, customApi) {
  if (!step.message)
    return 'The SDK message name is not exported. Add it to observed.sdkMessages or add exported SDK message metadata; the step label is not used to guess behaviour.';
  const actual = customApi ? step.message : requestMessage(step.message);
  if (actual !== step.message)
    return `'${step.message}' is a request, not an SDK message: online, steps register on '${actual}'. Name '${actual}' in the step or in observed.sdkMessages.`;
  if (!pluginMessageHasPipeline(step)) return 'This message has no configured local execution pipeline.';
  if (step.unfiltered === true && (step.entity || step.messageFilterId))
    return 'Unfiltered execution requires an explicit null filter.';
  if (!customApi && step.unfiltered !== true && (!step.entity || !/^[a-z][a-z0-9_]*$/i.test(step.entity)))
    return 'An explicit logical table binding is required.';
  return null;
}

function pluginImageIssue(step, images) {
  if (step.images?.length && !images) return 'Registered pre/post images require an explicit image adapter.';
  if (images && (step.images ?? []).some((image) => ![0, 1, 2].includes(image.type) || (!image.alias && !image.name)))
    return 'Registered image type or alias is unresolved.';
  const duplicateAlias = (types) => {
    const aliases = (step.images ?? [])
      .filter((image) => types.includes(image.type))
      .map((image) => image.alias || image.name);
    return new Set(aliases).size !== aliases.length;
  };
  if (images && (duplicateAlias([0, 2]) || duplicateAlias([1, 2]))) return 'Registered image aliases must be unique.';
  return null;
}

function pluginRegistrationIssue(step) {
  if (!Number.isInteger(step.rank)) return 'An explicit execution rank is required.';
  if (step.supportedDeployment === 1) return 'Offline-only client registration is skipped by online/server execution.';
  if (![0, 2].includes(step.supportedDeployment)) return 'Server deployment is missing or unsupported.';
  return null;
}

function pluginDependencyIssue(step) {
  if (step.eventHandlerId && !step.serviceEndpointId && !step.assemblyId)
    return "The step's EventHandler names neither a plug-in type nor a service endpoint of the organization (handler unresolved).";
  if (!step.serviceEndpointId && (!step.typeName || !step.assemblyId))
    return 'The exported plugin type or assembly dependency is unresolved.';
  return null;
}

export function pluginUnsupported(step, { images = false } = {}) {
  // An exported assembly file that does not define the registered type (solution-metadata.mjs): native would fail to load it.
  if (step.typeMissingFrom)
    return `The registered plug-in type ${String(step.typeName).split(',')[0].trim()} is not defined in ${step.typeMissingBuild ? 'the local plug-in assembly build' : 'the exported assembly file'} ${step.typeMissingFrom}; the step cannot load until that file contains it.`;
  const { issue: executionIssue, customApi } = pluginExecutionIssue(step);
  if (executionIssue) return executionIssue;
  // Native accepts an asynchronous step on any message at stage 40; the message's pipeline decides below.
  const pipelineIssue = pluginPipelineIssue(step, customApi);
  if (pipelineIssue) return pipelineIssue;
  // An unfiltered (global) step runs for every table its message fires on, with that table in the context.
  const registrationIssue = pluginRegistrationIssue(step);
  if (registrationIssue) return registrationIssue;
  const imageIssue = pluginImageIssue(step, images);
  if (imageIssue) return imageIssue;
  const dependencyIssue = pluginDependencyIssue(step);
  if (dependencyIssue) return dependencyIssue;
  // A pre and a post image may share an alias (native accepts 'dup' type 0 with 'dup' type 1); the aliases of one
  // collection (pre: types 0 and 2, post: types 1 and 2) must be unique.
  return null;
}
