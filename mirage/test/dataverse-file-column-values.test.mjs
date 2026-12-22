// What an ordinary Web API write does with a value for a file column: it is accepted and ignored; only the file routes and
// messages change a file. SOAP and plug-ins: test/sdk-file-column-writes.test.mjs.
// @test-kind observation: recorded 2026-12-22, two runs: the file id of another row, an unknown id and null in a file column of a PATCH, and another row's id in a POST, answer 204 and change no file (parity suites upstream-file-column-values)
import test from 'node:test';
import assert from 'node:assert/strict';
import { soapSession } from './support/soap-session.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { contractModuleFixture } from './contract-module-fixture.mjs';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { pluginCatalogue } from '../lib/exported-plugins.mjs';

const UNKNOWN = '90000000-0000-4000-8000-000000000001';
const TYPE = 'Microsoft.Dynamics.CRM.x_item';
const upload = async (session, id, content, name = 'note.txt') => {
  const { status } = await session.request(`x_items(${id})/x_doc`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': name },
    body: Buffer.from(content),
  });
  assert.equal(status, 204);
  return (await fileOf(session, id)).x_doc;
};
const read = async (session, id) => {
  const response = await session.request(`x_items(${id})/x_doc/$value`);
  return { status: response.status, text: response.status === 200 ? await response.text() : null };
};
const fileOf = async (session, id) => (await session.call(`x_items(${id})?$select=x_doc,x_doc_name`)).body;
const batch = (session, method, route, body) =>
  session.request('$batch', {
    method: 'POST',
    headers: { 'content-type': 'multipart/mixed; boundary=batch_x' },
    body:
      '--batch_x\r\nContent-Type: multipart/mixed; boundary=change_x\r\n\r\n' +
      '--change_x\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\nContent-ID: 1\r\n\r\n' +
      `${method} ${session.base}${route} HTTP/1.1\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}\r\n` +
      '--change_x--\r\n--batch_x--\r\n',
  });
async function rows(t) {
  const session = await soapSession();
  ownedFixture(t).add(() => session.close());
  const owner = await session.create({ x_name: 'owner', x_code: 'owner' });
  const other = await session.create({ x_name: 'other', x_code: 'other' });
  const empty = await session.create({ x_name: 'empty', x_code: 'empty' });
  const values = { foreign: await upload(session, owner, 'owned'), unknown: UNKNOWN, null: null };
  const own = await upload(session, other, 'mine');
  // Every row still has its own file, or none.
  const unchanged = async (name) => {
    assert.deepEqual(await read(session, owner), { status: 200, text: 'owned' }, name);
    assert.deepEqual(await read(session, other), { status: 200, text: 'mine' }, name);
    const { x_doc, x_doc_name } = await fileOf(session, other);
    assert.deepEqual([x_doc, x_doc_name], [own, 'note.txt'], name);
    assert.equal((await fileOf(session, empty)).x_doc, null, name);
    assert.equal((await read(session, empty)).status, 404, name);
  };
  return { session, owner, other, empty, values, own, unchanged };
}
const ok = (answer, name) => assert.ok(answer.status < 300, `${name}: ${answer.status} ${JSON.stringify(answer.body)}`);

test('an update ignores the value of a file column and writes the other columns', async (t) => {
  const { session, other, empty, values, own, unchanged } = await rows(t);
  for (const [name, x_doc] of Object.entries({ ...values, own: own.toUpperCase() })) {
    const writes = {
      PATCH: (id, body) => session.call(`x_items(${id})`, { method: 'PATCH', body }),
      'PATCH with If-Match': (id, body) =>
        session.call(`x_items(${id})`, { method: 'PATCH', body, headers: { 'if-match': '*' } }),
      'PATCH by key': (id, body) =>
        session.call(`x_items(x_code='${id === other ? 'other' : 'empty'}')`, { method: 'PATCH', body }),
      UpdateMultiple: (id, body) =>
        session.call('x_items/Microsoft.Dynamics.CRM.UpdateMultiple', {
          method: 'POST',
          body: { Targets: [{ '@odata.type': TYPE, x_itemid: id, ...body }] },
        }),
      UpsertMultiple: (id, body) =>
        session.call('x_items/Microsoft.Dynamics.CRM.UpsertMultiple', {
          method: 'POST',
          body: { Targets: [{ '@odata.type': TYPE, x_itemid: id, ...body }] },
        }),
      $batch: async (id, body) => {
        const response = await batch(session, 'PATCH', `x_items(${id})`, body);
        assert.match(await response.text(), /HTTP\/1\.1 204/);
        return response;
      },
    };
    for (const [route, write] of Object.entries(writes)) {
      const label = `${route} ${name}`;
      for (const id of [other, empty]) {
        ok(await write(id, { x_name: label, x_doc }), label);
        assert.equal((await session.call(`x_items(${id})?$select=x_name`)).body.x_name, label);
        // A write that sends nothing else is accepted too.
        if (route === 'PATCH') ok(await write(id, { x_doc }), label);
      }
      await unchanged(label);
    }
  }
});

