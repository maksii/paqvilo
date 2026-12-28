// @test-kind compatibility: Microsoft Learn "Trigger flows when a row is added, modified, or deleted" (Run as: if nothing is specified, Dataverse actions run as the flow owner) and "Manage connections for the Microsoft Dataverse connector"
// A row-triggered cloud flow's Dataverse actions on the flow's own connection (`@parameters('$authentication')`) write as
// the connection's principal (the project backend profile standing in for the flow owner), never as the user whose
// write triggered the flow.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { createOrganizationRuntime } from '../lib/dataverse-organization.mjs';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { sourceOrganizationExtensions } from '../lib/source-organization-extensions.mjs';
import { operationCatalogue } from '../lib/operation-catalogue.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';

const FLOW = '7a5e0000-0000-4000-8000-000000000001',
  OWNER_OID = '7a5e0000-0000-4000-8000-0000000000b1',
  CALLER_OID = '7a5e0000-0000-4000-8000-0000000000b2';
const dataverse = (operationId, parameters, runAfter = {}) => ({
  type: 'OpenApiConnection',
  runAfter,
  inputs: {
    host: { apiId: '/apis/shared_commondataserviceforapps', operationId },
    parameters,
    authentication: "@parameters('$authentication')",
  },
});
const definition = {
  properties: {
    definition: {
      triggers: {
        row: {
          type: 'OpenApiConnectionWebhook',
          inputs: {
            host: { apiId: '/apis/shared_commondataserviceforapps', operationId: 'SubscribeWebhookTrigger' },
            parameters: {
              'subscriptionRequest/message': 1,
              'subscriptionRequest/entityname': 'x_widget',
              'subscriptionRequest/scope': 4,
            },
          },
        },
      },
      actions: {
        log: dataverse('CreateRecord', { entityName: 'x_audits', 'item/x_name': 'Logged' }),
        mark: dataverse(
          'UpdateRecord',
          { entityName: 'x_widgets', recordId: "@triggerOutputs()?['body/x_widgetid']", 'item/x_name': 'Marked' },
          { log: ['Succeeded'] },
        ),
      },
    },
  },
};

test("a row-triggered flow's Dataverse writes are attributed to the connection principal, not the triggering user", async (t) => {
  const state = emptyState();
  for (const name of ['x_widget', 'x_audit'])
    state.mappings[name] = {
      logicalName: name,
      entitySet: name + 's',
      idColumn: name + 'id',
      nameColumn: 'x_name',
      fields: { x_name: { type: 'string' } },
    };
  state.tables.x_widget = [];
  state.tables.x_audit = [];
  const store = await new DataStore({ state }).init();
  const core = await createOrganizationRuntime({
    store,
    settings: dataverseSettings({
      enabled: false,
      users: [
        {
          objectId: OWNER_OID,
          domainname: 'owner@example.test',
          fullname: 'Flow Owner',
          roles: ['System Administrator'],
        },
        {
          objectId: CALLER_OID,
          domainname: 'caller@example.test',
          fullname: 'Caller',
          roles: ['System Administrator'],
        },
      ],
    }),
    extensions: await sourceOrganizationExtensions(),
  });
  const principals = store.recordPipeline.organizationApi.principals;
  const owner = principals.byObjectId(OWNER_OID).systemuserid,
    caller = principals.byObjectId(CALLER_OID).systemuserid;
  const workflows = new Map([
    [FLOW, { file: '/invented/flow.json', active: true, activation: { sourceValue: 1 }, definition }],
  ]);
  const identities = new Map([
    [
      FLOW,
      {
        userId: owner,
        evidence: 'Invented flow owner connection',
        grants: [
          { entity: 'x_widget', operations: ['read', 'update'] },
          { entity: 'x_audit', operations: ['read', 'create'] },
        ],
      },
    ],
  ]);
  const notes = [];
  const backend = await createOrganizationBackend({
    store,
    operations: () => operationCatalogue({ portal: {}, workflows, handlers: { flowIdentities: identities } }),
    workflows: () => workflows,
    identities: () => identities,
    diagnostic: (note) => notes.push(note),
  });
  ownedFixture(t).add(async () => {
    await backend.close();
    await core.close();
  });
  await store.create('x_widget', { x_name: 'Created' }, { admin: true, id: caller, systemUserId: caller });
  await backend.settle();
  assert.ok(
    notes.some((note) => note.code === 'FLOW_TRIGGER_COMPLETED'),
    JSON.stringify(notes.map((n) => [n.code, n.error?.message])),
  );
  const [audit] = store.tableRows('x_audit'),
    [widget] = store.tableRows('x_widget');
  const by = (reference) => reference?.id ?? null;
  assert.notEqual(owner, caller);
  assert.equal(by(audit.createdby), owner, "the flow's create is the connection principal's");
  assert.equal(by(audit.modifiedby), owner);
  assert.equal(widget.x_name, 'Marked');
  assert.equal(by(widget.modifiedby), owner, "the flow's update is the connection principal's");
});
