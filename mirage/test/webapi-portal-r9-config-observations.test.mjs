// @test-kind observation: paqvilo-developer webapi-contract-parity dec17-portal round 9 recordings on the spare site (r9-spare-norel-ab-1797675539190, r9-spare-listed-ab-1797673201428, r9-spare-azure-ab-1797673826655), each answer cited at its test; invented schema and data, not a replay case
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const G = (n) => `0dec1909-0000-4000-8000-${String(n).padStart(12, '0')}`;
const text = { dataverseType: 'nvarchar', maxLength: 100 };
const PARENT_OBSERVED = {
  tablePermissionParentWithoutRelationship: 'unfiltered-collections',
  evidence: 'Invented Parent-scope permission without a relationship',
};

const folderPermission = {
  adx_entitypermissionid: 'folders',
  adx_entityname: 'Folders',
  adx_entitylogicalname: 'x_folder',
  adx_scope: 756150000,
  adx_read: true,
  adx_append: true,
  adx_appendto: true,
  adx_entitypermission_webrole: ['member'],
};
const notePermission = (scope) => ({
  adx_entitypermissionid: 'notes',
  adx_entityname: 'Notes',
  adx_entitylogicalname: 'x_note',
  adx_scope: scope,
  ...(scope === 756150003 ? { adx_parententitypermission: 'folders' } : {}),
  adx_read: true,
  adx_write: true,
  adx_delete: true,
  adx_append: true,
  adx_appendto: true,
  adx_entitypermission_webrole: ['member'],
});

// An invented table named x_<name>, keyed x_<name>id, with x_name as its primary name.
const table = (name, fields, relationships) => ({
  entitySet: `x_${name}s`,
  idColumn: `x_${name}id`,
  nameColumn: 'x_name',
  fields: { x_name: text, ...fields },
  relationships,
});
const mappings = () => ({
  x_folder: table(
    'folder',
    {},
    { x_folder_notes: { entity: 'x_note', from: 'x_folderid', to: 'x_folder', many: true } },
  ),
  x_note: table(
    'note',
    { x_folder: { dataverseType: 'lookup', targets: ['x_folder'] } },
    { x_folder: { entity: 'x_folder', from: 'x_folder', to: 'x_folderid', many: false } },
  ),
});

const yamlRecord = (record) =>
  Object.entries(record)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join('\n');
const yamlSettings = (settings) =>
  Object.entries(settings)
    .map(([key, value]) => `- adx_name: ${key}\n  adx_value: '${value}'`)
    .join('\n');

async function writeSite(directory, settings, records) {
  await fs.mkdir(directory, { recursive: true });
  const files = { 'website.yml': 'adx_websiteid: site\nadx_name: site\n', 'sitesetting.yml': yamlSettings(settings) };
  for (const [file, record] of Object.entries(records)) files[file] = yamlRecord(record);
  await Promise.all(Object.entries(files).map(([file, content]) => fs.writeFile(path.join(directory, file), content)));
}

const initial = (tables) => ({
  mappings: mappings(),
  tables,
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

// A JSON portal Web API call: writes carry the anti-forgery token; the answer is its status and parsed body.
function caller(app) {
  const headersFor = (method, body) => {
    const headers = { Accept: 'application/json' };
    if (method !== 'GET') headers.__RequestVerificationToken = app.csrf;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return headers;
  };
  const call = async (route, { method = 'GET', body } = {}) => {
    const init = { method, headers: headersFor(method, body) };
    if (body !== undefined) init.body = JSON.stringify(body);
    const response = await fetch(app.url + route, init);
    const raw = await response.text();
    return { status: response.status, json: raw ? JSON.parse(raw) : null };
  };
  call.origin = app.url;
  return call;
}

const NOTE_SETTINGS = {
  'Webapi/x_folder/enabled': 'true',
  'Webapi/x_folder/fields': 'x_name',
  'Webapi/x_note/enabled': 'true',
  'Webapi/x_note/fields': 'x_name',
};

// r9-spare-norel-ab-1797675539190: after the Parent-scope phase (keyed read 500 9004010A) the permission was exported as
// Global again, and the restored phase read the kept row (200) and cleanup deleted every row (204).
test('a permission exported as Global again reads as Global after a restart on the state of its Parent-scope phase', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-r9-restart-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const stateFile = path.join(root, 'state.json');
  const start = async (scope, name) => {
    const directory = path.join(root, name);
    await writeSite(directory, NOTE_SETTINGS, {
      'Member.webrole.yml': { adx_webroleid: 'member', adx_name: 'Member' },
      'folders.tablepermission.yml': folderPermission,
      'notes.tablepermission.yml': notePermission(scope),
    });
    return createSimulator({
      sourceDir: directory,
      stateFile,
      initial: initial({
        x_folder: [{ x_folderid: G(10), x_name: 'Folder' }],
        x_note: [{ x_noteid: G(1), x_name: 'Kept' }],
      }),
      watch: false,
      observed: PARENT_OBSERVED,
    });
  };
  const parent = await start(756150003, 'parent');
  assert.equal((await caller(parent)(`/_api/x_notes(${G(1)})?$select=x_name`)).status, 500);
  await parent.close();
  const global = await start(756150000, 'global');
  ownedFixture(t).add(() => global.close());
  const call = caller(global);
  const kept = await call(`/_api/x_notes(${G(1)})?$select=x_name`);
  assert.equal(kept.status, 200);
  assert.equal(kept.json.x_name, 'Kept');
  assert.equal((await call(`/_api/x_notes(${G(1)})`, { method: 'DELETE' })).status, 204);
});

async function folderSite(t, settings, observed = null) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-r9-ref-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  await writeSite(directory, settings, {
    'Member.webrole.yml': { adx_webroleid: 'member', adx_name: 'Member' },
    'folders.tablepermission.yml': { ...folderPermission, adx_write: true, adx_create: true },
    'notes.tablepermission.yml': { ...notePermission(756150000), adx_create: true },
  });
  const app = await createSimulator({
    sourceDir: directory,
    initial: initial({
      x_folder: [{ x_folderid: G(10), x_name: 'Folder' }],
      x_note: [
        { x_noteid: G(1), x_name: 'Grouped one', x_folder: G(10) },
        { x_noteid: G(2), x_name: 'Grouped two', x_folder: G(10) },
        { x_noteid: G(3), x_name: 'Grouped loose' },
      ],
    }),
    watch: false,
    observed,
  });
  ownedFixture(t).add(() => app.close());
  return caller(app);
}

