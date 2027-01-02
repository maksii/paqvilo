// File and image column bytes through the storage routing extension, with a local-disk storage router and without one:
// upload, download, ranges, blocks, SAS, delete-after-commit and the orphan sweep.
// @test-kind contract: Paqvilo's own storage routing design; a rejected provider put fails the file or image write as a note's does.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { batchParts, partStatuses } from './support/batch-parts.mjs';
import { heldRow, waiters } from './support/held-row.mjs';
import { APP_ID, MODES, WIDGET, b64, routingApi, tempRoot, widgetRef } from './storage-routing-fixture.mjs';
import { readStateFile } from '../lib/state-storage.mjs';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7, 7]);
const CONTENT = Buffer.from('invented file bytes for the routing test '.repeat(64));
const widget = `fx_widgets(${WIDGET})`;
const upload = (h, bytes = CONTENT) =>
  h.call('PATCH', `${widget}/fx_doc`, bytes, {
    'content-type': 'application/octet-stream',
    'x-ms-file-name': 'invented.txt',
  });
const fileEntries = (store) =>
  Object.values(store.state.dataverse?.files ?? {}).filter((entry) => entry.entity === 'fx_widget');
const fileKeys = async (h) => (await h.blobKeys()).filter((key) => key.startsWith('files/'));
// A chunked upload sends every chunk but the last at the size its start announces in x-ms-chunk-size (4194304); a shorter
// one answers 416 0x80090005 (live open-writes chunk.short.0, chunk.mismatch.0; the announced size: earlier bb1797350530070.014).
const CHUNKED = Buffer.concat([Buffer.alloc(4194304, 'c'), CONTENT]);
const chunkSizeOf = (start) => {
  assert.equal(start.headers.get('x-ms-chunk-size'), '4194304');
  return 4194304;
};

