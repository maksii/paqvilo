// @test-kind observation: $batch framing without the declared boundary, JSON batch items with a boolean or array method or URL and an unsupported method, the media type read before the method, the part URL limit on the resolved URL, exposed headers of a cross-origin file download, a backslash file name, and the reasons of refused made-up tokens, checked over loopback HTTP against the live cov6-cross recording (run 1797653369939), step ids per test; invented schema, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { fileNotesDataverse } from './support/file-notes-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000f6';
const SECRET = 'PAQVILO_BATCH_FRAMING_CORS_TOKENS_TEST_SECRET';
const NOTE = '60000000-0000-4000-8000-000000000001';
const SERVICE_EXPOSED =
  'Preference-Applied,OData-EntityId,Location,ETag,OData-Version,Content-Encoding,Transfer-Encoding,Content-Length,Retry-After,REQ_ID';

const start = (t) => fileNotesDataverse(t, { app: APP, secret: SECRET, note: NOTE });

const whoAmI =
  'Content-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\nGET WhoAmI HTTP/1.1\r\nAccept: application/json\r\n\r\n\r\n';
const multipart = (call, boundary, body) =>
  call('$batch', { method: 'POST', headers: { 'content-type': `multipart/mixed; boundary=${boundary}` }, body });
const jsonBatch = (call, requests) =>
  call('$batch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requests }),
  });
const emptyAnswer = (answer) => {
  assert.equal(answer.status, 200);
  assert.match(answer.text, /^--batchresponse_[0-9a-f-]{36}--\r\n$/);
};

// Live cov6-cross cross.batch-boundary-mismatch, .empty-body, .prefix-boundary, .opening-only and .control.
test('a batch body without a delimiter of its declared boundary runs nothing and answers 200', async (t) => {
  const { call } = await start(t);
  emptyAnswer(await multipart(call, 'hdr', `--body\r\n${whoAmI}--body--\r\n`));
  emptyAnswer(await multipart(call, 'e', ''));
  emptyAnswer(await multipart(call, 'p', `--px\r\n${whoAmI}--px--\r\n`));
  emptyAnswer(await multipart(call, 'o', '--o\r\n'));
  const control = await multipart(call, 'c', `--c\r\n${whoAmI}--c--\r\n`);
  assert.equal(control.status, 200);
  assert.match(control.text, /HTTP\/1\.1 200 OK/);
});

// Live cov6-cross cross.json-batch-method-boolean-or-array, .method-array, .url-boolean and .url-array.
test('a JSON batch item whose method or URL is a boolean or an array is refused by the reader', async (t) => {
  const { call } = await start(t);
  const unexpectedArray =
    "An unexpected 'StartArray' node was found when reading from the JSON reader. A 'PrimitiveValue' node was expected.";
  for (const [item, message] of [
    [{ method: true, url: 'WhoAmI' }, "Cannot read the value 'True' as a quoted JSON string value."],
    [{ method: ['GET'], url: 'WhoAmI' }, unexpectedArray],
    [{ method: 'GET', url: false }, "Cannot read the value 'False' as a quoted JSON string value."],
    [{ method: 'GET', url: ['WhoAmI'] }, unexpectedArray],
  ]) {
    const refused = await jsonBatch(call, [{ id: '1', headers: { Accept: 'application/json' }, ...item }]);
    assert.equal(refused.status, 400);
    assert.deepEqual(refused.json, { error: { code: '0x80060888', message } });
  }
});

// Live cov6-cross cross.json-batch-unsupported-method-item.
test('a JSON batch item with an unsupported method finds no resource and ends the batch', async (t) => {
  const { api, call } = await start(t);
  const answer = await jsonBatch(call, [
    { id: '1', method: 'MERGE', url: 'WhoAmI', headers: { Accept: 'application/json' } },
    { id: '2', method: 'GET', url: 'WhoAmI', headers: { Accept: 'application/json' } },
  ]);
  assert.equal(answer.status, 404);
  assert.match(
    answer.text,
    /HTTP\/1\.1 404 Not Found\r\nContent-Type: application\/json; odata\.metadata=minimal\r\nOData-Version: 4\.0\r\n\r\n/,
  );
  assert.ok(
    answer.text.includes(
      `{"error":{"code":"","message":"No HTTP resource was found that matches the request URI '${api.origin}/api/data/v9.2/WhoAmI'."}}`,
    ),
  );
  assert.equal((answer.text.match(/HTTP\/1\.1 /g) ?? []).length, 1);
});

