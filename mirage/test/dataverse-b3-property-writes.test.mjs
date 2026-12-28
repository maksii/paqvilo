// @test-kind observation: direct property PUT/DELETE answers and raw values of the Web API over loopback HTTP, checked against live answers recorded in 2026-12 (plan open27: run 1797488043686 against a row that does not exist, run 1797488263388 against one that does; steps cited per test); invented schema, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { start, fault, CHILD, ITEM, OTHER, MISSING, PNG } from './dataverse-b3-fixture.mjs';

const RANGE = (column) =>
  `A validation error occurred. The value 987654 of '${column}' on record of type 'x_item' is outside the valid range. Accepted Values: 100000000,100000001`;
const NOT_FOUND = [404, '0x80040217', `Entity 'x_item' With Id = ${MISSING} Does Not Exist`];
const STATE = 'State code is invalid or state code is valid but status code is invalid for a specified state code.';
const typed = (given, expected) => [
  400,
  '0x80060888',
  `The property provided was of type System.${given}, when the expected was of type System.${expected}`,
];

// open27 run 1797488043686 put.033, .034, .037, .038, .054, .055 (a missing row): a choice, a set of choices and a state
// are read and checked against their options before the row is looked up; put.056, delete.014 and put.060 (null) and
// a good value find no row. Run 1797488263388 put.033, .037, .054 answer the same on a row that exists.
test('a choice, choices or state property write is checked against its options before the row is looked up', async (t) => {
  const { send } = await start(t);
  for (const id of [MISSING, ITEM]) {
    const put = (column, value) => send('PUT', `x_items(${id})/${column}`, { value });
    assert.deepEqual(fault(await put('x_choice', 987654)), [400, '0x8004431a', RANGE('x_choice')]);
    assert.deepEqual(fault(await put('x_choice', 'x')), typed('String', 'Int32'));
    assert.deepEqual(fault(await put('x_choices', '987654')), [400, '0x8004431a', RANGE('x_choices')]);
    assert.deepEqual(fault(await put('x_choices', 5)), typed('Int32', 'String'));
    assert.deepEqual(fault(await put('statecode', 5)), [400, '0x80048408', STATE]);
    assert.deepEqual(fault(await put('statecode', 'x')), typed('String', 'Int32'));
  }
  const put = (column, value) => send('PUT', `x_items(${MISSING})/${column}`, { value });
  assert.deepEqual(fault(await put('statecode', null)), NOT_FOUND);
  assert.deepEqual(fault(await send('DELETE', `x_items(${MISSING})/statecode`)), NOT_FOUND);
  assert.deepEqual(fault(await put('statuscode', null)), NOT_FOUND);
  assert.deepEqual(fault(await put('x_choice', 100000001)), NOT_FOUND);
});

// open27 run 1797488263388 put.056, delete.014, put.057, put.059 refuse; put.060 clears the status (204) and after.075,
// after.076 read it back as null, not as the state's default status.
test('a status can be cleared and stays empty; a state cannot', async (t) => {
  const { send, row } = await start(t);
  const statusOf = async () => (await send('GET', `x_items(${ITEM})?$select=statuscode`)).json.statuscode;
  const at = (column) => `x_items(${ITEM})/${column}`;
  const cannot = [400, '0x80040203', 'Attribute: statecode cannot be set to NULL'];
  assert.deepEqual(fault(await send('PUT', at('statecode'), { value: null })), cannot);
  assert.deepEqual(fault(await send('DELETE', at('statecode'))), cannot);
  assert.deepEqual(fault(await send('PUT', at('statuscode'), { value: 2 })), [
    400,
    '0x80048408',
    `2 is not a valid status code for state code x_itemState.Active on x_item with Id ${ITEM}.`,
  ]);
  assert.deepEqual(fault(await send('PUT', at('statuscode'), { value: 987654 })), [
    400,
    '0x80048408',
    `987654 is not a valid status code on x_item with Id ${ITEM}.`,
  ]);
  assert.equal(await statusOf(), 1);
  assert.equal((await send('PUT', at('statuscode'), { value: null })).status, 204);
  assert.equal(row('x_item', ITEM).statuscode, null);
  assert.equal(await statusOf(), null);
  assert.equal((await send('DELETE', at('statuscode'))).status, 204);
  assert.equal(await statusOf(), null);
});

