// Activities that call the organization. The interpreter passes values and entity references, never executable XAML.
import { sendEmail as sendDraft } from './dataverse-activity-messages.mjs';
import { inspectAssembly } from './clr-assembly-reader.mjs';
import { isExactNumeric } from './exact-numeric.mjs';
import { sdkValueToRecord } from './local-organization-service.mjs';
import {
  atPluginExecutionDepth,
  clrContext,
  dispatchSdkCall,
  executeClrPlugin,
  pluginExecutionDepth,
} from './plugin-clr.mjs';
import { awaitPluginIo, drivePluginIo } from './plugin-io.mjs';
import { uploadedAssemblyOfType, uploadedClrRuntime } from './plugin-uploaded.mjs';

const inspected = new WeakMap();

// Solution registrations can omit isworkflowactivity. Check the actual activity base class in the current bytes
// before running even the first step, and again if the assembly is updated or the transaction replaces the row.
function activityFacts(assembly) {
  const cached = inspected.get(assembly);
  if (cached?.content === assembly.content) return cached.facts;
  let facts;
  try {
    facts = inspectAssembly(Buffer.from(assembly.content, 'base64'));
  } catch {
    return null;
  }
  inspected.set(assembly, { content: assembly.content, facts });
  return facts;
}

function matches(facts, step) {
  if (!facts || facts.name !== step.assemblyName) return false;
  const identity = { version: facts.version, culture: facts.culture, publickeytoken: facts.publicKeyToken ?? 'null' };
  return (
    step.identity.every((part) => {
      const [key, value, ...remaining] = part.toLowerCase().split('=');
      return !remaining.length && Object.hasOwn(identity, key) && String(identity[key]).toLowerCase() === value;
    }) && facts.types.some((type) => type.fullName === step.typeName && type.isWorkflowActivity)
  );
}

function registration(store, step) {
  for (const type of store.tableRows('plugintype')) {
    if (type.typename?.split(',')[0].trim() !== step.typeName) continue;
    const assembly = uploadedAssemblyOfType(store, type.plugintypeid);
    if (assembly?.name === step.assemblyName && matches(activityFacts(assembly), step))
      return {
        id: 'workflow-activity:' + type.plugintypeid,
        uploadedAssemblyId: assembly.pluginassemblyid,
        typeName: step.typeName,
        assemblyName: step.assemblyName,
        workflow: true,
      };
  }
  return null;
}

export function unsupportedActivity(store, config, program) {
  for (const step of program?.activities ?? []) {
    if (config.uploadedAssemblies !== 'clr') return `CodeActivity ${step.typeName} requires uploadedAssemblies: clr.`;
    if (!registration(store, step))
      return `CodeActivity ${step.typeName} has no matching registered activity in ${step.assemblyName}.`;
  }
  return null;
}

const reference = (logicalName, id) => ({ $type: 'EntityReference', logicalName, id });
function argument(value) {
  if (isExactNumeric(value)) return value.value;
  if (value?.logical_name && value.id) return reference(value.logical_name, value.id);
  if (value != null && typeof value === 'object') throw new Error('Unsupported workflow activity argument.');
  return value;
}

function* activitySteps({ store, config, run, context, trace }, step, values) {
  const item = registration(store, step);
  if (config.uploadedAssemblies !== 'clr' || !item) throw new Error(`CodeActivity ${step.typeName} is unavailable.`);
  const runtime = uploadedClrRuntime({
    store,
    item,
    runtimes: config.pluginRuntimeCache,
    uploads: store.pluginPipeline?.clrUploads,
    diagnostic: config.diagnostic,
  });
  const entity = run.target.logicalName;
  // The activity runs at the workflow's own Depth, and its requests one deeper; it is no step below the workflow.
  const depth = pluginExecutionDepth();
  // The parent of the workflow's writes is none of the activity's own context.
  const started = store.workflowOperation;
  store.workflowOperation = null;
  let input;
  try {
    input = clrContext({
      runtime,
      store,
      entity,
      operation: 'executeworkflow',
      stage: 40,
      target: {},
      record: { [store.resolveMapping(entity).idColumn]: run.target.id },
      step: {
        id: run.row.workflowid,
        name: run.row.name,
        assemblyName: item.assemblyName,
        impersonatingUserId: context.user.systemuserid,
        contract: { mode: run.realtime ? 0 : 1 },
      },
      frame: {
        callerIdentity: context.identity,
        customApi: { name: run.messageName ?? 'ExecuteWorkflow', platformMessage: true },
      },
      depth,
    });
  } finally {
    store.workflowOperation = started;
  }
  input.context.OwningExtension.logicalName = 'workflow';
  input.context.InitiatingUserId.value =
    run.user?.systemuserid ?? run.caller?.systemuserid ?? context.user.systemuserid;
  input.inputParameters.values = Object.fromEntries(
    Object.entries(values).map(([name, value]) => [name, argument(value)]),
  );
  const call = atPluginExecutionDepth(depth - 1, () =>
    executeClrPlugin(runtime, input, {
      store,
      awaitIo: !run.synchronous,
      diagnostic: (entry) => {
        if (entry.code === 'PLUGIN_CLR_TRACE') trace(entry.message);
        config.diagnostic?.(entry);
      },
    }),
  );
  const result = yield* awaitPluginIo(call);
  return Object.fromEntries(
    Object.entries(result.outputParameters.values).map(([name, value]) => [name, sdkValueToRecord(value)]),
  );
}

/** The activities of a run. All but sendEmail answer a value, not a promise, in a synchronous run (run.synchronous). */
export function workflowActivities(api, config, run, context, trace, portalWrite) {
  const { store } = api;
  function* assignSteps(table, id, owner) {
    const userId = context.user.systemuserid;
    const values = { Target: reference(table, id), Assignee: reference(owner.logical_name, owner.id) };
    const answer = dispatchSdkCall({
      store,
      profile: { userId, evidence: 'Classic workflow AssignEntity', grants: [] },
      diagnostic: config.diagnostic,
      message: {
        method: 'Execute',
        userId,
        arguments: [
          {
            $type: 'OrganizationRequest',
            requestName: 'Assign',
            parameters: { $type: 'ParameterCollection', values },
          },
        ],
      },
    });
    yield* awaitPluginIo(answer);
    const { idColumn } = store.resolveMapping(table);
    return store.tableRows(table).find((row) => row[idColumn] === id);
  }
  return {
    activity: (step, values) => drivePluginIo(activitySteps({ store, config, run, context, trace }, step, values)),
    assign: (table, id, owner) => drivePluginIo(assignSteps(table, id, owner)),
    async sendEmail(id, data) {
      const mapping = store.resolveMapping('email');
      const draft = id
        ? await api.records.updateInternal({ ...context }, 'email', id, data, portalWrite)
        : await api.records.createInternal({ ...context }, 'email', data, portalWrite);
      const emailId = draft[mapping.idColumn];
      await sendDraft(
        api,
        { ...context, target: { mapping, id: emailId, row: draft }, params: {}, body: { IssueSend: true } },
        { nested: true },
      );
      return store.tableRows('email').find((row) => row[mapping.idColumn] === emailId);
    },
  };
}
