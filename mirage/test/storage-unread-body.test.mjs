// @test-kind contract: a storage body that a request does not read to its end leaves no open file behind. Node ends the process when it collects an open file handle, so one such request would stop the runtime.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createBlobStore } from '../lib/azure-blob-store.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { handlePortalFileApi } from '../lib/portal-file-api.mjs';
import { createLocalDiskStorage } from '../lib/storage-local-disk.mjs';
import { releaseBody } from '../lib/storage-provider.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import { startEndpoints } from './support/azure-endpoints.mjs';

const MB = 1024 * 1024;
const NOTE = '4f000000-0000-4000-8000-000000000060';
const KEY = `invented-files/${NOTE}/large.txt`;

async function folder(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'unread-body-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(directory));
  return directory;
}
/**
 * Follows every file handle that is opened from now on. The returned function resolves once all of them are closed;
 * opened: false says that the request must not have opened any.
 */
function followHandles(t) {
  const handles = [],
    open = fs.open;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    handles.push(handle);
    return handle;
  });
  return async ({ opened = true } = {}) => {
    assert.equal(handles.length > 0, opened, opened ? 'the request opened a file' : 'the request opened no file');
    const guard = Date.now() + 10_000;
    while (handles.some(({ fd }) => fd !== -1) && Date.now() < guard) await delay(5);
    assert.deepEqual(
      handles.filter(({ fd }) => fd !== -1),
      [],
      'every file is closed',
    );
  };
}
async function blobEndpoint(t) {
  const fixture = await startEndpoints(t, { stateDirectory: await folder(t) });
  await fixture.blob('PUT', '/docs?restype=container');
  const upload = await fixture.blob('PUT', '/docs/report.pdf', {
    headers: { 'x-ms-blob-type': 'BlockBlob' },
    body: Buffer.alloc(5 * MB),
  });
  assert.equal(upload.status, 201);
  return fixture;
}

test('a refused checksum range of a blob leaves no open file', async (t) => {
  const { blob } = await blobEndpoint(t);
  const closed = followHandles(t);
  const get = (range) =>
    blob('GET', '/docs/report.pdf', { headers: { 'x-ms-range': range, 'x-ms-range-get-content-md5': 'true' } });
  const refused = await get(`bytes=0-${5 * MB - 1}`);
  assert.deepEqual([refused.status, refused.headers['x-ms-error-code']], [400, 'OutOfRangeQueryParameterValue']);
  const served = await get('bytes=0-9');
  assert.deepEqual([served.status, served.bytes.length], [206, 10]);
  assert.ok(served.headers['content-md5']);
  await closed();
});

test('a blob download whose header cannot be written leaves no open file', async (t) => {
  const { blob, account, store } = await blobEndpoint(t);
  const closed = followHandles(t);
  // No request can store a line break in a header, but a state file can hold one, and Node refuses to send it.
  const entry = store.state.simulator.azureBlobs[`${account}/docs`].blobs['report.pdf'];
  entry.metadata = { note: 'a\nb' };
  assert.equal((await blob('GET', '/docs/report.pdf')).status, 500);
  entry.metadata = {};
  assert.equal((await blob('GET', '/docs/report.pdf')).bytes.length, 5 * MB, 'the endpoint keeps serving');
  // A header that the link sets is checked before the blob is opened. Azure cuts a letter to its low byte.
  const link = (name) => blob('GET', `/docs/report.pdf?rscd=${encodeURIComponent(`attachment; filename="${name}"`)}`);
  assert.equal((await link('a\nb.pdf')).status, 400);
  assert.equal((await link('Żółć.pdf')).status, 400, 'the low byte of ć is a control character');
  assert.equal((await link('Żółw.pdf')).bytes.length, 5 * MB);
  await closed();
});

test('a metadata change that cannot write the new version leaves no open file', async (t) => {
  const disk = createLocalDiskStorage({ root: await folder(t) });
  const full = Object.assign(Object.create(disk), {
    put: async (key, body, options) => {
      if (!Buffer.isBuffer(body)) throw Object.assign(new Error('The disk is full.'), { code: 'ENOSPC' });
      return disk.put(key, body, options);
    },
  });
  const blobs = createBlobStore({
    store: await new DataStore({ state: emptyState() }).init(),
    bindings: [],
    providerOf: () => full,
    defaultStorage: 'local',
  });
  await blobs.createContainer('contoso', 'docs', {});
  const accept = () => {};
  await blobs.put('contoso', 'docs', 'a.txt', Buffer.from('text'), {}, accept);
  const closed = followHandles(t);
  await assert.rejects(blobs.update('contoso', 'docs', 'a.txt', { metadata: { a: '1' } }, accept), { code: 'ENOSPC' });
  await closed();
});

test('a read of an object that is deleted while it is opened leaves no open file', async (t) => {
  const disk = createLocalDiskStorage({ root: await folder(t) });
  await disk.put('docs/a.txt', Buffer.from('text'));
  const closed = followHandles(t);
  const missing = Object.assign(new Error('The file is gone.'), { code: 'ENOENT' });
  t.mock.method(fs, 'lstat', async () => Promise.reject(missing), { times: 1 });
  await assert.rejects(disk.get('docs/a.txt'), missing);
  await closed();
});

