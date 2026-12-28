// @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs: the Delete, Deactivate and Activate services run for a table that no form, list or page names, and the table permission alone decides; status, headers and raw text of a refusal
import assert from 'node:assert/strict';
import test from 'node:test';
import { signInHeaders } from '../testing/session.mjs';
import { CONTACT, NOTE, SITE, startOrderForm } from './fixtures/form-action-criteria.mjs';

const NO_RIGHT = String.raw`{"Message":"You don\u0027t have the appropriate permissions."}`;
const TEXT = {
  'entity-grid-delete':
    '{"Message":"Permission Denied. You do not have the appropriate Table Permissions to delete this record."}',
  'action-deactivate': NO_RIGHT,
  'action-activate': NO_RIGHT,
};
const NO_CACHE = ['no-cache, no-store, must-revalidate', 'no-cache', '-1'];
const ACTIVE = [[0, 1]];
const INACTIVE = [[1, 2]];
const AJAX = { 'x-requested-with': 'XMLHttpRequest' };
const ALL = ['read', 'update', 'delete'];

const withoutUndefined = (headers) =>
  Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== undefined));

/** A site whose only trace of x_note is one global permission with `operations` for `role`. */
async function site(t, role, operations, rights = [{ roles: [role], operations, scope: 'global' }]) {
  const app = await startOrderForm(t, null, { rights });
  const reference = { LogicalName: 'x_note', Id: NOTE };
  const send = async (service, headers) => {
    const answer = await fetch(`${app.url}/_services/${service}/${SITE}`, {
      method: 'POST',
      headers: withoutUndefined({
        'content-type': 'application/json',
        __RequestVerificationToken: app.portalToken,
        ...headers,
      }),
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

function assertErrorPage(answer) {
  assert.equal(answer.status, 500);
  assert.deepEqual(header(answer, 'content-type', 'x-responded-json'), ['text/html; charset=utf-8', null]);
  assert.match(answer.text, /<title>\s*We're sorry, but something went wrong \(500\)/);
  assert.doesNotMatch(answer.text, /permission|x_note|PermissionDenied|RequestVerificationToken/i);
}
/** The headers of a request that is not one of a script of the page, by what is missing. */
const INCOMPLETE = {
  'without X-Requested-With': { 'x-requested-with': undefined },
  'with another X-Requested-With': { 'x-requested-with': 'fetch' },
  'without the token': { __RequestVerificationToken: undefined },
  'without both': { 'x-requested-with': undefined, __RequestVerificationToken: undefined },
};
for (const [title, changed] of Object.entries(INCOMPLETE))
  test(`a request ${title} gets the error page and does nothing, with the rights and without them`, async (t) => {
    for (const [role, operations] of [
      ['Editor', ALL],
      ['Anonymous Users', ALL],
      ['Editor', ['read']],
    ]) {
      const { send, contact, rows } = await site(t, role, operations);
      for (const service of Object.keys(TEXT))
        for (const session of [AJAX, contact]) {
          assertErrorPage(await send(service, { ...session, ...changed }));
          assert.deepEqual(rows(), ACTIVE, service);
        }
    }
  });

test('Activate needs Write: 403 for a contact, the sign-in answer for a visitor, 204 with the right', async (t) => {
  for (const operations of [['read'], ALL]) {
    const { app, send, contact, rows } = await site(t, 'Editor', operations);
    await app.store.update('x_note', NOTE, { statecode: 1, statuscode: 2 }, { admin: true });
    assertRefusedVisitor(await send('action-activate', AJAX), 'action-activate', app);
    assert.deepEqual(rows(), INACTIVE);
    const answer = await send('action-activate', contact);
    if (operations === ALL) assertDone(answer);
    else assertRefusedContact(answer, 'action-activate');
    assert.deepEqual(rows(), operations === ALL ? ACTIVE : INACTIVE);
  }
});

test('a row outside the Contact scope is refused with the texts of a missing right', async (t) => {
  const rights = [{ roles: ['Editor'], operations: ALL, scope: 'contact', field: 'x_contactid' }];
  const { send, contact, rows } = await site(t, 'Editor', ALL, rights);
  for (const service of Object.keys(TEXT)) {
    assertRefusedContact(await send(service, contact), service);
    assert.deepEqual(rows(), ACTIVE);
  }
});

const otherCharacter = (token) => token.slice(0, -1) + (token.endsWith('0') ? '1' : '0');
/** The headers of a browser of the signed-in contact: its cookies and the token that belongs to them. */
async function browserSession(app, contact) {
  const issued = await fetch(`${app.url}/_layout/tokenhtml`, {
    headers: { 'sec-fetch-site': 'same-origin', cookie: contact.cookie },
  });
  return {
    ...contact,
    'sec-fetch-site': 'same-origin',
    cookie: `${contact.cookie}; ${issued.headers.getSetCookie()[0].split(';')[0]}`,
    __RequestVerificationToken: /value="([0-9a-f]{64})"/.exec(await issued.text())[1],
  };
}

// @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs: a permitted Delete, Deactivate or Activate of a signed-in contact with a token that the site did not issue (an invented text, a real token with one character changed, an empty header, no header) answers 500 with the error page and changes nothing; with the right token it answers 204
test('a signed-in contact with a wrong anti-forgery token gets the error page and changes nothing', async (t) => {
  const { app, send, contact, rows } = await site(t, 'Editor', ALL);
  const browser = await browserSession(app, contact);
  const changed = (session, token) => ({ ...session, __RequestVerificationToken: token });
  for (const [service, after] of [
    ['action-deactivate', INACTIVE],
    ['action-activate', ACTIVE],
    ['entity-grid-delete', []],
  ]) {
    const before = rows();
    for (const [name, headers] of [
      ['an invented text', changed(contact, 'this-is-not-a-token')],
      ['another text of the length of a token', changed(contact, 'f'.repeat(64))],
      ['one character changed', changed(contact, otherCharacter(app.portalToken))],
      [
        "one character of a browser's token changed",
        changed(browser, otherCharacter(browser.__RequestVerificationToken)),
      ],
      ['an empty header', changed(contact, '')],
      ['no header', changed(contact, undefined)],
    ]) {
      assertErrorPage(await send(service, headers));
      assert.deepEqual(rows(), before, `${service}: ${name}`);
    }
    assertDone(await send(service, contact));
    assert.deepEqual(rows(), after, service);
  }
});

// @test-kind security+unproven: not recorded, so refused with 403 as before: a wrong token of a visitor who is not signed in, and a token that the site issued to another browser
test('a wrong token of a visitor and a token of another browser are refused', async (t) => {
  const { app, send, contact, rows } = await site(t, 'Editor', ALL);
  const [first, second] = [await browserSession(app, contact), await browserSession(app, contact)];
  for (const service of Object.keys(TEXT))
    for (const headers of [
      { ...AJAX, __RequestVerificationToken: 'f'.repeat(64) },
      { ...second, __RequestVerificationToken: first.__RequestVerificationToken },
    ]) {
      assert.equal((await send(service, headers)).status, 403, service);
      assert.deepEqual(rows(), ACTIVE);
    }
});
