// The answers of the add-on services Mirage does not run, for an organization in their unconfigured state: absent bound
// rows, rejected input and empty results (lib/dataverse-addon-flows.mjs, -ai.mjs, -pva.mjs, -featurecontrol.mjs).
// @test-kind observation: each answer follows one native capture (operations-functions/1797468188669, operations-actions/1797468488595).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { tokenFor, webApiCall } from './support/dataverse-fixtures.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { addonHandlerExtension, addonHandlers } from '../lib/dataverse-addon-common.mjs';

const APP_ID = '6a000000-0000-4000-8000-00000000000a';
const SECRET_VAR = 'PAQVILO_ADDON_DEFAULTS_SECRET';
const VERSION = 'v9.2';
const ABSENT = 'b0000000-0000-4000-8000-0000000000ff';
const WORKFLOW = 'b0000000-0000-4000-8000-000000000001';
const ACCOUNT = 'b0000000-0000-4000-8000-000000000002';
const CRM = 'Microsoft.Dynamics.CRM.';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const solutionContent = (lines) =>
  Buffer.from(['[FeatureControlSetting]', '', '_meta.type = Invented', ...lines].join('\r\n')).toString('base64');

async function start(extra = []) {
  process.env[SECRET_VAR] = 'addon-defaults-secret';
  const store = await new DataStore({ state: emptyState() }).init();
  const settings = dataverseSettings({
    enabled: true,
    applications: [
      {
        appId: APP_ID,
        displayName: 'Defaults app',
        secretEnvironmentVariable: SECRET_VAR,
        roles: ['System Administrator'],
      },
    ],
  });
  const api = await startDataverseApi({ store, settings, log: () => {}, extensions: [...EXTENSIONS, ...extra] });
  const token = await tokenFor(api, APP_ID, SECRET_VAR);
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const call = async (method, path, body) => {
    const { status, json } = await webApiCall(api.origin, VERSION, method, path, headers, body);
    return { status, body: json };
  };
  return { api, store, call };
}

