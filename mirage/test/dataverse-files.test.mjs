// Simulated Dataverse file and image columns through the stream hook, the block actions
// and the record hooks.
// @test-kind contract: simulated file and image column runtime behaviour, exercised through the stream hook and block actions.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { DataError } from '../lib/data-error.mjs';
import { createThroughPipeline, install, reset } from '../lib/dataverse-files.mjs';
import { uuidV5 } from '../lib/dataverse-security.mjs';
import { attachmentApi } from './attachment-api-fixture.mjs';
import { PNG as PNG_CODEC } from 'pngjs';
import { pngThumbnail } from '../lib/portal-png.mjs';
import { sqlGuidSortKey } from '../lib/dataverse-values.mjs';

const ORIGIN = 'http://127.0.0.1:5555';
const VERSION = 'v9.2';
const DOC = '6f1d7c1e-0000-4000-8000-000000000001';
const USER = { systemuserid: 'aaaaaaaa-0000-4000-8000-000000000001' };
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const b64 = (text) => Buffer.from(text).toString('base64');

function harness({ denyUpdate = false, denyRead = false, secured = [], permitted = [], attachmentKB = 64 } = {}) {
  const permittedIds = new Set(permitted);
  const state = emptyState();
  state.mappings.document = {
    logicalName: 'document',
    entitySet: 'documents',
    idColumn: 'documentid',
    nameColumn: 'name',
    fields: {
      name: { dataverseType: 'nvarchar' },
      attachment: { dataverseType: 'file', MaxSizeInKB: attachmentKB },
      photo: { dataverseType: 'image', canStoreFullImage: true },
      sealed: { dataverseType: 'image', canStoreFullImage: false },
      unflagged: { dataverseType: 'image' },
      entityimage: { dataverseType: 'image' },
    },
  };
  state.tables.document = [{ documentid: DOC, name: 'Invoice' }];
  const store = new DataStore({ state });
  const operations = [];
  const principals = {
    authorize: ({ operation }) => {
      operations.push(operation);
      if ((operation === 'update' && denyUpdate) || (operation === 'read' && denyRead)) {
        throw new DataError('Principal is missing the privilege.', 403, 'PrivilegeDenied');
      }
    },
  };
  const ops = [];
  const hooks = {};
  const routes = [];
  const api = {
    store,
    principals,
    change: (fn) => fn(),
    registry: { register: (op) => ops.push(op) },
    recordHooks: {
      add: (name, fn) => {
        hooks[name] = fn;
      },
    },
    addRoute: (match, handler, options) => routes.push({ match, handler, ...options }),
    // Stands in for the records layer: a route this module declines falls through to it.
    records: {
      handle: async (c) => ({ status: 200, body: { fellThrough: c.route.kind } }),
      touchInternal: (c, logical, row) => {
        row.versionnumber = (row.versionnumber ?? 0) + 1;
      },
      updateInternal: (c, logical, id, data, { writeOptions }) => {
        const mapping = store.state.mappings[logical];
        const row = store.state.tables[logical].find((item) => item[mapping.idColumn] === id);
        hooks.beforeWrite(c, mapping, { operation: 'update', data, existing: { ...row } });
        Object.assign(row, writeOptions.fileChange.row, { versionnumber: (row.versionnumber ?? 0) + 1 });
        hooks.afterWrite(c, mapping, { operation: 'update', id });
      },
    },
  };
  install(api);
  // The FLS extension installs after the files module and sets api.fieldSecurity, so files reads it at call time.
  if (secured.length) api.fieldSecurity = fieldSecurityOf({ secured, permitted: permittedIds });
  const handle = (name) => ops.find((op) => op.name === name).handle;
  const mapping = store.state.mappings.document;
  return {
    store,
    hooks,
    handle,
    operations,
    ops,
    mapping,
    api,
    routes,
    permittedIds,
    row: () => store.state.tables.document[0],
  };
}

function request(
  method,
  { set = 'documents', segment = 'attachment', value = false, search = '', headers = {}, bodyBuffer, user = USER } = {},
) {
  const tail = value ? `/${segment}/$value` : `/${segment}`;
  return {
    method,
    user,
    origin: ORIGIN,
    version: VERSION,
    headers,
    bodyBuffer,
    url: new URL(`${ORIGIN}/api/data/${VERSION}/${set}(${DOC})${tail}${search}`),
    route: { kind: value ? 'value' : 'property', set, key: DOC, segment },
  };
}

function action(body, user = USER) {
  return {
    method: 'POST',
    user,
    origin: ORIGIN,
    version: VERSION,
    headers: {},
    body,
    url: new URL(`${ORIGIN}/api/data/${VERSION}/x`),
  };
}

const target = { '@odata.type': 'Microsoft.Dynamics.CRM.document', documentid: DOC };

// @test-kind security: a signed file URL is refused when altered, used with the wrong verb or expired
test('signed file URLs permit anonymous download for one hour and reject tampering, wrong verbs and expiry', async () => {
  const h = harness();
  let now = Date.parse('2026-10-20T08:00:00Z');
  h.api.clock = () => now;
  await h.hooks.stream(
    request('PATCH', { headers: { 'x-ms-file-name': 'invoice.txt' }, bodyBuffer: Buffer.from('private bytes') }),
  );
  const response = await h.handle('GetFileSasUrl')({
    ...action({}),
    params: { Target: { '@odata.id': `documents(${DOC})` }, FileAttributeName: 'attachment' },
  });
  assert.equal(response.body.Result.FileSizeInBytes, 13);
  const signed = new URL(response.body.Result.SasUrl),
    route = h.routes.find((entry) => entry.anonymous);
  assert.equal(signed.origin, ORIGIN);
  assert.equal(route.match(signed.pathname), true);
  const download = await route.handler({ url: signed, method: 'GET' });
  assert.equal(download.status, 200);
  assert.equal(download.body.toString(), 'private bytes');
  assert.equal((await route.handler({ url: signed, method: 'PUT', bodyBuffer: Buffer.from('bad') })).status, 403);
  const altered = new URL(signed);
  altered.searchParams.set('sp', 'w');
  assert.equal((await route.handler({ url: altered, method: 'PUT' })).status, 403);
  const tampered = new URL(signed);
  tampered.searchParams.set('sig', 'invalid');
  assert.equal((await route.handler({ url: tampered, method: 'GET' })).status, 403);
  now += 3600_000;
  assert.equal((await route.handler({ url: signed, method: 'GET' })).status, 403);
  assert.equal(h.row().attachment != null, true, 'expiry never deletes the underlying file');
});

test('minting a SAS URL checks read access and requires full-size image storage', async () => {
  const h = harness({ denyRead: true });
  await h.hooks.stream(request('PATCH', { headers: { 'x-ms-file-name': 'a.txt' }, bodyBuffer: Buffer.from('x') }));
  assert.throws(
    () => h.handle('GetFileSasUrl')({ ...action({}), params: { Target: target, FileAttributeName: 'attachment' } }),
    (error) => error.status === 403,
  );
  const image = harness();
  image.hooks.beforeWrite({}, image.mapping, {
    operation: 'update',
    data: { sealed: PNG.toString('base64') },
    existing: image.row(),
  });
  assert.throws(
    () => image.handle('GetFileSasUrl')({ ...action({}), params: { Target: target, FileAttributeName: 'sealed' } }),
    /full images/,
  );
});

test('GetFileSasUrlForUpload returns the native Result wrapper and a signed PUT commits through block upload', async () => {
  const h = harness();
  const init = await h.handle('GetFileSasUrlForUpload')({
    ...action({}),
    params: { Target: target, FileAttributeName: 'attachment', FileName: 'sas.txt' },
  });
  const { SasUrl, FileContinuationToken } = init.body.Result;
  const route = h.routes.find((entry) => entry.anonymous);
  assert.equal(
    (await route.handler({ url: new URL(SasUrl), method: 'PUT', bodyBuffer: Buffer.from('uploaded') })).status,
    201,
  );
  assert.equal(h.row().attachment, undefined, 'PUT does not implicitly commit the record column');
  const committed = await h.handle('CommitFileBlocksUpload')(
    action({ FileName: 'sas.txt', MimeType: 'text/plain', FileContinuationToken, BlockList: [b64('sas')] }),
  );
  assert.equal(committed.body.FileSizeInBytes, 8);
  const downloaded = await h.hooks.stream(request('GET', { value: true }));
  assert.equal(downloaded.body.toString(), 'uploaded');
});