test('a create ignores the value of a file column', async (t) => {
  const { session, other, values, unchanged } = await rows(t);
  let count = 0;
  for (const [name, x_doc] of Object.entries(values)) {
    const creates = {
      POST: (x_code) => session.call('x_items', { method: 'POST', body: { x_name: name, x_code, x_doc } }),
      upsert: (x_code) =>
        session.call(`x_items(x_code='${x_code}')`, { method: 'PATCH', body: { x_name: name, x_doc } }),
      CreateMultiple: (x_code) =>
        session.call('x_items/Microsoft.Dynamics.CRM.CreateMultiple', {
          method: 'POST',
          body: { Targets: [{ '@odata.type': TYPE, x_name: name, x_code, x_doc }] },
        }),
      'deep insert': (x_code) =>
        session.call('x_items', {
          method: 'POST',
          body: { x_name: 'parent', x_item_parent: [{ x_name: name, x_code, x_doc }] },
        }),
      'collection navigation': (x_code) =>
        session.call(`x_items(${other})/x_item_parent`, { method: 'POST', body: { x_name: name, x_code, x_doc } }),
    };
    for (const [route, create] of Object.entries(creates)) {
      const code = `new${++count}`,
        label = `${route} ${name}`;
      ok(await create(code), label);
      const { value } = (await session.call(`x_items?$select=x_doc,x_doc_name,x_name&$filter=x_code eq '${code}'`))
        .body;
      assert.deepEqual(
        value.map((row) => [row.x_name, row.x_doc, row.x_doc_name]),
        [[name, null, null]],
        label,
      );
      await unchanged(label);
    }
  }
});

test('two rows never share a file: deleting one leaves the file of the other', async (t) => {
  const { session, owner, other, values } = await rows(t);
  ok(await session.call(`x_items(${other})`, { method: 'PATCH', body: { x_doc: values.foreign } }), 'PATCH');
  assert.equal((await session.request(`x_items(${other})`, { method: 'DELETE' })).status, 204);
  assert.deepEqual(await read(session, owner), { status: 200, text: 'owned' });
  const removed = await session.request(`x_items(${owner})/x_doc`, { method: 'DELETE' });
  assert.equal(removed.status, 204);
  assert.equal((await fileOf(session, owner)).x_doc, null);
});

test('a text that is no id is still refused', async (t) => {
  const { session, other, unchanged } = await rows(t);
  const refused = await session.call(`x_items(${other})`, { method: 'PATCH', body: { x_name: 'b', x_doc: 'content' } });
  assert.deepEqual([refused.status, refused.body.error.code], [400, '0x80060888']);
  assert.equal((await session.call(`x_items(${other})?$select=x_name`)).body.x_name, 'other');
  await unchanged('text');
});

// @test-kind unproven: no recording writes the id of a temporary upload into a file column; Mirage treats it as every other id.
test('the id of a temporary upload in a file column is ignored as any other id', async (t) => {
  const { session, empty, unchanged } = await rows(t);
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
  ok(await session.call(`x_items(${empty})`, { method: 'PATCH', body: { x_doc: committed.body.FileId } }), 'PATCH');
  await unchanged('temporary');
});

