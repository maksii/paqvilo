// @test-kind observation: headers of Web API answers over loopback HTTP checked against the live dec17 recordings named per test (cov-operations 1797628561473, cov-odata-query 1797629021066, cov-writes 1797629102654, cov2-writes 1797636111104, cov11-operations 1797705449828, cov-operations-defs 1797628619745, cov2-writes-defs 1797636279877, cov9-operations 1797672111399, cov-writes-defs 1797629863271, cov9-writes 1797673579065); invented schema, not replay cases
// The stage that refuses a request decides REQ_ID, nosniff and the service-protection headers of its answer; metadata PUTs,
// full-size images, CalculateRollupField and activitypointer reads name what the service names.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { crc32, deflateSync } from 'node:zlib';
import { emptyState } from '../lib/data.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000c7';
const SECRET = 'PAQVILO_ANSWER_STAGES_TEST_SECRET';
const ITEM = '20000000-0000-4000-8000-0000000000c7';
const CHILD = '30000000-0000-4000-8000-0000000000c7';
const RATE = 'x-ms-ratelimit-burst-remaining-xrm-requests';
const DESIGNER_EXPORT = new URL(
  '../../examples/project/baseline/solution/Entities/pqvd_baselineparent/Formulas/pqvd_baselineparent-pqvd_rollup.xaml',
  import.meta.url,
);

// The designer's Count of children, renamed to the invented tables.
async function countFormula() {
  return (await fs.readFile(DESIGNER_EXPORT, 'utf8'))
    .replaceAll('pqvd_baselineparent_baselineitem', 'x_item_children')
    .replaceAll('pqvd_parentid', 'x_parentid')
    .replaceAll('pqvd_baselineitem', 'x_child');
}

async function fixtureState() {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    fields: {
      x_name: { dataverseType: 'nvarchar' },
      x_doc: { dataverseType: 'file', MaxSizeInKB: 64 },
      x_pic: { dataverseType: 'image', canStoreFullImage: true },
      x_count: { dataverseType: 'int', columnMetadata: { sourceType: 2, formulaDefinition: await countFormula() } },
    },
    relationships: { x_children: { entity: 'x_child', many: true, from: 'x_itemid', to: 'x_parentid' } },
  };
  state.mappings.x_child = {
    logicalName: 'x_child',
    entitySet: 'x_children',
    idColumn: 'x_childid',
    nameColumn: 'x_name',
    fields: { x_name: { dataverseType: 'nvarchar' }, x_parentid: { dataverseType: 'lookup', targets: ['x_item'] } },
    relationships: { x_parentid: { entity: 'x_item', many: false, from: 'x_parentid', to: 'x_itemid' } },
  };
  state.tables.x_item = [{ x_itemid: ITEM, x_name: 'alpha' }];
  state.tables.x_child = [{ x_childid: CHILD, x_name: 'kid', x_parentid: ITEM }];
  return state;
}

async function start(t) {
  // Service protection on, so an answer names the caller's limits.
  const client = await signedInDataverse(t, {
    app: APP,
    secret: SECRET,
    state: await fixtureState(),
    settings: { serviceProtection: { requestsPer300s: 1000 } },
  });
  return { origin: client.api.origin, send: jsonRequests(client) };
}

const nosniff = (answer) => answer.headers.get('x-content-type-options') === 'nosniff';
const requestIds = (answer) => (answer.headers.get('req_id') ?? '').split(',').filter(Boolean).length;
const stageOf = (answer) => ({ status: answer.status, requestIds: requestIds(answer), nosniff: nosniff(answer) });

// One PNG chunk: length, type, data and the CRC of type and data.
function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])));
  return Buffer.concat([head, data, crc]);
}

