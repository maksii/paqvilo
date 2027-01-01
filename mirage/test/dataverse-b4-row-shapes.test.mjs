// @test-kind observation: row shapes and operation answers of the Web API reader over loopback HTTP, checked against live answers recorded 2026-12 (plan, run and step ids cited per test); invented schema and document, not replay cases
// The organization's registered $metadata document decides the columns, their order and the operations a row links; these
// tests register an invented one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { emptyState } from '../lib/data.mjs';
import { validateDataverseMetadataDocument } from '../lib/dataverse-metadata-document.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000b4';
const SECRET = 'PAQVILO_B4_ROW_SHAPES_TEST_SECRET';
const ITEM = '20000000-0000-4000-8000-0000000000b4';
const CHILD = '30000000-0000-4000-8000-0000000000b4';
const NS = 'Microsoft.Dynamics.CRM.';
const FULL = { accept: 'application/json;odata.metadata=full' };
const NONE = { accept: 'application/json;odata.metadata=none' };
// A 1x1 PNG.
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const DOCUMENT =
  '<?xml version="1.0" encoding="utf-8"?><edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">' +
  '<edmx:DataServices><Schema Namespace="Microsoft.Dynamics.CRM">' +
  '<EntityType Name="crmbaseentity" Abstract="true" />' +
  '<EntityType Name="principal" BaseType="Microsoft.Dynamics.CRM.crmbaseentity" Abstract="true"><Key><PropertyRef Name="ownerid" /></Key>' +
  '<Property Name="ownerid" Type="Edm.Guid" /></EntityType>' +
  '<EntityType Name="team" BaseType="Microsoft.Dynamics.CRM.principal"><Property Name="name" Type="Edm.String" />' +
  '<Property Name="x_documentonly" Type="Edm.String" /><Property Name="teamid" Type="Edm.Guid" /></EntityType>' +
  '<EntityType Name="systemuser" BaseType="Microsoft.Dynamics.CRM.principal"><Property Name="fullname" Type="Edm.String" />' +
  '<Property Name="systemuserid" Type="Edm.Guid" /></EntityType>' +
  '<EntityType Name="x_item" BaseType="Microsoft.Dynamics.CRM.crmbaseentity"><Key><PropertyRef Name="x_itemid" /></Key>' +
  '<Property Name="x_rank" Type="Edm.Int32" /><Property Name="_organizationid_value" Type="Edm.Guid" /><Property Name="x_itemid" Type="Edm.Guid" /><Property Name="x_name" Type="Edm.String" />' +
  '<NavigationProperty Name="x_children" Type="Collection(Microsoft.Dynamics.CRM.x_child)" /></EntityType>' +
  '<EntityType Name="x_child" BaseType="Microsoft.Dynamics.CRM.crmbaseentity"><Key><PropertyRef Name="x_childid" /></Key>' +
  '<Property Name="x_name" Type="Edm.String" /><Property Name="_x_parentid_value" Type="Edm.Guid" /><Property Name="x_childid" Type="Edm.Guid" />' +
  '<Property Name="_organizationid_value" Type="Edm.Guid" />' +
  '<NavigationProperty Name="x_parent" Type="Microsoft.Dynamics.CRM.x_item" /></EntityType>' +
  '<Action Name="x_Touch" IsBound="true"><Parameter Name="entity" Type="Microsoft.Dynamics.CRM.x_item" Nullable="false" /></Action>' +
  '<EntityContainer Name="System"><EntitySet Name="x_items" EntityType="Microsoft.Dynamics.CRM.x_item" />' +
  '<EntitySet Name="x_children" EntityType="Microsoft.Dynamics.CRM.x_child" /></EntityContainer></Schema></edmx:DataServices></edmx:Edmx>';

