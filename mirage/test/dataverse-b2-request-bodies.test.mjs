// @test-kind observation: request bodies of record and bulk writes checked over loopback HTTP against native Web API answers recorded 2026-12 (runs open5-bodies, open6, readers, open4, open10, open12; step ids per test); invented schema, not replay cases
// How the Web API reads the body of a record write and of a bulk message: the lenient JSON parse (comments, open arrays,
// half surrogates, repeated names), the names of a body (dotted names, annotations after their property, undeclared names
// with a type annotation), faults of a related record, the table of bulk rows and the unique keys of a bulk statement.
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000c1';
const SECRET = 'PAQVILO_B2_REQUEST_BODIES_TEST_SECRET';
const ITEM = '20000000-0000-4000-8000-0000000000c1';
const CHILD = '30000000-0000-4000-8000-0000000000c1';
const FIRST = '20000000-0000-4000-8000-0000000000c2';
const SECOND = '20000000-0000-4000-8000-0000000000c3';
const ITEM_TYPE = 'Microsoft.Dynamics.CRM.x_item';
const CHILD_TYPE = 'Microsoft.Dynamics.CRM.x_child';

function fixtureState() {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    fields: {
      x_name: { dataverseType: 'nvarchar' },
      x_code: { dataverseType: 'nvarchar', label: 'Code' },
      x_rank: { dataverseType: 'int' },
      x_note: { dataverseType: 'nvarchar' },
    },
    alternateKeys: [{ name: 'x_item_code', attributes: ['x_code'] }],
    relationships: { x_children: { entity: 'x_child', many: true, from: 'x_itemid', to: 'x_parentid' } },
  };
  state.mappings.x_child = {
    logicalName: 'x_child',
    entitySet: 'x_children',
    idColumn: 'x_childid',
    nameColumn: 'x_name',
    fields: {
      x_name: { dataverseType: 'nvarchar' },
      x_rank: { dataverseType: 'int' },
      x_parentid: { dataverseType: 'lookup' },
    },
    relationships: { x_parent: { entity: 'x_item', many: false, from: 'x_parentid', to: 'x_itemid' } },
  };
  state.tables.x_item = [{ x_itemid: ITEM, x_name: 'alpha', x_code: 'code-0', x_rank: 3 }];
  state.tables.x_child = [{ x_childid: CHILD, x_name: 'kid', x_rank: 1, x_parentid: ITEM }];
  return state;
}

async function start(t) {
  const client = await signedInDataverse(t, { app: APP, secret: SECRET, state: fixtureState() });
  const { store } = client;
  const send = jsonRequests(client);
  const patch = (body) => send('PATCH', `x_items(${ITEM})`, body);
  return { store, send, patch };
}

// The inner exception of a payload refusal, or the plain message of any other refusal.
const cause = (answer) => (answer.json?.error?.message ?? '').split('\r\n')[0].replace(/^.*InnerException : /, '');
const odata = (text) => `Microsoft.OData.ODataException: ${text}`;
const row = (store) => store.state.tables.x_item.find((item) => item.x_itemid === ITEM);

// Live open5-bodies body.patch.commentFirst, commentLast, commentIn, commentBeforeValue, commentAfterName, commentValue,
// lineComment.
test('a block comment is read around the record and before a name or a value, but not after a name or before a value object', async (t) => {
  const { store, patch } = await start(t);
  assert.equal((await patch('/**/{}')).status, 204);
  assert.equal((await patch('{}/**/')).status, 204);
  assert.equal((await patch('{/**/"x_rank":4}')).status, 204);
  assert.equal(row(store).x_rank, 4);
  assert.equal((await patch('{"x_rank":/**/5}')).status, 204);
  assert.equal(row(store).x_rank, 5);
  const afterName = await patch('{"x_rank"/**/:6}');
  assert.equal(afterName.status, 400);
  assert.equal(cause(afterName), 'System.ArgumentException: Stream was not readable.');
  for (const body of ['/*x*/ {"x_rank":7}', '//x\n{}']) {
    const answer = await patch(body);
    assert.equal(answer.status, 400, body);
    assert.equal(cause(answer), odata('Invalid JSON. A token was not recognized in the JSON content.'), body);
  }
  assert.equal(row(store).x_rank, 5);
});

