// @test-kind observation: batch part URL length, a $batch's OData-Version, ISO-8859-1 bodies, the token audience, write-only columns in a full read and the text a name group shows, checked over loopback HTTP against the live cov3-cross recording (run 1797639350802) and cov2-cross (run 1797632289585), step ids per test; invented schema, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { jsonOf, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000f3';
const SECRET = 'PAQVILO_REQUEST_CHARSET_BATCH_TEST_SECRET';
// Key order of uniqueidentifier sorts the last group first: 'GA' (…01), then 'gá' (…02), then 'ga' (…03).
const NOTES = [
  ['ga', '40000000-0000-4000-8000-000000000003'],
  ['GA', '40000000-0000-4000-8000-000000000001'],
  ['gá', '40000000-0000-4000-8000-000000000002'],
];
const NOTE = NOTES[0][1];

// One table of notes: a name, a free text, a write-only secret and a column nobody reads or writes.
function fixtureState() {
  const state = emptyState();
  state.mappings.z_note = {
    logicalName: 'z_note',
    entitySet: 'z_notes',
    idColumn: 'z_noteid',
    nameColumn: 'z_label',
    fields: {
      z_label: { dataverseType: 'nvarchar' },
      z_text: { dataverseType: 'nvarchar' },
      z_secret: { dataverseType: 'nvarchar', validForRead: false, validForCreate: true, validForUpdate: true },
      z_internal: { dataverseType: 'nvarchar', validForRead: false, validForCreate: false, validForUpdate: false },
    },
  };
  state.tables.z_note = NOTES.map(([label, id]) => ({
    z_noteid: id,
    z_label: label,
    z_text: label,
    z_secret: 'kept',
    z_internal: 'kept',
  }));
  return state;
}