function fixtureState() {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    fields: {
      x_name: { dataverseType: 'nvarchar' },
      x_rank: { dataverseType: 'int' },
      x_flag: { dataverseType: 'bit' },
      x_ratio: { dataverseType: 'double' },
      x_amount: { dataverseType: 'decimal', precision: 2 },
      x_price: { dataverseType: 'money' },
      x_when: { dataverseType: 'datetime' },
      x_day: { dataverseType: 'datetime', format: 'DateOnly', behavior: 'DateOnly' },
      x_pic: { dataverseType: 'image', canStoreFullImage: true },
    },
    relationships: { x_children: { entity: 'x_child', many: true, from: 'x_itemid', to: 'x_parentid' } },
  };
  state.mappings.x_child = {
    logicalName: 'x_child',
    entitySet: 'x_children',
    idColumn: 'x_childid',
    nameColumn: 'x_name',
    fields: { x_name: { dataverseType: 'nvarchar' }, x_parentid: { dataverseType: 'lookup' } },
    relationships: { x_parent: { entity: 'x_item', many: false, from: 'x_parentid', to: 'x_itemid' } },
  };
  state.tables.x_item = [{ x_itemid: ITEM, x_name: 'alpha', x_rank: -42, x_flag: true, x_ratio: 0.1, statecode: 0 }];
  state.tables.x_child = [{ x_childid: CHILD, x_name: 'kid', x_parentid: ITEM }];
  return state;
}

async function start(
  t,
  { document = DOCUMENT, rowPropertyOrders, entityDefinitions, metadataVersion = '1', state = fixtureState() } = {},
) {
  const metadataDocument = document
    ? validateDataverseMetadataDocument({
        version: 1,
        evidence: 'Invented document',
        metadataVersion,
        sha256: createHash('sha256').update(document).digest('hex'),
        document,
        ...(rowPropertyOrders ? { rowPropertyOrders } : {}),
        ...(entityDefinitions ? { entityDefinitions } : {}),
      })
    : null;
  const client = await signedInDataverse(t, { app: APP, secret: SECRET, state, metadataDocument });
  const { api, store } = client;
  const root = `${api.origin}/api/data/v9.2/`;
  const send = jsonRequests(client);
  const get = (path, extra) => send('GET', path, undefined, extra);
  return { api, store, send, get, root };
}

const operations = (row) => Object.entries(row).filter(([key]) => key.startsWith('#'));
const columns = (row) => Object.keys(row).filter((key) => !key.includes('@') && !key.startsWith('#'));

// open28/1797488910596 full.000 (a row read whole), full.017 (the row below an expansion), full.018 (a row reached through
// a navigation), full.003 (a row with named columns); q17w-s7/1797495425042 p.media.33 (whole rows beside an expansion);
// open31/1797491869252 wholeFull.001 ($select=*).
test('a row read whole links its bound operations, titled by their bare name beside or below an expansion', async (t) => {
  const { get, root } = await start(t);
  const target = `${root}x_items(${ITEM})/${NS}x_Touch`;
  const qualified = [[`#${NS}x_Touch`, { title: `${NS}x_Touch`, target }]];
  const bare = [[`#${NS}x_Touch`, { title: 'x_Touch', target }]];

  const whole = await get(`x_items(${ITEM})`, FULL);
  assert.equal(whole.status, 200);
  assert.deepEqual(operations(whole.json), qualified);
  // Reached through a navigation the row is read on its own.
  assert.deepEqual(operations((await get(`x_children(${CHILD})/x_parent`, FULL)).json), qualified);

  const beside = (await get(`x_items(${ITEM})?$expand=x_children`, FULL)).json;
  assert.deepEqual(operations(beside), bare);
  assert.equal(beside.x_children.length, 1);
  assert.deepEqual(operations((await get(`x_items?$expand=x_children`, FULL)).json.value[0]), bare);

  const below = (await get(`x_children(${CHILD})?$expand=x_parent`, FULL)).json;
  assert.deepEqual(operations(below), []);
  assert.deepEqual(operations(below.x_parent), bare);

  // Neither a star nor a column list links an operation; a minimal answer links none at all.
  assert.deepEqual(operations((await get(`x_items(${ITEM})?$select=*`, FULL)).json), []);
  assert.deepEqual(operations((await get(`x_items(${ITEM})?$select=x_name`, FULL)).json), []);
  assert.deepEqual(operations((await get(`x_items(${ITEM})`)).json), []);
});

