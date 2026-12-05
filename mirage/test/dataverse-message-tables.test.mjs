// @test-kind observation: the message definitions of custom APIs in a live organization (FetchXML reads, 2026-12-04)
import test from 'node:test';
import assert from 'node:assert/strict';
import { EXTENSION } from '../lib/dataverse-message-tables.mjs';
import { contractModuleFixture } from './contract-module-fixture.mjs';

const mappings = {
  x_case: { logicalName: 'x_case', entitySet: 'x_cases', idColumn: 'x_caseid', nameColumn: 'x_name', fields: {} },
};
const STRING = 'System.String, mscorlib, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089';

test('a custom API has a request and response definition per endpoint', async (t) => {
  const { request, json } = await contractModuleFixture(t, { mappings, extension: EXTENSION });
  const read = async (path) => (await json(await request('GET', path), 200)).value;
  const create = async (uniquename, bindingtype) => {
    const api = {
      uniquename,
      name: uniquename,
      displayname: uniquename,
      description: uniquename,
      bindingtype,
      isfunction: false,
      isprivate: false,
      allowedcustomprocessingsteptype: 0,
      ...(bindingtype ? { boundentitylogicalname: 'x_case' } : {}),
    };
    const { customapiid } = await json(await request('POST', '/customapis', api), 201);
    const part = (name, type, more) => ({
      uniquename: name,
      name,
      displayname: name,
      description: name,
      type,
      'CustomAPIId@odata.bind': `/customapis(${customapiid})`,
      ...more,
    });
    await json(await request('POST', '/customapirequestparameters', part('Text', 10, { isoptional: true })), 201);
    await json(await request('POST', '/customapiresponseproperties', part('Reply', 10)), 201);
  };
  await create('x_Approve', 1);
  await create('x_ApproveAll', 2);
  await create('x_Ping', 0);

  const [{ ObjectTypeCode: code }] = await read(
    `/EntityDefinitions?$select=ObjectTypeCode&$filter=LogicalName eq 'x_case'`,
  );
  const fetchXml = `<fetch><entity name="sdkmessagepair"><attribute name="endpoint"/><attribute name="sdkmessagebindinginformation"/>
    <link-entity name="sdkmessage" from="sdkmessageid" to="sdkmessageid" alias="m"><attribute name="name"/><filter><condition attribute="name" operator="like" value="x_%"/></filter></link-entity>
    <link-entity name="sdkmessagerequest" from="sdkmessagepairid" to="sdkmessagepairid" alias="r"><attribute name="primaryobjecttypecode"/>
      <link-entity name="sdkmessagerequestfield" from="sdkmessagerequestid" to="sdkmessagerequestid" alias="f"><attribute name="name"/><attribute name="position"/><attribute name="parameterbindinginformation"/></link-entity>
    </link-entity></entity></fetch>`;
  const fields = await read(`/sdkmessagepairs?fetchXml=${encodeURIComponent(fetchXml)}`);
  const row = (name, endpoint, binding, table, field, position, bound) =>
    [name, endpoint, binding, table, field, position, bound].join('|');
  assert.deepEqual(
    fields
      .map((item) =>
        row(
          item['m.name'],
          item.endpoint,
          item.sdkmessagebindinginformation,
          item['r.primaryobjecttypecode'],
          item['f.name'],
          item['f.position'],
          item['f.parameterbindinginformation'],
        ),
      )
      .sort(),
    [
      row('x_Approve', '2011/Organization.svc', null, 'x_case', 'Target', 0, null),
      row('x_Approve', '2011/Organization.svc', null, 'x_case', 'Text', 1, null),
      row('x_Approve', 'api/data', `Entity:${code}`, 'x_case', 'Target', 0, 'Bound:TRUE'),
      row('x_Approve', 'api/data', `Entity:${code}`, 'x_case', 'Text', 1, null),
      row('x_ApproveAll', '2011/Organization.svc', null, 'x_case', 'Text', 1, null),
      row('x_ApproveAll', 'api/data', `EntitySet:${code}`, 'x_case', 'Text', 1, null),
      row('x_Ping', '2011/Organization.svc', null, 'none', 'Text', 1, null),
      row('x_Ping', 'api/data', null, 'none', 'Text', 1, null),
    ].sort(),
  );

  const responses = await read(
    `/sdkmessageresponsefields?$select=name,value,clrformatter,position&$filter=name eq 'Reply'`,
  );
  assert.equal(responses.length, 6);
  for (const { name, value, clrformatter, position } of responses)
    assert.deepEqual(
      { name, value, clrformatter, position },
      { name: 'Reply', value: 'Reply', clrformatter: STRING, position: 1 },
    );
});

test('a platform message has the definition the live organization returned', async (t) => {
  const { request, json } = await contractModuleFixture(t, { mappings, extension: EXTENSION });
  const fetchXml = `<fetch><entity name="sdkmessagerequestfield"><attribute name="name"/><attribute name="clrparser"/><order attribute="position"/>
    <link-entity name="sdkmessagerequest" from="sdkmessagerequestid" to="sdkmessagerequestid"><link-entity name="sdkmessagepair" from="sdkmessagepairid" to="sdkmessagepairid"><filter><condition attribute="endpoint" operator="eq" value="2011/Organization.svc"/></filter>
      <link-entity name="sdkmessage" from="sdkmessageid" to="sdkmessageid"><filter><condition attribute="name" operator="eq" value="Assign"/></filter></link-entity>
    </link-entity></link-entity></entity></fetch>`;
  const { value } = await json(
    await request('GET', `/sdkmessagerequestfields?fetchXml=${encodeURIComponent(fetchXml)}`),
    200,
  );
  assert.deepEqual(
    value.map((row) => `${row.name} ${row.clrparser}`),
    [
      'Target Microsoft.Xrm.Sdk.EntityReference,Microsoft.Xrm.Sdk',
      'Assignee Microsoft.Xrm.Sdk.EntityReference,Microsoft.Xrm.Sdk',
    ],
  );
});