for (const mode of MODES) {
  test(`file column upload, download, range and image column read back unchanged ${mode.label}`, async (t) => {
    const root = await tempRoot(t);
    const file = path.join(root, 'state.json');
    const h = await routingApi(t, { storage: mode.storage, root, file });
    assert.equal((await upload(h)).status, 204);
    const full = await h.call('GET', `${widget}/fx_doc/$value`);
    assert.equal(full.status, 200);
    assert.deepEqual(full.buffer, CONTENT);
    assert.equal(full.headers.get('x-ms-file-size'), String(CONTENT.length));
    const ranged = await h.call('GET', `${widget}/fx_doc/$value`, undefined, { range: 'bytes=5-20' });
    assert.equal(ranged.status, 206);
    assert.deepEqual(ranged.buffer, CONTENT.subarray(5, 21));
    assert.equal(ranged.headers.get('content-range'), `bytes 5-20/${CONTENT.length}`);
    assert.equal(
      (await h.call('GET', `${widget}/fx_doc/$value`, undefined, { range: `bytes=${CONTENT.length}-` })).status,
      416,
    );

    assert.equal((await h.call('PATCH', widget, { fx_photo: PNG.toString('base64') })).status, 204);
    const photo = await h.call('GET', `${widget}?$select=fx_photo`);
    assert.equal(photo.json.fx_photo, PNG.toString('base64'));

    const [entry] = fileEntries(h.store).filter((e) => e.column === 'fx_doc');
    assert.equal(entry.size, CONTENT.length);
    const saved = await fs.readFile(file, 'utf8');
    if (mode.storage) {
      assert.equal(entry.data, undefined);
      assert.match(entry.key, /^files\/[0-9a-f-]{36}$/);
      assert.equal(
        saved.includes(CONTENT.toString('base64').slice(0, 40)),
        false,
        'the saved state holds no file base64',
      );
      assert.equal(saved.includes(PNG.toString('base64')), false, 'the saved state holds no image base64');
      assert.equal((await fileKeys(h)).length, 2);
    } else {
      assert.equal(entry.data, CONTENT.toString('base64'));
      assert.equal(saved.includes(CONTENT.toString('base64').slice(0, 40)), true);
    }
  });

  test(`block upload commits once and replacing a file releases the old bytes after commit ${mode.label}`, async (t) => {
    const h = await routingApi(t, { storage: mode.storage });
    const init = await h.call('POST', 'InitializeFileBlocksUpload', {
      Target: widgetRef,
      FileAttributeName: 'fx_doc',
      FileName: 'blocks.txt',
    });
    assert.equal(init.status, 200, JSON.stringify(init.json));
    const token = init.json.FileContinuationToken,
      ids = [b64('block-0'), b64('block-1')];
    for (const [i, part] of ['first half, ', 'second half'].entries()) {
      assert.equal(
        (await h.call('POST', 'UploadBlock', { BlockId: ids[i], BlockData: b64(part), FileContinuationToken: token }))
          .status,
        204,
      );
    }
    const commit = await h.call('POST', 'CommitFileBlocksUpload', {
      FileName: 'blocks.txt',
      MimeType: 'text/plain',
      BlockList: ids,
      FileContinuationToken: token,
    });
    assert.equal(commit.status, 200, JSON.stringify(commit.json));
    assert.equal(commit.json.FileSizeInBytes, 23);
    assert.equal((await h.call('GET', `${widget}/fx_doc/$value`)).buffer.toString(), 'first half, second half');
    const download = await h.call('POST', 'InitializeFileBlocksDownload', {
      Target: widgetRef,
      FileAttributeName: 'fx_doc',
    });
    const block = await h.call('POST', 'DownloadBlock', {
      Offset: 6,
      BlockLength: 4,
      FileContinuationToken: download.json.FileContinuationToken,
    });
    assert.equal(Buffer.from(block.json.Data, 'base64').toString(), 'half');

    assert.equal((await upload(h, Buffer.from('replacement'))).status, 204);
    await h.settle();
    assert.equal(fileEntries(h.store).length, 1);
    if (mode.storage) assert.deepEqual(await fileKeys(h), [fileEntries(h.store)[0].key]);
  });

  // @test-kind observation: live open-writes chunk.short.0, chunk.short.1: a chunk shorter than x-ms-chunk-size that is not the
  // last answers 416 0x80090005, so the chunks follow the announced size; the SAS half is Paqvilo's own routing.
  test(`chunked and SAS uploads land as one file ${mode.label}`, async (t) => {
    const h = await routingApi(t, { storage: mode.storage });
    const start = await h.call('PATCH', `${widget}/fx_doc`, Buffer.alloc(0), {
      'x-ms-transfer-mode': 'chunked',
      'x-ms-file-name': 'chunked.txt',
    });
    assert.equal(start.status, 200);
    const location = new URL(start.headers.get('location'));
    const size = chunkSizeOf(start);
    const parts = [CHUNKED.subarray(0, size), CHUNKED.subarray(size)];
    let at = 0;
    for (const part of parts) {
      const sent = await h.call(
        'PATCH',
        `${location.pathname.replace(/^\/api\/data\/v9\.2\//, '')}${location.search}`,
        part,
        {
          'content-type': 'application/octet-stream',
          'content-range': `bytes ${at}-${at + part.length - 1}/${CHUNKED.length}`,
        },
      );
      assert.ok([204, 206].includes(sent.status), String(sent.status));
      at += part.length;
    }
    assert.deepEqual((await h.call('GET', `${widget}/fx_doc/$value`)).buffer, CHUNKED);

    const args = encodeURIComponent(JSON.stringify({ '@odata.id': widget }));
    const mint = await h.call(
      'GET',
      `GetFileSasUrlForUpload(Target=@t,FileAttributeName='fx_doc',FileName='sas.txt')?@t=${args}`,
    );
    assert.equal(mint.status, 200, JSON.stringify(mint.json));
    const put = await fetch(mint.json.Result.SasUrl, {
      method: 'PUT',
      body: Buffer.from('uploaded through a SAS URL'),
    });
    assert.equal(put.status, 201);
    const commit = await h.call('POST', 'CommitFileBlocksUpload', {
      FileName: 'sas.txt',
      MimeType: 'text/plain',
      BlockList: [b64('sas')],
      FileContinuationToken: mint.json.Result.FileContinuationToken,
    });
    assert.equal(commit.status, 200, JSON.stringify(commit.json));
    assert.equal((await h.call('GET', `${widget}/fx_doc/$value`)).buffer.toString(), 'uploaded through a SAS URL');
    await h.settle();
    assert.equal(fileEntries(h.store).length, 1);
    if (mode.storage) assert.deepEqual(await fileKeys(h), [fileEntries(h.store)[0].key]);
  });

  test(`a SAS URL downloads the file anonymously ${mode.label}`, async (t) => {
    const h = await routingApi(t, { storage: mode.storage });
    await upload(h);
    const args = encodeURIComponent(JSON.stringify({ '@odata.id': widget }));
    const mint = await h.call('GET', `GetFileSasUrl(Target=@t,FileAttributeName='fx_doc')?@t=${args}`);
    assert.equal(mint.status, 200, JSON.stringify(mint.json));
    const sas = new URL(mint.json.Result.SasUrl);
    assert.equal(sas.pathname.startsWith(mode.storage ? '/_sas/storage/' : '/_sas/files/'), true);
    const download = await fetch(sas);
    assert.equal(download.status, 200);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), CONTENT);
    assert.match(download.headers.get('content-disposition'), /filename="invented\.txt"/);
    sas.searchParams.set('sig', 'tampered');
    assert.equal((await fetch(sas)).status, 403);
  });

  test(`deleting a record removes its file entry and bytes after commit ${mode.label}`, async (t) => {
    const h = await routingApi(t, { storage: mode.storage });
    await upload(h);
    assert.equal((await h.call('PATCH', widget, { fx_photo: PNG.toString('base64') })).status, 204);
    assert.equal(fileEntries(h.store).length, 2);
    assert.equal((await h.call('DELETE', widget)).status, 204);
    await h.settle();
    assert.deepEqual(fileEntries(h.store), []);
    assert.deepEqual(await fileKeys(h), []);
  });

  test(`a failed write after the put leaves no referenced bytes and the sweep removes the orphan ${mode.label}`, async (t) => {
    const h = await routingApi(t, { storage: mode.storage });
    const save = h.store.save.bind(h.store);
    h.store.save = async () => {
      h.store.save = save;
      throw Object.assign(new Error('Invented disk failure'), { status: 500 });
    };
    const failed = await upload(h);
    assert.notEqual(failed.status, 204);
    assert.deepEqual(fileEntries(h.store), []);
    await h.settle();
    if (!mode.storage) return;
    assert.equal((await fileKeys(h)).length, 1, 'the put landed before the transaction failed');
    const swept = await h.server.organization.api.storageRouting.sweep();
    assert.equal(swept.removed, 1);
    assert.deepEqual(await fileKeys(h), []);
    assert.ok(h.diagnostics.some((d) => d.code === 'STORAGE_SWEPT'));
  });
}