// open24/1797485455385 owner.022 (a row lists a property where the organization's own rows put it); open28 plain.039 to
// plain.043 (rows written in the order the document declares, base types first).
test('a row is written in the declared order, or in the order the organization reads its rows', async (t) => {
  const declared = await start(t);
  assert.deepEqual(columns((await declared.get(`x_items(${ITEM})?$select=x_name,x_rank`)).json), [
    'x_rank',
    '_organizationid_value',
    'x_itemid',
    'x_name',
  ]);
  assert.deepEqual(columns((await declared.get(`x_children(${CHILD})?$select=x_name,_x_parentid_value`)).json), [
    'x_name',
    '_x_parentid_value',
    'x_childid',
    '_organizationid_value',
  ]);
  const read = await start(t, { rowPropertyOrders: { x_child: ['x_childid', 'x_name'] } });
  assert.deepEqual(columns((await read.get(`x_children(${CHILD})?$select=x_name,_x_parentid_value`)).json), [
    'x_childid',
    'x_name',
    '_x_parentid_value',
    '_organizationid_value',
  ]);
  // Expanded rows follow the same order.
  const expanded = (
    await read.get(`x_items(${ITEM})?$select=x_name&$expand=x_children($select=x_name,_x_parentid_value)`)
  ).json;
  assert.deepEqual(columns(expanded.x_children[0]), ['x_childid', 'x_name', '_x_parentid_value']);
});

// open28/1797488910596 plain.039, plain.040, plain.042, plain.043 and full.040, full.043: a user and a team hold their own
// id as ownerid, first, whatever the columns asked for; open21/1797484588151 nested.002 to nested.005: an expanded user
// read with a star ($select=* and $select=*,fullname, both named modifiedby(*) in the context) does the same.
test('a user or a team holds its own key as ownerid, also when read with a star', async (t) => {
  const { get, send } = await start(t);
  const [team] = (await get('teams?$select=name&$top=1')).json.value;
  assert.deepEqual(Object.keys(team), ['@odata.etag', 'ownerid', 'name', 'teamid']);
  assert.equal(team.ownerid, team.teamid);
  const [starred] = (await get('teams?$select=*&$top=1')).json.value;
  assert.equal(Object.keys(starred)[1], 'ownerid');
  assert.equal(starred.ownerid, starred.teamid);
  const typed = (await get('teams?$select=name&$top=1', FULL)).json.value[0];
  assert.equal(typed['ownerid@odata.type'], '#Guid');

  const created = await send('POST', 'x_items', { x_name: 'made' });
  assert.equal(created.status, 204);
  const id = /\(([^)]+)\)$/.exec(created.headers.get('odata-entityid'))[1];
  for (const select of ['*', '*,fullname']) {
    const answer = await get(`x_items(${id})?$select=x_name&$expand=createdby($select=${select})`);
    assert.equal(answer.status, 200);
    assert.match(answer.json['@odata.context'], /#x_items\(x_name,createdby\(\*\)\)\/\$entity$/);
    const user = answer.json.createdby;
    assert.equal(Object.keys(user)[1], 'ownerid');
    assert.equal(user.ownerid, user.systemuserid);
    assert.equal(user.fullname, 'Invented client');
  }
});

