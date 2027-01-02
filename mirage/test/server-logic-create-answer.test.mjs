// What CreateRecord answers in server logic, for a column that the visitor may or may not read. Every name is invented.
// @test-kind observation: recorded 2027-01-01 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site, two runs each
import test from 'node:test';
import assert from 'node:assert/strict';
import { signInHeaders } from '../testing.mjs';
import { simulatorFixture } from './fixtures/source-site.mjs';

const ROLE = '77777777-7777-4777-8777-777777777701';
const text = { dataverseType: 'nvarchar', maxLength: 100 };
const HEADERS = ['Location', 'entityId', 'OData-EntityId', 'x-ms-cds-service-request-id', 'Allow', 'Content-Type'];

/** A site with a column permission that lets the role write `x_veiled` and read and write `x_shown`; `x_note` has none. */
async function site(t, dataModel) {
  const permission = (column, values) =>
    `adx_columnpermissionid: ${column}\nadx_columnpermissionprofileid: profile\nadx_columnname: ${column}\nadx_permissions:\n${values.map((value) => `- ${value}`).join('\n')}`;
  const settings = {
    'Webapi/x_item/enabled': 'true',
    'Webapi/x_item/fields': 'x_note,x_shown,x_veiled',
    'Webapi/error/innererror': 'true',
  };
  const sim = await simulatorFixture(t, {
    prefix: 'server-logic-create-',
    files: {
      'website.yml': 'adx_websiteid: 77777777-7777-4777-8777-777777777700\nadx_name: Invented',
      'Member.webrole.yml': `adx_webroleid: ${ROLE}\nadx_name: Member`,
      'sitesetting.yml': Object.entries(settings)
        .map(([name, value]) => `- adx_sitesettingid: ${name}\n  adx_name: ${name}\n  adx_value: "${value}"`)
        .join('\n'),
      'Items.columnpermissionprofile.yml': `adx_columnpermissionprofileid: profile\nadx_tablename: x_item\nadx_columnpermissionprofile_webrole:\n- ${ROLE}\nadx_allcolumnpermissions:\n- 746610000\n- 746610001\n- 746610002`,
      'Shown.columnpermission.yml': permission('x_shown', [746610000, 746610001, 746610002]),
      'Veiled.columnpermission.yml': permission('x_veiled', [746610000, 746610002]),
      'x_logic.serverlogic.yml': `adx_serverlogicid: logic\nadx_name: x_logic\nadx_serverlogic_adx_webrole:\n- ${ROLE}`,
      'x_logic.js': `function post(){return Server.Connector.Dataverse.CreateRecord('x_items',Server.Context.Body);}
function get(){const q=Server.Context.QueryParameters;return Server.Connector.Dataverse.RetrieveRecord('x_items',q.id,'$select='+q.column);}`,
    },
    port: 0,
    watch: false,
    dataModel,
    initial: {
      version: 1,
      mappings: {
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
        x_item: {
          entitySet: 'x_items',
          idColumn: 'x_itemid',
          fields: { x_note: text, x_shown: text, x_veiled: text },
        },
      },
      tables: { contact: [{ contactid: 'alex', fullname: 'Alex Local', statecode: 0 }], x_item: [] },
      permissions: [
        { id: 'items', entity: 'x_item', scope: 'global', roles: ['Member'], operations: ['read', 'create'] },
      ],
      settings: { permissionMode: 'enforce' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        endpoints: [],
        operations: { 'server-logic:logic': { mode: 'exported' } },
      },
    },
  });
  const member = signInHeaders(sim, 'alex', { roles: ['Member'] });
  const page = await (await fetch(`${sim.url}/_layout/tokenhtml`, { headers: member })).text();
  const headers = {
    ...member,
    'content-type': 'application/json',
    'x-requested-with': 'XMLHttpRequest',
    __RequestVerificationToken: /value="([^"]+)"/.exec(page)[1],
  };
  const logic = async (query, options = {}) => {
    const response = await fetch(`${sim.url}/_api/serverlogics/x_logic${query}`, { headers, ...options });
    const answer = await response.text();
    assert.equal(response.status, 200, answer);
    return JSON.parse(JSON.parse(answer).data);
  };
  return { sim, headers, logic };
}

for (const dataModel of ['standard', 'enhanced'])
  test(`a create in server logic answers no column and the same headers for every column (${dataModel} data model)`, async (t) => {
    const { sim, headers, logic } = await site(t, dataModel);
    const expected = dataModel === 'standard' ? HEADERS : [...HEADERS, 'Expires'];
    for (const column of ['x_note', 'x_shown', 'x_veiled']) {
      const { Headers, ...answer } = await logic('', {
        method: 'POST',
        body: JSON.stringify({ [column]: 'invented' }),
      });
      assert.deepEqual(
        answer,
        {
          StatusCode: 204,
          Body: '',
          IsSuccessStatusCode: true,
          ReasonPhrase: 'No Content',
          ServerError: false,
          ServerErrorMessage: null,
        },
        column,
      );
      assert.deepEqual(Object.keys(Headers), expected, column);
      if (Headers.Expires) assert.equal(Headers.Expires, '-1');
      const id = Headers.entityId;
      assert.equal(sim.store.tableRows('x_item').find((row) => row.x_itemid === id)[column], 'invented');

      // The Web API refuses the column that the visitor may not read, and RetrieveRecord returns it.
      const portal = await fetch(`${sim.url}/_api/x_items(${id})?$select=${column}`, { headers });
      const body = await portal.json();
      if (column === 'x_veiled') {
        assert.equal(portal.status, 403);
        assert.equal(body.error.code, '90040101');
      } else assert.deepEqual([portal.status, body[column]], [200, 'invented'], JSON.stringify(body));
      const read = await logic(`?id=${id}&column=${column}`);
      assert.deepEqual([read.StatusCode, JSON.parse(read.Body)[column]], [200, 'invented'], column);
    }
  });
