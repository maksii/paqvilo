// @test-kind observation: recorded 2026-12-24 with the Dataverse Web API, two runs, on an image column that keeps a thumbnail only and on one that keeps the full image: a write without a byte removes the image
// Invented schema, loopback only.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { APPS, startSecuredOrganization } from './support/secured-reads.mjs';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const BYTES = { 'content-type': 'application/octet-stream' };
const JSON_TYPE = { 'content-type': 'application/json' };
const COLUMNS = ['x_photo', 'x_scan'];
const EMPTY_WRITES = [
  ['PUT', BYTES],
  ['PUT', { ...BYTES, 'x-ms-file-name': 'empty.jpg' }],
  ['PUT', {}],
  ['PUT', JSON_TYPE],
  ['PATCH', BYTES],
  ['PATCH', { ...BYTES, 'x-ms-file-name': 'empty.jpg' }],
];

let organization;
before(async () => {
  organization = await startSecuredOrganization({
    envPrefix: 'PAQ_EMPTY_IMAGE',
    apps: { admin: APPS.admin, basic: APPS.basic },
    mappings: {
      x_item: {
        logicalName: 'x_item',
        entitySet: 'x_items',
        idColumn: 'x_itemid',
        nameColumn: 'x_name',
        ownership: 'UserOwned',
        fields: {
          x_name: { dataverseType: 'nvarchar' },
          x_photo: { dataverseType: 'image', canStoreFullImage: false },
          x_scan: { dataverseType: 'image', canStoreFullImage: true },
          x_sealed: { dataverseType: 'image', columnMetadata: { isSecured: true } },
        },
      },
    },
  });
});
after(() => organization.close());

const send = (who, method, route, headers = {}, body = undefined) =>
  fetch(`${organization.transport.origin}/api/data/v9.2/${route}`, {
    method,
    headers: { authorization: `Bearer ${organization.tokens[who]}`, ...headers },
    body,
  });
/** A new row, with an image in `column` when `filled`. */
async function item(column, filled = true) {
  const id = (await organization.call('admin', 'POST', 'x_items', { x_name: 'one' })).body.x_itemid;
  if (filled) assert.equal((await send('admin', 'PUT', `x_items(${id})/${column}`, BYTES, PNG)).status, 204);
  return id;
}
async function parts(id, column) {
  const select = `${column}id,${column}_timestamp,versionnumber`;
  const { body } = await organization.call('admin', 'GET', `x_items(${id})?$select=${select}`);
  return { id: body[`${column}id`], moment: body[`${column}_timestamp`], version: body.versionnumber };
}

for (const column of COLUMNS)
  test(`a write of ${column} without a byte removes the image`, async () => {
    for (const [method, headers] of EMPTY_WRITES) {
      const label = `${method} ${JSON.stringify(headers)}`;
      const id = await item(column);
      const held = await parts(id, column);
      assert.ok(held.id, label);
      const answer = await send('admin', method, `x_items(${id})/${column}`, headers, '');
      assert.deepEqual([answer.status, await answer.text()], [204, ''], label);
      const removed = await parts(id, column);
      assert.equal(removed.id, null, label);
      assert.notEqual(removed.moment, held.moment, label);
      assert.ok(removed.version > held.version, label);
      for (const size of ['', '?size=full'])
        assert.equal((await send('admin', 'GET', `x_items(${id})/${column}/$value${size}`)).status, 204, label);

      // A row without an image takes a new version all the same.
      assert.equal((await send('admin', method, `x_items(${id})/${column}`, headers, '')).status, 204, label);
      const again = await parts(id, column);
      assert.deepEqual([again.id, again.moment], [null, removed.moment], label);
      assert.ok(again.version > removed.version, label);
    }
  });

test('one byte and an empty text are refused and the image stays, and null removes it', async () => {
  for (const column of COLUMNS) {
    const id = await item(column);
    const held = await parts(id, column);
    for (const [headers, body, error] of [
      [
        BYTES,
        'z',
        {
          code: '0x80072553',
          message: `Error occured when processing image. Reason: Update image properties failed for objectid: ${id}, logicalName: x_item, attribute: ${column}`,
        },
      ],
      [JSON_TYPE, '{"value":""}', { code: '0x80040216', message: 'An unexpected error occurred.' }],
    ]) {
      const answer = await send('admin', 'PUT', `x_items(${id})/${column}`, headers, body);
      assert.deepEqual([answer.status, (await answer.json()).error], [400, error]);
      assert.deepEqual(await parts(id, column), held);
    }
    assert.equal((await send('admin', 'PUT', `x_items(${id})/${column}`, JSON_TYPE, '{"value":null}')).status, 204);
    assert.equal((await parts(id, column)).id, null);
  }
});

// @test-kind security: the rights to the row and to a secured column are asked before a write without a byte removes the image, with the answer that a null value gets (not recorded)
test('a user without the right to the row or the column keeps the image with a write without a byte', async () => {
  const own = (await organization.call('basic', 'POST', 'x_items', { x_name: 'own' })).body.x_itemid;
  assert.equal((await send('admin', 'PUT', `x_items(${own})/x_sealed`, BYTES, PNG)).status, 204);
  for (const [id, column] of [
    [await item('x_photo'), 'x_photo'],
    [own, 'x_sealed'],
  ]) {
    const route = `x_items(${id})/${column}`;
    const held = await parts(id, column);
    assert.ok(held.id);
    const refused = await send('basic', 'PUT', route, JSON_TYPE, '{"value":null}');
    const { error } = await refused.json();
    assert.equal(refused.status, 403);
    for (const [method, headers] of EMPTY_WRITES) {
      const answer = await send('basic', method, route, headers, '');
      assert.deepEqual([answer.status, (await answer.json()).error.code], [403, error.code], `${column} ${method}`);
      assert.deepEqual(await parts(id, column), held);
    }
  }
});

// @test-kind contract: a write without a byte runs the steps of an update as a null value does, and starts no change of a chunked upload
test('the steps of an update run for a write without a byte, and a chunked upload still starts', async () => {
  const { store } = organization;
  const ids = await Promise.all(EMPTY_WRITES.map(() => item('x_photo')));
  const unchanged = await item('x_photo');
  const state = store.snapshot();
  state.plugins = [
    { entity: 'x_item', operations: ['update'], when: 'x_photo eq null', set: { x_name: 'image removed' } },
  ];
  await store.replaceState(state);
  const nameOf = async (id) => (await organization.call('admin', 'GET', `x_items(${id})?$select=x_name`)).body.x_name;
  for (const [index, [method, headers]] of EMPTY_WRITES.entries()) {
    assert.equal((await send('admin', method, `x_items(${ids[index]})/x_photo`, headers, '')).status, 204);
    assert.equal(await nameOf(ids[index]), 'image removed', method);
  }
  const started = await send(
    'admin',
    'PATCH',
    `x_items(${unchanged})/x_photo`,
    { 'x-ms-transfer-mode': 'chunked', 'x-ms-file-name': 'later.png' },
    '',
  );
  assert.equal(started.status, 200, await started.text());
  assert.ok((await parts(unchanged, 'x_photo')).id);
});