test('temporary file uploads validate declared size, bind their owner, and can be deleted after commit', async () => {
  const h = harness();
  await assert.rejects(
    h.handle('InitializeTemporaryFileBlocksUpload')(action({ FileName: 'temp', FileSize: 0 })),
    /positive FileSize/,
  );
  const init = await h.handle('InitializeTemporaryFileBlocksUpload')(action({ FileName: 'temp.txt', FileSize: 4 }));
  const token = init.body.FileContinuationToken;
  assert.match(init.body.RecordId, /^[0-9a-f-]{36}$/);
  await h.handle('UploadBlock')(action({ FileContinuationToken: token, BlockId: b64('one'), BlockData: b64('temp') }));
  await assert.rejects(
    h.handle('CommitFileBlocksUpload')({
      ...action({
        FileContinuationToken: token,
        FileName: 'temp.txt',
        MimeType: 'text/plain',
        BlockList: [b64('one')],
      }),
      user: { systemuserid: DOC },
    }),
    /not valid/,
  );
  const committed = await h.handle('CommitFileBlocksUpload')(
    action({ FileContinuationToken: token, FileName: 'temp.txt', MimeType: 'text/plain', BlockList: [b64('one')] }),
  );
  assert.equal(h.store.state.dataverse.files[committed.body.FileId].data, b64('temp'));
  assert.equal((await h.handle('DeleteFile')(action({ FileId: committed.body.FileId }))).status, 204);
  assert.equal(h.store.state.dataverse.files[committed.body.FileId], undefined);
});

test('registers the file actions and signed URL functions, all unbound', () => {
  const h = harness();
  assert.deepEqual(h.ops.map((op) => op.name).sort(), [
    'CommitAnnotationBlocksUpload',
    'CommitAttachmentBlocksUpload',
    'CommitFileBlocksUpload',
    'DeleteFile',
    'DownloadBlock',
    'GetFileSasUrl',
    'GetFileSasUrlForUpload',
    'InitializeAnnotationBlocksDownload',
    'InitializeAnnotationBlocksUpload',
    'InitializeAttachmentBlocksDownload',
    'InitializeAttachmentBlocksUpload',
    'InitializeFileBlocksDownload',
    'InitializeFileBlocksUpload',
    'InitializeTemporaryFileBlocksUpload',
    'UploadBlock',
  ]);
  assert.ok(
    h.ops.every(
      (op) => op.kind === (op.name.startsWith('GetFileSas') ? 'function' : 'action') && op.binding === 'unbound',
    ),
  );
});

test('single upload stores the bytes, sets the name companion and downloads them', async () => {
  const h = harness();
  const put = await h.hooks.stream(
    request('PATCH', {
      headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': 'report.pdf' },
      bodyBuffer: Buffer.from('hello world'),
    }),
  );
  assert.equal(put.status, 204);
  assert.match(h.row().attachment, /^[0-9a-f-]{36}$/);
  assert.equal(h.row().attachment_name, 'report.pdf');
  const get = await h.hooks.stream(request('GET', { value: true }));
  assert.equal(get.status, 200);
  assert.equal(get.body.toString(), 'hello world');
  assert.equal(get.headers['x-ms-file-size'], '11');
  assert.equal(get.headers['x-ms-file-name'], 'report.pdf');
  assert.equal(get.headers['Access-Control-Expose-Headers'], 'x-ms-file-size, x-ms-file-name, mimetype');
  assert.ok(Object.hasOwn(get.headers, 'OData-Version'));
  assert.equal(
    get.headers['OData-Version'],
    undefined,
    'full file downloads omit the OData header; ranged downloads keep their explicit version',
  );
});

// @test-kind observation: recorded native chunked PATCH upload: every chunk but the last has the announced x-ms-chunk-size, a shorter one answers 416 0x80090005 and is not stored
test('chunked upload starts with a Location, takes Content-Range chunks and commits on the last one', async () => {
  const h = harness({ attachmentKB: 8192 });
  const start = await h.hooks.stream(
    request('PATCH', { search: '?x-ms-file-name=query.bin', headers: { 'x-ms-transfer-mode': 'chunked' } }),
  );
  assert.equal(start.status, 200);
  assert.equal(start.headers['x-ms-chunk-size'], '4194304');
  const location = new URL(start.headers.Location);
  assert.equal(location.origin, ORIGIN);
  const token = location.searchParams.get('sessiontoken');
  const chunkSearch = `?sessiontoken=${token}`;
  const chunk = 4194304;
  const total = chunk + 4;
  await assert.rejects(
    h.hooks.stream(
      request('PATCH', {
        search: chunkSearch,
        headers: { 'content-range': `bytes 0-3/${total}` },
        bodyBuffer: Buffer.from('abcd'),
      }),
    ),
    (error) => error.status === 416 && error.details.innerCode === '0x80090005',
  );
  const head = Buffer.alloc(chunk, 'a');
  const first = await h.hooks.stream(
    request('PATCH', {
      search: chunkSearch,
      headers: { 'content-range': `bytes 0-${chunk - 1}/${total}` },
      bodyBuffer: head,
    }),
  );
  assert.equal(first.status, 206);
  const last = await h.hooks.stream(
    request('PATCH', {
      search: chunkSearch,
      headers: { 'content-range': `bytes ${chunk}-${total - 1}/${total}` },
      bodyBuffer: Buffer.from('efgh'),
    }),
  );
  assert.equal(last.status, 204);
  assert.equal(h.row().attachment_name, 'query.bin');
  const get = await h.hooks.stream(request('GET', { value: true }));
  assert.equal(get.body.length, total);
  assert.equal(get.body.subarray(chunk).toString(), 'efgh');
  assert.ok(get.body.subarray(0, chunk).equals(head));
});

// @test-kind observation: recorded native chunked PATCH upload: a last chunk that does not follow the stored ones still completes the file (204); an unknown session token is refused
test('chunks out of order and an unknown session token are rejected', async () => {
  const h = harness();
  const start = await h.hooks.stream(
    request('PATCH', { search: '?x-ms-file-name=a.bin', headers: { 'x-ms-transfer-mode': 'chunked' } }),
  );
  const token = new URL(start.headers.Location).searchParams.get('sessiontoken');
  const outOfOrder = await h.hooks.stream(
    request('PATCH', {
      search: `?sessiontoken=${token}`,
      headers: { 'content-range': 'bytes 4-7/8' },
      bodyBuffer: Buffer.from('efgh'),
    }),
  );
  assert.equal(outOfOrder.status, 204);
  const get = await h.hooks.stream(request('GET', { value: true }));
  assert.equal(get.body.toString(), 'efgh');
  await assert.rejects(
    h.hooks.stream(
      request('PATCH', {
        search: '?sessiontoken=nope',
        headers: { 'content-range': 'bytes 0-3/8' },
        bodyBuffer: Buffer.from('abcd'),
      }),
    ),
    (error) => error.status === 400,
  );
});

test('ranged download returns 206 with the slice and the chunk size', async () => {
  const h = harness();
  await h.hooks.stream(
    request('PATCH', { headers: { 'x-ms-file-name': 'a.txt' }, bodyBuffer: Buffer.from('0123456789') }),
  );
  const part = await h.hooks.stream(request('GET', { value: true, headers: { range: 'bytes=2-4' } }));
  assert.equal(part.status, 206);
  assert.equal(part.body.toString(), '234');
  assert.equal(part.headers['x-ms-chunk-size'], '4194304');
  assert.equal(part.headers['OData-Version'], '4.0');
  const tail = await h.hooks.stream(request('GET', { value: true, headers: { range: 'bytes=8-' } }));
  assert.equal(tail.body.toString(), '89');
});

