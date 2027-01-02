// @test-kind unproven: local model of classic workflows and ExecuteWorkflow runs; no native capture cited
// Workflows in the Dataverse API: seeded workflow rows from Solution sources, activation on PATCH, ExecuteWorkflow (background
// and real-time, classic and cloud), the documented refusals, and the trusted classic handler contract.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { hashSecret } from '../lib/dataverse-auth.mjs';
import { uuidV5 } from '../lib/dataverse-security.mjs';
import {
  readSolutionWorkflows,
  workflowExtension,
  workflowHandlers,
  workflowsWithActivation,
} from '../lib/dataverse-workflows.mjs';
import { organizationPrincipalContext } from '../lib/dataverse-principal-context.mjs';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import { createSimulator } from '../server.mjs';
import { settleCommittedWork } from '../lib/committed-work.mjs';
import { createTraceStore } from '../lib/trace-store.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { actionDuringPublication, reloadDuringAction } from './support/source-refresh-gate.mjs';
import { startListWorkflowSimulator } from './support/list-workflow-fixture.mjs';
import { bearerCall } from './support/web-api.mjs';

const APP_ID = '22222222-2222-2222-2222-222222222222';
const PUBLIC_APP_ID = '44444444-4444-4444-4444-444444444444';
const SECRET_VAR = 'PAQVILO_WORKFLOWS_SECRET';
const PASSWORD = 'Pass!23';
const BASIC_OID = '66666666-6666-6666-6666-666666666666';
const NONE_OID = '77777777-7777-7777-7777-777777777777';
const WIDGET = 'aaaaaaaa-0000-0000-0000-000000000011';
const WF = (n) => `bbbbbbbb-0000-0000-0000-0000000001${String(n).padStart(2, '0')}`;
const CRM = 'Microsoft.Dynamics.CRM.';

// Definitions of the cloud flows: an on-demand Dataverse trigger, and a request (powerpages) trigger.
const DATAVERSE_FLOW = {
  triggers: {
    row: {
      type: 'OpenApiConnectionWebhook',
      inputs: {
        host: { apiId: '/apis/shared_commondataserviceforapps', operationId: 'SubscribeWebhookTrigger' },
        parameters: {
          'subscriptionRequest/message': 1,
          'subscriptionRequest/entityname': 'contoso_widget',
          'subscriptionRequest/scope': 4,
        },
      },
    },
  },
  actions: {},
};
const REQUEST_FLOW = {
  triggers: { manual: { type: 'Request', kind: 'powerpages', inputs: { schema: { type: 'object', properties: {} } } } },
  actions: {},
};

// A workflow fact as readSolutionWorkflows returns it.
function fact(id, overrides = {}) {
  return {
    id,
    name: `Invented ${id.slice(-2)}`,
    uniquename: null,
    category: 0,
    type: 1,
    mode: 0,
    scope: 4,
    ondemand: true,
    subprocess: false,
    triggeroncreate: false,
    triggerondelete: false,
    triggeronupdateattributelist: null,
    primaryentity: 'contoso_widget',
    state: 1,
    runas: 0,
    istransacted: true,
    asyncautodelete: false,
    syncworkflowlogonfailure: false,
    xaml: '<Activity />',
    clientdata: null,
    ...overrides,
  };
}

const FACTS = [
  fact(WF(1)), // activated, on-demand, handler
  fact(WF(2)), // activated, on-demand, no handler: placeholder
  fact(WF(3), { state: 0, statuscode: 1 }), // draft
  fact(WF(4), { ondemand: false }), // activated, not on-demand, not a child
  fact(WF(5), { mode: 1, uniquename: 'Realtime_Invented' }), // real-time, handler keyed by unique name
  fact(WF(6), { category: 5, xaml: null, clientdata: '{}' }), // cloud flow, on-demand, dataverse trigger
  fact(WF(7), { category: 5, xaml: null, clientdata: '{}', ondemand: false }),
  fact(WF(8), { category: 5, xaml: null, clientdata: '{}' }), // cloud flow, on-demand, request trigger (not valid)
  fact(WF(9), { state: 0, ondemand: false, triggeroncreate: false }), // automatic draft with no trigger: publish refused
  fact(WF(10), { ondemand: true, state: 1 }), // activated, on-demand: toggled off and on by PATCH
  fact(WF(21), { type: 3, state: 0, ondemand: false }), // a workflow template
];
const FLOWS = { [WF(6)]: DATAVERSE_FLOW, [WF(8)]: REQUEST_FLOW, [WF(7)]: DATAVERSE_FLOW };
const DIAGNOSTICS = [];

function fixtureState() {
  const state = emptyState();
  state.mappings.contoso_widget = {
    logicalName: 'contoso_widget',
    entitySet: 'contoso_widgets',
    idColumn: 'contoso_widgetid',
    nameColumn: 'name',
    userConfigured: true,
    fields: { name: { dataverseType: 'nvarchar' }, status: { dataverseType: 'int' } },
    relationships: {},
  };
  state.tables.contoso_widget = [{ contoso_widgetid: WIDGET, name: 'alpha', status: 1 }];
  return state;
}