// open27 put.076-.080, delete.026-.029 (both runs): a lookup is written through its _value property only. The owner and
// a lookup named by its column (ownerid, transactioncurrencyid) answer 405 even for a missing row; _ownerid_value takes a
// GUID, not a string, and cannot be cleared; clearing it, or any lookup value, looks up the row first (404 on a missing
// one). Clearing another lookup's value answers 204 and empties it (put.079, delete.028, after.107, after.108).
test('lookup properties: the column and the owner answer 405, the value property clears or refuses', async (t) => {
  const { send, row } = await start(t);
  for (const id of [ITEM, MISSING])
    for (const column of ['ownerid', 'transactioncurrencyid', 'x_parentid', 'x_parent']) {
      for (const method of ['PUT', 'DELETE']) {
        const answer = await send(method, `x_items(${id})/${column}`, method === 'PUT' ? { value: null } : undefined);
        assert.deepEqual(
          fault(answer),
          [405, '', `The requested resource does not support http method '${method}'.`],
          `${method} ${column}`,
        );
      }
    }
  for (const id of [ITEM, MISSING]) {
    assert.deepEqual(
      fault(await send('PUT', `x_items(${id})/_ownerid_value`, { value: OTHER })),
      typed('String', 'Guid'),
    );
    assert.deepEqual(
      fault(await send('PUT', `x_items(${id})/_x_parentid_value`, { value: OTHER })),
      typed('String', 'Guid'),
    );
  }
  const owner = [400, '0x80040203', 'Attribute: ownerid cannot be set to NULL'];
  assert.deepEqual(fault(await send('PUT', `x_items(${ITEM})/_ownerid_value`, { value: null })), owner);
  assert.deepEqual(fault(await send('DELETE', `x_items(${ITEM})/_ownerid_value`)), owner);
  assert.deepEqual(fault(await send('PUT', `x_items(${MISSING})/_ownerid_value`, { value: null })), NOT_FOUND);
  assert.deepEqual(fault(await send('DELETE', `x_items(${MISSING})/_x_parentid_value`)), NOT_FOUND);
  row('x_item', ITEM).x_parentid = OTHER;
  assert.equal((await send('PUT', `x_items(${ITEM})/_x_parentid_value`, { value: null })).status, 204);
  assert.equal(row('x_item', ITEM).x_parentid, null);
  row('x_item', ITEM).x_parentid = OTHER;
  assert.equal((await send('DELETE', `x_items(${ITEM})/_x_parentid_value`)).status, 204);
  assert.equal(row('x_item', ITEM).x_parentid, null);
});

// open27 run 1797488263388 put.074 and delete.024 answer 204 and write the row (after.097 to after.099: a new row version)
// while the rate stays the currency's; run 1797488043686 put.074, delete.024 find no row. Clearing the currency leaves
// the row without a rate (putHeader.000 answers no exchangerate after put.079 cleared the currency).
test('an exchange rate write is accepted and versions the row, but the rate stays; no currency, no rate', async (t) => {
  const { send, store, row } = await start(t);
  const currency = store.state.tables.transactioncurrency[0].transactioncurrencyid;
  Object.assign(row('x_item', ITEM), { transactioncurrencyid: currency, exchangerate: 1.5 });
  const read = async () => (await send('GET', `x_items(${ITEM})?$select=exchangerate`)).json;
  const before = await read();
  assert.equal((await send('PUT', `x_items(${ITEM})/exchangerate`, { value: 2 })).status, 204);
  const put = await read();
  assert.equal(put.exchangerate, 1.5);
  assert.notEqual(put['@odata.etag'], before['@odata.etag'], 'the row is written');
  assert.equal((await send('DELETE', `x_items(${ITEM})/exchangerate`)).status, 204);
  const deleted = await read();
  assert.equal(deleted.exchangerate, 1.5);
  assert.notEqual(deleted['@odata.etag'], put['@odata.etag'], 'the row is written');
  assert.deepEqual(fault(await send('PUT', `x_items(${MISSING})/exchangerate`, { value: 2 })), NOT_FOUND);
  assert.deepEqual(fault(await send('DELETE', `x_items(${MISSING})/exchangerate`)), NOT_FOUND);
  assert.equal((await send('DELETE', `x_items(${ITEM})/_transactioncurrencyid_value`)).status, 204);
  assert.equal(row('x_item', ITEM).transactioncurrencyid, null);
  assert.equal(row('x_item', ITEM).exchangerate, null);
});