test('inline ranges and blocks decode only their base64 groups, even with stale file size metadata', async (t) => {
  const h = harness();
  const bytes = Buffer.alloc(65536);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  await h.hooks.stream(request('PATCH', { headers: { 'x-ms-file-name': 'a.bin' }, bodyBuffer: bytes }));
  const entry = h.store.state.dataverse.files[h.row().attachment];
  entry.size = 1;
  const init = await h.handle('InitializeFileBlocksDownload')(
    action({ Target: target, FileAttributeName: 'attachment' }),
  );
  const token = init.body.FileContinuationToken;
  const from = Buffer.from;
  let decoded = 0;
  t.mock.method(Buffer, 'from', (...args) => {
    const result = from(...args);
    if (args[1] === 'base64') decoded += result.length;
    return result;
  });
  const range = (spec) => h.hooks.stream(request('GET', { value: true, headers: { range: spec } }));
  const part = await range('bytes=4097-4124');
  assert.deepEqual(part.body, bytes.subarray(4097, 4125));
  assert.equal(part.headers['Content-Range'], 'bytes 4097-4124/65536');
  assert.ok(decoded <= part.body.length + 4, `decoded ${decoded} bytes for a 28-byte range`);
  decoded = 0;
  const block = await h.handle('DownloadBlock')(
    action({ FileContinuationToken: token, Offset: 65530, BlockLength: 99 }),
  );
  assert.equal(block.body.Data, bytes.subarray(65530).toString('base64'));
  assert.ok(decoded <= 10, `decoded ${decoded} bytes for a 6-byte block`);
  decoded = 0;
  assert.deepEqual((await h.hooks.stream(request('GET', { value: true }))).body, bytes);
  assert.equal(decoded, bytes.length, 'a whole download decodes once');

  // A changed legacy value can include whitespace and URL-safe characters accepted by the original decoder.
  entry.data = '  -_8A\nAQID BA==';
  const legacy = from(entry.data, 'base64');
  const tail = await range('bytes=2-');
  assert.equal(tail.headers['x-ms-file-size'], String(legacy.length));
  assert.deepEqual(tail.body, legacy.subarray(2));
});

test('block messages upload in BlockList order, download by block, and DeleteFile clears the column', async () => {
  const h = harness();
  const init = await h.handle('InitializeFileBlocksUpload')(
    action({ Target: target, FileName: 'blocks.txt', FileAttributeName: 'attachment' }),
  );
  assert.equal(init.status, 200);
  assert.equal(
    init.body['@odata.context'],
    `${ORIGIN}/api/data/${VERSION}/$metadata#Microsoft.Dynamics.CRM.InitializeFileBlocksUploadResponse`,
  );
  const token = init.body.FileContinuationToken;
  const id1 = b64('block-0001'),
    id2 = b64('block-0002');
  assert.equal(
    (await h.handle('UploadBlock')(action({ BlockId: id1, BlockData: b64('first-'), FileContinuationToken: token })))
      .status,
    204,
  );
  assert.equal(
    (await h.handle('UploadBlock')(action({ BlockId: id2, BlockData: b64('second'), FileContinuationToken: token })))
      .status,
    204,
  );
  await assert.rejects(
    h.handle('UploadBlock')(action({ BlockId: b64('short'), BlockData: b64('x'), FileContinuationToken: token })),
    (error) => error.status === 400,
  );
  const commit = await h.handle('CommitFileBlocksUpload')(
    action({ FileName: 'blocks.txt', MimeType: 'text/plain', BlockList: [id2, id1], FileContinuationToken: token }),
  );
  assert.equal(commit.body.FileSizeInBytes, 12);
  const fileId = commit.body.FileId;
  assert.equal(h.row().attachment, fileId);
  const get = await h.hooks.stream(request('GET', { value: true }));
  assert.equal(get.body.toString(), 'secondfirst-');

  const download = await h.handle('InitializeFileBlocksDownload')(
    action({ Target: target, FileAttributeName: 'attachment' }),
  );
  assert.equal(download.body.FileSizeInBytes, 12);
  assert.equal(download.body.IsChunkingSupported, true);
  const block = await h.handle('DownloadBlock')(
    action({ Offset: 6, BlockLength: 5, FileContinuationToken: download.body.FileContinuationToken }),
  );
  assert.equal(Buffer.from(block.body.Data, 'base64').toString(), 'first');

  assert.equal((await h.handle('DeleteFile')(action({ FileId: fileId }))).status, 204);
  assert.equal(h.row().attachment, null);
  assert.equal(h.row().attachment_name, null);
  assert.equal(h.store.state.dataverse.files[fileId], undefined);
});

test('files over MaxSizeInKB fail with the attachment size error', async () => {
  const h = harness();
  const tooBig = Buffer.alloc(64 * 1024 + 1, 1);
  await assert.rejects(
    h.hooks.stream(request('PATCH', { headers: { 'x-ms-file-name': 'big.bin' }, bodyBuffer: tooBig })),
    (error) =>
      error.status === 400 &&
      error.details.innerCode === '0x80044a02' &&
      error.message === 'Attachment file size is too big.',
  );
  assert.equal(h.row().attachment, undefined);
});

test('images store and return base64, serve full and thumbnail bytes and honour CanStoreFullImage', async () => {
  const h = harness();
  const put = await h.hooks.stream(
    request('PATCH', { segment: 'photo', headers: { 'x-ms-file-name': 'p.png' }, bodyBuffer: PNG }),
  );
  assert.equal(put.status, 204);
  const full = await h.hooks.stream(request('GET', { segment: 'photo', value: true, search: '?size=full' }));
  assert.equal(full.status, 200);
  assert.deepEqual(full.body, PNG);
  assert.equal(full.headers.mimetype, 'image/png');

  await h.hooks.stream(
    request('PATCH', { segment: 'sealed', headers: { 'x-ms-file-name': 's.png' }, bodyBuffer: PNG }),
  );
  assert.equal(
    (await h.hooks.stream(request('GET', { segment: 'sealed', value: true, search: '?size=full' }))).status,
    204,
  );
  assert.deepEqual((await h.hooks.stream(request('GET', { segment: 'sealed', value: true }))).body, PNG);
});

// @test-kind observation: hosted session F2 thumbs runs a and b (the dataverse: reads of each image column): the organization $value read answers the same thumbnail bytes as the portal (a square of the shorter side, the source format kept), size=full the upload
test('the organization image $value read answers the thumbnail, size=full the stored bytes', async () => {
  const h = harness();
  const image = new PNG_CODEC({ width: 300, height: 100 });
  for (let i = 0; i < 300 * 100; i++) image.data.set([i % 251, (i >> 3) % 256, 90, 255], i * 4);
  const original = PNG_CODEC.sync.write(image);
  await h.hooks.stream(
    request('PATCH', { segment: 'photo', headers: { 'x-ms-file-name': 'wide.png' }, bodyBuffer: original }),
  );
  const thumb = await h.hooks.stream(request('GET', { segment: 'photo', value: true }));
  assert.deepEqual(Buffer.from(thumb.body), pngThumbnail(original));
  const decoded = PNG_CODEC.sync.read(Buffer.from(thumb.body));
  assert.deepEqual([decoded.width, decoded.height], [100, 100]);
  const full = await h.hooks.stream(request('GET', { segment: 'photo', value: true, search: '?size=full' }));
  assert.deepEqual(Buffer.from(full.body), original);
});

test('an image thumbnail sends no file headers, while size=full keeps them', async () => {
  const h = harness();
  await h.hooks.stream(request('PATCH', { segment: 'photo', headers: { 'x-ms-file-name': 'p.png' }, bodyBuffer: PNG }));
  const thumb = await h.hooks.stream(request('GET', { segment: 'photo', value: true }));
  assert.equal(thumb.status, 200);
  for (const name of [
    'x-ms-file-size',
    'x-ms-file-name',
    'mimetype',
    'content-disposition',
    'access-control-expose-headers',
  ])
    assert.equal(thumb.headers[name], undefined, name);
  const full = await h.hooks.stream(request('GET', { segment: 'photo', value: true, search: '?size=full' }));
  assert.equal(full.headers.mimetype, 'image/png');
});

