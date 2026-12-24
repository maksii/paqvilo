// @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs: the Delete and Deactivate services run for a table that no form, list or page names, and the table permission alone decides; status, headers and raw text of a refusal
import assert from 'node:assert/strict';
import test from 'node:test';
import { signInHeaders } from '../testing/session.mjs';
import { CONTACT, NOTE, SITE, startOrderForm } from './fixtures/form-action-criteria.mjs';

const TEXT = {
  'entity-grid-delete':
    '{"Message":"Permission Denied. You do not have the appropriate Table Permissions to delete this record."}',
  'action-deactivate': String.raw`{"Message":"You don\u0027t have the appropriate permissions."}`,
};
const NO_CACHE = ['no-cache, no-store, must-revalidate', 'no-cache', '-1'];
const ACTIVE = [[0, 1]];
const INACTIVE = [[1, 2]];
const AJAX = { 'x-requested-with': 'XMLHttpRequest' };
const ALL = ['read', 'update', 'delete'];

/** A site whose only trace of x_note is one global permission with `operations` for `role`. */
async function site(t, role, operations) {
  const app = await startOrderForm(t, null, { rights: [{ roles: [role], operations, scope: 'global' }] });
  const reference = { LogicalName: 'x_note', Id: NOTE };
  const send = async (service, headers) => {
    const answer = await fetch(`${app.url}/_services/${service}/${SITE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', __RequestVerificationToken: app.portalToken, ...headers },
      body: JSON.stringify(service === 'entity-grid-delete' ? reference : { entityReference: reference }),
    });
    return { status: answer.status, headers: answer.headers, text: await answer.text() };
  };
  return {
    app,
    send,
    contact: { ...AJAX, ...signInHeaders(app, CONTACT, { roles: ['Editor'] }) },
    rows: () => app.store.tableRows('x_note').map((row) => [row.statecode, row.statuscode]),
  };
}
const header = (answer, ...names) => names.map((name) => answer.headers.get(name));
const assertDone = (answer) => assert.deepEqual([answer.status, answer.text], [204, '']);
function assertRefusedContact(answer, service) {
  assert.deepEqual([answer.status, answer.text], [403, TEXT[service]]);
  assert.deepEqual(header(answer, 'content-type', 'x-responded-json'), ['application/json; charset=utf-8', null]);
  assert.deepEqual(header(answer, 'cache-control', 'pragma', 'expires'), NO_CACHE);
}
// The site turns the 403 of a visitor who is not signed in into its sign-in answer.
function assertRefusedVisitor(answer, service, app) {
  assert.deepEqual([answer.status, answer.text], [200, TEXT[service]]);
  assert.deepEqual(header(answer, 'content-type', 'cache-control'), ['application/json; charset=utf-8', 'private']);
  const [responded] = header(answer, 'x-responded-json');
  const slashes = String.raw`\/\/`;
  assert.ok(responded.startsWith(`{"status":403,"headers":{"location":"http:${slashes}`), responded);
  assert.equal(
    JSON.parse(responded).headers.location,
    `${app.url}/en-US/SignIn?ReturnUrl=%2F_services%2F${service}%2F${SITE}`,
  );
}

for (const operations of [ALL, ['read', 'update'], ['read', 'delete'], ['read']])
  test(`a signed-in contact with ${operations.join(', ')} on a table without a form or list`, async (t) => {
    const { send, contact, rows } = await site(t, 'Editor', operations);
    const deactivated = await send('action-deactivate', contact);
    const kept = operations.includes('update') ? INACTIVE : ACTIVE;
    if (operations.includes('update')) assertDone(deactivated);
    else assertRefusedContact(deactivated, 'action-deactivate');
    assert.deepEqual(rows(), kept);
    const removed = await send('entity-grid-delete', contact);
    if (operations.includes('delete')) assertDone(removed);
    else assertRefusedContact(removed, 'entity-grid-delete');
    assert.deepEqual(rows(), operations.includes('delete') ? [] : kept);
  });

test('a visitor who is not signed in deletes and deactivates with the rights of Anonymous Users', async (t) => {
  const { send, rows } = await site(t, 'Anonymous Users', ALL);
  assertDone(await send('action-deactivate', AJAX));
  assert.deepEqual(rows(), INACTIVE);
  assertDone(await send('entity-grid-delete', AJAX));
  assert.deepEqual(rows(), []);
});

test('a visitor who is not signed in is refused with 200 and the 403 in X-Responded-JSON, and nothing changes', async (t) => {
  const taken = await site(t, 'Anonymous Users', ALL);
  await taken.app.store.transact(() => taken.app.store.state.permissions.splice(0));
  for (const { app, send, rows } of [
    await site(t, 'Editor', ALL),
    await site(t, 'Anonymous Users', ['read']),
    // The permission was taken off after the start.
    taken,
  ])
    for (const service of Object.keys(TEXT)) {
      assertRefusedVisitor(await send(service, AJAX), service, app);
      assert.deepEqual(rows(), ACTIVE);
    }
});

test('a refused request without X-Requested-With gets the error page, which names no reason, and changes nothing', async (t) => {
  const { send, contact, rows } = await site(t, 'Editor', ['read']);
  const { 'x-requested-with': _, ...session } = contact;
  for (const service of Object.keys(TEXT))
    for (const headers of [{}, session]) {
      const answer = await send(service, headers);
      assert.equal(answer.status, 500);
      assert.deepEqual(header(answer, 'content-type', 'x-responded-json'), ['text/html; charset=utf-8', null]);
      assert.match(answer.text, /^<!DOCTYPE html/);
      assert.doesNotMatch(answer.text, /permission|x_note|PermissionDenied/i);
      assert.deepEqual(rows(), ACTIVE);
    }
});

// @test-kind security: another value of X-Requested-With and the refusal of Activate were not recorded: both keep a 403, and nothing changes
test('what was not recorded of a refusal stays a 403', async (t) => {
  const { app, send, contact, rows } = await site(t, 'Editor', ['read']);
  for (const service of Object.keys(TEXT))
    for (const session of [{}, contact]) {
      assert.equal((await send(service, { ...session, 'x-requested-with': 'fetch' })).status, 403);
      assert.deepEqual(rows(), ACTIVE);
    }
  await app.store.update('x_note', NOTE, { statecode: 1, statuscode: 2 }, { admin: true });
  for (const headers of [AJAX, contact]) {
    assert.equal((await send('action-activate', headers)).status, 403);
    assert.deepEqual(rows(), INACTIVE);
  }
});
