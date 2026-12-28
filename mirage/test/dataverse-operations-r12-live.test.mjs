// @test-kind observation: definition deletes and PUTs by MetadataId, absent ids, the solution header on a DELETE and the verbs the router refuses, checked against the private live run dec18 cov12-operations 1797711799942 (step ids cited per test); invented schema, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000fc';
const SECRET = 'PAQVILO_OPERATIONS_R12_LIVE_TEST_SECRET';
const ABSENT = '0b6e7286-0d8a-4dcd-b4ab-4c46113e5d45';
const label = (text) => ({ LocalizedLabels: [{ Label: text, LanguageCode: 1033 }] });
const ok = (answer) => assert.equal(answer.status, 204, answer.text);
const answer = (reply) => [reply.status, reply.json?.error?.code, reply.json?.error?.message];
const TABLE = "EntityDefinitions(LogicalName='new_shelf')";

const textColumn = (schema) => ({
  '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
  SchemaName: schema,
  DisplayName: label(schema),
  RequiredLevel: { Value: 'None' },
  MaxLength: 50,
  FormatName: { Value: 'Text' },
});

// Two tables, a column with a key, a 1:N, an N:N and a global choice.
async function start(t) {
  const session = await signedInDataverse(t, { app: APP, secret: SECRET, state: emptyState() });
  const send = jsonRequests(session);
  const table = (schema) =>
    send('POST', 'EntityDefinitions', {
      '@odata.type': 'Microsoft.Dynamics.CRM.EntityMetadata',
      SchemaName: schema,
      DisplayName: label(schema),
      DisplayCollectionName: label(`${schema}s`),
      OwnershipType: 'UserOwned',
      HasNotes: false,
      HasActivities: false,
      IsActivity: false,
      Attributes: [{ ...textColumn('new_name'), IsPrimaryName: true }],
    });
  ok(await table('new_shelf'));
  ok(await table('new_book'));
  ok(await send('POST', `${TABLE}/Attributes`, textColumn('new_code')));
  ok(await send('POST', `${TABLE}/Attributes`, textColumn('new_note')));
  ok(
    await send('POST', `${TABLE}/Keys`, {
      SchemaName: 'new_codekey',
      DisplayName: label('Code key'),
      KeyAttributes: ['new_code'],
    }),
  );
  ok(
    await send('POST', 'RelationshipDefinitions', {
      '@odata.type': 'Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata',
      SchemaName: 'new_shelf_books',
      ReferencedEntity: 'new_shelf',
      ReferencingEntity: 'new_book',
      ReferencedAttribute: 'new_shelfid',
      Lookup: {
        '@odata.type': 'Microsoft.Dynamics.CRM.LookupAttributeMetadata',
        SchemaName: 'new_shelfid',
        DisplayName: label('Shelf'),
      },
    }),
  );
  ok(
    await send('POST', 'RelationshipDefinitions', {
      '@odata.type': 'Microsoft.Dynamics.CRM.ManyToManyRelationshipMetadata',
      SchemaName: 'new_shelf_book_tags',
      Entity1LogicalName: 'new_shelf',
      Entity2LogicalName: 'new_book',
      IntersectEntityName: 'new_shelf_book_tags',
    }),
  );
  ok(
    await send('POST', 'GlobalOptionSetDefinitions', {
      '@odata.type': 'Microsoft.Dynamics.CRM.OptionSetMetadata',
      Name: 'new_genre',
      DisplayName: label('Genre'),
      IsGlobal: true,
      OptionSetType: 'Picklist',
      Options: [{ Value: 100000000, Label: label('Fiction') }],
    }),
  );
  return send;
}

const idOf = async (send, path) => (await send('GET', `${path}?$select=MetadataId`)).json.MetadataId;