/** The portal's file API over a real local disk: → get(address) → { status, headers, bytes }. */
async function portalFiles(t, { type = 'text/plain', sas = 'false', wrap = (disk) => disk } = {}) {
  const disk = createLocalDiskStorage({ root: await folder(t) });
  const size = 3 * MB;
  await disk.put(KEY, Buffer.alloc(size, 'a'));
  const storage = wrap(disk, size);
  const placeholder = { Name: 'large.txt', Type: type, Size: size, Url: KEY };
  const deps = {
    store: {
      clock: { now: () => 0 },
      get: async () => ({ annotationid: NOTE, filename: 'large.txt.azure.txt', notetext: '*WEB*' }),
    },
    portal: {
      settings: {
        'Site/FileManagement/EnableWebAPI': 'true',
        'Site/FileManagement/BlobStorageAccountName': 'inventedaccount',
        'Site/FileManagement/BlobStorageContainerName': 'invented-files',
        'Site/FileManagement/DownloadViaSASUri': sas,
        'Site/FileManagement/DownloadChunkSizeInKB': '1024',
      },
    },
    identity: {},
    owner: () => 'visitor',
    attachmentBody: async () => Buffer.from(JSON.stringify(placeholder)).toString('base64'),
    storage: () => storage,
    json: (res, status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    },
  };
  const handled = [];
  const server = http.createServer((req, res) => {
    const run = handlePortalFileApi(req, res, new URL(req.url, 'http://invented.localhost'), deps);
    handled.push(run.catch(() => res.destroy()));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(() => new Promise((resolve) => server.close(resolve)));
  const get = (address, onRequest = () => {}) =>
    new Promise((resolve) => {
      let status = null,
        headers = {},
        bytes = 0;
      const request = http.get({ port: server.address().port, host: '127.0.0.1', path: address, agent: false });
      request.on('response', (response) => {
        ({ statusCode: status, headers } = response);
        response.on('data', (chunk) => (bytes += chunk.length)).on('error', () => {});
      });
      request
        .on('error', () => {})
        .on('close', () => resolve(Promise.all(handled).then(() => ({ status, headers, bytes }))));
      onRequest(request);
    });
  let address = `/_api/file/download/annotation(${NOTE})/blob/$value`;
  if (sas === 'true') {
    const redirect = await get(address);
    assert.equal(redirect.status, 302);
    address = redirect.headers.location;
  }
  return { get, address };
}

test('a portal download that meets another version of the blob ends short and leaves no open file', async (t) => {
  let reads = 0;
  const replaced = (disk, size) =>
    Object.assign(Object.create(disk), {
      async get(key, options) {
        if (++reads === 2) await disk.put(KEY, Buffer.alloc(size, 'b'));
        return disk.get(key, options);
      },
    });
  const { get, address } = await portalFiles(t, { wrap: replaced });
  const closed = followHandles(t);
  const answer = await get(address);
  assert.equal(answer.status, 200);
  assert.equal(reads, 2);
  assert.ok(answer.bytes <= MB, `only bytes of the first version arrive: ${answer.bytes}`);
  await closed();
});

test('a portal download whose client left before the first read leaves no open file', async (t) => {
  for (const sas of ['false', 'true']) {
    let request = null;
    const leaving = (disk) =>
      Object.assign(Object.create(disk), {
        async get(key, options) {
          const object = await disk.get(key, options);
          const gone = new Promise((resolve) => request.on('close', resolve));
          request.destroy();
          await gone;
          await delay(50); // until the server's side has seen it
          return object;
        },
      });
    const { get, address } = await portalFiles(t, { wrap: leaving, sas });
    const closed = followHandles(t);
    assert.equal((await get(address, (sent) => (request = sent))).status, null);
    await closed();
    t.mock.restoreAll();
  }
});

test('a stored content type that is no header value leaves no open file, streamed or through the read URL', async (t) => {
  // The read URL cuts each letter to its low byte, as Azure does, and refuses a control character before it opens the blob.
  for (const [sas, name, served, opened] of [
    ['false', 'Żółć', false, true],
    ['true', 'Żółć', false, false],
    ['true', 'Żółw', true, true],
  ]) {
    const { get, address } = await portalFiles(t, { type: `text/plain; name="${name}"`, sas });
    const closed = followHandles(t);
    const { status } = await get(address);
    assert.equal(status === 200, served, `${sas} ${name}: ${status}`);
    if (!opened) assert.equal(status, 400);
    await closed({ opened });
    t.mock.restoreAll();
  }
});

test('every form of a provider body is released', async () => {
  let ended = 0;
  async function* chunks() {
    try {
      yield 'a';
      yield 'b';
    } finally {
      ended += 1;
    }
  }
  const generator = chunks();
  await generator.next();
  releaseBody(generator);
  const web = new ReadableStream({ cancel: () => (ended += 1) });
  releaseBody(web);
  await delay(1);
  assert.equal(ended, 2);
  const broken = {
    destroy() {
      throw new Error('A provider failed to end its body.');
    },
  };
  for (const body of [null, undefined, 'text', Buffer.from('text'), broken]) releaseBody(body);
});

test('a runtime survives garbage collection after refused downloads', async () => {
  const child = spawn(
    process.execPath,
    ['--expose-gc', fileURLToPath(new URL('./support/unread-body-child.mjs', import.meta.url))],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let output = '',
    errors = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (errors += chunk));
  const [code] = await once(child, 'close');
  assert.equal(code, 0, errors);
  assert.deepEqual(JSON.parse(output), { refused: 400, unwritable: true, after: 200 });
});
