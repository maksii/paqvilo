// @test-kind security+observation: by default a Parent-scope permission without a relationship grants nothing; the opt-in tablePermissionParentWithoutRelationship profile reproduces dec17-portal r2-item-parent-ab-1797642739716 norel.a and norel.b (paqvilo-developer webapi-contract-parity): list 200 with every row, $expand from the parent 200 with its children, keyed reads and the lookup bind 500 9004010A; invented schema and data, not a replay case
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const G = (n) => `0dec1903-0000-4000-8000-${String(n).padStart(12, '0')}`;
const text = { dataverseType: 'nvarchar', maxLength: 100 };
const SETTINGS = {
  'Webapi/x_folder/enabled': 'true',
  'Webapi/x_folder/fields': 'x_name',
  'Webapi/x_note/enabled': 'true',
  'Webapi/x_note/fields': 'x_name,x_folder',
};
const RECORDS = {
  'Member.webrole.yml': { adx_webroleid: 'member', adx_name: 'Member' },
  'folders.tablepermission.yml': {
    adx_entitypermissionid: 'folders',
    adx_entityname: 'Folders',
    adx_entitylogicalname: 'x_folder',
    adx_scope: 756150000,
    adx_read: true,
    adx_append: true,
    adx_appendto: true,
    adx_entitypermission_webrole: ['member'],
  },
  'notes.tablepermission.yml': {
    adx_entitypermissionid: 'notes',
    adx_entityname: 'Notes',
    adx_entitylogicalname: 'x_note',
    adx_scope: 756150003,
    adx_parententitypermission: 'folders',
    adx_read: true,
    adx_write: true,
    adx_append: true,
    adx_appendto: true,
  },
};
const initial = () => ({
  mappings: {
    x_folder: {
      entitySet: 'x_folders',
      idColumn: 'x_folderid',
      nameColumn: 'x_name',
      fields: { x_name: text },
      relationships: { x_folder_notes: { entity: 'x_note', from: 'x_folderid', to: 'x_folder', many: true } },
    },
    x_note: {
      entitySet: 'x_notes',
      idColumn: 'x_noteid',
      nameColumn: 'x_name',
      fields: { x_name: text, x_folder: { dataverseType: 'lookup', targets: ['x_folder'] } },
      relationships: { x_folder: { entity: 'x_folder', from: 'x_folder', to: 'x_folderid', many: false } },
    },
  },
  tables: {
    x_folder: [{ x_folderid: G(10), x_name: 'Folder' }],
    x_note: [
      { x_noteid: G(1), x_name: 'First', x_folder: G(10) },
      { x_noteid: G(2), x_name: 'Second', x_folder: G(10) },
      { x_noteid: G(3), x_name: 'Loose' },
    ],
  },
  permissions: [],
  settings: { permissionMode: 'enforce' },
  simulator: {
    mode: 'local',
    pageMode: 'local',
    permissionSource: 'exported',
    identityScope: 'configured',
    identity: { id: G(99), contactId: G(99), roles: ['Member'] },
    live: {},
    endpoints: [],
  },
});

async function site(t, observed) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-norel-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, 'website.yml'), 'adx_websiteid: site\nadx_name: site\n');
  await fs.writeFile(
    path.join(directory, 'sitesetting.yml'),
    Object.entries(SETTINGS)
      .map(([key, value]) => `- adx_name: ${key}\n  adx_value: '${value}'`)
      .join('\n'),
  );
  for (const [file, record] of Object.entries(RECORDS))
    await fs.writeFile(
      path.join(directory, file),
      Object.entries(record)
        .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
        .join('\n'),
    );
  const app = await createSimulator({ sourceDir: directory, initial: initial(), watch: false, observed });
  ownedFixture(t).add(() => app.close());
  return async (route, { method = 'GET', body } = {}) => {
    const response = await fetch(app.url + route, {
      method,
      headers: {
        Accept: 'application/json',
        ...(method === 'GET' ? {} : { __RequestVerificationToken: app.csrf }),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await response.text();
    return { status: response.status, json: raw ? JSON.parse(raw) : null };
  };
}

const requests = {
  list: ['/_api/x_notes?$select=x_name'],
  keyedChild: [`/_api/x_notes(${G(1)})?$select=x_name`],
  keyedLoose: [`/_api/x_notes(${G(3)})?$select=x_name`],
  bind: [`/_api/x_notes(${G(3)})`, { method: 'PATCH', body: { 'x_folder@odata.bind': `/x_folders(${G(10)})` } }],
  expand: [`/_api/x_folders(${G(10)})?$select=x_name&$expand=x_folder_notes($select=x_name)`],
};

test('by default a Parent-scope permission without a relationship grants no note row', async (t) => {
  const call = await site(t, null);
  for (const [name, [route, options]] of Object.entries(requests)) {
    const answer = await call(route, options);
    assert.equal(answer.status, 403, name);
    assert.ok(!answer.json?.value && !answer.json?.x_folder_notes, name);
  }
  assert.equal((await call(`/_api/x_notes(${G(3)})?$select=_x_folder_value`)).status, 403);
});

test('the unfiltered-collections profile lists every row and fails single-row reads and writes', async (t) => {
  const call = await site(t, {
    tablePermissionParentWithoutRelationship: 'unfiltered-collections',
    evidence: 'Invented Parent-scope permission without a relationship',
  });
  const list = await call(...requests.list);
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.value.map((row) => row.x_name).sort(), ['First', 'Loose', 'Second']);
  const expanded = await call(...requests.expand);
  assert.equal(expanded.status, 200);
  assert.deepEqual(expanded.json.x_folder_notes.map((row) => row.x_name).sort(), ['First', 'Second']);
  const unexpected = { code: '9004010A', message: 'An unexpected error occurred while processing the request' };
  for (const name of ['keyedChild', 'keyedLoose', 'bind']) {
    const answer = await call(...requests[name]);
    assert.equal(answer.status, 500, name);
    assert.deepEqual(answer.json.error, unexpected, name);
  }
  const after = await call(...requests.expand);
  assert.deepEqual(
    after.json.x_folder_notes.map((row) => row.x_name).sort(),
    ['First', 'Second'],
    'the failed bind wrote nothing',
  );
});
