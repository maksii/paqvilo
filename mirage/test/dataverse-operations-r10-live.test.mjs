// @test-kind observation: column definitions created, read whole and PUT back, checked against the private live run dec18 cov10-operations 1797693612364 (step ids cited per test); invented schema, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000fa';
const SECRET = 'PAQVILO_OPERATIONS_R10_LIVE_TEST_SECRET';

async function start(t) {
  const session = await signedInDataverse(t, { app: APP, secret: SECRET, state: emptyState() });
  return { send: jsonRequests(session) };
}

const label = (text) => ({ LocalizedLabels: [{ Label: text, LanguageCode: 1033 }] });
const column = (type, schema, extra = {}) => ({
  '@odata.type': `Microsoft.Dynamics.CRM.${type}AttributeMetadata`,
  SchemaName: schema,
  DisplayName: label(schema),
  RequiredLevel: { Value: 'None' },
  ...extra,
});
const text = (schema, extra = {}) =>
  column('String', schema, { MaxLength: 100, FormatName: { Value: 'Text' }, ...extra });
const ok = (answer) => assert.equal(answer.status, 204, answer.text);
const refusal = (answer, code, message) => {
  assert.equal(answer.status, 400, answer.text);
  assert.deepEqual([answer.json?.error?.code, answer.json?.error?.message], [code, message]);
};
const invalidProperty = (answer, property, type) => {
  assert.equal(answer.status, 400, answer.text);
  assert.equal(answer.json.error.code, '0x80048d19');
  assert.match(answer.json.error.message, new RegExp(`Invalid property '${property}' was found in entity '${type}'`));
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
      Attributes: [text('new_name', { MaxLength: 50, IsPrimaryName: true })],
    }),
  );
  return `EntityDefinitions(LogicalName='${schema.toLowerCase()}')`;
}
const attribute = (table, name, cast) => `${table}/Attributes(LogicalName='${name}')/Microsoft.Dynamics.CRM.${cast}`;

// @test-kind observation: live cov10-operations 1797693612364 r10-column-put-full-retrieved-definition (.text.typed, .*.echo and their reads) and r10-column-put-foreign-type-properties: the whole read PUT back with its @odata.type is taken and moves ModifiedOn; without it the body is read as AttributeMetadata and its first member that type lacks is refused; a typed body is refused for a member its type lacks
test('a column PUT is read against its @odata.type, or AttributeMetadata without one', async (t) => {
  const { send } = await start(t);
  const table = await definedTable(send, 'new_Put');
  ok(await send('POST', `${table}/Attributes`, text('new_text')));
  ok(await send('POST', `${table}/Attributes`, column('Integer', 'new_int', { MinValue: 0, MaxValue: 10 })));
  const path = attribute(table, 'new_text', 'StringAttributeMetadata');
  const read = (await send('GET', path)).json;
  const { '@odata.context': context, ...members } = read;
  const put = (body) =>
    send('PUT', `${table}/Attributes(LogicalName='new_text')`, body, { 'MSCRM.MergeLabels': 'true' });
  ok(
    await put({
      '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
      ...members,
      DisplayName: label('Changed'),
    }),
  );
  const after = (await send('GET', path)).json;
  assert.equal(after.DisplayName.LocalizedLabels[0].Label, 'Changed');
  assert.ok(after.ModifiedOn >= read.ModifiedOn);
  const first = Object.keys(members).find((name) => ['Format', 'FormatName', 'MaxLength', 'ImeMode'].includes(name));
  invalidProperty(
    await put({ '@odata.context': context, ...members }),
    first,
    'Microsoft.Dynamics.CRM.AttributeMetadata',
  );
  invalidProperty(
    await put(text('new_text', { MinValue: 0 })),
    'MinValue',
    'Microsoft.Dynamics.CRM.StringAttributeMetadata',
  );
  invalidProperty(
    await send(
      'PUT',
      `${table}/Attributes(LogicalName='new_int')`,
      column('Integer', 'new_int', { FormatName: { Value: 'Text' } }),
    ),
    'FormatName',
    'Microsoft.Dynamics.CRM.IntegerAttributeMetadata',
  );
});