test('image upload checks the decoded size and the magic bytes', async () => {
  const h = harness();
  await assert.rejects(
    h.hooks.stream(
      request('PATCH', { segment: 'photo', headers: { 'x-ms-file-name': 't.txt' }, bodyBuffer: Buffer.from('hello') }),
    ),
    (error) => error.status === 400 && error.details.innerCode === '0x80072553',
  );
  const oversize = Buffer.concat([PNG, Buffer.alloc(11 * 1024 * 1024)]);
  await assert.rejects(
    h.hooks.stream(
      request('PATCH', { segment: 'photo', headers: { 'x-ms-file-name': 'huge.png' }, bodyBuffer: oversize }),
    ),
    (error) =>
      error.details.innerCode === '0x80072553' &&
      error.message ===
        'Error occured when processing image. Reason: File size is too big. MaxSize: 10 MB, Uploaded filesize: 11 MB.',
  );
});

test('beforeWrite stores base64 image values and rejects a non-primary image on create', () => {
  const h = harness();
  const data = { name: 'New', entityimage: PNG.toString('base64') };
  h.hooks.beforeWrite(request('POST'), h.mapping, { operation: 'create', data });
  const fileId = data.entityimage;
  assert.match(fileId, /^[0-9a-f-]{36}$/);
  assert.equal(h.store.state.dataverse.files[fileId].mimeType, 'image/png');

  assert.throws(
    () =>
      h.hooks.beforeWrite(request('POST'), h.mapping, { operation: 'create', data: { photo: PNG.toString('base64') } }),
    (error) =>
      error.status === 400 &&
      error.details.innerCode === '0x80090487' &&
      error.message ===
        'Non-primary image attribute photo of entity document is not allowed to upload during Create operation.',
  );
});

test('project returns the image as base64 with its companion columns and leaves file columns as ids', async () => {
  const h = harness();
  await h.hooks.stream(request('PATCH', { segment: 'photo', headers: { 'x-ms-file-name': 'p.png' }, bodyBuffer: PNG }));
  await h.hooks.stream(request('PATCH', { headers: { 'x-ms-file-name': 'a.txt' }, bodyBuffer: Buffer.from('x') }));
  const formatted = { documentid: DOC, name: 'Invoice', photo: 'raw', attachment: h.row().attachment };
  h.hooks.project(request('GET'), h.mapping, formatted);
  assert.equal(formatted.photo, PNG.toString('base64'));
  assert.equal(formatted.photoid, h.row().photo);
  assert.match(formatted.photo_url, /^\/Image\/download\.aspx\?Entity=document&Attribute=photo&Id=/);
  assert.equal(formatted.attachment, h.row().attachment);
});

test('upload and delete need update, download needs read', async () => {
  const denied = harness({ denyUpdate: true });
  await assert.rejects(
    denied.hooks.stream(request('PATCH', { headers: { 'x-ms-file-name': 'a.txt' }, bodyBuffer: Buffer.from('x') })),
    (error) => error.status === 403,
  );
  assert.deepEqual(denied.operations, ['update']);

  const readOnly = harness({ denyRead: true });
  await readOnly.hooks.stream(
    request('PATCH', { headers: { 'x-ms-file-name': 'a.txt' }, bodyBuffer: Buffer.from('x') }),
  );
  await assert.rejects(readOnly.hooks.stream(request('GET', { value: true })), (error) => error.status === 403);
});

test('DELETE on the property clears the column; other columns and routes pass through', async () => {
  const h = harness();
  await h.hooks.stream(request('PATCH', { headers: { 'x-ms-file-name': 'a.txt' }, bodyBuffer: Buffer.from('x') }));
  assert.equal((await h.hooks.stream(request('DELETE'))).status, 204);
  assert.equal(h.row().attachment, null);
  assert.equal(await h.hooks.stream(request('GET', { segment: 'name' })), undefined);
  assert.equal(await h.hooks.stream(request('GET', { set: 'unknowns' })), undefined);
});

const NEW_ID = '6f1d7c1e-0000-4000-8000-000000000002';
const SIXTEEN_MINUTES = 16 * 60 * 1000;

// A write that waits for open() and then throws, so the store rolls it back; failed settles once the transaction
// rejected with that error (the cases below depend on the rollback having happened).
function rolledBackWrite(store) {
  let open;
  const gate = new Promise((resolve) => {
    open = resolve;
  });
  const failed = assert.rejects(
    store.transact(async () => {
      await gate;
      throw new Error('boom');
    }),
    /boom/,
  );
  return { open, failed };
}

test('DELETE after a rolled-back write clears the live row, not a detached copy', async () => {
  const h = harness();
  await h.hooks.stream(request('PATCH', { headers: { 'x-ms-file-name': 'a.txt' }, bodyBuffer: Buffer.from('x') }));
  const fileId = h.row().attachment;
  const write = rolledBackWrite(h.store);
  const cleared = h.hooks.stream(request('DELETE'));
  write.open();
  await write.failed;
  assert.equal((await cleared).status, 204);
  assert.equal(h.row().attachment, null);
  assert.equal(h.row().attachment_name, null);
  assert.equal(h.store.state.dataverse.files[fileId], undefined);
});

test('DeleteFile after a rolled-back write clears the live column, not a detached copy', async () => {
  const h = harness();
  await h.hooks.stream(request('PATCH', { headers: { 'x-ms-file-name': 'a.txt' }, bodyBuffer: Buffer.from('x') }));
  const fileId = h.row().attachment;
  const write = rolledBackWrite(h.store);
  const deleted = h.handle('DeleteFile')(action({ FileId: fileId }));
  write.open();
  await write.failed;
  assert.equal((await deleted).status, 204);
  assert.equal(h.row().attachment, null);
  assert.equal(h.row().attachment_name, null);
});

test('an image set on create is deletable once afterWrite gives the record its id', async () => {
  const h = harness();
  const data = { name: 'New', entityimage: PNG.toString('base64') };
  h.hooks.beforeWrite(request('POST'), h.mapping, { operation: 'create', data });
  const fileId = data.entityimage;
  h.store.state.tables.document.push({ documentid: NEW_ID, ...data });
  h.hooks.afterWrite(request('POST'), h.mapping, { operation: 'create', id: NEW_ID });
  assert.equal(h.store.state.dataverse.files[fileId].recordId, NEW_ID);
  assert.equal((await h.handle('DeleteFile')(action({ FileId: fileId }))).status, 204);
  assert.equal(h.store.state.tables.document.find((r) => r.documentid === NEW_ID).entityimage, null);
});

// Live cov3-writes/1797638260214 writes.blocks-upload-exactly-4mb: the blocks are taken and the commit is refused.
test('CommitFileBlocksUpload refuses blocks that together pass MaxSizeInKB', async () => {
  const h = harness();
  const token = (
    await h.handle('InitializeFileBlocksUpload')(
      action({ Target: target, FileName: 'big.bin', FileAttributeName: 'attachment' }),
    )
  ).body.FileContinuationToken;
  const data = Buffer.alloc(40 * 1024, 1).toString('base64');
  const upload = (blockId) =>
    h.handle('UploadBlock')(action({ BlockId: b64(blockId), BlockData: data, FileContinuationToken: token }));
  assert.equal((await upload('block-0001')).status, 204);
  assert.equal((await upload('block-0002')).status, 204);
  await assert.rejects(
    h.handle('CommitFileBlocksUpload')(
      action({ FileName: 'big.bin', BlockList: [b64('block-0001'), b64('block-0002')], FileContinuationToken: token }),
    ),
    (error) =>
      error.status === 400 &&
      error.details.innerCode === '0x80044a02' &&
      error.message === 'Attachment file size is too big.',
  );
  assert.equal(h.row().attachment, undefined);
});