describe('dataverse workflows: rows, activation and ExecuteWorkflow over HTTP', () => {
  let api;
  let store;
  let origin;
  let tenantId;
  let organizationId;
  let appToken;
  let noneToken;

  before(async () => {
    process.env[SECRET_VAR] = 'workflows-secret';
    store = await new DataStore({ state: fixtureState() }).init();
    const settings = dataverseSettings({
      enabled: true,
      applications: [
        {
          appId: APP_ID,
          displayName: 'Workflows app',
          secretEnvironmentVariable: SECRET_VAR,
          roles: ['System Administrator'],
        },
        {
          appId: PUBLIC_APP_ID,
          displayName: 'Public app',
          publicClient: true,
          redirectUris: ['http://localhost:1/cb'],
        },
      ],
      users: [
        { domainname: 'basic@example.test', fullname: 'Basic', objectId: BASIC_OID, roles: ['Basic User'] },
        { domainname: 'none@example.test', fullname: 'None', objectId: NONE_OID, roles: [] },
      ],
    });
    const handlers = workflowHandlers([
      {
        id: 'invented-pack',
        workflows: {
          [WF(1)]: async ({ target, api: runApi, trace }) => {
            trace('handled classic');
            const row = runApi.store.state.tables.contoso_widget.find((r) => r.contoso_widgetid === target.id);
            row.status = 77;
            return { message: 'handled' };
          },
          // A real-time handler: the write is part of the request's transaction.
          Realtime_Invented: async ({ target, api: runApi }) => {
            runApi.store.state.tables.contoso_widget.find((r) => r.contoso_widgetid === target.id).status = 88;
          },
        },
      },
    ]);
    api = await startDataverseApi({
      store,
      settings,
      log: () => {},
      extensions: [
        ...EXTENSIONS,
        workflowExtension({
          facts: FACTS,
          handlers,
          cloudFlow: (id) =>
            FLOWS[id]
              ? { definition: FLOWS[id], mode: 'exported', connectors: createConnectorRuntime({ store }) }
              : null,
          diagnostic: (entry) => DIAGNOSTICS.push(entry),
        }),
      ],
    });
    origin = api.origin;
    tenantId = api.tenantId;
    organizationId = api.organizationId;
    await store.transact(() => {
      store.state.dataverse.passwords ??= {};
      for (const oid of [BASIC_OID, NONE_OID])
        store.state.dataverse.passwords[uuidV5(organizationId, `systemuser:oid:${oid}`)] = hashSecret(PASSWORD);
    });
    appToken = await clientToken();
    noneToken = await userToken('none@example.test');
  });

  after(async () => {
    delete process.env[SECRET_VAR];
    await api?.close();
  });

  async function clientToken() {
    const response = await fetch(`${origin}/${tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: APP_ID,
        client_secret: process.env[SECRET_VAR],
        scope: `${origin}/.default`,
      }),
    });
    return (await response.json()).access_token;
  }

  async function userToken(username) {
    const response = await fetch(`${origin}/${tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'password',
        client_id: PUBLIC_APP_ID,
        username,
        password: PASSWORD,
        scope: `${origin}/.default`,
      }),
    });
    return (await response.json()).access_token;
  }

  // One request. The default token is the System Administrator application.
  const call = (path, options) => bearerCall(origin, () => appToken)(path, options);
  const webApi = (suffix) => `/api/data/v9.2/${suffix}`;
  const executeOf = (id) => webApi(`workflows(${id})/${CRM}ExecuteWorkflow`);
  const widgetRef = { EntityId: WIDGET };
  const activationOf = (id) => uuidV5(organizationId, `workflow-activation:${id}`);
  const row = async (logical, id) => (await call(webApi(`${logical}(${id})`))).json();

  // An ExecuteWorkflow run is a system job on the store's scheduler (dataverse-async.mjs): settle it, then read its row once.
  async function finished(jobId) {
    await settleCommittedWork(store, []);
    const job = await row('asyncoperations', jobId);
    assert.equal(job.statecode, 3, `job ${jobId} finished`);
    return job;
  }

  async function errorOf(response) {
    assert.ok(response.status >= 400, `expected an error, got ${response.status}`);
    return (await response.json()).error;
  }

  // @test-kind contract: the workflow runner propagates a simulator source conflict unchanged; it is not a workflow failure.
  it('propagates the original source conflict of a real-time run without a log or process session', async () => {
    const realtime = WF(5);
    const definition = () => store.tableRows('workflow').find((row) => row.workflowid === realtime);
    const user = store
      .tableRows('systemuser')
      .find((row) => row.systemuserid === uuidV5(organizationId, 'systemuser:SYSTEM'));
    assert.ok(definition() && user, 'the real-time workflow and the SYSTEM user are seeded');
    await store.transact(() => {
      definition().syncworkflowlogonfailure = true;
    });
    const conflict = Object.assign(new Error('Portal sources changed while resolving this page.'), {
      status: 409,
      code: 'SourceRefreshConflict',
    });
    const counts = () => ({
      status: store.tableRows('contoso_widget').find((row) => row.contoso_widgetid === WIDGET).status,
      logs: store.tableRows('workflowlog').length,
      sessions: store.tableRows('processsession').length,
    });
    const before = counts();
    let checks = 0;
    try {
      await assert.rejects(
        api.organization.api.executePortalListWorkflow({
          workflowId: realtime,
          entity: 'contoso_widget',
          recordId: WIDGET,
          authorize: async () => null,
          principal: async () => organizationPrincipalContext(store, user),
          // The check after the handler ran (attempt's second verify) reports the overlapping publication.
          verify: () => {
            if (++checks === 2) throw conflict;
          },
        }),
        (error) => error === conflict && error.status === 409 && error.code === 'SourceRefreshConflict',
      );
    } finally {
      await store.transact(() => {
        definition().syncworkflowlogonfailure = false;
      });
    }
    assert.equal(checks, 2, 'the handler ran before the conflict');
    assert.deepEqual(counts(), before);
  });

  it('seeds each Solution workflow as a row, and each activated one with its activation row', async () => {
    const definition = await row('workflows', WF(1));
    assert.equal(definition.name, 'Invented 01');
    assert.equal(definition.category, 0);
    assert.equal(definition.type, 1);
    assert.equal(definition.statecode, 1);
    assert.equal(definition.statuscode, 2);
    assert.equal(definition.ondemand, true);
    assert.equal(definition.primaryentity, 'contoso_widget');
    assert.equal(definition._activeworkflowid_value, activationOf(WF(1)));
    const activation = await row('workflows', activationOf(WF(1)));
    assert.equal(activation.type, 2);
    assert.equal(activation._parentworkflowid_value, WF(1));
    const cloud = await row('workflows', WF(6));
    assert.equal(cloud.category, 5);
    assert.equal(cloud.clientdata, '{}');
    const draft = await row('workflows', WF(3));
    assert.equal(draft.statecode, 0);
    assert.equal(draft._activeworkflowid_value, null);
  });

  it('answers an unknown workflow id with the native workflow message', async () => {
    const error = await errorOf(
      await call(executeOf('cccccccc-0000-0000-0000-000000000001'), { method: 'POST', body: widgetRef }),
    );
    assert.equal(error.code, '0x8006040b');
  });

  it('refuses a draft classic workflow, a classic workflow that is not on-demand and a call without EntityId', async () => {
    assert.equal((await errorOf(await call(executeOf(WF(3)), { method: 'POST', body: widgetRef }))).code, '0x80045047');
    assert.equal((await errorOf(await call(executeOf(WF(4)), { method: 'POST', body: widgetRef }))).code, '0x80045046');
    // The OData reader refuses the body first (recorded natively: operations-actions ExecuteWorkflow.workflow.empty).
    const missing = await errorOf(await call(executeOf(WF(1)), { method: 'POST', body: {} }));
    assert.equal(missing.code, '0x80048d19');
    assert.match(missing.message, /The missing parameters are: EntityId\.$/);
  });

  it('refuses a cloud flow that is not on-demand, and one whose trigger is not a Dataverse trigger, naming the flow', async () => {
    const notOnDemand = await errorOf(await call(executeOf(WF(7)), { method: 'POST', body: widgetRef }));
    assert.equal(notOnDemand.code, '0x80060479');
    assert.ok(notOnDemand.message.includes("'Invented 07'"));
    const request = await errorOf(await call(executeOf(WF(8)), { method: 'POST', body: widgetRef }));
    assert.equal(request.code, '0x80060476');
    assert.ok(request.message.includes('Invented 08'));
  });

  // @test-kind observation: a recorded native bound action called without its namespace answers 404 0x80060888 naming the segment
  it('answers a call with no namespace prefix with the segment-not-found message', async () => {
    const response = await call(webApi(`workflows(${WF(1)})/ExecuteWorkflow`), { method: 'POST', body: widgetRef });
    assert.equal(response.status, 404);
    assert.deepEqual((await response.json()).error, {
      code: '0x80060888',
      message: "Resource not found for the segment 'ExecuteWorkflow'",
    });
  });

  it('starts a background run of an activated on-demand classic workflow: an asyncoperation of type 10 that a handler completes', async () => {
    const response = await call(executeOf(WF(1)), { method: 'POST', body: widgetRef });
    assert.equal(response.status, 200, await response.clone().text());
    const { asyncoperationid } = await response.json();
    const job = await finished(asyncoperationid);
    assert.equal(job.operationtype, 10);
    assert.equal(job.statuscode, 30);
    assert.equal(job.message, 'handled');
    assert.equal(job._regardingobjectid_value, WIDGET);
    assert.equal(job._workflowactivationid_value, activationOf(WF(1)));
    assert.equal(store.tableRows('contoso_widget')[0].status, 77);
    const logs = store.tableRows('workflowlog').filter((log) => log.asyncoperationid?.id === asyncoperationid);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].status, 2);
  });

  it('ends a background run of a classic workflow with no handler as Canceled, with the placeholder message', async () => {
    DIAGNOSTICS.length = 0;
    const { asyncoperationid } = await (await call(executeOf(WF(2)), { method: 'POST', body: widgetRef })).json();
    const job = await finished(asyncoperationid);
    assert.equal(job.statuscode, 32);
    assert.match(job.message, /classic workflow XAML is not executed/);
    assert.ok(DIAGNOSTICS.some((entry) => entry.code === 'WORKFLOW_PLACEHOLDER' && entry.workflowId === WF(2)));
  });

  it('runs a real-time classic workflow inside the request, so its write is visible at once', async () => {
    const response = await call(executeOf(WF(5)), { method: 'POST', body: widgetRef });
    // Hosted, two captures: 204 without a body, because there is no job.
    assert.deepEqual([response.status, await response.text()], [204, '']);
    assert.equal(store.tableRows('contoso_widget')[0].status, 88);
  });

  it('runs an exported cloud flow as a background job that completes; its flow-run span carries the flow name', async () => {
    // A trace store for this run only (data.mjs and the flow runtime read store.traces per call).
    store.traces = createTraceStore();
    try {
      const { asyncoperationid } = await (await call(executeOf(WF(6)), { method: 'POST', body: widgetRef })).json();
      const job = await finished(asyncoperationid);
      assert.equal(job.operationtype, 10);
      assert.equal(job.statuscode, 30);
      const runs = store.traces.spans({ kind: 'flow-run' }).items;
      assert.deepEqual(
        runs.map((span) => [span.name, span.attributes.trigger]),
        [['Invented 06', 'ExecuteWorkflow']],
      );
    } finally {
      delete store.traces;
    }
  });

  // @test-kind unproven+security: local model of the workflow privilege check
  it('refuses a call from a user with no roles on the workflow privilege', async () => {
    const none = await errorOf(await call(executeOf(WF(1)), { method: 'POST', body: widgetRef, token: noneToken }));
    assert.equal(none.code, '0x80040220');
    assert.match(none.message, /missing prvReadWorkflow privilege/);
  });

  it('refuses a PATCH of a published definition, of an activation row, and a DELETE of an activation row', async () => {
    const patchDefinition = await call(webApi(`workflows(${WF(1)})`), { method: 'PATCH', body: { name: 'renamed' } });
    assert.equal((await errorOf(patchDefinition)).code, '0x80045002');
    const patchActivation = await call(webApi(`workflows(${activationOf(WF(1))})`), {
      method: 'PATCH',
      body: { name: 'renamed' },
    });
    assert.equal((await errorOf(patchActivation)).code, '0x80045003');
    const deleteActivation = await call(webApi(`workflows(${activationOf(WF(1))})`), { method: 'DELETE' });
    assert.equal((await errorOf(deleteActivation)).code, '0x80045004');
  });

  it('refuses to publish an automatic classic workflow with no activation parameters', async () => {
    const response = await call(webApi(`workflows(${WF(9)})`), { method: 'PATCH', body: { statecode: 1 } });
    assert.equal((await errorOf(response)).code, '0x80045018');
  });

  it('refuses to publish a definition of a type that cannot be published', async () => {
    store.state.tables.workflow.push({
      workflowid: WF(20),
      name: 'Invented unknown',
      category: 0,
      type: 9,
      mode: 0,
      statecode: 0,
      statuscode: 1,
      primaryentity: 'contoso_widget',
    });
    const response = await call(webApi(`workflows(${WF(20)})`), { method: 'PATCH', body: { statecode: 1 } });
    assert.equal((await errorOf(response)).code, '0x8004500d'); // the error body is lower-cased, as every code is
  });

  // Adds one switched-off cloud flow with a button trigger per entry: its id and its actions.
  const addButtonFlows = (definitions) => {
    for (const [id, actions] of Object.entries(definitions)) {
      FLOWS[id] = { triggers: { manual: { type: 'Request', kind: 'Button' } }, actions };
      store.state.tables.workflow.push({
        workflowid: id,
        name: 'Invented flow',
        category: 5,
        type: 1,
        mode: 0,
        statecode: 0,
        statuscode: 1,
        primaryentity: 'none',
      });
    }
  };
  const turnOn = (id) => call(webApi(`workflows(${id})`), { method: 'PATCH', body: { statecode: 1 } });

  // @test-kind observation: parent flows turned on through the Web API of a hosted organization, recorded 2026-12-24, two runs: a child without a Response action refuses it, also one with only a Wait or a Terminate; a Response in a branch is enough. Two such children are reported together.
  it('refuses to turn on a cloud flow whose child flow has no Response action', async () => {
    const ids = { silent: WF(81), stops: WF(82), answers: WF(83) },
      calls = (...names) =>
        Object.fromEntries(
          names.map((name) => [name, { type: 'Workflow', inputs: { host: { workflowReferenceName: ids[name] } } }]),
        ),
      never = { type: 'If', expression: { equals: [1, 2] }, actions: { reply: { type: 'Response', inputs: {} } } };
    const definitions = {
      [ids.silent]: { note: { type: 'Compose', inputs: 1 } },
      [ids.stops]: { stop: { type: 'Terminate', inputs: { runStatus: 'Cancelled' } } },
      [ids.answers]: { never },
      [WF(84)]: { scope: { type: 'Scope', actions: calls('silent', 'answers') } },
      [WF(85)]: calls('silent', 'stops'),
      [WF(86)]: calls('answers'),
    };
    addButtonFlows(definitions);
    const refusal = async (id) => {
      const response = await turnOn(id);
      assert.equal(response.status, 400);
      const { code, message } = await errorOf(response);
      assert.equal(code, '0x80060467');
      assert.equal(store.tableRows('workflow').find((row) => row.workflowid === id).statecode, 0);
      return JSON.parse(message).error;
    };
    const missing = (id) => ({
      code: 'ChildFlowMissingResponseOperation',
      message: `The workflow with id '${id}', name ${id} cannot be used as a child workflow because it is missing a response action.`,
    });
    assert.deepEqual(await refusal(WF(84)), missing(ids.silent));
    assert.deepEqual(await refusal(WF(85)), {
      code: 'MultipleErrorsOccurred',
      message: "Multiple errors occurred: 'BadRequest,BadRequest'. Please see details.",
      details: [missing(ids.silent), missing(ids.stops)],
    });
    assert.equal((await turnOn(WF(86))).status, 204);
  });

  // @test-kind observation: recorded 2027-01-01 in a hosted environment, two runs each: turning on a flow is refused when an action reads body() of a parallel action, when two actions initialize one variable, and when "Add a new row" has related rows in a field of their own. The recorded text of the first also has a line and a column, which Mirage leaves out.
  it('refuses to turn on a cloud flow whose definition the service refuses', async () => {
    const total = { type: 'InitializeVariable', inputs: { variables: [{ name: 'total', type: 'integer' }] } },
      ok = (name) => ({ runAfter: { [name]: ['Succeeded'] } }),
      reader = { type: 'Compose', inputs: "@body('Other')" },
      add = (parameters) => ({
        type: 'OpenApiConnection',
        inputs: {
          host: {
            apiId: '/providers/Microsoft.PowerApps/apis/shared_commondataserviceforapps',
            operationId: 'CreateRecord',
          },
          parameters: { entityName: 'contacts', ...parameters },
        },
      });
    const definitions = {
      [WF(87)]: { Other: { type: 'ParseJson', inputs: { content: {} } }, Reader: reader },
      [WF(88)]: { First: total, Second: { ...total, ...ok('First') } },
      [WF(89)]: { Other: { type: 'ParseJson', inputs: { content: {} } }, Reader: { ...reader, ...ok('Other') } },
      [WF(90)]: { Group: { type: 'Scope', actions: { Add: add({ 'item/contact_activity_parties': "@json('[]')" }) } } },
      [WF(91)]: { Add: add({ item: `@json('{"contact_activity_parties":[]}')` }) },
    };
    addButtonFlows(definitions);
    for (const [id, text, code = 'InvalidFlow'] of [
      [
        WF(87),
        "The template validation failed: 'The inputs of template action 'Reader' cannot reference action 'Other'. Action 'Other' must either be in 'runAfter' path or within a scope action on the 'runAfter' path of action 'Reader', or be a Trigger.'.",
      ],
      [
        WF(88),
        "A variable must only be initialized once. The variables 'total' are initialized in two or more of these actions ''.",
      ],
      [
        WF(90),
        "Flow save failed with code 'WorkflowOperationParametersExtraParameter' and message 'The API operation does not contain a definition for parameter 'item/contact_activity_parties'.'.",
        'InvalidOpenApiFlow',
      ],
    ]) {
      const response = await turnOn(id);
      assert.equal(response.status, 400);
      assert.deepEqual(await errorOf(response), {
        code: '0x80060467',
        message: `Flow client error returned with status code "BadRequest" and details "{"error":{"code":"${code}","message":"${text}"}}".`,
      });
      assert.equal(store.tableRows('workflow').find((row) => row.workflowid === id).statecode, 0);
    }
    for (const id of [WF(89), WF(91)]) assert.equal((await turnOn(id)).status, 204);
  });

  // @test-kind observation: hosted session F6, summary-F6 OPS-01d (runs A and B): the Web API creates a category-0 definition whose XAML is designer-shaped and refuses other XAML (every Postpone form included) with 400 0x80045040
  it('creates a classic workflow with designer XAML through the Web API and refuses custom XAML with 0x80045040', async () => {
    const XAML = (body) =>
      `<Activity x:Class="XrmWorkflowInvented" xmlns="http://schemas.microsoft.com/netfx/2009/xaml/activities" xmlns:mxswa="clr-namespace:Microsoft.Xrm.Sdk.Workflow.Activities;assembly=Microsoft.Xrm.Sdk.Workflow" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"><mxswa:Workflow>${body}</mxswa:Workflow></Activity>`;
    const create = (name, xaml) =>
      call(webApi('workflows'), {
        method: 'POST',
        body: { name, category: 0, type: 1, mode: 0, primaryentity: 'contoso_widget', triggeroncreate: true, xaml },
      });
    const accepted = await create('Invented designer', XAML(''));
    assert.equal(accepted.status, 204, await accepted.clone().text());
    assert.equal(
      store.tableRows('workflow').some((item) => item.name === 'Invented designer'),
      true,
    );
    for (const [name, xaml] of [
      [
        'Invented custom',
        '<Activity x:Class="XrmWorkflowInvented" xmlns="http://schemas.microsoft.com/netfx/2009/xaml/activities" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"><Sequence /></Activity>',
      ],
      ['Invented postpone', XAML('<mxswa:Postpone BlockExecution="True" PostponeUntil="[Until]" />')],
    ]) {
      const response = await create(name, xaml);
      assert.equal(response.status, 400, name);
      assert.deepEqual(await errorOf(response), {
        code: '0x80045040',
        message:
          'This workflow cannot be created, updated or published because it was created outside the Microsoft Dynamics 365 Web application. Your organization does not allow this type of workflow.',
      });
      assert.equal(
        store.tableRows('workflow').some((item) => item.name === name),
        false,
      );
    }
  });

  it('copies a workflow template into a new draft definition, and refuses a definition that is not a template', async () => {
    const response = await call(webApi(`workflows(${WF(21)})/${CRM}CreateWorkflowFromTemplate`), {
      method: 'POST',
      body: { WorkflowName: 'Invented copy' },
    });
    assert.equal(response.status, 200, await response.clone().text());
    const created = await response.json();
    const copy = await row('workflows', created.workflowid);
    assert.equal(copy.name, 'Invented copy');
    assert.equal(copy.type, 1);
    assert.equal(copy.statecode, 0);
    assert.equal(copy.statuscode, 1);
    assert.equal(copy.primaryentity, 'contoso_widget');
    const refused = await errorOf(
      await call(webApi(`workflows(${WF(3)})/${CRM}CreateWorkflowFromTemplate`), {
        method: 'POST',
        body: { WorkflowName: 'Invented refused copy' },
      }),
    );
    assert.equal(refused.message, 'Only a workflow template can be copied.');
    assert.equal(
      store.tableRows('workflow').some((item) => item.name === 'Invented refused copy'),
      false,
    );
  });

  it('deactivates an on-demand definition by PATCH (its activation row stays, as Draft), then activates it again', async () => {
    const off = await call(webApi(`workflows(${WF(10)})`), { method: 'PATCH', body: { statecode: 0 } });
    assert.equal(off.status, 204, await off.clone().text());
    const ended = await row('workflows', activationOf(WF(10)));
    assert.deepEqual([ended.type, ended.statecode, ended.statuscode], [2, 0, 1]);
    assert.equal((await row('workflows', WF(10)))._activeworkflowid_value, null);
    const on = await call(webApi(`workflows(${WF(10)})`), { method: 'PATCH', body: { statecode: 1 } });
    assert.equal(on.status, 204, await on.clone().text());
    const activation = await row('workflows', (await row('workflows', WF(10)))._activeworkflowid_value);
    assert.notEqual(activation.workflowid, activationOf(WF(10)));
    assert.deepEqual([activation.type, activation.statecode], [2, 1]);
  });

  it('a cloud flow deactivated by PATCH is inactive in the flow map the portal triggers read', async () => {
    const flows = new Map([
      [WF(6), { active: true, processId: WF(6) }],
      [WF(7), { active: false, processId: WF(7) }],
    ]);
    assert.equal(workflowsWithActivation(flows, store).get(WF(6)).active, true);
    const off = await call(webApi(`workflows(${WF(6)})`), { method: 'PATCH', body: { statecode: 0 } });
    assert.equal(off.status, 204, await off.clone().text());
    assert.equal(workflowsWithActivation(flows, store).get(WF(6)).active, false);
    assert.equal(workflowsWithActivation(flows, new DataStore({ state: emptyState() })), flows);
  });
});

