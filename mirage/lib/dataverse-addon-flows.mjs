// Power Automate desktop flows, flow machines, flow groups, plug-in generators and connector metadata: the 48 Power Automate
// messages of the native base-environment $metadata, plus LeaveGroup on flowmachine. Registered through
// registerAddon (dataverse-addon-common.mjs), so a trusted pack's dataverseMessages handler replaces any of them.
// Store-backed where a behaviour is modelled; every other message answers featureNotEnabled() or the internal-only default.
// Guesses: status values of flowsession and flowrun, the error codes of the rejected cases, and the response detail not in $metadata.
// ponytail: RunDesktopFlow completes on the next tick with the pack's result; no machine, no timeout and no run queue.
// ponytail: flow plug-ins, machines and connector metadata have no store behind them: pack handler or featureNotEnabled only.
import { randomUUID } from 'node:crypto';
import { DataError } from './data-error.mjs';
import { stampMs } from './runtime-clock.mjs';
import {
  argsOf,
  declarePackAnswered,
  featureNotEnabled,
  recordNotFound,
  registerAddon,
  registerInternalMessage,
  respond,
  serviceError,
  STAMPED_COLUMNS,
  userTokenMissing,
} from './dataverse-addon-common.mjs';
import { idKey as key } from './dataverse-message-context.mjs';
import { defaultSchedule } from './dataverse-async.mjs';
import { runJob, stageJob } from './committed-work.mjs';
import { isLoopbackUrl, loopbackFetch } from './dataverse-webhooks.mjs';
import { tracedFetch } from './trace-hosts.mjs';

const sameId = (a, b) => key(a) === key(b);
const invalid = (message) => new DataError(message, 400, 'InvalidRequest', { innerCode: '0x80040203' }); // native message not known
const notFound = (logical, id) =>
  new DataError(`${logical} With Id = ${id} Does Not Exist`, 404, 'NotFound', { innerCode: '0x80040217' });
const RUN_OPEN = new Set(['Running', 'Waiting', 'Paused']); // flowrun status values are guesses

// The operation list. bound(name, kind, entity, params, out) and unbound(name, kind, params, out); out is { response } or { returns }.
const unbound = (name, kind, params, out = {}) => ({ name, kind, binding: 'unbound', signature: { params, ...out } });
const bound = (name, kind, entity, params, out = {}, binding = 'entity') => ({
  name,
  kind,
  binding,
  entity,
  signature: { params, ...out },
});
const CRM = 'mscrm.crmbaseentity';
const COLLECTION = (entity) => `Collection(mscrm.${entity})`;

