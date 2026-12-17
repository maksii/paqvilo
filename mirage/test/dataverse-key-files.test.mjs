// @test-kind observation: file and image columns addressed by alternate key on the direct Dataverse Web API over loopback HTTP, checked against live answers recorded on 2026-12-17 (dec17 run open41 code.*, codeCase.*, named.*, upper.* and missing.*; steps cited per test); invented schema, not replay cases
// dataverse-files.mjs takes a row named by an alternate key like one named by its id: upload, raw value, range, delete, and
// a file column read as a property.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MISSING, WIDGET, fault, keyRulesApi } from './support/dataverse-key-rules.mjs';

// A 1x1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const CONTENT = Buffer.from('file of code');
const upload = (send, path, bytes, name) =>
  send('PATCH', path, { body: bytes, headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': name } });
const noFile = (column, id) => [
  404,
  '0x80040217',
  `No file attachment found for attribute: ${column} EntityId: ${id}.`,
];

test('a file column by alternate key: upload, raw value, range, property, delete', async (t) => {
  const { send, base } = await keyRulesApi(t);
  // [recorded run, row as addressed, the key the property's context names]
  for (const [run, row, context] of [
    ['open41 code', "widgets(code='c-1')", "'c-1'"],
    ['open41 named', `widgets(widgetid=${WIDGET(1)})`, WIDGET(1)],
    ['open41 upper', `widgets(${WIDGET(1).toUpperCase()})`, WIDGET(1)],
  ]) {
    const file = `${row}/doc`;
    // *.file.empty: an empty file column has no attachment.
    assert.deepEqual(fault(await send('GET', `${file}/$value`)), noFile('doc', WIDGET(1)), `${run}.file.empty`);
    // *.file.upload
    const put = await upload(send, file, CONTENT, 'a.txt');
    assert.equal(put.status, 204, `${run}.file.upload ${put.text}`);
    // *.file.value, *.file.full
    for (const path of [`${file}/$value`, `${file}/$value?size=full`]) {
      const value = await send('GET', path);
      assert.equal(value.status, 200, path);
      assert.equal(value.text, 'file of code', path);
      assert.equal(value.headers['content-type'], 'application/octet-stream', path);
      assert.equal(value.headers['x-ms-file-name'], 'a.txt', path);
      assert.equal(value.headers['x-ms-file-size'], '12', path);
      assert.equal(value.headers['content-disposition'], 'inline; filename=a.txt', path);
      assert.equal(value.headers.mimetype, 'text/plain', path);
    }
    // *.file.range
    const range = await send('GET', `${file}/$value`, { headers: { range: 'bytes=0-3' } });
    assert.equal(range.status, 206, `${run}.file.range`);
    assert.equal(range.text, 'file', `${run}.file.range`);
    assert.equal(range.headers['content-range'], 'bytes 0-3/12', `${run}.file.range`);
    assert.equal(range.headers['x-ms-file-size'], '12', `${run}.file.range`);
    // *.file.property: the content in base64, the file headers, and a context whose key is the normalised one.
    const property = await send('GET', file);
    assert.equal(property.status, 200, `${run}.file.property`);
    assert.deepEqual(
      property.json,
      { '@odata.context': `${base}$metadata#widgets(${context})/doc`, value: CONTENT.toString('base64') },
      `${run}.file.property`,
    );
    assert.equal(property.headers['x-ms-file-name'], 'a.txt', `${run}.file.property`);
    assert.equal(property.headers['x-ms-file-size'], '12', `${run}.file.property`);
    assert.equal(property.headers['content-disposition'], 'inline; filename=a.txt', `${run}.file.property`);
    assert.match(
      property.headers['content-type'],
      /^application\/json; odata\.metadata=minimal/,
      `${run}.file.property`,
    );
    // *.file.delete, *.file.again, *.file.after
    assert.equal((await send('DELETE', file)).status, 204, `${run}.file.delete`);
    assert.equal((await send('DELETE', file)).status, 204, `${run}.file.again`);
    assert.deepEqual(fault(await send('GET', `${file}/$value`)), noFile('doc', WIDGET(1)), `${run}.file.after`);
  }
});

test('an image column by alternate key answers its thumbnail and ignores Range', async (t) => {
  const { send, base } = await keyRulesApi(t);
  for (const [run, row, context] of [
    ['open41 code', "widgets(code='c-1')", "'c-1'"],
    ['open41 named', `widgets(widgetid=${WIDGET(1)})`, WIDGET(1)],
  ]) {
    const image = `${row}/photo`;
    // *.image.empty: an empty image is 204.
    assert.equal((await send('GET', `${image}/$value`)).status, 204, `${run}.image.empty`);
    assert.equal((await upload(send, image, PNG, 'a.png')).status, 204, `${run}.image.upload`);
    const value = await send('GET', `${image}/$value`);
    assert.equal(value.status, 200, `${run}.image.value`);
    assert.equal(value.headers['content-type'], 'application/octet-stream', `${run}.image.value`);
    assert.equal(value.headers['x-ms-file-name'], undefined, `${run}.image.value`);
    assert.deepEqual(value.bytes.subarray(1, 4).toString('latin1'), 'PNG', `${run}.image.value`);
    // *.image.range: the thumbnail is answered whole.
    const range = await send('GET', `${image}/$value`, { headers: { range: 'bytes=0-3' } });
    assert.equal(range.status, 200, `${run}.image.range`);
    assert.equal(range.headers['content-range'], undefined, `${run}.image.range`);
    assert.deepEqual(range.bytes, value.bytes, `${run}.image.range`);
    // *.image.full: a column that keeps no full image has none.
    assert.equal((await send('GET', `${image}/$value?size=full`)).status, 204, `${run}.image.full`);
    // *.image.property
    const property = await send('GET', image);
    assert.equal(property.status, 200, `${run}.image.property`);
    assert.equal(
      property.json['@odata.context'],
      `${base}$metadata#widgets(${context})/photo`,
      `${run}.image.property`,
    );
    assert.deepEqual(Buffer.from(property.json.value, 'base64'), value.bytes, `${run}.image.property`);
    assert.equal((await send('DELETE', image)).status, 204, `${run}.image.delete`);
    assert.equal((await send('DELETE', image)).status, 204, `${run}.image.again`);
    assert.equal((await send('GET', `${image}/$value`)).status, 204, `${run}.image.after`);
  }
});

test('file and image requests for a row that is not there name the key of the request', async (t) => {
  const { send } = await keyRulesApi(t);
  const missingKey = [404, '0x80060891', 'A record with the specified key values does not exist in widget entity'];
  const missingRow = [404, '0x80040217', `Entity 'widget' With Id = ${MISSING} Does Not Exist`];
  // open41 missing.code.*, missing.named.*, missing.id.*
  for (const [row, expected] of [
    ["widgets(code='none')", missingKey],
    [`widgets(widgetid=${MISSING})`, missingRow],
    [`widgets(${MISSING})`, missingRow],
  ])
    for (const column of ['doc', 'photo']) {
      const path = `${row}/${column}`;
      assert.deepEqual(fault(await send('GET', `${path}/$value`)), expected, `${path}/$value`);
      assert.deepEqual(fault(await send('GET', path)), expected, `GET ${path}`);
      assert.deepEqual(fault(await upload(send, path, PNG, 'a.png')), expected, `PATCH ${path}`);
      assert.deepEqual(fault(await send('DELETE', path)), expected, `DELETE ${path}`);
    }
});