describe('dataverse workflows: Solution sources and handler packs', () => {
  // @test-kind contract: Paqvilo reads Solution workflow sources
  it('reads classic and cloud workflow data files with their XAML and JSON text', async (t) => {
    const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-workflows-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const folder = path.join(dir, 'Workflows');
    await fs.mkdir(folder, { recursive: true });
    const classic = WF(31);
    const cloud = WF(32);
    await fs.writeFile(path.join(folder, 'Invented-classic.xaml'), '<Activity />');
    await fs.writeFile(
      path.join(folder, 'Invented-classic.xaml.data.xml'),
      `<Workflow WorkflowId="{${classic}}" Name="Invented classic" Category="0" Type="1" Mode="0" OnDemand="1" PrimaryEntity="contoso_widget" StateCode="1" XamlFileName="Invented-classic.xaml" />`,
    );
    await fs.writeFile(path.join(folder, 'Invented-flow.json'), '{"properties":{}}');
    await fs.writeFile(
      path.join(folder, 'Invented-flow.json.data.xml'),
      `<Workflow WorkflowId="{${cloud}}" Name="Invented flow" Category="5" OnDemand="1" StateCode="Activated" JsonFileName="Invented-flow.json" />`,
    );
    await fs.writeFile(path.join(folder, 'Broken.data.xml'), '<Workflow WorkflowId="not-a-guid" />');
    const facts = await readSolutionWorkflows([{ dir }]);
    assert.deepEqual(facts.map((item) => item.id).sort(), [classic, cloud].sort());
    const byId = Object.fromEntries(facts.map((item) => [item.id, item]));
    assert.equal(byId[classic].xaml, '<Activity />');
    assert.equal(byId[classic].clientdata, null);
    assert.equal(byId[classic].ondemand, true);
    assert.equal(byId[cloud].category, 5);
    assert.equal(byId[cloud].state, 1);
    assert.equal(byId[cloud].clientdata, '{"properties":{}}');
  });

  // @test-kind contract: Paqvilo's trusted classic handler pack contract
  it('gives each handler one key, and refuses a duplicate across packs or a non-function', () => {
    const handler = () => ({});
    assert.equal(workflowHandlers([{ id: 'a', workflows: { [WF(40)]: handler } }]).get(WF(40)), handler);
    assert.throws(
      () =>
        workflowHandlers([
          { id: 'a', workflows: { Invented: handler } },
          { id: 'b', workflows: { invented: handler } },
        ]),
      /Ambiguous workflows registration/,
    );
    assert.throws(
      () => workflowHandlers([{ id: 'a', workflows: { Invented: 'not a function' } }]),
      /workflows must map workflow ids or unique names to functions/,
    );
  });
});