// @test-kind observation: live cov12-operations 1797711799942 r12-delete-definitions-by-absent-metadataid (.table, .column, .key, .relationship and .choice, each .bare and .named): an absent bare id names the definition type; MetadataId=<id> is read as a name, and a table refuses it
test('a definition delete by an absent id answers each type, and MetadataId= names a name', async (t) => {
  const send = await start(t);
  const notFound = (message) => [404, '0x80060888', message];
  assert.deepEqual(
    answer(await send('DELETE', `EntityDefinitions(${ABSENT})`)),
    notFound(`EntityMetadata With Id = ${ABSENT} does not exist.`),
  );
  assert.deepEqual(answer(await send('DELETE', `EntityDefinitions(MetadataId=${ABSENT})`)), [
    405,
    '0x80040315',
    'Unrecognized request parameter: MetadataId',
  ]);
  for (const [navigation, type] of [
    ['Attributes', 'Attribute'],
    ['Keys', 'EntityKey'],
  ]) {
    assert.deepEqual(
      answer(await send('DELETE', `${TABLE}/${navigation}(${ABSENT})`)),
      notFound(`${type} with key '${ABSENT}' could not be found.`),
    );
    assert.deepEqual(
      answer(await send('DELETE', `${TABLE}/${navigation}(MetadataId=${ABSENT})`)),
      notFound(`${type} with key 'LogicalName='${ABSENT}'' could not be found.`),
    );
  }
  assert.deepEqual(
    answer(await send('DELETE', `RelationshipDefinitions(${ABSENT})`)),
    notFound(`RelationshipMetadataBase With Id = ${ABSENT} does not exist.`),
  );
  assert.deepEqual(answer(await send('DELETE', `RelationshipDefinitions(MetadataId=${ABSENT})`)), [
    404,
    '0x80040217',
    `Could not find an Entity Relationship with specified schema name: ${ABSENT}`,
  ]);
  assert.deepEqual(
    answer(await send('DELETE', `GlobalOptionSetDefinitions(${ABSENT})`)),
    notFound(`OptionSetMetadataBase With Id = ${ABSENT} does not exist.`),
  );
  assert.deepEqual(answer(await send('DELETE', `GlobalOptionSetDefinitions(MetadataId=${ABSENT})`)), [
    404,
    '0x80040217',
    `Could not find an option set with specified name: ${ABSENT}`,
  ]);
});

// @test-kind observation: live cov12-operations 1797711799942 r12-delete-definitions-by-metadataid (.key, .column, .relationship, .many, .choice and .table: .metadataid-key, then .id and .gone.id): MetadataId=<an existing id> deletes nothing, the bare id deletes the definition
test('a definition delete by MetadataId= keeps the definition and the bare id deletes it', async (t) => {
  const send = await start(t);
  const keyId = await idOf(send, `${TABLE}/Keys(LogicalName='new_codekey')`);
  const noteId = await idOf(send, `${TABLE}/Attributes(LogicalName='new_note')`);
  const relId = await idOf(send, "RelationshipDefinitions(SchemaName='new_shelf_books')");
  const nnId = await idOf(send, "RelationshipDefinitions(SchemaName='new_shelf_book_tags')");
  const choiceId = await idOf(send, "GlobalOptionSetDefinitions(Name='new_genre')");
  const tableId = await idOf(send, TABLE);
  const cases = [
    [`${TABLE}/Keys`, keyId, [404, '0x80060888', `EntityKey with key 'LogicalName='${keyId}'' could not be found.`]],
    [
      `${TABLE}/Attributes`,
      noteId,
      [404, '0x80060888', `Attribute with key 'LogicalName='${noteId}'' could not be found.`],
    ],
    [
      'RelationshipDefinitions',
      relId,
      [404, '0x80040217', `Could not find an Entity Relationship with specified schema name: ${relId}`],
    ],
    [
      'RelationshipDefinitions',
      nnId,
      [404, '0x80040217', `Could not find an Entity Relationship with specified schema name: ${nnId}`],
    ],
    [
      'GlobalOptionSetDefinitions',
      choiceId,
      [404, '0x80040217', `Could not find an option set with specified name: ${choiceId}`],
    ],
  ];
  for (const [path, id, refusal] of cases) {
    assert.deepEqual(answer(await send('DELETE', `${path}(MetadataId=${id})`)), refusal, path);
    assert.equal((await send('GET', `${path}(${id})?$select=MetadataId`)).status, 200, path);
    ok(await send('DELETE', `${path}(${id})`));
    assert.equal((await send('GET', `${path}(${id})?$select=MetadataId`)).status, 404, path);
  }
  assert.equal((await send('DELETE', `EntityDefinitions(MetadataId=${tableId})`)).status, 405);
  assert.equal((await send('GET', `EntityDefinitions(${tableId})?$select=MetadataId`)).status, 200);
  ok(await send('DELETE', `EntityDefinitions(${tableId})`));
  assert.equal((await send('GET', `EntityDefinitions(${tableId})?$select=MetadataId`)).status, 404);
});

