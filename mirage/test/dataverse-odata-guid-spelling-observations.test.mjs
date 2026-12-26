// @test-kind observation: GUID literals of the direct Dataverse Web API over loopback HTTP, checked against the live answers recorded on 2026-12-19 (dec18 run cov9-odata-query/1797673212463, steps odata-query.r9.filter.uppercaseGuidLiteral.*); invented schema, not replay cases
// Upper-case and mixed-case ids are read as their lower-case twins and answered in lower case; an id in braces is read in a
// $filter but refused as a key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { WIDGET, fault, keyRulesApi } from './support/dataverse-key-rules.mjs';

const ID = WIDGET(1).replace(/01$/, 'ab');
const withLetters = (s) => {
  s.tables.widget[0].widgetid = ID;
};
const UPPER = ID.toUpperCase();
const MIXED = ID.replace(/[a-f]/g, (c, at) => (at % 2 ? c.toUpperCase() : c));
const SYNTAX = [400, '0x80060888', 'Bad Request - Error in query syntax.'];

test('upper-case, mixed-case and braced ids in $filter and lists find the row, answered in lower case', async (t) => {
  const { send } = await keyRulesApi(t, { configure: withLetters });
  for (const id of [UPPER, MIXED, `%7B${UPPER}%7D`]) {
    // key, key.quoted, in
    const filtered = await send('GET', `widgets?$select=name&$filter=widgetid%20eq%20${id}`);
    assert.deepEqual(
      filtered.json.value.map((row) => [row.widgetid, row.name]),
      [[ID, 'w1']],
      id,
    );
    const listed = await send(
      'GET',
      `widgets?$select=name&$filter=Microsoft.Dynamics.CRM.In(PropertyName='widgetid',PropertyValues=['${id}'])`,
    );
    assert.deepEqual(
      listed.json.value.map((row) => row.widgetid),
      [ID],
      id,
    );
  }
});

test('upper-case and mixed-case keys read the row; a braced key is a syntax error in every form', async (t) => {
  const { send } = await keyRulesApi(t, { configure: withLetters });
  // keyed, keyed.named, keyed.property
  for (const id of [UPPER, MIXED]) {
    const read = await send('GET', `widgets(${id})?$select=name`);
    assert.equal(read.json.widgetid, ID, id);
    assert.equal((await send('GET', `widgets(widgetid=${id})?$select=name`)).json.widgetid, ID, id);
    const property = await send('GET', `widgets(${id})/name`);
    assert.match(property.json['@odata.context'], new RegExp(`widgets\\(${ID}\\)/name$`), id);
  }
  // keyed.braced, keyed.named.braced, keyed.property.braced
  for (const path of [
    `widgets(%7B${UPPER}%7D)?$select=name`,
    `widgets(widgetid=%7B${UPPER}%7D)?$select=name`,
    `widgets(%7B${UPPER}%7D)/name`,
  ])
    assert.deepEqual(fault(await send('GET', path)), SYNTAX, path);
});

test('a braced key inside a $batch answers its part without REQ_ID', async (t) => {
  const { send } = await keyRulesApi(t, { configure: withLetters });
  // batch.braced
  const body = `--b\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\nGET widgets(%7B${UPPER}%7D)?$select=name HTTP/1.1\r\nAccept: application/json\r\n\r\n--b--\r\n`;
  const answer = await send('POST', '$batch', { body, headers: { 'content-type': 'multipart/mixed; boundary=b' } });
  assert.match(answer.text, /HTTP\/1\.1 400 Bad Request\r\n/);
  assert.match(answer.text, /"message":"Bad Request - Error in query syntax\."/);
  assert.doesNotMatch(answer.text, /REQ_ID/i);
});
