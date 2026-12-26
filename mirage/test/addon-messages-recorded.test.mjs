// The add-on messages of other Power Platform services as an organization without the sales apps answers them: calls on rows
// and solutions that do not exist, blank values, and messages the organization does not have (lib/dataverse-addon-*.mjs).
// @test-kind observation: recorded 2026-12-23, two runs, every answer the same in both
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { addonHandlerExtension, addonHandlers } from '../lib/dataverse-addon-common.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { tokenFor, webApiCall } from './support/dataverse-fixtures.mjs';

const APP_ID = '6b000000-0000-4000-8000-00000000000a';
const SECRET_VAR = 'PAQVILO_ADDON_RECORDED_SECRET';
const ABSENT = 'b1000000-0000-4000-8000-0000000000ff';
const QUEUE = 'b1000000-0000-4000-8000-000000000001';
const CRM = 'Microsoft.Dynamics.CRM.';
const SALES = [
  ...['WinQuote', 'ConvertQuoteToSalesOrder', 'ConvertSalesOrderToInvoice', 'GenerateQuoteFromOpportunity'],
  ...['CalculateActualValueOpportunity', 'QualifyLead'],
];
const CORRELATION = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

async function start(packs = []) {
  process.env[SECRET_VAR] = 'addon-recorded-secret';
  const state = emptyState();
  state.tables.workqueue = [
    { workqueueid: QUEUE, name: 'Invented queue', statecode: 0, statuscode: 1, inputschematype: 0 },
  ];
  const store = await new DataStore({ state }).init();
  const settings = dataverseSettings({
    enabled: true,
    applications: [
      {
        appId: APP_ID,
        displayName: 'Add-on app',
        secretEnvironmentVariable: SECRET_VAR,
        roles: ['System Administrator'],
      },
    ],
  });
  const api = await startDataverseApi({
    store,
    settings,
    log: () => {},
    extensions: [...EXTENSIONS, addonHandlerExtension(addonHandlers(packs))],
  });
  const headers = {
    authorization: `Bearer ${await tokenFor(api, APP_ID, SECRET_VAR)}`,
    'content-type': 'application/json',
  };
  const call = async (method, path, body) => {
    const { status, json } = await webApiCall(api.origin, 'v9.2', method, path, headers, body);
    return { status, code: json?.error?.code, message: json?.error?.message, body: json };
  };
  const model = async () => (await fetch(`${api.origin}/api/data/v9.2/$metadata`, { headers })).text();
  return { api, store, call, model };
}