// ---- Classic triggers on Dataverse writes

const TRIGGER_APP_ID = '55555555-5555-5555-5555-555555555555';
const TRIGGER_SECRET_VAR = 'PAQVILO_WORKFLOW_TRIGGERS_SECRET';
const REFUSAL = 'Invented refusal';
// Each definition names one trigger. Names are "Invented <last two digits>", so jobs are told apart by name.
const TRIGGER_FACTS = [
  fact(WF(41), { triggeroncreate: true, ondemand: false }), // background create: handler
  fact(WF(42), { triggeronupdateattributelist: 'name', ondemand: false }), // background update of name: placeholder
  fact(WF(43), { triggerondelete: true, ondemand: false }), // background delete: placeholder
  fact(WF(44), { triggeroncreate: true, mode: 1, ondemand: false }), // real-time create: handler sets status
  fact(WF(45), { triggeronupdateattributelist: 'note', mode: 1, ondemand: false, uniquename: 'Realtime_Refuse' }), // refuses
  fact(WF(46), { triggeroncreate: true, scope: 1, ondemand: false }), // background create, user scope
  fact(WF(47), { triggeronupdateattributelist: 'name', mode: 1, ondemand: false }), // real-time update of name: mock in one test
];
const TRIGGER_HANDLERS = workflowHandlers([
  {
    id: 'invented-trigger-pack',
    workflows: {
      [WF(41)]: async () => ({ message: 'handled create' }),
      [WF(44)]: async ({ target, api: runApi }) => {
        runApi.store.state.tables.contoso_widget.find((row) => row.contoso_widgetid === target.id).status = 88;
      },
      Realtime_Refuse: async () => {
        throw new Error(REFUSAL);
      },
    },
  },
]);

function triggerState() {
  const state = emptyState();
  state.mappings.contoso_widget = {
    logicalName: 'contoso_widget',
    entitySet: 'contoso_widgets',
    idColumn: 'contoso_widgetid',
    nameColumn: 'name',
    userConfigured: true,
    fields: {
      name: { dataverseType: 'nvarchar' },
      status: { dataverseType: 'int' },
      note: { dataverseType: 'nvarchar' },
    },
    relationships: {},
  };
  state.tables.contoso_widget = [];
  return state;
}