// A PNG of the given size and colour type (2 RGB, 6 RGBA), 8 bits a sample.
function png(width, height, colorType) {
  const channels = colorType === 6 ? 4 : 3;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = colorType;
  const rows = Buffer.alloc(height * (1 + width * channels), 0x7f);
  for (let row = 0; row < height; row++) rows[row * (1 + width * channels)] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Live cov-operations-defs operations.def-put-table-display-name and .def-put-column-merge-labels, cov8-operations
// operations.r8-column-put-datetime-behavior-and-format: a PUT answers 204 naming the request URL in both headers.
test('a metadata PUT names the definition it updated as the request wrote it', async (t) => {
  const { origin, send } = await start(t);
  const label = (text) => ({ LocalizedLabels: [{ Label: text, LanguageCode: 1033 }] });
  const table = {
    '@odata.type': '#Microsoft.Dynamics.CRM.EntityMetadata',
    SchemaName: 'new_Ledger',
    DisplayName: label('Ledger'),
    DisplayCollectionName: label('Ledgers'),
    OwnershipType: 'UserOwned',
    IsActivity: false,
    HasActivities: false,
    HasNotes: false,
    Attributes: [
      {
        '@odata.type': '#Microsoft.Dynamics.CRM.StringAttributeMetadata',
        SchemaName: 'new_Title',
        DisplayName: label('Title'),
        IsPrimaryName: true,
        MaxLength: 100,
        FormatName: { Value: 'Text' },
      },
    ],
  };
  const created = await send('POST', 'EntityDefinitions', table);
  assert.equal(created.status, 204, created.text);
  const tablePath = "EntityDefinitions(LogicalName='new_ledger')";
  const updated = await send('PUT', tablePath, { ...table, DisplayName: label('Book') });
  assert.equal(updated.status, 204, updated.text);
  assert.equal(updated.headers.get('location'), `${origin}/api/data/v9.2/${tablePath}`);
  assert.equal(updated.headers.get('odata-entityid'), `${origin}/api/data/v9.2/${tablePath}`);
  const columnPath = `${tablePath}/Attributes(LogicalName='new_title')`;
  const column = await send('PUT', columnPath, { Description: label('kept') });
  assert.equal(column.status, 204, column.text);
  assert.equal(column.headers.get('location'), `${origin}/api/data/v9.2/${columnPath}`);
  assert.equal(column.headers.get('odata-entityid'), `${origin}/api/data/v9.2/${columnPath}`);
});

// Live cov2-writes writes.suppressdup-invalid-value and .bypass-plugins-numeric-one: a header the route refuses answers
// one REQ_ID without nosniff.
test('a request header refused by the route answers one REQ_ID without nosniff', async (t) => {
  const { send } = await start(t);
  const answer = await send('POST', 'x_items', { x_name: 'b' }, { 'MSCRM.SuppressDuplicateDetection': 'maybe' });
  assert.equal(answer.status, 405, answer.text);
  assert.deepEqual(stageOf(answer), { status: 405, requestIds: 1, nosniff: false });
});

// Live cov-odata-query odata-query.nav.collection.keyed: the OData reader refuses a keyed navigation, REQ_ID twice and no
// nosniff.
test('a keyed collection navigation is refused by the reader: REQ_ID twice, no nosniff', async (t) => {
  const { send } = await start(t);
  const answer = await send('GET', `x_items(${ITEM})/x_children(${CHILD})?$select=x_name`);
  assert.equal(answer.json?.error?.message, 'Get with NavigationKey is allowed only on Metadata Entities.');
  assert.deepEqual(stageOf(answer), { status: 400, requestIds: 2, nosniff: false });
});

// Live cov11-operations 1797705449828 r11-key-name-case-and-foreign-key-names.*.metadataid-key: the service compares the
// MetadataId key, so its platform code 0x80044183 answers as the engine does.
test('a platform code answers as the engine does: REQ_ID twice and nosniff', async (t) => {
  const { send } = await start(t);
  const answer = await send('GET', 'EntityDefinitions(MetadataId=00000000-0000-4000-8000-0000000000c7)');
  assert.equal(answer.json?.error?.code, '0x80044183', answer.text);
  assert.deepEqual(stageOf(answer), { status: 400, requestIds: 2, nosniff: true });
});

// Live cov-writes writes.method-patch-file-value: the answer fails while written, so it has one REQ_ID, no nosniff and none
// of the service-protection headers.
test('an answer that fails while written carries no service-protection headers', async (t) => {
  const { send } = await start(t);
  const answer = await send('PATCH', `x_items(${ITEM})/x_doc/$value`, 'value', {
    'content-type': 'application/octet-stream',
    'x-ms-file-name': 'v.txt',
  });
  assert.match(answer.json?.error?.message ?? '', /^A supported MIME type could not be found/);
  assert.deepEqual(stageOf(answer), { status: 400, requestIds: 1, nosniff: false });
  assert.equal(answer.headers.get(RATE), null);
  assert.equal(answer.headers.get('x-ms-dop-hint'), null);
});

// Live cov-operations operations.md-relationship-cast-nonexistent: a path below a metadata set is read for a known caller
// and carries the caller's limits.
test('a refused path below a metadata set carries the caller limits', async (t) => {
  const { send } = await start(t);
  const answer = await send('GET', 'RelationshipDefinitions/Microsoft.Dynamics.CRM.ManyToOneRelationshipMetadata');
  assert.equal(answer.json?.error?.message, 'Bad Request - Error in query syntax.', answer.text);
  assert.notEqual(answer.headers.get(RATE), null);
});

// Live cov-odata-query odata-query.method.head.serviceDocument and .method.head.metadata, cov-operations
// operations.post-service-document and operations.head-metadata-document.
test('the document handlers refuse another verb with nosniff, a $metadata without an XML Accept does not', async (t) => {
  const { send } = await start(t);
  const head = await send('HEAD', '');
  const post = await send('POST', '', {});
  const xml = await send('HEAD', '$metadata', undefined, { accept: 'application/xml' });
  const plain = await send('HEAD', '$metadata');
  assert.deepEqual(
    [head, post, xml, plain].map((answer) => [answer.status, nosniff(answer)]),
    [
      [405, true],
      [405, true],
      [405, true],
      [405, false],
    ],
  );
});

// Live cov2-writes-defs writes.tmpimage-full-download and .range, cov9-operations
// r9-image-column-put-primary-full-and-size.upload.full: a full-size image names its geometry and exposes it.
test('a full-size image download names its pixel size and colour depth', async (t) => {
  const { send } = await start(t);
  const written = await send('PATCH', `x_items(${ITEM})`, { x_pic: png(3, 2, 6).toString('base64') });
  assert.equal(written.status, 204, written.text);
  const full = await send('GET', `x_items(${ITEM})/x_pic/$value?size=full`);
  assert.equal(full.status, 200);
  assert.deepEqual(
    ['x-ms-image-pixel-height', 'x-ms-image-pixel-width', 'x-ms-color-depth-bits', 'odata-version'].map((name) =>
      full.headers.get(name),
    ),
    ['2', '3', '32', null],
  );
  assert.equal(
    full.headers.get('access-control-expose-headers'),
    'x-ms-file-size, x-ms-file-name, x-ms-image-pixel-height, x-ms-image-pixel-width, x-ms-color-depth-bits, mimetype',
  );
  const range = await send('GET', `x_items(${ITEM})/x_pic/$value?size=full`, undefined, { range: 'bytes=0-3' });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('x-ms-color-depth-bits'), '32');
  assert.equal(range.headers.get('odata-version'), '4.0');
  assert.match(range.headers.get('access-control-expose-headers'), /x-ms-chunk-size, x-ms-image-pixel-height/);
  await send('PATCH', `x_items(${ITEM})`, { x_pic: png(8, 8, 2).toString('base64') });
  const rgb = await send('GET', `x_items(${ITEM})/x_pic/$value?size=full`);
  assert.equal(rgb.headers.get('x-ms-color-depth-bits'), '24');
  const thumbnail = await send('GET', `x_items(${ITEM})/x_pic/$value`);
  assert.equal(thumbnail.headers.get('x-ms-image-pixel-height'), null);
});

// Live cov-writes-defs writes.rollup-column-write.calculate: the recalculated row is a representation.
test('CalculateRollupField answers its row as a representation', async (t) => {
  const { send } = await start(t);
  const target = encodeURIComponent(JSON.stringify({ '@odata.id': `x_items(${ITEM})` }));
  const answer = await send('GET', `CalculateRollupField(Target=@t,FieldName=@f)?@t=${target}&@f='x_count'`);
  assert.equal(answer.status, 200, answer.text);
  assert.equal(answer.headers.get('preference-applied'), 'return=representation');
});

// Live cov9-writes writes.r9-task-create-regarding-contact.pointer: an activitypointer read by its key names the row
// version in ETag.
test('an activitypointer read by its key names its version in ETag', async (t) => {
  const { send } = await start(t);
  const task = await send('POST', 'tasks', { subject: 'r9 task' }, { prefer: 'return=representation' });
  assert.equal(task.status, 201, task.text);
  const answer = await send('GET', `activitypointers(${task.json.activityid})?$select=activitytypecode,subject`);
  assert.equal(answer.status, 200, answer.text);
  assert.ok(answer.json['@odata.etag']);
  assert.equal(answer.headers.get('etag'), answer.json['@odata.etag']);
});
