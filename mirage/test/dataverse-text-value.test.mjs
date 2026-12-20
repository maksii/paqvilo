// @test-kind observation: the byte order mark and the text of primitive /$value reads follow the live December 2026 reads of text, whole number, Boolean, decimal, money and date columns; the provider media types are the local contract
import { specimenApi, ID, API } from './support/specimen-api.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PNG } from 'pngjs';
import { encodeDataverseText } from '../lib/dataverse-text-value.mjs';
import { pngThumbnail } from '../lib/portal-png.mjs';
test('primitive text encoding respects explicit provider MIME types and header casing', () => {
  for (const name of ['content-type', 'Content-Type', 'CONTENT-TYPE']) {
    for (const type of ['application/octet-stream', 'Application/JSON; charset=utf-8', 'application/xml']) {
      const result = { status: 200, headers: { [name]: type }, body: 'provider bytes' };
      assert.equal(encodeDataverseText({ kind: 'value' }, result), result);
    }
    const result = { status: 200, headers: { [name]: 'Text/Plain; charset=UTF-8' }, body: 'value' };
    const encoded = encodeDataverseText({ kind: 'value' }, result);
    assert.equal(encoded.body, '\uFEFFvalue');
    assert.equal(encoded.headers, result.headers);
  }
  const existingBom = { status: 200, body: '\uFEFFliteral leading character' };
  assert.equal(
    encodeDataverseText({ kind: 'value' }, existingBom).body,
    '\uFEFF\uFEFFliteral leading character',
    'encoding BOM does not consume an authored leading character',
  );
});
// @test-kind observation: live December 2026 $value reads answer False, 12.5000000000 and 12/17/2026 6:14:01 AM +00:00 after a byte order mark; the image column reads follow hosted session F2 thumbs runs a and b (paqvilo-developer hosted-f2 summary-F2 Files, the dataverse: reads): $value answers the re-encoded thumbnail, size=full the upload byte for byte
test('Dataverse primitive text and counts carry a BOM without changing JSON, nulls or binary streams', async (t) => {
  const { api, request } = await specimenApi(t);
  const raw = async (path, expected) => {
    const response = await request(path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('content-type'), 'text/plain');
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.deepEqual(bytes, Buffer.from('\uFEFF' + expected), path);
  };
  for (const [column, value] of Object.entries({
    name: 'Unicode Ω 日本語 😀',
    memo: 'line one\r\nline two',
    quantity: '7',
    enabled: 'True',
    amount: '1.2500000000',
    price: '2.5000000000',
    stamp: '1/15/2020 12:34:56 PM +00:00',
  }))
    await t.test(column, () => raw(`specimens(${ID})/${column}/$value`, value));
  await raw('specimens/$count', '1');
  await raw(`specimens(${ID})/parts/$count`, '1');
  await raw('activitypointers/$count', '0');
  const empty = await request(`specimens(${ID})/empty/$value`);
  assert.equal(empty.status, 204);
  assert.equal((await empty.arrayBuffer()).byteLength, 0);
  const json = await request(`specimens(${ID})/name`),
    jsonBytes = Buffer.from(await json.arrayBuffer());
  assert.notDeepEqual(jsonBytes.subarray(0, 3), Buffer.from([239, 187, 191]));
  assert.equal(JSON.parse(jsonBytes).value, 'Unicode Ω 日本語 😀');
  const file = Buffer.from('\uFEFFbinary file bytes');
  assert.equal(
    (
      await request(`specimens(${ID})/attachment`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': 'owned.txt' },
        body: file,
      })
    ).status,
    204,
  );
  const download = await request(`specimens(${ID})/attachment/$value`);
  assert.equal(download.status, 200);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), file);
  const png = PNG.sync.write({ width: 1, height: 1, data: Buffer.from([25, 50, 75, 255]) });
  assert.equal(
    (
      await request(`specimens(${ID})`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ photo: png.toString('base64') }),
      })
    ).status,
    204,
  );
  for (const [suffix, expected] of [
    ['', pngThumbnail(png)],
    ['?size=full', png],
  ]) {
    const image = await request(`specimens(${ID})/photo/$value${suffix}`);
    assert.equal(image.status, 200);
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), expected, suffix || 'thumbnail');
  }
  const batch = await request('$batch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      requests: [
        { id: 'raw', method: 'GET', url: `${api.origin}${API}specimens(${ID})/quantity/$value` },
        { id: 'count', method: 'GET', url: `${api.origin}${API}specimens/$count` },
      ],
    }),
  });
  assert.equal(batch.status, 200);
  const batchBytes = Buffer.from(await batch.arrayBuffer());
  assert.ok(batchBytes.includes(Buffer.from('\r\n\r\n\uFEFF7\r\n')));
  assert.ok(batchBytes.includes(Buffer.from('\r\n\r\n\uFEFF1\r\n')));
  assert.equal((batchBytes.toString().match(/Content-Type: text\/plain/gi) ?? []).length, 2);
});