describe('dataverse workflows: classic triggers on Dataverse writes', () => {
  let api;
  let store;
  let origin;
  let tenantId;
  let appToken;

  before(async () => {
    process.env[TRIGGER_SECRET_VAR] = 'triggers-secret';
    store = await new DataStore({ state: triggerState() }).init();
    const settings = dataverseSettings({
      enabled: true,
      applications: [
        {
          appId: TRIGGER_APP_ID,
          displayName: 'Triggers app',
          secretEnvironmentVariable: TRIGGER_SECRET_VAR,
          roles: ['System Administrator'],
        },
      ],
    });
    api = await startDataverseApi({
      store,
      settings,
      log: () => {},
      extensions: [
        ...EXTENSIONS,
        workflowExtension({
          facts: TRIGGER_FACTS,
          handlers: TRIGGER_HANDLERS,
          overrides: () => store.state.dataverse?.workflowOverrides ?? {},
          diagnostic: () => {},
        }),
      ],
    });
    origin = api.origin;
    tenantId = api.tenantId;
    const response = await fetch(`${origin}/${tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: TRIGGER_APP_ID,
        client_secret: process.env[TRIGGER_SECRET_VAR],
        scope: `${origin}/.default`,
      }),
    });
    appToken = (await response.json()).access_token;
  });

  after(async () => {
    delete process.env[TRIGGER_SECRET_VAR];
    await api?.close();
  });

  const call = (path, { method = 'GET', body } = {}) =>
    fetch(`${origin}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${appToken}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  const webApi = (suffix) => `/api/data/v9.2/${suffix}`;
  const widgetRow = (id) => store.tableRows('contoso_widget').find((row) => row.contoso_widgetid === id);
  const jobsFor = (name, regarding) =>
    store
      .tableRows('asyncoperation')
      .filter(
        (job) =>
          job.operationtype === 10 &&
          job.name === name &&
          (regarding === undefined || job.regardingobjectid?.id === regarding),
      );
  const finishedJob = (name, regarding) => jobsFor(name, regarding).find((job) => job.statecode === 3);
  // A background trigger's Ready row commits with the write and the store's committed-job runner runs it later
  // (dataverse-workflows.mjs stageBackgroundRuns) on the store's scheduler: once settled, every job a write started has
  // its final state.
  const settled = () => settleCommittedWork(store, []);

  async function create(body) {
    const response = await call(webApi('contoso_widgets'), { method: 'POST', body });
    assert.equal(response.status, 204, await response.clone().text());
    return response.headers.get('OData-EntityId').match(/\(([^)]+)\)$/)[1];
  }

  it("a background create trigger starts one job on the new row, and its handler's result is the job's message", async () => {
    const id = await create({ name: 'alpha' });
    await settled();
    const job = finishedJob('Invented 41', id);
    assert.ok(job, 'the create job finished');
    assert.equal(job.statuscode, 30);
    assert.equal(job.message, 'handled create');
    assert.equal(jobsFor('Invented 41').length, 1);
  });

  it('an update trigger starts a job only when a listed attribute is submitted', async () => {
    const id = await create({ name: 'beta' });
    const statusOnly = await call(webApi(`contoso_widgets(${id})`), { method: 'PATCH', body: { status: 2 } });
    assert.equal(statusOnly.status, 204, await statusOnly.clone().text());
    await settled();
    assert.equal(jobsFor('Invented 42', id).length, 0);
    const named = await call(webApi(`contoso_widgets(${id})`), { method: 'PATCH', body: { name: 'beta 2' } });
    assert.equal(named.status, 204, await named.clone().text());
    await settled();
    const job = finishedJob('Invented 42', id);
    assert.ok(job, 'the update job finished');
    assert.equal(job.statuscode, 32);
    assert.match(job.message, /classic workflow XAML is not executed/);
  });

  it('a delete trigger starts a job on the deleted row', async () => {
    const id = await create({ name: 'gamma' });
    const response = await call(webApi(`contoso_widgets(${id})`), { method: 'DELETE' });
    assert.equal(response.status, 204, await response.clone().text());
    await settled();
    assert.equal(finishedJob('Invented 43', id)?.statuscode, 32);
  });

  it('a real-time create trigger runs inside the request, so the row it writes is there when the create answers', async () => {
    const id = await create({ name: 'delta' });
    assert.equal(widgetRow(id).status, 88);
    await settled();
    assert.equal(jobsFor('Invented 44').length, 0, 'a real-time run starts no job');
  });

  it('a real-time refusal rejects the write with its code and rolls the write back', async () => {
    const id = await create({ name: 'epsilon', note: 'kept' });
    const response = await call(webApi(`contoso_widgets(${id})`), { method: 'PATCH', body: { note: 'changed' } });
    const error = (await response.json()).error;
    assert.equal(response.status, 400);
    assert.equal(error.code, '0x80040265');
    assert.equal(error.message, REFUSAL);
    assert.equal(widgetRow(id).note, 'kept');
  });

  // @test-kind contract: Paqvilo's real-time failure log writes the failure text to the processsession column the Web API has
  it('a real-time run that fails and asks for its log keeps the text in processsession comments, readable over the Web API', async () => {
    const id = await create({ name: 'iota', note: 'kept' });
    const definition = store.tableRows('workflow').find((row) => row.workflowid === WF(45));
    assert.ok(definition, 'the real-time refusal workflow is seeded');
    await store.transact(() => {
      Object.assign(definition, { ondemand: true, syncworkflowlogonfailure: true });
    });
    try {
      const response = await call(webApi(`workflows(${WF(45)})/${CRM}ExecuteWorkflow`), {
        method: 'POST',
        body: { EntityId: id },
      });
      assert.equal(response.ok, false, 'the failed run is an error response');
      const sessions = store.tableRows('processsession').filter((row) => row.comments === REFUSAL);
      assert.equal(sessions.length, 1, 'one processsession row carries the failure text');
      assert.equal('errortext' in sessions[0], false, 'no column the processsession table does not have');
      const listed = await call(webApi('processsessions?$select=comments'));
      assert.equal(listed.status, 200, await listed.clone().text());
      assert.ok((await listed.json()).value.some((row) => row.comments === REFUSAL));
    } finally {
      await store.transact(() => {
        Object.assign(definition, { ondemand: false, syncworkflowlogonfailure: false });
      });
    }
  });

  it("a real-time trigger runs its mock inside the Web API write, and the write's log says so", async () => {
    const id = await create({ name: 'theta' });
    await store.transact(() => {
      store.state.dataverse.workflowOverrides = {
        [WF(47)]: { mode: 'mock', status: 30, message: 'Invented real-time mock' },
      };
    });
    const response = await call(webApi(`contoso_widgets(${id})`), { method: 'PATCH', body: { name: 'theta 2' } });
    assert.equal(response.status, 204, await response.clone().text());
    assert.equal(
      store
        .tableRows('workflowlog')
        .filter((log) => log.message === 'Invented real-time mock' && log.regardingobjectid?.id === id).length,
      1,
    );
    await store.transact(() => {
      delete store.state.dataverse.workflowOverrides[WF(47)];
    });
  });

  it('a mocked real-time failure answers the real-time failure code, as a failing handler does', async () => {
    const id = await create({ name: 'lambda', note: 'kept' });
    const definition = store.tableRows('workflow').find((row) => row.workflowid === WF(45));
    await store.transact(() => {
      definition.ondemand = true;
      store.state.dataverse.workflowOverrides = { [WF(45)]: { mode: 'mock', status: 31, message: 'rt fail' } };
    });
    try {
      const response = await call(webApi(`workflows(${WF(45)})/${CRM}ExecuteWorkflow`), {
        method: 'POST',
        body: { EntityId: id },
      });
      assert.equal(response.status, 400);
      const { error } = await response.json();
      assert.deepEqual([error.code, error.message], ['0x80040265', 'rt fail']);
    } finally {
      await store.transact(() => {
        definition.ondemand = false;
        delete store.state.dataverse.workflowOverrides[WF(45)];
      });
    }
  });

  // The trigger looks the written row up through the table's primary-key index. A linear search per write made every
  // PATCH on a 300k-row table cost a full pass even with no trigger firing (the storage volume gate's HTTP PATCHes).
  it('a real-time trigger finds the written row by key, without reading the whole table', async () => {
    const filler = 5000;
    const rows = store.state.tables.contoso_widget;
    const before = rows.length;
    await store.transact(() => {
      for (let n = 0; n < filler; n++)
        rows.push({ contoso_widgetid: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, name: `filler ${n}` });
    });
    // Written last, so a search from the start passes every filler row.
    const id = await create({ name: 'kappa' });
    let reads = 0;
    // The index cache is keyed by the row array, so the counting proxy stays in place from before the warm-up write.
    store.state.tables.contoso_widget = new Proxy(rows, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key)) reads++;
        return Reflect.get(target, key, receiver);
      },
    });
    try {
      const patch = async (status) => {
        const response = await call(webApi(`contoso_widgets(${id})`), { method: 'PATCH', body: { status } });
        assert.equal(response.status, 204, await response.clone().text());
      };
      await patch(1);
      reads = 0;
      await patch(2);
      assert.ok(reads < filler / 10, `${reads} row reads for one PATCH of a ${filler + 1}-row table`);
      assert.equal(widgetRow(id).status, 2);
    } finally {
      store.state.tables.contoso_widget = rows;
      await store.transact(() => {
        rows.splice(before, filler);
      });
    }
  });

  it("a user-scoped trigger starts jobs only for rows the definition's owner owns", async () => {
    const who = await (await call(webApi('WhoAmI'))).json();
    const definition = () => store.tableRows('workflow').find((row) => row.workflowid === WF(46));
    await store.transact(() => {
      definition().owninguser = { id: '99999999-9999-4999-8999-999999999999', logical_name: 'systemuser' };
    });
    const other = await create({ name: 'zeta' });
    await settled();
    assert.equal(jobsFor('Invented 46', other).length, 0);
    await store.transact(() => {
      definition().owninguser = { id: who.UserId, logical_name: 'systemuser' };
    });
    const own = await create({ name: 'eta' });
    await settled();
    assert.equal(finishedJob('Invented 46', own)?.statuscode, 32, 'the owner-scoped job ran its placeholder');
  });
});

