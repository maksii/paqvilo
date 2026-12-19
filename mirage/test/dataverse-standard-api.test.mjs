// @test-kind contract: what API clients get for the standard tables, per the Microsoft Learn table reference and Web API reads of a live organization; no recorded capture backs the cases.
// Standard tables through the Dataverse Web API: the seeded account stand-in (reads, creates with the standard defaults,
// unknown columns), a Solution-mapped account that keeps its own mapping while standard columns still resolve, and the
// standard navigations of a polymorphic lookup (email.acceptingentityid).
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { fieldsWithStandard, standardFields, standardNavigation } from '../lib/dataverse-standard.mjs';

const APP_ID = '22222222-2222-2222-2222-222222222222';
const SECRET_VAR = 'PAQVILO_STANDARD_API_TEST_SECRET';
const MISSING = '00000000-0000-0000-0000-000000000000';
const API = '/api/data/v9.2/';

async function start(state) {
  process.env[SECRET_VAR] = 'standard-api-test-secret';
  const store = await new DataStore({ state }).init();
  const settings = dataverseSettings({
    enabled: true,
    applications: [
      {
        appId: APP_ID,
        displayName: 'Standard client',
        secretEnvironmentVariable: SECRET_VAR,
        roles: ['System Administrator'],
      },
    ],
  });
  const api = await startDataverseApi({ store, change: (fn) => fn(), settings, log: () => {} });
  const response = await fetch(`${api.origin}/${api.tenantId}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: APP_ID,
      client_secret: process.env[SECRET_VAR],
      scope: `${api.origin}/.default`,
    }),
  });
  const headers = { authorization: `Bearer ${(await response.json()).access_token}` };
  const call = (path, init = {}) =>
    fetch(`${api.origin}${API}${path}`, {
      ...init,
      headers: {
        ...headers,
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(init.headers ?? {}),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
  return {
    store,
    call,
    async close() {
      delete process.env[SECRET_VAR];
      await api.close();
    },
  };
}

const entityIdOf = (response) => /\(([0-9a-f-]{36})\)/i.exec(response.headers.get('OData-EntityId') ?? '')?.[1];

describe('standard tables through the Dataverse Web API', () => {
  let dv;
  before(async () => {
    dv = await start({ ...emptyState(), mappings: {}, tables: {} });
  });
  after(() => dv?.close());

  // @test-kind observation: On 2026-12-15 the direct v9.2 empty selection succeeded. CSDL declares fileid only as a navigation.
  it('accepts a file navigation selection without requiring a readable scalar file column', async () => {
    const response = await dv.call('solutions?$select=fileid&$filter=solutionid%20eq%20null&$top=1');
    assert.equal(response.status, 200);
    const context = new URL('$metadata#solutions(fileid)', response.url).href;
    assert.equal(await response.text(), JSON.stringify({ '@odata.context': context, value: [] }));
  });

  // @test-kind security: Naming the file navigation must never return the disabled scalar or make it a query operand.
  it('keeps hidden standard file values and annotations out of populated projections', async () => {
    const id = '913aa8d7-b0f0-42ef-81fe-b3aad8832384';
    const row = { solutionid: id, uniquename: 'fixture', fileid: 'hidden-file-value' };
    const rows = dv.store.tableRows('solution');
    rows.push(row);
    try {
      for (const path of [
        `solutions?$select=fileid,uniquename&$filter=solutionid eq ${id}`,
        `solutions(${id})?$select=fileid,uniquename`,
      ]) {
        const response = await dv.call(path, { headers: { Prefer: 'odata.include-annotations="*"' } });
        assert.equal(response.status, 200, path);
        const body = await response.json();
        const result = body.value?.[0] ?? body;
        assert.equal(result.solutionid, id);
        assert.equal(result.uniquename, 'fixture');
        assert.equal(
          Object.keys(result).some((key) => key.includes('fileid')),
          false,
        );
        assert.doesNotMatch(JSON.stringify(body), /hidden-file-value/);
      }
      for (const query of ['$select=fileid_name', '$filter=fileid eq null', '$orderby=fileid']) {
        const response = await dv.call('solutions?' + query);
        assert.equal(response.status, 400, query);
        assert.equal((await response.json()).error.code, '0x80060888');
      }
      assert.equal((await dv.call(`solutions(${id})/fileid`)).status, 404);
    } finally {
      const index = rows.indexOf(row);
      if (index >= 0) rows.splice(index, 1);
    }
  });

  // @test-kind observation: Two empty direct selection controls and keyed GETs on 2026-12-15 exercised seeded standard read refusals.
  it('rejects unsupported standard reads without replacing a count parser error', async () => {
    for (const table of ['calendarrule', 'postregarding', 'sourcecontrolcomponentpayload']) {
      const set = table + 's',
        pk = table + 'id';
      for (const [method, path] of [
        ['Retrieve', set + '(' + MISSING + ')?$select=' + pk],
        ['RetrieveMultiple', set + '?$select=' + pk + '&$filter=' + pk + ' eq null'],
      ]) {
        const reply = await dv.call(path);
        assert.equal(reply.status, 400, path);
        const { error } = await reply.json();
        if (table === 'sourcecontrolcomponentpayload') {
          assert.equal(error.code, '0x80040216');
          assert.match(error.message, /Restricted API/);
        } else {
          assert.equal(error.code, '0x80040800');
          assert.equal(
            error.message,
            "The '" +
              method +
              "' method does not support entities of type '" +
              table +
              "'. MessageProcessorCache returned MessageProcessor.Empty. ",
          );
        }
      }
      const count = await dv.call(set + '/$count?$filter=' + pk + ' eq null');
      assert.equal((await count.json()).error.code, '0x80060888');
    }
  });

  // @test-kind observation: Dataverse v9.2 CSDL captured on 2026-12-15 uses the lowercase set in the 11 shared bindings.
  it('declares the routed standard logical collection spelling for delegated authorization', async () => {
    const xml = await (await dv.call('$metadata')).text();
    assert.match(xml, /<EntitySet Name="delegatedauthorizations" /);
    assert.match(
      xml,
      /<NavigationPropertyBinding Path="organization_delegatedauthorization" Target="delegatedauthorizations" \/>/,
    );
    assert.equal(
      xml.match(/Target="delegatedauthorizations"/g)?.length,
      12,
      'the standard fixture also binds deleteditemreferences',
    );
    assert.doesNotMatch(xml, /(?:Name|Target)="DelegatedAuthorizations"/);
    const response = await dv.call('delegatedauthorizations?$select=delegatedauthorizationid');
    assert.equal(response.status, 200);
    assert.match((await response.json())['@odata.context'], /#delegatedauthorizations/);
    assert.equal((await dv.call('DELEGATEDAUTHORIZATIONS')).status, 404);
  });

  // @test-kind compatibility: existing seeded clients and security message arguments use the original catalog spelling.
  it('retains the former exact delegated authorization spelling for route and reference resolution', async () => {
    assert.equal((await dv.call('DelegatedAuthorizations')).status, 200);
    assert.equal(dv.store.resolveMapping('DelegatedAuthorizations').logicalName, 'delegatedauthorization');
    assert.equal(dv.store.resolveMapping('delegatedauthorizations').logicalName, 'delegatedauthorization');
  });

  // @test-kind observation: Dataverse v9.2 CSDL captured on 2026-12-15 constrains appmoduleid through the target unique ID.
  it('declares the referenced attribute used by the app module navigation', async () => {
    const xml = await (await dv.call('$metadata')).text();
    assert.match(
      xml,
      /<ReferentialConstraint Property="_appmoduleidunique_value" ReferencedProperty="appmoduleidunique" \/>/,
    );
    const id = 'bf5663fa-490b-4706-b98d-5ab730663faf';
    const unique = 'bf5663fa-490b-4706-b98d-5ab730663fae';
    const component = 'bf5663fa-490b-4706-b98d-5ab730663fad';
    dv.store.tableRows('appmodule').push({ appmoduleid: id, appmoduleidunique: unique });
    dv.store
      .tableRows('appmodulecomponent')
      .push({ appmodulecomponentid: component, appmoduleidunique: { id: unique, logical_name: 'appmodule' } });
    const response = await dv.call(`appmodulecomponents(${component})/appmoduleid?$select=appmoduleid`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).appmoduleid, id);
  });

  // @test-kind observation: Dataverse v9.2 CSDL captured on 2026-12-15 declares scalar GUID navigation, partner, binding and inherited activity references.
  it('declares existing GUID-backed standard navigations with constraints only for direct properties', async () => {
    const xml = await (await dv.call('$metadata')).text();
    const account = xml.split('<EntityType Name="account"')[1].split('</EntityType>')[0];
    assert.match(
      account,
      /<NavigationProperty Name="stageid_processstage" Type="mscrm\.processstage" Nullable="false" Partner="processstage_account">/,
    );
    assert.match(account, /<ReferentialConstraint Property="stageid" ReferencedProperty="processstageid" \/>/);
    assert.match(
      xml,
      /<NavigationProperty Name="processstage_account" Type="Collection\(mscrm\.account\)" Partner="stageid_processstage" \/>/,
    );
    assert.match(xml, /<NavigationPropertyBinding Path="stageid_processstage" Target="processstages" \/>/);
    const email = xml.split('<EntityType Name="email"')[1].split('</EntityType>')[0];
    assert.match(
      email,
      /<NavigationProperty Name="activityid_activitypointer" Type="mscrm\.activitypointer" Nullable="false" Partner="activity_pointer_email" \/>/,
    );
    assert.match(
      email,
      /<NavigationProperty Name="stageid_processstage" Type="mscrm\.processstage" Nullable="false" Partner="processstage_emails" \/>/,
    );
    const accountid = 'd141d1b5-f13f-4058-9987-c917737acb5c';
    const stageid = 'd141d1b5-f13f-4058-9987-c917737acb5d';
    dv.store.tableRows('account').push({ accountid, stageid });
    dv.store.tableRows('processstage').push({ processstageid: stageid });
    const response = await dv.call(`accounts(${accountid})/stageid_processstage?$select=processstageid`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).processstageid, stageid);
  });

  it('answers the standard $top rule and an empty filter as the real service does', async () => {
    let response = await dv.call('accounts?$top=0&$select=accountid');
    assert.equal(response.status, 400);
    assert.match(JSON.stringify(await response.json()), /0x80060888/);
    response = await dv.call(`accounts?$select=accountid&$filter=accountid eq ${MISSING}&$top=1`);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).value, []);
  });

  it('creates a solution component that is published, customizable, deletable and visible', async () => {
    const webresourceid = '7c1f7a1e-52cf-4a0e-9f0c-0d6c7f3c2b11';
    const body = { webresourceid, name: 'xx_hello.js', displayname: 'Hello', webresourcetype: 3, content: 'Ly8=' };
    assert.equal((await dv.call('webresourceset', { method: 'POST', body })).status, 204);
    const columns = 'componentstate,canbedeleted,iscustomizable,ishidden';
    const fetchXml = encodeURIComponent(
      `<fetch><entity name="webresource">${columns.replace(/\w+/g, '<attribute name="$&"/>').replaceAll(',', '')}<filter><condition attribute="ishidden" operator="eq" value="0"/></filter></entity></fetch>`,
    );
    const flag = (name, Value) => ({ Value, CanBeChanged: true, ManagedPropertyLogicalName: name });
    for (const query of [`$select=${columns}&$filter=ishidden/Value eq false`, `fetchXml=${fetchXml}`]) {
      const response = await dv.call(`webresourceset?${query}`);
      const { value } = await response.json();
      const [{ '@odata.etag': _etag, ...row }] = value ?? [{}];
      assert.deepEqual(row, {
        webresourceid,
        componentstate: 0,
        canbedeleted: flag('canbedeleted', true),
        iscustomizable: flag('iscustomizableanddeletable', true),
        ishidden: flag('ishidden', false),
      });
    }
  });

  it('names the entity set with its case and refuses a column the table does not have', async () => {
    const response = await dv.call('Accounts');
    assert.equal(response.status, 404);
    assert.match(JSON.stringify(await response.json()), /Resource not found for the segment 'Accounts'/);
    const unknown = await dv.call('accounts', { method: 'POST', body: { name: 'Unknown column', no_such_column: 1 } });
    assert.equal(unknown.status, 400);
    assert.match(JSON.stringify(await unknown.json()), /no_such_column/);
  });

  it('creates an account with the standard defaults', async () => {
    const created = await dv.call('accounts', { method: 'POST', body: { name: 'Invented account' } });
    assert.equal(created.status, 204);
    const id = entityIdOf(created);
    assert.ok(id);
    const row = await (await dv.call(`accounts(${id})?$select=name,donotemail,statecode,statuscode`)).json();
    assert.equal(row.name, 'Invented account');
    assert.equal(row.donotemail, false);
    assert.equal(row.statecode, 0);
    assert.equal(row.statuscode, 1);
  });
});

// @test-kind security: A disabled custom file does not establish the existence of a platform navigation.
it('still rejects a disabled file on a user mapping', async () => {
  const mapping = {
    logicalName: 'solution',
    entitySet: 'invented_solutions',
    idColumn: 'solutionid',
    fields: { fileid: { dataverseType: 'file', validForRead: false, validForCreate: false, validForUpdate: false } },
  };
  const local = await start({ ...emptyState(), mappings: { solution: mapping }, tables: { solution: [] } });
  try {
    const response = await local.call('invented_solutions?$select=fileid');
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, '0x80060888');
  } finally {
    await local.close();
  }
});

for (const site of [false, true]) {
  // @test-kind compatibility: an explicitly mapped entity set takes precedence over a seeded collection alias.
  it(
    'keeps distinct metadata and routes when a ' +
      (site ? 'site' : 'mapped') +
      ' table owns the standard lowercase alias',
    async () => {
      const widget = {
        logicalName: 'widget',
        entitySet: 'delegatedauthorizations',
        idColumn: 'widgetid',
        fields: { name: { dataverseType: 'nvarchar' } },
      };
      const dv = await start(site ? emptyState() : { ...emptyState(), mappings: { widget }, tables: { widget: [] } });
      try {
        if (site) dv.store.setSiteTables(() => ({ tables: { widget: { mapping: widget, rows: [] } } }));
        const xml = await (await dv.call('$metadata')).text();
        assert.equal(xml.match(/<EntitySet Name="delegatedauthorizations" /g)?.length, 1);
        assert.match(xml, /<EntitySet Name="delegatedauthorizations" EntityType="mscrm.widget"/);
        assert.match(xml, /<EntitySet Name="DelegatedAuthorizations" EntityType="mscrm.delegatedauthorization"/);
        assert.match(
          xml,
          /<NavigationPropertyBinding Path="organization_delegatedauthorization" Target="DelegatedAuthorizations" \/>/,
        );
        const result = await dv.call('delegatedauthorizations?$select=widgetid');
        if (site) assert.match((await result.json()).error.message, /missing prvReadWidget privilege/);
        assert.equal(result.status, site ? 403 : 200);
        assert.equal((await dv.call('DelegatedAuthorizations?$select=delegatedauthorizationid')).status, 200);
        assert.equal(dv.store.resolveMapping('delegatedauthorizations').logicalName, 'widget');
      } finally {
        await dv.close();
      }
    },
  );
}

describe('a Solution-mapped account keeps its mapping', () => {
  let dv;
  let pristine;
  const solutionAccount = () => ({
    logicalName: 'account',
    entitySet: 'invented_accounts',
    idColumn: 'accountid',
    nameColumn: 'name',
    fields: { x_tier: { dataverseType: 'nvarchar' } },
    relationships: {},
    schemaComplete: true,
  });
  before(async () => {
    const state = { ...emptyState(), mappings: { account: solutionAccount() }, tables: { account: [] } };
    dv = await start(state);
    pristine = structuredClone(dv.store.state.mappings.account);
  });
  after(() => dv?.close());

  it('accepts its own column and a standard column, and leaves the mapping as it was', async () => {
    const created = await dv.call('invented_accounts', {
      method: 'POST',
      body: { name: 'Tiered', x_tier: 'gold', telephone1: '555-0100' },
    });
    assert.equal(created.status, 204);
    const id = entityIdOf(created);
    const row = await (await dv.call(`invented_accounts(${id})?$select=x_tier,telephone1,donotemail,statecode`)).json();
    assert.equal(row.x_tier, 'gold');
    assert.equal(row.telephone1, '555-0100');
    assert.equal(row.donotemail, false);
    assert.equal(row.statecode, 0);
    assert.deepEqual(dv.store.state.mappings.account, pristine);
  });
});

describe('a shared polymorphic lookup keeps one navigation per target', () => {
  it('email.acceptingentityid gives queue and systemuser their own navigations', () => {
    const store = { state: { mappings: { email: {}, queue: {}, systemuser: {} } } };
    const toQueue = standardNavigation(store, 'email', 'acceptingentityid_queue');
    const toUser = standardNavigation(store, 'email', 'acceptingentityid_systemuser');
    assert.equal(toQueue?.entity, 'queue');
    assert.equal(toUser?.entity, 'systemuser');
    assert.equal(toQueue.partner, 'email_acceptingentity_queue');
    assert.equal(toUser.partner, 'email_acceptingentity_systemuser');
    assert.equal(standardNavigation(store, 'email', 'acceptingentityid'), null);
  });

  it('a navigation waits for its other table to exist', () => {
    const store = { state: { mappings: { email: {} } } };
    assert.equal(standardNavigation(store, 'email', 'acceptingentityid_queue'), null);
  });
});

describe('the field merge', () => {
  const seeded = (fields) => ({
    state: { mappings: { account: { logicalName: 'account', standardTable: true, fields } } },
  });
  it('a seeded stand-in keeps the standard definitions over its thin dataverseType fields', () => {
    const thin = { name: { dataverseType: 'nvarchar' } };
    const merged = fieldsWithStandard(seeded(thin), 'account', thin);
    assert.deepEqual(merged.name, standardFields('account').name);
    assert.deepEqual(merged.telephone1, standardFields('account').telephone1);
  });
  it("a Solution's own definition wins and the standard columns fill the rest", () => {
    const own = { name: { dataverseType: 'nvarchar', displayName: 'Solution name' } };
    const store = { state: { mappings: { account: { logicalName: 'account', fields: own } } } };
    const merged = fieldsWithStandard(store, 'account', own);
    assert.equal(merged.name.displayName, 'Solution name');
    assert.deepEqual(merged.telephone1, standardFields('account').telephone1);
  });
  it('a table the standard file does not list is returned unchanged', () => {
    const own = { x_tier: { dataverseType: 'nvarchar' } };
    assert.equal(fieldsWithStandard({ state: { mappings: {} } }, 'invented_thing', own), own);
  });
});