// open27 run 1797488263388 raw.001, raw.005, raw.014, raw.033: the raw value of a moment, a stamp with no column
// definition included, is its invariant-culture text with a 12-hour clock ("3/4/2026 5:06:07 AM +00:00").
test('the raw value of a moment is its invariant text, the stamps included', async (t) => {
  const { send, row } = await start(t);
  Object.assign(row('x_item', ITEM), {
    x_when: '2026-03-04T00:06:07Z',
    createdon: '2026-12-17T06:17:41Z',
    modifiedon: '2026-11-12T13:14:15Z',
  });
  const raw = async (column) => {
    const answer = await send('GET', `x_items(${ITEM})/${column}/$value`);
    assert.equal(answer.status, 200, column);
    // fetch drops the byte order mark the raw value starts with.
    return answer.text;
  };
  assert.equal(await raw('x_when'), '3/4/2026 12:06:07 AM +00:00');
  assert.equal(await raw('createdon'), '12/17/2026 6:17:41 AM +00:00');
  assert.equal(await raw('modifiedon'), '11/12/2026 1:14:15 PM +00:00');
});

const STRUCTURED = (type) =>
  `The provided query options are not valid: System.ArgumentException: The type 'Edm.${type}' is not a structured type. Only structured types support $select and $expand.`;

// open44 write.* (run 1797509460315): $select and $expand have no place on a property, but the service reads them for its
// answer, after it has judged and stored the value; a delete never reads them.
test('a property write stores its value before it refuses $select or $expand', async (t) => {
  const { send, row } = await start(t);
  const at = (column, id = ITEM) => `x_items(${id})/${column}?$select=zz`;
  let rank = 10;
  for (const method of ['PUT', 'PATCH'])
    for (const option of ['$select', '$expand']) {
      const answer = fault(await send(method, `x_items(${ITEM})/x_rank?${option}=zz`, { value: ++rank }));
      assert.deepEqual(answer.slice(0, 2), [400, '0x80060888']);
      assert.ok(answer[2].startsWith(STRUCTURED('Int32')), answer[2]);
      assert.equal(row('x_item', ITEM).x_rank, rank);
    }
  // Everything else wrong with the request is told first.
  assert.deepEqual(fault(await send('PUT', at('x_rank'), { value: 'x' })), [
    400,
    '0x80040203',
    'Incorrect attribute value type System.String',
  ]);
  assert.deepEqual(fault(await send('PUT', at('x_rank', MISSING), { value: 1 })), NOT_FOUND);
  assert.deepEqual(fault(await send('PUT', at('x_rank'), { value: 1 }, { 'if-match': '*' })), [
    405,
    '0x80060888',
    'Versioning is not supported at property level.',
  ]);
  assert.equal((await send('PUT', at('x_rank'), 'x', { 'content-type': 'text/plain' })).status, 415);
  assert.equal(row('x_item', ITEM).x_rank, rank);
  assert.equal((await send('DELETE', at('x_rank'))).status, 204);
  assert.equal(row('x_item', ITEM).x_rank, null);
});

// open44 write.*.file.*, write.*.image.*
test('a file or image property takes neither option, and reads the text of an image first', async (t) => {
  const { send, row } = await start(t);
  const write = (method, column, value, option = '$select') =>
    send(method, `x_children(${CHILD})/${column}?${option}=zz`, { value });
  for (const method of ['PUT', 'PATCH']) {
    for (const option of ['$select', '$expand']) {
      const invalid = [400, '0x80090003', `Invalid parameter [${option}] provided in request URL.`];
      for (const value of [null, 'AA==']) assert.deepEqual(fault(await write(method, 'x_doc', value, option)), invalid);
      assert.deepEqual(fault(await write(method, 'x_pic', PNG, option)), invalid);
    }
    assert.deepEqual(fault(await write(method, 'x_pic', 'zz')), [
      500,
      '0x0',
      'Invalid length for a Base-64 char array or string.',
    ]);
  }
  assert.equal(row('x_child', CHILD).x_pic ?? null, null);
});

// open27 put.066, put.067; open44 write.*.key.*
test('the id of a row is refused as a property, its own value too', async (t) => {
  const { send } = await start(t);
  const put = async (value) => fault(await send('PUT', `x_items(${ITEM})/x_itemid`, { value }));
  assert.deepEqual(await put(null), [400, '0x80040203', 'Invalid type for entity id value']);
  assert.deepEqual(await put(OTHER), [
    400,
    '0x80040203',
    'Entity Id must be the same as the value set in property bag',
  ]);
  assert.deepEqual(await put('x'), [400, '0x80060888', "Property value 'x' of attribute 'x_itemid' is not a Guid"]);
  const [status, code, message] = await put(ITEM);
  assert.deepEqual([status, code], [400, '0x80044354']);
  assert.match(message, /Attribute type \[primarykey\] of Entity \[x_item\] with value of type \[System\.String\]/);
});