describe('dataverse workflows: a portal write is unchanged by a background trigger on its table', () => {
  // @test-kind contract: a background trigger leaves Paqvilo's portal output unchanged
  it('answers the same status, headers and bytes with and without an activated background trigger', async (t) => {
    const source = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-workflows-portal-'));
    t.after(() => fs.rm(source, { recursive: true, force: true }));
    await fs.writeFile(path.join(source, 'website.yml'), 'adx_websiteid: site\nadx_name: Workflow portal\n');
    await fs.writeFile(
      path.join(source, 'sitesetting.yml'),
      '- adx_name: Webapi/contoso_widget/enabled\n  adx_value: true\n- adx_name: Webapi/contoso_widget/fields\n  adx_value: name,status\n',
    );
    const widget = 'aaaaaaaa-0000-0000-0000-000000000099';
    const base = {
      settings: { permissionMode: 'permissive' },
      mappings: triggerState().mappings,
      tables: { contoso_widget: [{ contoso_widgetid: widget, name: 'alpha', status: 1 }] },
    };
    // An activated background definition on contoso_widget that starts on a change of name (no handler: a placeholder).
    const trigger = {
      workflowid: WF(51),
      name: 'Invented 51',
      uniquename: null,
      category: 0,
      type: 1,
      mode: 0,
      scope: 4,
      ondemand: false,
      subprocess: false,
      triggeroncreate: false,
      triggerondelete: false,
      triggeronupdateattributelist: 'name',
      primaryentity: 'contoso_widget',
      statecode: 1,
      statuscode: 2,
      runas: 0,
      istransacted: true,
      asyncautodelete: false,
      syncworkflowlogonfailure: false,
    };
    // A real-time definition on the same table, with a mock run: a portal write is a Dataverse write, so it runs inside the
    // write as it does for a Web API write (its log shows) and, succeeding, leaves the response unchanged.
    const realtime = {
      ...trigger,
      workflowid: WF(52),
      name: 'Invented real-time',
      mode: 1,
      triggeronupdateattributelist: 'name',
    };
    const exchange = async (workflow, overrides = {}) => {
      const app = await createSimulator({
        sourceDir: source,
        port: 0,
        watch: false,
        dataverse: { enabled: true },
        initial: { ...base, tables: { ...base.tables, workflow } },
      });
      try {
        await app.store.transact(() => {
          app.store.state.dataverse.workflowOverrides = overrides;
        });
        const headers = { 'content-type': 'application/json', __RequestVerificationToken: app.csrf };
        const response = await fetch(`${app.url}/_api/contoso_widgets(${widget})`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ name: 'renamed' }),
        });
        const bytes = Buffer.from(await response.arrayBuffer());
        // Every job the write started has finished once the simulator's committed work is settled.
        await app.settle();
        const started = app.store.tableRows('asyncoperation').some((job) => job.operationtype === 10);
        // Per-run values only: the Date, the audit, trace and request ids and this run's origin (the port differs between
        // the two runs).
        return {
          status: response.status,
          headers: [...response.headers]
            .filter(
              ([key]) => !['date', 'x-sim-trace-id', 'x-sim-span-id', 'x-trace-id', 'x-ms-request-id'].includes(key),
            )
            .map(([key, value]) => [key, value.replaceAll(app.url, '<origin>')])
            .sort(),
          body: bytes.toString('base64'),
          started,
          jobs: app.store
            .tableRows('asyncoperation')
            .filter((job) => job.operationtype === 10)
            .map((job) => ({ name: job.name, statuscode: job.statuscode, regarding: job.regardingobjectid?.id })),
          logs: app.store.tableRows('workflowlog').map((log) => log.message),
        };
      } finally {
        await app.close();
      }
    };
    const without = await exchange([]);
    const withTrigger = await exchange([trigger, realtime], {
      [WF(52)]: { mode: 'mock', status: 30, message: 'Invented real-time mock' },
    });
    assert.equal(without.started, false);
    assert.equal(withTrigger.started, true, 'the trigger ran');
    assert.equal(withTrigger.status, without.status);
    assert.deepEqual(withTrigger.headers, without.headers);
    assert.equal(withTrigger.body, without.body);
    assert.deepEqual(without.jobs, []);
    assert.deepEqual(withTrigger.jobs, [{ name: 'Invented 51', statuscode: 32, regarding: widget }]);
    assert.deepEqual(withTrigger.logs, ['Invented real-time mock'], 'the real-time mock ran inside the portal write');
  });
});