// open28/1797488910596 plain.043 and full.043: a team read whole has the columns the organization's document declares.
test('a standard table answers the columns the organization document declares and no others', async (t) => {
  const { get } = await start(t);
  for (const path of ['teams?$top=1', 'teams?$select=*&$top=1']) {
    const [team] = (await get(path)).json.value;
    assert.equal(team.x_documentonly, null, path);
    for (const name of ['description', 'teamtype', 'membershiptype', 'emailaddress'])
      assert.equal(Object.hasOwn(team, name), false, `${path} ${name}`);
  }
  // Without a registered document the table keeps Mirage's own catalogue.
  const plain = await start(t, { document: null });
  const [team] = (await plain.get('teams?$top=1')).json.value;
  assert.equal(Object.hasOwn(team, 'x_documentonly'), false);
  assert.equal(Object.hasOwn(team, 'teamtype'), true);
});

// open27/1797488263388 fullForm.000 to fullForm.038: a single value read under full metadata states the type JSON cannot
// tell (Guid, Int64, Decimal for decimal and money, DateTimeOffset, Date, Binary) and no type for text, whole numbers,
// choices, booleans and doubles.
test('a single value under full metadata is typed where JSON does not tell its type', async (t) => {
  const { send, get } = await start(t);
  const written = await send('PATCH', `x_items(${ITEM})`, {
    x_amount: 12.5,
    x_price: 987.25,
    x_when: '2026-03-04T05:06:07Z',
    x_day: '2026-03-04',
  });
  assert.equal(written.status, 204, written.text);
  const value = async (name) => {
    const answer = await get(`x_items(${ITEM})/${name}`, FULL);
    assert.equal(answer.status, 200, `${name}: ${answer.text}`);
    assert.equal(answer.headers.get('content-type'), 'application/json; odata.metadata=full');
    const { '@odata.context': context, ...rest } = answer.json;
    assert.match(context, new RegExp(`#x_items\\(${ITEM}\\)/${name}$`));
    return { rest, text: answer.text };
  };
  assert.deepEqual((await value('x_itemid')).rest, { '@odata.type': '#Guid', value: ITEM });
  assert.equal((await value('versionnumber')).rest['@odata.type'], '#Int64');
  assert.match((await value('x_amount')).text, /"@odata\.type":"#Decimal","value":12\.5000000000\}$/);
  assert.match((await value('x_price')).text, /"@odata\.type":"#Decimal","value":987\.2500000000\}$/);
  assert.deepEqual((await value('x_when')).rest, { '@odata.type': '#DateTimeOffset', value: '2026-03-04T05:06:07Z' });
  assert.deepEqual((await value('x_day')).rest, { '@odata.type': '#Date', value: '2026-03-04' });
  assert.deepEqual((await value('x_name')).rest, { value: 'alpha' });
  assert.deepEqual((await value('x_rank')).rest, { value: -42 });
  assert.deepEqual((await value('x_flag')).rest, { value: true });
  assert.deepEqual((await value('x_ratio')).rest, { value: 0.1 });
  assert.deepEqual((await value('statecode')).rest, { value: 0 });
});

// open28/1797488910596 full.048 (WhoAmI: each id typed #Guid after the response type) and full.049 (RetrieveVersion: a
// string needs no type).
test('an operation answers its response type, each value with the type it is declared with', async (t) => {
  const { get } = await start(t);
  const who = await get('WhoAmI', FULL);
  assert.equal(who.status, 200);
  assert.deepEqual(Object.keys(who.json), [
    '@odata.context',
    '@odata.type',
    'BusinessUnitId@odata.type',
    'BusinessUnitId',
    'UserId@odata.type',
    'UserId',
    'OrganizationId@odata.type',
    'OrganizationId',
  ]);
  assert.equal(who.json['@odata.type'], `#${NS}WhoAmIResponse`);
  for (const name of ['BusinessUnitId', 'UserId', 'OrganizationId'])
    assert.equal(who.json[`${name}@odata.type`], '#Guid');
  const version = (await get('RetrieveVersion()', FULL)).json;
  assert.deepEqual(Object.keys(version), ['@odata.context', '@odata.type', 'Version']);
  // A minimal answer names neither.
  const minimal = (await get('WhoAmI')).json;
  assert.deepEqual(Object.keys(minimal), ['@odata.context', 'BusinessUnitId', 'UserId', 'OrganizationId']);
});

