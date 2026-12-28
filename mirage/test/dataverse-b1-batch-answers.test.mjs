// @test-kind observation: $batch answers over loopback HTTP checked against private live runs of 2026-12 (dec17-lead plans open3 batch.type.*, gaps batch.part-annotations-paging, earlier bb1797350530070.007; cited per test); invented schema, not replay cases
// What a $batch refuses before it reads its parts, when it says nosniff, and the headers of its parts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000d1';
const SECRET = 'PAQVILO_B1_BATCH_ANSWERS_TEST_SECRET';
const ITEM = '20000000-0000-4000-8000-0000000000d1';
const OTHER = '20000000-0000-4000-8000-0000000000d2';

function fixtureState() {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    userConfigured: true,
    fields: { x_name: { dataverseType: 'nvarchar' }, x_doc: { dataverseType: 'file', MaxSizeInKB: 64 } },
    relationships: {},
  };
  state.tables.x_item = [
    { x_itemid: ITEM, x_name: 'alpha' },
    { x_itemid: OTHER, x_name: 'beta' },
  ];
  return state;
}

async function start(t) {
  const { api, token } = await signedInDataverse(t, { app: APP, secret: SECRET, state: fixtureState() });
  const send = async (method, path, body, headers = {}) => {
    const response = await fetch(`${api.origin}/api/data/v9.2/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'accept-encoding': 'identity', ...headers },
      body,
    });
    return { status: response.status, headers: response.headers, text: await response.text() };
  };
  const batch = (contentType, body) =>
    send('POST', '$batch', body, contentType === undefined ? {} : { 'content-type': contentType });
  return { send, batch };
}

const nosniff = (answer) => answer.headers.get('x-content-type-options') === 'nosniff';
const readPart = (path, headers = []) =>
  [
    '--b',
    'Content-Type: application/http',
    'Content-Transfer-Encoding: binary',
    '',
    `GET /api/data/v9.2/${path} HTTP/1.1`,
    ...headers,
    '',
    '',
    '--b--',
    '',
  ].join('\r\n');

// Live open3 batch.type.text, .mixed, .form, .related, .empty, .json, .quoted, .upper.
test('a $batch names the media type it takes before it reads the body, and says nosniff only with parts', async (t) => {
  const { batch } = await start(t);
  const body = readPart(`x_items(${ITEM})?$select=x_name`);
  const typeMessage = "The batch request must have 'multipart/mixed' or 'application/json' as the media type.";
  for (const [type, message] of [
    ['text/plain', typeMessage],
    ['multipart/form-data;boundary=b', typeMessage],
    ['multipart/related;boundary=b', typeMessage],
    ['multipart/mixed', 'The batch request must have a boundary specification in the "Content-Type" header.'],
    ['multipart/mixed;boundary=', 'The batch request must have a "Content-Type" header.'],
  ]) {
    const answer = await batch(type, body);
    assert.equal(answer.status, 400, type);
    assert.equal(answer.headers.get('content-type'), 'application/json; charset=utf-8', type);
    assert.deepEqual(JSON.parse(answer.text), { Message: message }, type);
    assert.equal(answer.headers.get('odata-version'), null, type);
    assert.equal(nosniff(answer), false, type);
  }
  // A multipart body read as JSON fails in the reader: the OData envelope, still without nosniff.
  const json = await batch('application/json', body);
  assert.equal(json.status, 400);
  assert.equal(json.headers.get('content-type'), 'application/json; odata.metadata=minimal');
  assert.deepEqual(JSON.parse(json.text).error, {
    code: '0x80060888',
    message: "Invalid JSON. The value '--' is not a valid number.",
  });
  assert.equal(nosniff(json), false);
  for (const type of ['multipart/mixed;boundary="b"', 'Multipart/Mixed;Boundary=b']) {
    const answer = await batch(type, body);
    assert.equal(answer.status, 200, type);
    assert.match(answer.headers.get('content-type'), /^multipart\/mixed; boundary=batchresponse_[0-9a-f-]{36}$/);
    assert.equal(nosniff(answer), true, type);
    assert.match(
      answer.text,
      /HTTP\/1\.1 200 OK\r\nETag: W\/"\d+"\r\nCache-Control: no-cache\r\nPragma: no-cache\r\nX-Content-Type-Options: nosniff\r\n/,
    );
  }
});

// Live gaps batch.part-annotations-paging.
test('a collection part names its applied preferences last, as a list without blanks', async (t) => {
  const { batch } = await start(t);
  const answer = await batch(
    'multipart/mixed;boundary=b',
    readPart('x_items?$select=x_name', ['Prefer: odata.include-annotations="*",odata.maxpagesize=1']),
  );
  assert.equal(answer.status, 200);
  assert.match(
    answer.text,
    /X-Content-Type-Options: nosniff\r\nContent-Type: application\/json; odata\.metadata=minimal\r\nOData-Version: 4\.0\r\nPreference-Applied: odata\.include-annotations="\*",odata\.maxpagesize=1\r\n\r\n\{/,
  );
});

// Live earlier bb1797350530070.007.
test('a file part names its exposed headers as a list without blanks', async (t) => {
  const { send, batch } = await start(t);
  const upload = await send('PATCH', `x_items(${ITEM})/x_doc`, Buffer.from('hello'), {
    'content-type': 'application/octet-stream',
    'x-ms-file-name': 'probe.bin',
  });
  assert.equal(upload.status, 204, upload.text);
  const answer = await batch('multipart/mixed; boundary=b', readPart(`x_items(${ITEM})/x_doc/$value`));
  assert.equal(answer.status, 200);
  assert.match(
    answer.text,
    /HTTP\/1\.1 200 OK\r\nx-ms-file-size: 5\r\nx-ms-file-name: probe\.bin\r\nmimetype: application\/octet-stream\r\nAccess-Control-Expose-Headers: x-ms-file-size,x-ms-file-name,mimetype\r\nX-Content-Type-Options: nosniff\r\nContent-Type: application\/octet-stream\r\n/,
  );
});
