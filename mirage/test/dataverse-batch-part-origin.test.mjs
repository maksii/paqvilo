// @test-kind observation: the @odata.context of a $batch part addressed to another origin, and to this origin written another way, checked over loopback HTTP against the live cov8-cross recording (run 1797664171937), step ids per test; invented schema, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileNotesDataverse } from './support/file-notes-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000f9';
const SECRET = 'PAQVILO_BATCH_PART_ORIGIN_TEST_SECRET';
const NOTE = '90000000-0000-4000-8000-000000000001';

// Live cov8-cross cross.batch-part-absolute-other-host, .upper-host and .explicit-port.
test('a part addressed to another origin runs and names that origin in its context only', async (t) => {
  const { api, call } = await fileNotesDataverse(t, { app: APP, secret: SECRET, note: NOTE });
  const whoAmI = async (origin) => {
    const answer = await call('$batch', {
      method: 'POST',
      headers: { 'content-type': 'multipart/mixed; boundary=h' },
      body: `--h\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\nGET ${origin}/api/data/v9.2/WhoAmI HTTP/1.1\r\nAccept: application/json\r\n\r\n\r\n--h--\r\n`,
    });
    assert.equal(answer.status, 200);
    return JSON.parse(answer.text.slice(answer.text.indexOf('{'), answer.text.lastIndexOf('}') + 1));
  };
  const context = (origin) => `${origin}/api/data/v9.2/$metadata#Microsoft.Dynamics.CRM.WhoAmIResponse`;
  const other = await whoAmI('https://contoso.invalid');
  assert.equal(other['@odata.context'], context('https://contoso.invalid'));
  assert.ok(other.UserId);
  assert.equal((await whoAmI(api.origin.replace(/^http:/, 'HTTP:')))['@odata.context'], context(api.origin));
});
