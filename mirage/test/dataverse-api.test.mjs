// @test-kind unproven: Local Dataverse Web API router models; no native recording is replayed by these tests.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { hashSecret } from '../lib/dataverse-auth.mjs';
import { uuidV5 } from '../lib/dataverse-security.mjs';
import { NS } from '../lib/dataverse-soap-xml.mjs';

const APP_ID = '22222222-2222-2222-2222-222222222222';
const SECRET_VAR = 'PAQVILO_TEST_SECRET';
const MAKER_OID = '33333333-3333-3333-3333-333333333333';

describe('dataverse API router', () => {
  let api;
  let store;
  let origin;
  let tenantId;
  let organizationId;
  let token;
  let appUserId;
  let makerUserId;
  let previousSecret;
  const recordCalls = [];

  before(async () => {
    previousSecret = process.env[SECRET_VAR];
    process.env[SECRET_VAR] = 'test-secret-value';
    const state = emptyState();
    state.mappings = {
      widget: {
        entitySet: 'widgets',
        idColumn: 'widgetid',
        fields: { name: { dataverseType: 'nvarchar' }, ownerid: { dataverseType: 'owner' } },
      },
    };
    state.tables = {
      widget: [
        { widgetid: 'aaaaaaaa-0000-0000-0000-000000000001', name: 'one' },
        { widgetid: 'aaaaaaaa-0000-0000-0000-000000000002', name: 'two' },
      ],
    };
    store = await new DataStore({ state }).init();
    const settings = dataverseSettings({
      enabled: true,
      applications: [
        {
          appId: APP_ID,
          displayName: 'Gate app',
          secretEnvironmentVariable: SECRET_VAR,
          roles: ['System Administrator'],
        },
      ],
      users: [{ domainname: 'maker@example.test', fullname: 'Maker User', objectId: MAKER_OID, roles: [] }],
    });
    const records = {
      handle: async (ctx) => {
        recordCalls.push(ctx);
        // A header value outside Latin-1 cannot be written; the router must still answer JSON.
        if (ctx.url.searchParams.has('badheader'))
          return { status: 204, headers: { 'OData-EntityId': 'https://example.test/日本' } };
        if (ctx.url.searchParams.has('empty')) return { status: 204 };
        if (ctx.url.searchParams.has('text')) return { status: 200, body: 'raw value' };
        return { status: 200, body: { echo: ctx.route.kind, user: ctx.user.systemuserid } };
      },
    };
    api = await startDataverseApi({ store, change: (fn) => fn(), settings, records, host: '127.0.0.1', log: () => {} });
    origin = api.origin;
    tenantId = api.tenantId;
    organizationId = api.organizationId;
    appUserId = uuidV5(organizationId, `systemuser:app:${APP_ID}`);
    makerUserId = uuidV5(organizationId, `systemuser:oid:${MAKER_OID}`);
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
    token = (await response.json()).access_token;
  });

  after(async () => {
    try {
      await api?.close();
    } finally {
      if (previousSecret === undefined) delete process.env[SECRET_VAR];
      else process.env[SECRET_VAR] = previousSecret;
    }
  });

  const auth = () => ({ authorization: `Bearer ${token}` });
  const get = (path, headers = {}) => fetch(`${origin}${path}`, { headers: { ...auth(), ...headers } });
  const apiPath = (suffix) => `/api/data/v9.2/${suffix}`;

  it('serves the OIDC v2 document under the real origin', async () => {
    const response = await fetch(`${origin}/${tenantId}/v2.0/.well-known/openid-configuration`);
    assert.equal(response.status, 200);
    const document = await response.json();
    assert.ok(document.token_endpoint.startsWith(`${origin}/`));
  });

  it('answers WhoAmI with the application user and the root business unit', async () => {
    const response = await get(apiPath('WhoAmI'));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.UserId, appUserId);
    assert.equal(body.OrganizationId, organizationId);
    assert.equal(body.BusinessUnitId, uuidV5(organizationId, 'businessunit:root'));
  });

  // @test-kind observation: live cov2-cross auth-missing-www-authenticate (run 1797632289585) challenges with unquoted values
  it('answers a missing token with a 401 challenge and no body', async () => {
    const response = await fetch(`${origin}${apiPath('WhoAmI')}`);
    assert.equal(response.status, 401);
    assert.equal(
      response.headers.get('www-authenticate'),
      `Bearer authorization_uri=${origin}/${tenantId}/oauth2/authorize, resource_id=${origin}/`,
    );
    assert.equal(await response.text(), '');
  });

  // @test-kind observation: live cov2-cross auth-malformed-bearer, auth-bad-signature-jwt (run 1797632289585) refuse a bad token with the same challenge as a missing one
  it('answers a garbage token with a 401 and the challenge a missing token gets', async () => {
    const response = await get(apiPath('WhoAmI'), { authorization: 'Bearer not.a.token' });
    assert.equal(response.status, 401);
    assert.equal(
      response.headers.get('www-authenticate'),
      `Bearer authorization_uri=${origin}/${tenantId}/oauth2/authorize, resource_id=${origin}/`,
    );
  });

  it('returns 404 with an empty code for POST to a function', async () => {
    const response = await fetch(`${origin}${apiPath('WhoAmI')}`, {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(response.status, 404);
    const body = await response.json();
    assert.equal(body.error.code, '');
    assert.ok(body.error.message.includes('No HTTP resource was found'));
  });

  it('sends nosniff, Expires and Allow on successes, answers an empty 204 as text/html and omits Expires on the service document', async () => {
    const response = await get(apiPath('WhoAmI'));
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('expires'), '-1');
    assert.equal(response.headers.get('allow'), 'OPTIONS,GET,HEAD,POST');
    const empty = await get(apiPath('widgets?empty'));
    assert.equal(empty.status, 204);
    assert.equal(empty.headers.get('content-type'), 'text/html; charset=utf-8');
    const service = await get(apiPath(''));
    assert.equal(service.status, 200);
    assert.equal(service.headers.get('expires'), null);
  });

  it('answers RetrieveVersion with its response context', async () => {
    const response = await get(apiPath('RetrieveVersion'));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.Version, '9.2.25041.00000');
    assert.ok(body['@odata.context'].endsWith('#Microsoft.Dynamics.CRM.RetrieveVersionResponse'));
    assert.equal(Object.keys(body)[0], '@odata.context');
  });

  it('answers RetrieveCurrentOrganization with the endpoint dictionary and its response context', async () => {
    const response = await get(apiPath("RetrieveCurrentOrganization(AccessType='Default')"));
    assert.equal(response.status, 200);
    const body = await response.json();
    const { Detail } = body;
    assert.ok(body['@odata.context'].endsWith('#Microsoft.Dynamics.CRM.RetrieveCurrentOrganizationResponse'));
    assert.equal(Detail.OrganizationId, organizationId);
    // Order recorded natively (operations-functions RetrieveCurrentOrganization.success).
    assert.deepEqual(Object.keys(Detail).slice(-4), ['State', 'SchemaType', 'OrganizationType', 'Endpoints']);
    assert.deepEqual(Detail.Endpoints.Keys, ['WebApplication', 'OrganizationService', 'OrganizationDataService']);
    assert.equal(Detail.Endpoints.Values.length, 3);
    assert.equal(Detail.Endpoints.Values[0], `${origin}/`);
  });

  // @test-kind observation: the organization facts come from settings, with these defaults when absent (live gaps
  // ops.retrieve-current-organization)
  it('answers RetrieveCurrentOrganization with the default organization facts', async () => {
    const response = await get(apiPath("RetrieveCurrentOrganization(AccessType='Default')"));
    const { Detail } = await response.json();
    assert.equal(Detail.Geo, 'NA');
    assert.equal(Detail.DatacenterId, '00000000-0000-0000-0000-000000000000');
    assert.equal(Detail.UniqueName, dataverseSettings(true).uniqueName);
  });

  // @test-kind observation: recorded native read with a URL over 32,768 characters answers the front end's 414 text/html page
  it('answers a URL over 32,768 characters with the 414 Request URL Too Long page', async () => {
    const response = await get(apiPath(`widgets?$filter=${'x'.repeat(40 * 1024)}`));
    assert.equal(response.status, 414);
    assert.match(response.headers.get('content-type'), /^text\/html/);
    assert.match(await response.text(), /HTTP Error 414\. The request URL is too long\./);
  });

  it('accepts a 20 KB URL without 431', async () => {
    const response = await get(apiPath(`widgets?pad=${'a'.repeat(20 * 1024)}`));
    assert.equal(response.status, 200);
  });

  // @test-kind observation: recorded native reads sent with x-ms-client-request-id answer without that header
  it('does not echo x-ms-client-request-id as a response header', async () => {
    const response = await get(apiPath('widgets'), { 'x-ms-client-request-id': 'client-req-42' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-ms-client-request-id'), null);
  });

  it('answers a header that cannot be written with a 500 JSON envelope instead of hanging', async () => {
    const response = await fetch(`${origin}${apiPath('widgets?badheader=1')}`, {
      headers: auth(),
    });
    assert.equal(response.status, 500);
    assert.equal(response.headers.get('content-type').split(';')[0], 'application/json');
    assert.ok((await response.json()).error.code.startsWith('0x'));
  });

  it('answers a malformed Prefer header with 400 0x80097303 before routing', async () => {
    const response = await get(apiPath('widgets'), { prefer: 'odata.include-annotations=\\"*\\"' });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.ErrorCode, '0x80097303');
    assert.ok(body.Message.includes("'Prefer' header"));
  });

  it('answers RetrieveTotalRecordCount for a table', async () => {
    const query = new URLSearchParams({ '@p': '["widget"]' });
    const response = await get(apiPath(`RetrieveTotalRecordCount(EntityNames=@p)?${query}`));
    assert.equal(response.status, 200);
    const { EntityRecordCountCollection } = await response.json();
    assert.deepEqual(EntityRecordCountCollection.Keys, ['widget']);
    assert.deepEqual(EntityRecordCountCollection.Values, [2]);
  });

  it('answers the discovery Instances endpoint with a normal token', async () => {
    const response = await get('/api/discovery/v2.0/Instances');
    assert.equal(response.status, 200);
    const [instance] = (await response.json()).value;
    assert.equal(instance.Id, organizationId);
    assert.equal(instance.TenantId, tenantId);
  });

  it('lists the widgets entity set in the service document', async () => {
    const response = await get(apiPath(''));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.ok(body.value.some((item) => item.name === 'widgets'));
  });

  it('filters EntityDefinitions by LogicalName', async () => {
    const response = await get(
      apiPath("EntityDefinitions?$select=LogicalName,EntitySetName&$filter=LogicalName+eq+'widget'"),
    );
    assert.equal(response.status, 200);
    const { value } = await response.json();
    assert.equal(value.length, 1);
    assert.equal(value[0].LogicalName, 'widget');
    assert.ok(value[0].MetadataId);
  });

  it('lists owner attributes including ownerid', async () => {
    const response = await get(
      apiPath("EntityDefinitions(LogicalName='widget')/Attributes/Microsoft.Dynamics.CRM.LookupAttributeMetadata"),
    );
    assert.equal(response.status, 200);
    const { value } = await response.json();
    const owner = value.find((item) => item.LogicalName === 'ownerid');
    assert.ok(owner, 'expected ownerid in the lookup attributes');
    assert.equal(owner.AttributeType, 'Owner');
  });

  it("returns each user's role privileges at their depth through RetrieveUserPrivileges", async () => {
    const privileges = async (userId) => {
      const response = await get(apiPath(`systemusers(${userId})/Microsoft.Dynamics.CRM.RetrieveUserPrivileges()`));
      assert.equal(response.status, 200);
      return (await response.json()).RolePrivileges;
    };
    const admin = await privileges(appUserId);
    assert.equal(admin.find((entry) => entry.PrivilegeName === 'prvReadWidget')?.Depth, 'Global');
    assert.deepEqual(await privileges(makerUserId), [], 'a user without roles holds no privileges');
  });

  // @test-kind observation: the platform lists a user's privileges by privilege id (live gaps ops.retrieve-user-privileges)
  it('orders RetrieveUserPrivileges by privilege id', async () => {
    const response = await get(apiPath(`systemusers(${appUserId})/Microsoft.Dynamics.CRM.RetrieveUserPrivileges()`));
    const ids = (await response.json()).RolePrivileges.map((entry) => entry.PrivilegeId.toLowerCase());
    assert.ok(ids.length > 1);
    assert.deepEqual(ids, [...ids].sort());
  });

  it('passes collection reads to the record handler with the caller', async () => {
    recordCalls.length = 0;
    const response = await get(apiPath('widgets'));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.echo, 'collection');
    assert.equal(body.user, appUserId);
    assert.equal(recordCalls.at(-1).user.systemuserid, appUserId);
  });

  it('impersonates a target user via MSCRMCallerID for an administrator application', async () => {
    recordCalls.length = 0;
    const response = await get(apiPath('widgets'), { MSCRMCallerID: makerUserId });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.user, makerUserId);
    assert.equal(recordCalls.at(-1).user.systemuserid, makerUserId);
    assert.equal(recordCalls.at(-1).caller.systemuserid, appUserId);
  });

  // @test-kind observation: recorded native GrantAccess with an AccessMask word that names no right answers 500 0x0 "Requested value '<word>' was not found."
  it('shares a row with GrantAccess, reports it through RetrievePrincipalAccess and removes it with RevokeAccess', async () => {
    const widgetId = 'aaaaaaaa-0000-0000-0000-000000000001';
    const target = { widgetid: widgetId, '@odata.type': 'Microsoft.Dynamics.CRM.widget' };
    const principal = { systemuserid: makerUserId, '@odata.type': 'Microsoft.Dynamics.CRM.systemuser' };
    const post = (name, body) =>
      fetch(`${origin}${apiPath(name)}`, {
        method: 'POST',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const granted = await post('GrantAccess', {
      Target: target,
      PrincipalAccess: { AccessMask: 'ReadAccess, WriteAccess', Principal: principal },
    });
    assert.equal(granted.status, 204);
    const share = store.state.tables.principalobjectaccess.find((row) => row.objectid === widgetId);
    assert.equal(share.accessrightsmask, 3);
    assert.equal(share.principalid.id, makerUserId);
    // The maker holds no role: a share never substitutes for the table privilege.
    const access = await get(
      apiPath(
        `systemusers(${makerUserId})/Microsoft.Dynamics.CRM.RetrievePrincipalAccess(Target=@p1)?@p1={'@odata.id':'widgets(${widgetId})'}`,
      ),
    );
    assert.equal((await access.json()).AccessRights, 'None');
    const modified = await post('ModifyAccess', {
      Target: target,
      PrincipalAccess: { AccessMask: 'ReadAccess', Principal: principal },
    });
    assert.equal(modified.status, 204);
    assert.equal(store.state.tables.principalobjectaccess.find((row) => row.objectid === widgetId).accessrightsmask, 1);
    const revoked = await post('RevokeAccess', { Target: target, Revokee: principal });
    assert.equal(revoked.status, 204);
    assert.ok(!store.state.tables.principalobjectaccess.some((row) => row.objectid === widgetId));
    const bad = await post('GrantAccess', {
      Target: { '@odata.type': 'Microsoft.Dynamics.CRM.nope', nopeid: widgetId },
      PrincipalAccess: { AccessMask: 'ReadAccess', Principal: principal },
    });
    assert.equal(bad.status, 400);
    const unknownRight = await post('GrantAccess', {
      Target: target,
      PrincipalAccess: { AccessMask: 'FlyAccess', Principal: principal },
    });
    assert.equal(unknownRight.status, 500);
    assert.deepEqual((await unknownRight.json()).error, {
      code: '0x0',
      message: "Requested value 'FlyAccess' was not found.",
    });
  });

  it('GrantAccess and RevokeAccess accept a systemuser or team principal keyed by ownerid', async () => {
    const widgetId = 'aaaaaaaa-0000-0000-0000-000000000002';
    const target = { widgetid: widgetId, '@odata.type': 'Microsoft.Dynamics.CRM.widget' };
    const principal = { ownerid: makerUserId, '@odata.type': 'Microsoft.Dynamics.CRM.systemuser' };
    const post = (name, body) =>
      fetch(`${origin}${apiPath(name)}`, {
        method: 'POST',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const granted = await post('GrantAccess', {
      Target: target,
      PrincipalAccess: { AccessMask: 'ReadAccess', Principal: principal },
    });
    assert.equal(granted.status, 204);
    assert.equal(
      store.state.tables.principalobjectaccess.find((row) => row.objectid === widgetId).principalid.id,
      makerUserId,
    );
    assert.equal((await post('RevokeAccess', { Target: target, Revokee: principal })).status, 204);
    assert.equal(
      store.state.tables.principalobjectaccess.find((row) => row.objectid === widgetId),
      undefined,
    );
  });

  it('RetrievePrincipalAccess answers for a team (its shares and roles) and for the organization', async () => {
    const widgetId = 'aaaaaaaa-0000-0000-0000-000000000001';
    const teamId = 'bbbbbbbb-0000-4000-8000-0000000000a1';
    const target = { widgetid: widgetId, '@odata.type': 'Microsoft.Dynamics.CRM.widget' };
    const post = (name, body) =>
      fetch(`${origin}${apiPath(name)}`, {
        method: 'POST',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const access = async (subject) => {
      const response = await get(
        apiPath(
          `${subject}/Microsoft.Dynamics.CRM.RetrievePrincipalAccess(Target=@p1)?@p1={'@odata.id':'widgets(${widgetId})'}`,
        ),
      );
      return { status: response.status, rights: (await response.json()).AccessRights };
    };
    await store.transact(() => {
      (store.state.tables.team ??= []).push({
        teamid: teamId,
        name: 'Readers',
        teamtype: 0,
        businessunitid: { id: uuidV5(organizationId, 'businessunit:root'), logical_name: 'businessunit' },
      });
      (store.state.tables.teamroles ??= []).push({
        teamroleid: uuidV5(teamId, uuidV5(organizationId, 'role:Basic User')),
        teamid: { id: teamId, logical_name: 'team' },
        roleid: { id: uuidV5(organizationId, 'role:Basic User'), logical_name: 'role' },
      });
    });
    // Shared to the team at Read: the team's Basic role reads the admin-owned widget through the share.
    assert.equal(
      (
        await post('GrantAccess', {
          Target: target,
          PrincipalAccess: {
            AccessMask: 'ReadAccess',
            Principal: { ownerid: teamId, '@odata.type': 'Microsoft.Dynamics.CRM.team' },
          },
        })
      ).status,
      204,
    );
    const shared = await access(`teams(${teamId})`);
    assert.equal(shared.status, 200);
    assert.ok(shared.rights.split(', ').includes('ReadAccess'), `team rights: ${shared.rights}`);
    assert.equal((await access('teams(cccccccc-0000-4000-8000-000000000000)')).status, 404);
    assert.equal(
      (await access(`widgets(${widgetId})`)).status,
      404,
      'a function bound to no such type resolves to no resource, never 501',
    );
    const organization = await access(`organizations(${organizationId})`);
    assert.equal(organization.status, 200);
    assert.equal(organization.rights, 'None', 'the widget is user-owned, so the organization holds no rights on it');
    assert.equal(
      (
        await post('RevokeAccess', {
          Target: target,
          Revokee: { ownerid: teamId, '@odata.type': 'Microsoft.Dynamics.CRM.team' },
        })
      ).status,
      204,
    );
  });

  it('writes a share audit row for a GrantAccess when auditing is on', async () => {
    const widgetId = 'aaaaaaaa-0000-0000-0000-000000000001';
    const mapping = store.state.mappings.widget;
    const setAudit = (on) =>
      store.transact(() => {
        store.tableRows('organization')[0].isauditenabled = on;
        mapping.dataverseMetadata = { ...(mapping.dataverseMetadata ?? {}), IsAuditEnabled: { Value: on } };
      });
    await setAudit(true);
    try {
      const before = store.tableRows('audit').length;
      const granted = await fetch(`${origin}${apiPath('GrantAccess')}`, {
        method: 'POST',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: JSON.stringify({
          Target: { widgetid: widgetId, '@odata.type': 'Microsoft.Dynamics.CRM.widget' },
          PrincipalAccess: {
            AccessMask: 'ReadAccess',
            Principal: { systemuserid: makerUserId, '@odata.type': 'Microsoft.Dynamics.CRM.systemuser' },
          },
        }),
      });
      assert.equal(granted.status, 204, await granted.clone().text());
      const row = store
        .tableRows('audit')
        .slice(before)
        .find((item) => item.objectid?.id === widgetId);
      assert.ok(row, 'the GrantAccess wrote an audit row for the widget');
      assert.equal(row.action, 14); // Share
      assert.equal(row.objecttypecode, 'widget');
    } finally {
      await setAudit(false);
    }
  });

  // @test-kind observation: live cov2-cross version-unknown-v93 (run 1797632289585) answers a version the service does not serve with 501
  it('answers a version the service does not serve with 501 0x8006088a', async () => {
    const response = await get('/api/data/v9.3/widgets');
    assert.equal(response.status, 501);
    assert.deepEqual((await response.json()).error, {
      code: '0x8006088a',
      message: "Requested API Version 'v9.3' is not available",
    });
  });

  it('answers an unauthenticated SOAP POST with a 401 challenge, and an authenticated SOAP WhoAmI with 200', async () => {
    const challenge = await fetch(`${origin}/XRMServices/2011/Organization.svc/web`, { method: 'POST', body: '<x/>' });
    assert.equal(challenge.status, 401);
    assert.equal(
      challenge.headers.get('www-authenticate'),
      `Bearer authorization_uri="${origin}/${tenantId}", resource_id="${origin}"`,
    );
    const body = `<s:Envelope xmlns:s="${NS.s}"><s:Body><Execute xmlns="${NS.svc}"><request i:type="a:WhoAmIRequest" xmlns:i="http://www.w3.org/2001/XMLSchema-instance" xmlns:a="${NS.a}"><a:Parameters/><a:RequestName>WhoAmI</a:RequestName></request></Execute></s:Body></s:Envelope>`;
    const response = await fetch(`${origin}/XRMServices/2011/Organization.svc/web`, {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'text/xml; charset=utf-8' },
      body,
    });
    assert.equal(response.status, 200);
    const xml = await response.text();
    assert.ok(xml.includes('WhoAmIResponse'));
    assert.ok(xml.includes(appUserId));
  });

  it('serves the cascade job message through the generic SOAP OrganizationRequest, from the registry', async () => {
    const parent = 'dddddddd-0000-4000-8000-000000000001';
    const body = `<s:Envelope xmlns:s="${NS.s}"><s:Body><Execute xmlns="${NS.svc}"><request i:type="a:OrganizationRequest" xmlns:i="http://www.w3.org/2001/XMLSchema-instance" xmlns:a="${NS.a}"><a:Parameters><a:KeyValuePairOfstringanyType xmlns:b="http://schemas.datacontract.org/2004/07/System.Collections.Generic"><b:key>ParentEntityId</b:key><b:value i:type="c:string" xmlns:c="http://www.w3.org/2001/XMLSchema">${parent}</b:value></a:KeyValuePairOfstringanyType></a:Parameters><a:RequestName>RetrieveCascadeAssignAsyncJobId</a:RequestName></request></Execute></s:Body></s:Envelope>`;
    const response = await fetch(`${origin}/XRMServices/2011/Organization.svc/web`, {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'text/xml; charset=utf-8' },
      body,
    });
    const xml = await response.text();
    assert.equal(response.status, 200, xml);
    assert.match(xml, /<a:ResponseName>RetrieveCascadeAssignAsyncJobId<\/a:ResponseName>/);
    assert.ok(xml.includes('00000000-0000-0000-0000-000000000000'), 'the cascade job answers the empty id');
  });

  it('passes the MSCRM bypass headers to the record handler as bypassCustomPlugins', async () => {
    const patch = (headers) =>
      fetch(`${origin}${apiPath('widgets(aaaaaaaa-0000-0000-0000-000000000001)')}`, {
        method: 'PATCH',
        headers: { ...auth(), 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ name: 'bypass' }),
      });
    const last = () => recordCalls.at(-1);
    assert.equal((await patch({ 'MSCRM.BypassCustomPluginExecution': 'true' })).status, 200);
    assert.equal(last().bypassCustomPlugins, true);
    assert.equal((await patch({ 'MSCRM.BypassBusinessLogicExecution': 'CustomSync' })).status, 200);
    assert.equal(last().bypassCustomPlugins, true);
    // Other business-logic steps are not the synchronous plug-in phase, so they do not skip the plug-ins.
    assert.equal(
      (await patch({ 'MSCRM.BypassBusinessLogicExecution': 'StopSynchronousCallbackRegistration' })).status,
      200,
    );
    assert.equal(last().bypassCustomPlugins, false);
    assert.equal((await get(apiPath('widgets'))).status, 200);
    assert.equal(last().bypassCustomPlugins, false);
  });

  it('refuses a Host name the simulator does not serve, with 403 plain text', async () => {
    const port = new URL(origin).port;
    const raw = (path, host) =>
      new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path, headers: { host, ...auth() } }, (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body }));
        });
        req.on('error', reject);
        req.end();
      });
    const rebound = await raw('/api/data/v9.2/WhoAmI', `rebind.example:${port}`);
    assert.equal(rebound.status, 403);
    assert.match(rebound.type, /^text\/plain/);
    assert.ok(!rebound.body.includes(token));
    const sts = await raw(`/${tenantId}/v2.0/.well-known/openid-configuration`, `evil.example:${port}`);
    assert.equal(sts.status, 403);
    // The names in the certificate and the listener's own host still reach the listeners. A token is bound to the
    // origin it was issued under, so the API check here uses the listener's own host.
    const named = await raw(`/${tenantId}/v2.0/.well-known/openid-configuration`, `localhost:${port}`);
    assert.equal(named.status, 200);
    const loopback = await raw('/api/data/v9.2/WhoAmI', `127.0.0.1:${port}`);
    assert.equal(loopback.status, 200);
  });

  it("logs each request's kind without authorization data", async () => {
    const from = api.requests().length;
    await (await fetch(`${origin}/${tenantId}/v2.0/.well-known/openid-configuration`)).arrayBuffer();
    await (await get(apiPath('WhoAmI'))).arrayBuffer();
    await (await get('/api/discovery/v2.0/Instances')).arrayBuffer();
    await (
      await fetch(`${origin}/XRMServices/2011/Organization.svc/web`, { method: 'POST', body: '<x/>' })
    ).arrayBuffer();
    await (
      await fetch(`${origin}${apiPath('widgets')}`, { method: 'OPTIONS', headers: { origin: 'http://other.test' } })
    ).arrayBuffer();
    const entries = api.requests().slice(from);
    assert.deepEqual(
      entries.map((entry) => entry.kind),
      ['sts', 'data', 'discovery', 'soap', 'options'],
    );
    assert.equal(entries[1].userId, appUserId);
    assert.ok(!JSON.stringify(api.requests()).includes(token), 'no entry holds the bearer token');
  });

  it('answers a cross-origin OPTIONS with CORS headers', async () => {
    const response = await fetch(`${origin}${apiPath('widgets')}`, {
      method: 'OPTIONS',
      headers: { origin: 'http://other.test' },
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.equal(response.headers.get('access-control-allow-methods'), 'GET,POST,PATCH,PUT,DELETE,OPTIONS');
    // Authorization is listed explicitly: a browser preflight does not treat "*" as covering it.
    assert.match(
      response.headers.get('access-control-allow-headers'),
      /^Authorization, Content-Type, Accept, Prefer, If-Match/,
    );
  });

  // @test-kind observation: live cov2-cross cors-same-origin (run 1797632289585) answers the service's own Origin with CORS headers
  it('sends CORS headers to a Web API caller that names an Origin, its own included', async () => {
    assert.equal((await get(apiPath('WhoAmI'))).headers.get('access-control-allow-origin'), null);
    assert.equal((await get(apiPath('WhoAmI'), { origin })).headers.get('access-control-allow-origin'), '*');
    assert.equal(
      (await get(apiPath('WhoAmI'), { origin: 'http://other.test' })).headers.get('access-control-allow-origin'),
      '*',
    );
  });

  it('gzips a 200 for a caller that accepts gzip, and never a 204', async () => {
    const zipped = await get(apiPath('widgets'), { 'accept-encoding': 'gzip' });
    assert.equal(zipped.status, 200);
    assert.equal(zipped.headers.get('content-encoding'), 'gzip');
    assert.equal(zipped.headers.get('vary'), 'Accept-Encoding');
    assert.equal((await zipped.json()).echo, 'collection');
    // fetch adds Accept-Encoding: gzip on its own, so the plain case asks for identity explicitly.
    assert.equal(
      (await get(apiPath('widgets'), { 'accept-encoding': 'identity' })).headers.get('content-encoding'),
      null,
    );
    const brotli = await get(apiPath('widgets'), { 'accept-encoding': 'gzip, deflate, br' });
    assert.equal(brotli.headers.get('content-encoding'), 'br');
    assert.equal((await brotli.json()).echo, 'collection');
    const empty = await get(apiPath('widgets?empty'), { 'accept-encoding': 'gzip' });
    assert.equal(empty.status, 204);
    assert.equal(empty.headers.get('content-encoding'), null);
    // A raw string value is text/plain with no charset, as native property $value answers.
    const raw = await get(apiPath('widgets?text'), { 'accept-encoding': 'identity' });
    assert.equal(raw.headers.get('content-type'), 'text/plain');
    assert.equal(await raw.text(), 'raw value');
  });

  it("lists the keyed record's verbs in Allow on a HEAD or OPTIONS 405", async () => {
    const path = `${origin}${apiPath('widgets(aaaaaaaa-0000-0000-0000-000000000001)')}`;
    const head = await fetch(path, { method: 'HEAD', headers: auth() });
    assert.equal(head.status, 405);
    assert.equal(head.headers.get('allow'), 'POST,OPTIONS,GET,HEAD,POST');
    const options = await fetch(path, { method: 'OPTIONS', headers: auth() });
    assert.equal(options.status, 405);
    assert.equal(options.headers.get('allow'), 'POST,OPTIONS,GET,HEAD,POST');
  });

  it('writes metadata contexts with the $select inside the set, the key as requested and expansions as name()', async () => {
    const suffixOf = async (path) => (await (await get(apiPath(path))).json())['@odata.context'].split('$metadata#')[1];
    assert.equal(
      await suffixOf("EntityDefinitions(LogicalName='widget')?$select=LogicalName,EntitySetName"),
      'EntityDefinitions(LogicalName,EntitySetName)/$entity',
    );
    assert.equal(
      await suffixOf("EntityDefinitions(LogicalName='widget')?$select=LogicalName&$expand=OneToManyRelationships"),
      'EntityDefinitions(LogicalName,OneToManyRelationships())/$entity',
    );
    const expanded = await (
      await get(
        apiPath(
          "EntityDefinitions(LogicalName='widget')?$select=LogicalName&$expand=OneToManyRelationships,ManyToManyRelationships",
        ),
      )
    ).json();
    assert.ok(Array.isArray(expanded.OneToManyRelationships));
    assert.ok(Array.isArray(expanded.ManyToManyRelationships));
    assert.equal(expanded.DisplayName, undefined, 'unselected scalar metadata stays omitted');
    assert.equal(
      await suffixOf("EntityDefinitions(LogicalName='widget')/Attributes?$select=LogicalName"),
      "EntityDefinitions('widget')/Attributes(LogicalName)",
    );
    assert.equal(
      await suffixOf("EntityDefinitions(LogicalName='widget')/Keys?$select=LogicalName"),
      "EntityDefinitions('widget')/Keys(LogicalName)",
    );
    assert.equal(
      await suffixOf(
        "EntityDefinitions(LogicalName='widget')/Attributes/Microsoft.Dynamics.CRM.StringAttributeMetadata?$select=LogicalName",
      ),
      "EntityDefinitions('widget')/Attributes/Microsoft.Dynamics.CRM.StringAttributeMetadata(LogicalName)",
    );
  });
});

