// @test-kind observation: the token handler's reasons by signing key (x5t of the authority's key, kid alone, no kid, an unknown kid) and for an undecodable token, punctuated file names on the block upload and the quote it refuses, $metadata under v8.2 and v9.0, and SOAP or Global Discovery parts inside a batch, checked over loopback HTTP against the live cov7-cross recording (run 1797658470274), step ids per test; invented schema, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { fileNotesDataverse } from './support/file-notes-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000f7';
const SECRET = 'PAQVILO_TOKEN_KEYS_FILE_NAMES_TEST_SECRET';
const NOTE = '70000000-0000-4000-8000-000000000001';
const AUDIENCE = 'IDX10214: Audience validation failed. See https://aka.ms/identitymodel/app-context-switches';
const BAD_SIGNATURE = 'IDX10511: Signature validation failed. Ensure valid token is passed.';
const PII = (type) => `'[PII of type '${type}' is hidden. For more details, see https://aka.ms/IdentityModel/PII.]'`;

const start = (t) => fileNotesDataverse(t, { app: APP, secret: SECRET, note: NOTE });
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const forged = (header, claims) => {
  const input = `${b64({ typ: 'JWT', ...header })}.${b64(claims)}`;
  return `Bearer ${input}.${sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
};
const reasonOf = async (call, bearer) => {
  const answer = await call('WhoAmI', { bearer });
  assert.equal(answer.status, 401);
  return answer.headers.get('401_error_reason');
};

// Live cov7-cross cross.auth-known-kid-bad-signature (and .second-key, .truncated, .kid-only, .x5t-only, .no-kid) and
// cross.auth-malformed-token-reasons (and .no-exp-invented-kid, .not-yet-valid, .rs512, .header-not-json, .hs256-with-kid).
test('a refused token is named by its signing key first, then by its lifetime and audience', async (t) => {
  const { api, call } = await start(t);
  assert.equal((await call('WhoAmI')).status, 200);
  const keys = await (await fetch(`${api.authority}/discovery/v2.0/keys`)).json();
  const kid = keys.keys[0].kid;
  const now = Math.floor(Date.now() / 1000);
  const claims = { aud: api.origin, tid: api.tenantId, nbf: now - 300, exp: now + 3600 };
  const withoutExp = { ...claims };
  delete withoutExp.exp;
  // The authority's key named by x5t: the signature is checked first, whatever the lifetime or the algorithm.
  assert.equal(await reasonOf(call, forged({ alg: 'RS256', kid, x5t: kid }, claims)), BAD_SIGNATURE);
  assert.equal(await reasonOf(call, forged({ alg: 'RS256', kid, x5t: kid }, withoutExp)), BAD_SIGNATURE);
  assert.equal(
    await reasonOf(call, forged({ alg: 'RS256', kid, x5t: kid }, { ...claims, nbf: now + 3600, exp: now + 7200 })),
    BAD_SIGNATURE,
  );
  assert.equal(await reasonOf(call, forged({ alg: 'RS512', kid, x5t: kid }, claims)), BAD_SIGNATURE);
  const whole = forged({ alg: 'RS256', kid, x5t: kid }, claims);
  assert.equal(await reasonOf(call, whole.slice(0, whole.lastIndexOf('.') + 41)), BAD_SIGNATURE);
  // A kid alone names no key (the handler's KeyId is the hex thumbprint): the audience text.
  assert.equal(await reasonOf(call, forged({ alg: 'RS256', kid }, claims)), AUDIENCE);
  assert.equal(await reasonOf(call, forged({ alg: 'HS256', kid }, claims)), AUDIENCE);
  // No kid: every key is tried and listed.
  const keyId = Buffer.from(kid, 'base64url').toString('hex').toUpperCase();
  const tried = `IDX10517: Signature validation failed. The token's kid is missing. Keys tried: 'Microsoft.IdentityModel.Tokens.X509SecurityKey, KeyId: '${keyId}', InternalId: '${kid}'.'.%0aNumber of keys in TokenValidationParameters: '1'. %0aNumber of keys in Configuration: '0'.%0aExceptions caught:%0a ${PII('System.String')}.%0atoken: ${PII('System.IdentityModel.Tokens.Jwt.JwtSecurityToken')}. See https://aka.ms/IDX10503 for details.`;
  assert.equal(await reasonOf(call, forged({ alg: 'RS256', x5t: kid }, claims)), tried);
  assert.equal(await reasonOf(call, forged({ alg: 'RS256' }, claims)), tried);
  // An unknown key: the lifetime first.
  assert.equal(
    await reasonOf(call, forged({ alg: 'RS256', kid: 'invented-kid' }, withoutExp)),
    "IDX10225: Lifetime validation failed. The token is missing an Expiration Time. Tokentype: 'System.IdentityModel.Tokens.Jwt.JwtSecurityToken'.",
  );
  assert.equal(await reasonOf(call, 'Bearer abc.def.ghi'), 'Unable to decode a part of the JWT token.');
});