async function portalListWorkflowFixture(t, { settings = null, observed = null } = {}) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-workflow-list-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const id = WF(61);
  const unlisted = WF(62);
  const withoutHandler = WF(63);
  // An on-demand workflow of another table (contact).
  const otherTable = WF(64);
  const selected = 'aaaaaaaa-0000-4000-8000-000000000091';
  const filtered = 'aaaaaaaa-0000-4000-8000-000000000092';
  const site = 'aaaaaaaa-0000-4000-8000-000000000093';
  const list = 'aaaaaaaa-0000-4000-8000-000000000094';
  const contact = 'aaaaaaaa-0000-4000-8000-000000000095';
  const pack = path.join(dir, 'pack.mjs');
  const action = {
    Type: 'CrmEntityFormView-WorkflowAction',
    WorkflowId: id,
    FilterCriteria:
      '<fetch><entity name="contoso_widget"><attribute name="contoso_widgetid"/><filter><condition attribute="name" operator="eq" value="alpha"/></filter></entity></fetch>',
  };
  const files = {
    'website.yml': `adx_websiteid: ${site}\nadx_name: Workflow list\n`,
    'Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: template',
    'Main.pagetemplate.yml': 'adx_pagetemplateid: template\nadx_webtemplateid: main',
    'Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'Main.webtemplate.source.html': "{% include 'entity_list' key: 'Widgets' %}",
    'Widgets.list.yml': [
      `adx_entitylistid: ${list}`,
      'adx_name: Widgets',
      'adx_entityname: contoso_widget',
      'adx_settings: |-',
      `  ${JSON.stringify(settings?.({ action, withoutHandler, id, unlisted, otherTable }) ?? { ItemActions: [action, { ...action, WorkflowId: undefined, Workflow: { Id: withoutHandler } }] })}`,
    ].join('\n'),
    'pack.mjs': `
      export default {
        id: 'workflow-list-fixture', name: 'Workflow list fixture', description: 'Invented list handlers',
        matches: () => true, presets: () => ({}),
        workflows: {
          '${id}': async ({ api, target }) => {
            await api.store.updateRecordAsync('contoso_widget', target.id, { status: target.row.status + 10 }, { admin: true });
            return { message: 'Portal list handler ran' };
          },
          '${unlisted}': () => { throw new Error('The unavailable action ran.'); },
          '${otherTable}': () => { throw new Error('The other table workflow ran.'); },
        },
      };
    `,
  };
  for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(dir, name), content);
  const state = triggerState();
  state.settings.permissionMode = 'enforce';
  state.permissions = [
    { id: 'list-reader', entity: 'contoso_widget', scope: 'global', roles: ['Reader', 'Editor'], operations: ['read'] },
    { id: 'list-editor', entity: 'contoso_widget', scope: 'global', roles: ['Editor'], operations: ['update'] },
  ];
  state.tables.contact = [{ contactid: contact, fullname: 'Invented visitor' }];
  state.tables.contoso_widget = [
    { contoso_widgetid: selected, name: 'alpha', status: 1 },
    { contoso_widgetid: filtered, name: 'beta', status: 1 },
  ];
  const app = await startListWorkflowSimulator({
    dir,
    state,
    workflowIds: [id, unlisted, withoutHandler],
    otherTable: [otherTable],
    pack,
    observed,
  });
  t.after(() => app.close());
  const editor = signInHeaders(app, contact, { roles: ['Editor'] });
  const reader = signInHeaders(app, contact, { roles: ['Reader'] });
  const html = await (await fetch(app.url, { headers: editor })).text();
  const encoded = /data-view-layouts="([^"]+)"/.exec(html)?.[1];
  assert.ok(encoded, 'list rendered its protected grid view');
  const [layout] = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  const post = ({
    workflowId = id,
    recordId = selected,
    secure = layout.Base64SecureConfiguration,
    session = editor,
    token = app.csrf,
  } = {}) =>
    fetch(`${app.url}/_services/execute-workflow/${site}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token === null ? {} : { __RequestVerificationToken: token }),
        ...session,
      },
      body: JSON.stringify({
        workflow: { Id: workflowId, LogicalName: 'workflow' },
        entity: { Id: recordId, LogicalName: 'contoso_widget' },
        ...(secure === null ? {} : { base64SecureConfiguration: secure }),
      }),
    });
  const listFile = 'Widgets.list.yml';
  return {
    app,
    html,
    layout,
    post,
    id,
    unlisted,
    withoutHandler,
    otherTable,
    site,
    selected,
    filtered,
    reader,
    listPath: path.join(dir, listFile),
    listSource: files[listFile],
  };
}

// @test-kind security: the local list workflow bridge binds trusted execution to an exported action and an authorized row
it('runs a trusted real-time workflow only for its authorized native list action', async (t) => {
  const { app, layout, post, id, unlisted, withoutHandler, selected, filtered, reader } =
    await portalListWorkflowFixture(t);
  const originalTransact = app.store.transact;
  const transactBetweenAdmissionAndRun = async (change) => {
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    app.store.transact = function holdWorkflowTransaction(work, options) {
      if (!options?.isolated || !options.pluginVisible) return originalTransact.call(this, work, options);
      this.transact = originalTransact;
      entered.resolve();
      return resume.promise.then(() => originalTransact.call(this, work, options));
    };
    const answer = post();
    try {
      // On the unpatched branch the stub replies before attempting a transaction.
      await Promise.race([entered.promise, answer]);
      await originalTransact.call(app.store, change);
    } finally {
      app.store.transact = originalTransact;
      resume.resolve();
      await answer;
    }
    return answer;
  };
  const answer = await transactBetweenAdmissionAndRun(() => {
    app.store.tableRows('contoso_widget').find((row) => row.contoso_widgetid === selected).status = 7;
  });
  assert.equal(answer.status, 204, await answer.text());
  // The workflow action draws no item action link (hosted-f2 summary-F2 LIST-01d); execution stays bound to it.
  assert.equal(
    layout.Configuration.ItemActionLinks.some((link) => link.Type === 7 || link.Workflow),
    false,
  );
  assert.equal((await post({ session: reader })).status, 403);
  assert.equal((await post({ session: {} })).status, 403);
  assert.equal((await post({ workflowId: unlisted })).status, 403);
  assert.equal((await post({ recordId: filtered })).status, 403);
  assert.equal((await post({ secure: 'tampered' })).status, 403);
  // Without a signed list configuration the default access refuses the run; without a token nothing runs and the
  // service answers 200 with an empty body (hosted-f2 summary-F2 OPS-01f).
  assert.equal((await post({ secure: null })).status, 501);
  const tokenless = await post({ token: null });
  assert.deepEqual([tokenless.status, await tokenless.text()], [200, '']);
  assert.equal((await post({ workflowId: withoutHandler })).status, 501);
  assert.equal(app.store.tableRows('contoso_widget')[0].status, 17);
  const deactivated = await transactBetweenAdmissionAndRun(() => {
    app.store.tableRows('workflow').find((row) => row.workflowid === id).statecode = 0;
  });
  assert.equal(deactivated.status, 400);
  assert.equal(app.store.tableRows('contoso_widget')[0].status, 17);
  assert.deepEqual(
    app.store.tableRows('workflowlog').map((row) => row.message),
    ['Portal list handler ran'],
  );
});

// @test-kind contract: a trusted classic list workflow admitted before a source refresh publishes writes nothing after the new configuration takes effect.
it('refuses a classic list workflow without a trace if the list source is published while it waits', async (t) => {
  const { app, id, post, selected, filtered, listPath, listSource } = await portalListWorkflowFixture(t);
  // A failed real-time run of this workflow also records a process session; the refused run must not.
  await app.store.transact(() => {
    app.store.tableRows('workflow').find((row) => row.workflowid === id).syncworkflowlogonfailure = true;
  });
  const updatedSource = listSource.replaceAll('alpha', 'beta');
  assert.notEqual(updatedSource, listSource);
  await fs.writeFile(listPath, updatedSource);
  // The handler starts with this write.
  const handler = t.mock.method(app.store, 'updateRecordAsync');
  const refused = await actionDuringPublication(t, { app, start: () => post() });
  assert.equal(handler.mock.callCount(), 0, 'the refused handler never ran');
  const status = (id) => app.store.tableRows('contoso_widget').find((row) => row.contoso_widgetid === id).status;
  assert.deepEqual(
    {
      response: refused.status,
      selectedStatus: status(selected),
      logs: app.store.tableRows('workflowlog').length,
      sessions: app.store.tableRows('processsession').length,
    },
    { response: 409, selectedStatus: 1, logs: 0, sessions: 0 },
  );
  assert.equal((await refused.json()).InnerError.Code, 'SourceRefreshConflict');
  assert.equal((await post()).status, 403);
  assert.equal((await post({ recordId: filtered })).status, 204);
  assert.equal(handler.mock.callCount(), 1);
  assert.equal(status(filtered), 11);
  assert.deepEqual(
    app.store.tableRows('workflowlog').map((row) => [row.status, row.message]),
    [[2, 'Portal list handler ran']],
  );
});

// @test-kind contract: a trusted classic list workflow that already writes when a source refresh starts commits before the refresh publishes.
it('commits a classic list workflow that already writes when a reload starts, and the reload then publishes', async (t) => {
  const { app, post, selected, filtered, listPath, listSource } = await portalListWorkflowFixture(t);
  await fs.writeFile(listPath, listSource.replaceAll('alpha', 'beta'));
  const committed = await reloadDuringAction(t, {
    app,
    sourcePath: listPath,
    write: [app.store, 'updateRecordAsync'],
    start: () => post(),
  });
  assert.equal(committed.status, 204, await committed.text());
  assert.equal(app.store.tableRows('contoso_widget').find((row) => row.contoso_widgetid === selected).status, 11);
  assert.deepEqual(
    app.store.tableRows('workflowlog').map((row) => [row.status, row.message]),
    [[2, 'Portal list handler ran']],
  );
  // The published list admits the other row only.
  assert.equal((await post()).status, 403);
  assert.equal((await post({ recordId: filtered })).status, 204);
});

// @test-kind observation: paqvilo-developer hosted-f2 summary-F2 LIST-01d (lists.json and lists-bs3.json, runs a and b, 2026-11-26): a workflow action in ItemActions or ExtendedItemActions, with or without its own dialog texts and a grid WorkflowDialog, draws no item action link, and the list always draws the default modal-run-workflow dialog with its body HTML-escaped and the WorkflowDialog ignored (Bootstrap 3 markup: close button before the title)
it('a list workflow action draws no item link and the list draws the default workflow dialog', async (t) => {
  const label = (value) => [{ LCID: 1033, Value: value }];
  const { app, html, layout, post, id, selected } = await portalListWorkflowFixture(t, {
    settings: ({ action, unlisted: other }) => ({
      ItemActions: [
        { Type: 'CrmEntityFormView-DeleteAction', ActionIndex: 2 },
        { ...action, WorkflowId: other, FilterCriteria: undefined, ActionIndex: 1, ButtonLabel: label('Second') },
      ],
      ExtendedItemActions: [
        {
          ...action,
          ActionIndex: 1,
          ButtonLabel: label('Extended run'),
          WorkflowDialogTitle: label('Confirm the extended run'),
          WorkflowDialogPrimaryButtonText: label('Start'),
        },
      ],
      WorkflowDialog: {
        Title: label('Grid run'),
        PrimaryButtonText: label('Go'),
        CloseButtonText: label('Back'),
        DismissButtonSrText: label(''),
        Size: 2,
        CssClass: 'grid-run',
        TitleCssClass: '',
        PrimaryButtonCssClass: '',
        CloseButtonCssClass: '',
      },
    }),
  });
  assert.deepEqual(
    layout.Configuration.ItemActionLinks.map((link) => [link.Type, link.Label]),
    [[4, "<span class='fa fa-trash-o' aria-hidden='true'></span> Delete"]],
  );
  const modal =
    /<div aria-hidden="true" class="modal fade modal-run-workflow [^"]*"[\s\S]*?<\/div><\/div><\/div><\/div>/.exec(
      html,
    )?.[0];
  assert.equal(
    modal,
    '<div aria-hidden="true" class="modal fade modal-run-workflow " role="dialog" tabindex="-1"><div class="modal-dialog "><div class="modal-content"><div class="modal-header"><button class="close" data-dismiss="modal" type="button"><span aria-hidden="true">&times;</span><span class="sr-only">Close</span></button><h4 class="modal-title "> Run workflow</h4></div><div class="modal-body">&lt;p&gt;Are you sure you want to run this workflow?&lt;/p&gt;</div><div class="modal-footer"><button class="primary btn btn-primary " type="button">Run workflow</button><button class="cancel btn btn-default " data-dismiss="modal" type="button">Cancel</button></div></div></div></div>',
  );
  assert.doesNotMatch(html, /Grid run|Confirm the extended run|grid-run/);
  // The extended action is still the list's own action: it runs on its authorized row.
  const answer = await post({ workflowId: id, recordId: selected });
  assert.equal(answer.status, 204, await answer.text());
  assert.equal(app.store.tableRows('contoso_widget').find((row) => row.contoso_widgetid === selected).status, 11);
});

// @test-kind observation: paqvilo-developer hosted-f2 summary-F2 LIST-01d and OPS-01f (runs a and b, 2026-11-26): a PAC export names the maker's workflow action "WorkflowAction" (its dialog "WorkflowModal", its texts "LanguageResources") and the list keeps it as its own action; a workflow of another table answers 500 with the Dataverse message and runs nothing
it('a PAC-exported WorkflowAction is the list action, and a workflow of another table answers the Dataverse message', async (t) => {
  const text = (value) => [{ Type: 'LanguageResources', LCID: 1033, Value: value }];
  const { app, layout, post, id, otherTable, selected } = await portalListWorkflowFixture(t, {
    settings: ({ id: own, otherTable: other }) => ({
      Type: 'CrmEntityFormView-GridMetadata',
      ItemActions: [],
      ExtendedItemActions: [
        { Type: 'WorkflowAction', Workflow: { Id: own, LogicalName: 'workflow' }, ButtonLabel: text('Run it') },
        { Type: 'WorkflowAction', Workflow: { Id: other, LogicalName: 'workflow' }, ButtonLabel: text('Other') },
      ],
      WorkflowDialog: { Type: 'WorkflowModal', Title: text('Ignored') },
    }),
  });
  assert.deepEqual(layout.Configuration.ItemActionLinks, []);
  const answer = await post({ workflowId: id, recordId: selected });
  assert.equal(answer.status, 204, await answer.text());
  const status = () => app.store.tableRows('contoso_widget').find((row) => row.contoso_widgetid === selected).status;
  assert.equal(status(), 11);
  const other = await post({ workflowId: otherTable, recordId: selected });
  assert.equal(other.status, 500);
  assert.equal(other.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(
    await other.text(),
    `{"InternalServerError":500,"Message":"Entity \\u0027contact\\u0027 With Id = ${selected} Does Not Exist"}`,
  );
  assert.equal(status(), 11);
  // The default access names the hosted behaviour it does not reproduce.
  const diagnostics = await (
    await fetch(`${app.url}/__sim/api/diagnostics`, { headers: { 'x-sim-csrf': app.csrf } })
  ).json();
  const entries = Array.isArray(diagnostics) ? diagnostics : (diagnostics.diagnostics ?? []);
  assert.ok(entries.some((entry) => entry.code === 'EXECUTE_WORKFLOW_HOSTED_ACCESS' && entry.severity === 'warning'));
});

// @test-kind contract: the local list workflow bridge is stricter than a hosted site, so each refused run names its reason
it('a refused list workflow names the workflow and the criterion that the row does not meet', async (t) => {
  const { app, post, id, unlisted, filtered, reader } = await portalListWorkflowFixture(t);
  const findings = async () => {
    const answer = await fetch(`${app.url}/_sim/api/diagnostics`, { headers: { 'x-sim-csrf': app.csrf } });
    const { diagnostics } = await answer.json();
    return diagnostics.filter((entry) => entry.code === 'EXECUTE_WORKFLOW_HOSTED_ACCESS');
  };
  for (let run = 0; run < 2; run += 1) assert.equal((await post({ recordId: filtered })).status, 403);
  const [unmet, ...repeated] = await findings();
  assert.equal(repeated.length, 0, 'one finding for one cause');
  const { name } = app.store.tableRows('workflow').find((row) => row.workflowid === id);
  assert.deepEqual([unmet.severity, unmet.table, unmet.workflow], ['warning', 'contoso_widget', name]);
  assert.match(unmet.criterion, /attribute="name" operator="eq" value="alpha"/);
  assert.ok(unmet.message.includes(name) && unmet.message.includes(unmet.criterion), unmet.message);
  assert.match(unmet.message, /not available for the selected record/);

  assert.equal((await post({ session: reader })).status, 403);
  assert.equal((await post({ workflowId: unlisted })).status, 403);
  const messages = (await findings()).map((entry) => entry.message);
  assert.equal(messages.length, 3);
  assert.ok(messages.some((message) => message.includes('requires read and write access')));
  assert.ok(messages.some((message) => message.includes('not available on the list')));
});

// @test-kind observation: paqvilo-developer hosted-f2 summary-F2 OPS-01f (workflow-v2.json, runs a and b, 2026-11-26): with a token the hosted service runs any on-demand workflow on the posted record as the site's application user, with no list action, signed configuration or table permission (204); without a token it runs nothing and answers 200 with an empty body; a workflow of another table answers 500 with the Dataverse message. Mirage does this only with observed.executeWorkflowAccess any-on-demand
it('observed any-on-demand access runs the posted workflow as the hosted service does', async (t) => {
  const { app, post, unlisted, otherTable, selected, filtered, reader } = await portalListWorkflowFixture(t, {
    observed: { executeWorkflowAccess: 'any-on-demand', evidence: 'Invented loopback observation' },
  });
  const status = (row) => app.store.tableRows('contoso_widget').find((item) => item.contoso_widgetid === row).status;
  // The list does not configure this workflow, the visitor may only read and the row is outside the action's filter.
  const tokenless = await post({
    workflowId: unlisted,
    recordId: filtered,
    secure: null,
    session: reader,
    token: null,
  });
  assert.deepEqual([tokenless.status, await tokenless.text()], [200, '']);
  assert.equal(status(filtered), 1);
  const run = await post({ recordId: filtered, secure: null, session: reader });
  assert.equal(run.status, 204, await run.text());
  assert.equal(status(filtered), 11);
  const other = await post({ workflowId: otherTable, recordId: selected, secure: null, session: reader });
  assert.equal(other.status, 500);
  assert.equal(
    await other.text(),
    `{"InternalServerError":500,"Message":"Entity \\u0027contact\\u0027 With Id = ${selected} Does Not Exist"}`,
  );
  assert.equal(status(selected), 1);
});

const VIRTUAL_APP_ID = '88888888-8888-4888-8888-888888888888';
const VIRTUAL_SECRET_VAR = 'PAQVILO_WORKFLOW_VIRTUAL_SECRET';
const VROW = 'aaaaaaaa-0000-4000-8000-000000000071';
// Classic definitions of the invented provider-backed table contoso_vrow: create and update triggers (background and
// real-time) that would each run a handler, an on-demand one, and a draft to publish.
const VIRTUAL_FACTS = [
  fact(WF(71), { primaryentity: 'contoso_vrow', triggeroncreate: true, ondemand: false }),
  fact(WF(72), { primaryentity: 'contoso_vrow', triggeronupdateattributelist: 'name', mode: 1, ondemand: false }),
  fact(WF(73), { primaryentity: 'contoso_vrow' }),
  fact(WF(74), { primaryentity: 'contoso_vrow', state: 0, statuscode: 1, triggeroncreate: true, ondemand: false }),
];

// @test-kind unproven: Microsoft Learn "API considerations for virtual tables" documents CanTriggerWorkflow as always false for a virtual table; the native answers to publishing or executing such a definition are not captured, so Mirage fails closed
describe('dataverse workflows: a classic workflow whose table is provider-backed (virtual)', () => {
  let api;
  let store;
  let origin;
  let token;
  const ran = [];
  const diagnostics = [];
  const providerRows = new Map();

  before(async () => {
    process.env[VIRTUAL_SECRET_VAR] = 'virtual-secret';
    const state = emptyState();
    state.mappings.contoso_vrow = {
      logicalName: 'contoso_vrow',
      entitySet: 'contoso_vrows',
      idColumn: 'contoso_vrowid',
      nameColumn: 'name',
      userConfigured: true,
      isVirtual: true,
      fields: { name: { dataverseType: 'nvarchar' } },
      relationships: {},
    };
    state.tables.contoso_vrow = [];
    store = await new DataStore({ state }).init();
    const provider = {
      async create(row) {
        const created = { ...row, contoso_vrowid: row.contoso_vrowid ?? VROW };
        providerRows.set(created.contoso_vrowid, created);
        return created;
      },
      async update(id, patch) {
        const updated = { ...providerRows.get(id), ...patch };
        providerRows.set(id, updated);
        return updated;
      },
      async retrieve(id) {
        return providerRows.get(id) ?? null;
      },
      async retrieveMultiple() {
        return [...providerRows.values()];
      },
    };
    const extensions = EXTENSIONS.map((extension) =>
      extension.name === 'dataverse-virtual-providers'
        ? {
            ...extension,
            install: (target) => extension.install(target, { virtualTableProviders: { contoso_vrow: provider } }),
          }
        : extension,
    );
    const handler = (id) => async () => {
      ran.push(id);
    };
    api = await startDataverseApi({
      store,
      settings: dataverseSettings({
        enabled: true,
        applications: [
          {
            appId: VIRTUAL_APP_ID,
            displayName: 'Virtual workflows app',
            secretEnvironmentVariable: VIRTUAL_SECRET_VAR,
            roles: ['System Administrator'],
          },
        ],
      }),
      log: () => {},
      extensions: [
        ...extensions,
        workflowExtension({
          facts: VIRTUAL_FACTS,
          handlers: workflowHandlers([
            {
              id: 'invented-virtual-pack',
              workflows: Object.fromEntries([71, 72, 73, 74].map((n) => [WF(n), handler(WF(n))])),
            },
          ]),
          diagnostic: (entry) => diagnostics.push(entry),
        }),
      ],
    });
    origin = api.origin;
    const response = await fetch(`${origin}/${api.tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: VIRTUAL_APP_ID,
        client_secret: process.env[VIRTUAL_SECRET_VAR],
        scope: `${origin}/.default`,
      }),
    });
    token = (await response.json()).access_token;
  });

  after(async () => {
    delete process.env[VIRTUAL_SECRET_VAR];
    await api?.close();
  });

  const call = (suffix, { method = 'GET', body } = {}) =>
    fetch(`${origin}/api/data/v9.2/${suffix}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

  it('starts no background or real-time run on a write to the table and reports each definition once', async () => {
    const created = await call('contoso_vrows', { method: 'POST', body: { contoso_vrowid: VROW, name: 'first' } });
    assert.equal(created.status, 204, await created.clone().text());
    const updated = await call(`contoso_vrows(${VROW})`, { method: 'PATCH', body: { name: 'second' } });
    assert.equal(updated.status, 204, await updated.clone().text());
    assert.equal((await call(`contoso_vrows(${VROW})`, { method: 'PATCH', body: { name: 'third' } })).status, 204);
    await settleCommittedWork(store, []);
    assert.equal(providerRows.get(VROW)?.name, 'third', 'the writes reached the provider');
    assert.deepEqual(ran, []);
    assert.deepEqual(
      store.tableRows('asyncoperation').filter((job) => job.operationtype === 10),
      [],
    );
    const reported = diagnostics.filter((entry) => entry.code === 'WORKFLOW_VIRTUAL_TABLE_UNSUPPORTED');
    // Every activated definition of the table, the on-demand one included; the draft is not activated.
    assert.deepEqual(reported.map((entry) => entry.workflowId).sort(), [WF(71), WF(72), WF(73)]);
    assert.ok(reported.every((entry) => entry.table === 'contoso_vrow'));
  });

  it('refuses to execute or publish a classic workflow of the table', async () => {
    const executed = await call(`workflows(${WF(73)})/Microsoft.Dynamics.CRM.ExecuteWorkflow`, {
      method: 'POST',
      body: { EntityId: VROW },
    });
    assert.equal(executed.status, 400, await executed.clone().text());
    assert.match((await executed.json()).error.message, /virtual table 'contoso_vrow'/);
    const published = await call(`workflows(${WF(74)})`, { method: 'PATCH', body: { statecode: 1 } });
    assert.equal(published.status, 400, await published.clone().text());
    assert.match((await published.json()).error.message, /cannot be triggered on virtual table 'contoso_vrow'/);
    assert.equal(store.tableRows('workflow').find((row) => row.workflowid === WF(74)).statecode, 0);
    assert.deepEqual(ran, []);
  });
});
