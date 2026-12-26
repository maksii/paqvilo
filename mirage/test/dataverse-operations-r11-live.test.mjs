// @test-kind observation: letter case of metadata key values and key names, checked against the private live run dec18 cov11-operations 1797705449828 (step ids cited per test); invented schema, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000fb';
const SECRET = 'PAQVILO_OPERATIONS_R11_LIVE_TEST_SECRET';
const label = (text) => ({ LocalizedLabels: [{ Label: text, LanguageCode: 1033 }] });
const ok = (answer) => assert.equal(answer.status, 204, answer.text);
const answer = (reply) => [reply.status, reply.json?.error?.code, reply.json?.error?.message];
const keyRefusal = (type) => [
  400,
  '0x80060888',
  `The key in the request URI is not valid for resource 'Microsoft.Dynamics.CRM.${type}'. Ensure that the names and number of key properties match the declared or alternate key properties for the resource 'Microsoft.Dynamics.CRM.${type}'.`,
];
const METADATA_ID_REFUSAL = [
  400,
  '0x80044183',
  'Property MetadataId of type System.Nullable`1[System.Guid] cannot be compared with a condition value of type System.String',
];

// Two tables, a 1:N between them and a global choice, all with lower-case names.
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
      Attributes: [
        {
          '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
          SchemaName: 'new_name',
          DisplayName: label('Name'),
          RequiredLevel: { Value: 'None' },
          MaxLength: 50,
          FormatName: { Value: 'Text' },
          IsPrimaryName: true,
        },
      ],
    });
  ok(await table('new_shelf'));
  ok(await table('new_book'));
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

// @test-kind observation: live cov11-operations 1797705449828 r11-key-value-case-table (.upper, .mixed, .schema), r11-key-value-case-column (.upper, .mixed, .schema with and without the cast, .table-upper) and r11-key-value-case-global-choice-and-relationship (componentstate .upper/.mixed/.pascal, probe-children and contact-annotation in RelationshipDefinitions and OneToManyRelationships): a key value in another letter case names nothing, each set answering its own not-found refusal
test('metadata key values are matched in their exact case', async (t) => {
  const send = await start(t);
  const table = "EntityDefinitions(LogicalName='new_shelf')";
  assert.equal((await send('GET', `${table}?$select=LogicalName`)).status, 200);
  assert.deepEqual(answer(await send('GET', "EntityDefinitions(LogicalName='New_Shelf')?$select=LogicalName")), [
    404,
    '0x80060888',
    "EntityMetadata With Id = LogicalName='New_Shelf' does not exist.",
  ]);
  assert.deepEqual(
    answer(await send('GET', "EntityDefinitions(LogicalName='NEW_SHELF')/Attributes(LogicalName='new_name')")),
    [404, '0x80060888', "Entity With Id = LogicalName='NEW_SHELF' does not exist."],
  );
  assert.deepEqual(answer(await send('GET', `${table}/Attributes(LogicalName='NEW_NAME')?$select=LogicalName`)), [
    404,
    '0x80060888',
    "Navigation property Attributes With Id = LogicalName='NEW_NAME' does not exist on Metadata Entity with ID = LogicalName='new_shelf'",
  ]);
  assert.equal((await send('GET', "GlobalOptionSetDefinitions(Name='new_genre')?$select=Name")).status, 200);
  assert.deepEqual(answer(await send('GET', "GlobalOptionSetDefinitions(Name='New_Genre')?$select=Name")), [
    404,
    '0x80040217',
    'Could not find an optionset with name New_Genre and id 00000000-0000-0000-0000-000000000000.',
  ]);
  assert.equal((await send('GET', "RelationshipDefinitions(SchemaName='new_shelf_books')")).status, 200);
  assert.deepEqual(answer(await send('GET', "RelationshipDefinitions(SchemaName='NEW_SHELF_BOOKS')")), [
    404,
    '0x80060888',
    "RelationshipMetadataBase With Id = SchemaName='NEW_SHELF_BOOKS' does not exist.",
  ]);
  assert.deepEqual(answer(await send('GET', `${table}/OneToManyRelationships(SchemaName='New_Shelf_Books')`)), [
    404,
    '0x80060888',
    "Navigation property OneToManyRelationships With Id = SchemaName='New_Shelf_Books' does not exist on Metadata Entity with ID = LogicalName='new_shelf'",
  ]);
});