// Live cov7-cross cross.file-name-separators-without-quote.comma.blocks, .apostrophe.blocks (and their downloads) and
// .blocks-quote.init.
test('the block upload stores a punctuated name and refuses a quoted one', async (t) => {
  const { call } = await start(t);
  const json = { 'content-type': 'application/json' };
  const post = (name, body) => call(name, { method: 'POST', headers: json, body: JSON.stringify(body) });
  const target = { '@odata.type': 'Microsoft.Dynamics.CRM.z_note', z_noteid: NOTE };
  const upload = async (name) => {
    const init = await post('InitializeFileBlocksUpload', {
      Target: target,
      FileAttributeName: 'z_doc',
      FileName: name,
    });
    if (init.status !== 200) return init;
    const token = init.json.FileContinuationToken;
    const block = {
      BlockId: 'MDAwMDA=',
      BlockData: Buffer.from('block').toString('base64'),
      FileContinuationToken: token,
    };
    assert.equal((await post('UploadBlock', block)).status, 204);
    const commit = { FileName: name, MimeType: 'text/plain', BlockList: ['MDAwMDA='], FileContinuationToken: token };
    return post('CommitFileBlocksUpload', commit);
  };
  for (const [name, disposition] of [
    ['Smith, John.docx', 'inline; filename="Smith, John.docx"'],
    ["it's.txt", "inline; filename=it's.txt"],
  ]) {
    assert.equal((await upload(name)).status, 200);
    const value = await call(`z_notes(${NOTE})/z_doc/$value`);
    assert.equal(value.text, 'block');
    assert.equal(value.headers.get('content-disposition'), disposition);
  }
  const quoted = await upload('q"uote.txt');
  assert.equal(quoted.status, 400);
  assert.deepEqual(quoted.json, { error: { code: '0x80040216', message: 'An unexpected error occurred.' } });
});

// Live cov7-cross cross.version-v90-metadata-document, .v91, .v82 and .v92.
test('$metadata under a v8 service root is the annotated document; v9.0 and v9.1 answer the v9.2 one', async (t) => {
  const { call } = await start(t);
  const read = async (path) => {
    const answer = await call(path, { headers: { accept: 'application/xml' } });
    assert.equal(answer.status, 200);
    return answer;
  };
  const plain = await read('$metadata');
  const annotated = await read('$metadata?annotations=true');
  assert.notEqual(plain.text, annotated.text);
  for (const version of ['v9.0', 'v9.1']) assert.equal((await read(`../${version}/$metadata`)).text, plain.text);
  const v82 = await read('../v8.2/$metadata');
  assert.equal(v82.text, annotated.text);
  assert.equal(v82.headers.get('etag'), plain.headers.get('etag'));
});

// Live cov7-cross cross.batch-part-soap-or-discovery-url and .discovery.
test('a SOAP or Global Discovery part finds no Web API resource and ends the batch with its 404', async (t) => {
  const { api, call } = await start(t);
  for (const path of ['/XRMServices/2011/Organization.svc/web', '/api/discovery/v2.0/Instances']) {
    const part = (url) =>
      `--s\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\nGET ${url} HTTP/1.1\r\nAccept: application/json\r\n\r\n\r\n`;
    const answer = await call('$batch', {
      method: 'POST',
      headers: { 'content-type': 'multipart/mixed; boundary=s' },
      body: `${part(path)}${part('WhoAmI')}--s--\r\n`,
    });
    assert.equal(answer.status, 404);
    const parts = answer.text.split(/--batchresponse_[0-9a-f-]{36}(?:--)?\r\n/).filter(Boolean);
    assert.deepEqual(parts, [
      `Content-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\nHTTP/1.1 404 Not Found\r\nContent-Type: application/json; charset=utf-8\r\n\r\n{"Message":"No HTTP resource was found that matches the request URI '${api.origin}${path}'."}\r\n`,
    ]);
  }
});
