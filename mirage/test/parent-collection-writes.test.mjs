// @test-kind observation: recorded 2026-12-24, two runs in agreement: writes through the child collection of a row under a Contact scope, with a Parent scope on the child table (mirage/docs/dataverse-parity.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const id = (tail) => `30000000-0000-4000-8000-0000000000${tail}`;
const ME = id('0c');
const [OWN, FOREIGN] = [id('61'), id('62')];
const ACCOUNT = id('0a');
const text = { dataverseType: 'nvarchar' };
const lookup = (target) => ({ dataverseType: 'lookup', targets: [target] });
const ref = (value, logical) => ({ id: value, logical_name: logical });
const RIGHTS = ['read', 'create', 'update', 'append', 'appendTo'];

const CONTACT = { scope: 'contact', field: 'x_owner' };
const below = (parentPermissionId, entity, from, to) => ({
  scope: 'parent',
  parentPermissionId,
  relationship: { entity, from, to },
});

/** A visitor who owns one of two folders; a permission on their notes has the Parent scope below that of the folder. */
async function start(
  t,
  { folder = RIGHTS, note = RIGHTS, people = [], folderScope = CONTACT, more = [], observed } = {},
) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-parent-collection-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const files = {
    'website.yml': `adx_websiteid: ${id('01')}\nadx_name: Contoso`,
    'webrole.yml': `- adx_webroleid: ${id('70')}\n  adx_name: Member\n- adx_webroleid: ${id('7a')}\n  adx_name: Visitors\n  adx_anonymoususersrole: true`,
    'sitesetting.yml': ['x_folder', 'x_note', 'contact']
      .map(
        (table) =>
          `- adx_name: Webapi/${table}/enabled\n  adx_value: 'true'\n- adx_name: Webapi/${table}/fields\n  adx_value: 'x_name,x_folder,x_notes,x_folders'`,
      )
      .join('\n'),
  };
  for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(directory, name), content);
  const permission = (key, entity, operations, scope) => ({
    id: key,
    entity,
    operations,
    roles: ['Member', 'Visitors'],
    ...scope,
  });
  const app = await createSimulator({
    sourceDir: directory,
    port: 0,
    watch: false,
    ...(observed && { observed: { ...observed, evidence: 'Invented site of the parent collection' } }),
    initial: {
      version: 1,
      settings: { permissionMode: 'enforce', associationPermissions: 'enforce' },
      simulator: { permissionSource: 'configured', contactRoles: [{ contactId: ME, roleId: id('70') }] },
      permissions: [
        permission('people', 'contact', people, { scope: 'self' }),
        permission('folders', 'x_folder', folder, folderScope),
        permission('notes', 'x_note', note, below('folders', 'x_folder', 'x_folder', 'x_folderid')),
        ...more.map(([entity, operations, scope]) => permission(`more-${entity}`, entity, operations, scope)),
      ].filter(({ operations }) => operations.length),
      mappings: {
        account: { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name', fields: { name: text } },
        contact: {
          entitySet: 'contacts',
          idColumn: 'contactid',
          nameColumn: 'fullname',
          fields: { fullname: text, parentcustomerid: lookup('account') },
          relationships: { x_folders: { entity: 'x_folder', from: 'contactid', to: 'x_owner', many: true } },
        },
        x_folder: {
          entitySet: 'x_folders',
          idColumn: 'x_folderid',
          nameColumn: 'x_name',
          fields: { x_name: text, x_owner: lookup('contact'), x_account: lookup('account') },
          relationships: { x_notes: { entity: 'x_note', from: 'x_folderid', to: 'x_folder', many: true } },
        },
        x_note: {
          entitySet: 'x_notes',
          idColumn: 'x_noteid',
          nameColumn: 'x_name',
          fields: { x_name: text, x_folder: lookup('x_folder') },
          relationships: { x_folder: { entity: 'x_folder', from: 'x_folder', to: 'x_folderid', many: false } },
        },
      },
      tables: {
        account: [{ accountid: ACCOUNT, name: 'Contoso' }],
        contact: [ME, id('0d')].map((contactid) => ({
          contactid,
          fullname: 'Invented',
          statecode: 0,
          parentcustomerid: contactid === ME ? ref(ACCOUNT, 'account') : null,
        })),
        x_folder: [
          { x_folderid: OWN, x_name: 'secret own', x_owner: ref(ME, 'contact'), x_account: ref(ACCOUNT, 'account') },
          { x_folderid: FOREIGN, x_name: 'secret foreign', x_owner: ref(id('0d'), 'contact') },
        ],
        x_note: [
          { x_noteid: id('71'), x_name: 'own', x_folder: ref(OWN, 'x_folder') },
          { x_noteid: id('72'), x_name: 'foreign', x_folder: ref(FOREIGN, 'x_folder') },
        ],
      },
    },
  });
  ownedFixture(t).add(() => app.close());
  const { cookieHeader: cookie } = app.signIn(ME, { roles: ['Member'] });
  const [writes, named] = [[], []];
  app.store.setPluginPipeline(
    ({ stage, operation, entity }) => {
      if (stage === 40) writes.push(`${operation} ${entity}`);
    },
    ({ operation }) => ['create', 'update'].includes(operation),
  );
  const send = (method, route, body, headers = {}) =>
    fetch(`${app.url}/_api/${route}`, {
      method,
      headers: { cookie, 'content-type': 'application/json', __RequestVerificationToken: app.csrf, ...headers },
      body: body && JSON.stringify(body),
    });
  return {
    app,
    send,
    /** The status, code, message and inner code of a write. */
    async write(method, route, body) {
      const response = await send(method, route, body);
      named.push(response.headers.has('entityid') || response.headers.has('odata-entityid'));
      const { error } = JSON.parse((await response.text()) || '{}');
      return [response.status, ...(error ? [error.code, error.message, error.cdscode].filter(Boolean) : [])];
    },
    url: app.url,
    writes,
    async findings(code) {
      const { diagnostics } = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
      return diagnostics.filter((finding) => finding.code === code);
    },
    /** Whether each answer had a header with the address of its row. */
    named,
    /** The folder of each note by the name of the note. */
    notes: () =>
      Object.fromEntries(app.store.state.tables.x_note.map((row) => [row.x_name, row.x_folder?.id ?? row.x_folder])),
  };
}
const BEFORE = { own: OWN, foreign: FOREIGN };
const PIPELINES = [
  undefined,
  { tablePermissionQueryPipeline: 'native-classic', odataPermissionQueryPipeline: 'native-classic' },
];
const noCreate = (table) => [403, '90040103', `You don’t have permission to create records for ${table} table.`];
const noLink = (table, to) => [
  403,
  '90040106',
  `You don’t have permission to associate or disassociate table ${table} to ${to}`,
];
const FAILED = [500, '9004010A', 'An unexpected error occurred while processing the request'];