async function start(t) {
  const { api, store, token } = await signedInDataverse(t, { app: APP, secret: SECRET, state: fixtureState() });
  const call = async (path, { method = 'GET', headers = {}, body, bearer = `Bearer ${token}` } = {}) => {
    const response = await fetch(`${api.origin}/api/data/v9.2/${path}`, {
      method,
      headers: { authorization: bearer, ...headers },
      body,
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, json: jsonOf(text) };
  };
  return { api, store, call };
}

const batch = (call, lines, headers = {}) =>
  call('$batch', {
    method: 'POST',
    headers: { 'content-type': 'multipart/mixed; boundary=b', ...headers },
    body: `--b\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\n${lines}\r\n\r\n--b--\r\n`,
  });
// A part URL of exactly `length` characters.
const longUrl = (length) => {
  const head = "z_notes?$filter=z_label%20ne%20'";
  return `${head}${'v'.repeat(length - head.length - 1)}'`;
};

// Live cov3-cross batch-part-url-over-64k, .control, batch-part-url-absolute-boundary, .path-only; cov6-cross
// batch-part-url-uri-limit-edge.65519: the limit counts the part URL resolved against the service root; cov7-cross
// cross.batch-part-url-resolved-limit-edge.65468: 0xFFF0 characters once resolved are refused.
test('a part URL of 0xFFF0 characters or more refuses the whole batch before any part runs', async (t) => {
  const { api, call } = await start(t);
  const root = `${api.origin}/api/data/v9.2/`.length;
  const served = await batch(call, `GET ${longUrl(0xfff0 - 1 - root)} HTTP/1.1\r\nAccept: application/json`);
  assert.equal(served.status, 200);
  assert.match(served.text, /HTTP\/1\.1 200 OK/);
  const refused = await batch(call, `GET ${longUrl(0xfff0 - root)} HTTP/1.1\r\nAccept: application/json`);
  assert.equal(refused.status, 400);
  assert.equal(refused.headers.get('content-type'), 'application/json; odata.metadata=minimal; odata.streaming=true');
  assert.deepEqual(refused.json, {
    error: { code: '0x80060888', message: 'Invalid URI: The Uri string is too long.' },
  });
});

// Live cov3-cross odata-version-bad-batch-top-level.
test('a $batch with an OData-Version the service does not take is refused 412 and runs none of its parts', async (t) => {
  const { call, store } = await start(t);
  const refused = await batch(
    call,
    `PATCH z_notes(${NOTE}) HTTP/1.1\r\nContent-Type: application/json\r\n\r\n{"z_label":"changed"}`,
    { 'odata-version': '3.0' },
  );
  assert.equal(refused.status, 412);
  assert.equal(refused.headers.get('content-type'), 'application/json; odata.metadata=minimal; odata.streaming=true');
  const requestId = refused.headers.get('req_id').split(', ');
  assert.equal(requestId.length, 2);
  assert.equal(requestId[0], requestId[1]);
  assert.equal(
    refused.json.error.message,
    "The value '3.0' of the OData-Version HTTP header is invalid. Only '4.0' and '4.01' are supported as values for the OData-Version header.",
  );
  assert.equal(store.state.tables.z_note.find((row) => row.z_noteid === NOTE).z_label, 'ga');
});

// Live cov3-cross request-body-latin1-no-charset(.after), request-body-latin1-charset(.after).
test('a Latin-1 body is read as UTF-8, and under a declared ISO-8859-1 its UTF-8 is read again as Latin-1', async (t) => {
  const { call } = await start(t);
  const write = async (label, contentType) => {
    const body = Buffer.from(JSON.stringify({ z_text: label }), 'latin1');
    assert.equal(
      (await call(`z_notes(${NOTE})`, { method: 'PATCH', headers: { 'content-type': contentType }, body })).status,
      204,
    );
    return (await call(`z_notes(${NOTE})?$select=z_text`)).json.z_text;
  };
  assert.equal(await write('café', 'application/json'), 'caf�');
  assert.equal(await write('déjà', 'application/json; charset=iso-8859-1'), 'dï¿½jï¿½');
  assert.equal(await write('déjà', 'application/json; charset=utf-8'), 'd�j�');
});

// Live cov3-cross auth-forged-signature-right-audience: an unexpired token for the Dataverse application id.
test('a token whose audience is the Dataverse application id is refused for its audience', async (t) => {
  const { call } = await start(t);
  const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = { aud: '00000007-0000-0000-c000-000000000000', exp: Math.floor(Date.now() / 1000) + 3600 };
  const answer = await call('WhoAmI', {
    bearer: `Bearer ${b64({ alg: 'RS256', typ: 'JWT', kid: 'invented-by-paqvilo-plan-r3' })}.${b64(claims)}.invented`,
  });
  assert.equal(answer.status, 401);
  assert.equal(
    answer.headers.get('401_error_reason'),
    'IDX10214: Audience validation failed. See https://aka.ms/identitymodel/app-context-switches',
  );
});

// Live cov2-cross std-organization-full-row (tokenkey), std-contact-annotated (subscriptionid); open48 star.022, star.030.
test('a full read answers a write-only column as null and leaves out a column valid for nothing', async (t) => {
  const { call } = await start(t);
  const row = (await call(`z_notes(${NOTE})`)).json;
  assert.equal(row.z_secret, null);
  assert.ok('z_secret' in row);
  assert.equal('z_internal' in row, false);
  const listed = (await call('z_notes?$top=1')).json.value[0];
  assert.ok('z_secret' in listed && listed.z_secret === null);
  const selected = (await call(`z_notes(${NOTE})?$select=z_label`)).json;
  assert.equal('z_secret' in selected, false);
});

// Live cov3-cross collation-fetchxml-groupby, collation-fetchxml-distinct; cov2-cross collation-groupby; q17-s1
// p.aggregate.4 and s.apply.apply.13.groupby-text for a column with no index (the last in key order).
test('a group or distinct name shows the first equal name in key order, another text column the last', async (t) => {
  const { call } = await start(t);
  const fetch = async (xml) => (await call(`z_notes?fetchXml=${encodeURIComponent(xml)}`)).json.value;
  const grouped = (column) =>
    `<fetch aggregate="true"><entity name="z_note"><attribute name="${column}" groupby="true" alias="g"/><attribute name="z_noteid" aggregate="count" alias="n"/><order alias="g"/></entity></fetch>`;
  assert.deepEqual(await fetch(grouped('z_label')), [{ n: 3, g: 'GA' }]);
  assert.deepEqual(await fetch(grouped('z_text')), [{ n: 3, g: 'ga' }]);
  const distinct = await fetch(
    '<fetch distinct="true"><entity name="z_note"><attribute name="z_label"/><order attribute="z_label"/></entity></fetch>',
  );
  assert.deepEqual(
    distinct.map((row) => row.z_label),
    ['GA'],
  );
  const applied = async (column) =>
    (await call(`z_notes?$apply=groupby((${column}),aggregate($count%20as%20n))`)).json.value.map((row) => row[column]);
  assert.deepEqual(await applied('z_label'), ['GA']);
  assert.deepEqual(await applied('z_text'), ['ga']);
});
