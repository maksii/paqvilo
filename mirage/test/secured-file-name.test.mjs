// @test-kind security: a secured file or image column hides the columns that describe its file (name, id, URL, timestamp) wherever it is read.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createPrincipals, ensureSecurityModel } from '../lib/dataverse-security.mjs';
import { fieldSecurity } from '../lib/dataverse-fls.mjs';
import { executeGridQuery } from '../lib/native-services.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';

const ITEM = '78787878-7878-4787-8787-787878787881',
  MEMBER = '78787878-7878-4787-8787-787878787801',
  PROFILE = '78787878-7878-4787-8787-787878787820',
  FILE = 'layoff-plan.docx';
const secured = (dataverseType) => ({ dataverseType, columnMetadata: { isSecured: true } });
const fields = {
  x_name: { dataverseType: 'nvarchar' },
  x_doc: secured('file'),
  x_photo: secured('image'),
  // An ordinary column that only looks like a companion of a secured text column.
  x_code: secured('nvarchar'),
  x_code_name: { dataverseType: 'nvarchar' },
};
const row = {
  x_itemid: ITEM,
  x_name: 'Item',
  x_doc: '00000000-0000-4000-8000-0000000000aa',
  x_doc_name: FILE,
  x_photo: 'AAAA',
  x_photoid: '00000000-0000-4000-8000-0000000000bb',
  x_photo_url: '/Image/download.aspx?Entity=x_item',
  x_photo_timestamp: 638000000000000000,
  x_code: 'C-77',
  x_code_name: 'Shown',
  statecode: 0,
  statuscode: 1,
};
const mapping = { entitySet: 'x_items', idColumn: 'x_itemid', nameColumn: 'x_name', fields };

async function portal(t, { reads = false } = {}) {
  const sim = await createSimulator({
    sourceDir: path.join(import.meta.dirname, 'fixtures/secured-file-portal'),
    watch: false,
    initial: {
      version: 1,
      mappings: { contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' }, x_item: mapping },
      tables: { contact: [{ contactid: 'alex', fullname: 'Alex Local', statecode: 0 }], x_item: [row] },
      permissions: [
        { id: 'items', name: 'Items', entity: 'x_item', roles: ['Member'], operations: ['read'], scope: 'global' },
      ],
      simulator: {
        mode: 'local',
        pageMode: 'local',
        permissionSource: 'configured',
        live: { allowWrites: false },
        endpoints: [],
        contactRoles: [{ contactId: 'alex', roleId: MEMBER }],
        componentSchemas: {
          view: {
            entity: 'x_item',
            fields: [
              { name: 'x_name', type: 'text', label: 'Name' },
              { name: 'x_doc', dataverseType: 'file', label: 'Doc' },
            ],
          },
        },
      },
    },
  });
  ownedFixture(t).add(() => sim.close());
  const identity = { id: 'alex', contactId: 'alex', roles: ['Member'] };
  if (reads) {
    await sim.store.portalAuthorization.prepare(identity);
    const user = sim.store.tableRows('systemuser').find((item) => item.systemmanagedusertype === 1);
    await sim.store.transact(() => {
      const tables = sim.store.state.tables,
        profile = { id: PROFILE, logical_name: 'fieldsecurityprofile' };
      tables.fieldsecurityprofile.push({ fieldsecurityprofileid: PROFILE, name: 'Invented readers' });
      tables.fieldpermission.push({
        fieldpermissionid: '78787878-7878-4787-8787-787878787830',
        fieldsecurityprofileid: profile,
        entityname: 'x_item',
        attributelogicalname: 'x_doc',
        canread: 4,
        cancreate: 0,
        canupdate: 0,
        canreadunmasked: 0,
      });
      tables.systemuserprofiles.push({
        systemuserprofileid: '78787878-7878-4787-8787-787878787822',
        systemuserid: { id: user.systemuserid, logical_name: 'systemuser' },
        fieldsecurityprofileid: profile,
      });
    });
  }
  const headers = signInHeaders(sim, 'alex');
  const get = async (route) => (await fetch(sim.url + route, { headers })).text();
  const api = async (query) => {
    const response = await fetch(`${sim.url}/_api/x_items${query}`, { headers });
    return { status: response.status, body: await response.json() };
  };
  const list = async () => {
    const columns = ['x_name', 'x_doc_name'];
    const attributes = columns.map((name) => `<attribute name="${name}"/>`).join('');
    const view = {
      id: 'v',
      fetchXml: `<fetch><entity name="x_item">${attributes}</entity></fetch>`,
      fields: columns.map((name) => ({ name })),
    };
    const model = {
      kind: 'list',
      entity: 'x_item',
      idColumn: 'x_itemid',
      primaryName: 'x_name',
      settings: {},
      pageSize: 10,
      search: { enabled: true },
      userFilters: {},
      filter: {},
      views: [view],
    };
    const { rows } = await executeGridQuery(
      model,
      { page: 1 },
      {
        portal: { website: {} },
        store: sim.store,
        identity,
        metadata: { tables: { x_item: { fields } } },
        config: {},
        readProvider: { fetchXml: (xml, who) => sim.store.fetchXml(xml, who, { portalRequest: true }) },
      },
    );
    return rows;
  };
  return { get, api, list };
}

test('a form, a list, Liquid and the Web API hide the file name of a secured file column', async (t) => {
  const { get, api, list } = await portal(t);
  const form = await get(`/?id=${ITEM}`);
  assert.match(form, /value="Item"/);
  assert.ok(!form.includes(FILE), 'form');
  assert.ok(!form.includes('/File/download.aspx'), 'form download link');
  const liquid = await get(`/liquid/?id=${ITEM}`);
  assert.match(liquid, /<p id="entity">Item\|<\/p>/);
  assert.match(liquid, /<p id="fetch">1\|<\/p>/);
  const rows = await list();
  assert.deepEqual(
    rows.map((item) => [item.x_name, item.x_doc_name ?? null]),
    [['Item', null]],
  );
  // Selected with its column, alone, or used to find the record.
  for (const select of ['x_doc,x_doc_name', 'x_doc_name']) {
    const { status, body } = await api(`?$select=${select}`);
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.value[0].x_doc_name ?? null, null, select);
  }
  const found = await api(`?$select=x_name&$filter=startswith(x_doc_name,'layoff')`);
  assert.deepEqual([found.status, found.body.value], [200, []]);
});

