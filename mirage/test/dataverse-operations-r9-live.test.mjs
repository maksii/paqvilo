// @test-kind observation: file and image column PUTs and relationship bodies checked against the private live run dec18 cov9-operations 1797672111399 (step ids cited per test); invented schema, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000f9';
const SECRET = 'PAQVILO_OPERATIONS_R9_LIVE_TEST_SECRET';
// An 8x8 greyscale gradient PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAJUlEQVR4nGNgwAUEcAAGBRyAwQAHYHDAARgCcACGBByAoQAHAABCXioBC9QoxgAAAABJRU5ErkJggg==',
  'base64',
);

async function start(t) {
  const session = await signedInDataverse(t, { app: APP, secret: SECRET, state: emptyState() });
  const upload = async (path, bytes, name) => {
    const response = await fetch(`${session.api.origin}/api/data/v9.2/${path}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${session.token}`,
        'content-type': 'application/octet-stream',
        'x-ms-file-name': name,
      },
      body: bytes,
    });
    return { status: response.status, text: await response.text() };
  };
  return { send: jsonRequests(session), upload };
}

const label = (text) => ({ LocalizedLabels: [{ Label: text, LanguageCode: 1033 }] });
const column = (type, schema, extra = {}) => ({
  '@odata.type': `Microsoft.Dynamics.CRM.${type}AttributeMetadata`,
  SchemaName: schema,
  DisplayName: label(schema),
  RequiredLevel: { Value: 'None' },
  ...extra,
});
const ok = (answer) => assert.equal(answer.status, 204, answer.text);
const refusal = (answer, code, message) => {
  assert.equal(answer.status, 400, answer.text);
  assert.deepEqual([answer.json?.error?.code, answer.json?.error?.message], [code, message]);
};
async function definedTable(send, schema) {
  ok(
    await send('POST', 'EntityDefinitions', {
      '@odata.type': 'Microsoft.Dynamics.CRM.EntityMetadata',
      SchemaName: schema,
      DisplayName: label(schema),
      DisplayCollectionName: label(`${schema}s`),
      OwnershipType: 'UserOwned',
      HasNotes: false,
      HasActivities: false,
      IsActivity: false,
      Attributes: [column('String', 'new_name', { MaxLength: 50, FormatName: { Value: 'Text' }, IsPrimaryName: true })],
    }),
  );
  return `EntityDefinitions(LogicalName='${schema.toLowerCase()}')`;
}
const attribute = (table, name, cast) => `${table}/Attributes(LogicalName='${name}')/Microsoft.Dynamics.CRM.${cast}`;

// @test-kind observation: live cov9-operations 1797672111399 r9-file-column-put-max-size (.documented-maximum, .over-maximum, .zero, .negative and their .read steps, .text-column): a file column keeps 0 to 10485760 KB and refuses a size outside with 0x80090009, the stored size unchanged; a text column does not define MaxSizeInKB
test('a file column PUT keeps a MaxSizeInKB from 0 to 10485760 and refuses one outside', async (t) => {
  const { send } = await start(t);
  const table = await definedTable(send, 'new_Doc');
  ok(await send('POST', `${table}/Attributes`, column('File', 'new_file', { MaxSizeInKB: 1 })));
  const path = attribute(table, 'new_file', 'FileAttributeMetadata');
  const size = async () => (await send('GET', `${path}?$select=MaxSizeInKB`)).json.MaxSizeInKB;
  const put = (MaxSizeInKB) =>
    send('PUT', `${table}/Attributes(LogicalName='new_file')`, column('File', 'new_file', { MaxSizeInKB }));
  const tooLarge = 'Invalid size for file type attribute. Valid size should be between [0-10485760] KB';
  ok(await put(10485760));
  assert.equal(await size(), 10485760);
  refusal(await put(10485761), '0x80090009', tooLarge);
  assert.equal(await size(), 10485760);
  ok(await put(0));
  assert.equal(await size(), 0);
  refusal(await put(-1), '0x80090009', tooLarge);
  assert.equal(await size(), 0);
  const text = await send(
    'PUT',
    `${table}/Attributes(LogicalName='new_name')`,
    column('String', 'new_name', { MaxLength: 50, FormatName: { Value: 'Text' }, MaxSizeInKB: 4 }),
  );
  assert.equal(text.status, 400, text.text);
  assert.equal(text.json.error.code, '0x80048d19');
  assert.match(
    text.json.error.message,
    /The property 'MaxSizeInKB' does not exist on type 'Microsoft\.Dynamics\.CRM\.StringAttributeMetadata'/,
  );
});