const providerFailure = () =>
  Object.assign(new Error('connection refused: Endpoint=invented.invalid;SharedAccessKey=INVENTED-KEY'), {
    code: 'ProviderUnavailable',
  });
const rejectingPuts = (h) => {
  h.provider.put = async () => {
    throw providerFailure();
  };
};
// Rejects the nth provider put from now on; the puts before it reach the provider.
const failNthPut = (h, n) => {
  const put = h.provider.put;
  let calls = 0;
  h.provider.put = (...args) => {
    calls += 1;
    if (calls === n) return Promise.reject(providerFailure());
    return put(...args);
  };
};
// The note path's answer: 503 with the same envelope code and message, and no provider, key or path detail.
const assertWriteFailed = (h, res) => {
  const text = res.buffer.toString('utf8');
  assert.equal(res.status, 503, text);
  assert.equal(res.json.error.code, '0x80040216', text);
  assert.equal(
    res.json.error.message,
    'The body could not be written to its storage provider; the write was rolled back.',
  );
  for (const leak of ['INVENTED-KEY', 'Endpoint=', h.root]) assert.equal(text.includes(leak), false);
};
// Starts a chunked upload of CHUNKED in two ranges (the first at the announced chunk size) and answers the second, last range.
async function chunkedUpload(h) {
  const start = await h.call('PATCH', `${widget}/fx_doc`, Buffer.alloc(0), {
    'x-ms-transfer-mode': 'chunked',
    'x-ms-file-name': 'chunked.txt',
  });
  assert.equal(start.status, 200);
  const location = new URL(start.headers.get('location'));
  const target = `${location.pathname.replace(/^\/api\/data\/v9\.2\//, '')}${location.search}`;
  const range = (from, to) =>
    h.call('PATCH', target, CHUNKED.subarray(from, to), {
      'content-type': 'application/octet-stream',
      'content-range': `bytes ${from}-${to - 1}/${CHUNKED.length}`,
    });
  const size = chunkSizeOf(start);
  assert.equal((await range(0, size)).status, 206);
  return range(size, CHUNKED.length);
}

// @test-kind contract: a released file entry is removed from the saved state
test("a deleted row's file entry is removed from the saved state file, not only from memory", async (t) => {
  const root = await tempRoot(t);
  const file = path.join(root, 'state.json');
  const h = await routingApi(t, { root, file });
  assert.equal((await upload(h)).status, 204);
  assert.equal(Object.keys(h.store.state.dataverse?.files ?? {}).length, 1);
  assert.equal((await h.call('DELETE', widget)).status, 204);
  await h.settle();
  assert.deepEqual(Object.keys(h.store.state.dataverse?.files ?? {}), []);
  const saved = await readStateFile(file);
  assert.deepEqual(Object.keys(saved.dataverse?.files ?? {}), [], 'the saved state holds no entry of the deleted row');
});

test('a file upload whose provider put rejects answers the write failure and keeps the stored file', async (t) => {
  const h = await routingApi(t);
  assert.equal((await upload(h)).status, 204);
  rejectingPuts(h);
  assertWriteFailed(h, await upload(h, Buffer.from('replacement bytes')));
  await h.settle();
  assert.deepEqual((await h.call('GET', `${widget}/fx_doc/$value`)).buffer, CONTENT);
  assert.equal(fileEntries(h.store).length, 1);
});

test('an image write whose provider put rejects answers the write failure and leaves the column empty', async (t) => {
  const h = await routingApi(t);
  rejectingPuts(h);
  assertWriteFailed(h, await h.call('PATCH', widget, { fx_photo: PNG.toString('base64') }));
  await h.settle();
  assert.equal((await h.call('GET', `${widget}?$select=fx_photo`)).json.fx_photo, null);
  assert.deepEqual(fileEntries(h.store), []);
});

for (const [label, arm] of [
  ['put', (h) => failNthPut(h, 2)],
  [
    'commit',
    (h) => {
      h.provider.commit = async () => {
        throw providerFailure();
      };
    },
  ],
]) {
  // @test-kind observation: live open-writes chunk.short.0: the first chunk is sent at the announced x-ms-chunk-size; the rollback is
  // Paqvilo's own routing.
  test(`the last chunk of a chunked upload whose provider ${label} rejects answers the write failure and keeps the stored file`, async (t) => {
    const h = await routingApi(t);
    assert.equal((await upload(h)).status, 204);
    arm(h);
    assertWriteFailed(h, await chunkedUpload(h));
    await h.settle();
    assert.deepEqual((await h.call('GET', `${widget}/fx_doc/$value`)).buffer, CONTENT);
    assert.equal(fileEntries(h.store).length, 1);
  });
}

