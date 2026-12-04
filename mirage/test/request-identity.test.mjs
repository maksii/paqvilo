// @test-kind security: a request's identity and web roles always come from the current contact row and memberships: no write, preset, reload or rolled-back transaction leaves a stale one
// server.mjs currentIdentity and permissions.mjs resolveRequestIdentity, observed through a page and the portal Web API.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const G = (n) => `73000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const VISITOR = G(1),
  READER = G(2);
const roles = (name = 'Readers') =>
  `- adx_webroleid: ${READER}\n  adx_name: ${name}\n- adx_webroleid: ${G(3)}\n  adx_name: Signed in\n  adx_authenticatedusersrole: true`;
const FILES = {
  'website.yml': `adx_websiteid: ${G(4)}\nadx_name: Invented site`,
  'home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: page',
  'home.pagetemplate.yml': 'adx_pagetemplateid: page\nadx_webtemplateid: template',
  'home.webtemplate.yml': 'adx_webtemplateid: template\nadx_name: Home',
  'home.webtemplate.source.html': "<i>{{ user.fullname }}|{{ user.roles | join: ',' }}</i>",
  'webrole.yml': roles(),
  'sitesetting.yml':
    '- adx_name: Webapi/thing/enabled\n  adx_value: "true"\n- adx_name: Webapi/thing/fields\n  adx_value: "thingid,name"',
};
const readers = [{ contactId: VISITOR, roleId: READER }];

async function site(t, { contacts = [] } = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-request-identity-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const write = (name, body) => fs.writeFile(path.join(root, name), body);
  for (const [name, body] of Object.entries(FILES)) await write(name, body);
  const app = await createSimulator({
    sourceDir: root,
    projectRoot: root,
    port: 0,
    watch: false,
    initial: {
      mappings: {
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
        thing: { entitySet: 'things', idColumn: 'thingid', nameColumn: 'name' },
      },
      tables: {
        contact: [...contacts, { contactid: VISITOR, fullname: 'First name', statecode: 0 }],
        thing: [{ thingid: G(5), name: 'Invented thing' }],
      },
      permissions: [{ id: 'things', entity: 'thing', scope: 'global', roles: ['Readers'], operations: ['read'] }],
      settings: { permissionMode: 'enforce' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        identity: { id: null, roles: [], roleSource: 'memberships' },
        endpoints: [],
        permissionSource: 'configured',
        contactRoles: readers,
      },
    },
  });
  ownedFixture(t).add(() => app.close());
  const headers = signInHeaders(app, VISITOR);
  const page = async () => /<i>(.*?)<\/i>/.exec(await (await fetch(app.url + '/', { headers })).text())?.[1];
  const read = async () => (await fetch(app.url + '/_api/things?$select=name', { headers })).status;
  const admin = async (method, route, body) => {
    const response = await fetch(`${app.adminOrigin}/_sim/api${route}`, {
      method,
      headers: { 'x-sim-csrf': app.csrf, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.ok(response.ok, `${method} ${route}: ${response.status} ${await response.text()}`);
  };
  return { app, write, page, read, admin };
}
const signedOut = (text) => assert.doesNotMatch(text, /First name|Readers|Signed in/);

test('a contact update and a deactivation apply to the next request', async (t) => {
  const { app, page, read } = await site(t);
  assert.equal((await page()).split('|')[0], 'First name');
  assert.equal(await read(), 200);
  await app.store.update('contact', VISITOR, { fullname: 'Second name' }, { admin: true });
  assert.equal((await page()).split('|')[0], 'Second name');
  await app.store.update('contact', VISITOR, { statecode: 1 }, { admin: true });
  signedOut(await page());
  assert.equal(await read(), 403);
});

test('a direct edit of the stored rows applies to the next request', async (t) => {
  const { app, page, read } = await site(t);
  assert.equal(await read(), 200);
  app.store.state.tables.contact[0].fullname = 'Edited in place';
  assert.equal((await page()).split('|')[0], 'Edited in place');
  // Same length and same array: only the identifier moved, so a kept position would name another contact.
  app.store.state.tables.contact[0].contactid = G(9);
  signedOut(await page());
  assert.equal(await read(), 403);
  app.store.state.tables.contact[0].contactid = VISITOR;
  assert.equal(await read(), 200);
  app.store.state.tables.contact = [];
  assert.equal(await read(), 403);
});

test('a revoked and a granted web role apply to the next request', async (t) => {
  const { read, admin } = await site(t);
  assert.equal(await read(), 200);
  await admin('PATCH', '/config', { contactRoles: [] });
  assert.equal(await read(), 403);
  await admin('PATCH', '/config', { contactRoles: readers });
  assert.equal(await read(), 200);
});

test('a preset that replaces the memberships applies to the next request', async (t) => {
  const { read, admin } = await site(t);
  assert.equal(await read(), 200);
  await admin('POST', '/presets', { id: 'revoked', name: 'revoked', contactRoles: [] });
  await admin('POST', '/presets/revoked/apply', {});
  assert.equal(await read(), 403);
});

test('a source reload that renames the web role applies to the next request', async (t) => {
  const { app, write, read, page } = await site(t);
  assert.equal(await read(), 200);
  await write('webrole.yml', roles('Renamed'));
  await app.reload();
  assert.match(await page(), /Renamed/);
  assert.equal(await read(), 403, 'the permission names the previous role');
});

test('a rolled-back transaction leaves the identity as it was', async (t) => {
  const { app, page, read } = await site(t);
  const before = await page();
  const change = { fullname: 'Never committed', statecode: 1 };
  const writes = [
    [{}, () => Object.assign(app.store.state.tables.contact[0], change)],
    [{ incremental: true }, () => app.store.updateRecordAsync('contact', VISITOR, change, { admin: true })],
    [{ isolated: true }, () => app.store.update('contact', VISITOR, change, { admin: true })],
  ];
  for (const [options, write] of writes) {
    await assert.rejects(
      app.store.transact(async () => {
        await write();
        assert.equal(app.store.state.tables.contact[0].fullname, 'Never committed');
        // Only an isolated transaction keeps its changes from other requests until it commits.
        if (options.isolated) assert.equal(await page(), before);
        throw new Error('invented failure');
      }, options),
      /invented failure/,
    );
    assert.equal(await page(), before);
    assert.equal(await read(), 200);
  }
});

// @test-kind contract: the cost of resolving a request's identity does not grow with the contact table; counted in contact rows read, not in time
test('a request reads the visitor contact only, whatever the size of the contact table', async (t) => {
  const { app, page, read } = await site(t, {
    contacts: Array.from({ length: 2000 }, (_, index) => ({ contactid: G(10_000 + index), fullname: 'Other' })),
  });
  await page();
  await read();
  let visited = 0;
  const table = app.store.state.tables.contact;
  table.forEach((row, index) => {
    const id = row.contactid;
    if (id === VISITOR) return;
    Object.defineProperty(table[index], 'contactid', {
      configurable: true,
      enumerable: true,
      get: () => (visited++, id),
    });
  });
  assert.equal(await read(), 200);
  assert.equal(visited, 0);
  assert.match(await page(), /First name/);
  assert.equal(visited, 0);
});