const OWNER = '20000000-0000-4000-8000-000000000001';
const OTHER = '20000000-0000-4000-8000-000000000002';
const FILE = '20000000-0000-4000-8000-0000000000f1';
async function organization(t, { handler = null } = {}) {
  let internal;
  const f = await contractModuleFixture(t, {
    mappings: {
      x_item: {
        logicalName: 'x_item',
        entitySet: 'x_items',
        idColumn: 'x_itemid',
        nameColumn: 'x_name',
        fields: { x_name: { dataverseType: 'nvarchar' }, x_doc: { dataverseType: 'file' } },
      },
    },
    tables: {
      x_item: [
        { x_itemid: OWNER, x_name: 'owner', x_doc: FILE, x_doc_name: 'note.txt' },
        { x_itemid: OTHER, x_name: 'other' },
      ],
    },
    extension: { name: 'file-value-probe', install: (api) => void (internal = api) },
  });
  await f.store.transact(() => {
    f.store.state.dataverse = {
      ...f.store.state.dataverse,
      files: {
        [FILE]: {
          entity: 'x_item',
          recordId: OWNER,
          column: 'x_doc',
          name: 'note.txt',
          mimeType: 'text/plain',
          size: 5,
          data: Buffer.from('owned').toString('base64'),
        },
      },
    };
  });
  const step = (message, n) => ({
    id: `30000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    enabled: true,
    entity: 'x_item',
    message,
    stage: 20,
    rank: 1,
    mode: 0,
    supportedDeployment: 0,
    filteringAttributes: [],
    images: [],
    typeName: 'Invented.FileValue',
    assemblyId: 'invented',
  });
  if (handler) {
    const steps = [step('Create', 1), step('Update', 2)];
    const handlers = new Map(steps.map(({ id }) => [id, handler]));
    const items = pluginCatalogue({ plugins: { steps }, handlers });
    const backend = await createOrganizationBackend({ store: f.store, items: () => items, handlers });
    ownedFixture(t).add(() => backend.close());
  }
  const documents = () => Object.fromEntries(f.store.tableRows('x_item').map((row) => [row.x_name, row.x_doc ?? null]));
  return { ...f, internal, documents };
}

// @test-kind unproven: no recording sets a file column in the Target of a PreOperation step; Mirage ignores it as any other write
test('a file column that a PreOperation step sets in its Target is ignored', async (t) => {
  let value = FILE;
  const f = await organization(t, {
    handler: ({ target }) => ({ target: { x_doc: value, x_name: `${target.x_name} step` } }),
  });
  assert.equal((await f.request('POST', '/x_items', { x_name: 'new' })).status, 201);
  assert.ok((await f.request('PATCH', `/x_items(${OTHER})`, { x_name: 'other' })).status < 300);
  value = null;
  assert.ok((await f.request('PATCH', `/x_items(${OWNER})`, { x_name: 'owner' })).status < 300);
  assert.deepEqual(f.documents(), { 'owner step': FILE, 'other step': null, 'new step': null });
});

// @test-kind security: a step of a portal write cannot give the row the file of another row either
test('a portal write whose PreOperation step names the file of another row does not share it', async (t) => {
  const f = await organization(t, { handler: () => ({ target: { x_doc: FILE } }) });
  const c = { portal: true, identity: { admin: true } };
  const write = (fn) => f.store.transact(fn, { isolated: true });
  await write(() => f.internal.records.updateInternal(c, 'x_item', OTHER, { x_name: 'other' }, { authorized: true }));
  await write(() => f.internal.records.createInternal(c, 'x_item', { x_name: 'new' }, { authorized: true }));
  assert.deepEqual(f.documents(), { owner: FILE, other: null, new: null });
});

// @test-kind security: a caller without the column's permission is refused, although the value would be ignored
test('column security still refuses a value for a secured file column', async (t) => {
  const f = await organization(t);
  const { canWrite } = f.internal.fieldSecurity;
  f.internal.fieldSecurity.canWrite = (user, logical, column, ...rest) =>
    column !== 'x_doc' && canWrite(user, logical, column, ...rest);
  const update = await f.request('PATCH', `/x_items(${OTHER})`, { x_name: 'changed', x_doc: FILE });
  const create = await f.request('POST', '/x_items', { x_name: 'new', x_doc: null });
  assert.deepEqual([update.status, create.status], [403, 403]);
  assert.deepEqual(f.documents(), { owner: FILE, other: null });
});
