// What a create or update stores in a file column: the id of the file the row already holds, or null to remove it.
// @test-kind unproven: no recording sends the file id of another row or null; both answers are local choices.
import test from 'node:test';
import assert from 'node:assert/strict';
import { entity, faultText, soapSession, typed } from './support/soap-session.mjs';

const upload = (session, id, content, name = 'note.txt') =>
  session.request(`x_items(${id})/x_doc`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': name },
    body: Buffer.from(content),
  });
const read = async (session, id) => {
  const response = await session.request(`x_items(${id})/x_doc/$value`);
  return { status: response.status, text: response.status === 200 ? await response.text() : null };
};
const fileOf = async (session, id) => (await session.call(`x_items(${id})?$select=x_doc,x_doc_name`)).body;

test('a row does not take the file of another row', async (t) => {
  const session = await soapSession();
  t.after(() => session.close());
  const owner = await session.create({ x_name: 'owner' });
  const other = await session.create({ x_name: 'other', x_code: 'other' });
  assert.equal((await upload(session, owner, 'owned')).status, 204);
  assert.equal((await upload(session, other, 'mine')).status, 204);
  const { x_doc: fileId } = await fileOf(session, owner);
  const refused = /The file id sent for 'x_doc' is not the file of this x_item row/;
  const json = async (route, method, body) => {
    const answer = await session.call(route, { method, body });
    assert.equal(answer.status, 400, `${method} ${route}`);
    assert.match(answer.body.error.message, refused);
  };
  await json('x_items', 'POST', { x_name: 'thief', x_doc: fileId });
  await json(`x_items(${other})`, 'PATCH', { x_doc: fileId.toUpperCase() });
  await json(`x_items(x_code='new')`, 'PATCH', { x_name: 'thief', x_doc: fileId });
  await json(`x_items(${other})`, 'PATCH', { x_doc: '90000000-0000-4000-8000-000000000001' });
  const type = 'Microsoft.Dynamics.CRM.x_item';
  await json('x_items/Microsoft.Dynamics.CRM.CreateMultiple', 'POST', {
    Targets: [{ '@odata.type': type, x_name: 'thief', x_doc: fileId }],
  });
  await json('x_items/Microsoft.Dynamics.CRM.UpdateMultiple', 'POST', {
    Targets: [{ '@odata.type': type, x_itemid: other, x_doc: fileId }],
  });
  const soap = await session.execute('Create', { Target: entity('x_item', { x_doc: typed('e:guid', fileId) }) });
  assert.match(faultText(soap.xml), refused);
  // Nothing was written, and both rows keep their own file, also after the other row is gone.
  assert.equal((await session.call('x_items?$select=x_name')).body.value.length, 2);
  assert.deepEqual(await read(session, other), { status: 200, text: 'mine' });
  assert.equal((await session.request(`x_items(${other})`, { method: 'DELETE' })).status, 204);
  assert.deepEqual(await read(session, owner), { status: 200, text: 'owned' });
});

test('a row keeps its file when a write sends the id the row already holds', async (t) => {
  const session = await soapSession();
  t.after(() => session.close());
  const id = await session.create({ x_name: 'a' });
  await upload(session, id, 'kept');
  const { x_doc: fileId } = await fileOf(session, id);
  const body = { x_name: 'b', x_doc: fileId.toUpperCase() };
  assert.equal((await session.call(`x_items(${id})`, { method: 'PATCH', body })).status, 204);
  const target = entity('x_item', { x_doc: typed('e:guid', fileId) }, { id });
  assert.equal((await session.execute('Update', { Target: target })).status, 200);
  assert.deepEqual(await read(session, id), { status: 200, text: 'kept' });
  assert.equal((await fileOf(session, id)).x_doc, fileId);
});

test('null in a file column removes the file and its name', async (t) => {
  const session = await soapSession();
  t.after(() => session.close());
  const id = await session.create({ x_name: 'a', x_doc: null });
  const clearings = {
    PATCH: () => session.call(`x_items(${id})`, { method: 'PATCH', body: { x_doc: null } }),
    UpdateMultiple: () =>
      session.call('x_items/Microsoft.Dynamics.CRM.UpdateMultiple', {
        method: 'POST',
        body: { Targets: [{ '@odata.type': 'Microsoft.Dynamics.CRM.x_item', x_itemid: id, x_doc: null }] },
      }),
    SOAP: () => session.execute('Update', { Target: entity('x_item', { x_doc: '<b:value i:nil="true"/>' }, { id }) }),
  };
  for (const [name, clear] of Object.entries(clearings)) {
    assert.equal((await upload(session, id, name)).status, 204);
    const { x_doc: fileId } = await fileOf(session, id);
    assert.ok(fileId);
    assert.ok([200, 204].includes((await clear()).status), name);
    const { x_doc, x_doc_name } = await fileOf(session, id);
    assert.deepEqual({ x_doc, x_doc_name }, { x_doc: null, x_doc_name: null }, name);
    assert.equal((await read(session, id)).status, 404);
    // The file itself is gone, not only its place on the row.
    const removed = await session.call('DeleteFile', { method: 'POST', body: { FileId: fileId } });
    assert.equal(removed.status, 404, name);
  }
  // An empty column takes null as before.
  assert.equal((await session.call(`x_items(${id})`, { method: 'PATCH', body: { x_doc: null } })).status, 204);
});

test('a refused transaction keeps the file that null would have removed', async (t) => {
  const session = await soapSession();
  t.after(() => session.close());
  const id = await session.create({ x_name: 'a', x_code: 'a' });
  await upload(session, id, 'kept');
  const boundary = 'batch_x',
    part = (method, route, body, number) =>
      `--change_x\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\nContent-ID: ${number}\r\n\r\n` +
      `${method} ${session.base}${route} HTTP/1.1\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}\r\n`;
  const response = await session.request('$batch', {
    method: 'POST',
    headers: { 'content-type': `multipart/mixed; boundary=${boundary}` },
    body:
      `--${boundary}\r\nContent-Type: multipart/mixed; boundary=change_x\r\n\r\n` +
      part('PATCH', `x_items(${id})`, { x_doc: null }, 1) +
      part('POST', 'x_items', { x_name: 'b', x_code: 'a' }, 2) +
      `--change_x--\r\n--${boundary}--\r\n`,
  });
  assert.match(await response.text(), /HTTP\/1\.1 412/);
  assert.deepEqual(await read(session, id), { status: 200, text: 'kept' });
  assert.equal((await fileOf(session, id)).x_doc_name, 'note.txt');
});

test("a temporary upload becomes the file of the row its caller names, and only that row's", async (t) => {
  const session = await soapSession();
  t.after(() => session.close());
  const post = (name, body) => session.call(name, { method: 'POST', body });
  const started = await post('InitializeTemporaryFileBlocksUpload', { FileName: 'temp.txt', FileSize: 4 });
  const FileContinuationToken = started.body.FileContinuationToken,
    block = Buffer.from('one').toString('base64');
  await post('UploadBlock', {
    FileContinuationToken,
    BlockId: block,
    BlockData: Buffer.from('temp').toString('base64'),
  });
  const committed = await post('CommitFileBlocksUpload', {
    FileContinuationToken,
    FileName: 'temp.txt',
    MimeType: 'text/plain',
    BlockList: [block],
  });
  const id = await session.create({ x_name: 'a', x_doc: committed.body.FileId });
  assert.deepEqual(await read(session, id), { status: 200, text: 'temp' });
  const second = await post('x_items', { x_name: 'b', x_doc: committed.body.FileId });
  assert.equal(second.status, 400);
});