// @test-kind observation: live cov11-operations 1797705449828 r11-key-name-case-and-foreign-key-names (.lower-name, .upper-name, .schema-key, .logicalname-key, .metadataid-key, .id on tables, columns, componentstate and probe-children): a key name is spelled exactly and belongs to its set; MetadataId= is compared as a string except on global choices, where it is read as a name; the bare id still reads
test('metadata key names are spelled exactly and belong to their set', async (t) => {
  const send = await start(t);
  const table = "EntityDefinitions(LogicalName='new_shelf')";
  const id = (await send('GET', `${table}?$select=MetadataId`)).json.MetadataId;
  assert.deepEqual(
    answer(await send('GET', "EntityDefinitions(logicalname='new_shelf')")),
    keyRefusal('EntityMetadata'),
  );
  assert.deepEqual(
    answer(await send('GET', "EntityDefinitions(LOGICALNAME='new_shelf')")),
    keyRefusal('EntityMetadata'),
  );
  assert.deepEqual(answer(await send('GET', `EntityDefinitions(MetadataId=${id})`)), METADATA_ID_REFUSAL);
  assert.equal((await send('GET', `EntityDefinitions(${id})?$select=LogicalName`)).status, 200);
  for (const key of ["logicalname='new_name'", "SchemaName='new_name'"])
    assert.deepEqual(answer(await send('GET', `${table}/Attributes(${key})`)), keyRefusal('AttributeMetadata'));
  const columnId = (await send('GET', `${table}/Attributes(LogicalName='new_name')?$select=MetadataId`)).json
    .MetadataId;
  assert.deepEqual(answer(await send('GET', `${table}/Attributes(MetadataId=${columnId})`)), METADATA_ID_REFUSAL);
  for (const key of ["name='new_genre'", "LogicalName='new_genre'"])
    assert.deepEqual(
      answer(await send('GET', `GlobalOptionSetDefinitions(${key})`)),
      keyRefusal('OptionSetMetadataBase'),
    );
  const choiceId = (await send('GET', "GlobalOptionSetDefinitions(Name='new_genre')?$select=MetadataId")).json
    .MetadataId;
  assert.deepEqual(answer(await send('GET', `GlobalOptionSetDefinitions(MetadataId=${choiceId})`)), [
    404,
    '0x80040217',
    `Could not find an optionset with name ${choiceId} and id 00000000-0000-0000-0000-000000000000.`,
  ]);
  for (const key of ["schemaname='new_shelf_books'", "LogicalName='new_shelf_books'"]) {
    assert.deepEqual(
      answer(await send('GET', `RelationshipDefinitions(${key})`)),
      keyRefusal('RelationshipMetadataBase'),
    );
    assert.deepEqual(
      answer(await send('GET', `${table}/OneToManyRelationships(${key})`)),
      keyRefusal('OneToManyRelationshipMetadata'),
    );
  }
  const relationshipId = (await send('GET', "RelationshipDefinitions(SchemaName='new_shelf_books')")).json.MetadataId;
  assert.deepEqual(
    answer(await send('GET', `RelationshipDefinitions(MetadataId=${relationshipId})`)),
    METADATA_ID_REFUSAL,
  );
  assert.equal((await send('GET', `${table}/OneToManyRelationships(${relationshipId})`)).status, 200);
});

// @test-kind observation: live cov11b-operations 1797708784469 r11-key-value-case-global-choice-and-relationship (contact-account and probe-owner .ManyToOneRelationships.native, probe-owner .definitions.native) and r11-key-name-case-and-foreign-key-names (.ManyToOneRelationships.id/.id-upper, probe-owner .definitions.id/.id-upper): a keyed many-to-one member is never found, though the listing has it, while RelationshipDefinitions names it, a custom table's platform lookup too, by SchemaName and by its id in either case
test('a keyed many-to-one member is not found; RelationshipDefinitions names it, platform lookups included', async (t) => {
  const send = await start(t);
  const book = "EntityDefinitions(LogicalName='new_book')";
  const listed = (await send('GET', `${book}/ManyToOneRelationships?$select=SchemaName,MetadataId`)).json.value;
  const names = listed.map((item) => item.SchemaName);
  assert.ok(names.includes('new_shelf_books') && names.includes('lk_new_book_createdby'), names.join());
  for (const { SchemaName, MetadataId } of listed.filter((item) =>
    /^(?:new_shelf_books|lk_new_book_createdby)$/.test(item.SchemaName),
  )) {
    for (const key of [`SchemaName='${SchemaName}'`, MetadataId, MetadataId.toUpperCase()]) {
      const reply = await send('GET', `${book}/ManyToOneRelationships(${key})?$select=SchemaName`);
      assert.deepEqual(answer(reply), [
        404,
        '0x80060888',
        `Navigation property ManyToOneRelationships With Id = ${key} does not exist on Metadata Entity with ID = LogicalName='new_book'`,
      ]);
      const named = await send('GET', `RelationshipDefinitions(${key})?$select=SchemaName`);
      assert.deepEqual([named.status, named.json.SchemaName], [200, SchemaName]);
    }
  }
});
