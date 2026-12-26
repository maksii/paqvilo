// @test-kind observation: the Web API's HTTP layer (version segment, bearer refusals, Prefer and OPTIONS before the bearer, CORS, HEAD length, MERGE, charset, content coding, link versions, OData-Version after path resolution, collation) checked over loopback HTTP against the live cov2-cross recording (run 1797632289585, step ids per test); invented schema, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { webApiCoding } from '../lib/http-content-encoding.mjs';
import { compareForFilter, compareSortKeys, equalityKey, makeSortKey } from '../lib/dataverse-values.mjs';
import { jsonOf, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000e1';
const SECRET = 'PAQVILO_HTTP_FRONT_END_TEST_SECRET';
const ITEM = '20000000-0000-4000-8000-0000000000e1';
const CHILD = '30000000-0000-4000-8000-0000000000e1';
const FORMAT = 'Authorization header value format is incorrect (Expected Format:Bearer access_token).';

// A shelf of books: the one-to-many link the $ref check needs, nothing else.
function fixtureState() {
  const state = emptyState();
  const table = (logicalName, entitySet, extra) => ({
    logicalName,
    entitySet,
    idColumn: `${logicalName}id`,
    nameColumn: 'z_title',
    ...extra,
  });
  state.mappings.z_shelf = table('z_shelf', 'z_shelves', {
    fields: { z_title: { dataverseType: 'nvarchar' } },
    relationships: { z_books: { entity: 'z_book', many: true, from: 'z_shelfid', to: 'z_holderid' } },
  });
  state.mappings.z_book = table('z_book', 'z_books', {
    fields: { z_title: { dataverseType: 'nvarchar' }, z_holderid: { dataverseType: 'lookup' } },
    relationships: { z_holder: { entity: 'z_shelf', many: false, from: 'z_holderid', to: 'z_shelfid' } },
  });
  state.tables.z_shelf = [{ z_shelfid: ITEM, z_title: 'upper' }];
  state.tables.z_book = [{ z_bookid: CHILD, z_title: 'atlas' }];
  return state;
}

async function start(t) {
  const { api, store, token } = await signedInDataverse(t, { app: APP, secret: SECRET, state: fixtureState() });
  const call = async (path, { method = 'GET', headers = {}, body, anonymous = false } = {}) => {
    const response = await fetch(`${api.origin}${path}`, {
      method,
      headers: { ...(anonymous ? {} : { authorization: `Bearer ${token}` }), ...headers },
      body,
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    const text = bytes.toString('utf8');
    return { status: response.status, headers: response.headers, bytes, text, json: jsonOf(text) };
  };
  return { api, store, call };
}

// An invented, unsigned token: nothing in it is a credential.
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
// The header the live made-up tokens carried (cov2-cross auth-bad-signature-jwt, auth-expired-unsigned-jwt).
const inventedToken = (claims) =>
  `Bearer ${b64({ alg: 'RS256', typ: 'JWT', kid: 'invented-by-paqvilo-plan' })}.${b64(claims)}.invented`;

// Live version-v82, version-uppercase-v, path-prefix-case, version-unknown-v93, version-missing, version-bare-v9,
// version-api-data-root, version-api-data-root.noslash, auth-missing-unknown-version.
test('the version segment: served versions in any case, a 501 for another version, a 500 or a 400 for none', async (t) => {
  const { api, call } = await start(t);
  const v82 = await call('/api/data/v8.2/WhoAmI');
  assert.equal(v82.status, 200);
  assert.equal(
    v82.json['@odata.context'],
    `${api.origin}/api/data/v8.2/$metadata#Microsoft.Dynamics.CRM.WhoAmIResponse`,
  );
  const upper = await call('/api/data/V9.2/WhoAmI');
  assert.equal(
    upper.json['@odata.context'],
    `${api.origin}/api/data/V9.2/$metadata#Microsoft.Dynamics.CRM.WhoAmIResponse`,
  );
  const prefix = await call('/API/Data/v9.2/WhoAmI');
  assert.equal(
    prefix.json['@odata.context'],
    `${api.origin}/api/data/v9.2/$metadata#Microsoft.Dynamics.CRM.WhoAmIResponse`,
  );

  const unavailable = await call('/api/data/v9.3/WhoAmI');
  assert.equal(unavailable.status, 501);
  assert.deepEqual(unavailable.json, {
    error: { code: '0x8006088a', message: "Requested API Version 'v9.3' is not available" },
  });
  assert.equal(unavailable.headers.get('req_id')?.includes(','), false);
  assert.equal((await call('/api/data/v9.3/WhoAmI', { anonymous: true })).status, 401);

  for (const path of ['/api/data/WhoAmI', '/api/data/v9/WhoAmI']) {
    const unreadable = await call(path);
    assert.equal(unreadable.status, 500, path);
    assert.equal(unreadable.text, '');
    assert.equal(unreadable.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(unreadable.headers.get('req_id'), null);
    assert.equal(unreadable.headers.get('odata-version'), null);
    assert.equal(unreadable.headers.get('x-ms-ratelimit-burst-remaining-xrm-requests'), null);
  }
  const message =
    'Requested API Version must be provided.  Please provide in the format /api/data/v<Major>.<Minor>/ (example: /api/data/v7.2/)';
  const root = await call('/api/data/');
  assert.equal(root.status, 400);
  assert.deepEqual(root.json, { Message: message });
  assert.equal(root.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(root.headers.get('odata-version'), null);
  assert.equal(root.headers.get('x-ms-dop-hint'), '4');
  const bare = await call('/api/data');
  assert.deepEqual(bare.json, { Message: message });
  assert.equal(bare.headers.get('x-ms-ratelimit-burst-remaining-xrm-requests'), null);
  assert.equal(bare.headers.get('x-ms-dop-hint'), null);
});

// Live version-batch-part-other-version.
test('a $batch part that names a version the service does not serve answers 501 in its part', async (t) => {
  const { call } = await start(t);
  const part = (path) =>
    `--b\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\nGET ${path} HTTP/1.1\r\nAccept: application/json\r\n\r\n`;
  const answer = await call('/api/data/v9.2/$batch', {
    method: 'POST',
    headers: { 'content-type': 'multipart/mixed; boundary=b' },
    body: `${part('/api/data/v9.0/WhoAmI')}${part('/api/data/v9.3/WhoAmI')}--b--\r\n`,
  });
  assert.match(answer.text, /HTTP\/1\.1 200 OK/);
  assert.match(
    answer.text,
    /HTTP\/1\.1 501 Not Implemented\r\nContent-Type: application\/json; odata\.metadata=minimal\r\nOData-Version: 4\.0\r\n\r\n\{"error":\{"code":"0x8006088a","message":"Requested API Version 'v9\.3' is not available"\}\}/,
  );
});

// Live auth-missing-www-authenticate, auth-malformed-bearer, auth-wrong-scheme-basic, auth-empty-bearer,
// auth-bad-signature-jwt, auth-expired-unsigned-jwt.
test('every bearer refusal is a text/html 401 with the front end reason and one unquoted challenge', async (t) => {
  const { api, call } = await start(t);
  const challenge = `Bearer authorization_uri=${api.origin}/${api.tenantId}/oauth2/authorize, resource_id=${api.origin}/`;
  const refused = async (authorization) => {
    const answer = await call('/api/data/v9.2/WhoAmI', {
      anonymous: true,
      headers: authorization ? { authorization } : {},
    });
    assert.equal(answer.status, 401);
    assert.equal(answer.text, '');
    assert.equal(answer.headers.get('www-authenticate'), challenge);
    assert.equal(answer.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(answer.headers.get('nativewebsession-version'), '2');
    assert.equal(answer.headers.get('odata-version'), null);
    return answer.headers.get('401_error_reason');
  };
  assert.equal(await refused(undefined), 'Authorization header is missing.');
  for (const authorization of ['Bearer not-a-jwt', 'Basic dXNlcjpwYXNz', 'Bearer '])
    assert.equal(await refused(authorization), FORMAT, authorization);
  const future = Math.floor(Date.now() / 1000) + 3600;
  const elsewhere = { aud: 'https://invented.example.invalid', iss: 'https://invented.example.invalid/', exp: future };
  assert.equal(
    await refused(inventedToken(elsewhere)),
    'IDX10214: Audience validation failed. See https://aka.ms/identitymodel/app-context-switches',
  );
  assert.match(
    await refused(inventedToken({ ...elsewhere, exp: 1700000600 })),
    /^IDX10223: Lifetime validation failed\. The token is expired\. ValidTo \(UTC\): '11\/14\/2023 10:23:20 PM', Current time \(UTC\): '\d{1,2}\/\d{1,2}\/\d{4} \d{1,2}:\d\d:\d\d [AP]M'\.$/,
  );
  // A token for this service whose kid names no key of the authority is still refused, after its lifetime and audience, with
  // the audience text (live cov6-cross cross.auth-forged-signature-environment-audience).
  const forged = { aud: api.origin, iss: `${api.origin}/${api.tenantId}/`, tid: api.tenantId, exp: future };
  assert.equal(
    await refused(inventedToken(forged)),
    'IDX10214: Audience validation failed. See https://aka.ms/identitymodel/app-context-switches',
  );
});

// Live auth-soap-get-anonymous.
test('an anonymous GET of the SOAP endpoint is challenged for WS-Federation', async (t) => {
  const { call } = await start(t);
  const answer = await call('/XRMServices/2011/Organization.svc/web', { anonymous: true });
  assert.equal(answer.status, 401);
  assert.equal(
    answer.headers.get('www-authenticate'),
    'Bearer redirect_uri=https%3a%2f%2flogin.microsoftonline.com%2fcommon%2fwsfed, realm=Microsoft.CRM',
  );
  assert.equal(answer.headers.get('x-content-type-options'), 'nosniff');
});

// @test-kind compatibility: the Dataverse SDK clients write the SdkClientVersion query parameter in different cases (ServiceClient sends SDKClientVersion) and read authorization_uri from the challenge
test('a SOAP GET that names SdkClientVersion in any case is challenged with the local authority', async (t) => {
  const { call } = await start(t);
  for (const query of ['SdkClientVersion=9.2', 'SDKClientVersion=9.2.49.17970', 'sdkclientversion=9.2']) {
    const answer = await call('/XRMServices/2011/Organization.svc/web?' + query, { anonymous: true });
    assert.equal(answer.status, 401, query);
    assert.match(answer.headers.get('www-authenticate'), /^Bearer authorization_uri=\S+, resource_id=\S+$/, query);
  }
  const other = await call('/XRMServices/2011/Organization.svc/web?SdkClientVersionX=9', { anonymous: true });
  assert.match(other.headers.get('www-authenticate'), /^Bearer redirect_uri=/);
});

// Live auth-missing-malformed-prefer, auth-missing-empty-maxpagesize, options-anonymous-no-origin, auth-missing-head.
test('a malformed Prefer, an empty page size, an OPTIONS and a HEAD without a token are refused by the bearer check', async (t) => {
  const { call } = await start(t);
  const anonymous = (options) => call('/api/data/v9.2/z_shelves?$top=1', { anonymous: true, ...options });
  for (const prefer of ['odata.include-annotations="*', 'odata.maxpagesize=']) {
    const answer = await anonymous({ headers: { prefer } });
    assert.equal(answer.status, 401, prefer);
    assert.equal(answer.headers.get('401_error_reason'), 'Authorization header is missing.');
  }
  assert.equal((await anonymous({ method: 'OPTIONS' })).status, 401);
  const head = await call(`/api/data/v9.2/z_shelves(${ITEM})`, { method: 'HEAD', anonymous: true });
  assert.equal(head.status, 401);
  assert.equal(head.headers.get('content-length'), '0');
});

// Live cors-post-create, cors-error-answer, cors-same-origin, cors-preflight-patch.
test('an actual Web API answer to any Origin carries the origin and the exposed names, and a preflight its lists', async (t) => {
  const { api, call } = await start(t);
  const expose =
    'Preference-Applied,OData-EntityId,Location,ETag,OData-Version,Content-Encoding,Transfer-Encoding,Content-Length,Retry-After,REQ_ID';
  for (const origin of ['https://app.example.test', api.origin]) {
    const answer = await call('/api/data/v9.2/WhoAmI', { headers: { origin } });
    assert.equal(answer.headers.get('access-control-allow-origin'), '*', origin);
    assert.equal(answer.headers.get('access-control-expose-headers'), expose);
    assert.equal(answer.headers.get('access-control-allow-methods'), null);
    assert.equal(answer.headers.get('access-control-allow-headers'), null);
  }
  const preflight = await call(`/api/data/v9.2/z_shelves(${ITEM})`, {
    method: 'OPTIONS',
    anonymous: true,
    headers: { origin: 'https://app.example.test', 'access-control-request-method': 'PATCH' },
  });
  assert.equal(preflight.status, 200);
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'PATCH');
});

// Live method-merge, accept-charset-utf16, accept-charset-latin1, encoding-weights.
test('MERGE names PATCH, a utf-16 Accept-Charset answers UTF-16 and partial weights pick the coding named last', async (t) => {
  const { call } = await start(t);
  const merge = await call(`/api/data/v9.2/z_shelves(${ITEM})`, { method: 'MERGE' });
  assert.equal(merge.status, 405);
  assert.equal(merge.headers.get('allow'), 'PATCH,OPTIONS,GET,HEAD,POST');

  const wide = await call('/api/data/v9.2/WhoAmI', { headers: { 'accept-charset': 'utf-16' } });
  assert.equal(wide.headers.get('content-type'), 'application/json; charset=utf-16; odata.metadata=minimal');
  assert.deepEqual([...wide.bytes.subarray(0, 4)], [0xff, 0xfe, 0x7b, 0x00]);
  assert.equal(JSON.parse(wide.bytes.subarray(2).toString('utf16le')).UserId.length, 36);
  const latin = await call('/api/data/v9.2/WhoAmI', { headers: { 'accept-charset': 'iso-8859-1' } });
  assert.equal(latin.headers.get('content-type'), 'application/json; odata.metadata=minimal');

  const coding = (value) => webApiCoding({ headers: { 'accept-encoding': value } });
  assert.equal(coding('br;q=0.1, gzip;q=0.9'), 'gzip');
  assert.equal(coding('gzip;q=0.5, br;q=0.4'), 'br');
  assert.equal(coding('br, gzip;q=0.5'), 'br');
});

// Live version-ref-odataid-v90, odata-version-bad-unknown-route, odata-version-bad-get.
test('a link on this service must name the request version, and a path error comes before the OData-Version check', async (t) => {
  const { api, store, call } = await start(t);
  const link = await call(`/api/data/v9.2/z_shelves(${ITEM})/z_books/$ref`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ '@odata.id': `${api.origin}/api/data/v9.0/z_books(${CHILD})` }),
  });
  assert.equal(link.status, 400);
  assert.deepEqual(link.json.error, {
    code: '0x80060888',
    message: `The URI '${api.origin}/api/data/v9.0/z_books(${CHILD})' is not valid because it is not based on '${api.origin}/api/data/v9.2/'.`,
  });
  assert.equal(store.state.tables.z_book[0].z_holderid, undefined);

  const bad = { 'odata-version': 'abc' };
  assert.equal((await call(`/api/data/v9.2/z_shelves(${ITEM})/z_title/z_a/z_b`, { headers: bad })).status, 404);
  assert.equal((await call('/api/data/v9.2/WhoAmI', { headers: bad })).status, 412);
});

// Live collation-orderby, collation-sharp-s.
test('the collation sorts a hyphen only after the rest of the text and expands the sharp s', () => {
  const text = { dataverseType: 'nvarchar' };
  const names = ['o_', 'oZ', 'o-', 'ob'];
  assert.deepEqual(
    names.toSorted((a, b) =>
      compareSortKeys(makeSortKey(a, { definition: text }), makeSortKey(b, { definition: text })),
    ),
    ['o-', 'o_', 'ob', 'oZ'],
  );
  assert.notEqual(compareForFilter('o-', 'o'), 0);
  assert.equal(equalityKey('Straße'), equalityKey('strasse'));
});