// @test-kind observation: live cov12-operations 1797711799942 cleanup.key and cleanup.key.retry: a key delete by name below a table that was deleted answers 500 0x0, twice
test('a key delete below a deleted table answers the service failure', async (t) => {
  const send = await start(t);
  ok(await send('DELETE', TABLE));
  for (let attempt = 0; attempt < 2; attempt++)
    assert.deepEqual(answer(await send('DELETE', `${TABLE}/Keys(LogicalName='new_codekey')`)), [
      500,
      '0x0',
      'Object reference not set to an instance of an object.',
    ]);
});

// @test-kind observation: live cov12-operations 1797711799942 r12-solution-header-unknown-on-put-and-delete (PUT 404, DELETE 204 and .gone 404) and r12-put-table-and-column-by-metadataid (.table and .column: 204 naming the request path in Location and OData-EntityId)
test('a DELETE ignores the solution header and a PUT by id names its path', async (t) => {
  const send = await start(t);
  const header = { 'MSCRM.SolutionUniqueName': 'new_nosolution' };
  const column = `${TABLE}/Attributes(LogicalName='new_note')`;
  const definition = {
    ...(await send('GET', `${column}/Microsoft.Dynamics.CRM.StringAttributeMetadata`)).json,
    '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
  };
  assert.deepEqual(answer(await send('PUT', column, definition, header)), [
    404,
    '0x80040217',
    'The given solution unique name (new_nosolution) is not valid',
  ]);
  const tableId = await idOf(send, TABLE);
  const columnPath = `EntityDefinitions(${tableId})/Attributes(${definition.MetadataId})`;
  const put = await send('PUT', columnPath, definition);
  ok(put);
  const url = `${new URL(put.headers.get('location')).origin}/api/data/v9.2/${columnPath}`;
  assert.equal(put.headers.get('location'), url);
  assert.equal(put.headers.get('odata-entityid'), url);
  ok(await send('DELETE', column, undefined, header));
  assert.equal((await send('GET', `${column}?$select=LogicalName`)).status, 404);
});

// @test-kind observation: live cov12-operations 1797711799942 r12-definition-other-verbs-guess (.put-collection, .post-keyed-column, .patch-keyed-key and their .read steps): the router's 405 texts and Allow headers; nothing changes
test('the router refuses a PUT of the table set, a POST to a column and a PATCH of a key', async (t) => {
  const send = await start(t);
  const refused = async (method, path, expected, allow) => {
    const reply = await send(method, path, {});
    assert.deepEqual(answer(reply), expected, path);
    assert.equal(reply.headers.get('allow'), allow, path);
  };
  await refused(
    'PUT',
    'EntityDefinitions',
    [405, '', "The requested resource does not support http method 'PUT'."],
    'POST,OPTIONS,GET,HEAD,POST',
  );
  await refused(
    'POST',
    `${TABLE}/Attributes(LogicalName='new_note')`,
    [405, '0x80060888', 'Unmapped Request found, PathTemplate:~/entityset/key/navigation/key, HttpVerb:POST'],
    'GET,PUT,DELETE,OPTIONS,GET,HEAD,POST',
  );
  await refused(
    'PATCH',
    `${TABLE}/Keys(LogicalName='new_codekey')`,
    [405, '', "The requested resource does not support http method 'PATCH'."],
    'POST,OPTIONS,GET,HEAD,POST',
  );
  assert.equal((await send('GET', `${TABLE}/Keys(LogicalName='new_codekey')?$select=LogicalName`)).status, 200);
});