// Pack or default messages and internal-only messages of the family. The store-backed ones are listed in operations().
const MESSAGES = [
  bound('AddRequiredDesktopFlowComponentsToSolutions', 'action', 'workflow', []),
  bound('AddRequiredUIElementCollectionComponentsToSolutions', 'action', 'desktopflowmodule', []),
  unbound(
    'BatchGetFlowMachineStatus',
    'action',
    [
      ['machineIds', 'Edm.String'],
      ['version', 'Edm.String'],
    ],
    { response: [['machineStatuses', 'Edm.String']] },
  ),
  unbound(
    'BeginMachineImageProvisioning',
    'action',
    [
      ['vmImageDescription', 'Edm.String'],
      ['vmImageName', 'Edm.String'],
      ['machineImageSource', CRM],
      ['sharedImageGalleryDestination', CRM],
    ],
    {
      response: [
        ['flowMachineImageVersionId', 'Edm.Guid'],
        ['flowMachineImageId', 'Edm.Guid'],
      ],
    },
  ),
  bound('CancelAllCloudFlowRuns', 'action', 'workflow', []),
  bound('CancelDesktopFlowRun', 'action', 'flowsession', []),
  bound(
    'CreateFlowCredentialApplication',
    'action',
    'flowmachinegroup',
    [
      ['certificate', 'Edm.String'],
      ['password', 'Edm.String'],
      ['applicationId', 'Edm.String'],
      ['sharingtype', 'Edm.String'],
      ['description', 'Edm.String'],
    ],
    { response: [['flowCredentialApplicationId', 'Edm.Guid']] },
  ),
  bound(
    'CreateFlowMachineNetwork',
    'action',
    'flowmachinenetwork',
    [
      ['supportedscenario', 'Edm.String'],
      ['subnet', 'Edm.String'],
      ['type', 'Edm.String'],
      ['name', 'Edm.String'],
      ['extendedproperties', 'Edm.String'],
      ['description', 'Edm.String'],
    ],
    { response: [['flowmachinenetworkid', 'Edm.Guid']] },
    'collection',
  ),
  unbound(
    'CreateHostedFlowMachineGroup',
    'action',
    [
      ['groupCredentials', 'Edm.String'],
      ['groupManagedVersion', 'Edm.String'],
      ['groupMachineNetworkId', CRM],
      ['groupUsageType', 'Edm.String'],
      ['groupCapacityCount', 'Edm.Int32'],
      ['groupDomainSetting', 'Edm.String'],
      ['groupMaximumMachineCount', 'Edm.Int32'],
      ['groupName', 'Edm.String'],
      ['groupDescription', 'Edm.String'],
      ['groupImage', 'Edm.String'],
    ],
    {
      response: [
        ['response', 'Edm.String'],
        ['flowMachineGroupId', 'Edm.Guid'],
      ],
    },
  ),
  bound('CreateProcessWithWfomJson', 'action', 'workflow', [
    ['Entity', CRM],
    ['WfomJson', 'Edm.String'],
  ]),
  unbound(
    'CreateRpaBox',
    'action',
    [
      ['machineImageVersionId', CRM],
      ['machineNetworkId', CRM],
      ['machineName', 'Edm.String'],
      ['machineDescription', 'Edm.String'],
    ],
    { response: [['flowMachineId', 'Edm.Guid']] },
  ),
  unbound(
    'CreateVirtualConnectorTable',
    'action',
    [['CreateVirtualConnectorTableMetadata', 'mscrm.CreateVirtualConnectorTableMetadata']],
    { response: [['EntityId', 'Edm.Guid']] },
  ),
  unbound('DeleteAutomatedPlugin', 'action', [['pluginid', 'Edm.String']]),
  bound('DeleteFlowMachineGroup', 'action', 'flowmachinegroup', []),
  unbound('DeleteInstantPlugin', 'action', [['FxExpressionUniqueName', 'Edm.String']]),
  unbound(
    'GenerateAutomatedPlugin',
    'action',
    [
      ['EntityLogicalName', 'Edm.String'],
      ['MessageName', 'Edm.String'],
      ['SolutionUniqueName', 'Edm.String'],
      ['Context', 'Edm.String'],
      ['Stage', 'Edm.Int32'],
      ['Expression', 'Edm.String'],
      ['Name', 'Edm.String'],
    ],
    {
      response: [
        ['FxExpressionId', 'Edm.Guid'],
        ['pluginid', 'Edm.Guid'],
      ],
    },
  ),
  unbound(
    'GenerateInstantPlugin',
    'action',
    [
      ['Description', 'Edm.String'],
      ['Context', 'Edm.String'],
      ['Parameters', 'Edm.String'],
      ['EntityLogicalName', 'Edm.String'],
      ['SolutionUniqueName', 'Edm.String'],
      ['Expression', 'Edm.String'],
      ['Name', 'Edm.String'],
    ],
    {
      response: [
        ['FxExpressionId', 'Edm.Guid'],
        ['CustomApiId', 'Edm.Guid'],
        ['msdyn_functionid', 'Edm.Guid'],
      ],
    },
  ),
  unbound('GetHostedRpaCapacity', 'function', [], {
    response: [
      ['hostedGroupCount', 'Edm.Int32'],
      ['hostedMachineGroupsBotCount', 'Edm.Int32'],
      ['availableCapacity', 'Edm.Int32'],
      ['failedToGetCapacity', 'Edm.Boolean'],
      ['isPayGo', 'Edm.Boolean'],
      ['hostedMachineCount', 'Edm.Int32'],
      ['totalEnvironmentAddOns', 'Edm.Int32'],
    ],
  }),
  bound(
    'GetNextRuns',
    'function',
    'flowtrigger',
    [
      ['workflowIds', 'Edm.String'],
      ['runCount', 'Edm.Int32'],
      ['startTime', 'Edm.DateTimeOffset'],
      ['connectionReferenceIds', 'Edm.String'],
      ['triggerIds', 'Edm.String'],
    ],
    { response: [['response', 'Edm.String']] },
    'collection',
  ),
  bound('GetNextRunsForFlowTrigger', 'function', 'flowtrigger', [], { response: [['response', 'Edm.String']] }),
  bound('GetPublicKey', 'action', 'flowmachinegroup', [], {
    response: [
      ['groupPublicKey', 'Edm.String'],
      ['groupSecondaryPublicKey', 'Edm.String'],
    ],
  }),
  bound(
    'GetRunMap',
    'action',
    'businessprocess',
    [
      ['continuationToken', 'Edm.String'],
      ['runId', 'Edm.Guid'],
      ['max', 'Edm.Int32'],
    ],
    {
      response: [
        ['runMap', 'Edm.String'],
        ['continuationToken', 'Edm.String'],
      ],
    },
  ),
  bound('InitializeModernFlowFromAsyncWorkflow', 'action', 'workflow', [], { returns: 'mscrm.workflow' }), // documented "For internal use only."
  bound('ListChildDesktopFlows', 'action', 'workflow', [], { response: [['childFlows', 'Edm.String']] }),
  bound('ListConnectionReferences', 'action', 'workflow', [], {
    response: [
      ['connections', 'Edm.String'],
      ['connectionReferences', 'Edm.String'],
      ['mappingBetweenLogicalNameAndName', 'Edm.String'],
    ],
  }),
  bound('ListCredentialDependencies', 'function', 'credential', [], { response: [['response', 'Edm.String']] }),
  bound('ListFlowsInFlowGroup', 'function', 'flowgroup', [], { returns: COLLECTION('crmbaseentity') }),
  unbound(
    'PowerAutomateProxy',
    'action',
    [
      ['HttpMethod', 'Edm.String'],
      ['RelativeUrl', 'Edm.String'],
      ['RequestHeaders', 'Edm.String'],
      ['RequestBody', 'Edm.String'],
    ],
    {
      response: [
        ['HttpStatusCode', 'Edm.Int32'],
        ['ResponseHeaders', 'Edm.String'],
        ['ResponseBody', 'Edm.String'],
      ],
    },
  ),
  unbound('RefreshRpaLicensingCapacity', 'action', [], { response: [['response', 'Edm.String']] }),
  unbound(
    'RegisterFlowMachine',
    'action',
    [
      ['machineName', 'Edm.String'],
      ['machineDescription', 'Edm.String'],
      ['machineCapacity', 'Edm.Int32'],
      ['agentVersion', 'Edm.String'],
      ['groupPublicKey', 'Edm.String'],
      ['hostingType', 'Edm.Int32'],
      ['targetGroup', CRM],
      ['pictureInPictureSupport', 'Edm.Int32'],
      ['machineDomain', 'Edm.String'],
    ],
    {
      response: [
        ['groupId', 'Edm.String'],
        ['machineId', 'Edm.String'],
        ['relayListenKeys', 'Edm.String'],
      ],
    },
  ),
  bound('RemoveFlowFromFlowGroup', 'action', 'flowgroup', [['workflowId', 'Edm.Guid']]),
  bound('RestartHostedMachine', 'action', 'flowmachine', []),
  unbound('RetrieveConnectorActions', 'action', [['ConnectionReference', CRM]], {
    returns: COLLECTION('crmbaseentity'),
  }),
  unbound('RetrieveConnectorSettings', 'action', [], { returns: COLLECTION('crmbaseentity') }),
  unbound('RetrieveFlowUpdates', 'action', [['ObjectId', 'Edm.String']], { returns: COLLECTION('crmbaseentity') }),
  unbound('RetrievePowerAppsConnections', 'action', [], { returns: COLLECTION('crmbaseentity') }),
  unbound('RetrievePowerAppsConnectorApis', 'action', [], { returns: COLLECTION('crmbaseentity') }),
  bound('RetrieveProcessWithWfomJson', 'function', 'workflow', [], { response: [['WfomJson', 'Edm.String']] }),
  bound('RotateGroupKey', 'action', 'flowmachinegroup', []),
  bound(
    'RunDesktopFlow',
    'action',
    'workflow',
    [
      ['timeout', 'Edm.Int32'],
      ['callbackUrl', 'Edm.String'],
      ['connectionName', 'Edm.String'],
      ['inputs', 'Edm.String'],
      ['connectionType', 'Edm.Int32'],
      ['runPriority', 'Edm.String'],
      ['runMode', 'Edm.String'],
    ],
    { response: [['flowsessionId', 'Edm.Guid']] },
  ),
  bound('SaveAsDesktopFlow', 'action', 'workflow', [['desktopFlowName', 'Edm.String']], {
    response: [['workflowId', 'Edm.Guid']],
  }),
  bound('SaveAsDesktopFlowModule', 'action', 'desktopflowmodule', [['desktopFlowModuleName', 'Edm.String']], {
    response: [['desktopflowmoduleid', 'Edm.Guid']],
  }),
  bound('TriggerDesktopFlowRunCallback', 'action', 'flowsession', [], {
    response: [['callbackHttpResponseCode', 'Edm.Int32']],
  }),
  bound('UpdateAccountCredentials', 'action', 'flowmachinegroup', [['groupCredentials', 'Edm.String']]),
  unbound('UpdateAutomatedPlugin', 'action', [
    ['FxExpressionUniqueName', 'Edm.String'],
    ['Name', 'Edm.String'],
    ['SolutionUniqueName', 'Edm.String'],
    ['EntityLogicalName', 'Edm.String'],
    ['MessageName', 'Edm.String'],
    ['Context', 'Edm.String'],
    ['Expression', 'Edm.String'],
    ['Stage', 'Edm.Int32'],
  ]),
  bound('UpdateFlowMachineNetwork', 'action', 'flowmachinenetwork', [
    ['extendedproperties', 'Edm.String'],
    ['name', 'Edm.String'],
    ['description', 'Edm.String'],
  ]),
  unbound('UpdateInstantPlugin', 'action', [
    ['Name', 'Edm.String'],
    ['Parameters', 'Edm.String'],
    ['EntityLogicalName', 'Edm.String'],
    ['SolutionUniqueName', 'Edm.String'],
    ['Context', 'Edm.String'],
    ['Expression', 'Edm.String'],
    ['FxExpressionUniqueName', 'Edm.String'],
    ['Description', 'Edm.String'],
  ]),
  bound('UpdateProcessWithWfomJson', 'action', 'workflow', [
    ['Entity', CRM],
    ['WfomJson', 'Edm.String'],
  ]),
  // LeaveGroup is the store-backed flowmachine message of the same contract.
  bound('LeaveGroup', 'action', 'flowmachine', []),
];