// Live open5-bodies body.patch.openArray, openItem, openText, openObject.
test('an array that is never closed is refused by what it holds so far', async (t) => {
  const { patch } = await start(t);
  const expected = {
    '[': odata(
      "An unexpected 'EndOfInput' node was found when reading from the JSON reader. A 'StartObject' node was expected.",
    ),
    '[1': odata(
      "An unexpected 'PrimitiveValue' node was found when reading from the JSON reader. A 'StartObject' node was expected.",
    ),
    '["a",': odata('Invalid JSON. A token was not recognized in the JSON content.'),
    '[{': 'System.ArgumentException: Stream was not readable.',
  };
  for (const [body, message] of Object.entries(expected)) {
    const answer = await patch(body);
    assert.equal(answer.status, 400, body);
    assert.equal(answer.json.error.code, '0x80048d19', body);
    assert.equal(cause(answer), message, body);
  }
});

// Live open5-bodies body.patch.half, body.patch.twice, body.after: half a surrogate pair is stored as U+FFFD, a repeated
// name keeps its last value.
test('half a surrogate pair is stored as the replacement character and a repeated name keeps its last value', async (t) => {
  const { send, patch } = await start(t);
  assert.equal((await patch('{"x_note":"\\ud800"}')).status, 204);
  assert.equal((await patch('{"x_rank":1,"x_rank":2}')).status, 204);
  const read = await send('GET', `x_items(${ITEM})?$select=x_note,x_rank`);
  assert.equal(read.json.x_note, '\uFFFD');
  assert.equal(read.json.x_rank, 2);
});

// Live open5-bodies body.patch.dotted, dottedNull, dottedKnown; open6 body.patch.nestedDotted, nestedArrayDotted.
test('a name with a dot that is no annotation is refused wherever it stands in the body', async (t) => {
  const { patch } = await start(t);
  for (const [body, name] of [
    ['{"a.b":1}', 'a.b'],
    ['{"a.b":null}', 'a.b'],
    ['{"x_name.x":"a"}', 'x_name.x'],
    ['{"x_ghost":{"a.b":1}}', 'a.b'],
    ['{"x_ghost":[{"a.b":1}]}', 'a.b'],
  ]) {
    const answer = await patch(body);
    assert.equal(answer.status, 400, body);
    assert.equal(
      cause(answer),
      odata(
        `An unexpected instance annotation name '${name}' was found when reading from the JSON reader, In OData, Instance annotation name must start with @.`,
      ),
      body,
    );
  }
});

// Live open6 body.patch.typeAfter, typeAfterOther, typeTwice, customAfter, customThenType, typeLast, typeLastWrong.
test('an odata annotation after its property is read before it; any other annotation after it is refused', async (t) => {
  const { store, patch } = await start(t);
  const mismatch = odata(
    "A value was encountered that has a type name that is incompatible with the metadata. The value specified its type as 'Edm.String', but the type specified in the metadata is 'Edm.Int32'.",
  );
  assert.equal(cause(await patch('{"x_rank":1,"x_rank@odata.type":"#String"}')), mismatch);
  assert.equal(
    cause(await patch('{"x_rank@odata.type":"#Int32","x_rank@odata.type":"#String","x_rank":1}')),
    mismatch,
    'the last of two type annotations is the one read',
  );
  assert.equal((await patch('{"x_rank":8,"x_name":"moved","x_rank@odata.type":"#Int32"}')).status, 204);
  assert.equal(row(store).x_rank, 8);
  assert.equal((await patch('{"x_rank@a.b":1,"x_rank@odata.type":"#Int32","x_rank":9}')).status, 204);
  const late = await patch('{"x_rank":1,"x_rank@a.b":1}');
  assert.equal(late.status, 400);
  assert.equal(
    cause(late),
    odata(
      "An annotation with name 'a.b' for property 'x_rank' was detected after the property, or after an annotation for another property. In OData, annotations for a property must be in a single group and must appear before the property they annotate.",
    ),
  );
  assert.equal((await patch(`{"x_rank":10,"@odata.type":"${ITEM_TYPE}"}`)).status, 204);
  assert.equal(row(store).x_rank, 10);
  assert.equal(
    cause(await patch(`{"x_rank":1,"@odata.type":"${CHILD_TYPE}"}`)),
    odata(
      `A resource with type '${CHILD_TYPE}' was found, but it is not assignable to the expected type '${ITEM_TYPE}'. The type specified in the resource must be equal to either the expected type or a derived type.`,
    ),
  );
});