test('a POST to the collection of a row creates its child, and names the table of a foreign parent', async (t) => {
  for (const observed of PIPELINES) {
    const { write, notes, writes, named } = await start(t, { observed });
    assert.deepEqual(await write('POST', `x_folders(${FOREIGN})/x_notes`, { x_name: 'new' }), noCreate('x_folder'));
    assert.deepEqual(writes, []);
    assert.deepEqual(notes(), BEFORE);
    assert.deepEqual(await write('POST', `x_folders(${OWN})/x_notes`, { x_name: 'new' }), [204]);
    assert.deepEqual(named, [false, false]);
    assert.deepEqual(writes, ['update x_folder', 'create x_note', 'update x_note']);
    assert.deepEqual(notes(), { ...BEFORE, new: OWN });
  }
});

test('a DELETE of a collection reference with the key of the child empties the lookup of an own row', async (t) => {
  for (const observed of PIPELINES) {
    const { write, notes, writes } = await start(t, { observed });
    const unlink = (parent, note) => write('DELETE', `x_folders(${parent})/x_notes(${note})/$ref`);
    assert.deepEqual(await unlink(FOREIGN, id('72')), noLink('x_note', 'x_folder'));
    assert.deepEqual(writes, []);
    assert.deepEqual(await unlink(OWN, id('71')), [204]);
    assert.deepEqual(writes, ['update x_note']);
    assert.deepEqual(notes(), { ...BEFORE, own: null });
  }
});

test('a DELETE of a collection reference refuses an encoded or a relative $id and keeps the lookup', async (t) => {
  for (const observed of PIPELINES) {
    const { write, notes, writes, url } = await start(t, { observed });
    for (const address of [(note) => `${url}/_api/x_notes(${note})`, (note) => `x_notes(${note})`]) {
      const unlink = (parent, note) =>
        write('DELETE', `x_folders(${parent})/x_notes/$ref?$id=${encodeURIComponent(address(note))}`);
      const answer = [400, '9004010D', 'Common Data Service error occurred.', '0x80060888'];
      assert.deepEqual(await unlink(OWN, id('71')), answer);
      assert.deepEqual(await unlink(FOREIGN, id('72')), noLink('x_note', 'x_folder'));
    }
    assert.deepEqual(writes, []);
    assert.deepEqual(notes(), BEFORE);
  }
});