const INTERNAL = new Set(['InitializeModernFlowFromAsyncWorkflow']);
// The service has no resource of these names, and its model does not declare them (recorded 2026-12-23, two runs).
const PRIVATE = new Set(['CreateProcessWithWfomJson', 'RetrieveProcessWithWfomJson', 'UpdateProcessWithWfomJson']);

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const failure = (message, innerCode) => new DataError(message, 400, 'InvalidRequest', { innerCode });
const doesNotExist = (c) => `Entity '${c.target.mapping.logicalName}' With Id = ${c.target.id} Does Not Exist`;
const typeOf = (reference) => String(reference?.['@odata.type'] ?? '').replace(/^#?Microsoft\.Dynamics\.CRM\./, '');
const stringList = (value) => {
  try {
    const list = JSON.parse(value);
    return Array.isArray(list) && list.every((item) => typeof item === 'string') ? list : null;
  } catch {
    return null;
  }
};
const unconfigured = (check) => (c) => check(c, argsOf(c)) ?? featureNotEnabled();

// The answers of the flow service before it reaches a machine or a connector: an absent bound row, rejected input, and the
// empty results of an organization without scheduled triggers.
const DEFAULTS = {
  // Adds nothing to no flow, and says so with a 204.
  AddRequiredDesktopFlowComponentsToSolutions: { absentTarget: () => undefined },
  AddRequiredUIElementCollectionComponentsToSolutions: { absentTarget: recordNotFound },
  CancelAllCloudFlowRuns: { absentTarget: recordNotFound },
  CancelDesktopFlowRun: { absentTarget: recordNotFound },
  DeleteFlowMachineGroup: { absentTarget: recordNotFound },
  RestartHostedMachine: { absentTarget: recordNotFound },
  TriggerDesktopFlowRunCallback: { absentTarget: recordNotFound },
  UpdateFlowMachineNetwork: { absentTarget: (c) => serviceError(404, '0x80048d02', 'RecordNotFound', doesNotExist(c)) },
  RotateGroupKey: {
    absentTarget: (c) => serviceError(500, '0x80048d0a', 'CdsError', `${doesNotExist(c)} Cds Error code: -2147220969`),
  },
  GetNextRunsForFlowTrigger: { absentTarget: recordNotFound },
  GetRunMap: { absentTarget: recordNotFound },
  ListConnectionReferences: { absentTarget: recordNotFound },
  ListCredentialDependencies: { absentTarget: recordNotFound },
  ListFlowsInFlowGroup: { absentTarget: recordNotFound },
  ListChildDesktopFlows: { absentTarget: () => failure('Sequence contains no elements', '0x80040224') },
  BatchGetFlowMachineStatus: {
    fallback: unconfigured((c, { machineIds }) =>
      stringList(machineIds)
        ? null
        : serviceError(
            400,
            '0x80048d0b',
            'InvalidArgument',
            "Invalid 'machineIds' input parameter. String list expected.",
          ),
    ),
  },
  // The capacity service lists the organization's machine groups first; with none its In condition is empty (live
  // operations-functions GetHostedRpaCapacity.empty).
  GetHostedRpaCapacity: {
    fallback: (c) =>
      (c.api.store.state.tables.flowmachinegroup ?? []).length
        ? featureNotEnabled()
        : serviceError(
            500,
            '0x80048d0a',
            'CdsError',
            `The value passed for ConditionOperator.In is empty. Attribute Name: FlowMachineGroupId, Attribute Id: ${c.api.metadata.metadataId('attribute', 'flowmachinegroup', 'flowmachinegroupid')} Cds Error code: -2147220989`,
          ),
  },
  // The connector settings the service exposes: the organization's cluster category, as one expando entity (live
  // operations-actions RetrieveConnectorSettings.empty).
  RetrieveConnectorSettings: {
    collectionContext: 'expando',
    fallback: (c) => [
      {
        '@odata.type': '#Microsoft.Dynamics.CRM.expando',
        ClusterCategory: c.api.settings?.clusterCategory ?? 'prod',
      },
    ],
  },
  GetNextRuns: {
    fallback: unconfigured((c, { workflowIds, triggerIds }) =>
      workflowIds || triggerIds ? null : { response: JSON.stringify({ NextRuns: [] }) },
    ),
  },
  RetrieveFlowUpdates: {
    // An object without updates answers 204.
    fallback: (c) => {
      const { ObjectId } = argsOf(c);
      return GUID.test(String(ObjectId ?? ''))
        ? undefined
        : failure(`Invalid objectId: ${ObjectId ?? ''}`, '0x80040265');
    },
  },
  CreateVirtualConnectorTable: {
    fallback: unconfigured((c, { CreateVirtualConnectorTableMetadata: given }) =>
      given
        ? null
        : failure(
            "Required field 'CreateVirtualConnectorTableMetadata' is missing for RequestName='CreateVirtualConnectorTable'",
            '0x80040203',
          ),
    ),
  },
  // The plug-in of this message is missing from its assembly on the service.
  DeleteAutomatedPlugin: {
    fallback: () =>
      failure(
        'The plug-in type could not be found in the plug-in assembly: Microsoft.PowerFx.AutomatedPluginDeleter',
        '0x80040224',
      ),
  },
  DeleteInstantPlugin: {
    fallback: unconfigured((c, { FxExpressionUniqueName: name }) =>
      (c.api.store.state.tables.fxexpression ?? []).some((row) => key(row.uniquename) === key(name))
        ? null
        : failure(
            `An unexpected error occurred while deleting customapi corresponding to ${name}: FxExpression with uniqueName ${name} not found`,
            '0x80040265',
          ),
    ),
  },
  RetrieveConnectorActions: {
    fallback: unconfigured((c, { ConnectionReference }) => {
      const type = typeOf(ConnectionReference);
      return type && type !== 'connectionreference'
        ? failure(`Unexpected entity of type ${type} provided.`, '0x80040224')
        : null;
    }),
  },
};
// The Power Apps connection messages read the caller's user token, which an application user does not have.
for (const name of ['RetrievePowerAppsConnections', 'RetrievePowerAppsConnectorApis']) {
  DEFAULTS[name] = {
    fallback: unconfigured(userTokenMissing),
  };
}

function operations(api) {
  const { store } = api;
  const tableOf = (logical) => (store.state.tables[logical] ??= []);
  const rowOf = (logical, id) => tableOf(logical).find((row) => sameId(row[`${logical}id`], id)) ?? null;
  const write = (fn) => api.change(() => store.transact(fn, { isolated: true }));
  // A stored date, held across a small backward step of the wall clock (runtime-clock.mjs stampMs).
  const stamp = () => new Date(stampMs(store, api.clock)).toISOString();
  // The bound row. The router has already answered 404 for an unknown id (dataverse-api.mjs); this finds the state row to write.
  const boundRow = (c, logical) => {
    const row = rowOf(logical, c.target?.id);
    if (!row) throw notFound(logical, c.target?.id);
    return row;
  };
  // The privilege and row check the CRUD path makes for the same operation (dataverse-records.mjs authorize), before any write.
  // The Web API always names a user, so a call with an origin and no user is unauthenticated: it has no grant and is refused
  // with the 403 of a privilege refusal. A call with neither is the platform calling in process, which is not checked.
  const authorize = (c, logical, operation, row) => {
    if (!c.user) {
      if (c.origin)
        throw new DataError(`${operation} on ${logical} needs a signed-in caller.`, 403, 'PrivilegeDenied', {
          innerCode: '0x80040220',
        });
      return;
    }
    api.principals.authorize({ user: c.user, entity: logical, operation, row, mapping: store.resolveMapping(logical) });
  };
  // The record layer's create and update, with the caller's stamps and version; the checks above already ran.
  const createRow = (c, logical, data) => api.records.createInternal(c, logical, data, { authorized: true });
  const updateRow = (c, logical, id, data) => api.records.updateInternal(c, logical, id, data, { authorized: true });
  // A record write leaves file columns out (dataverse-files.mjs ignoreFileValue): a file goes on its row here, inside the
  // write that creates or updates it.
  const putFile = (c, logical, id, file) =>
    api.records.fileContentSyncInternal(
      { ...c, authorized: true },
      { operation: 'upload', entity: logical, id, ...file },
    );
  // The store's delete of the row (cascade and recycle bin as a Web API delete has); the checks above already ran.
  const deleteRow = (c, logical, id) => api.records.removeInternal(c, logical, id, { authorized: true });
  // The open runs of a workflow, read in full before the first update, so a fault reading any run changes nothing.
  const openRunsOf = (workflowId) =>
    tableOf('flowrun').filter((run) => sameId(run.workflowid, workflowId) && RUN_OPEN.has(run.status));

  // AddRequired*: the target is already a member of its solutions. The required components of a desktop flow are workflow and
  // module rows, which the registry's AddSolutionComponent cannot add (it covers metadata components only), so nothing is added.
  // ponytail: no solution component rows for the required flow components; add when AddSolutionComponent takes workflow rows.
  // The caller needs read on the target row, the check the CRUD path makes for a retrieve of it.
  const addRequired = (logical) => async (c) => {
    authorize(c, logical, 'read', boundRow(c, logical));
    return undefined;
  };

  // Clone of a row and its files under a new id and name (SaveAs*). The copy drops the stamped columns, so the caller owns
  // and stamps it. The cloned statecode and statuscode are guesses.
  const saveAs = (logical, nameField, responseKey) => async (c) => {
    const source = boundRow(c, logical);
    authorize(c, logical, 'read', source);
    authorize(c, logical, 'create');
    const id = randomUUID();
    const name = argsOf(c)[nameField] ?? null;
    const copy = Object.fromEntries(Object.entries(source).filter(([column]) => !STAMPED_COLUMNS.has(column)));
    const files = await api.records.filesOfRowInternal(logical, source[`${logical}id`]);
    await write(async () => {
      await createRow(c, logical, { ...copy, [`${logical}id`]: id, name, statecode: 0, statuscode: 1 });
      for (const file of files) putFile(c, logical, id, file);
    });
    return { [responseKey]: id };
  };

  // RunDesktopFlow: a session row (Running), then the pack's handler on a later tick, then Succeeded (4) or Failed (8).
  // registerAddon would answer the pack's raw result, so RunDesktopFlow is registered by runDesktopFlow below.
  // Tracing: the run is a job span (committed-work.mjs runJob) staged by the RunDesktopFlow request, with the pack's result
  // as output (or its failure) and the callback as an http-out span.
  const runSession = async (c, packed, workflow, sessionId, span = null) => {
    const args = argsOf(c);
    let statuscode = 4;
    let outputs = null;
    let failure = null;
    try {
      const result = await packed.handler({
        name: 'RunDesktopFlow',
        args,
        target: { logicalName: 'workflow', id: workflow.workflowid, row: workflow },
        caller: c.caller,
        user: c.user,
        origin: c.origin,
        version: c.version,
        api,
      });
      outputs = result?.outputs ?? null;
      if (result?.status === 'Failed') statuscode = 8;
    } catch (error) {
      statuscode = 8;
      failure = error;
      api.log?.('desktop flow run handler failed', { flowSessionId: sessionId, message: error?.message });
    }
    const complete = () =>
      write(async () => {
        await updateRow(c, 'flowsession', sessionId, { statuscode, completedon: stamp() });
        // outputs is a file column, read with flowsessions(<id>)/outputs/$value (learn.microsoft.com/power-automate/
        // developer/desktop-flow-public-apis, Get desktop flow outputs). The file's name is a guess.
        if (outputs !== null)
          putFile(c, 'flowsession', sessionId, {
            column: 'outputs',
            fileName: 'outputs',
            contentType: 'application/json',
            bytes: Buffer.from(JSON.stringify(outputs)),
          });
      });
    try {
      await complete();
    } catch (error) {
      // Outputs that cannot be stored fail the run: a session never stays Running after its handler ended.
      api.log?.('desktop flow run result was not stored', { flowSessionId: sessionId, message: error?.message });
      statuscode = 8;
      failure = error;
      outputs = null;
      await complete();
    }
    // The callback is posted to loopback only (dataverse-webhooks.mjs isLoopbackUrl); a failed post changes nothing.
    if (args.callbackUrl && isLoopbackUrl(args.callbackUrl)) {
      await tracedFetch(api.store.traces, {
        module: 'jobs',
        operation: 'callback',
        url: args.callbackUrl,
        fetch: loopbackFetch,
        init: {
          method: 'POST',
          signal: AbortSignal.timeout(5000),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ flowsessionId: sessionId, statuscode }),
        },
      }).catch((error) =>
        api.log?.('desktop flow run callback failed', { flowSessionId: sessionId, message: error?.message }),
      );
    }
    span?.set({ statuscode });
    span?.output(() => ({ statuscode, outputs }));
    if (statuscode === 8)
      span?.end({
        status: 'error',
        error: failure ?? { code: 'DesktopFlowFailed', message: 'The desktop flow run failed.' },
      });
  };

  const handlers = {
    AddRequiredDesktopFlowComponentsToSolutions: addRequired('workflow'),
    AddRequiredUIElementCollectionComponentsToSolutions: addRequired('desktopflowmodule'),

    // With the host's flow run store (api.flowRuns, flow-runs.mjs) its Running and Waiting runs are cancelled there, which
    // also stops their wait timers and cancels pending approvals; other open flowrun rows are cancelled in place.
    CancelAllCloudFlowRuns: async (c) => {
      const workflow = boundRow(c, 'workflow');
      authorize(c, 'workflow', 'write', workflow);
      // One write: the flow run store's writes join it (nested), and every open run is read before the first is updated.
      await write(async () => {
        if (api.flowRuns) await api.flowRuns.cancelAll(workflow.workflowid);
        for (const run of openRunsOf(workflow.workflowid))
          await updateRow(c, 'flowrun', run.flowrunid, { status: 'Cancelled' });
      });
      return undefined;
    },

    // Only a session that is Paused, Running or Waiting (statuscode 1, 2, 3) can be cancelled. The rejection is a guess.
    CancelDesktopFlowRun: async (c) => {
      const session = boundRow(c, 'flowsession');
      authorize(c, 'flowsession', 'write', session);
      if (![1, 2, 3].includes(session.statuscode))
        throw invalid('The desktop flow run is not active and cannot be cancelled.');
      await write(() => updateRow(c, 'flowsession', session.flowsessionid, { statuscode: 7, completedon: stamp() }));
      return undefined;
    },

    DeleteFlowMachineGroup: async (c) => {
      const group = boundRow(c, 'flowmachinegroup');
      authorize(c, 'flowmachinegroup', 'delete', group);
      if (tableOf('flowmachine').some((machine) => sameId(machine.flowmachinegroupid, group.flowmachinegroupid))) {
        throw invalid('The flow machine group still has machines.'); // native message and code not known
      }
      await write(() => deleteRow(c, 'flowmachinegroup', group.flowmachinegroupid));
      return undefined;
    },

    LeaveGroup: async (c) => {
      const machine = boundRow(c, 'flowmachine');
      authorize(c, 'flowmachine', 'write', machine);
      authorize(c, 'flowmachinegroup', 'create');
      const groupId = randomUUID();
      await write(async () => {
        // The group name is a guess.
        await createRow(c, 'flowmachinegroup', {
          flowmachinegroupid: groupId,
          name: 'Default',
          statecode: 0,
          statuscode: 1,
        });
        await updateRow(c, 'flowmachine', machine.flowmachineid, { flowmachinegroupid: groupId });
      });
      return undefined;
    },

    SaveAsDesktopFlow: saveAs('workflow', 'desktopFlowName', 'workflowId'),
    SaveAsDesktopFlowModule: saveAs('desktopflowmodule', 'desktopFlowModuleName', 'desktopflowmoduleid'),
  };
  return { handlers, boundRow, authorize, tableOf, write, stamp, runSession, createRow };
}