// Live open6 body.patch.unknownTyped, unknownTypedOk, unknownTypedNone, unknownTypedNull, unknownTypedObject and
// body.update.typeAlone.
test('a name the table does not declare is read as the primitive type its annotation states, then refused as unknown', async (t) => {
  const { send, patch } = await start(t);
  assert.equal(
    cause(await patch('{"x_ghost@odata.type":"#String","x_ghost":1}')),
    odata(
      "Cannot convert the literal '1' to the expected type 'Edm.String'. ---> Microsoft.OData.ODataException: Cannot convert a value of type 'Edm.Int32' to the expected target type 'Edm.String'.",
    ),
  );
  assert.equal(
    cause(await patch('{"x_ghost@odata.type":"#String","x_ghost":{}}')),
    odata(
      "An unexpected 'StartObject' node was found for property named 'x_ghost' when reading from the JSON reader. A 'PrimitiveValue' node was expected.",
    ),
  );
  const unknown = `Microsoft.Crm.CrmException: Invalid property 'x_ghost' was found in entity '${ITEM_TYPE}'. ---> ${odata(
    `The property 'x_ghost' does not exist on type '${ITEM_TYPE}'. Make sure to only use property names that are defined by the type.`,
  )}`;
  for (const body of [
    '{"x_ghost@odata.type":"#Int32","x_ghost":1}',
    '{"x_ghost@odata.type":"#None","x_ghost":1}',
    '{"x_ghost@odata.type":"#String","x_ghost":null}',
  ])
    assert.equal(cause(await patch(body)), unknown, body);
  // A row of the base type declares no column: a type annotation alone names a property without a value.
  const alone = await send('POST', 'x_items/Microsoft.Dynamics.CRM.UpdateMultiple', {
    Targets: [{ '@odata.type': ITEM_TYPE, x_itemid: ITEM }, { 'x_rank@odata.type': '#Int32' }],
  });
  assert.equal(
    cause(alone),
    odata(
      "An undeclared property 'x_rank' which only has property annotations in the payload but no property value was found in the payload. In OData, only declared navigation properties and declared named streams can be represented as properties without values.",
    ),
  );
});

// Live readers post.shape.unknown, parent.shape.unknown, parent.integer.word: the names of a related record are applied
// by the entity engine, whose refusal carries nosniff; a value that does not convert is the reader's, without it.
test('an unknown name of a related record is refused with nosniff, an unknown name of the record without', async (t) => {
  const { send } = await start(t);
  const nosniff = (answer) => answer.headers.get('x-content-type-options');
  const flat = await send('POST', 'x_items', { x_name: 'flat', x_ghost: 1 });
  assert.equal(flat.status, 400);
  assert.match(cause(flat), /Invalid property 'x_ghost' was found in entity 'Microsoft\.Dynamics\.CRM\.x_item'/);
  assert.equal(nosniff(flat), null);
  const nested = await send('POST', 'x_children', { x_name: 'deep', x_parent: { x_name: 'parent', x_ghost: 1 } });
  assert.equal(nested.status, 400);
  assert.match(cause(nested), /Invalid property 'x_ghost' was found in entity 'Microsoft\.Dynamics\.CRM\.x_item'/);
  assert.equal(nosniff(nested), 'nosniff');
  const value = await send('POST', 'x_children', { x_name: 'deep', x_parent: { x_name: 'parent', x_rank: 'seven' } });
  assert.equal(
    cause(value),
    odata(
      "Cannot convert the literal 'seven' to the expected type 'Edm.Int32'. ---> System.FormatException: Input string was not in a correct format.",
    ),
  );
  assert.equal(nosniff(value), null);
});

// Live open4 UpdateMultiple.otherType, UpsertMultiple.otherType: rows that all name one other table are written there.
test('a bulk message whose rows all name another table writes that table', async (t) => {
  const { store, send } = await start(t);
  const update = await send('POST', 'x_items/Microsoft.Dynamics.CRM.UpdateMultiple', {
    Targets: [{ '@odata.type': CHILD_TYPE, x_childid: CHILD, x_name: 'renamed' }],
  });
  assert.equal(update.status, 204);
  const upsert = await send('POST', 'x_items/Microsoft.Dynamics.CRM.UpsertMultiple', {
    Targets: [{ '@odata.type': CHILD_TYPE, x_childid: CHILD, x_rank: 7 }],
  });
  assert.equal(upsert.status, 204);
  assert.deepEqual((({ x_name, x_rank }) => ({ x_name, x_rank }))(store.state.tables.x_child[0]), {
    x_name: 'renamed',
    x_rank: 7,
  });
  assert.equal(store.state.tables.x_item.length, 1);
  assert.equal(row(store).x_name, 'alpha');
});