// open28/1797488910596 none.051: without a context to resolve them against, the service document writes each set's whole
// address; the minimal form keeps the context and relative addresses.
test('the service document without metadata writes each entity set with its whole address', async (t) => {
  const { get, root } = await start(t);
  const none = await get('', NONE);
  assert.equal(none.status, 200);
  assert.equal(none.headers.get('content-type'), 'application/json; odata.metadata=none');
  assert.equal(none.json['@odata.context'], undefined);
  const items = none.json.value.find((set) => set.name === 'x_items');
  assert.deepEqual(items, { name: 'x_items', kind: 'EntitySet', url: `${root}x_items` });
  assert.ok(none.json.value.every((set) => set.url === root + set.name));
  const minimal = await get('');
  assert.equal(minimal.json['@odata.context'], `${root}$metadata`);
  assert.deepEqual(
    minimal.json.value.find((set) => set.name === 'x_items'),
    { name: 'x_items', kind: 'EntitySet', url: 'x_items' },
  );
});

// open33/1797495006519 item.000 to item.004, itemFull.000 to itemFull.004, itemNone.000 to itemNone.004: a managed property
// column answers as a BooleanManagedProperty, typed under full metadata, reduced to the member a $select path names.
test('a managed property column answers as a BooleanManagedProperty', async (t) => {
  const { send, get } = await start(t);
  const id = '40000000-0000-4000-8000-0000000000b4';
  const made = await send('POST', 'webresourceset', {
    webresourceid: id,
    name: 'x_invented.js',
    displayname: 'Invented',
    webresourcetype: 3,
    content: 'Ly8=',
  });
  assert.equal(made.status, 204, made.text);
  const flag = (name) => ({ Value: true, CanBeChanged: true, ManagedPropertyLogicalName: name });
  const path = `webresourceset(${id})?$select=`;
  assert.deepEqual((await get(`${path}iscustomizable`)).json.iscustomizable, flag('iscustomizableanddeletable'));
  assert.deepEqual((await get(`${path}iscustomizable`, NONE)).json.iscustomizable, flag('iscustomizableanddeletable'));
  assert.deepEqual((await get(`${path}iscustomizable`, FULL)).json.iscustomizable, {
    '@odata.type': `#${NS}BooleanManagedProperty`,
    ...flag('iscustomizableanddeletable'),
  });
  const member = await get(`${path}iscustomizable/Value`);
  assert.match(member.json['@odata.context'], /#webresourceset\(iscustomizable\/Value\)\/\$entity$/);
  assert.deepEqual(member.json.iscustomizable, { Value: true });
  assert.deepEqual((await get(`${path}name,iscustomizable/Value`, FULL)).json.iscustomizable, {
    '@odata.type': `#${NS}BooleanManagedProperty`,
    Value: true,
  });
  const both = (await get(`${path}iscustomizable,canbedeleted`)).json;
  assert.deepEqual(both.canbedeleted, flag('canbedeleted'));
  const refused = await get(`${path}iscustomizable/nope`);
  assert.equal(refused.status, 400);
  assert.equal(
    refused.json.error.message,
    `Could not find a property named 'nope' on type '${NS}BooleanManagedProperty'.`,
  );
});

// A note written with a document body is a document (lib cites the recorded portal run demo-a, notes-read-documentbody).
test('a note written with a document body reads as a document', async (t) => {
  const { send, get } = await start(t);
  const plain = await send('POST', 'annotations', { subject: 'Plain', notetext: 'text only' });
  assert.equal(plain.status, 204, plain.text);
  const plainId = /\(([^)]+)\)$/.exec(plain.headers.get('odata-entityid'))[1];
  assert.notEqual((await get(`annotations(${plainId})?$select=isdocument`)).json.isdocument, true);
  const document = await send('POST', 'annotations', {
    subject: 'Document',
    filename: 'pixel.png',
    mimetype: 'image/png',
    documentbody: PIXEL,
  });
  assert.equal(document.status, 204, document.text);
  const documentId = /\(([^)]+)\)$/.exec(document.headers.get('odata-entityid'))[1];
  assert.equal((await get(`annotations(${documentId})?$select=isdocument`)).json.isdocument, true);
  const attached = await send('PATCH', `annotations(${plainId})`, {
    filename: 'pixel.png',
    mimetype: 'image/png',
    documentbody: PIXEL,
  });
  assert.equal(attached.status, 204, attached.text);
  assert.equal((await get(`annotations(${plainId})?$select=isdocument`)).json.isdocument, true);
});