// @test-kind observation: live cov5-writes-idle/1797648590083 writes.r5-blocks-session-idle.* used a block upload, an opened but
// empty upload and a download session after 16 idle minutes
test('block upload and download sessions are still usable after sixteen idle minutes', async (t) => {
  const h = harness();
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const open = async () =>
    (
      await h.handle('InitializeFileBlocksUpload')(
        action({ Target: target, FileName: 'a.bin', FileAttributeName: 'attachment' }),
      )
    ).body.FileContinuationToken;
  const started = await open();
  const empty = await open();
  const upload = (token) =>
    h.handle('UploadBlock')(action({ BlockId: b64('block-0001'), BlockData: b64('x'), FileContinuationToken: token }));
  assert.equal((await upload(started)).status, 204);
  now += SIXTEEN_MINUTES;
  assert.equal((await upload(empty)).status, 204);
  const commit = (token) =>
    h.handle('CommitFileBlocksUpload')(
      action({ FileName: 'a.bin', BlockList: [b64('block-0001')], FileContinuationToken: token }),
    );
  assert.equal((await commit(started)).status, 200);
  const download = (
    await h.handle('InitializeFileBlocksDownload')(action({ Target: target, FileAttributeName: 'attachment' }))
  ).body.FileContinuationToken;
  now += SIXTEEN_MINUTES;
  const block = await h.handle('DownloadBlock')(action({ FileContinuationToken: download, Offset: 0, BlockLength: 1 }));
  assert.equal(Buffer.from(block.body.Data, 'base64').toString(), 'x');
});

// @test-kind observation: live cov5-writes/1797648510646 writes.r5-blocks-token-after-commit: the token stays open after a commit,
// the committed blocks are gone and new blocks commit into a file of their own
test('a block upload token commits again with new blocks after a commit', async () => {
  const h = harness();
  const token = (
    await h.handle('InitializeFileBlocksUpload')(
      action({ Target: target, FileName: 'first.txt', FileAttributeName: 'attachment' }),
    )
  ).body.FileContinuationToken;
  const upload = (text) =>
    h.handle('UploadBlock')(action({ BlockId: b64('block-01'), BlockData: b64(text), FileContinuationToken: token }));
  const commit = (name) =>
    h.handle('CommitFileBlocksUpload')(
      action({ FileName: name, BlockList: [b64('block-01')], FileContinuationToken: token }),
    );
  await upload('one');
  const first = (await commit('first.txt')).body.FileId;
  await assert.rejects(
    commit('first.txt'),
    (error) =>
      error.status === 400 &&
      error.details.innerCode === '0x80090006' &&
      error.message.startsWith('Commit file operation failed.'),
  );
  assert.equal((await upload('two')).status, 204);
  const second = (await commit('second.txt')).body.FileId;
  assert.notEqual(second, first);
  assert.equal(h.row().attachment, second);
  assert.equal(h.row().attachment_name, 'second.txt');
});

// @test-kind observation: live cov5-writes/1797648510646 writes.r5-blocks-blockid-shapes (.long, .text) refuse an empty, an over-64-byte
// and a non-base64 BlockId unnamed, and later blocks of one length are taken
test('a BlockId that is empty, no base64 or over 64 bytes fails unnamed and leaves the session as it was', async () => {
  const h = harness();
  const token = (
    await h.handle('InitializeFileBlocksUpload')(
      action({ Target: target, FileName: 'a.txt', FileAttributeName: 'attachment' }),
    )
  ).body.FileContinuationToken;
  const upload = (BlockId) =>
    h.handle('UploadBlock')(action({ BlockId, BlockData: b64('x'), FileContinuationToken: token }));
  for (const BlockId of ['', b64('x'.repeat(65)), 'block-0001'])
    await assert.rejects(
      upload(BlockId),
      (error) =>
        error.status === 400 &&
        error.details.innerCode === '0x80040216' &&
        error.message === 'An unexpected error occurred.',
    );
  assert.equal((await upload(b64('block-01'))).status, 204);
  assert.equal((await upload(b64('block-02'))).status, 204);
});

// @test-kind observation: live cov5-writes/1797648510646 writes.r5-blocks-token-wrong-mode takes a block with a download token and
// refuses a download with an upload token unnamed
test('a download token takes a block without storing it, an upload token fails a download unnamed', async () => {
  const h = harness();
  await h.hooks.stream(request('PATCH', { headers: { 'x-ms-file-name': 'a.txt' }, bodyBuffer: Buffer.from('kept') }));
  const kept = h.row().attachment;
  const download = (
    await h.handle('InitializeFileBlocksDownload')(action({ Target: target, FileAttributeName: 'attachment' }))
  ).body.FileContinuationToken;
  const upload = (
    await h.handle('InitializeFileBlocksUpload')(
      action({ Target: target, FileName: 'b.txt', FileAttributeName: 'attachment' }),
    )
  ).body.FileContinuationToken;
  const taken = await h.handle('UploadBlock')(
    action({ BlockId: b64('block-01'), BlockData: b64('lost'), FileContinuationToken: download }),
  );
  assert.equal(taken.status, 204);
  assert.equal(h.row().attachment, kept);
  await assert.rejects(
    h.handle('DownloadBlock')(action({ FileContinuationToken: upload, Offset: 0, BlockLength: 1 })),
    (error) =>
      error.status === 400 &&
      error.details.innerCode === '0x80040216' &&
      error.message === 'An unexpected error occurred.',
  );
  const block = await h.handle('DownloadBlock')(action({ FileContinuationToken: download, Offset: 0, BlockLength: 4 }));
  assert.equal(Buffer.from(block.body.Data, 'base64').toString(), 'kept');
});

// @test-kind observation: the missing-file text follows live operations-actions DeleteFile.absent
test('DeleteFile takes an uppercase braced FileId and answers 404 for prototype keys', async () => {
  const h = harness();
  await h.hooks.stream(request('PATCH', { headers: { 'x-ms-file-name': 'a.txt' }, bodyBuffer: Buffer.from('x') }));
  const fileId = h.row().attachment;
  assert.equal((await h.handle('DeleteFile')(action({ FileId: `{${fileId.toUpperCase()}}` }))).status, 204);
  assert.equal(h.row().attachment, null);
  await assert.rejects(
    h.handle('DeleteFile')(action({ FileId: '__proto__' })),
    (error) => error.status === 404 && error.message === "Entity 'fileattachment' With Id = __proto__ Does Not Exist",
  );
});

test('an inverted Range is 416 and a 206 exposes x-ms-chunk-size', async () => {
  const h = harness();
  await h.hooks.stream(
    request('PATCH', { headers: { 'x-ms-file-name': 'a.txt' }, bodyBuffer: Buffer.from('0123456789') }),
  );
  await assert.rejects(
    h.hooks.stream(request('GET', { value: true, headers: { range: 'bytes=5-2' } })),
    (error) => error.status === 416,
  );
  const part = await h.hooks.stream(request('GET', { value: true, headers: { range: 'bytes=2-4' } }));
  assert.match(part.headers['Access-Control-Expose-Headers'], /x-ms-chunk-size/);
});

test('a replaced image is released by afterWrite, so a write that never lands keeps the old image', async () => {
  const h = harness();
  const seed = { entityimage: PNG.toString('base64') };
  h.hooks.beforeWrite(request('POST'), h.mapping, { operation: 'create', data: seed });
  const oldId = seed.entityimage;
  h.store.state.dataverse.files[oldId].recordId = DOC; // a stored image carries its record id once created
  h.row().entityimage = oldId;
  const data = { entityimage: PNG.toString('base64') };
  h.hooks.beforeWrite(request('PATCH'), h.mapping, { operation: 'update', data, existing: h.row() });
  assert.ok(h.store.state.dataverse.files[oldId], 'the old image stays until the write is applied');
  h.row().entityimage = data.entityimage;
  h.hooks.afterWrite(request('PATCH'), h.mapping, { operation: 'update', id: DOC });
  assert.equal(h.store.state.dataverse.files[oldId], undefined);
  assert.ok(h.store.state.dataverse.files[data.entityimage]);
});

test('project looks the stored rows up once per call, not once per formatted row', () => {
  const h = harness();
  const ids = [DOC, '6f1d7c1e-0000-4000-8000-000000000003', '6f1d7c1e-0000-4000-8000-000000000004'];
  h.store.state.tables.document.push({ documentid: ids[1], name: 'B' }, { documentid: ids[2], name: 'C' });
  const real = h.store.tableRows.bind(h.store);
  let reads = 0;
  h.store.tableRows = (name) => {
    reads += 1;
    return real(name);
  };
  h.hooks.project(
    request('GET'),
    h.mapping,
    ids.map((id) => ({ documentid: id, photo: 'raw' })),
  );
  assert.equal(reads, 1);
});