describe('add-on messages as recorded', () => {
  let org;
  before(async () => {
    org = await start();
  });
  after(async () => {
    delete process.env[SECRET_VAR];
    await org?.api.close();
  });
  const post = (path, body = {}) => org.call('POST', path, body);
  const onAbsent = (set, name) => post(`${set}(${ABSENT})/${CRM}${name}`);

  it('answers RecordNotFound for a missing row of the desktop flow and work queue messages', async () => {
    for (const [set, table, name] of [
      ['workflows', 'workflow', 'CancelAllCloudFlowRuns'],
      ['desktopflowmodules', 'desktopflowmodule', 'AddRequiredUIElementCollectionComponentsToSolutions'],
      ['flowsessions', 'flowsession', 'CancelDesktopFlowRun'],
      ['flowsessions', 'flowsession', 'TriggerDesktopFlowRunCallback'],
      ['flowmachinegroups', 'flowmachinegroup', 'DeleteFlowMachineGroup'],
      ['flowmachines', 'flowmachine', 'RestartHostedMachine'],
      ['workqueues', 'workqueue', 'Dequeue'],
    ]) {
      const answer = await onAbsent(set, name);
      assert.deepEqual([answer.status, answer.code], [404, '0x80048d02'], name);
      const { correlationId, ...error } = JSON.parse(answer.message);
      assert.deepEqual(error, {
        errorCode: 'RecordNotFound',
        message: `${table} with ID '${ABSENT}' does not exist.`,
      });
      assert.match(correlationId, CORRELATION);
    }
  });

  it('answers a missing machine network and machine group with the text of the table', async () => {
    const network = await onAbsent('flowmachinenetworks', 'UpdateFlowMachineNetwork');
    assert.deepEqual([network.status, network.code], [404, '0x80048d02']);
    assert.equal(JSON.parse(network.message).message, `Entity 'flowmachinenetwork' With Id = ${ABSENT} Does Not Exist`);
    const group = await onAbsent('flowmachinegroups', 'RotateGroupKey');
    assert.deepEqual([group.status, group.code], [500, '0x80048d0a']);
    const { correlationId, ...error } = JSON.parse(group.message);
    assert.deepEqual(error, {
      errorCode: 'CdsError',
      message: `Entity 'flowmachinegroup' With Id = ${ABSENT} Does Not Exist Cds Error code: -2147220969`,
    });
    assert.match(correlationId, CORRELATION);
  });

  it('does nothing for a missing row with three messages', async () => {
    const cleared = await onAbsent('workqueues', 'ClearWorkQueue');
    assert.deepEqual([cleared.status, cleared.body.isDeletionGoingAsync], [200, false]);
    assert.equal((await onAbsent('workqueues', 'ComputeSlaWorkQueueItem')).status, 204);
    assert.equal((await onAbsent('workflows', 'AddRequiredDesktopFlowComponentsToSolutions')).status, 204);
  });

  it('has no sales message without the sales tables, and none of the private process messages', async () => {
    for (const [method, name] of [
      ['POST', 'WinQuote'],
      ['GET', 'ConvertQuoteToSalesOrder'],
      ['GET', 'ConvertSalesOrderToInvoice'],
      ['GET', 'GenerateQuoteFromOpportunity'],
      ['GET', 'CalculateActualValueOpportunity'],
      ['POST', 'QualifyLead'],
      ['POST', 'CreateProcessWithWfomJson'],
      ['GET', 'RetrieveProcessWithWfomJson'],
      ['POST', 'UpdateProcessWithWfomJson'],
    ]) {
      const answer = await org.call(method, method === 'GET' ? `${name}()` : name, method === 'GET' ? undefined : {});
      assert.deepEqual(
        [answer.status, answer.code, answer.message],
        [404, '0x80060888', `Resource not found for the segment '${name}'.`],
      );
    }
  });

  it('declares none of the messages it does not have in $metadata', async () => {
    const model = await org.model();
    for (const name of [
      ...SALES,
      'CreateProcessWithWfomJson',
      'RetrieveProcessWithWfomJson',
      'UpdateProcessWithWfomJson',
    ])
      assert.ok(!model.includes(`Name="${name}`), name);
    assert.ok(model.includes('Name="ClearWorkQueue"'));
  });

  it('refuses a solution that does not exist in every source control message', async () => {
    const given = { SolutionUniqueName: 'x_none' };
    for (const [name, body] of [
      ['CommitToGit', { ...given, CommitMessage: 'x' }],
      ['DisconnectFromGit', given],
      ['PreValidateGitComponents', given],
      ['PullChangesFromGit', given],
      ['PullChangesFromGitAsync', given],
      ['RefreshChangesFromGit', given],
    ]) {
      const answer = await post(name, body);
      assert.deepEqual(
        [answer.status, answer.code, answer.message],
        [404, '0x80040217', 'The given solution unique name (x_none) is not valid'],
        name,
      );
    }
    const exported = { SolutionName: 'x_none', Managed: false, ReleaseBranch: 'main' };
    const direct = await post('ExportSolutionFromGit', exported);
    assert.deepEqual(
      [direct.status, direct.code, direct.message],
      [400, '0x80040216', 'An unexpected error occurred.'],
    );
    const queued = await post('ExportSolutionFromGitAsync', exported);
    assert.deepEqual(
      [queued.status, queued.code, queued.message],
      [400, '0x80040216', 'Solution with unique name x_none not found'],
    );
    const valid = await post('ValidateSourceControlConnection');
    assert.deepEqual([valid.status, valid.body.IsValid], [200, true]);
  });

  it('refuses blank and unknown values with the text of each message', async () => {
    const aiText = (code, message) =>
      JSON.stringify({ operationStatus: 'Invalid', error: { type: 'Error', code, message } });
    const required = /^The 'workspaceId' parameter is required\. CorrelationId: [0-9a-f-]{36}$/;
    for (const [name, body, status, code, message] of [
      [
        'CreateVirtualConnectorTable',
        {},
        400,
        '0x80040203',
        "Required field 'CreateVirtualConnectorTableMetadata' is missing for RequestName='CreateVirtualConnectorTable'",
      ],
      [
        'DeleteAutomatedPlugin',
        { pluginid: 'x_none' },
        400,
        '0x80040224',
        'The plug-in type could not be found in the plug-in assembly: Microsoft.PowerFx.AutomatedPluginDeleter',
      ],
      [
        'DeleteInstantPlugin',
        { FxExpressionUniqueName: 'x_none' },
        400,
        '0x80040265',
        'An unexpected error occurred while deleting customapi corresponding to x_none: FxExpression with uniqueName x_none not found',
      ],
      [
        'DiscoverFabricAISkills',
        { workspaceId: 'x_none' },
        400,
        '0x80048d0b',
        'Need workspaceid key case-sensitive and value has to be guid.',
      ],
      [
        'DiscoverFabricWorkspaces',
        {},
        400,
        '0x80040216',
        'AccessToken not found. Please make sure plugin is registered as synchronous and not called with app credentials.',
      ],
      [
        'GetJobStatus',
        { istrain: false, correlationid: ABSENT },
        400,
        '0x80040265',
        aiText('BadRequest', `Unable to find job for correlationId ${ABSENT}`),
      ],
      ['GetWorkIQTaskStatus', { sessionId: '', workspaceId: '' }, 400, '0x80040265', required],
      ['McpGetWorkIQTaskStatus', { sessionId: '', workspaceId: '' }, 400, '0x80040265', required],
      [
        'QuestionAnalytics',
        { startDateTime: '', endDateTime: '', state: '', botId: ABSENT },
        400,
        '0x80048d0b',
        '`startDateTime` input is empty or an invalid DateTime.',
      ],
      [
        'RecognizeText',
        { base64encoded: '' },
        400,
        '0x80040265',
        aiText('InvalidArgument', 'image string can not be empty'),
      ],
      [
        'SummarizeRecord',
        { EntityLogicalName: 'account', Id: ABSENT },
        500,
        '0x80048d0a',
        `Unable to create entity record for summarize: Unable to fetch account record ${ABSENT}`,
      ],
      [
        'copilotquerytextcontext',
        { searchText: '' },
        400,
        '0x80048d0b',
        'Invalid request parameters. Search text can not be null.',
      ],
    ]) {
      const answer = await post(name, body);
      assert.deepEqual([answer.status, answer.code], [status, code], `${name}: ${answer.message}`);
      if (message instanceof RegExp) assert.match(answer.message, message);
      else assert.equal(answer.message, message);
    }
    assert.equal((await post('RetrieveFlowUpdates', { ObjectId: ABSENT })).status, 204);
  });

  it('reports a missing record and a missing AI configuration inside the JSON of the service', async () => {
    const summary = await post('AISummarizeRecord', { EntityLogicalName: 'account', Id: ABSENT });
    assert.deepEqual([summary.status, summary.code], [400, '0x80040265']);
    const { operationStatus, error } = JSON.parse(summary.message);
    assert.deepEqual([operationStatus, error.type, error.code], ['Error', 'Error', 'InternalServerError']);
    const intro =
      'Unable to create entity record for summarize Microsoft.Xrm.Sdk.InvalidPluginExecutionException: ' +
      `{"operationStatus":"Invalid","error":{"type":"Error","code":"OperationNotSupported","message":"Unable to fetch account record ${ABSENT}"}}`;
    assert.ok(error.message.startsWith(intro), error.message);
    const checked = await post('ValidateAIConfiguration', { version: '1.0', aiconfigurationId: ABSENT });
    assert.equal(checked.status, 200);
    const { dateTime, ...overall } = JSON.parse(checked.body.result).overallError;
    assert.ok(!Number.isNaN(Date.parse(dateTime)));
    assert.deepEqual(overall, {
      type: 'Error',
      code: 'InternalError',
      message: `{"operationStatus":"Invalid","error":{"type":"Error","code":"BadRequest","message":"Entity 'msdyn_aiconfiguration' With Id = ${ABSENT} Does Not Exist"}}`,
      properties: null,
      innerErrors: null,
    });
  });

  it('serves a work queue by its lowest priority number, and 200 is the default', async () => {
    const queue = (name, body) => post(`workqueues(${QUEUE})/${CRM}${name}`, body);
    const typed = (columns) => ({ '@odata.type': `${CRM}workqueueitem`, ...columns });
    assert.equal((await queue('Dequeue')).status, 204, 'an empty queue');
    const plain = await queue('EnqueueWorkQueueItem', { workQueueItem: typed({ name: 'plain' }) });
    assert.equal(plain.status, 200, plain.message);
    assert.equal(plain.body.workQueueItemRecord, null);
    const urgent = await queue('EnqueueWorkQueueItem', {
      workQueueItem: typed({ name: 'urgent', priority: 100 }),
      returnCreated: true,
    });
    assert.equal(urgent.body.workQueueItemRecord.workqueueitemid, urgent.body.workQueueItemId);
    const { UserId } = (await org.call('GET', 'WhoAmI()')).body;
    for (const [name, priority] of [
      ['urgent', 100],
      ['plain', 200],
    ]) {
      const { body } = await queue('Dequeue');
      assert.deepEqual(
        [body.name, body.priority, body.statecode, body.statuscode, body._processinguser_value],
        [name, priority, 1, 1, UserId],
      );
    }
    const history = await post(
      `workqueueitems(${plain.body.workQueueItemId})/${CRM}AddWorkQueueItemProcessingHistoryEntry`,
      { item: { '@odata.type': `${CRM}expando`, name: 'x' } },
    );
    assert.deepEqual(
      [history.status, history.code, history.message],
      [400, '0x80040224', 'LogicalName must be set before calling ToEntity()'],
    );
    assert.deepEqual((await queue('ClearWorkQueue')).body.isDeletionGoingAsync, false);
    assert.equal(org.store.state.tables.workqueueitem.length, 0);
  });
});

// @test-kind contract: a trusted pack's handler answers a message that the organization itself does not have
it('a pack handler answers a sales message without the sales tables', async () => {
  const org = await start([{ id: 'invented-sales-pack', dataverseMessages: { WinQuote: async () => undefined } }]);
  try {
    assert.equal((await org.call('POST', 'WinQuote', {})).status, 204);
  } finally {
    delete process.env[SECRET_VAR];
    await org.api.close();
  }
});
