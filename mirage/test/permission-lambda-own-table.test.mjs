// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree, the sent query included: any over the rows that point at a row of the same table, which a Contact permission opens, for a signed-in contact in the portal Web API
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const id = (tail) => `00000000-0000-4000-8000-0000000000${tail}`;
const ME = id('c1');
const OTHER = id('c2');
const text = { dataverseType: 'nvarchar' };
/** Each item with the one that its lookup names: I rows belong to the visitor, F rows to somebody else. */
const ITEMS = { I1: 'I2', I2: 'F1', I3: null, I4: 'F2', I5: 'I1', F1: 'I3', F2: null };
const POINTING = 'x_next_x_item_x_item';

async function site(t, { items = ITEMS, observed = {}, permission = { scope: 'contact', field: 'x_visitor' } } = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-own-table-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const files = {
    'website.yml': 'adx_websiteid: site\nadx_name: Contoso',
    'Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'sitesetting.yml':
      "- adx_name: Webapi/x_item/enabled\n  adx_value: 'true'\n- adx_name: Webapi/x_item/fields\n  adx_value: 'x_itemid,x_name,x_next,x_visitor'",
  };
  for (const [file, content] of Object.entries(files)) await fs.writeFile(path.join(directory, file), content);
  const names = Object.keys(items);
  const key = (name) => id(`a${names.indexOf(name)}`);
  const app = await createSimulator({
    sourceDir: directory,
    port: 0,
    watch: false,
    observed: { evidence: 'Invented site of the rows that point at rows of their own table', ...observed },
    initial: {
      version: 1,
      settings: { permissionMode: 'enforce' },
      permissions: [{ id: 'items', entity: 'x_item', roles: ['Member'], operations: ['read'], ...permission }],
      mappings: {
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname', fields: { fullname: text } },
        x_item: {
          entitySet: 'x_items',
          idColumn: 'x_itemid',
          nameColumn: 'x_name',
          fields: {
            x_name: text,
            x_next: { dataverseType: 'lookup', targets: ['x_item'] },
            x_visitor: { dataverseType: 'lookup', targets: ['contact'] },
          },
          relationships: {
            x_next: { entity: 'x_item', from: 'x_next', to: 'x_itemid', many: false },
            [POINTING]: { entity: 'x_item', from: 'x_itemid', to: 'x_next', many: true },
          },
        },
      },
      tables: {
        contact: [ME, OTHER].map((contactid) => ({ contactid, fullname: contactid, statecode: 0 })),
        x_item: Object.entries(items).map(([name, next]) => ({
          x_itemid: key(name),
          x_name: name,
          x_next: next && { id: key(next), logical_name: 'x_item' },
          x_visitor: { id: name.startsWith('I') ? ME : OTHER, logical_name: 'contact' },
        })),
      },
    },
  });
  ownedFixture(t).add(() => app.close());
  const headers = { cookie: app.signIn(ME, { roles: ['Member'] }).cookieHeader };
  const list = async (query) => {
    const response = await fetch(`${app.url}/_api/x_items?$select=x_name&$orderby=x_name&${query}`, { headers });
    assert.equal(response.status, 200);
    return (await response.json()).value;
  };
  return {
    list,
    async pointedAtBy(name, more = '') {
      const filter = `${POINTING}/any(o:o/x_name eq '${name}')${more}`;
      return (await list(`$filter=${encodeURIComponent(filter)}`)).map((row) => row.x_name).join();
    },
    async findings() {
      const listed = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
      return (listed.diagnostics ?? listed).filter((entry) => entry.code === 'PERMISSION_LAMBDA_OWN_TABLE');
    },
  };
}

for (const [pipeline, observed] of Object.entries({
  default: {},
  'native-classic': { tablePermissionQueryPipeline: 'native-classic' },
}))
  test(`any over the rows that point at a row needs a permitted row that this row points at (${pipeline})`, async (t) => {
    const { list, pointedAtBy, findings } = await site(t, { observed });
    // I1 points at I2, which itself points at a foreign row.
    assert.equal(await pointedAtBy('I1'), '');
    assert.equal(await pointedAtBy('I5'), 'I1');
    assert.equal(await pointedAtBy('F1'), '');
    const [finding, ...others] = await findings();
    assert.deepEqual(others, []);
    assert.deepEqual([finding.table, finding.severity], ['x_item', 'warning']);
    assert.match(finding.message, /keeps a row only when its own x_next leads to a row that the visitor may read/);
    // $expand shows the permitted rows that point at each row.
    const expanded = await list(`$expand=${POINTING}($select=x_name)`);
    assert.deepEqual(
      Object.fromEntries(expanded.map((row) => [row.x_name, row[POINTING].map((item) => item.x_name).join()])),
      { I1: 'I5', I2: 'I1', I3: '', I4: '', I5: '' },
    );
  });

// @test-kind security+unproven: whether a row also matches through a foreign row that points at it, and the same any beside another condition, were not recorded; in both the pointing row needs the permission, and so does the row that the row itself points at
test('any over the rows of the same table does not tell which foreign row points at a row', async (t) => {
  // The foreign F3 and the visitor's I5 point at I1, which points at the permitted I2.
  const { pointedAtBy } = await site(t, { items: { ...ITEMS, F3: 'I1' } });
  assert.equal(await pointedAtBy('F3'), '');
  assert.equal(await pointedAtBy('I5'), 'I1');
  assert.equal(await pointedAtBy('F1'), '');
  // The same with another condition beside it.
  const beside = " and x_name ne 'I9'";
  assert.equal(await pointedAtBy('F3', beside), '');
  assert.equal(await pointedAtBy('I5', beside), 'I1');
  assert.equal(await pointedAtBy('I1', beside), '');
  const open = await site(t, { permission: { scope: 'global' } });
  assert.equal(await open.pointedAtBy('I1'), 'I2');
  assert.equal(await open.pointedAtBy('F1'), 'I3');
  assert.deepEqual(await open.findings(), []);
});