const UNIQUE =
  ' Sql error: The operation attempted to insert a duplicate value for an attribute with a unique constraint. CRM ErrorCode: -2147012606 Sql ErrorCode: -2146232060 Sql Number: 2601';

// Live open10 repeat.key, repeat.code; open12 key.create.pair, key.create.existing, key.upsert.existing, key.link.newPair,
// key.link.existingPair, key.update.pair, key.update.swap, key.update.existing, key.single.create, key.single.update.
test('a bulk statement that repeats or reuses an alternate key value fails as one SQL statement; a single write names the key', async (t) => {
  const { store, send } = await start(t);
  const bulk = (name, targets) =>
    send('POST', `x_items/Microsoft.Dynamics.CRM.${name}`, {
      Targets: targets.map((target) => ({ '@odata.type': ITEM_TYPE, ...target })),
    });
  const refused = async (answer, label) => {
    const result = await answer;
    assert.equal(result.status, 400, label);
    assert.deepEqual(result.json.error, { code: '0x80073002', message: UNIQUE }, label);
  };
  await refused(
    bulk('CreateMultiple', [
      { x_itemid: FIRST, x_name: 'one', x_code: 'code-5' },
      { x_itemid: SECOND, x_name: 'two', x_code: 'code-5' },
    ]),
    'create pair',
  );
  await refused(bulk('CreateMultiple', [{ x_itemid: FIRST, x_name: 'one', x_code: 'code-0' }]), 'create existing');
  await refused(bulk('UpsertMultiple', [{ x_itemid: FIRST, x_name: 'one', x_code: 'code-0' }]), 'upsert existing');
  await refused(
    bulk('UpsertMultiple', [
      { '@odata.id': "x_items(x_code='code-9')", x_name: 'n1' },
      { '@odata.id': "x_items(x_code='code-9')", x_name: 'n2' },
    ]),
    'upsert new key twice',
  );
  assert.equal(store.state.tables.x_item.length, 1, 'nothing of a refused statement is written');
  // Two links to one existing key update that row.
  const existing = await bulk('UpsertMultiple', [
    { '@odata.id': "x_items(x_code='code-0')", x_name: 'k1' },
    { '@odata.id': "x_items(x_code='code-0')", x_name: 'k2' },
  ]);
  assert.equal(existing.status, 204);
  const created = await bulk('CreateMultiple', [
    { x_itemid: FIRST, x_name: 'r1', x_code: 'code-r1' },
    { x_itemid: SECOND, x_name: 'r2', x_code: 'code-r2' },
  ]);
  assert.equal(created.status, 200);
  await refused(
    bulk('UpdateMultiple', [
      { x_itemid: FIRST, x_code: 'code-z' },
      { x_itemid: SECOND, x_code: 'code-z' },
    ]),
    'update pair',
  );
  await refused(
    bulk('UpdateMultiple', [
      { x_itemid: FIRST, x_code: 'code-r2' },
      { x_itemid: SECOND, x_code: 'code-r1' },
    ]),
    'update swap',
  );
  await refused(bulk('UpdateMultiple', [{ x_itemid: FIRST, x_code: 'code-0' }]), 'update existing');
  const single = `Entity Key x_item_code violated. A record with the same value for Code already exists. A duplicate record cannot be created. Select one or more unique values and try again.`;
  for (const answer of [
    await send('POST', 'x_items', { x_name: 'single', x_code: 'code-0' }),
    await send('PATCH', `x_items(${FIRST})`, { x_code: 'code-0' }),
  ]) {
    assert.equal(answer.status, 412);
    assert.deepEqual(answer.json.error, { code: '0x80060892', message: single });
  }
  assert.deepEqual(store.state.tables.x_item.map((item) => item.x_code).toSorted(), ['code-0', 'code-r1', 'code-r2']);
});