// Batch, metadata and sign-in over HTTP. This fixture omits `records`, so the real record handlers answer the data calls.
const CRLF = '\r\n';
const PUBLIC_APP_ID = '44444444-4444-4444-4444-444444444444';
const REDIRECT = 'http://localhost:1/cb';
const VERIFIER = 'pkce-verifier-0123456789-abcdefghijklmnopqrstuvwxyz';
const PASSWORD = 'Pass!23';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const WIDGET_ID = 'aaaaaaaa-0000-0000-0000-000000000001';

// Mirrors the server's mutation queue: not re-entrant, so a nested change call would wait on itself.
const serialChange = () => {
  let queue = Promise.resolve();
  return (fn) => {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
  };
};

const multipart = (boundary, parts) =>
  `${parts.map((part) => `--${boundary}${CRLF}${part}`).join(CRLF)}${CRLF}--${boundary}--`;
// `raw` sends a body verbatim, for a request that must fail to parse.
const httpPart = ({ contentId, method, path, json, raw }) =>
  [
    'Content-Type: application/http',
    'Content-Transfer-Encoding: binary',
    ...(contentId ? [`Content-ID: ${contentId}`] : []),
    '',
    `${method} ${path} HTTP/1.1`,
    ...(json !== undefined || raw !== undefined
      ? ['Content-Type: application/json', '', raw ?? JSON.stringify(json)]
      : []),
  ].join(CRLF);