// open44 write.*.lookup.*, write.*.after
test('only a lookup has a _value property', async (t) => {
  const { send } = await start(t);
  for (const [method, body] of [
    ['PUT', { value: null }],
    ['DELETE', undefined],
  ])
    assert.deepEqual(fault(await send(method, `x_items(${ITEM})/_x_when_value`, body)), [
      404,
      '0x80060888',
      "Resource not found for the segment '_x_when_value'",
    ]);
  assert.deepEqual(fault(await send('GET', `x_items(${ITEM})?$select=_x_when_value`)), [
    400,
    '0x80060888',
    "Could not find a property named '_x_when_value' on type 'Microsoft.Dynamics.CRM.x_item'.",
  ]);
});

// open44 order.*: the first row of a list decides which columns every row shows beside the selected ones
test('the first row of a list decides whether file names and ordered columns show', async (t) => {
  const { send } = await start(t);
  const bare = '30000000-0000-4000-8000-0000000000e2';
  assert.equal((await send('POST', 'x_children', { x_childid: bare, x_name: 'late' })).status, 204);
  const upload = { 'content-type': 'application/octet-stream', 'x-ms-file-name': 'a.txt' };
  assert.equal((await send('PATCH', `x_children(${CHILD})/x_doc`, 'text', upload)).status, 204);
  assert.equal((await send('PUT', `x_children(${CHILD})/x_pic`, { value: PNG })).status, 204);
  const shown = async (query) =>
    (await send('GET', `x_children?${query}`)).json.value.map((row) =>
      Object.entries(row)
        .filter(([key]) => /^x_(doc|pic)/.test(key))
        .map(([key, value]) => `${key}${value == null ? '-' : '+'}`)
        .sort(),
    );
  assert.deepEqual(await shown('$select=x_doc&$orderby=x_name'), [
    ['x_doc+', 'x_doc_name+'],
    ['x_doc-', 'x_doc_name-'],
  ]);
  assert.deepEqual(await shown('$select=x_doc&$orderby=x_name desc'), [['x_doc-'], ['x_doc+']]);
  assert.deepEqual(await shown('$select=x_name&$orderby=x_doc desc'), [['x_doc+'], ['x_doc-']]);
  assert.deepEqual(await shown('$select=x_name&$orderby=x_doc'), [[], []]);
  // The id of an image comes alone as an ordered column, with its other parts as a selected one.
  assert.deepEqual(await shown('$select=x_name&$orderby=x_picid desc'), [['x_picid+'], ['x_picid-']]);
  assert.deepEqual(await shown('$select=x_picid&$orderby=x_name'), [
    ['x_pic_timestamp+', 'x_pic_url+', 'x_picid+'],
    ['x_pic_timestamp-', 'x_pic_url-', 'x_picid-'],
  ]);
});

// q17w r.8.569.linkup: the file name of a linked row goes by the file column twice, its attribute name by one
test('the name of a linked file is annotated with its own column', async (t) => {
  const { send } = await start(t);
  const upload = { 'content-type': 'application/octet-stream', 'x-ms-file-name': 'a.txt' };
  assert.equal((await send('PATCH', `x_children(${CHILD})/x_doc`, 'text', upload)).status, 204);
  assert.equal((await send('PATCH', `x_children(${CHILD})`, { 'x_item@odata.bind': `/x_items(${ITEM})` })).status, 204);
  const xml =
    '<fetch><entity name="x_item"><attribute name="x_name"/><filter><condition attribute="x_itemid" operator="eq" ' +
    `value="${ITEM}"/></filter><link-entity name="x_child" from="x_itemid" to="x_itemid" alias="c">` +
    '<attribute name="x_doc"/></link-entity></entity></fetch>';
  const answer = await send('GET', `x_items?fetchXml=${encodeURIComponent(xml)}`, undefined, {
    prefer: 'odata.include-annotations="*"',
  });
  const [row] = answer.json.value;
  assert.equal(row['c.x_doc_x_doc_name'], 'a.txt');
  assert.equal(row['c.x_doc_x_doc_name@OData.Community.Display.V1.AttributeName'], 'x_doc_name');
  assert.equal(row['c.x_doc@OData.Community.Display.V1.AttributeName'], 'x_doc');
});