describe('add-on services answer their unconfigured state', () => {
  let api;
  let store;
  let call;

  before(async () => {
    ({ api, store, call } = await start());
    await store.transact(() => {
      store.state.tables.workflow ??= [];
      store.state.tables.workflow.push({ workflowid: WORKFLOW, name: 'Invented flow', statecode: 0, statuscode: 1 });
      store.state.tables.account ??= [];
      store.state.tables.account.push({ accountid: ACCOUNT, name: 'Invented account', statecode: 0, statuscode: 1 });
      store.state.tables.featurecontrolsetting ??= [];
      store.state.tables.featurecontrolsetting.push({
        featurecontrolsettingid: 'b0000000-0000-4000-8000-000000000010',
        uniquename: 'FCS_PowerVA.Features',
        statecode: 0,
        content: solutionContent([
          'BooleanType&namespace:PowerVA.Features&key:CsacEnabled=true',
          'BooleanType&namespace:PowerVA.Features&key:EnableFeature_InventedOne=true',
          'BooleanType&namespace:PowerVA.Features&key:EnableFeature_InventedTwo=false',
          'IntegerType&namespace:PowerVA.Features&key:Plugins_InventedSeconds=60',
          'BooleanType&namespace:PowerVA.Features&key:JobsMessageDispatcher_Invented=true',
          'BooleanType&namespace:PowerVA.Features&key:Scoped&organizationId:b0000000-0000-4000-8000-000000000099=true',
        ]),
      });
    });
  });

  after(async () => {
    delete process.env[SECRET_VAR];
    await api?.close();
  });

  it('a flow message bound to an absent row answers the flow service RecordNotFound body', async () => {
    const result = await call('POST', `workflows(${ABSENT})/${CRM}ListConnectionReferences`, {});
    assert.equal(result.status, 404);
    assert.equal(result.body.error.code, '0x80048d02');
    const body = JSON.parse(result.body.error.message);
    assert.deepEqual(Object.keys(body), ['errorCode', 'message', 'correlationId']);
    assert.equal(body.errorCode, 'RecordNotFound');
    assert.equal(body.message, `workflow with ID '${ABSENT}' does not exist.`);
    assert.match(body.correlationId, GUID);
    const children = await call('POST', `workflows(${ABSENT})/${CRM}ListChildDesktopFlows`, {});
    assert.equal(children.status, 400);
    assert.equal(children.body.error.code, '0x80040224');
    assert.equal(children.body.error.message, 'Sequence contains no elements');
    // An existing row still reaches the service, which is not enabled.
    const stored = await call('POST', `workflows(${WORKFLOW})/${CRM}ListConnectionReferences`, {});
    assert.equal(stored.body.error.code, '0x80061113');
  });

  it('flow messages reject malformed input before the service', async () => {
    const machines = await call('POST', `${CRM}BatchGetFlowMachineStatus`, { machineIds: 'not-a-list', version: '1' });
    assert.equal(machines.status, 400);
    assert.equal(machines.body.error.code, '0x80048d0b');
    const parsed = JSON.parse(machines.body.error.message);
    assert.equal(parsed.errorCode, 'InvalidArgument');
    assert.equal(parsed.message, "Invalid 'machineIds' input parameter. String list expected.");
    const listed = await call('POST', `${CRM}BatchGetFlowMachineStatus`, { machineIds: '["m1"]', version: '1' });
    assert.equal(listed.body.error.code, '0x80061113');
    const updates = await call('POST', `${CRM}RetrieveFlowUpdates`, { ObjectId: 'invented' });
    assert.equal(updates.body.error.code, '0x80040265');
    assert.equal(updates.body.error.message, 'Invalid objectId: invented');
    const actions = await call('POST', `${CRM}RetrieveConnectorActions`, {
      ConnectionReference: { '@odata.type': `${CRM}account`, accountid: ACCOUNT },
    });
    assert.equal(actions.body.error.code, '0x80040224');
    assert.equal(actions.body.error.message, 'Unexpected entity of type account provided.');
    // The Power Apps connection messages need a user token, which an application user has not.
    const connections = await call('POST', `${CRM}RetrievePowerAppsConnections`, {});
    assert.equal(connections.body.error.code, '0x80040216');
    assert.match(connections.body.error.message, /^AccessToken not found\./);
  });

  it('next runs of no trigger are an empty list', async () => {
    const result = await call('GET', `flowtriggers/${CRM}GetNextRuns()`);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.response, '{"NextRuns":[]}');
  });

  it('AI messages reject malformed input, and a task status of an absent service fails', async () => {
    const job = await call('POST', `${CRM}GetJobStatus`, { istrain: false });
    assert.equal(job.body.error.code, '0x80040265');
    assert.deepEqual(JSON.parse(job.body.error.message), {
      operationStatus: 'Invalid',
      error: { type: 'Error', code: 'InvalidArgument', message: 'Failed to parse GUID: ' },
    });
    const analytics = await call('POST', `${CRM}QuestionAnalytics`, {
      startDateTime: 'a',
      endDateTime: 'b',
      state: 'c',
      botId: 'invented',
    });
    assert.equal(analytics.body.error.code, '0x80048d0b');
    assert.equal(analytics.body.error.message, '`botId` input is empty or an invalid Guid.');
    const task = await call('POST', `${CRM}GetWorkIQTaskStatus`, { sessionId: 'a', workspaceId: 'b' });
    assert.equal(task.body.error.code, '0x80040265');
    assert.equal(task.body.error.message, 'GetWorkIQTaskStatus failed');
    const pm = await call('POST', `${CRM}IsPmEnabled`, {});
    assert.equal(pm.body.response, null);
  });

  it('Copilot Studio reads its feature flags from the solution-form settings and the row version counter', async () => {
    const set = await call('POST', `${CRM}PvaGetFeatureControlSet`, {});
    assert.equal(set.status, 200);
    assert.deepEqual(JSON.parse(set.body.FeatureControlSet), [
      { FeatureName: 'EnableFeature_InventedOne', IsEnabled: true },
      { FeatureName: 'EnableFeature_InventedTwo', IsEnabled: false },
      { FeatureName: 'JobsMessageDispatcher_Invented', IsEnabled: true },
    ]);
    const limit = await call('POST', `${CRM}RetrieveFeatureControlSetting`, {
      NamespaceValue: 'PowerVA.Features',
      FeatureControlName: 'Plugins_InventedSeconds',
    });
    assert.deepEqual(limit.body.FeatureControlSetting, {
      Type: {},
      Value: { Type: 'System.Int32', Value: 60 },
      Name: 'Plugins_InventedSeconds',
      NamespaceValue: 'PowerVA.Features',
    });
    const scoped = await call('POST', `${CRM}RetrieveBoolFeatureControlSetting`, {
      NamespaceValue: 'PowerVA.Features',
      FeatureControlName: 'Scoped',
    });
    assert.equal(scoped.body.error.code, '0x80040216');
    const version = await call('POST', `${CRM}PvaGetMaxDatabaseVersion`, {});
    assert.equal(version.body.VersionInfo, String(store.state.rowVersion ?? 0));
  });

  it('Teams chat linking has no chats, and fails for a row that does not exist', async () => {
    const config = await call('POST', `${CRM}GetEntityLinkChatConfig`, { RegardingEntityName: 'account' });
    assert.equal(config.status, 204);
    const linked = await call('POST', `${CRM}GetLinkedChats`, {
      RegardingEntity: { '@odata.type': `${CRM}account`, accountid: ACCOUNT },
    });
    assert.equal(linked.status, 200);
    assert.deepEqual(linked.body.LinkedChatList, []);
    assert.equal(linked.body.LinkedChatDetails, null);
    const missing = await call('POST', `${CRM}GetLinkedChats`, {
      RegardingEntity: { '@odata.type': `${CRM}account`, accountid: ABSENT },
    });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error.code, '0x80040265');
    assert.equal(missing.body.error.message, 'GetLinkedChatsPlugin.ExecuteCrmPlugin');
  });
});

describe('a pack handler of a flow message with an absent-row answer', () => {
  it('never receives an absent bound row', async () => {
    const seen = [];
    const pack = {
      id: 'invented-flows',
      dataverseMessages: {
        ListConnectionReferences: async (ctx) => {
          seen.push(ctx.target.row?.workflowid);
          return { connectionReferences: '[]' };
        },
      },
    };
    const { api, store, call } = await start([addonHandlerExtension(addonHandlers([pack]))]);
    try {
      await store.transact(() => {
        store.state.tables.workflow ??= [];
        store.state.tables.workflow.push({ workflowid: WORKFLOW, name: 'Invented flow', statecode: 0, statuscode: 1 });
      });
      const absent = await call('POST', `workflows(${ABSENT})/${CRM}ListConnectionReferences`, {});
      assert.equal(absent.status, 404);
      const stored = await call('POST', `workflows(${WORKFLOW})/${CRM}ListConnectionReferences`, {});
      assert.equal(stored.status, 200);
      assert.deepEqual(seen, [WORKFLOW]);
    } finally {
      delete process.env[SECRET_VAR];
      await api.close();
    }
  });
});