test('project reads only the stored rows of the page, and none for rows that name no image', () => {
  const h = harness();
  const id = (number) => `6f1d7c1e-0000-4000-8000-${String(number).padStart(12, '0')}`;
  const rows = Array.from({ length: 500 }, (_, index) => ({ documentid: id(index + 1), name: `Row ${index}` }));
  rows[7].photo = 'aaaaaaaa-0000-4000-8000-0000000000f7';
  let reads = 0;
  const counted = new Proxy(rows, {
    get(target, key) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads += 1;
      return Reflect.get(target, key);
    },
  });
  h.store.tableRows = () => counted;
  const page = (row) => h.hooks.project(request('GET'), h.mapping, [row], { lead: id(8) });
  page({ documentid: id(8), name: 'Row 7' });
  assert.equal(reads, 0);
  // The first page that shows images may read the table once, for its index.
  page({ documentid: id(8), photo: 'raw' });
  reads = 0;
  for (const number of [8, 9, 400]) page({ documentid: id(number), photo: 'raw' });
  assert.ok(reads < 50, `${reads} rows read for three rows`);
});

test('the six actions carry CSDL fragments that name their parameter and response types', () => {
  const h = harness();
  for (const op of h.ops) assert.equal(typeof op.csdl, 'string', `${op.name} has csdl`);
  const csdl = h.ops.map((op) => op.csdl).join('\n');
  for (const name of [
    'InitializeFileBlocksUploadResponse',
    'CommitFileBlocksUploadResponse',
    'InitializeFileBlocksDownloadResponse',
    'DownloadBlockResponse',
  ]) {
    assert.match(csdl, new RegExp(`<ComplexType Name="${name}">`));
  }
  for (const name of [
    'InitializeFileBlocksUpload',
    'UploadBlock',
    'CommitFileBlocksUpload',
    'InitializeFileBlocksDownload',
    'DownloadBlock',
    'DeleteFile',
  ]) {
    assert.match(csdl, new RegExp(`<Action Name="${name}">`));
  }
  assert.match(csdl, /<Parameter Name="FileId" Type="Edm\.Guid" Nullable="false" \/>/);
});

test('reset(api) ends the open upload sessions, so their continuation tokens stop working', async () => {
  const h = harness();
  const init = await h.handle('InitializeFileBlocksUpload')(
    action({ Target: target, FileName: 'a.bin', FileAttributeName: 'attachment' }),
  );
  const token = init.body.FileContinuationToken;
  await reset(h.api);
  await assert.rejects(
    h.handle('UploadBlock')(action({ BlockId: b64('block-0001'), BlockData: b64('x'), FileContinuationToken: token })),
    (error) => error.status === 400,
  );
});

test('a never-set or deleted file column answers 404 with the attachment message; an image column answers 204', async () => {
  const h = harness();
  const message = `No file attachment found for attribute: attachment EntityId: ${DOC}.`;
  const unset = () => h.hooks.stream(request('GET', { value: true }));
  await assert.rejects(
    unset(),
    (error) => error.status === 404 && error.details.innerCode === '0x80040217' && error.message === message,
  );
  await h.hooks.stream(request('PATCH', { headers: { 'x-ms-file-name': 'a.txt' }, bodyBuffer: Buffer.from('abc') }));
  await h.hooks.stream(request('DELETE'));
  await assert.rejects(unset(), (error) => error.status === 404);
  assert.equal((await h.hooks.stream(request('GET', { segment: 'photo', value: true }))).status, 204);
});

test('a satisfiable range carries Content-Range; a start past the end is 416 with the chunk-range code', async () => {
  const h = harness();
  await h.hooks.stream(
    request('PATCH', { headers: { 'x-ms-file-name': 'a.txt' }, bodyBuffer: Buffer.from('0123456789') }),
  );
  const part = await h.hooks.stream(request('GET', { value: true, headers: { range: 'bytes=2-4' } }));
  assert.equal(part.headers['Content-Range'], 'bytes 2-4/10');
  await assert.rejects(
    h.hooks.stream(request('GET', { value: true, headers: { range: 'bytes=99999-100000' } })),
    (error) =>
      error.status === 416 &&
      error.details.innerCode === '0x80090000' &&
      error.message === 'Chunk range used in this call is either not valid or it is bigger than allowed 4 MB.',
  );
});

// A zero BlockLength reads to the end: live cov2-writes/1797636111104 writes.blocks-download-zero-length answered the whole file.
test('DownloadBlock with a negative Offset or a zero BlockLength answers the whole file', async () => {
  const h = harness();
  await h.hooks.stream(
    request('PATCH', { headers: { 'x-ms-file-name': 'a.txt' }, bodyBuffer: Buffer.from('0123456789') }),
  );
  const init = await h.handle('InitializeFileBlocksDownload')(
    action({ Target: target, FileAttributeName: 'attachment' }),
  );
  const token = init.body.FileContinuationToken;
  const whole = await h.handle('DownloadBlock')(action({ Offset: -1, BlockLength: 16, FileContinuationToken: token }));
  assert.equal(Buffer.from(whole.body.Data, 'base64').toString(), '0123456789');
  const rest = await h.handle('DownloadBlock')(action({ Offset: 0, BlockLength: 0, FileContinuationToken: token }));
  assert.equal(Buffer.from(rest.body.Data, 'base64').toString(), '0123456789');
});

test('a record write of bytes that are not an image is 0x80040203; malformed base64 is 0x80048d19 quoting the literal', () => {
  const h = harness();
  const write = (value) =>
    h.hooks.beforeWrite({}, h.mapping, { operation: 'update', data: { photo: value }, existing: h.row() });
  assert.throws(
    () => write(b64('not an image')),
    (error) =>
      error.status === 400 && error.details.innerCode === '0x80040203' && error.message === 'Invalid argument.',
  );
  assert.throws(
    () => write('!invalid!'),
    (error) =>
      error.status === 400 &&
      error.details.innerCode === '0x80048d19' &&
      error.message.includes("Cannot convert the literal '!invalid!' to the expected type 'Edm.Binary'"),
  );
  assert.doesNotThrow(() => write(PNG.toString('base64')));
});

test('the extension route takes file and image property and value routes with the raw body, and declines the rest', async () => {
  const h = harness();
  const [{ match, handler }] = h.routes;
  const at = (segment, tail = '') => `/api/data/${VERSION}/documents(${DOC})/${segment}${tail}`;
  assert.equal(match(at('attachment'), 'PATCH'), true);
  assert.equal(match(at('photo', '/$value'), 'GET'), true);
  assert.equal(match(at('name'), 'PATCH'), false);
  const stored = await handler(
    request('PATCH', { headers: { 'x-ms-file-name': 'a.txt' }, bodyBuffer: Buffer.from('raw') }),
  );
  assert.equal(stored.status, 204);
  assert.ok(h.row().attachment, 'the raw body reached the stream hook and was stored');
  assert.deepEqual(await handler(request('GET')), { status: 200, body: { fellThrough: 'property' } });
});

test("a file column's mimetype comes from the file name's extension; Content-Type stays octet-stream", async () => {
  const h = harness();
  await h.hooks.stream(
    request('PATCH', {
      headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': 'notes.TXT' },
      bodyBuffer: Buffer.from('hi'),
    }),
  );
  assert.equal(h.store.state.dataverse.files[h.row().attachment].mimeType, 'text/plain');
  const get = await h.hooks.stream(request('GET', { value: true }));
  assert.equal(get.headers.mimetype, 'text/plain');
  await h.hooks.stream(request('PATCH', { headers: { 'x-ms-file-name': 'data.bin' }, bodyBuffer: Buffer.from('x') }));
  assert.equal((await h.hooks.stream(request('GET', { value: true }))).headers.mimetype, 'application/octet-stream');
  // A name with no extension, or one outside the map, falls back to application/octet-stream as well.
  await h.hooks.stream(
    request('PATCH', { headers: { 'x-ms-file-name': 'constructor' }, bodyBuffer: Buffer.from('x') }),
  );
  assert.equal((await h.hooks.stream(request('GET', { value: true }))).headers.mimetype, 'application/octet-stream');
});

