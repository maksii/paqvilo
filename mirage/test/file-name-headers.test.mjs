// File-name headers on file downloads: x-ms-file-name and Content-Disposition stay valid HTTP headers for any
// name, over HTTP. A file column download writes the name as .NET Content-Disposition does; other routes keep the
// RFC 6266 quoted fallback plus filename*=UTF-8''.
// @test-kind observation: file column file names as the live recordings show them; tests override where they rest on another kind
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  contentDisposition,
  fileColumnDisposition,
  fileColumnNameHeader,
  fileNameHeader,
} from '../lib/response-headers.mjs';
import { readFixture } from './read-projection-fixture.mjs';

const DOC = '77777777-7777-4777-8777-000000000d01';
const mappings = {
  x_doc: {
    logicalName: 'x_doc',
    entitySet: 'x_docs',
    idColumn: 'x_docid',
    nameColumn: 'x_name',
    fields: { x_name: { dataverseType: 'nvarchar' }, x_file: { dataverseType: 'file', MaxSizeInKB: 64 } },
  },
};
const tables = { x_doc: [{ x_docid: DOC, x_name: 'doc', statecode: 0, statuscode: 1 }] };

// filename* parsed back per RFC 5987.
const starName = (disposition) => decodeURIComponent(/filename\*=UTF-8''([^;]+)/.exec(disposition)[1]);

async function upload(f, name, { viaHeader = false } = {}) {
  const query = viaHeader ? '' : `?x-ms-file-name=${encodeURIComponent(name)}`;
  const headers = {
    'content-type': 'application/octet-stream',
    ...(viaHeader ? { 'x-ms-file-name': Buffer.from(name, 'utf8').toString('latin1') } : {}),
  };
  const response = await f.request('PATCH', `/x_docs(${DOC})/x_file${query}`, 'hello', headers);
  assert.equal(response.status, 204, await response.text());
}

// @test-kind observation: live cov-writes writes.file-name-header-utf8.value and cov5-cross cross.file-upload-header-raw-utf8-bytes.value answer a token file name unquoted
test('organization file downloads retain token filenames through full, range and committed-block reads', async (t) => {
  const f = await readFixture(t, { mappings, tables });
  await upload(f, 'invented.txt');
  const full = await f.request('GET', `/x_docs(${DOC})/x_file/$value`);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-disposition'), 'inline; filename=invented.txt');
  assert.equal(await full.text(), 'hello');
  const range = await f.request('GET', `/x_docs(${DOC})/x_file/$value`, undefined, { range: 'bytes=0-1' });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('content-disposition'), 'inline; filename=invented.txt');
  assert.equal(await range.text(), 'he');
  const session = await f.json(
    await f.request('POST', '/InitializeFileBlocksUpload', {
      Target: { '@odata.type': 'Microsoft.Dynamics.CRM.x_doc', x_docid: DOC },
      FileAttributeName: 'x_file',
      FileName: 'block.txt',
    }),
    200,
  );
  const BlockId = Buffer.from('invented-block').toString('base64');
  assert.equal(
    (
      await f.request('POST', '/UploadBlock', {
        FileContinuationToken: session.FileContinuationToken,
        BlockId,
        BlockData: Buffer.from('committed bytes').toString('base64'),
      })
    ).status,
    204,
  );
  await f.json(
    await f.request('POST', '/CommitFileBlocksUpload', {
      FileContinuationToken: session.FileContinuationToken,
      BlockList: [BlockId],
      FileName: 'block.txt',
      MimeType: 'text/plain',
    }),
    200,
  );
  const committed = await f.request('GET', `/x_docs(${DOC})/x_file/$value`);
  assert.equal(committed.status, 200);
  assert.equal(committed.headers.get('content-disposition'), 'inline; filename=block.txt');
  assert.equal(await committed.text(), 'committed bytes');
});