test('a visitor whose profile reads the secured file column still sees its file name', async (t) => {
  const { get, api } = await portal(t, { reads: true });
  assert.ok((await get(`/?id=${ITEM}`)).includes(`<span id="x_doc_file_name">${FILE}</span>`));
  assert.match(await get(`/liquid/?id=${ITEM}`), new RegExp(`<p id="fetch">1\\|${FILE}</p>`));
  assert.equal((await api('?$select=x_doc_name')).body.value[0].x_doc_name, FILE);
});

test('column security covers every companion of a secured file or image column, and no other column', async () => {
  const state = emptyState();
  state.mappings.x_item = { logicalName: 'x_item', ...structuredClone(mapping) };
  const settings = {
    organizationId: '6f1d7c1e-2b3a-4c5d-8e9f-0a1b2c3d4e5f',
    tenantId: 'tenant-test',
    uniqueName: 'testorg',
    friendlyName: 'Test Org',
    version: '9.2.25041.00000',
    users: [
      {
        objectId: 'aaaaaaaa-0000-4000-8000-000000000002',
        upn: 'basic@example.test',
        displayName: 'Basic',
        roles: ['Basic User'],
      },
    ],
  };
  const store = new DataStore({ state });
  await ensureSecurityModel(store, settings);
  const principals = createPrincipals(store, settings);
  const api = {
    store,
    principals,
    settings,
    change: (work) => work(),
    registry: { register() {} },
    recordHooks: { add() {} },
  };
  await fieldSecurity.install(api);
  const user = principals.byObjectId(settings.users[0].objectId),
    fls = api.fieldSecurity;
  const companions = ['x_doc_name', 'x_photoid', 'x_photo_url', 'x_photo_timestamp'];
  const hidden = Object.fromEntries(['x_doc', 'x_photo', 'x_code', ...companions].map((name) => [name, null]));
  assert.deepEqual(fls.mask(user, 'x_item', row), { ...row, ...hidden });
  assert.deepEqual(fls.rowMask(user, 'x_item')(row), { ...row, ...hidden });
  assert.deepEqual(fls.mask(user, 'x_item', { 'a.x_doc_name': FILE }, { prefix: 'a.' }), { 'a.x_doc_name': null });
  for (const name of companions) {
    assert.equal(fls.canRead(user, 'x_item', name, ITEM), false, name);
    assert.equal(fls.maskValue(user, 'x_item', name, 'value', {}, ITEM), null, name);
    assert.equal(fls.capabilities(user, 'x_item', [name], ITEM)[name].read, false, name);
    assert.throws(() => fls.assertAggregate({ user }, state.mappings.x_item, [name]), { status: 403 }, name);
  }
  assert.equal(fls.canRead(user, 'x_item', 'x_code_name', ITEM), true);
});