test('the file download route answers its own errors as plain application/json', async () => {
  const h = harness();
  await assert.rejects(
    h.hooks.stream(request('GET', { value: true })),
    (error) =>
      error.status === 404 &&
      error.details.innerCode === '0x80040217' &&
      error.details.contentType === 'application/json',
  );
  await h.hooks.stream(
    request('PATCH', { headers: { 'x-ms-file-name': 'report.pdf' }, bodyBuffer: Buffer.from('hello world') }),
  );
  await assert.rejects(
    h.hooks.stream(request('GET', { value: true, headers: { range: 'bytes=99999-100000' } })),
    (error) =>
      error.status === 416 &&
      error.details.innerCode === '0x80090000' &&
      error.details.contentType === 'application/json',
  );
});

// The HTTP cases below that add rows of their own and change no metadata share one API (each is a whole Dataverse
// API); the alternate-key case declares a key before start-up and has its own.
const cleanups = [];
let shared = null;
const sharedApi = () => (shared ??= attachmentApi({ after: (fn) => cleanups.push(fn) }));
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

// Rows a message creates go through the records create rules: appendTo on the regarding row, then append on the note
// (recorded order of the two for a create, 2026-12-23).
test('a block-committed note needs appendTo on the regarding row and append on the note', async (t) => {
  const h = await sharedApi();
  const principals = h.server.organization.api.principals,
    authorize = principals.authorize;
  const seen = [];
  let withheld = 'appendto:fx_widget';
  principals.authorize = (options) => {
    seen.push(`${options.operation}:${options.entity}`);
    if (seen.at(-1) === withheld) throw new DataError(`Principal is missing ${withheld}.`, 403, 'PrivilegeDenied');
    return authorize.call(principals, options);
  };
  t.after(() => {
    principals.authorize = authorize;
  });
  const committed = await h.blocks('Annotation', ['regarded'], { FileName: 'r.txt' });
  assert.equal(committed.status, 403, JSON.stringify(committed.json));
  assert.equal(seen.at(-1), 'appendto:fx_widget', seen.join());
  withheld = 'append:annotation';
  const unappended = await h.blocks('Annotation', ['regarded'], { FileName: 'r.txt' });
  assert.equal(unappended.status, 403, JSON.stringify(unappended.json));
  assert.deepEqual(seen.slice(-2), ['appendto:fx_widget', 'append:annotation'], seen.join());
  assert.equal(h.store.tableRows('annotation').length, 0, 'no note is stored');
});