// @test-kind security: neither file name form lets a separator, quote, backslash, Unicode or line break through unquoted or unencoded
test('token filename preference never bypasses quoting and UTF-8 encoding for separators, Unicode or controls', () => {
  for (const name of [
    'spaced name.txt',
    'a;b.txt',
    'a"b.txt',
    'a\\b.txt',
    'safe.txt\r\nInjected: value',
    'safe.txt\n',
    '報告書.txt',
  ]) {
    const value = contentDisposition('inline', name, { tokenFilename: true });
    assert.match(value, /^inline; filename="/);
    assert.doesNotMatch(value, /[\r\n]/);
    assert.equal(starName(value), name);
    const column = fileColumnDisposition('inline', name);
    assert.doesNotMatch(column, /[\r\n]/);
    assert.match(column, /^inline; filename="/);
  }
});

// @test-kind observation: live cov5-cross cross.file-download-non-ascii-name.value answers a non-ASCII name as a quoted RFC 2047 word and its UTF-8 bytes misread as Windows-1252
test('CJK file name uploads and downloads as an RFC 2047 file name', async (t) => {
  const f = await readFixture(t, { mappings, tables });
  await upload(f, '報告書.txt');
  const down = await f.request('GET', `/x_docs(${DOC})/x_file/$value`);
  assert.equal(down.status, 200);
  assert.equal(await down.text(), 'hello');
  assert.equal(
    down.headers.get('content-disposition'),
    `inline; filename="=?utf-8?B?${Buffer.from('報告書.txt').toString('base64')}?="`,
  );
  assert.equal(down.headers.get('x-ms-file-name'), fileColumnNameHeader('報告書.txt'));
});

// @test-kind security+observation: no file name breaks or injects a header; live cov5-cross cross.file-download-name-with-punctuation.upload refuses a name with a quote
test('quote, semicolon and CRLF never break or inject headers', async (t) => {
  for (const name of ['a"b;c.txt', 'x\r\nSet-Cookie: y=1.txt']) {
    const value = contentDisposition('attachment', name);
    assert.doesNotMatch(value, /[\r\n]/);
    assert.equal(value.split('"').length, 3, 'exactly one quoted filename');
    assert.equal(starName(value), name);
  }
  assert.equal(fileNameHeader('x\r\ny'), 'x%0D%0Ay');
  assert.equal(fileColumnNameHeader('x\r\ny'), 'x%0D%0Ay');
  const f = await readFixture(t, { mappings, tables });
  const refused = await f.request(
    'PATCH',
    `/x_docs(${DOC})/x_file?x-ms-file-name=${encodeURIComponent('a"b;c.txt')}`,
    'hello',
    {
      'content-type': 'application/octet-stream',
    },
  );
  assert.equal(refused.status, 400);
  assert.deepEqual(await refused.json(), { error: { code: '0x80040216', message: 'An unexpected error occurred.' } });
  await upload(f, 'a;b c.txt');
  const down = await f.request('GET', `/x_docs(${DOC})/x_file/$value`);
  assert.equal(down.headers.get('content-disposition'), 'inline; filename="a;b c.txt"');
  assert.equal(down.headers.get('x-ms-file-name'), 'a;b c.txt');
});

// @test-kind observation: live cov5-cross cross.file-download-non-ascii-name: a query name keeps its non-ASCII characters
test('a latin1 name round-trips', async (t) => {
  const f = await readFixture(t, { mappings, tables });
  await upload(f, 'Ünïcödé.txt');
  const down = await f.request('GET', `/x_docs(${DOC})/x_file/$value`);
  assert.equal(down.headers.get('content-disposition'), fileColumnDisposition('inline', 'Ünïcödé.txt'));
  assert.equal(down.headers.get('x-ms-file-name'), fileColumnNameHeader('Ünïcödé.txt'));
  const meta = await f.json(await f.request('GET', `/x_docs(${DOC})?$select=x_file_name`), 200);
  assert.equal(meta.x_file_name, 'Ünïcödé.txt');
});

// @test-kind observation: live cov5-cross cross.file-upload-header-raw-utf8-bytes.name stores Z%C3%BCrich.txt
test('an x-ms-file-name header sent as UTF-8 bytes is stored percent-encoded', async (t) => {
  const f = await readFixture(t, { mappings, tables });
  await upload(f, 'Zürich.txt', { viaHeader: true });
  const meta = await f.json(await f.request('GET', `/x_docs(${DOC})?$select=x_file_name`), 200);
  assert.equal(meta.x_file_name, 'Z%C3%BCrich.txt');
});

// @test-kind unproven: the SAS download's RFC 6266 Content-Disposition has no capture
test('SAS download of a Unicode name answers 200 with filename*', async (t) => {
  const f = await readFixture(t, { mappings, tables });
  await upload(f, '報告書.txt');
  const alias = encodeURIComponent(JSON.stringify({ '@odata.id': `x_docs(${DOC})` }));
  const sas = await f.json(
    await f.request('GET', `/GetFileSasUrl(Target=@t,FileAttributeName='x_file')?@t=${alias}`),
    200,
  );
  const down = await fetch(sas.Result.SasUrl);
  assert.equal(down.status, 200);
  assert.equal(await down.text(), 'hello');
  assert.match(down.headers.get('content-disposition'), /^attachment; filename="___\.txt"; /);
  assert.equal(starName(down.headers.get('content-disposition')), '報告書.txt');
});