// @test-kind observation: Dataverse v9.2 HTTP text and memo writes with and without If-Match, December 2026, followed by reads of the affected IDs.
test('a NUL in a Web API Upsert fails before direct field validation when a RetrieveMultiple step is registered', async (t) => {
  const { store, request } = await specimenApi(t);
  store.setPluginPipeline(
    () => undefined,
    ({ operation }) => operation === 'retrievemultiple',
  );
  const path = 'specimens(' + ID + ')';
  const missing = 'specimens(20000000-0000-4000-8000-000000000002)';
  const include = { prefer: 'return=representation,odata.include-annotations="*"' };
  const read = () => request(path + '?$select=name,memo');
  const original = await read();
  const etag = original.headers.get('etag');
  assert.ok(etag);
  const before = await original.json();
  const rejected = async (method, url, body, headers = {}) => {
    const response = await request(url, {
      method,
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...headers },
    });
    assert.equal(response.status, 400);
    return (await response.json()).error;
  };
  const message = "System.ArgumentException: '.', hexadecimal value 0x00, is an invalid character.";
  const upsert = { code: '0x80040216', message };
  const annotated = { ...upsert, '@Microsoft.PowerApps.CDS.InnerError.Message': message };
  assert.deepEqual(await rejected('PATCH', missing, { memo: '\u0000' }, include), annotated);
  assert.equal((await request(missing)).status, 404);
  for (const field of ['name', 'memo']) {
    const body = { [field]: '\u0000' };
    assert.deepEqual(await rejected('PATCH', path, body, include), annotated);
    assert.deepEqual(await rejected('PATCH', path, { [field]: 'a\u0000b' }), upsert);
    const direct = await Promise.all([
      rejected('POST', 'specimens', body, include),
      rejected('PATCH', path, body, { ...include, 'if-match': '*' }),
      rejected('PATCH', path, body, { ...include, 'if-match': etag }),
      rejected('PUT', path + '/' + field, { value: '\u0000' }, include),
    ]);
    for (const error of direct) {
      assert.equal(error.code, '0x80040278');
      assert.equal(
        error.message,
        "Invalid character in field '" + field + "': '.', hexadecimal value 0x00, is an invalid character.",
      );
      assert.equal(error['@Microsoft.PowerApps.CDS.ErrorDetails.ApiExceptionMessageName'], 'InvalidCharactersInField');
    }
  }
  const after = await read();
  assert.equal(after.headers.get('etag'), etag);
  assert.deepEqual(await after.json(), before);
});

// @test-kind observation: live Dataverse v9.2 on 2026-12-17, the same upsert with the table's RetrieveMultiple steps disabled and enabled
test('a NUL in a Web API Upsert answers the column rule when no RetrieveMultiple step is registered', async (t) => {
  const { request } = await specimenApi(t);
  for (const path of [`specimens(${ID})`, 'specimens(20000000-0000-4000-8000-000000000002)']) {
    const response = await request(path, {
      method: 'PATCH',
      body: JSON.stringify({ name: '\u0000' }),
      headers: { 'content-type': 'application/json', prefer: 'odata.include-annotations="*"' },
    });
    assert.equal(response.status, 400);
    const { error } = await response.json();
    assert.equal(error.code, '0x80040278');
    assert.equal(
      error.message,
      "Invalid character in field 'name': '.', hexadecimal value 0x00, is an invalid character.",
    );
    // It is refused before any step of the write, so no annotation names one.
    assert.deepEqual(
      Object.keys(error).filter((name) => name.startsWith('@')),
      ['@Microsoft.PowerApps.CDS.HelpLink', '@Microsoft.PowerApps.CDS.InnerError.Message'],
    );
  }
});