// @test-kind observation: live cov9-operations 1797672111399 r9-image-column-put-primary-full-and-size (.create.read.*, .after.*, .primary-false and its .read and .table steps, .size-maximum, .size-over and .size-over.read): an image column created or PUT with IsPrimaryImage true takes the primary image from the other, false on the primary is refused with 0x80040216, and the size range is 1 to 30720 KB (0x8009000e names the table by its MetadataId)
test('an image column takes the primary image, keeps it against false and holds MaxSizeInKB to 1-30720', async (t) => {
  const { send } = await start(t);
  const table = await definedTable(send, 'new_Pic');
  const image = (schema, extra) => column('Image', schema, { CanStoreFullImage: false, MaxSizeInKB: 10, ...extra });
  ok(await send('POST', `${table}/Attributes`, image('new_one', { IsPrimaryImage: true })));
  ok(await send('POST', `${table}/Attributes`, image('new_two', { IsPrimaryImage: true })));
  ok(await send('POST', `${table}/Attributes`, image('new_three', { IsPrimaryImage: false })));
  const primary = async (name) =>
    (await send('GET', `${attribute(table, name, 'ImageAttributeMetadata')}?$select=IsPrimaryImage`)).json
      .IsPrimaryImage;
  const tableImage = async () => (await send('GET', `${table}?$select=PrimaryImageAttribute,MetadataId`)).json;
  assert.deepEqual(
    [await primary('new_one'), await primary('new_two'), await primary('new_three')],
    [false, true, false],
  );
  assert.equal((await tableImage()).PrimaryImageAttribute, 'new_two');
  const put = (name, extra) => send('PUT', `${table}/Attributes(LogicalName='${name}')`, image(name, extra));
  ok(await put('new_two', { IsPrimaryImage: true }));
  refusal(
    await put('new_two', { IsPrimaryImage: false }),
    '0x80040216',
    "Cannot set IsPrimaryImage to false for Primary Image attribute 'new_two' of entity 'new_pic'. Please first select another Primary Image",
  );
  assert.equal(await primary('new_two'), true);
  ok(await put('new_three', { IsPrimaryImage: false, MaxSizeInKB: 30720 }));
  refusal(
    await put('new_three', { IsPrimaryImage: false, MaxSizeInKB: 30721 }),
    '0x8009000e',
    `Invalid MaxSizeInKB for image attribute  of entity ${(await tableImage()).MetadataId}. Valid size should be between [1 - 30720] KB`,
  );
  const size = await send('GET', `${attribute(table, 'new_three', 'ImageAttributeMetadata')}?$select=MaxSizeInKB`);
  assert.equal(size.json.MaxSizeInKB, 30720);
});

// @test-kind observation: live cov9-operations 1797672111399 r9-image-column-put-primary-full-and-size (.full-on, .upload, .upload.full, .full-off, .full-off.full): an image stored while the column keeps full images is still read at size=full after CanStoreFullImage is turned off
test('a full image stored while the column kept full images is read after the column stops', async (t) => {
  const { send, upload } = await start(t);
  const table = await definedTable(send, 'new_Pic');
  const image = (CanStoreFullImage) =>
    column('Image', 'new_pic1', { IsPrimaryImage: false, MaxSizeInKB: 10, CanStoreFullImage });
  // The table's first image column is its primary image (cov10 r10-column-put-full-retrieved-definition.pic.typed.read);
  // cov9 toggled full images on a column that is not primary (pqwp_img3).
  ok(await send('POST', `${table}/Attributes`, column('Image', 'new_pic0', { MaxSizeInKB: 10 })));
  ok(await send('POST', `${table}/Attributes`, image(false)));
  ok(await send('PUT', `${table}/Attributes(LogicalName='new_pic1')`, image(true)));

  const row = (await send('POST', 'new_pics?$select=new_name', { new_name: 'a' }, { Prefer: 'return=representation' }))
    .json;
  const path = `new_pics(${row.new_picid})/new_pic1`;
  ok(await upload(path, PNG, 'tiny.png'));
  const full = async () => {
    const answer = await send('GET', `${path}/$value?size=full`);
    return [answer.status, answer.status === 200 ? answer.text.length > 0 : null];
  };
  assert.deepEqual(await full(), [200, true]);
  ok(await send('PUT', `${table}/Attributes(LogicalName='new_pic1')`, image(false)));
  assert.deepEqual(await full(), [200, true]);
});

