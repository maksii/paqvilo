// @test-kind observation: JSON batch item texts, the batch operation limit, a change set without a boundary, header-less parts, OData 4.01 and Preference-Applied on a batch, and file column names, checked over loopback HTTP against the live cov5-cross recording (run 1797648298486) and cov-writes (run 1797629102654), step ids per test; invented schema, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { emptyState } from '../lib/data.mjs';
import { jsonOf, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000f5';
const SECRET = 'PAQVILO_BATCH_LIMITS_FILE_NAMES_TEST_SECRET';
const NOTE = '50000000-0000-4000-8000-000000000001';
const STREAMING = 'application/json; odata.metadata=minimal; odata.streaming=true';
const MINIMAL = 'application/json; odata.metadata=minimal';

// One table of notes with a name and a file column.
function fixtureState() {
  const state = emptyState();
  state.mappings.z_note = {
    logicalName: 'z_note',
    entitySet: 'z_notes',
    idColumn: 'z_noteid',
    nameColumn: 'z_label',
    fields: { z_label: { dataverseType: 'nvarchar' }, z_doc: { dataverseType: 'file', MaxSizeInKB: 64 } },
  };
  state.tables.z_note = [{ z_noteid: NOTE, z_label: 'one', statecode: 0, statuscode: 1 }];
  return state;
}

async function start(t) {
  const { api, token } = await signedInDataverse(t, { app: APP, secret: SECRET, state: fixtureState() });
  const call = async (path, { method = 'GET', headers = {}, body } = {}) => {
    const response = await fetch(`${api.origin}/api/data/v9.2/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...headers },
      body,
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, json: jsonOf(text) };
  };
  return { call };
}

const part = (request) => `Content-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\n${request}\r\n`;
const multipart = (call, sections, headers = {}) =>
  call('$batch', {
    method: 'POST',
    headers: { 'content-type': 'multipart/mixed; boundary=b', ...headers },
    body: `${sections.map((section) => `--b\r\n${section}\r\n`).join('')}--b--\r\n`,
  });
const changeset = (requests, type = 'multipart/mixed; boundary=c') =>
  `Content-Type: ${type}\r\n\r\n${requests.map((request, i) => `--c\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\nContent-ID: ${i + 1}\r\n\r\n${request}\r\n`).join('')}--c--`;
const jsonBatch = (call, requests) =>
  call('$batch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requests }),
  });
const deleteMissing = () => `DELETE z_notes(${randomUUID()}) HTTP/1.1\r\n`;

// Live cov5-cross cross.json-batch-method-not-text, cross.json-batch-url-not-text and cross.json-batch-control.
test('a JSON batch item whose method or URL is a number is refused as no quoted string', async (t) => {
  const { call } = await start(t);
  for (const [item, shown] of [
    [{ id: '1', method: 1, url: 'WhoAmI' }, '1'],
    [{ id: '1', method: 'GET', url: 7 }, '7'],
  ]) {
    const refused = await jsonBatch(call, [item]);
    assert.equal(refused.status, 400);
    assert.deepEqual(refused.json, {
      error: { code: '0x80060888', message: `Cannot read the value '${shown}' as a quoted JSON string value.` },
    });
  }
  assert.equal((await jsonBatch(call, [{ id: '1', method: 'GET', url: 'WhoAmI' }])).status, 200);
});

// Live cov5-cross cross.batch-total-over-1000-within-part-limits and its .control.
test('the operations of a change set count against the batch limit of 1,000', async (t) => {
  const { call } = await start(t);
  const read = part('GET WhoAmI HTTP/1.1\r\n');
  const over = await multipart(call, [changeset(Array.from({ length: 1000 }, deleteMissing)), read]);
  assert.equal(over.status, 400);
  assert.equal(over.headers.get('content-type'), STREAMING);
  assert.deepEqual(over.json, {
    error: {
      code: '0x80060888',
      message:
        "The current batch message contains too many parts. Only batch messages with a maximum number of '1000' query operations, including changeset operations, are allowed.",
    },
  });
  // At the limit the batch runs: its first missing row fails the change set, whose header-less part answers streaming JSON.
  const control = await multipart(call, [changeset(Array.from({ length: 999 }, deleteMissing)), read]);
  assert.equal(control.status, 404);
  assert.equal(/HTTP\/1\.1 404[\s\S]*?Content-Type: ([^\r\n]+)/.exec(control.text)[1], STREAMING);
});

// Live cov5-cross cross.batch-changeset-without-boundary.
test('a change set whose media type names no boundary refuses the whole batch', async (t) => {
  const { call } = await start(t);
  const refused = await multipart(call, [changeset([deleteMissing()], 'multipart/mixed')]);
  assert.equal(refused.status, 400);
  assert.equal(refused.headers.get('content-type'), STREAMING);
  assert.equal(
    refused.json.error.message,
    "The content type 'multipart/mixed' specifies a batch payload; however, the payload either does not include a batch boundary or includes more than one boundary. In OData, batch payload content types must specify exactly one batch boundary in the 'boundary' parameter of the content type.",
  );
  assert.equal(refused.json.error.code, '0x80060888');
});

// Live cov-writes writes.batch-bulk-in-changeset: a part with headers answers its error as minimal JSON.
test('a part with headers answers its error as minimal JSON', async (t) => {
  const { call } = await start(t);
  const answer = await multipart(call, [
    changeset([
      `PATCH z_notes(${randomUUID()}) HTTP/1.1\r\nContent-Type: application/json\r\nIf-Match: *\r\n\r\n{"z_label":"x"}`,
    ]),
  ]);
  assert.equal(answer.status, 404);
  assert.equal(/HTTP\/1\.1 404[\s\S]*?Content-Type: ([^\r\n]+)/.exec(answer.text)[1], MINIMAL);
});

// Live cov5-cross cross.batch-part-accept-metadata-and-maxversion and its .top-level.
test('a batch that accepts OData 4.01 states it while its parts answer 4.0, and names only applied annotations', async (t) => {
  const { call } = await start(t);
  const read = `GET z_notes(${NOTE})?$select=z_label HTTP/1.1\r\nAccept: application/json`;
  const parts = await multipart(call, [
    part(`${read}\r\nOData-MaxVersion: 4.01\r\nPrefer: odata.include-annotations="*"\r\n`),
  ]);
  assert.equal(parts.status, 200);
  assert.equal(parts.headers.get('odata-version'), '4.0');
  assert.equal(parts.headers.get('preference-applied'), null);
  assert.match(
    parts.text,
    /HTTP\/1\.1 200 OK\r\nETag: [^\r\n]+\r\nCache-Control: no-cache\r\nPragma: no-cache\r\nX-Content-Type-Options: nosniff\r\nContent-Type: application\/json; odata\.metadata=minimal\r\nOData-Version: 4\.0\r\nPreference-Applied: odata\.include-annotations="\*"\r\n\r\n\{"@odata\.context":/,
  );
  const top = await multipart(call, [part(`${read}\r\n`)], {
    'OData-MaxVersion': '4.01',
    Prefer: 'odata.include-annotations="*"',
  });
  assert.equal(top.status, 200);
  assert.equal(top.headers.get('odata-version'), '4.01');
  assert.equal(top.headers.get('preference-applied'), 'odata.include-annotations="*"');
  assert.match(top.text, /OData-Version: 4\.0\r\n\r\n\{"@odata\.context":/);
  assert.doesNotMatch(top.text, /Preference-Applied/);
  // Live cov-writes writes.batch-outer-prefer-representation: return=representation on the batch is not named.
  const representation = await multipart(call, [part(`${read}\r\n`)], { Prefer: 'return=representation' });
  assert.equal(representation.status, 200);
  assert.equal(representation.headers.get('preference-applied'), null);
});

const upload = (call, name, { query = false } = {}) =>
  call(`z_notes(${NOTE})/z_doc${query ? `?x-ms-file-name=${encodeURIComponent(name)}` : ''}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/octet-stream', ...(query ? {} : { 'x-ms-file-name': name }) },
    body: 'hello',
  });
const stored = async (call) => (await call(`z_notes(${NOTE})?$select=z_doc_name`)).json.z_doc_name;

// Live cov5-cross cross.file-download-name-with-space.*, cross.file-download-non-ascii-name.* and
// cross.file-download-name-with-punctuation.upload.
test('a file column download names its file as .NET Content-Disposition writes it, and a quoted name is refused', async (t) => {
  const { call } = await start(t);
  assert.equal((await upload(call, 'Annual report v2.txt')).status, 204);
  const spaced = await call(`z_notes(${NOTE})/z_doc/$value`);
  assert.equal(spaced.headers.get('content-disposition'), 'inline; filename="Annual report v2.txt"');
  assert.equal(spaced.headers.get('x-ms-file-name'), 'Annual report v2.txt');

  assert.equal((await upload(call, 'Résumé 報告.txt', { query: true })).status, 204);
  assert.equal(await stored(call), 'Résumé 報告.txt');
  const unicode = await call(`z_notes(${NOTE})/z_doc/$value`, { headers: { range: 'bytes=0-1' } });
  assert.equal(unicode.status, 206);
  assert.equal(
    unicode.headers.get('content-disposition'),
    'inline; filename="=?utf-8?B?UsOpc3Vtw6kg5aCx5ZGKLnR4dA==?="',
  );
  // The name's UTF-8 bytes read as Windows-1252 and written as UTF-8 again, one character a byte.
  const misread = new TextDecoder('windows-1252').decode(Buffer.from('Résumé 報告.txt', 'utf8'));
  assert.equal(unicode.headers.get('x-ms-file-name'), Buffer.from(misread, 'utf8').toString('latin1'));

  const quoted = await upload(call, 'a"b;c,d (1).txt');
  assert.equal(quoted.status, 400);
  assert.deepEqual(quoted.json, { error: { code: '0x80040216', message: 'An unexpected error occurred.' } });
  assert.equal(await stored(call), 'Résumé 報告.txt');
});

// Live cov5-cross cross.file-upload-header-raw-utf8-bytes.* and cross.file-upload-header-raw-latin1-bytes.*.
test('a header file name sent as UTF-8 or Latin-1 bytes is stored with its non-ASCII characters percent-encoded', async (t) => {
  const { call } = await start(t);
  for (const bytes of [Buffer.from('Zürich.txt', 'utf8'), Buffer.from('Zürich.txt', 'latin1')]) {
    assert.equal((await upload(call, bytes.toString('latin1'))).status, 204);
    assert.equal(await stored(call), 'Z%C3%BCrich.txt');
    const down = await call(`z_notes(${NOTE})/z_doc/$value`);
    assert.equal(down.headers.get('content-disposition'), 'inline; filename=Z%C3%BCrich.txt');
    assert.equal(down.headers.get('x-ms-file-name'), 'Z%C3%BCrich.txt');
  }
});
