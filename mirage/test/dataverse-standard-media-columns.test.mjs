// @test-kind contract: a standard table a Solution customises keeps the table's own image and file columns for uploads and downloads; invented columns
import test from 'node:test';
import assert from 'node:assert/strict';
import { columnsOf } from '../lib/dataverse-files.mjs';
import { solutionWebApi } from './support/solution-web-api.mjs';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWmuxQAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_SIGNATURE = PNG.subarray(0, 8);

// A customised standard table exports only what the Solution adds: one text column here.
const customised = (name) =>
  `<Entity><Name>${name}</Name><EntityInfo><entity Name="${name}"><attributes><attribute PhysicalName="x_note"><Type>nvarchar</Type><Name>x_note</Name><LogicalName>x_note</LogicalName><ValidForCreateApi>1</ValidForCreateApi><ValidForUpdateApi>1</ValidForUpdateApi><ValidForReadApi>1</ValidForReadApi><MaxLength>100</MaxLength></attribute></attributes></entity></EntityInfo></Entity>`;

async function start(t) {
  const session = await solutionWebApi({ 'Entities/Contact/Entity.xml': customised('Contact') });
  t.after(() => session.close());
  const created = await session.call('contacts', {
    method: 'POST',
    body: { lastname: 'Adams', x_note: 'kept' },
    headers: { prefer: 'return=representation' },
  });
  assert.equal(created.status, 201);
  return { ...session, row: `contacts(${created.body.contactid})`, contactid: created.body.contactid };
}

const bytesOf = async (response) => Buffer.from(await response.arrayBuffer());

test('the entity image of a customised Contact uploads and downloads', async (t) => {
  const { call, request, row } = await start(t);
  const upload = await request(`${row}/entityimage`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': 'dot.png' },
    body: PNG,
  });
  assert.equal(upload.status, 204);
  const value = await request(`${row}/entityimage/$value`);
  assert.equal(value.status, 200);
  assert.deepEqual((await bytesOf(value)).subarray(0, 8), PNG_SIGNATURE);
  const read = await call(`${row}?$select=x_note,entityimage_url,entityimageid`);
  assert.equal(read.status, 200);
  assert.equal(read.body.x_note, 'kept');
  assert.match(read.body.entityimage_url, /Entity=contact&Attribute=entityimage&/);
  assert.ok(read.body.entityimageid);
});

test('InitializeFileBlocksUpload takes the entity image of a customised Contact', async (t) => {
  const { call, request, row, contactid } = await start(t);
  const started = await call('InitializeFileBlocksUpload', {
    method: 'POST',
    body: {
      Target: { '@odata.type': 'Microsoft.Dynamics.CRM.contact', contactid },
      FileAttributeName: 'entityimage',
      FileName: 'dot.png',
    },
  });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const FileContinuationToken = started.body.FileContinuationToken;
  const BlockId = Buffer.from('block-1').toString('base64');
  const block = await call('UploadBlock', {
    method: 'POST',
    body: { BlockId, BlockData: PNG.toString('base64'), FileContinuationToken },
  });
  assert.equal(block.status, 204);
  const committed = await call('CommitFileBlocksUpload', {
    method: 'POST',
    body: { FileName: 'dot.png', MimeType: 'image/png', BlockList: [BlockId], FileContinuationToken },
  });
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  const value = await request(`${row}/entityimage/$value`);
  assert.equal(value.status, 200);
  assert.deepEqual((await bytesOf(value)).subarray(0, 8), PNG_SIGNATURE);
});

test("a standard table's file and image columns follow the mapping's own, which win", () => {
  const note = { dataverseType: 'nvarchar' };
  const own = { dataverseType: 'image', maxSizeInKB: 12 };
  assert.deepEqual(Object.keys(columnsOf({ logicalName: 'contact', fieldMetadata: { x_note: note } })), [
    'x_note',
    'entityimage',
  ]);
  assert.equal(columnsOf({ logicalName: 'contact', fieldMetadata: { entityimage: own } }).entityimage, own);
  assert.equal(columnsOf({ logicalName: 'email', fieldMetadata: {} }).descriptionblobid.dataverseType, 'file');
  assert.deepEqual(columnsOf({ logicalName: 'x_custom', fields: { x_note: note } }), { x_note: note });
});