// live operations-functions RetrieveAllEntities.success (EntityFilters Entity): every table of the organization, in the
// EntityDefinitions read order, each with that read's values in the function's member order and empty collections.
test('RetrieveAllEntities answers the supplied table definitions at their metadata version', async (t) => {
  const probe = await start(t);
  const version = /\d+/.exec(probe.api.organization.metadata.etag())[0];
  const definitions = [
    {
      MetadataId: '40000000-0000-4000-8000-0000000000b4',
      LogicalName: 'x_other',
      ObjectTypeCode: 10002,
      Privileges: [{}],
    },
    {
      MetadataId: '50000000-0000-4000-8000-0000000000b4',
      LogicalName: 'x_item',
      ObjectTypeCode: 10001,
      IsActivity: true,
    },
  ];
  const path = `RetrieveAllEntities(EntityFilters=@f,RetrieveAsIfPublished=false)?@f=${NS}EntityFilters'Entity'`;
  const { get } = await start(t, { entityDefinitions: definitions, metadataVersion: version });
  const answer = await get(path);
  assert.equal(answer.status, 200, answer.text);
  const [other, item] = answer.json.EntityMetadata;
  assert.deepEqual(
    answer.json.EntityMetadata.map((entity) => entity.LogicalName),
    ['x_other', 'x_item'],
  );
  assert.equal(other.ObjectTypeCode, 10002);
  assert.equal(item.IsActivity, true);
  assert.deepEqual(other.Privileges, []);
  assert.deepEqual(other.Attributes, []);
  assert.equal(other.IsCustomizable, null);
  // At another metadata version the organization's own tables answer.
  const stale = await (await start(t, { entityDefinitions: definitions, metadataVersion: '1' })).get(path);
  assert.ok(stale.json.EntityMetadata.some((entity) => entity.LogicalName === 'x_child'));
});

// @test-kind contract: registered scalar definitions cannot answer requested relationship collections.
test('RetrieveAllEntities respects relationship filters when the first table has no relationships', async (t) => {
  const state = fixtureState();
  state.mappings.aaa = { logicalName: 'aaa', entitySet: 'aaas', idColumn: 'aaaid', fields: {}, relationships: {} };
  const probe = await start(t, { state: structuredClone(state) });
  const metadataVersion = /\d+/.exec(probe.api.organization.metadata.etag())[0];
  const entityDefinitions = [{ MetadataId: ITEM, LogicalName: 'x_item' }];
  const { get } = await start(t, { state, entityDefinitions, metadataVersion });
  const path = (filter) =>
    `RetrieveAllEntities(EntityFilters=@f,RetrieveAsIfPublished=false)?@f=${NS}EntityFilters'${filter}'`;
  const scalar = await get(path('Entity'));
  assert.deepEqual(
    scalar.json.EntityMetadata.map((entity) => entity.LogicalName),
    ['x_item'],
  );
  const result = await get(path('Relationships'));
  assert.equal(result.status, 200);
  const list = result.json.EntityMetadata;
  assert.equal(list[0].LogicalName, 'aaa');
  assert.deepEqual(list[0].OneToManyRelationships, []);
  assert.ok(
    list
      .find((entity) => entity.LogicalName === 'x_item')
      .OneToManyRelationships.some((rel) => rel.ReferencingEntity === 'x_child'),
  );
});