// Live cov6-cross cross.batch-get-method and .delete.
test('a GET or DELETE of $batch without a media type is refused for the missing Content-Type', async (t) => {
  const { call } = await start(t);
  for (const method of ['GET', 'DELETE']) {
    const refused = await call('$batch', { method });
    assert.equal(refused.status, 400, method);
    assert.equal(refused.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.deepEqual(refused.json, { Message: 'The batch request must have a "Content-Type" header.' });
  }
});

// Live cov6-cross cross.batch-part-url-uri-limit-edge.65519, .65520 and .65521: relative part URLs refused once resolved;
// cov7-cross cross.batch-part-url-resolved-limit-edge.65468: a URL of 0xFFF0 characters once resolved is refused too.
test('the part URL limit counts the URL resolved against the service root', async (t) => {
  const { api, call } = await start(t);
  const root = `${api.origin}/api/data/v9.2/`;
  const part = (url) =>
    `--u\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\nGET ${url} HTTP/1.1\r\nAccept: application/json\r\n\r\n\r\n--u--\r\n`;
  const relative = (length) =>
    `z_notes?$filter=z_label%20ne%20'${'v'.repeat(length - "z_notes?$filter=z_label%20ne%20''".length)}'`;
  const below = relative(0xfff0 - root.length - 1);
  assert.equal((root + below).length, 0xfff0 - 1);
  assert.equal((await multipart(call, 'u', part(below))).status, 200);
  const over = await multipart(call, 'u', part(relative(0xfff0 - root.length)));
  assert.equal(over.status, 400);
  assert.deepEqual(over.json, { error: { code: '0x80060888', message: 'Invalid URI: The Uri string is too long.' } });
});

// Live cov6-cross cross.file-download-cors-origin, .range, .column, .no-origin and .chunked-init.
test('a cross-origin file download exposes the service list followed by the file headers', async (t) => {
  const { call } = await start(t);
  const origin = { Origin: 'https://example.invalid' };
  const upload = await call(`z_notes(${NOTE})/z_doc`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': 'c.txt' },
    body: 'hello',
  });
  assert.equal(upload.status, 204);
  for (const [path, headers, list] of [
    [`z_notes(${NOTE})/z_doc/$value`, origin, 'x-ms-file-size, x-ms-file-name, mimetype'],
    [
      `z_notes(${NOTE})/z_doc/$value`,
      { ...origin, range: 'bytes=0-1' },
      'x-ms-file-size, x-ms-file-name, x-ms-chunk-size, mimetype',
    ],
    [`z_notes(${NOTE})/z_doc`, origin, 'x-ms-file-size, x-ms-file-name, mimetype'],
  ]) {
    const answer = await call(path, { headers });
    assert.equal(answer.headers.get('access-control-allow-origin'), '*');
    assert.equal(answer.headers.get('access-control-expose-headers'), `${SERVICE_EXPOSED}, ${list}`);
  }
  const same = await call(`z_notes(${NOTE})/z_doc/$value`);
  assert.equal(same.headers.get('access-control-expose-headers'), 'x-ms-file-size, x-ms-file-name, mimetype');
  const chunked = await call(`z_notes(${NOTE})/z_doc`, {
    method: 'PATCH',
    headers: {
      ...origin,
      'content-type': 'application/octet-stream',
      'x-ms-file-name': 'c2.txt',
      'x-ms-transfer-mode': 'chunked',
    },
  });
  assert.equal(chunked.status, 200);
  assert.equal(chunked.headers.get('access-control-expose-headers'), `${SERVICE_EXPOSED}, x-ms-chunk-size`);
});

// Live cov6-cross cross.file-download-name-with-backslash.*.
test('a file name with backslashes downloads quoted as it is stored', async (t) => {
  const { call } = await start(t);
  const name = 'C:\\temp\\report v2.txt';
  const upload = await call(`z_notes(${NOTE})/z_doc`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/octet-stream', 'x-ms-file-name': name },
    body: 'hello',
  });
  assert.equal(upload.status, 204);
  for (const [path, headers] of [
    [`z_notes(${NOTE})/z_doc/$value`, {}],
    [`z_notes(${NOTE})/z_doc/$value`, { range: 'bytes=0-1' }],
    [`z_notes(${NOTE})/z_doc`, {}],
  ])
    assert.equal((await call(path, { headers })).headers.get('content-disposition'), `inline; filename="${name}"`);
});

// Live cov6-cross cross.auth-forged-signature-environment-audience, .trailing-slash-audience, .alg-none and .hs256.
test('made-up tokens for this environment are refused with the token handler reason', async (t) => {
  const { api, call } = await start(t);
  const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const claims = (aud) => b64({ aud, tid: api.tenantId, nbf: now - 300, exp: now + 3600 });
  const refused = async (bearer) => {
    const answer = await call('WhoAmI', { bearer });
    assert.equal(answer.status, 401);
    return answer.headers.get('401_error_reason');
  };
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const audience = 'IDX10214: Audience validation failed. See https://aka.ms/identitymodel/app-context-switches';
  for (const aud of [api.origin, `${api.origin}/`]) {
    const input = `${b64({ alg: 'RS256', typ: 'JWT', kid: 'invented-kid' })}.${claims(aud)}`;
    assert.equal(
      await refused(`Bearer ${input}.${sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`),
      audience,
    );
  }
  assert.equal(
    await refused(`Bearer ${b64({ alg: 'none', typ: 'JWT' })}.${claims(api.origin)}.`),
    "IDX10504: Unable to validate signature, token does not have a signature: '[PII of type 'System.IdentityModel.Tokens.Jwt.JwtSecurityToken' is hidden. For more details, see https://aka.ms/IdentityModel/PII.]'.",
  );
  const keys = await (await fetch(`${api.authority}/discovery/v2.0/keys`)).json();
  const kid = keys.keys[0].kid;
  const keyId = Buffer.from(kid, 'base64url').toString('hex').toUpperCase();
  assert.equal(
    await refused(`Bearer ${b64({ alg: 'HS256', typ: 'JWT' })}.${claims(api.origin)}.invented`),
    `IDX10517: Signature validation failed. The token's kid is missing. Keys tried: 'Microsoft.IdentityModel.Tokens.X509SecurityKey, KeyId: '${keyId}', InternalId: '${kid}'.'.%0aNumber of keys in TokenValidationParameters: '1'. %0aNumber of keys in Configuration: '0'.%0aExceptions caught:%0a '[PII of type 'System.Text.StringBuilder' is hidden. For more details, see https://aka.ms/IdentityModel/PII.]'.%0atoken: '[PII of type 'System.IdentityModel.Tokens.Jwt.JwtSecurityToken' is hidden. For more details, see https://aka.ms/IdentityModel/PII.]'. See https://aka.ms/IDX10503 for details.`,
  );
});