const changesetPart = (boundary, requests) =>
  ['Content-Type: multipart/mixed; boundary=' + boundary, '', multipart(boundary, requests)].join(CRLF);
const claimsOf = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
const form = { 'content-type': 'application/x-www-form-urlencoded' };

describe('dataverse API batch, metadata and sign-in', () => {
  let api;
  let origin;
  let tenantId;
  let organizationId;
  let store;
  let token;
  let makerUserId;
  let now;

  before(async () => {
    process.env[SECRET_VAR] = 'test-secret-value';
    now = Date.parse('2026-10-19T12:00:00Z');
    const state = emptyState();
    state.mappings = {
      widget: {
        entitySet: 'widgets',
        idColumn: 'widgetid',
        fields: {
          name: { dataverseType: 'nvarchar' },
          ownerid: { dataverseType: 'owner' },
          category: {
            dataverseType: 'picklist',
            options: [
              { value: 1, label: 'Standard' },
              { value: 2, label: 'Premium' },
            ],
          },
        },
      },
    };
    state.tables = {
      widget: [
        { widgetid: WIDGET_ID, name: 'one' },
        { widgetid: 'aaaaaaaa-0000-0000-0000-000000000002', name: 'two' },
      ],
    };
    store = await new DataStore({ state }).init();
    const settings = dataverseSettings({
      enabled: true,
      applications: [
        {
          appId: APP_ID,
          displayName: 'Gate app',
          secretEnvironmentVariable: SECRET_VAR,
          roles: ['System Administrator'],
        },
        { appId: PUBLIC_APP_ID, displayName: 'Public app', publicClient: true, redirectUris: [REDIRECT] },
      ],
      users: [{ domainname: 'maker@example.test', fullname: 'Maker User', objectId: MAKER_OID, roles: [] }],
    });
    api = await startDataverseApi({ store, change: serialChange(), settings, clock: () => now, log: () => {} });
    origin = api.origin;
    tenantId = api.tenantId;
    organizationId = api.organizationId;
    makerUserId = uuidV5(organizationId, `systemuser:oid:${MAKER_OID}`);
    const response = await fetch(`${origin}/${tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: form,
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: APP_ID,
        client_secret: process.env[SECRET_VAR],
        scope: `${origin}/.default`,
      }),
    });
    token = (await response.json()).access_token;
    // The maker's delegated token, for the tests that need a caller without privileges.
    store.state.dataverse.passwords = { [makerUserId]: hashSecret(PASSWORD) };
    const signIn = await fetch(`${origin}/${tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: form,
      body: new URLSearchParams({
        grant_type: 'password',
        client_id: PUBLIC_APP_ID,
        username: 'maker@example.test',
        password: PASSWORD,
        scope: `${origin}/.default`,
      }),
    });
    userToken = (await signIn.json()).access_token;
  });

  after(async () => {
    delete process.env[SECRET_VAR];
    await api?.close();
  });

  let userToken;
  const bearer = (value) => ({ authorization: `Bearer ${value}` });
  const send = (path, init = {}) => fetch(`${origin}${path}`, init);
  const apiPath = (suffix) => `/api/data/v9.2/${suffix}`;
  const count = () => store.tableRows('widget').length;
  const batch = (boundary, parts, headers = {}) =>
    send(apiPath('$batch'), {
      method: 'POST',
      headers: { ...bearer(token), 'content-type': `multipart/mixed; boundary=${boundary}`, ...headers },
      body: `${multipart(boundary, parts)}${CRLF}`,
    });
  const tokenRequest = async (fields) => {
    const response = await send(`/${tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: form,
      body: new URLSearchParams(fields),
    });
    return { status: response.status, body: await response.json() };
  };

  it('serves $metadata as application/xml with the widget entity type', async () => {
    const response = await send(apiPath('$metadata'), { headers: bearer(token) });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/xml');
    assert.ok((await response.text()).includes('EntityType Name="widget"'));
  });

  // @test-kind observation: The default and repeated direct Dataverse service documents on 2026-12-15 declare Keys.AlternateKeys, including lookup property paths.
  it('includes alternate key references in the default HTTP metadata document', async (t) => {
    t.after(() =>
      store.transact(() => {
        delete store.state.mappings.widget.alternateKeys;
      }),
    );
    await store.transact(() => {
      store.state.mappings.widget.alternateKeys = [{ name: 'owned_name', attributes: ['name', 'ownerid'] }];
    });
    const response = await send(apiPath('$metadata'), { headers: bearer(token) });
    assert.equal(response.status, 200);
    const xml = await response.text();
    assert.ok(xml.includes('<edmx:Include Namespace="OData.Community.Keys.V1" Alias="Keys" />'));
    const widget = xml.match(/<EntityType Name="widget"[^>]*>([\s\S]*?)<\/EntityType>/)[1];
    assert.ok(widget.includes('<Property Name="widgetid" Type="Edm.Guid" />'));
    assert.ok(widget.includes('<Property Name="name" Type="Edm.String" Unicode="false" />'));
    assert.match(widget, /<NavigationProperty Name="ownerid" Type="mscrm\.principal" Nullable="false"/);
    assert.ok(widget.includes('<Annotation Term="Keys.AlternateKeys">'));
    assert.ok(widget.includes('<Record Type="Keys.AlternateKey">'));
    assert.equal(widget.split('<Record Type="Keys.PropertyRef">').length, 3);
    for (const name of ['name', '_ownerid_value']) {
      assert.ok(widget.includes(`<PropertyValue Property="Alias" String="${name}" />`));
      assert.ok(widget.includes(`<PropertyValue Property="Name" PropertyPath="${name}" />`));
    }
    assert.ok(!widget.includes('Org.OData.Core.V1.Computed'));
  });

  it('service and metadata share a strong local ETag that changes with schema, not record edits', async (t) => {
    const serviceTag = (await send(apiPath(''), { headers: bearer(token) })).headers.get('etag');
    const metadataTag = (await send(apiPath('$metadata'), { headers: bearer(token) })).headers.get('etag');
    assert.match(serviceTag, /^"\d+"$/);
    assert.equal(serviceTag, metadataTag);
    const original = store.tableRows('widget').find((row) => row.widgetid === WIDGET_ID).name;
    await store.update('widget', WIDGET_ID, { name: 'ETag data edit' }, { admin: true });
    assert.equal((await send(apiPath('$metadata'), { headers: bearer(token) })).headers.get('etag'), metadataTag);
    await store.update('widget', WIDGET_ID, { name: original }, { admin: true });
    const fields = structuredClone(store.state.mappings.widget.fields);
    t.after(() =>
      store.transact(() => {
        store.state.mappings.widget.fields = fields;
      }),
    );
    await store.transact(() => {
      store.state.mappings.widget.fields.metadatatag = { dataverseType: 'nvarchar' };
    });
    const changed = (await send(apiPath('$metadata'), { headers: bearer(token) })).headers.get('etag');
    assert.notEqual(changed, metadataTag);
    assert.equal((await send(apiPath(''), { headers: bearer(token) })).headers.get('etag'), changed);
  });

  // @test-kind observation: Two direct Dataverse Web API runs on 2026-12-15, property.unknown, errors.method-put, property.raw-missing and errors.unknown-set.
  it('repeats the service request ID for an unknown property read and a PUT on a record', async () => {
    const record = apiPath(`widgets(${WIDGET_ID})`);
    for (const [path, method, status, copies] of [
      [record + '/unknownproperty', 'GET', 404, 2],
      [record, 'PUT', 405, 2],
      [record + '/unknownproperty/$value', 'GET', 400, 1],
      [apiPath('missingset'), 'GET', 404, 1],
    ]) {
      const response = await send(path, {
        method,
        headers: { ...bearer(token), 'content-type': 'application/json' },
        ...(method === 'PUT' ? { body: '{}' } : {}),
      });
      assert.equal(response.status, status, path);
      assert.equal((await response.json()).error.code, '0x80060888');
      const id = response.headers.get('x-ms-service-request-id');
      assert.ok(id);
      assert.deepEqual(response.headers.get('req_id').split(', '), Array(copies).fill(id), path);
      assert.equal(response.headers.get('x-content-type-options'), null);
    }
  });

  // @test-kind compatibility: Route failures in batch parts retain their own header rules.
  it('omits request IDs on batch route errors even when a direct request would repeat them', async () => {
    const record = apiPath(`widgets(${WIDGET_ID})`);
    const response = await batch(
      'batch_routes',
      [
        httpPart({ method: 'GET', path: record + '/unknownproperty' }),
        httpPart({ method: 'PUT', path: record, json: {} }),
      ],
      { prefer: 'odata.continue-on-error' },
    );
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /HTTP\/1\.1 404/);
    assert.match(text, /HTTP\/1\.1 405/);
    assert.doesNotMatch(text, /REQ_ID:|X-Content-Type-Options:/i);
  });

  it('conditional records, unresolved callers and route errors retain their distinct response headers', async () => {
    const path = apiPath(`widgets(${WIDGET_ID})`),
      record = await send(path, { headers: bearer(token) });
    const tag = record.headers.get('etag');
    await record.arrayBuffer();
    const unchanged = await send(path, { headers: { ...bearer(token), 'if-none-match': tag } });
    assert.equal(unchanged.status, 304);
    assert.equal(unchanged.headers.get('odata-version'), null);
    const unknown = await send(path + '/unknownproperty', { headers: bearer(token) });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.headers.get('x-content-type-options'), null);
    const put = await send(path, {
      method: 'PUT',
      headers: { ...bearer(token), 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(put.status, 405);
    assert.equal(put.headers.get('x-content-type-options'), null);
    const caller = await send(apiPath('WhoAmI'), {
      headers: { ...bearer(token), MSCRMCallerID: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    });
    assert.equal(caller.status, 404);
    assert.equal(caller.headers.get('odata-version'), null);
    const preferences = await send(apiPath('widgets'), {
      headers: { ...bearer(token), Prefer: 'return=minimal,return=representation' },
    });
    assert.equal(preferences.status, 200);
    assert.equal(preferences.headers.get('preference-applied'), null);
  });

  it('answers RetrieveMetadataChanges with one entry for widget', async () => {
    const criteria = {
      Conditions: [
        { PropertyName: 'LogicalName', ConditionOperator: 'Equals', Value: { Type: 'System.String', Value: 'widget' } },
      ],
    };
    const query = JSON.stringify({ Criteria: criteria });
    const response = await send(
      apiPath(`RetrieveMetadataChanges(Query=@p1)?${new URLSearchParams({ '@p1': query })}`),
      { headers: bearer(token) },
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.EntityMetadata.length, 1);
    assert.equal(body.EntityMetadata[0].LogicalName, 'widget');
    assert.ok(body['@odata.context'].endsWith('Microsoft.Dynamics.CRM.RetrieveMetadataChangesResponse'));
  });

  it('expands nested OptionSet options on picklist attributes', async () => {
    const path = apiPath(
      "EntityDefinitions(LogicalName='widget')/Attributes/Microsoft.Dynamics.CRM.PicklistAttributeMetadata?$select=LogicalName&$expand=OptionSet($select=Options)",
    );
    const response = await send(path, { headers: bearer(token) });
    assert.equal(response.status, 200);
    const { value } = await response.json();
    const category = value.find((item) => item.LogicalName === 'category');
    assert.ok(category, 'expected the category picklist attribute');
    assert.equal(category.OptionSet.Options[0].Value, 1);
    assert.equal(category.OptionSet.Options[0].Label.LocalizedLabels[0].Label, 'Standard');
  });

  // @test-kind observation: Dataverse Web API v9.2 Attributes(...)/<cast>/OptionSet reads captured 2026-12-17 (private evidence dec17-metadata) write the keyed context EntityDefinitions('<table>')/Attributes('<column>')/<cast>/OptionSet/$entity.
  it('answers the OptionSet of one attribute through its sub-path', async () => {
    const path = apiPath(
      "EntityDefinitions(LogicalName='widget')/Attributes(LogicalName='category')/Microsoft.Dynamics.CRM.PicklistAttributeMetadata/OptionSet",
    );
    const response = await send(path, { headers: bearer(token) });
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json();
    assert.equal(body.Options.map((option) => option.Value).join(','), '1,2');
    assert.ok(
      body['@odata.context'].endsWith(
        "EntityDefinitions('widget')/Attributes('category')/Microsoft.Dynamics.CRM.PicklistAttributeMetadata/OptionSet/$entity",
      ),
      body['@odata.context'],
    );
  });

  // @test-kind observation: private live run q17w-s7 (2026-12-17) p.metadata.49 to .62: a column's value and a count below a
  // table read their options on their own type.
  it('reads the options of a column value and of a count on their own type', async () => {
    const refusal = async (suffix) => {
      const response = await send(apiPath(suffix), { headers: bearer(token) });
      assert.equal(response.status, 400, suffix);
      return (await response.json()).error.message;
    };
    const column = "EntityDefinitions(LogicalName='widget')/Attributes(LogicalName='name')/AttributeType";
    assert.match(
      await refusal(`${column}?$select=LogicalName`),
      /The type 'Microsoft\.Dynamics\.CRM\.AttributeTypeCode' is not a structured type/,
    );
    assert.equal(
      await refusal(`${column}?$filter=LogicalName eq 'name'`),
      "Could not find a property named 'LogicalName' on type 'Microsoft.Dynamics.CRM.AttributeTypeCode'.",
    );
    const count = "EntityDefinitions(LogicalName='widget')/Attributes/$count";
    assert.match(await refusal(`${count}?$expand=Attributes`), /The type 'Edm\.Int32' is not a structured type/);
    assert.equal(
      await refusal(`${count}?$filter=LogicalName eq 'name'`),
      "Could not find a property named 'LogicalName' on type 'Edm.Int32'.",
    );
    const ordered = await send(apiPath(`${count}?$orderby=LogicalName`), { headers: bearer(token) });
    assert.equal(ordered.status, 200);
  });

  // @test-kind observation: private live run q17w-s7 (2026-12-17) p.metadata.27, .41 to .43 and .74: a keyed column read with a
  // $filter, a cast the column does not have, and the options of one column's reference.
  it('answers keyed column reads with a filter, a foreign cast and a reference as the service does', async () => {
    const filtered = await send(
      apiPath(
        "EntityDefinitions(LogicalName='widget')/Attributes(LogicalName='name')?$select=LogicalName&$filter=LogicalName eq 'category'",
      ),
      { headers: bearer(token) },
    );
    assert.equal(filtered.status, 200);
    assert.equal((await filtered.json()).LogicalName, 'category');
    const cast =
      "EntityDefinitions(LogicalName='widget')/Attributes(LogicalName='name')/Microsoft.Dynamics.CRM.PicklistAttributeMetadata";
    for (const [suffix, accept] of [
      ['', 'application/json'],
      ['?$expand=OptionSet,GlobalOptionSet', 'application/json;odata.metadata=full'],
      ["?$filter=LogicalName eq 'category'", 'application/json'],
    ]) {
      const missing = await send(apiPath(cast + suffix), { headers: { ...bearer(token), accept } });
      assert.equal(missing.status, 404, suffix);
      assert.equal(
        (await missing.json()).error.message,
        "Navigation property Attributes With Id = LogicalName='name' with attribute type PicklistAttributeMetadata does not exist on Metadata Entity with ID = LogicalName='widget'",
      );
    }
    const reference = await send(
      apiPath("EntityDefinitions(LogicalName='widget')/Attributes(LogicalName='name')/$ref?$select=Nothing"),
      { headers: bearer(token) },
    );
    assert.equal(reference.status, 405);
  });

  // @test-kind observation: every routing refusal recorded (for example open19 option.054, q17w-s7 p.options.15) has a service
  // request id of its own, and a bare $format=json answers minimal JSON whatever Accept names (q17w-s7 p.single.23, .107).
  it('gives a routing refusal its own service request id and answers $format=json as minimal JSON', async () => {
    const refused = await send(apiPath('widgets?select=name&select=name'), { headers: bearer(token) });
    assert.equal(refused.status, 400);
    const requestId = refused.headers.get('x-ms-service-request-id');
    assert.match(requestId, /^[0-9a-f-]{36}$/);
    assert.notEqual(requestId, refused.headers.get('req_id'));
    const read = await send(apiPath(`widgets(${WIDGET_ID})/name?$format=json`), {
      headers: { ...bearer(token), accept: 'application/json;odata.metadata=full' },
    });
    assert.equal(read.status, 200);
    assert.equal(read.headers.get('content-type'), 'application/json; odata.metadata=minimal');
  });

  it("answers RetrieveAttribute with the attribute's metadata and 404 for an unknown column", async () => {
    const found = await send(
      apiPath(
        `RetrieveAttribute(EntityLogicalName=@e,LogicalName=@n)?${new URLSearchParams({ '@e': "'widget'", '@n': "'category'" })}`,
      ),
      { headers: bearer(token) },
    );
    assert.equal(found.status, 200, await found.clone().text());
    const body = await found.json();
    assert.equal(body.AttributeMetadata.LogicalName, 'category');
    assert.ok(body['@odata.context'].endsWith('Microsoft.Dynamics.CRM.RetrieveAttributeResponse'));
    const missing = await send(
      apiPath(
        `RetrieveAttribute(EntityLogicalName=@e,LogicalName=@n)?${new URLSearchParams({ '@e': "'widget'", '@n': "'nosuchcolumn'" })}`,
      ),
      { headers: bearer(token) },
    );
    assert.equal(missing.status, 404);
  });

  it('answers WhoAmI() with parentheses', async () => {
    const response = await send(apiPath('WhoAmI()'), { headers: bearer(token) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).OrganizationId, organizationId);
  });

  it('a JSON batch with one WhoAmI item answers 200 in the multipart form, as native does', async () => {
    const response = await send(apiPath('$batch'), {
      method: 'POST',
      headers: { ...bearer(token), 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ requests: [{ id: '1', method: 'GET', url: 'WhoAmI' }] }),
    });
    assert.equal(response.status, 200);
    assert.ok(response.headers.get('content-type').startsWith('multipart/mixed; boundary=batchresponse_'));
    const text = await response.text();
    assert.match(text, /^HTTP\/1\.1 200 OK/m);
    assert.ok(text.includes(organizationId));
  });

  it('runs a changeset of two creates and returns the entity ids in a multipart response', async () => {
    const before = count();
    const response = await batch('batch_ok', [
      changesetPart('cs_ok', [
        httpPart({ contentId: '1', method: 'POST', path: apiPath('widgets'), json: { name: 'alpha' } }),
        httpPart({ contentId: '2', method: 'POST', path: apiPath('widgets'), json: { name: 'beta' } }),
      ]),
    ]);
    assert.equal(response.status, 200);
    assert.ok(response.headers.get('content-type').startsWith('multipart/mixed'));
    const text = await response.text();
    assert.ok(text.includes('--changesetresponse_'));
    assert.equal(text.match(/OData-EntityId:/gi)?.length, 2);
    assert.equal(count(), before + 2);
  });

  it('rolls back earlier changeset writes when a later request fails with 400', async () => {
    const before = count();
    const response = await batch('batch_bad', [
      changesetPart('cs_bad', [
        httpPart({ contentId: '1', method: 'POST', path: apiPath('widgets'), json: { name: 'gamma' } }),
        httpPart({ contentId: '2', method: 'POST', path: apiPath('widgets'), raw: '{"name":' }),
      ]),
    ]);
    assert.equal(response.status, 400);
    assert.equal(count(), before);
  });

  it('continues past a failed part when Prefer odata.continue-on-error is set', async () => {
    const before = count();
    const response = await batch(
      'batch_cont',
      [
        httpPart({ method: 'GET', path: apiPath('widgets(aaaaaaaa-0000-0000-0000-0000000000ff)') }),
        httpPart({ method: 'POST', path: apiPath('widgets'), json: { name: 'delta' } }),
      ],
      { prefer: 'odata.continue-on-error' },
    );
    assert.equal(response.status, 200);
    // Native omits Preference-Applied for continue-on-error, batch included.
    assert.equal(response.headers.get('preference-applied'), null);
    const text = await response.text();
    assert.ok(text.includes('HTTP/1.1 404'));
    assert.match(text, /HTTP\/1\.1 20[14]/);
    assert.equal(count(), before + 1);
  });

  it('rejects a GET inside a changeset with 400', async () => {
    const response = await batch('batch_get', [
      changesetPart('cs_get', [httpPart({ contentId: '1', method: 'GET', path: apiPath('widgets') })]),
    ]);
    assert.equal(response.status, 400);
  });

  // @test-kind observation: live cov6-cross cross.batch-get-method: a GET of $batch without a media type is refused for it
  it('answers GET on $batch without a media type with 400', async () => {
    const response = await send(apiPath('$batch'), { headers: bearer(token) });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { Message: 'The batch request must have a "Content-Type" header.' });
  });

  const authorizeQuery = () =>
    new URLSearchParams({
      client_id: PUBLIC_APP_ID,
      response_type: 'code',
      redirect_uri: REDIRECT,
      scope: `${origin}/.default openid`,
      state: 's1',
      nonce: 'n1',
      code_challenge: createHash('sha256').update(VERIFIER).digest('base64url'),
      code_challenge_method: 'S256',
    });
  const authorizePath = () => `/${tenantId}/oauth2/v2.0/authorize?${authorizeQuery()}`;
  it('signs in through the account picker and exchanges the code with PKCE for a user token that WhoAmI resolves', async () => {
    const picker = await send(authorizePath());
    assert.equal(picker.status, 200);
    assert.ok(picker.headers.get('content-type').startsWith('text/html'));
    assert.ok((await picker.text()).includes('Maker User'));
    const submitted = await send(authorizePath(), {
      method: 'POST',
      redirect: 'manual',
      headers: form,
      body: new URLSearchParams({ ...Object.fromEntries(authorizeQuery()), oid: MAKER_OID }),
    });
    assert.equal(submitted.status, 302);
    const location = new URL(submitted.headers.get('location'));
    assert.equal(`${location.origin}${location.pathname}`, REDIRECT);
    assert.equal(location.searchParams.get('state'), 's1');
    const { status, body } = await tokenRequest({
      grant_type: 'authorization_code',
      client_id: PUBLIC_APP_ID,
      code: location.searchParams.get('code'),
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
    });
    assert.equal(status, 200);
    assert.equal(claimsOf(body.id_token).nonce, 'n1');
    assert.equal(claimsOf(body.access_token).upn, 'maker@example.test');
    const whoAmI = await send(apiPath('WhoAmI'), { headers: bearer(body.access_token) });
    assert.equal(whoAmI.status, 200);
    assert.equal((await whoAmI.json()).UserId, makerUserId);
  });

  it('reports authorization_pending for a device code until the verification page approves it', async () => {
    const response = await send(`/${tenantId}/oauth2/v2.0/devicecode`, {
      method: 'POST',
      headers: form,
      body: new URLSearchParams({ client_id: PUBLIC_APP_ID, scope: `${origin}/.default openid` }),
    });
    assert.equal(response.status, 200);
    const device = await response.json();
    const poll = () =>
      tokenRequest({ grant_type: DEVICE_GRANT, client_id: PUBLIC_APP_ID, device_code: device.device_code });
    const pending = await poll();
    assert.equal(pending.status, 400);
    assert.equal(pending.body.error, 'authorization_pending');
    const approve = await send('/common/oauth2/deviceauth', {
      method: 'POST',
      redirect: 'manual',
      headers: form,
      body: new URLSearchParams({ otc: device.user_code, oid: MAKER_OID }),
    });
    assert.equal(approve.status, 200);
    now += 6_000; // the device poll interval is 5 seconds
    const done = await poll();
    assert.equal(done.status, 200);
    assert.equal(claimsOf(done.body.access_token).upn, 'maker@example.test');
  });

  it('signs in with a password grant only when the stored secret matches', async () => {
    store.state.dataverse.passwords ??= {};
    store.state.dataverse.passwords[makerUserId] = hashSecret(PASSWORD);
    const fields = {
      grant_type: 'password',
      client_id: PUBLIC_APP_ID,
      username: 'maker@example.test',
      scope: `${origin}/.default`,
    };
    const ok = await tokenRequest({ ...fields, password: PASSWORD });
    assert.equal(ok.status, 200);
    assert.equal(claimsOf(ok.body.access_token).upn, 'maker@example.test');
    const wrong = await tokenRequest({ ...fields, password: 'not-the-password' });
    assert.equal(wrong.status, 400);
    assert.ok(wrong.body.error_description.startsWith('AADSTS50126'));
  });

  it('answers an undeclared alternate key with non-Latin text as a JSON 400, never a hang', async () => {
    const response = await send(apiPath("widgets(code='日本')"), {
      method: 'PATCH',
      headers: { ...bearer(token), 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x' }),
    });
    assert.equal(response.status, 400);
    assert.equal(response.headers.get('content-type').split(';')[0], 'application/json');
    assert.equal((await response.json()).error.code, '0x80060888');
  });

  it('reports Dataverse error codes inside batch parts', async () => {
    const response = await batch('batch_codes', [
      httpPart({ method: 'GET', path: apiPath('widgets(aaaaaaaa-0000-0000-0000-0000000000ff)') }),
    ]);
    const text = await response.text();
    assert.match(text, /"code":"0x80040217"/);
    assert.ok(!text.includes('"code":"NotFound"'));
  });

  // @test-kind observation: Dataverse Web API v9.2 GlobalOptionSetDefinitions?$filter captured 2026-12-17 (private evidence dec17-metadata) answers 405 with 0x80060888.
  it('rejects $filter on GlobalOptionSetDefinitions with 405 0x80060888', async () => {
    const query = new URLSearchParams({ $filter: "Name eq 'x'" });
    const response = await send(apiPath(`GlobalOptionSetDefinitions?${query}`), { headers: bearer(token) });
    assert.equal(response.status, 405);
    const { error } = await response.json();
    assert.equal(error.code, '0x80060888');
    assert.equal(error.message, 'The query parameter $filter is not supported on GlobalOptionSetDefinitions');
  });

  it('requires prvBypassCustomPlugins for the MSCRM bypass header', async () => {
    const patch = (value, headers) =>
      send(apiPath(`widgets(${WIDGET_ID})`), {
        method: 'PATCH',
        headers: { ...bearer(value), 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ name: 'bypassed' }),
      });
    const allowed = await patch(token, { 'MSCRM.BypassCustomPluginExecution': 'true' });
    assert.equal(allowed.status, 204);
    const denied = await patch(userToken, { 'MSCRM.BypassCustomPluginExecution': 'true' });
    assert.equal(denied.status, 403);
    const { error } = await denied.json();
    assert.equal(error.code, '0x80040220');
    assert.ok(error.message.includes('is missing prvBypassCustomPlugins privilege'));
    assert.ok(error.message.includes(`context.Caller=${makerUserId}`));
  });

  it('requires prvBypassCustomBusinessLogic for MSCRM.BypassBusinessLogicExecution', async () => {
    const patch = (value, headers) =>
      send(apiPath(`widgets(${WIDGET_ID})`), {
        method: 'PATCH',
        headers: { ...bearer(value), 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ name: 'logic' }),
      });
    const denied = await patch(userToken, { 'MSCRM.BypassBusinessLogicExecution': 'CustomSync' });
    assert.equal(denied.status, 403);
    const { error } = await denied.json();
    assert.equal(error.code, '0x80040220');
    assert.ok(error.message.includes('is missing prvBypassCustomBusinessLogic privilege'));
    assert.equal((await patch(token, { 'MSCRM.BypassBusinessLogicExecution': 'CustomSync' })).status, 204);
  });

  it('refuses RetrieveTotalRecordCount for a table the caller cannot read', async () => {
    const query = new URLSearchParams({ '@p': '["widget"]' });
    const path = apiPath(`RetrieveTotalRecordCount(EntityNames=@p)?${query}`);
    const denied = await send(path, { headers: bearer(userToken) });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error.code, '0x80040220');
    const allowed = await send(path, { headers: bearer(token) });
    assert.equal(allowed.status, 200);
  });

  it('answers impersonation of an unknown target with 404 in the _error body and a caller without the privilege with the full 403', async () => {
    // Native answers 404 Record Is Unavailable, not a 400 envelope.
    const unknown = await send(apiPath('WhoAmI'), {
      headers: { ...bearer(token), MSCRMCallerID: '99999999-9999-4999-8999-999999999999' },
    });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.headers.get('x-ms-dop-hint'), null);
    assert.equal((await unknown.json())._error.Code, '0x80040217');
    const denied = await send(apiPath('WhoAmI'), { headers: { ...bearer(userToken), MSCRMCallerID: makerUserId } });
    assert.equal(denied.status, 403);
    const { error } = await denied.json();
    // The answer of runs a to e of list-bg-enhanced caller3 (2026-12-25; dataverse-portal-user-impersonation.test.mjs).
    assert.equal(error.code, '0x8004a110');
    assert.ok(
      error.message.startsWith(
        `contextUserId=${makerUserId} is missing privilege prvActOnBehalfOfAnotherUser(PrivilegeId: `,
      ),
    );
    assert.ok(error.message.endsWith(`, Parameter'user'=${makerUserId}, callerId=${makerUserId})`));
  });

  // @test-kind observation: live cov5-writes/1797648510646 writes.r5-impersonate-other-disabled-user refuses a disabled user that
  // is neither the organization's system nor its integration user with 400 0x80040225, naming the impersonating caller
  it('answers impersonation of a disabled user with 400 0x80040225', async () => {
    await store.transact(() => {
      store.tableRows('systemuser').find((row) => row.systemuserid === makerUserId).isdisabled = true;
    });
    const response = await send(apiPath('WhoAmI'), { headers: { ...bearer(token), MSCRMCallerID: makerUserId } });
    assert.equal(response.status, 400);
    const { error } = await response.json();
    assert.equal(error.code, '0x80040225');
    assert.ok(error.message.includes(`(Id = ${makerUserId}) is disabled`));
    assert.match(
      error.message,
      /Additional Details: User IsDisabled=True, IsLicensed=(True|False)\. ImpersonatingSystemUserId=[0-9a-f-]{36}\. OriginalCaller=0{8}-0{4}-0{4}-0{4}-0{12} is different\.$/,
    );
  });

  it('re-seeds the SYSTEM user and the application registrations through reseed()', async () => {
    const systemId = uuidV5(organizationId, 'systemuser:SYSTEM');
    await store.transact(() => {
      store.state.tables.systemuser = [];
    });
    await api.reseed();
    assert.ok(store.tableRows('systemuser').some((row) => row.systemuserid === systemId));
    const response = await send(apiPath('WhoAmI'), { headers: bearer(token) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).UserId, uuidV5(organizationId, `systemuser:app:${APP_ID}`));
  });

  it('reseed restores the org row version to the largest stored versionnumber', async () => {
    await store.transact(() => {
      store.state.rowVersion = 1;
      (store.state.tables.widget ??= []).push({ widgetid: '0b9d0b3e-0000-4000-8000-00000000f0f0', versionnumber: 500 });
    });
    await api.reseed();
    assert.ok(store.state.rowVersion >= 500, `row version ${store.state.rowVersion} sits below the stored 500`);
  });

  it('keeps a custom column added through the Web API when the mapping is reset and reseeded', async () => {
    const created = await send(apiPath("EntityDefinitions(LogicalName='widget')/Attributes"), {
      method: 'POST',
      headers: { ...bearer(token), 'content-type': 'application/json' },
      body: JSON.stringify({
        '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
        SchemaName: 'new_Note',
        MaxLength: 100,
        DisplayName: { LocalizedLabels: [{ Label: 'Note', LanguageCode: 1033 }] },
      }),
    });
    assert.equal(created.status, 204, await created.clone().text());
    assert.ok(store.state.mappings.widget.fields.new_note);
    // A Solution reload leaves the mapping with its Solution fields only; the stored custom column must come back.
    await store.transact(() => {
      delete store.state.mappings.widget.fields.new_note;
    });
    await api.reseed();
    assert.ok(store.state.mappings.widget.fields.new_note, 'the custom column is reapplied after reseed');
  });

  // @test-kind contract: The local listener leaves closing an idle connection to its client and to close(); a timed close resets the request a client writes on that pooled connection after a busy stretch. No native behaviour is claimed.
  it('arms no idle timeout on a kept-alive connection and advertises none', async () => {
    // Node arms the keep-alive timeout in its own finish listener, registered before this one.
    const answered = new Promise((resolve) => {
      api.servers[0].once('request', (req, res) => res.once('finish', () => resolve(req.socket)));
    });
    const response = await send(apiPath('WhoAmI'), { headers: bearer(token) });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    assert.equal(response.headers.get('connection'), 'keep-alive');
    assert.equal(response.headers.get('keep-alive'), null);
    const socket = await answered;
    assert.ok(!socket.timeout, `the idle connection is closed after ${socket.timeout} ms`);
    assert.equal(socket.destroyed, false);
  });

  it('re-creates the audit, saved query, duplicate rule, async operation and field security tables on reseed', async () => {
    // A fresh store has none of these: drop their mappings and tables, then reseed as the /_sim/ reset path does.
    const logicals = ['audit', 'savedquery', 'duplicaterule', 'asyncoperation', 'fieldsecurityprofile'];
    await store.transact(() => {
      for (const logical of logicals) {
        delete store.state.mappings[logical];
        delete store.state.tables[logical];
      }
    });
    await api.reseed();
    for (const logical of logicals) {
      assert.ok(store.state.mappings[logical], `${logical} mapping exists after reseed`);
      assert.ok(Array.isArray(store.state.tables[logical]), `${logical} table exists after reseed`);
    }
  });
});

// Change tracking and shares inside batches. No `records` fixture here, so delta tokens come from the real record handlers.
describe('dataverse API change tracking and shares inside batches', () => {
  const TWO_ID = 'aaaaaaaa-0000-0000-0000-000000000002';
  const OWNED_ID = 'aaaaaaaa-0000-0000-0000-0000000000a3';
  const TRACK = { prefer: 'odata.track-changes' };
  let api;
  let store;
  let settings;
  let now;
  let token;
  let makerUserId;
  let appUserId;

  const tokenFrom = async (instance) => {
    const response = await fetch(`${instance.origin}/${instance.tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: form,
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: APP_ID,
        client_secret: process.env[SECRET_VAR],
        scope: `${instance.origin}/.default`,
      }),
    });
    return (await response.json()).access_token;
  };

  before(async () => {
    process.env[SECRET_VAR] = 'test-secret-value';
    now = Date.parse('2026-10-19T12:00:00Z');
    const state = emptyState();
    state.mappings = {
      widget: {
        entitySet: 'widgets',
        idColumn: 'widgetid',
        fields: { name: { dataverseType: 'nvarchar' }, ownerid: { dataverseType: 'owner' } },
      },
    };
    state.tables = {
      widget: [
        { widgetid: WIDGET_ID, name: 'one' },
        { widgetid: TWO_ID, name: 'two' },
      ],
    };
    store = await new DataStore({ state }).init();
    settings = dataverseSettings({
      enabled: true,
      applications: [
        {
          appId: APP_ID,
          displayName: 'Gate app',
          secretEnvironmentVariable: SECRET_VAR,
          roles: ['System Administrator'],
        },
      ],
      users: [{ domainname: 'maker@example.test', fullname: 'Maker User', objectId: MAKER_OID, roles: ['Basic User'] }],
    });
    api = await startDataverseApi({ store, change: serialChange(), settings, clock: () => now, log: () => {} });
    const organizationId = api.organizationId;
    appUserId = uuidV5(organizationId, `systemuser:app:${APP_ID}`);
    makerUserId = uuidV5(organizationId, `systemuser:oid:${MAKER_OID}`);
    // Owned by the application user: the maker, a Basic User, has no read on it through its role.
    await store.transact(() => {
      store.state.tables.widget.push({
        widgetid: OWNED_ID,
        name: 'owned',
        ownerid: { id: appUserId, logical_name: 'systemuser' },
      });
    });
    token = await tokenFrom(api);
  });

  after(async () => {
    delete process.env[SECRET_VAR];
    await api?.close();
  });

  const bearer = (value) => ({ authorization: `Bearer ${value}` });
  const send = (url, init = {}) => fetch(url, init);
  const apiPath = (suffix) => `/api/data/v9.2/${suffix}`;
  const read = (path, headers = {}) => send(`${api.origin}${path}`, { headers: { ...bearer(token), ...headers } });
  const batch = (boundary, parts) =>
    send(`${api.origin}${apiPath('$batch')}`, {
      method: 'POST',
      headers: { ...bearer(token), 'content-type': `multipart/mixed; boundary=${boundary}` },
      body: `${multipart(boundary, parts)}${CRLF}`,
    });
  const shareBody = (target, mask, principalId = makerUserId) => ({
    Target: { widgetid: target, '@odata.type': 'Microsoft.Dynamics.CRM.widget' },
    PrincipalAccess: {
      AccessMask: mask,
      Principal: { systemuserid: principalId, '@odata.type': 'Microsoft.Dynamics.CRM.systemuser' },
    },
  });
  const sharesOf = (target) => store.state.tables.principalobjectaccess.filter((row) => row.objectid === target);
  const deletedIn = (body) =>
    body.value.filter((item) => String(item['@odata.context'] ?? '').endsWith('$deletedEntity'));

  // @test-kind observation: Direct Dataverse Web API captures on 2026-12-15 and 2026-11-08 put the delta link before value on initial and empty follow-up reads.
  it('puts the delta link before the values on initial and subsequent change tracking reads', async () => {
    const first = await (await read(apiPath('widgets?$select=name'), TRACK)).json();
    assert.deepEqual(Object.keys(first), ['@odata.context', '@odata.deltaLink', 'value']);
    const next = await (await send(first['@odata.deltaLink'], { headers: { ...bearer(token), ...TRACK } })).json();
    assert.deepEqual(Object.keys(next), ['@odata.context', '@odata.deltaLink', 'value']);
    assert.deepEqual(next.value, []);
  });

  // @test-kind unproven: The local tracking model keeps the ordinary next link last until the final page publishes a delta link.
  it('keeps next links after the values on incomplete change tracking pages', async () => {
    const prefer = { prefer: 'odata.track-changes, odata.maxpagesize=2' };
    const first = await (await read(apiPath('widgets?$select=name'), prefer)).json();
    assert.deepEqual(Object.keys(first), ['@odata.context', 'value', '@odata.nextLink']);
    const last = await (await send(first['@odata.nextLink'], { headers: { ...bearer(token), ...prefer } })).json();
    assert.deepEqual(Object.keys(last), ['@odata.context', '@odata.deltaLink', 'value']);
    assert.equal(first.value.length, 2);
    assert.equal(last.value.length, 1);
  });

  it('runs GrantAccess inside a changeset: the part answers 204, the share exists and a later request is served', async () => {
    const response = await batch('batch_share', [
      changesetPart('cs_share', [
        httpPart({
          contentId: '1',
          method: 'POST',
          path: apiPath('GrantAccess'),
          json: shareBody(WIDGET_ID, 'ReadAccess'),
        }),
      ]),
    ]);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /HTTP\/1\.1 204/);
    assert.equal(sharesOf(WIDGET_ID).length, 1);
    const later = await read(apiPath('widgets'));
    assert.equal(later.status, 200);
  });

  it('rolls back a share granted earlier in a changeset that fails', async () => {
    const response = await batch('batch_share_bad', [
      changesetPart('cs_share_bad', [
        httpPart({
          contentId: '1',
          method: 'POST',
          path: apiPath('GrantAccess'),
          json: shareBody(TWO_ID, 'ReadAccess'),
        }),
        httpPart({ contentId: '2', method: 'POST', path: apiPath('widgets'), raw: '{"name":' }),
      ]),
    ]);
    assert.equal(response.status, 400);
    assert.equal(sharesOf(TWO_ID).length, 0);
  });

  it('answers a delta with no $deletedEntity for a row that a failed changeset deleted, and reports a later committed delete', async () => {
    const start = await read(apiPath('widgets?$select=name'), TRACK);
    const link = (await start.json())['@odata.deltaLink'];
    const response = await batch('batch_delete', [
      changesetPart('cs_delete', [
        httpPart({ contentId: '1', method: 'DELETE', path: apiPath(`widgets(${TWO_ID})`) }),
        httpPart({ contentId: '2', method: 'POST', path: apiPath('widgets'), raw: '{"name":' }),
      ]),
    ]);
    assert.equal(response.status, 400);
    assert.ok(store.tableRows('widget').some((row) => row.widgetid === TWO_ID));
    const delta = await send(link, { headers: { ...bearer(token), ...TRACK } });
    assert.equal(delta.status, 200);
    const body = await delta.json();
    assert.equal(deletedIn(body).length, 0);
    const removed = await send(`${api.origin}${apiPath(`widgets(${TWO_ID})`)}`, {
      method: 'DELETE',
      headers: bearer(token),
    });
    assert.equal(removed.status, 204);
    const next = await (await send(body['@odata.deltaLink'], { headers: { ...bearer(token), ...TRACK } })).json();
    assert.ok(deletedIn(next).some((item) => String(item.id).includes(TWO_ID)));
  });

  it('answers a forged delta token with 400 0x80044352', async () => {
    const forged = await read(apiPath(`widgets?$deltatoken=${encodeURIComponent('0!01/01/2000 00:00:00')}`), TRACK);
    assert.equal(forged.status, 400);
    assert.equal((await forged.json()).error.code, '0x80044352');
  });

  it('answers a delta token from before a restart with 400 0x80044352', async () => {
    const link = (await (await read(apiPath('widgets?$select=name'), TRACK)).json())['@odata.deltaLink'];
    const restarted = await startDataverseApi({
      store,
      change: serialChange(),
      settings,
      clock: () => now,
      log: () => {},
    });
    try {
      const url = new URL(link);
      const response = await send(`${restarted.origin}${url.pathname}${url.search}`, {
        headers: { ...bearer(await tokenFrom(restarted)), ...TRACK },
      });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.code, '0x80044352');
    } finally {
      await restarted.close();
    }
  });

  it('denies GrantAccess without Read on the row with 403 0x80048306', async () => {
    const granted = await send(`${api.origin}${apiPath('GrantAccess')}`, {
      method: 'POST',
      headers: { ...bearer(token), 'content-type': 'application/json' },
      body: JSON.stringify(shareBody(OWNED_ID, 'ShareAccess')),
    });
    assert.equal(granted.status, 204);
    // The maker holds Share on the row through that grant but no Read, so the share is refused.
    const denied = await send(`${api.origin}${apiPath('GrantAccess')}`, {
      method: 'POST',
      headers: { ...bearer(token), 'content-type': 'application/json', MSCRMCallerID: makerUserId },
      body: JSON.stringify(shareBody(OWNED_ID, 'ReadAccess', appUserId)),
    });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error.code, '0x80048306');
    assert.equal(sharesOf(OWNED_ID).length, 1);
  });

  it('expires the delta tokens issued before a reseed (the /_sim/ reset path)', async () => {
    const link = (await (await read(apiPath('widgets?$select=name'), TRACK)).json())['@odata.deltaLink'];
    await api.reseed();
    token = await tokenFrom(api);
    const url = new URL(link);
    const expired = await read(`${url.pathname}${url.search}`, TRACK);
    assert.equal(expired.status, 400);
    assert.equal((await expired.json()).error.code, '0x80044352');
  });
});

