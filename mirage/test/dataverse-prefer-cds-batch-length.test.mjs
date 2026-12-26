// @test-kind observation: the error-detail Prefer forms Microsoft Learn documents (ErrorDetails* fails the request, HelpLink and ErrorDetails.* are echoed, an unknown name is not), a part Content-Length shorter, longer and equal to the part body, and the bearer scheme in any case, checked over loopback HTTP against the live cov8-cross recording (run 1797664171937), step ids per test; invented schema, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileNotesDataverse } from './support/file-notes-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000f8';
const SECRET = 'PAQVILO_PREFER_CDS_BATCH_LENGTH_TEST_SECRET';
const NOTE = '80000000-0000-4000-8000-000000000001';
const ABSENT = '80000000-0000-4000-8000-0000000000ff';

const start = (t) => fileNotesDataverse(t, { app: APP, secret: SECRET, note: NOTE });
const prefer = (value) => ({ prefer: `odata.include-annotations="${value}"` });

// Live cov8-cross cross.error-annotations-documented-prefer-forms (and .create, .read), .errordetails-alone*,
// .helplink*, .errordetails-dot* and .unknown*.
test('the documented ErrorDetails* form fails every request; HelpLink and ErrorDetails.* are echoed', async (t) => {
  const { call } = await start(t);
  const json = { 'content-type': 'application/json;' };
  for (const value of [
    'OData.Community.Display.V1.FormattedValue,Microsoft.PowerApps.CDS.ErrorDetails*',
    'Microsoft.PowerApps.CDS.ErrorDetails*',
  ]) {
    for (const answer of [
      await call(`z_notes(${ABSENT})?$select=z_label`, { headers: prefer(value) }),
      await call(`z_notes(${NOTE})?$select=z_label`, { headers: prefer(value) }),
      await call('z_notes', { method: 'POST', headers: { ...json, ...prefer(value) }, body: '{"z_label":"two"}' }),
    ]) {
      assert.equal(answer.status, 500);
      assert.equal(answer.text, '');
      assert.equal(answer.headers.get('content-type'), 'text/html; charset=utf-8');
      assert.equal(answer.headers.get('odata-version'), null);
    }
  }
  for (const value of [
    'OData.Community.Display.V1.FormattedValue,Microsoft.PowerApps.CDS.HelpLink',
    'Microsoft.PowerApps.CDS.HelpLink',
    'Microsoft.PowerApps.CDS.ErrorDetails.*',
  ]) {
    const read = await call(`z_notes(${NOTE})?$select=z_label`, { headers: prefer(value) });
    assert.equal(read.status, 200);
    assert.equal(read.headers.get('preference-applied'), `odata.include-annotations="${value}"`);
  }
  const unknown = await call(`z_notes(${NOTE})?$select=z_label`, { headers: prefer('Microsoft.PowerApps.CDS.X') });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.headers.get('preference-applied'), null);
  const missing = await call(`z_notes(${ABSENT})?$select=z_label`, {
    headers: prefer('Microsoft.PowerApps.CDS.HelpLink'),
  });
  assert.equal(missing.status, 404);
  assert.match(missing.json.error['@Microsoft.PowerApps.CDS.HelpLink'], /^http:\/\/go\.microsoft\.com\/fwlink\//);
});

// Live cov8-cross cross.batch-part-inner-content-length-mismatch (and .after), .longer (and .after), and the exact length
// of cross.batch-documented-part-forms.not-atomic.
test('a part Content-Length cuts the part body, and one longer than the part fails the batch', async (t) => {
  const { call } = await start(t);
  const batch = (body, length) =>
    call('$batch', {
      method: 'POST',
      headers: { 'content-type': 'multipart/mixed; boundary=l' },
      body: `--l\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\nPOST z_notes HTTP/1.1\r\nContent-Type: application/json; type=entry\r\nContent-Length: ${length}\r\n\r\n${body}\r\n--l--\r\n`,
    });
  const body = (id) => JSON.stringify({ z_noteid: id, z_label: 'cut' });
  const short = '80000000-0000-4000-8000-000000000002';
  const cut = await batch(body(short), Buffer.byteLength(body(short)) - 20);
  assert.equal(cut.status, 400);
  assert.match(cut.text, /HTTP\/1\.1 400 Bad Request/);
  assert.match(cut.text, /"code":"0x80048d19".*InnerException : System\.ArgumentException: Stream was not readable\./);
  assert.equal((await call(`z_notes(${short})`)).status, 404);
  const long = '80000000-0000-4000-8000-000000000003';
  const over = await batch(body(long), Buffer.byteLength(body(long)) + 20);
  assert.equal(over.status, 400);
  assert.deepEqual(over.json, {
    error: { code: '0x80060888', message: "An internal error 'ODataBatchReaderStreamBuffer_ReadWithLength' occurred." },
  });
  assert.equal((await call(`z_notes(${long})`)).status, 404);
  const exact = '80000000-0000-4000-8000-000000000004';
  assert.equal((await batch(body(exact), Buffer.byteLength(body(exact)))).status, 200);
  assert.equal((await call(`z_notes(${exact})`)).status, 200);
});

// Live cov8-cross cross.auth-lowercase-bearer-scheme and .upper: the run's own token.
test('a valid token is taken whatever the case of its scheme', async (t) => {
  const { call, token } = await start(t);
  for (const scheme of ['bearer', 'BEARER'])
    assert.equal((await call('WhoAmI', { bearer: `${scheme} ${token}` })).status, 200);
});