// @test-kind observation: live cov9-operations 1797672111399 r9-relationship-create-learn-menu-and-navigation-names (.read, .named.read, .many.read, .many.named.read): a lookup's navigation keeps its SchemaName case, the menu labels of a created relationship carry ids, a many-to-many keeps the menus its body names (customizable), and a cast read of a missing relationship names the cast type
test('created relationships keep the lookup navigation case and the menus their bodies name', async (t) => {
  const { send } = await start(t);
  await definedTable(send, 'new_Parent');
  await definedTable(send, 'new_Child');
  const menu = (Behavior, text) => ({ Behavior, Group: 'Details', Label: label(text), Order: 10000 });
  ok(
    await send('POST', 'RelationshipDefinitions', {
      '@odata.type': 'Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata',
      SchemaName: 'new_parent_child',
      ReferencedEntity: 'new_parent',
      ReferencingEntity: 'new_child',
      ReferencedAttribute: 'new_parentid',
      AssociatedMenuConfiguration: menu('UseCollectionName', 'Children'),
      Lookup: {
        '@odata.type': 'Microsoft.Dynamics.CRM.LookupAttributeMetadata',
        SchemaName: 'new_ParentRef',
        DisplayName: label('Parent'),
      },
    }),
  );
  const one = (
    await send(
      'GET',
      "RelationshipDefinitions(SchemaName='new_parent_child')/Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata",
    )
  ).json;
  assert.equal(one.ReferencingEntityNavigationPropertyName, 'new_ParentRef');
  const labelOf = (block) => block.Label.LocalizedLabels[0];
  assert.equal(labelOf(one.AssociatedMenuConfiguration).Label, 'Children');
  assert.match(labelOf(one.AssociatedMenuConfiguration).MetadataId, /^[\da-f-]{36}$/);
  const missing = await send(
    'GET',
    "RelationshipDefinitions(SchemaName='new_none')/Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata",
  );
  assert.equal(missing.status, 404, missing.text);
  assert.equal(
    missing.json.error.message,
    "OneToManyRelationshipMetadata With Id = SchemaName='new_none' does not exist.",
  );
  ok(
    await send('POST', 'RelationshipDefinitions', {
      '@odata.type': 'Microsoft.Dynamics.CRM.ManyToManyRelationshipMetadata',
      SchemaName: 'new_parent_child_many',
      IntersectEntityName: 'new_parent_child_many',
      Entity1LogicalName: 'new_parent',
      Entity2LogicalName: 'new_child',
      Entity1AssociatedMenuConfiguration: menu('UseLabel', 'Parent'),
      Entity2AssociatedMenuConfiguration: menu('UseLabel', 'Child'),
    }),
  );
  const many = (
    await send(
      'GET',
      "RelationshipDefinitions(SchemaName='new_parent_child_many')/Microsoft.Dynamics.CRM.ManyToManyRelationshipMetadata",
    )
  ).json;
  const shown = (block) => [block.Behavior, block.Order, block.IsCustomizable, labelOf(block).Label];
  assert.deepEqual(shown(many.Entity1AssociatedMenuConfiguration), ['UseLabel', 10000, true, 'Parent']);
  assert.deepEqual(shown(many.Entity2AssociatedMenuConfiguration), ['UseLabel', 10000, true, 'Child']);
});
