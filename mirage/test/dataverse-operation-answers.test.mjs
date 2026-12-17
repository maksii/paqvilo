// Answers of platform functions and actions whose status, code or shape follows recorded native answers: feature-control
// qualifiers, the connector settings, sync attribute mappings for any principal, a posted collection function, file SAS
// refusals, the record wall and timeline refusals, a user's default calendar and metadata ids a mapping was imported with.
// @test-kind observation: each rule follows a recorded native answer named in the implementing module's comment
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { featureControlSettings } from '../lib/dataverse-addon-featurecontrol.mjs';
import { metadataComponentId } from '../lib/dataverse-metadata.mjs';
import { organizationServiceOrigin } from '../lib/dataverse-organization.mjs';
import { completeMetadataItem } from '../lib/dataverse-metadata-shape.mjs';

const APP_ID = '77777777-7777-4777-8777-777777777777';
const SECRET_VAR = 'PAQVILO_OPERATION_ANSWERS_SECRET';
const ORG = '7a000000-0000-4000-8000-000000000001';
const ABSENT = '7a000000-0000-4000-8000-00000000ffff';
const MAPPING_ROW = '7a000000-0000-4000-8000-000000000010';
const CRM = 'Microsoft.Dynamics.CRM.';

describe('platform operation answers over HTTP', () => {
  let started;
  let store;
  let send;

  before(async () => {
    process.env[SECRET_VAR] = 'operation-answers-secret';
    store = await new DataStore({ state: emptyState() }).init();
    const settings = dataverseSettings({
      enabled: true,
      organizationId: ORG,
      clusterCategory: 'test',
      applications: [
        {
          appId: APP_ID,
          displayName: 'Answers app',
          secretEnvironmentVariable: SECRET_VAR,
          roles: ['System Administrator'],
        },
      ],
    });
    started = await startDataverseApi({ store, settings, log: () => {}, extensions: EXTENSIONS });
    const token = await fetch(`${started.origin}/${started.tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: APP_ID,
        client_secret: process.env[SECRET_VAR],
        scope: `${started.origin}/.default`,
      }),
    });
    const bearer = (await token.json()).access_token;
    await store.transact(() => {
      store.state.tables.syncattributemapping = [
        {
          syncattributemappingid: MAPPING_ROW,
          mappingname: 'Invented mapping',
          attributecrmname: 'subject',
          attributeexchangename: 'Subject',
          syncdirection: 3,
          defaultsyncdirection: 3,
          allowedsyncdirection: 3,
          iscomputed: false,
          entitytypecode: 'appointment',
          computedproperties: '',
        },
      ];
    });
    send = async (method, path, body) => {
      const result = await fetch(`${started.origin}/api/data/v9.2/${path}`, {
        method,
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
      });
      const text = await result.text();
      return { status: result.status, body: text ? JSON.parse(text) : null };
    };
  });

  after(async () => {
    delete process.env[SECRET_VAR];
    await started?.close();
  });

  it('RetrieveConnectorSettings answers the cluster category as one expando entity', async () => {
    const { status, body } = await send('POST', `${CRM}RetrieveConnectorSettings`, {});
    assert.equal(status, 200);
    assert.match(body['@odata.context'], /\$metadata#expando$/);
    assert.deepEqual(body.value, [{ '@odata.type': '#Microsoft.Dynamics.CRM.expando', ClusterCategory: 'test' }]);
  });

  it('RetrievePrincipalSyncAttributeMappings lists the mappings for any principal, an absent one too', async () => {
    const { status, body } = await send('GET', `systemusers(${ABSENT})/${CRM}RetrievePrincipalSyncAttributeMappings()`);
    assert.equal(status, 200);
    assert.deepEqual(
      body.AttributeMappings.map((m) => [m.AttributeMappingId, m.AttributeCrmName, m.EntityTypeCode]),
      [[MAPPING_ROW, 'subject', 4201]],
    );
  });

  it('GetHostedRpaCapacity without machine groups fails on the empty In condition', async () => {
    const { status, body } = await send('GET', `${CRM}GetHostedRpaCapacity()`);
    assert.equal(status, 500);
    assert.equal(body.error.code, '0x80048d0a');
    assert.match(JSON.parse(body.error.message).message, /^The value passed for ConditionOperator\.In is empty\./);
  });

  it('a new user has a calendar whose weekly rule names an inner calendar of one available day', async () => {
    const users = store.state.tables.systemuser.filter((u) => u.calendarid);
    assert.ok(users.length > 0);
    const outer = users[0].calendarid.id;
    const rules = store.state.tables.calendarrule;
    const weekly = rules.find((r) => r.calendarid.id === outer);
    assert.equal(weekly.pattern, 'FREQ=WEEKLY;INTERVAL=1;BYDAY=SU,MO,TU,WE,TH,FR,SA');
    const inner = rules.find((r) => r.calendarid.id === weekly.innercalendarid.id);
    assert.deepEqual([inner.duration, inner.timecode, inner.subcode], [1440, 0, 1]);
  });
});

describe('derived answers without a runtime', () => {
  it('a qualified feature-control line applies only to the organization it names, the most specific winning', () => {
    const content = Buffer.from(
      [
        '[FeatureControlSetting]',
        'BooleanType&namespace:Contoso.Ns&key:Flag=false',
        'BooleanType&namespace:Contoso.Ns&key:Flag&CS_ClusterCategory:test=true',
        `BooleanType&namespace:Contoso.Ns&key:Other&organizationId:${ABSENT}=true`,
      ].join('\n'),
    ).toString('base64');
    const store = { state: { tables: { featurecontrolsetting: [{ statecode: 0, content }] } } };
    assert.deepEqual(featureControlSettings(store, { organizationId: ORG, clusterCategory: 'test' }), [
      { namespace: 'Contoso.Ns', name: 'Flag', value: true },
    ]);
    assert.deepEqual(featureControlSettings(store, { organizationId: ORG, clusterCategory: 'prod' }), [
      { namespace: 'Contoso.Ns', name: 'Flag', value: false },
    ]);
  });

  it('a table and a column imported with a MetadataId keep it; other components derive theirs', () => {
    const table = '7b000000-0000-4000-8000-000000000001';
    const column = '7b000000-0000-4000-8000-000000000002';
    const mappings = {
      contoso_widget: { dataverseMetadata: { MetadataId: table }, fields: { contoso_name: { MetadataId: column } } },
    };
    assert.equal(metadataComponentId(ORG, 'entity', 'contoso_widget', null, mappings), table);
    assert.equal(metadataComponentId(ORG, 'attribute', 'contoso_widget', 'contoso_name', mappings), column);
    assert.equal(
      metadataComponentId(ORG, 'attribute', 'contoso_widget', 'contoso_other', mappings),
      metadataComponentId(ORG, 'attribute', 'contoso_widget', 'contoso_other'),
    );
  });

  it('a Dataverse host serves its SOAP endpoints on its api host; another origin serves them itself', () => {
    assert.equal(
      organizationServiceOrigin('https://contoso.crm9.dynamics.com'),
      'https://contoso.api.crm9.dynamics.com',
    );
    assert.equal(organizationServiceOrigin('http://127.0.0.1:5555'), 'http://127.0.0.1:5555');
  });

  it("a file column's unasked required level carries no managed property name", () => {
    const item = completeMetadataItem(
      { '@odata.type': '#Microsoft.Dynamics.CRM.ComplexFileAttributeMetadata', MetadataId: ABSENT },
      'ComplexFileAttributeMetadata',
      () => false,
      {
        source: {
          MetadataId: ABSENT,
          RequiredLevel: {
            Value: 'None',
            CanBeChanged: true,
            ManagedPropertyLogicalName: 'canmodifyrequirementlevelsettings',
          },
        },
      },
    );
    assert.deepEqual(item.RequiredLevel, { Value: 'None', CanBeChanged: true, ManagedPropertyLogicalName: null });
  });
});