// @test-kind observation: recorded native DeliverIncomingEmail with an empty payload names Cc, Bcc, SubmittedBy and Importance among the required parameters, so the call sends them
test("a delivered email attachment row is created with the caller's audit columns and a numeric filesize", async () => {
  const h = await sharedApi();
  const response = await h.send('emails/Microsoft.Dynamics.CRM.DeliverIncomingEmail', {
    MessageId: 'msg-f13',
    From: 'pat@sender.example.test',
    To: 'ops@receiver.example.test',
    Cc: '',
    Bcc: '',
    SubmittedBy: 'pat@sender.example.test',
    Importance: '1',
    Subject: 'Invented',
    Body: 'Invented body',
    ReceivedOn: '2026-10-19T11:00:00Z',
    Attachments: [{ filename: 'a.txt', mimetype: 'text/plain', body: b64('hello') }],
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  const [attachment] = h.store.tableRows('activitymimeattachment');
  assert.equal(attachment.filesize, 5);
  assert.equal(attachment.createdby?.id, h.appUserId);
  assert.equal(attachment.modifiedby?.id, h.appUserId);
  assert.equal(attachment.ownerid?.id, h.appUserId);
});

// createThroughPipeline is the records layer's createInternal, so admin rows and key violations follow the Web API rules.
test("an admin pipeline row with no caller gets the organization SYSTEM user's audit columns", async () => {
  const h = await sharedApi();
  const api = h.server.organization.api;
  const id = '77777777-7777-4777-8777-777777777773';
  const row = await api.change(() =>
    h.store.transact(() =>
      createThroughPipeline(api, { identity: { admin: true } }, 'fx_widget', {
        fx_widgetid: id,
        fx_name: 'Admin widget',
      }),
    ),
  );
  const system = uuidV5(h.server.organizationId, 'systemuser:SYSTEM');
  assert.equal(row.createdby?.id, system);
  assert.equal(row.modifiedby?.id, system);
  assert.equal(row.statecode, 0);
});

test("a duplicate alternate key through the pipeline answers the Web API create's 412", async (t) => {
  const h = await attachmentApi(t, {
    before: (store) => {
      store.state.mappings.fx_widget.alternateKeys = [{ name: 'fx_name_key', attributes: ['fx_name'] }];
    },
  });
  const api = h.server.organization.api;
  const web = await h.send('fx_widgets', { fx_name: 'Invented widget' });
  assert.equal(web.status, 412, JSON.stringify(web.json));
  await assert.rejects(
    api.change(() =>
      h.store.transact(() =>
        createThroughPipeline(api, { identity: { admin: true } }, 'fx_widget', { fx_name: 'Invented widget' }),
      ),
    ),
    (error) =>
      error.status === 412 && error.details.innerCode === '0x80060892' && error.message === web.json.error.message,
  );
});

// ---- Column security: a secured file column needs the field permission at every file route and block message.
const ADMIN = { systemuserid: 'aaaaaaaa-0000-4000-8000-000000000002' };
const WITH_FIELD = { systemuserid: 'aaaaaaaa-0000-4000-8000-000000000003' };
const SECRET = 'TOP SECRET TERMS';

// api.fieldSecurity as the FLS extension exposes it: canRead and canWrite take the caller, the table, the column and the record.
// Only the users in permitted hold the field permission on the secured columns.
function fieldSecurityOf({ secured, permitted }) {
  const allowed = (user, column) => !secured.includes(column) || permitted.has(user.systemuserid);
  return {
    canRead: (user, logical, column) => allowed(user, column),
    canWrite: (user, logical, column) => allowed(user, column),
  };
}

// The admin stores the secret on the row USER owns; the owner holds no field permission on the attachment column.
async function securedHarness() {
  const h = harness({ secured: ['attachment'], permitted: [ADMIN.systemuserid, WITH_FIELD.systemuserid] });
  const stored = await h.hooks.stream(
    request('PATCH', { user: ADMIN, headers: { 'x-ms-file-name': 'secret.txt' }, bodyBuffer: Buffer.from(SECRET) }),
  );
  assert.equal(stored.status, 204);
  return h;
}

const storedBytes = (h) => Buffer.from(h.store.state.dataverse.files[h.row().attachment].data, 'base64').toString();
// A refusal counts only as a DataError; a plain object thrown in its place reads as text and fails the comparison.
const statusOf = async (run) => {
  try {
    return (await run()).status;
  } catch (error) {
    return error instanceof DataError ? error.status : `not a DataError: ${error?.message ?? error}`;
  }
};

// @test-kind security: a caller without the field permission on a secured file column is refused at every file route and block message.
test('a caller without the field permission on a secured file column is refused at every file entry point', async () => {
  const h = await securedHarness();
  const fileId = h.row().attachment;
  // The refusal is the column security DataError itself: AccessDenied with the read inner code, as a column read answers.
  const refused = await h.hooks.stream(request('GET', { value: true, user: USER })).catch((error) => error);
  assert.ok(refused instanceof DataError, `not a DataError: ${refused?.message ?? refused}`);
  assert.equal(refused.status, 403);
  assert.equal(refused.code, 'AccessDenied');
  assert.equal(refused.details.innerCode, '0x8004f508');
  const admin = (name, body) => h.handle(name)(action(body, ADMIN));
  const owner = (name, body) => h.handle(name)(action(body, USER));
  // Tokens the permitted admin minted: the owner must be refused when it uses them.
  const staged = await admin('InitializeFileBlocksUpload', {
    Target: target,
    FileAttributeName: 'attachment',
    FileName: 'staged.txt',
  });
  const stagedToken = staged.body.FileContinuationToken;
  await admin('UploadBlock', { FileContinuationToken: stagedToken, BlockId: b64('block-1'), BlockData: b64('staged') });
  const downloadToken = (
    await admin('InitializeFileBlocksDownload', { Target: target, FileAttributeName: 'attachment' })
  ).body.FileContinuationToken;
  const chunkStart = await h.hooks.stream(
    request('PATCH', { user: ADMIN, headers: { 'x-ms-transfer-mode': 'chunked', 'x-ms-file-name': 'staged.txt' } }),
  );
  const chunkToken = new URL(chunkStart.headers.Location).searchParams.get('sessiontoken');
  // Reads and session starts first; the writes that change the stored bytes or the column come last, so each case sees the secret.
  const cases = {
    download: () => h.hooks.stream(request('GET', { value: true, user: USER })),
    'ranged download': () =>
      h.hooks.stream(request('GET', { value: true, user: USER, headers: { range: 'bytes=0-3' } })),
    GetFileSasUrl: () =>
      h.handle('GetFileSasUrl')({ ...action({}, USER), params: { Target: target, FileAttributeName: 'attachment' } }),
    GetFileSasUrlForUpload: () =>
      h.handle('GetFileSasUrlForUpload')({
        ...action({}, USER),
        params: { Target: target, FileAttributeName: 'attachment', FileName: 'mine.txt' },
      }),
    InitializeFileBlocksDownload: () =>
      owner('InitializeFileBlocksDownload', { Target: target, FileAttributeName: 'attachment' }),
    DownloadBlock: () => owner('DownloadBlock', { FileContinuationToken: downloadToken, Offset: 0, BlockLength: 4 }),
    DeleteFile: () => owner('DeleteFile', { FileId: fileId }),
    InitializeFileBlocksUpload: () =>
      owner('InitializeFileBlocksUpload', { Target: target, FileAttributeName: 'attachment', FileName: 'mine.txt' }),
    UploadBlock: () =>
      owner('UploadBlock', { FileContinuationToken: stagedToken, BlockId: b64('block-2'), BlockData: b64('owner') }),
    'chunked upload start': () =>
      h.hooks.stream(
        request('PATCH', { user: USER, headers: { 'x-ms-transfer-mode': 'chunked', 'x-ms-file-name': 'mine.txt' } }),
      ),
    CommitFileBlocksUpload: () =>
      owner('CommitFileBlocksUpload', { FileContinuationToken: stagedToken, BlockList: [b64('block-1')] }),
    'chunk continuation': () =>
      h.hooks.stream(
        request('PATCH', {
          user: USER,
          search: `?sessiontoken=${chunkToken}`,
          headers: { 'content-range': 'bytes 0-3/4' },
          bodyBuffer: Buffer.from('owne'),
        }),
      ),
    'single-request overwrite': () =>
      h.hooks.stream(
        request('PATCH', { user: USER, headers: { 'x-ms-file-name': 'mine.txt' }, bodyBuffer: Buffer.from('owner') }),
      ),
    'column delete': () => h.hooks.stream(request('DELETE', { user: USER })),
  };
  const failures = [];
  for (const [name, run] of Object.entries(cases)) {
    const status = await statusOf(run);
    if (status !== 403) failures.push(`${name}: ${status}`);
  }
  assert.deepEqual(failures, [], 'every entry point answers 403 to a caller without the field permission');
  assert.equal(storedBytes(h), SECRET, 'the stored bytes are unchanged');
  assert.equal(h.row().attachment, fileId, 'the column still names the stored file');
});

// @test-kind security: a signed upload URL minted by a caller that later loses the field permission stops accepting bytes.
test('a signed upload URL stops accepting bytes once its minting caller loses the field permission', async () => {
  const h = await securedHarness();
  const minted = await h.handle('GetFileSasUrlForUpload')({
    ...action({}, ADMIN),
    params: { Target: target, FileAttributeName: 'attachment', FileName: 'staged.txt' },
  });
  const signed = new URL(minted.body.Result.SasUrl);
  const route = h.routes.find((entry) => entry.anonymous);
  h.permittedIds.delete(ADMIN.systemuserid);
  const status = await statusOf(() =>
    route.handler({ url: signed, method: 'PUT', bodyBuffer: Buffer.from('late bytes') }),
  );
  assert.equal(status, 403, 'the upload URL is refused after the permission is removed');
  assert.equal(storedBytes(h), SECRET, 'the stored bytes are unchanged');
});

// @test-kind security: a continuation token minted before the field permission was removed is refused when it is used.
test('a continuation token minted before the field permission was removed is refused at use', async () => {
  const h = await securedHarness();
  const admin = (name, body) => h.handle(name)(action(body, ADMIN));
  const upload = (
    await admin('InitializeFileBlocksUpload', { Target: target, FileAttributeName: 'attachment', FileName: 'a.txt' })
  ).body.FileContinuationToken;
  const download = (await admin('InitializeFileBlocksDownload', { Target: target, FileAttributeName: 'attachment' }))
    .body.FileContinuationToken;
  h.permittedIds.delete(ADMIN.systemuserid);
  const cases = {
    UploadBlock: () =>
      admin('UploadBlock', { FileContinuationToken: upload, BlockId: b64('block-1'), BlockData: b64('x') }),
    DownloadBlock: () => admin('DownloadBlock', { FileContinuationToken: download, Offset: 0, BlockLength: 4 }),
  };
  for (const [name, run] of Object.entries(cases)) {
    assert.equal(await statusOf(run), 403, `${name} with a token minted before the permission was removed`);
  }
  assert.equal(storedBytes(h), SECRET, 'the stored bytes are unchanged');
});

// @test-kind security: a caller with the field permission on a secured file column still downloads, overwrites and deletes it.
test('a caller with the field permission on a secured file column still downloads, overwrites and deletes it', async () => {
  const h = await securedHarness();
  const read = await h.hooks.stream(request('GET', { value: true, user: ADMIN }));
  assert.equal(read.status, 200);
  assert.equal(read.body.toString(), SECRET);
  const ranged = await h.hooks.stream(
    request('GET', { value: true, user: WITH_FIELD, headers: { range: 'bytes=0-5' } }),
  );
  assert.equal(ranged.status, 206);
  assert.equal(ranged.body.toString(), 'TOP SE');
  const overwrite = await h.hooks.stream(
    request('PATCH', {
      user: WITH_FIELD,
      headers: { 'x-ms-file-name': 'replaced.txt' },
      bodyBuffer: Buffer.from('replaced'),
    }),
  );
  assert.equal(overwrite.status, 204);
  assert.equal(storedBytes(h), 'replaced');
  const removed = await h.hooks.stream(request('DELETE', { user: WITH_FIELD }));
  assert.equal(removed.status, 204);
  assert.equal(h.row().attachment, null);
});

// @test-kind observation: private live run q17w-s7 (2026-12-17): file and image ids are sequential, so ordering by the column
// follows the uploads (s.media.orderby.3.file); an image moment keeps 100 ns ticks (s.mediaapply.apply.7); a value read echoes
// the annotations it was asked for (p.single.75, .84).
test('file ids count up in SQL order, image moments keep sub-millisecond ticks and a value read echoes annotations', async () => {
  const h = harness();
  const [{ handler }] = h.routes;
  const ids = [];
  for (const name of ['a.txt', 'b.txt', 'c.txt']) {
    await handler(request('PATCH', { headers: { 'x-ms-file-name': name }, bodyBuffer: Buffer.from(name) }));
    ids.push(h.row().attachment);
  }
  assert.equal(new Set(ids).size, 3);
  assert.deepEqual(
    [...ids].sort((x, y) => (sqlGuidSortKey(x) < sqlGuidSortKey(y) ? -1 : 1)),
    ids,
  );
  await handler(request('PATCH', { segment: 'photo', headers: { 'x-ms-file-name': 'p.png' }, bodyBuffer: PNG }));
  const entry = h.store.state.dataverse.files[h.row().photo];
  assert.match(entry.ticks, /^\d{18}$/);
  assert.equal(BigInt(entry.ticks) / 10_000n, BigInt(Date.parse(entry.createdOn)) + 62_135_596_800_000n);
  const read = await handler({ ...request('GET', { value: true }), prefer: { annotations: '*' } });
  assert.equal(read.status, 200);
  assert.equal(read.headers['Preference-Applied'], 'odata.include-annotations="*"');
  const plain = await handler(request('GET', { value: true }));
  assert.equal(plain.headers?.['Preference-Applied'], undefined);
});