// @test-kind contract: a runtime host supplies its organization; the listener reports refusals to that organization's log
describe('Dataverse API on a supplied organization', () => {
  it('logs an unknown application token request to the organization log', async () => {
    const { createOrganizationRuntime } = await import('../lib/dataverse-organization.mjs');
    const store = await new DataStore({ state: emptyState() }).init();
    const lines = [];
    const settings = dataverseSettings({ enabled: true, port: 0, tds: { enabled: false } });
    const organization = await createOrganizationRuntime({
      store,
      settings,
      log: (message, details) => lines.push({ message, details }),
    });
    const api = await startDataverseApi({ organization, host: '127.0.0.1' });
    try {
      const response = await fetch(`${api.origin}/${api.tenantId}/oauth2/v2.0/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: '99999999-0000-4000-8000-000000000001',
          client_secret: 'invented',
          scope: `${api.origin}/.default`,
        }),
      });
      assert.equal(response.status, 400);
      const refused = lines.find((line) => line.message === 'dataverse token refused: unknown application');
      assert.ok(refused, 'the refusal reaches the organization log');
      assert.equal(refused.details.clientId, '99999999-0000-4000-8000-000000000001');
      assert.equal(JSON.stringify(lines).includes('invented'), false);
    } finally {
      await api.close();
      await organization.close();
    }
  });
});
