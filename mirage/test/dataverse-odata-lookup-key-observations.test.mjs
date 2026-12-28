// @test-kind observation: alternate keys over a lookup column of the direct Dataverse Web API over loopback HTTP, checked against the live answers recorded on 2026-12-19 (dec18 run cov11-odata-query/1797704173198, steps key.lookupAlternateKeyRead.*); invented schema, not replay cases
// A lookup column of a key is named in the URL key by its value property, _<column>_value, with its GUID unquoted (any case,
// no braces), in either order, on reads, writes, deletes, @odata.bind and $batch parts. Its column name and its navigation
// name are no key property names.
import test from 'node:test';
import assert from 'node:assert/strict';
import { WIDGET, PART, MISSING, fault, keyRulesApi } from './support/dataverse-key-rules.mjs';

const GADGET = '60000000-0000-4000-8000-000000000001';
const NOT_VALID = [
  400,
  '0x80060888',
  "The key in the request URI is not valid for resource 'Microsoft.Dynamics.CRM.part'. Ensure that the names and number of key properties match the declared or alternate key properties for the resource 'Microsoft.Dynamics.CRM.part'.",
];
const SYNTAX = [400, '0x80060888', 'Bad Request - Error in query syntax.'];
const ABSENT = [404, '0x80060891', 'A record with the specified key values does not exist in part entity'];
const P1 = `_widgetid_value=${WIDGET(1)},name='p1'`;

function configure(s) {
  s.mappings.part.alternateKeys = [
    { name: 'part_widget_name', attributes: ['widgetid', 'name'] },
    { name: 'part_widget', attributes: ['widgetid'] },
  ];
  // The navigation is named apart from its column.
  s.mappings.part.relationships = { widgetref: { entity: 'widget', from: 'widgetid', to: 'widgetid', many: false } };
  s.mappings.gadget = {
    logicalName: 'gadget',
    entitySet: 'gadgets',
    idColumn: 'gadgetid',
    nameColumn: 'name',
    schemaComplete: true,
    fields: { name: { dataverseType: 'nvarchar' }, partid: { dataverseType: 'lookup', targets: ['part'] } },
    relationships: { partref: { entity: 'part', from: 'partid', to: 'partid', many: false } },
  };
  s.tables.gadget = [];
}
const nameOf = (answer) => answer.json?.name;

test('a key read names its lookup part by the value property, unquoted, in either order and any case', async (t) => {
  const { send } = await keyRulesApi(t, { configure });
  const read = (key, rest = '?$select=name') => send('GET', `parts(${key})${rest}`);
  // key.lookupAlternateKeyRead, .otherOrder, .upperGuid, .lookupOnly
  assert.equal(nameOf(await read(P1)), 'p1');
  assert.equal(nameOf(await read(`name='p1',_widgetid_value=${WIDGET(1)}`)), 'p1');
  assert.equal(nameOf(await read(`_widgetid_value=${WIDGET(1).toUpperCase()},name='p1'`)), 'p1');
  assert.equal(nameOf(await read(`_widgetid_value=${WIDGET(1)}`)), 'p1');
  // .attributeName, .attributeName.lookupOnly, .navigationName, .otherOrder.attributeName, .quotedGuid, .null
  for (const key of [
    `widgetid=${WIDGET(1)},name='p1'`,
    `widgetid=${WIDGET(1)}`,
    `widgetref=${WIDGET(1)},name='p1'`,
    `widgetref=${WIDGET(1)}`,
    `name='p1',widgetid=${WIDGET(1)}`,
    `_widgetid_value='${WIDGET(1)}',name='p1'`,
    "_widgetid_value=null,name='p1'",
    '_widgetid_value=null',
  ])
    assert.deepEqual(fault(await read(key)), NOT_VALID, key);
  // .bracedGuid
  assert.deepEqual(fault(await read(`_widgetid_value=%7B${WIDGET(1)}%7D,name='p1'`)), SYNTAX);
  // .missing, .missing.lookupOnly, .missing.code
  for (const key of [
    `_widgetid_value=${MISSING},name='p1'`,
    `_widgetid_value=${MISSING}`,
    `_widgetid_value=${WIDGET(1)},name='p0'`,
  ])
    assert.deepEqual(fault(await read(key)), ABSENT, key);
  // .property, .property.lookup: the context names the key as written.
  const property = await read(P1, '/name');
  assert.equal(property.json.value, 'p1');
  assert.ok(property.json['@odata.context'].endsWith(`$metadata#parts(${P1})/name`), property.json['@odata.context']);
  assert.equal((await read(P1, '/_widgetid_value')).json.value, WIDGET(1));
  // .expand
  const expanded = await read(P1, '?$select=name&$expand=widgetref($select=name)');
  assert.equal(expanded.json.widgetref.name, 'w1');
});