test('the lookup of the child: a bind of null fails, its $ref and the plain null empty it', async (t) => {
  for (const observed of PIPELINES) {
    const { write, notes } = await start(t, { observed });
    for (const note of [id('71'), id('72')])
      assert.deepEqual(await write('PATCH', `x_notes(${note})`, { 'x_folder@odata.bind': null }), FAILED);
    assert.deepEqual(await write('DELETE', `x_notes(${id('72')})/x_folder/$ref`), noLink('x_folder', 'x_note'));
    assert.deepEqual(notes(), BEFORE);
    assert.deepEqual(await write('DELETE', `x_notes(${id('71')})/x_folder/$ref`), [204]);
    assert.deepEqual(notes(), { ...BEFORE, own: null });
    const plain = await start(t, { observed });
    assert.deepEqual(await plain.write('PATCH', `x_notes(${id('71')})`, { x_folder: null }), [204]);
    assert.deepEqual(plain.notes(), { ...BEFORE, own: null });
  }
});

const without = (right) => RIGHTS.filter((name) => name !== right);

// @test-kind security: a visitor without Read on the parent gets none of its data from a write through its collection
test('a write through a collection shows nothing of a parent that the visitor may not read', async (t) => {
  for (const observed of PIPELINES) {
    const { send, notes } = await start(t, { folder: without('read'), observed });
    const [reference, missing] = [`x_notes(${id('71')})/$ref`, id('6f')];
    const post = (parent) => [
      'POST',
      `x_folders(${parent})/x_notes?$select=x_name&$expand=x_folder`,
      { x_name: 'new' },
    ];
    for (const [status, request] of [
      [204, post(OWN)],
      [403, post(FOREIGN)],
      [404, post(missing)],
      [204, ['DELETE', `x_folders(${OWN})/${reference}`]],
      [403, ['DELETE', `x_folders(${FOREIGN})/${reference}`]],
      [403, ['GET', `x_folders(${OWN})?$select=x_name`]],
      [403, ['GET', 'x_folders?$select=x_name']],
    ]) {
      const response = await send(...request, ...(request[2] ? [{ prefer: 'return=representation' }] : []));
      const answer = JSON.stringify([...response.headers]) + (await response.text());
      assert.equal(response.status, status, `${request[0]} ${request[1]} ${answer}`);
      if (status === 204) assert.equal(answer.endsWith(']'), true);
      assert.doesNotMatch(answer, /secret|0000000d|preference-applied/i);
    }
    assert.deepEqual(notes(), { ...BEFORE, own: null, new: OWN });
  }
});

// @test-kind observation: recorded 2026-12-24, two runs: of the rights on both tables, a create through the collection of a parent needs Write on the parent, an unlink through it Append To on the parent and Append on the child, and a create in the set of the child Create on the child (mirage/docs/dataverse-parity.md)
test('the rights that writes through a collection need, and the finding of a create without its own', async (t) => {
  const [link, own] = [noLink('x_note', 'x_folder'), noCreate('x_note').slice(0, 2)];
  for (const observed of PIPELINES)
    for (const [grants, created, unlinked, plain, found] of [
      [{}, [204], [204], [204], 0],
      [{ note: [] }, [204], link, own, 1],
      [{ note: without('create') }, [204], [204], own, 1],
      [{ note: without('append') }, [204], link, [204], 0],
      [{ note: without('appendTo') }, [204], [204], [204], 0],
      [{ note: without('update') }, [204], [204], [204], 0],
      [{ folder: without('append') }, [204], [204], [204], 0],
      [{ folder: without('appendTo') }, [204], link, [204], 0],
      [{ folder: without('update') }, noCreate('x_folder'), [204], [204], 0],
      [{ folder: without('read') }, [204], [204], [204], 0],
    ]) {
      const label = JSON.stringify(grants);
      const { write, notes, findings } = await start(t, { ...grants, observed });
      assert.deepEqual(await write('POST', `x_folders(${OWN})/x_notes`, { x_name: 'new' }), created, label);
      const reported = await findings('WEBAPI_COLLECTION_CREATE_UNCHECKED');
      assert.equal(reported.length, found, label);
      for (const { table, readTable, path: address } of reported)
        assert.deepEqual([table, readTable, address], ['x_note', 'x_folder', '/_api/x_folders(<id>)/x_notes']);
      assert.deepEqual(await write('DELETE', `x_folders(${OWN})/x_notes(${id('71')})/$ref`), unlinked, label);
      assert.deepEqual((await write('POST', 'x_notes', { x_name: 'plain' })).slice(0, 2), plain, label);
      const stored = { ...BEFORE, own: unlinked.length === 1 ? null : OWN };
      if (created.length === 1) stored.new = OWN;
      if (plain.length === 1) stored.plain = undefined;
      assert.deepEqual(notes(), stored, label);
    }
});

// @test-kind security: a create through a collection never links a parent out of reach, also when only the body names it
test('a POST to a collection refuses a body that names a foreign parent', async (t) => {
  const { write, notes } = await start(t);
  const body = { x_name: 'new', 'x_folder@odata.bind': `/x_folders(${FOREIGN})` };
  assert.deepEqual((await write('POST', `x_folders(${OWN})/x_notes`, body)).slice(0, 2), [403, '90040106']);
  assert.deepEqual(notes(), BEFORE);
});

