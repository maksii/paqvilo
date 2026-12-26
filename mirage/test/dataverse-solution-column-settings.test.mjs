// The column and table settings a solution carries: from one organization's export into another one, and from an archive
// with the member shapes a Dataverse export has. Every schema is invented.
// @test-kind contract: what Mirage's own export writes, its import reads back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { zipOf } from '../lib/zip-writer.mjs';
import { entityXml } from './support/solution-web-api.mjs';
import { soapSession } from './support/soap-session.mjs';

const label = (text) => ({ LocalizedLabels: [{ Label: text, LanguageCode: 1033 }] });
const post = (session, route, body, headers) => session.call(route, { method: 'POST', body, headers });
const importing = (file, settings = {}) => ({
  CustomizationFile: file,
  OverwriteUnmanagedCustomizations: false,
  PublishWorkflows: true,
  ImportJobId: crypto.randomUUID(),
  ...settings,
});
const attribute = async (session, name, type) =>
  (
    await session.call(
      `EntityDefinitions(LogicalName='con_order')/Attributes(LogicalName='${name}')${type ? `/Microsoft.Dynamics.CRM.${type}AttributeMetadata?$expand=OptionSet` : ''}`,
    )
  ).body;
const upload = (session, id, column, size) =>
  session.request(`con_orders(${id})/${column}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': 'note.txt' },
    body: Buffer.alloc(size, 'a'),
  });

/** An archive of the table con_order as an export states it: attributes [[name, type, innerXml]], and customizations.xml's rest. */
function archive(attributes, { rest = '', managed = 0 } = {}) {
  const entity = entityXml({
    table: 'con_order',
    set: 'con_orders',
    name: 'con_name',
    attributes: [['con_name', 'nvarchar', '<MaxLength>100</MaxLength>'], ...attributes],
  });
  const file = (name, text) => ({ name, data: Buffer.from(text) });
  return zipOf([
    file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'),
    file(
      'solution.xml',
      '<ImportExportXml><SolutionManifest><UniqueName>orders</UniqueName><Version>1.0.0.0</Version>' +
        `<Managed>${managed}</Managed><Publisher><UniqueName>contoso</UniqueName><CustomizationPrefix>con</CustomizationPrefix>` +
        '<CustomizationOptionValuePrefix>12345</CustomizationOptionValuePrefix></Publisher><RootComponents>' +
        '<RootComponent type="1" schemaName="con_order" behavior="0"/></RootComponents></SolutionManifest></ImportExportXml>',
    ),
    file('customizations.xml', `<ImportExportXml><Entities>${entity}</Entities>${rest}</ImportExportXml>`),
  ]).toString('base64');
}
// The size limit of a file or image is exported as MaxValue; an image also states how it is stored.
const DOCUMENT = ['con_doc', 'file', '<MaxValue>1</MaxValue>'];
const PICTURE = [
  'con_picture',
  'image',
  '<DisplayMask>DenormalizedChild|PrimaryImage|ValidForForm|ValidForGrid</DisplayMask><Format>jpeg</Format>' +
    '<MaxLength>9437328</MaxLength><MaxValue>10240</MaxValue>',
];
const FULL_IMAGES =
  '<AttributeImageConfigs><AttributeImageConfig><attributelogicalname>con_picture</attributelogicalname>' +
  '<parententitylogicalname>con_order</parententitylogicalname><canstorefullimage>1</canstorefullimage>' +
  '</AttributeImageConfig></AttributeImageConfigs>';

test('a solution with file and image columns imports, and their size limits apply', async (t) => {
  const session = await soapSession();
  t.after(() => session.close());
  const file = archive([DOCUMENT, PICTURE], { rest: FULL_IMAGES });
  const imported = await post(session, 'ImportSolution', importing(file));
  assert.equal(imported.status, 204, JSON.stringify(imported.body));
  const id = await session.create({ con_name: 'a' }, 'con_orders', 'con_orderid');
  assert.equal((await upload(session, id, 'con_doc', 1024)).status, 204);
  assert.equal((await upload(session, id, 'con_doc', 1025)).status, 400);
  assert.equal((await attribute(session, 'con_doc')).MaxSizeInKB, 1);
  const picture = await attribute(session, 'con_picture');
  assert.deepEqual([picture.MaxSizeInKB, picture.CanStoreFullImage, picture.IsPrimaryImage], [10240, true, true]);
  // The same archive again, replacing the columns, and one that brings a file column to the table that is there.
  const again = await post(session, 'ImportSolution', importing(file, { OverwriteUnmanagedCustomizations: true }));
  assert.equal(again.status, 204, JSON.stringify(again.body));
  const wider = archive([DOCUMENT, PICTURE, ['con_contract', 'file', '<MaxValue>0</MaxValue>']]);
  const second = await post(session, 'ImportSolutionAsync', importing(wider));
  assert.equal(second.status, 200, JSON.stringify(second.body));
  await until(async () => (await attribute(session, 'con_contract')).MaxSizeInKB === 32768);
});

async function until(ready) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail('The import did not finish.');
}

test('an export and its import keep the settings of a table and its columns', async (t) => {
  const source = await soapSession();
  t.after(() => source.close());
  const target = await soapSession();
  t.after(() => target.close());
  const named = { 'mscrm.solutionuniquename': 'contoso' };
  const send = async (route, body, headers = named) => {
    const answer = await post(source, route, body, headers);
    assert.equal(answer.status, 204, `${route} ${body.SchemaName ?? ''} ${JSON.stringify(answer.body)}`);
  };
  await send(
    'publishers',
    {
      uniquename: 'contoso',
      friendlyname: 'Contoso',
      customizationprefix: 'con',
      customizationoptionvalueprefix: 12345,
    },
    {},
  );
  const { publisherid } = (await source.call("publishers?$filter=uniquename eq 'contoso'")).body.value[0];
  await send(
    'solutions',
    {
      uniquename: 'contoso',
      friendlyname: 'Contoso',
      version: '1.0.0.0',
      'publisherid@odata.bind': `/publishers(${publisherid})`,
    },
    {},
  );
  await send('EntityDefinitions', {
    '@odata.type': 'Microsoft.Dynamics.CRM.EntityMetadata',
    SchemaName: 'con_Order',
    DisplayName: label('Order'),
    DisplayCollectionName: label('Orders'),
    Description: label('What a customer ordered'),
    OwnershipType: 'UserOwned',
    HasNotes: false,
    HasActivities: false,
    IsActivity: false,
    Attributes: [
      {
        '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
        SchemaName: 'con_Name',
        IsPrimaryName: true,
        MaxLength: 100,
        FormatName: { Value: 'Text' },
        DisplayName: label('Name'),
      },
    ],
  });
  const column = (type, SchemaName, settings) =>
    send("EntityDefinitions(LogicalName='con_order')/Attributes", {
      '@odata.type': `Microsoft.Dynamics.CRM.${type}AttributeMetadata`,
      SchemaName,
      DisplayName: label(SchemaName),
      RequiredLevel: { Value: 'None' },
      ...settings,
    });
  const option = (Value, text, settings) => ({ Value, Label: label(text), ...settings });
  await column('String', 'con_Number', {
    MaxLength: 100,
    FormatName: { Value: 'Text' },
    AutoNumberFormat: 'ORD-{SEQNUM:5}',
  });
  await column('Boolean', 'con_Paid', {
    DefaultValue: true,
    OptionSet: { TrueOption: option(1, 'Paid'), FalseOption: option(0, 'Open') },
  });
  await column('Picklist', 'con_Size', {
    DefaultFormValue: 2,
    OptionSet: {
      Options: [option(1, 'Small', { Color: '#ff0000', Description: label('Up to ten') }), option(2, 'Large')],
    },
  });
  await column('String', 'con_Secret', {
    MaxLength: 100,
    FormatName: { Value: 'Text' },
    IsSecured: true,
    IsAuditEnabled: { Value: false },
    IsValidForAdvancedFind: { Value: false },
  });
  await column('Money', 'con_Cost', { Precision: 4, PrecisionSource: 2 });
  await column('File', 'con_Doc', { MaxSizeInKB: 1 });
  await column('Image', 'con_Picture', { MaxSizeInKB: 1024, CanStoreFullImage: true });
  await send('RelationshipDefinitions', {
    '@odata.type': 'Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata',
    SchemaName: 'con_account_order',
    ReferencedEntity: 'account',
    ReferencingEntity: 'con_order',
    ReferencedAttribute: 'accountid',
    Lookup: {
      '@odata.type': 'Microsoft.Dynamics.CRM.LookupAttributeMetadata',
      SchemaName: 'con_AccountId',
      DisplayName: label('Customer'),
      Description: label('Who ordered it'),
      RequiredLevel: { Value: 'ApplicationRequired' },
    },
  });
  // A size changed after the column was made is the one the export states.
  const file = await attribute(source, 'con_doc');
  const resized = await source.call("EntityDefinitions(LogicalName='con_order')/Attributes(LogicalName='con_doc')", {
    method: 'PUT',
    body: {
      '@odata.type': 'Microsoft.Dynamics.CRM.FileAttributeMetadata',
      SchemaName: file.SchemaName,
      MaxSizeInKB: 2,
    },
  });
  assert.equal(resized.status, 204);
  const exported = await post(source, 'ExportSolution', { SolutionName: 'contoso', Managed: false });
  const imported = await post(target, 'ImportSolution', importing(exported.body.ExportSolutionFile));
  assert.equal(imported.status, 204, JSON.stringify(imported.body));

  const texts = (block) => (block?.LocalizedLabels ?? []).map(({ Label }) => Label);
  const table = (await target.call("EntityDefinitions(LogicalName='con_order')")).body;
  assert.deepEqual(texts(table.Description), ['What a customer ordered']);
  // New rows get the number and the default.
  const row = await post(target, 'con_orders', { con_name: 'a' }, { prefer: 'return=representation' });
  assert.match(row.body.con_number, /^ORD-\d{5}$/);
  assert.equal(row.body.con_paid, true);
  const size = await attribute(target, 'con_size', 'Picklist');
  assert.equal(size.DefaultFormValue, 2);
  assert.deepEqual(
    size.OptionSet.Options.map(({ Value, Color, Description }) => [Value, Color, texts(Description)]),
    [
      [1, '#ff0000', ['Up to ten']],
      [2, null, []],
    ],
  );
  const secret = await attribute(target, 'con_secret');
  assert.deepEqual(
    [secret.IsSecured, secret.IsAuditEnabled.Value, secret.IsValidForAdvancedFind.Value, secret.IsValidForForm],
    [true, false, false, true],
  );
  const customer = await attribute(target, 'con_accountid');
  assert.deepEqual(
    [customer.SchemaName, texts(customer.DisplayName), texts(customer.Description), customer.RequiredLevel.Value],
    ['con_AccountId', ['Customer'], ['Who ordered it'], 'ApplicationRequired'],
  );
  // The digits of an amount come from its currency, not from the column.
  assert.equal((await attribute(target, 'con_cost')).PrecisionSource, 2);
  assert.equal((await attribute(target, 'con_picture')).CanStoreFullImage, true);
  assert.equal((await upload(target, row.body.con_orderid, 'con_doc', 2048)).status, 204);
  assert.equal((await upload(target, row.body.con_orderid, 'con_doc', 2049)).status, 400);
});

// @test-kind security: an archive that does not state IsSecured must not open a column that is secured here
test('an import that replaces a secured column keeps it secured unless its solution says otherwise', async (t) => {
  const session = await soapSession();
  t.after(() => session.close());
  const text = (inner = '') => [['con_secret', 'nvarchar', `<MaxLength>100</MaxLength>${inner}`]];
  const apply = async (file) => {
    const answer = await post(session, 'ImportSolution', importing(file, { OverwriteUnmanagedCustomizations: true }));
    assert.equal(answer.status, 204, JSON.stringify(answer.body));
    return (await attribute(session, 'con_secret')).IsSecured;
  };
  assert.equal(await apply(archive(text('<IsSecured>1</IsSecured>'))), true);
  assert.equal(await apply(archive(text())), true);
  assert.equal(await apply(archive(text('<IsSecured>0</IsSecured>'))), false);
});