// @test-kind observation: live cov10-operations 1797693612364 r10-column-put-full-retrieved-definition (.*.typed.read, .table.typed.read, .choice.echo.read) and setup.table.z.read: a created column is stamped (column numbers after the primary name's 34, a file taking two and an image five; created and modified dates; version 1.0; valid for forms and grids; audited; a text column's DatabaseLength twice its MaxLength; a file column's SchemaName as sent), a created table is dated and versioned, a choice PUT that echoes DefaultFormValue null reads -1, and a name that ends in z takes a plain s for its set
test('created columns and tables carry the stamps the service gives them', async (t) => {
  const { send } = await start(t);
  const table = await definedTable(send, 'new_Quiz');
  assert.equal((await send('GET', `${table}?$select=EntitySetName`)).json.EntitySetName, 'new_quizs');
  ok(await send('POST', `${table}/Attributes`, text('new_text')));
  ok(await send('POST', `${table}/Attributes`, column('File', 'new_doc', { MaxSizeInKB: 1024 })));
  ok(await send('POST', `${table}/Attributes`, column('Image', 'new_pic', { MaxSizeInKB: 10 })));
  const options = { IsGlobal: false, OptionSetType: 'Picklist', Options: [{ Value: 100000001, Label: label('One') }] };
  ok(await send('POST', `${table}/Attributes`, column('Picklist', 'new_choice', { OptionSet: options })));
  const read = async (name, cast) => (await send('GET', attribute(table, name, cast))).json;
  const textRead = await read('new_text', 'StringAttributeMetadata');
  const doc = await read('new_doc', 'FileAttributeMetadata');
  const pic = await read('new_pic', 'ImageAttributeMetadata');
  assert.deepEqual([textRead.ColumnNumber, doc.ColumnNumber, pic.ColumnNumber], [35, 37, 42]);
  assert.deepEqual(
    [
      textRead.IntroducedVersion,
      textRead.IsValidForForm,
      textRead.IsValidForGrid,
      textRead.IsAuditEnabled.Value,
      textRead.DatabaseLength,
    ],
    ['1.0', true, true, true, 200],
  );
  assert.match(textRead.CreatedOn, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.equal(textRead.ModifiedOn, textRead.CreatedOn);
  assert.deepEqual(
    [doc.SchemaName, doc.IsAuditEnabled.Value, doc.IsSortableEnabled.CanBeChanged],
    ['new_doc', true, false],
  );
  assert.deepEqual([pic.IsValidForAdvancedFind.CanBeChanged, pic.RequiredLevel.CanBeChanged], [false, false]);
  const tableRead = (await send('GET', `${table}?$select=CreatedOn,ModifiedOn,IntroducedVersion`)).json;
  assert.deepEqual([tableRead.IntroducedVersion, tableRead.ModifiedOn], ['1.0', tableRead.CreatedOn]);
  const choicePut = column('Picklist', 'new_choice', { DefaultFormValue: null });
  ok(await send('PUT', `${table}/Attributes(LogicalName='new_choice')`, choicePut, { 'MSCRM.MergeLabels': 'true' }));
  assert.equal((await read('new_choice', 'PicklistAttributeMetadata')).DefaultFormValue, -1);
});

// @test-kind observation: live cov10-operations 1797693612364 r10-file-image-column-create-size-range (each step and its .read) and r10-column-put-full-retrieved-definition.pic.typed.read: an image column is created with 1 to 30720 KB and a file column with 0 to 10485760 KB, a file column made with 0 reads 32768, a refused column does not exist, and a table's first image column is its primary image even when created with IsPrimaryImage false
test('file and image columns are created within their size ranges, and the first image column is primary', async (t) => {
  const { send } = await start(t);
  const table = await definedTable(send, 'new_Size');
  const create = (type, schema, extra) => send('POST', `${table}/Attributes`, column(type, schema, extra));
  for (const size of [32768, 0])
    refusal(
      await create('Image', 'new_big', { MaxSizeInKB: size }),
      '0x80040216',
      `MaxValue(MaxSizeInKB) for image attribute new_big must be between 1 and 30720. input value: ${size}`,
    );
  for (const size of [10485761, -1])
    refusal(
      await create('File', 'new_bigdoc', { MaxSizeInKB: size }),
      '0x80090009',
      'Invalid size for file type attribute. Valid size should be between [0-10485760] KB',
    );
  assert.equal((await send('GET', attribute(table, 'new_bigdoc', 'FileAttributeMetadata'))).status, 404);
  ok(await create('File', 'new_zerodoc', { MaxSizeInKB: 0 }));
  const zero = await send('GET', `${attribute(table, 'new_zerodoc', 'FileAttributeMetadata')}?$select=MaxSizeInKB`);
  assert.equal(zero.json.MaxSizeInKB, 32768);
  ok(await create('Image', 'new_pic', { MaxSizeInKB: 30720, IsPrimaryImage: false }));
  const pic = await send('GET', `${attribute(table, 'new_pic', 'ImageAttributeMetadata')}?$select=IsPrimaryImage`);
  assert.equal(pic.json.IsPrimaryImage, true);
  assert.equal((await send('GET', `${table}?$select=PrimaryImageAttribute`)).json.PrimaryImageAttribute, 'new_pic');
});

// @test-kind observation: live cov10-operations 1797693612364 r9-relationship-create-learn-menu-and-navigation-names.r10.bind.default and .r10.bind.default-lower: a row binds through the lookup's navigation, named by its SchemaName, and the lower-case lookup name is an undeclared property
test('a lookup binds through its navigation name, not its lower-case column name', async (t) => {
  const { send } = await start(t);
  await definedTable(send, 'new_Parent');
  await definedTable(send, 'new_Child');
  ok(
    await send('POST', 'RelationshipDefinitions', {
      '@odata.type': 'Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata',
      SchemaName: 'new_parent_child',
      ReferencedEntity: 'new_parent',
      ReferencingEntity: 'new_child',
      ReferencedAttribute: 'new_parentid',
      Lookup: {
        '@odata.type': 'Microsoft.Dynamics.CRM.LookupAttributeMetadata',
        SchemaName: 'new_ParentRef',
        DisplayName: label('Parent'),
      },
    }),
  );
  const parent = await send(
    'POST',
    'new_parents?$select=new_name',
    { new_name: 'p' },
    { Prefer: 'return=representation' },
  );
  const link = `/new_parents(${parent.json.new_parentid})`;
  const bound = await send(
    'POST',
    'new_childs?$select=_new_parentref_value',
    { new_name: 'c', 'new_ParentRef@odata.bind': link },
    { Prefer: 'return=representation' },
  );
  assert.equal(bound.json._new_parentref_value, parent.json.new_parentid);
  const lower = await send('POST', 'new_childs', { new_name: 'd', 'new_parentref@odata.bind': link });
  assert.equal(lower.status, 400, lower.text);
  assert.match(
    lower.json.error.message,
    /An undeclared property 'new_parentref' which only has property annotations in the payload/,
  );
});
