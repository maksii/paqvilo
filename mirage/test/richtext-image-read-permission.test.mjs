// @test-kind security: on the portal's origin the Dataverse path answers only the image and the file column of a rich text file (the file: recorded 2026-12-24 in two runs, 200 as application/octet-stream), by the visitor's own Read permission on that row, and a stored page or script goes out as bytes that a browser never runs
import test from 'node:test';
import assert from 'node:assert/strict';
import { CONTACT, OTHER_CONTACT, rowId, ticketSite } from './support/ticket-forms-site.mjs';
import { FILE_TABLE, RICH_TEXT_FILE_SETTINGS, addRichTextFiles } from './support/rich-text-images.mjs';
import { signInHeaders } from '../testing/session.mjs';

const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

async function fixture(t, operations) {
  const site = await ticketSite(t, {
    settings: RICH_TEXT_FILE_SETTINGS,
    mutate: (initial) => addRichTextFiles(initial, operations),
  });
  const member = signInHeaders(site.app, CONTACT, { roles: ['Member'] }).cookie;
  const visitor = signInHeaders(site.app, OTHER_CONTACT, { roles: ['Visitor'] }).cookie;
  const call = (cookie, method, path, body, headers = {}) =>
    fetch(site.app.url + path, {
      method,
      redirect: 'manual',
      headers: { cookie, 'sec-fetch-site': 'same-origin', __RequestVerificationToken: site.app.csrf, ...headers },
      body,
    });
  /** Stores a file in a new row as the editor does: the row's ID. */
  const store = async (bytes, name, column = 'msdyn_imageblob') => {
    const created = await call(member, 'POST', '/_api/msdyn_richtextfiles', '{"msdyn_name":"Image"}', {
      'content-type': 'application/json',
    });
    assert.equal(created.status, 204);
    const id = created.headers.get('entityid');
    const uploaded = await call(member, 'PUT', `/_api/msdyn_richtextfiles(${id})/${column}`, bytes, {
      'content-type': 'application/octet-stream',
      'x-ms-file-name': name,
    });
    return { id, status: uploaded.status };
  };
  return { site, member, visitor, call, store };
}
const file = (id) => `/api/data/v9.1/msdyn_richtextfiles(${id})/msdyn_fileblob/$value?size=full`;
const image = (id) => `/api/data/v9.1/msdyn_richtextfiles(${id})/msdyn_imageblob/$value?size=full`;

test('the image is read only with the Read permission on its table', async (t) => {
  const { member, visitor, call, store } = await fixture(t);
  const { id, status } = await store(PIXEL, 'picture.png');
  assert.equal(status, 204);
  const read = await call(member, 'GET', image(id));
  assert.equal(read.status, 200);
  assert.equal(read.headers.get('content-type'), 'application/octet-stream');
  assert.equal(read.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await read.arrayBuffer()), PIXEL);
  for (const cookie of [visitor, '']) {
    const refused = await call(cookie, 'GET', image(id));
    assert.equal(refused.status, 403);
    assert.equal((await refused.json()).error.code, '90040120');
  }
  assert.equal((await call(member, 'GET', image(rowId('e', 9)))).status, 404);
});

test('an attached file is read only with the Read permission, as bytes that no browser runs', async (t) => {
  const { member, visitor, call, store } = await fixture(t);
  const bytes = Buffer.from('<!doctype html><script>top.ran=1</script>');
  const { id, status } = await store(bytes, 'x_notes.txt', 'msdyn_fileblob');
  assert.equal(status, 204);
  const read = await call(member, 'GET', file(id));
  assert.equal(read.status, 200);
  assert.equal(read.headers.get('content-type'), 'application/octet-stream');
  assert.equal(read.headers.get('content-disposition'), 'inline; filename=x_notes.txt');
  assert.equal(read.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await read.arrayBuffer()), bytes);
  for (const cookie of [visitor, '']) assert.equal((await call(cookie, 'GET', file(id))).status, 403);
  assert.equal((await call(member, 'GET', file(rowId('e', 9)))).status, 404);
});

test('a permission to create without Read stores an image that its author cannot read', async (t) => {
  const { member, call, store } = await fixture(t, ['create', 'update']);
  const { id } = await store(PIXEL, 'picture.png');
  assert.equal((await call(member, 'GET', image(id))).status, 403);
});

test('no other table, column, row address or method answers on the Dataverse path', async (t) => {
  const { site, member, call, store } = await fixture(t);
  const { id } = await store(PIXEL, 'picture.png');
  const rows = JSON.stringify(site.rows(FILE_TABLE));
  for (const [method, path] of [
    ['GET', `/api/data/v9.1/msdyn_richtextfiles(${id})`],
    ['GET', '/api/data/v9.1/msdyn_richtextfiles'],
    ['DELETE', file(id)],
    ['GET', `/api/data/v9.1/msdyn_richtextfiles(${id})/msdyn_name/$value`],
    ['GET', `/api/data/v9.1/x_tickets(${rowId('d', 1)})`],
    ['GET', `/api/data/v9.1/x_tickets(${rowId('d', 1)})/x_photo/$value?size=full`],
    ['GET', `/api/data/v9.1/msdyn_richtextfiles(${id})/msdyn_imageblob/$value/../../../x_tickets`],
    ['GET', `/api/data/v9.1/msdyn_richtextfiles(${id})%2Fmsdyn_imageblob/$value`],
    ['DELETE', `/api/data/v9.1/msdyn_richtextfiles(${id})/msdyn_imageblob/$value`],
    ['PUT', image(id)],
  ]) {
    const response = await call(member, method, path, method === 'PUT' ? PIXEL : undefined);
    assert.notEqual(response.status, 200, `${method} ${path}`);
    assert.doesNotMatch(await response.text(), /Ticket 1|picture\.png/, `${method} ${path}`);
  }
  assert.equal(JSON.stringify(site.rows(FILE_TABLE)), rows);
});

test('a page or a drawing stored in the image column does not leave as something a browser runs', async (t) => {
  const { member, call, store } = await fixture(t);
  for (const [name, text] of [
    ['page.html', '<!doctype html><script>top.ran=1</script>'],
    ['drawing.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>top.ran=2</script></svg>'],
  ]) {
    const { id } = await store(Buffer.from(text), name);
    const read = await call(member, 'GET', image(id));
    if (read.status === 200) {
      assert.equal(read.headers.get('content-type'), 'application/octet-stream');
      assert.equal(read.headers.get('x-content-type-options'), 'nosniff');
    } else assert.doesNotMatch(await read.text(), /top\.ran/);
  }
});
