// @test-kind observation: Dataverse Web API v9.2 FetchXML filter hints and query options beside fetchXml, recorded 2026-12-18 (run cov3-fetchxml 1797637803851; step ids beside each test)
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryRulesApi, fetchXml } from './support/dataverse-query-rules.mjs';

const ALL = { Prefer: 'odata.include-annotations="*"' };
const refusal = (answer) => [answer.status, answer.json?.error?.code, answer.json?.error?.message];
const rows = (body, attributes) => `widgets?${fetchXml(body, attributes)}`;
const parts = (body) => `parts?${fetchXml(body, '', 'part')}`;
const CONDITIONS =
  '<condition attribute="qty" operator="eq" value="1"/><condition attribute="qty" operator="eq" value="2"/>';
const REDACTED =
  '<condition attribute="qty" operator="eq" value="redacted" /><condition attribute="qty" operator="eq" value="redacted" />';

// hint.union-or-filter, hint.union-variants.and-and-twice, hint.union-variants.unknown.
test('a filter hint is union, on an or filter', async (t) => {
  const { get } = await queryRulesApi(t);
  const name = '<attribute name="name"/>';
  assert.equal((await get(rows(`${name}<filter type="or" hint="union">${CONDITIONS}</filter>`))).status, 200);
  assert.deepEqual(refusal(await get(rows(`${name}<filter hint="union">${CONDITIONS}</filter>`))), [
    400,
    '0x80041122',
    `Invalid filter hint specified. Valid values are 'union' with filterType 'or'. Filter Hint Value = union NodeXml = ${REDACTED}`,
  ]);
  assert.deepEqual(refusal(await get(rows(`${name}<filter type="or" hint="bogus">${CONDITIONS}</filter>`))), [
    400,
    '0x80041122',
    `Invalid filter hint specified. Valid values are 'union' with filterType 'or'. Filter Hint Value = bogus NodeXml = ${REDACTED}`,
  ]);
});

// combo.expand-without-select, combo.expand-nested-options.
test('an expanded navigation without $select joins no column, and its $filter filters the join', async (t) => {
  const { get } = await queryRulesApi(t);
  const query = '<attribute name="name"/><order attribute="name"/>';
  const bare = await get(`${parts(query)}&$expand=widgetid`, ALL);
  assert.match(bare.json['@odata.context'], /#parts\(name,partid,widgetid\(\)\)$/);
  assert.equal(bare.json['@_LinkEntityAliasPrefixwidgetid.OData.Community.Display.V1.CurrentEntityField'], 'widgetid');
  assert.ok(bare.json.value.every((row) => Object.keys(row).every((key) => !key.startsWith('_LinkEntityAliasPrefix'))));
  const filtered = await get(`${parts(query)}&$expand=widgetid($select=name;$filter=qty eq 2)`, ALL);
  assert.match(filtered.json['@odata.context'], /#parts\(name,partid,widgetid\(name\)\)$/);
  assert.deepEqual(
    filtered.json.value.map((row) => row['_LinkEntityAliasPrefixwidgetid.name'] ?? null),
    [null, null, 'w2'],
  );
});

// combo.skiptoken-real-cookie, combo.select-beside-aggregate.
test('a $skiptoken cookie is read as it stands, and $select beside an aggregate names the context alone', async (t) => {
  const { get } = await queryRulesApi(t);
  const query = '<attribute name="name"/><order attribute="name"/>';
  const first = await get(rows(query, ' count="1"'), ALL);
  const token = first.json['@Microsoft.Dynamics.CRM.fetchxmlpagingcookie'];
  // The annotation's cookie is encoded twice; the query string takes one decoding off.
  const answer = await get(`${rows(query, ' count="1"')}&$skiptoken=${token}`, ALL);
  assert.deepEqual(refusal(answer), [400, '0x80040201', 'Malformed XML in the Paging Cookie']);
  assert.equal(answer.json.error['@Microsoft.PowerApps.CDS.ErrorDetails.ApiExceptionMessageName'], 'InvalidXml');
  const counted = await get(
    `${rows('<attribute name="widgetid" aggregate="count" alias="n"/>', ' aggregate="true"')}&$select=name`,
  );
  assert.match(counted.json['@odata.context'], /#widgets\(name\)$/);
  assert.deepEqual(counted.json.value, [{ n: 3 }]);
});