const blockInit = async (h) => {
  const init = await h.call('POST', 'InitializeFileBlocksUpload', {
    Target: widgetRef,
    FileAttributeName: 'fx_doc',
    FileName: 'blocks.txt',
  });
  assert.equal(init.status, 200, JSON.stringify(init.json));
  return init.json.FileContinuationToken;
};
const stageBlock = (h, token) =>
  h.call('POST', 'UploadBlock', {
    BlockId: b64('block-0'),
    BlockData: b64('block bytes'),
    FileContinuationToken: token,
  });

test('a block upload whose provider put or commit rejects answers the write failure and keeps the stored file', async (t) => {
  const h = await routingApi(t);
  assert.equal((await upload(h)).status, 204);
  const put = h.provider.put;
  rejectingPuts(h);
  assertWriteFailed(h, await stageBlock(h, await blockInit(h)));
  h.provider.put = put;
  const token = await blockInit(h);
  assert.equal((await stageBlock(h, token)).status, 204);
  h.provider.commit = async () => {
    throw providerFailure();
  };
  assertWriteFailed(
    h,
    await h.call('POST', 'CommitFileBlocksUpload', {
      FileName: 'blocks.txt',
      MimeType: 'text/plain',
      BlockList: [b64('block-0')],
      FileContinuationToken: token,
    }),
  );
  await h.settle();
  assert.deepEqual((await h.call('GET', `${widget}/fx_doc/$value`)).buffer, CONTENT);
  assert.equal(fileEntries(h.store).length, 1);
});

test('a failed file or image write records a STORAGE_WRITE_FAILED diagnostic for its key', async (t) => {
  const h = await routingApi(t);
  rejectingPuts(h);
  assertWriteFailed(h, await upload(h));
  assertWriteFailed(h, await h.call('PATCH', widget, { fx_photo: PNG.toString('base64') }));
  const failures = h.diagnostics.filter((d) => d.code === 'STORAGE_WRITE_FAILED');
  assert.equal(failures.length, 2);
  assert.deepEqual(
    failures.map((d) => d.entity),
    ['fx_widget', 'fx_widget'],
  );
  assert.ok(failures.every((d) => /^files\/[0-9a-f-]{36}$/.test(d.key)));
});

// Each key follows its own route; an unserved route keeps its bytes in state as a runtime without storage does.
// The block messages name the new note itself as Target, with its id, filename and mimetype (live operations-actions
// InitializeAnnotationBlocksUpload.success, CommitAnnotationBlocksUpload.success).
const noteBlocks = async (h, text) => {
  const Target = {
    '@odata.type': 'Microsoft.Dynamics.CRM.annotation',
    annotationid: '77777777-7777-4777-8777-7777777777e1',
    filename: 'n.txt',
    mimetype: 'text/plain',
  };
  const init = await h.call('POST', 'InitializeAnnotationBlocksUpload', { Target });
  assert.equal(init.status, 200, JSON.stringify(init.json));
  const token = init.json.FileContinuationToken,
    id = b64('note-block-0');
  assert.equal(
    (await h.call('POST', 'UploadBlock', { BlockId: id, BlockData: b64(text), FileContinuationToken: token })).status,
    204,
  );
  const commit = await h.call('POST', 'CommitAnnotationBlocksUpload', {
    Target,
    BlockList: [id],
    FileContinuationToken: token,
  });
  assert.equal(commit.status, 200, JSON.stringify(commit.json));
  return h.store.tableRows('annotation').find((row) => row.annotationid === commit.json.AnnotationId);
};