// @test-kind security: an unlink through the collection of a parent never changes the child of another parent
test('a DELETE of a collection reference keeps the child of another parent', async (t) => {
  const { write, notes } = await start(t);
  const answer = await write('DELETE', `x_folders(${OWN})/x_notes(${id('72')})/$ref`);
  assert.deepEqual(answer, noLink('x_note', 'x_folder'));
  assert.deepEqual(notes(), BEFORE);
});

const FOLDERS = { set: 'x_folders', key: OWN, navigation: 'x_notes', child: id('71'), rights: ['folder', 'note'] };
const PEOPLE = { set: 'contacts', key: ME, navigation: 'x_folders', child: OWN, rights: ['people', 'folder'] };
const UNRECORDED = {
  Global: [FOLDERS, { folderScope: { scope: 'global' } }],
  Account: [FOLDERS, { folderScope: { scope: 'account', field: 'x_account' } }],
  Parent: [FOLDERS, { folderScope: below('people', 'contact', 'x_owner', 'contactid'), people: RIGHTS }],
  Self: [PEOPLE, { folderScope: below('people', 'contact', 'x_owner', 'contactid'), people: RIGHTS, note: [] }],
  'Global, not signed in': [FOLDERS, { folderScope: { scope: 'global' } }, { cookie: '' }],
  'Contact, enhanced authorization': [FOLDERS, {}],
};
for (const [scope, [{ set, key, navigation, child, rights }, site, headers]] of Object.entries(UNRECORDED))
  // @test-kind security+unproven: only a Contact scope of the parent and a signed-in visitor under standard authorization are recorded; elsewhere a write through a collection asks for the rights on both rows
  test(`a write through a collection needs the rights on both rows where it is not recorded (${scope})`, async (t) => {
    const [parentRights, childRights] = rights;
    for (const [grants, created, unlinked] of [
      [{}, 204, 204],
      [{ [childRights]: [] }, 403, 403],
      [{ [childRights]: without('create') }, 403, 204],
      [{ [childRights]: without('append') }, 403, 403],
      [{ [childRights]: without('update') }, 403, 403],
      [{ [parentRights]: without('read') }, 403, 403],
      [{ [parentRights]: without('appendTo') }, 403, 403],
      [{ [parentRights]: without('update') }, 403, 403],
    ]) {
      const { app, send, findings } = await start(t, { ...site, ...grants });
      const enhanced = scope.endsWith('enhanced authorization');
      if (enhanced) app.store.enhancedAuthorization = () => true;
      // The new row is created before it gets its parent. Under enhanced authorization, and for a visitor who is not signed
      // in, a Parent scope admits no row while its lookup is empty; the first also refuses the unlink that empties it.
      const create = enhanced || headers ? 403 : created;
      const unlink = enhanced ? 403 : unlinked;
      const label = JSON.stringify(grants);
      const [childTable, column] = set === 'contacts' ? ['x_folder', 'x_owner'] : ['x_note', 'x_folder'];
      const rows = () =>
        app.store.state.tables[childTable].map((row) => [row.x_name, row[column]?.id ?? row[column] ?? null]);
      const before = rows();
      const response = await send('POST', `${set}(${key})/${navigation}`, { x_name: 'new' }, headers);
      assert.equal(response.status, create, `POST ${label} ${await response.text()}`);
      assert.deepEqual(rows(), create === 204 ? [...before, ['new', key]] : before, label);
      assert.deepEqual(await findings('WEBAPI_COLLECTION_CREATE_UNCHECKED'), [], label);
      const present = rows();
      const answer = await send('DELETE', `${set}(${key})/${navigation}(${child})/$ref`, undefined, headers);
      assert.equal(answer.status, unlink, `DELETE ${label} ${await answer.text()}`);
      const emptied = present.map(([name, parent], index) => [name, index === 0 ? null : parent]);
      assert.deepEqual(rows(), unlink === 204 ? emptied : present, label);
    }
  });

// @test-kind security+unproven: the Contact scope decides only for the rows that it reaches, not for those of a Global permission beside it
test('a Global permission beside the Contact one opens no create without the rights of the child', async (t) => {
  const more = [['x_folder', RIGHTS, { scope: 'global' }]];
  for (const observed of PIPELINES) {
    const { write, notes } = await start(t, { note: without('create'), more, observed });
    const create = (folder) => write('POST', `x_folders(${folder})/x_notes`, { x_name: 'new' });
    assert.deepEqual((await create(FOREIGN)).slice(0, 2), [403, '90040103']);
    assert.deepEqual(notes(), BEFORE);
    assert.deepEqual(await create(OWN), [204]);
    assert.deepEqual(notes(), { ...BEFORE, new: OWN });
  }
});