// RunDesktopFlow: the pack path creates the session before answering. Without a pack handler the call answers 404 for an
// unknown connection reference (connectionType 2), else the feature is not enabled (no machine).
function registerRunDesktopFlow(api, spec, { boundRow, authorize, tableOf, write, runSession, createRow }) {
  const name = spec.name;
  declarePackAnswered(api, name);
  api.registry.register({
    ...spec,
    handle: async (c) => {
      const workflow = boundRow(c, 'workflow');
      const args = argsOf(c);
      const packed = api.addonHandlers?.get(name);
      if (!packed) {
        const known = tableOf('connectionreference').some(
          (row) => key(row.connectionreferencelogicalname) === key(args.connectionName),
        );
        if (args.connectionType === 2 && args.connectionName && !known) {
          throw new DataError(`Connection reference ${args.connectionName} does not exist.`, 404, 'NotFound', {
            innerCode: '0x80040217',
          }); // native message not known
        }
        throw featureNotEnabled();
      }
      authorize(c, 'workflow', 'read', workflow);
      authorize(c, 'flowsession', 'create');
      const sessionId = randomUUID();
      await write(() =>
        createRow(c, 'flowsession', {
          flowsessionid: sessionId,
          regardingobjectid: workflow.workflowid,
          regardingobjecttypecode: 'workflow',
          parentworkflowid: workflow.workflowid,
          triggertype: 3,
          statuscode: 2,
          outputs: null,
        }),
      );
      // On the API scheduler, so the run is tracked (drain), cancelled when the API closes and never starts after it.
      const key = `job:${sessionId}`;
      stageJob(api.store, key, { kind: 'desktop-flow', flowSessionId: sessionId });
      defaultSchedule(api, () =>
        runJob(
          api.store,
          {
            key,
            name: workflow.name ?? 'RunDesktopFlow',
            kind: 'desktop-flow',
            entity: 'workflow',
            recordId: workflow.workflowid,
            attributes: { flowSessionId: sessionId, processId: workflow.workflowid },
          },
          (span) => runSession(c, packed, workflow, sessionId, span),
        ).catch((error) => api.log?.('desktop flow run failed', { flowSessionId: sessionId, message: error?.message })),
      );
      return respond(c, name, {
        flowsessionId: sessionId,
        licenseCheck: { code: 'ValidLicenseCoverage', message: 'Valid License Coverage' },
      }); // licenseCheck is a guess
    },
  });
}