const children = async (call) =>
  (await call(`/_api/x_folders(${G(10)})?$select=x_name&$expand=x_folder_notes($select=x_name)`)).json.x_folder_notes
    .map((row) => row.x_name)
    .sort();

// r9-spare-listed-ab-1797673201428 ref-1n-collection-listed listed.a and listed.b: with the collection navigation listed,
// DELETE <parent>/<navigation>/$ref?$id=<child URL> and DELETE <parent>/<navigation>(<child>)/$ref answered 204 and the
// parent's $expand no longer held the child; before (navigation unlisted, no link) both forms answered 204 too.
test('a one-to-many collection $ref DELETE removes the link in both forms and an absent link answers 204', async (t) => {
  const listed = await folderSite(t, { ...NOTE_SETTINGS, 'Webapi/x_folder/fields': 'x_name,x_folder_notes' });
  const byId = await listed(
    `/_api/x_folders(${G(10)})/x_folder_notes/$ref?$id=${listed.origin}/_api/x_notes(${G(1)})`,
    {
      method: 'DELETE',
    },
  );
  assert.equal(byId.status, 204);
  assert.equal(
    (await listed(`/_api/x_folders(${G(10)})/x_folder_notes(${G(2)})/$ref`, { method: 'DELETE' })).status,
    204,
  );
  assert.deepEqual(await children(listed), []);
  const unlisted = await folderSite(t, NOTE_SETTINGS);
  for (const route of [
    `/_api/x_folders(${G(10)})/x_folder_notes/$ref?$id=${unlisted.origin}/_api/x_notes(${G(3)})`,
    `/_api/x_folders(${G(10)})/x_folder_notes(${G(3)})/$ref`,
  ])
    assert.equal((await unlisted(route, { method: 'DELETE' })).status, 204, route);
});

const groupByFolder = (prefix) =>
  `/_api/x_notes?$apply=filter(startswith(x_name,'${prefix}'))/groupby((x_folder/x_name),aggregate($count%20as%20n))`;

// r9-spare-listed-ab-1797673201428 apply-groupby-navigation-path before and restored (the lookup and its navigation not
// listed): before, with no filtered item linked, value []; restored, with two of three filtered items linked to one probe,
// one group {"pqpcf_probe_pqpcf_name@OData.Community.Display.V1.AttributeName": "pqpcf_name", "pqpcf_probe_pqpcf_name":
// "PQGap-…-g"} without the $count, under #pqpcf_items(<listed columns>).
test('a groupby through an unlisted navigation answers the groups of the linked rows without the aggregate', async (t) => {
  const call = await folderSite(t, NOTE_SETTINGS, { webApiApply: 'rows-only', evidence: 'Invented rows-only portal' });
  const grouped = await call(groupByFolder('Grouped'));
  assert.equal(grouped.status, 200, JSON.stringify(grouped.json));
  assert.match(grouped.json['@odata.context'], /\/\$metadata#x_notes\(x_name\)$/);
  assert.deepEqual(grouped.json.value, [
    { 'x_folder_x_name@OData.Community.Display.V1.AttributeName': 'x_name', x_folder_x_name: 'Folder' },
  ]);
  const none = await call(groupByFolder('Grouped loose'));
  assert.equal(none.status, 200);
  assert.deepEqual(none.json.value, []);
});