// @test-kind observation: live operations-actions CommitAnnotationBlocksUpload.success: the commit's Target is the typed new note;
// an untyped Target is the base entity, which has no filename. The routes are Paqvilo's own.
test('file bytes stay in state when only the annotations route is served; note blocks still reach the provider', async (t) => {
  const h = await routingApi(t, { routes: { dataverseFiles: 'gone', annotations: 'local' } });
  assert.equal((await upload(h)).status, 204);
  const [entry] = fileEntries(h.store);
  assert.equal(entry.data, CONTENT.toString('base64'));
  assert.equal(entry.key, undefined);
  assert.deepEqual((await h.call('GET', `${widget}/fx_doc/$value`)).buffer, CONTENT);
  const note = await noteBlocks(h, 'routed note bytes');
  assert.equal(note.documentbody, null);
  assert.match(note.__blobkey, /^annotations\//);
  assert.deepEqual(await h.blobKeys(), [note.__blobkey]);
  const read = await h.call('GET', `annotations(${note.annotationid})?$select=documentbody`);
  assert.equal(read.json.documentbody, b64('routed note bytes'));
});

// @test-kind observation: live operations-actions CommitAnnotationBlocksUpload.success: the commit's Target is the typed new note;
// an untyped Target is the base entity, which has no filename. The routes are Paqvilo's own.
test('note blocks stay inline when only the dataverseFiles route is served; file bytes still reach the provider', async (t) => {
  const h = await routingApi(t, { routes: { dataverseFiles: 'local', annotations: 'gone' } });
  assert.equal((await upload(h)).status, 204);
  const [entry] = fileEntries(h.store);
  assert.equal(entry.data, undefined);
  assert.match(entry.key, /^files\//);
  const note = await noteBlocks(h, 'inline note bytes');
  assert.equal(note.documentbody, b64('inline note bytes'));
  assert.equal(note.__blobkey, undefined);
  assert.deepEqual(await h.blobKeys(), [entry.key]);
});

// Bytes put before their row commits are in flight; a sweep in between keeps them.
test("a sweep between an upload's put and its row write keeps the uploaded bytes", async (t) => {
  const h = await routingApi(t);
  const put = h.provider.put;
  let swept = null;
  h.provider.put = async (key, ...rest) => {
    const answer = await put(key, ...rest);
    if (key.startsWith('files/') && !swept) swept = await h.api.storageRouting.sweep();
    return answer;
  };
  assert.equal((await upload(h)).status, 204);
  assert.deepEqual([swept.removed, swept.entries], [0, 0], 'the in-flight object was not swept');
  const read = await h.call('GET', `${widget}/fx_doc/$value`);
  assert.equal(read.status, 200);
  assert.deepEqual(read.buffer, CONTENT);
});

test('the routing sweep runs the outbox sweep and reports its counts', async (t) => {
  const h = await routingApi(t);
  let calls = 0;
  h.api.providers = {
    ...h.api.providers,
    outbox: {
      sweep: async () => {
        calls += 1;
        return { deleted: 2, pending: 1 };
      },
    },
  };
  const result = await h.api.storageRouting.sweep();
  assert.equal(calls, 1);
  assert.deepEqual(result.outbox, { deleted: 2, pending: 1 });
});

test('closing the API drains an accepted blob delete before its state directory is removed', async () => {
  const hooks = [],
    fixture = await routingApi({ after: (hook) => hooks.push(hook) });
  const remove = fs.rm,
    objectPrefix = path.join(fixture.root, 'blobs', 'objects') + path.sep;
  let enter,
    release,
    removed = false,
    cleanup;
  const entered = new Promise((resolve) => {
      enter = resolve;
    }),
    gate = new Promise((resolve) => {
      release = resolve;
    });
  // Hold the provider's object removal so the directory cleanup has to wait for it.
  fs.rm = async (target, options) => {
    if (String(target).startsWith(objectPrefix)) {
      enter();
      await gate;
    }
    if (target === fixture.root) removed = true;
    return remove(target, options);
  };
  try {
    assert.equal((await upload(fixture)).status, 204);
    assert.equal((await fixture.call('DELETE', `${widget}/fx_doc`)).status, 204);
    await entered;
    cleanup = (async () => {
      for (const hook of hooks) await hook();
    })();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(removed, false, 'directory cleanup must await the accepted release');
    release();
    await cleanup;
    assert.equal(removed, true);
    await assert.rejects(fs.stat(fixture.root), { code: 'ENOENT' });
  } finally {
    release();
    await cleanup?.catch(() => {});
    fs.rm = remove;
    await fixture.close();
    await remove(fixture.root, { recursive: true, force: true });
  }
});

/** Opens a block upload of one block and answers the body of its commit. */
async function stagedUpload(h, text) {
  const FileName = 'held.txt';
  const opened = await h.call('POST', 'InitializeFileBlocksUpload', {
    Target: widgetRef,
    FileAttributeName: 'fx_doc',
    FileName,
  });
  const { FileContinuationToken } = opened.json;
  const BlockId = b64('block-0');
  const block = await h.call('POST', 'UploadBlock', { BlockId, BlockData: b64(text), FileContinuationToken });
  assert.equal(block.status, 204);
  return { FileName, MimeType: 'text/plain', BlockList: [BlockId], FileContinuationToken };
}
const holdWidget = (h) =>
  heldRow(h.store, () => h.store.updateRecordAsync('fx_widget', WIDGET, { fx_name: 'Held' }, { admin: true }));
/** Counts the commits of the provider; `during` runs inside the first one. */
function countCommits(t, h, during = () => {}) {
  const { commit } = h.provider;
  const counted = { commits: 0 };
  t.mock.method(h.provider, 'commit', async function (...args) {
    const result = await commit.apply(this, args);
    if (++counted.commits === 1) await during();
    return result;
  });
  return counted;
}

test('a block upload waits for the row before the provider commits its blocks, once', async (t) => {
  const h = await routingApi(t);
  const body = await stagedUpload(h, 'waited');
  const counted = countCommits(t, h);
  const { run, release } = await holdWidget(h);
  const waits = waiters(t, h.store);
  const sent = h.call('POST', 'CommitFileBlocksUpload', body);
  await Promise.race([waits, sent]);
  assert.equal(counted.commits, 0);
  release();
  await run;
  const answer = await sent;
  assert.equal(answer.status, 200, JSON.stringify(answer.json));
  assert.equal(counted.commits, 1);
  assert.equal((await h.call('GET', `${widget}/fx_doc/$value`)).buffer.toString(), 'waited');
  assert.equal((await h.call('GET', widget)).json.fx_name, 'Held');
});

test('a block upload keeps its bytes when the row is taken while the provider commits them', async (t) => {
  const h = await routingApi(t);
  const body = await stagedUpload(h, 'taken');
  const committed = Promise.withResolvers();
  const held = Promise.withResolvers();
  const counted = countCommits(t, h, () => {
    committed.resolve();
    return held.promise;
  });
  const sent = h.call('POST', 'CommitFileBlocksUpload', body);
  // The holder starts outside the request, which would count its write as its own.
  await committed.promise;
  const { run, release } = await holdWidget(h);
  const waits = waiters(t, h.store);
  held.resolve();
  await Promise.race([waits, sent]);
  release();
  await run;
  const answer = await sent;
  assert.equal(answer.status, 200, JSON.stringify(answer.json));
  assert.equal(counted.commits, 1);
  assert.equal((await h.call('GET', `${widget}/fx_doc/$value`)).buffer.toString(), 'taken');
  assert.equal((await h.call('GET', widget)).json.fx_name, 'Held');
});

test('a block upload over a note that another request holds commits its blocks once', async (t) => {
  const h = await routingApi(t);
  const annotationid = '77777777-7777-4777-8777-7777777777c1';
  const note = {
    annotationid,
    subject: 'First',
    filename: 'old.txt',
    mimetype: 'text/plain',
    documentbody: b64('old'),
  };
  assert.ok((await h.call('POST', 'annotations', note)).status < 300);
  const Target = { '@odata.type': 'Microsoft.Dynamics.CRM.annotation', annotationid, filename: 'new.txt' };
  const { FileContinuationToken } = (await h.call('POST', 'InitializeAnnotationBlocksUpload', { Target })).json;
  const BlockId = b64('block-0');
  await h.call('POST', 'UploadBlock', { BlockId, BlockData: b64('new'), FileContinuationToken });
  const counted = countCommits(t, h);
  const { run, release } = await heldRow(h.store, () =>
    h.store.updateRecordAsync('annotation', annotationid, { subject: 'Held' }, { admin: true }),
  );
  const waits = waiters(t, h.store);
  const sent = h.call('POST', 'CommitAnnotationBlocksUpload', { Target, BlockList: [BlockId], FileContinuationToken });
  await Promise.race([waits, sent]);
  release();
  await run;
  const answer = await sent;
  assert.equal(answer.status, 200, JSON.stringify(answer.json));
  assert.equal(counted.commits, 1);
  const { subject, documentbody } = (await h.call('GET', `annotations(${annotationid})`)).json;
  assert.deepEqual([subject, documentbody], ['Held', b64('new')]);
});

/** Sends `request` while another request holds the widget; answers how many commits the provider had made when it waited. */
async function besideHeldWidget(t, h, counted, request) {
  const { run, release } = await holdWidget(h);
  const waits = waiters(t, h.store).then(() => 'waits');
  const sent = h.call(...request);
  assert.equal(await Promise.race([waits, sent.then(({ status }) => status)]), 'waits');
  const early = counted?.commits;
  release();
  await run;
  const answer = await sent;
  assert.equal(answer.status, 204, JSON.stringify(answer.json));
  assert.equal((await h.call('GET', widget)).json.fx_name, 'Held');
  return early;
}

/** Starts a chunked upload of CHUNKED and sends its first chunk; answers the request of the last one. */
async function openChunks(h) {
  const start = await h.call('PATCH', `${widget}/fx_doc`, Buffer.alloc(0), {
    'x-ms-transfer-mode': 'chunked',
    'x-ms-file-name': 'chunked.txt',
  });
  const size = chunkSizeOf(start);
  const { pathname, search } = new URL(start.headers.get('location'));
  const chunk = (from, to) => [
    'PATCH',
    pathname.split('/v9.2/')[1] + search,
    CHUNKED.subarray(from, to),
    {
      'content-type': 'application/octet-stream',
      'x-ms-file-name': 'chunked.txt',
      'content-range': `bytes ${from}-${to - 1}/${CHUNKED.length}`,
    },
  ];
  assert.equal((await h.call(...chunk(0, size))).status, 206);
  return chunk(size, CHUNKED.length);
}

test('a change set that runs again after a wait keeps the chunks that the provider has joined', async (t) => {
  const h = await routingApi(t);
  const queue = '77777777-7777-4777-8777-7777777777d1';
  await h.store.transact(() => {
    const { tables } = h.store.state;
    (tables.workqueue ??= []).push({ workqueueid: queue, name: 'queue', statecode: 0, statuscode: 1 });
    (tables.workqueueitem ??= []).push({ workqueueitemid: queue, name: 'item', workqueueid: queue, statecode: 0 });
  });
  const [method, target, bytes, headers] = await openChunks(h);
  // Clearing the queue names no row, so the change set waits for the item when both parts are done.
  const clear = ['POST', `workqueues(${queue})/Microsoft.Dynamics.CRM.ClearWorkQueue`];
  const parts = [[method, target, bytes.toString(), headers], clear];
  const [, , body, type] = batchParts(parts, { changeSet: true });
  const counted = countCommits(t, h);
  const { run, release } = await heldRow(h.store, () => {
    h.store.promoteRowTransaction();
    h.store.state.tables.workqueueitem[0].name = 'Held';
  });
  const waits = waiters(t, h.store).then(() => 'waits');
  const sent = h.call('POST', '$batch', Buffer.from(body), type);
  assert.equal(await Promise.race([waits, sent.then(({ buffer }) => buffer.toString())]), 'waits');
  assert.equal(counted.commits, 1);
  release();
  await run;
  const answer = (await sent).buffer.toString();
  assert.deepEqual(partStatuses(answer), [204, 200], answer);
  assert.equal(counted.commits, 1);
  assert.deepEqual((await h.call('GET', `${widget}/fx_doc/$value`)).buffer, CHUNKED);
});

for (const mode of MODES) {
  test(`the last chunk of a ranged upload waits for the row ${mode.label}`, async (t) => {
    const h = await routingApi(t, { storage: mode.storage });
    const lastChunk = await openChunks(h);
    const counted = mode.storage ? countCommits(t, h) : null;
    const early = await besideHeldWidget(t, h, counted, lastChunk);
    if (mode.storage) assert.deepEqual([early, counted.commits], [0, 1]);
    assert.deepEqual((await h.call('GET', `${widget}/fx_doc/$value`)).buffer, CHUNKED);
  });

  test(`an image over another image waits for the row ${mode.label}`, async (t) => {
    const h = await routingApi(t, { storage: mode.storage });
    const put = (bytes) => ['PUT', `${widget}/fx_photo`, bytes, { 'content-type': 'application/octet-stream' }];
    assert.equal((await h.call(...put(PNG))).status, 204);
    const other = Buffer.concat([PNG, PNG]);
    await besideHeldWidget(t, h, null, put(other));
    assert.deepEqual((await h.call('GET', `${widget}/fx_photo/$value?size=full`)).buffer, other);
  });
}

test('bytes sent again through a SAS URL after a refused commit replace the earlier ones', async (t) => {
  const h = await routingApi(t);
  const target = encodeURIComponent(JSON.stringify({ '@odata.id': widget }));
  const mint = await h.call(
    'GET',
    `GetFileSasUrlForUpload(Target=@t,FileAttributeName='fx_photo',FileName='sas.png')?@t=${target}`,
  );
  const { SasUrl, FileContinuationToken } = mint.json.Result;
  const send = async (body) => assert.equal((await fetch(SasUrl, { method: 'PUT', body })).status, 201);
  const commit = () =>
    h.call('POST', 'CommitFileBlocksUpload', {
      FileName: 'sas.png',
      MimeType: 'image/png',
      BlockList: [b64('sas')],
      FileContinuationToken,
    });
  const counted = countCommits(t, h);
  await send('no image');
  assert.equal((await commit()).status, 400);
  assert.equal(counted.commits, 1);
  await send(PNG);
  assert.equal((await commit()).status, 200);
  assert.deepEqual((await h.call('GET', `${widget}/fx_photo/$value?size=full`)).buffer, PNG);
});

/** Opens a block upload of the image column; `stage` sends one block and `commit` answers the commit of `order`. */
async function openImageBlocks(h) {
  const target = { Target: widgetRef, FileAttributeName: 'fx_photo', FileName: 'a.png' };
  const { FileContinuationToken } = (await h.call('POST', 'InitializeFileBlocksUpload', target)).json;
  const stage = async (index, bytes) => {
    const block = { BlockId: b64(`block-${index}`), BlockData: bytes.toString('base64'), FileContinuationToken };
    assert.equal((await h.call('POST', 'UploadBlock', block)).status, 204);
  };
  const commitOf = (order) => [
    'POST',
    'CommitFileBlocksUpload',
    {
      FileName: 'a.png',
      MimeType: 'image/png',
      BlockList: order.map((index) => b64(`block-${index}`)),
      FileContinuationToken,
    },
  ];
  return { stage, commitOf, commit: (order) => h.call(...commitOf(order)) };
}
async function assertImageStored(h, answer) {
  assert.equal(answer.status, 200, JSON.stringify(answer.json));
  assert.deepEqual((await h.call('GET', `${widget}/fx_photo/$value?size=full`)).buffer, PNG);
  // Nothing of the blocks stays beside the stored image.
  await h.settle();
  if (h.provider) assert.equal((await fileKeys(h)).length, 1);
}

test('a provider that fails while the blocks beside a commit are kept loses none of them', async (t) => {
  const h = await routingApi(t);
  const { stage, commit } = await openImageBlocks(h);
  for (const [index, bytes] of [PNG, PNG.subarray(0, 8), PNG.subarray(8)].entries()) await stage(index, bytes);
  const { put } = h.provider;
  const refused = t.mock.method(h.provider, 'put', async (key, ...rest) => {
    if (key.endsWith('-rest')) throw providerFailure();
    return put(key, ...rest);
  });
  assertWriteFailed(h, await commit([0]));
  refused.mock.restore();
  await h.api.storageRouting.sweep();
  await assertImageStored(h, await commit([1, 2]));
});

// A refused commit leaves the session its blocks: each answer is the same with the bytes in memory and in a provider.
for (const mode of MODES) {
  const first = PNG.subarray(0, 8);
  const second = PNG.subarray(8);
  const invalid = Buffer.from('no image');
  for (const [name, staged, again, list] of [
    ['its first block sent again', [invalid, second], [[0, first]], [0, 1]],
    [
      'both blocks sent again',
      [invalid, second],
      [
        [0, first],
        [1, second],
      ],
      [0, 1],
    ],
    ['another order of its blocks', [second, first], [], [1, 0]],
  ])
    test(`an image upload whose commit is refused is stored with ${name} ${mode.label}`, async (t) => {
      const h = await routingApi(t, { storage: mode.storage });
      const { stage, commit } = await openImageBlocks(h);
      for (const [index, bytes] of staged.entries()) await stage(index, bytes);
      assert.equal((await commit([0, 1])).status, 400);
      for (const [index, bytes] of again) await stage(index, bytes);
      await assertImageStored(h, await commit(list));
    });

  for (const swept of [false, true]) {
    const between = swept ? ', with a sweep after each refusal' : '';
    const sweep = async (h) => swept && (await h.api.storageRouting.sweep());

    test(`blocks that a refused commit does not name can be committed later${between} ${mode.label}`, async (t) => {
      const h = await routingApi(t, { storage: mode.storage });
      const { stage, commit } = await openImageBlocks(h);
      for (const [index, bytes] of [invalid, first, second, Buffer.alloc(0)].entries()) await stage(index, bytes);
      for (const order of [[0, 0], [0], [2, 1]]) {
        assert.equal((await commit(order)).status, 400);
        await sweep(h);
      }
      await assertImageStored(h, await commit([1, 3, 2]));
    });

    test(`a commit that a change set takes back leaves the blocks that it did not name${between} ${mode.label}`, async (t) => {
      const h = await routingApi(t, { storage: mode.storage });
      const { stage, commit, commitOf } = await openImageBlocks(h);
      for (const [index, bytes] of [PNG, first, second].entries()) await stage(index, bytes);
      const json = { 'content-type': 'application/json' };
      const [method, action, input] = commitOf([0]);
      // The second part names no row, so the change set takes its commit back.
      const missing = ['PATCH', `fx_widgets(${APP_ID})`, '{}', { ...json, 'if-match': '*' }];
      const parts = [[method, action, JSON.stringify(input), json], missing];
      const [, , body, type] = batchParts(parts, { changeSet: true });
      const refused = (await h.call('POST', '$batch', Buffer.from(body), type)).buffer.toString();
      assert.deepEqual(partStatuses(refused), [404], refused);
      await h.settle();
      await sweep(h);
      await assertImageStored(h, await commit([1, 2]));
    });

    test(`note blocks that a refused commit does not name can be committed later${between} ${mode.label}`, async (t) => {
      const h = await routingApi(t, { storage: mode.storage });
      await h.store.transact(() => {
        const { simulator } = h.store.state;
        h.store.state.simulator = { ...simulator, platformOverrides: { BlockedAttachments: 'exe' } };
      });
      const annotationid = '77777777-7777-4777-8777-7777777777e2';
      const targetOf = (filename) => ({
        '@odata.type': 'Microsoft.Dynamics.CRM.annotation',
        annotationid,
        filename,
        mimetype: 'text/plain',
      });
      const opened = await h.call('POST', 'InitializeAnnotationBlocksUpload', { Target: targetOf('n.txt') });
      const { FileContinuationToken } = opened.json;
      for (const [index, text] of ['wrong', 'right'].entries())
        await h.call('POST', 'UploadBlock', { BlockId: b64(`b${index}`), BlockData: b64(text), FileContinuationToken });
      const commit = (filename, index) =>
        h.call('POST', 'CommitAnnotationBlocksUpload', {
          Target: targetOf(filename),
          BlockList: [b64(`b${index}`)],
          FileContinuationToken,
        });
      assert.equal((await commit('n.exe', 0)).status, 400);
      await sweep(h);
      const answer = await commit('n.txt', 1);
      assert.equal(answer.status, 200, JSON.stringify(answer.json));
      const { json: note } = await h.call('GET', `annotations(${annotationid})?$select=documentbody`);
      assert.equal(note.documentbody, b64('right'));
      await h.settle();
      if (mode.storage) assert.equal((await h.blobKeys()).length, 1);
    });
  }

  test(`a chunked upload whose last chunk is taken back is stored with another last chunk ${mode.label}`, async (t) => {
    const h = await routingApi(t, { storage: mode.storage });
    const [method, target, bytes, headers] = await openChunks(h);
    // The change set is taken back because its second part names no row.
    const missing = ['PATCH', `fx_widgets(${APP_ID})`, '{}', { 'content-type': 'application/json', 'if-match': '*' }];
    const [, , body, type] = batchParts([[method, target, bytes.toString(), headers], missing], { changeSet: true });
    const refused = (await h.call('POST', '$batch', Buffer.from(body), type)).buffer.toString();
    assert.deepEqual(partStatuses(refused), [404], refused);
    const other = Buffer.alloc(bytes.length, 'z');
    const answer = await h.call(method, target, other, headers);
    assert.equal(answer.status, 204, JSON.stringify(answer.json));
    const stored = Buffer.concat([CHUNKED.subarray(0, CHUNKED.length - bytes.length), other]);
    assert.deepEqual((await h.call('GET', `${widget}/fx_doc/$value`)).buffer, stored);
  });
}