export function install(api) {
  const ops = operations(api);
  for (const spec of MESSAGES) {
    if (spec.name === 'RunDesktopFlow') {
      registerRunDesktopFlow(api, spec, ops);
      continue;
    }
    const handle = ops.handlers[spec.name];
    if (INTERNAL.has(spec.name)) registerInternalMessage(api, { ...spec, handle });
    else if (PRIVATE.has(spec.name)) registerAddon(api, { ...spec, fallback: featureNotEnabled, absent: () => true });
    else registerAddon(api, { ...spec, handle, fallback: featureNotEnabled, ...DEFAULTS[spec.name] });
  }
}

/** Capability record; dataverse-extensions.mjs adds the operations install registered, the add-on levels with them. */
function describe(api = null) {
  const desktop = api?.addonHandlers?.has('RunDesktopFlow')
    ? { level: 'contract', reason: 'Answered by a trusted pack dataverseMessages handler.' }
    : {
        level: 'inventory',
        reason: 'No machine runs desktop flows: answers FeatureNotEnabled without a pack handler.',
      };
  return {
    name: 'dataverse-addon-flows',
    version: 1,
    kind: 'dataverse-extension',
    level: 'contract',
    reason: 'Store-backed flow, group and solution-component messages with guessed status values and error codes.',
    operations: [{ name: 'RunDesktopFlow', ...desktop }],
    requires: [],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  };
}

export const EXTENSION = { name: 'dataverse-addon-flows', install, describe };