test('writes and deletes by the key name the lookup part by its value property', async (t) => {
  const { send, rows } = await keyRulesApi(t, { configure });
  const patch = (key, body, headers = {}) => send('PATCH', `parts(${key})`, { body, headers });
  // .patch.ifMatch, .patch.ifNoneMatch.existing, .patch.ifMatch.missing
  assert.equal((await patch(P1, { rank: 7 }, { 'if-match': '*' })).status, 204);
  assert.equal(rows('part').find((row) => row.partid === PART(1)).rank, 7);
  assert.deepEqual(fault(await patch(P1, { rank: 8 }, { 'if-none-match': '*' })), [
    412,
    '0x80040237',
    'A record with matching key values already exists.',
  ]);
  assert.deepEqual(
    fault(await patch(`_widgetid_value=${WIDGET(1)},name='p0'`, { rank: 1 }, { 'if-match': '*' })),
    ABSENT,
  );
  // .upsert.create (create only: not created), .upsert.update (creates), .upsert.attributeName
  const p9 = `_widgetid_value=${WIDGET(2)},name='p9'`;
  assert.deepEqual(fault(await patch(p9, { rank: 9 }, { 'if-none-match': '*' })), ABSENT);
  assert.equal((await patch(p9, { rank: 9 })).status, 204);
  const created = await send(
    'GET',
    `parts(_widgetid_value=${WIDGET(2)})?$select=name,rank&$expand=widgetref($select=name)`,
  );
  assert.equal(created.json.rank, 9);
  // The key's lookup part is the created row's lookup.
  assert.equal(created.json.widgetref.name, 'w2');
  assert.deepEqual(fault(await patch(`widgetid=${WIDGET(2)},name='p9'`, { rank: 10 })), NOT_VALID);
  // .delete, .delete.gone, .delete.missing
  assert.equal((await send('DELETE', `parts(${p9})`)).status, 204);
  assert.deepEqual(fault(await send('GET', `parts(${p9})?$select=name`)), ABSENT);
  assert.deepEqual(fault(await send('DELETE', `parts(${p9})`)), ABSENT);
});

test('@odata.bind and $batch parts name the lookup part by its value property', async (t) => {
  const { send, rows } = await keyRulesApi(t, { configure });
  // .bind, .bind.attributeName, .bind.missing
  const bind = (key, id) =>
    send('POST', 'gadgets', {
      body: { ...(id ? { gadgetid: id } : {}), name: 'g', 'partref@odata.bind': `/parts(${key})` },
    });
  assert.equal((await bind(P1, GADGET)).status, 204);
  assert.equal(rows('gadget').find((row) => row.gadgetid === GADGET).partid.id, PART(1));
  // The refusal inside a payload is answered as a payload error: REQ_ID twice and nosniff; the URL key's refusal has one
  // REQ_ID and no nosniff.
  const refused = await bind(`widgetid=${WIDGET(1)},name='p1'`);
  assert.deepEqual(fault(refused), NOT_VALID);
  const id = refused.headers['x-ms-service-request-id'];
  assert.deepEqual([refused.headers.req_id, refused.headers['x-content-type-options']], [`${id}, ${id}`, 'nosniff']);
  const keyed = await send('GET', `parts(widgetid=${WIDGET(1)},name='p1')?$select=name`);
  assert.deepEqual(
    [keyed.headers.req_id, keyed.headers['x-content-type-options']],
    [keyed.headers['x-ms-service-request-id'], undefined],
  );
  assert.deepEqual(fault(await bind(`_widgetid_value=${MISSING},name='p1'`)), ABSENT);
  // .batch: the bare column name stops the batch at its part.
  const part = (key) =>
    `--b\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\nGET parts(${key})?$select=name HTTP/1.1\r\nAccept: application/json\r\n\r\n`;
  const body =
    [P1, `_widgetid_value=${WIDGET(1)}`, `widgetid=${WIDGET(1)},name='p1'`, P1].map(part).join('') + '--b--\r\n';
  const answer = await send('POST', '$batch', { body, headers: { 'content-type': 'multipart/mixed; boundary=b' } });
  assert.deepEqual(
    [...answer.text.matchAll(/HTTP\/1\.1 (\d{3}) /g)].map((match) => Number(match[1])),
    [200, 200, 400],
  );
  assert.match(answer.text, /The key in the request URI is not valid for resource 'Microsoft\.Dynamics\.CRM\.part'/);
});
