// @test-kind observation: paqvilo-developer webapi-contract-parity dec17-portal round 10 recordings on the spare site (r10-spare-apply-ab-1797681037161, r10-spare-expand-ab-1797681411644, r10-spare-expand-enabled-ab-1797681833660), each answer cited at its test; invented schema and data, not a replay case
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const K = (n) => `0dec1910-0000-4000-8000-${String(n).padStart(12, '0')}`;
const word = { dataverseType: 'nvarchar', maxLength: 80 };
const SHELVES = [{ x_shelfid: K(10), x_title: 'Shelf', x_keeper: K(20) }];
const BOOKS = [
  { x_bookid: K(1), x_title: 'Book one', x_shelf: K(10) },
  { x_bookid: K(2), x_title: 'Book two', x_shelf: K(10) },
];

const schema = () => ({
  x_shelf: {
    entitySet: 'x_shelfs',
    idColumn: 'x_shelfid',
    nameColumn: 'x_title',
    fields: { x_title: word, x_keeper: { dataverseType: 'lookup', targets: ['x_keeper'] } },
    relationships: {
      x_keeper: { entity: 'x_keeper', from: 'x_keeper', to: 'x_keeperid', many: false },
      x_shelf_books: { entity: 'x_book', from: 'x_shelfid', to: 'x_shelf', many: true },
    },
  },
  x_book: {
    entitySet: 'x_books',
    idColumn: 'x_bookid',
    nameColumn: 'x_title',
    fields: { x_title: word, x_shelf: { dataverseType: 'lookup', targets: ['x_shelf'] } },
    relationships: { x_shelf: { entity: 'x_shelf', from: 'x_shelf', to: 'x_shelfid', many: false } },
  },
  x_keeper: {
    entitySet: 'x_keepers',
    idColumn: 'x_keeperid',
    nameColumn: 'x_label',
    fields: { x_label: word, x_code: word },
  },
});

const permission = (table) =>
  [
    `adx_entitypermissionid: ${table}-read`,
    `adx_entityname: ${table} read`,
    `adx_entitylogicalname: ${table}`,
    'adx_scope: 756150000',
    'adx_read: true',
    'adx_entitypermission_webrole:',
    '- reader',
  ].join('\n');

// A site whose Web API settings are the given ones, with one Global read permission per table for the signed-in role.
async function shelfSite(t, settings) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-r10-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const files = {
    'website.yml': 'adx_websiteid: site\nadx_name: site\n',
    'Reader.webrole.yml': 'adx_webroleid: reader\nadx_name: Reader\n',
    'sitesetting.yml': Object.entries(settings)
      .map(([name, value]) => `- adx_name: ${name}\n  adx_value: '${value}'`)
      .join('\n'),
  };
  for (const table of ['x_shelf', 'x_book', 'x_keeper']) files[`${table}.tablepermission.yml`] = permission(table);
  await Promise.all(Object.entries(files).map(([file, content]) => fs.writeFile(path.join(directory, file), content)));
  const app = await createSimulator({
    sourceDir: directory,
    watch: false,
    initial: {
      mappings: schema(),
      tables: { x_shelf: SHELVES, x_book: BOOKS, x_keeper: [{ x_keeperid: K(20), x_label: 'Keeper', x_code: 'K-1' }] },
      permissions: [],
      settings: { permissionMode: 'enforce' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        permissionSource: 'exported',
        identityScope: 'configured',
        identity: { id: K(99), contactId: K(99), roles: ['Reader'] },
        live: {},
        endpoints: [],
      },
    },
  });
  ownedFixture(t).add(() => app.close());
  return async (route) => {
    const response = await fetch(app.url + route, { headers: { Accept: 'application/json' } });
    return { status: response.status, json: await response.json() };
  };
}

const ENABLED = {
  'Webapi/x_shelf/enabled': 'true',
  'Webapi/x_shelf/fields': 'x_title,x_keeper,x_shelf_books',
  'Webapi/x_book/enabled': 'true',
};
const byShelf = (rest = ',aggregate($count%20as%20n)') =>
  `/_api/x_books?$apply=filter(startswith(x_title,'Book'))/groupby((_x_shelf_value)${rest})`;

// r10-spare-apply-ab-1797681037161 apply-groupby-lookup-value: with the item list naming the lookup's wire name (stage
// 'both' with the navigation as well, stage 'wire' alone) every form answered 400 {"error":{"code":"9004010D","message":
// "Common Data Service error occurred.","cdscode":"0x80041103"}}, with $count, without an aggregate and with $select; with
// the wire name unlisted (before, restored) 403 90040101 naming _pqpcf_probe_value.
test('a groupby by a lookup wire name fails in Dataverse once listed and is refused as a column while unlisted', async (t) => {
  for (const fields of ['x_title,x_shelf,_x_shelf_value', 'x_title,_x_shelf_value']) {
    const call = await shelfSite(t, { ...ENABLED, 'Webapi/x_book/fields': fields });
    for (const route of [byShelf(), byShelf(''), byShelf() + '&$select=_x_shelf_value'])
      assert.deepEqual(
        await call(route),
        {
          status: 400,
          json: { error: { code: '9004010D', message: 'Common Data Service error occurred.', cdscode: '0x80041103' } },
        },
        `${fields} ${route}`,
      );
  }
  const unlisted = await (await shelfSite(t, { ...ENABLED, 'Webapi/x_book/fields': 'x_title' }))(byShelf());
  assert.equal(unlisted.status, 403);
  assert.equal(unlisted.json.error.message, 'Attribute _x_shelf_value in table x_book is not enabled for Web Api.');
});

const shelves = (expand) => `/_api/x_shelfs?$select=x_title&$expand=${expand}`;

// r10-spare-expand-ab-1797681411644 expand-single-and-collection-top (no Webapi/contact/enabled): with no contact list
// $expand=pqpcf_contact($select=contactid) answered 403 naming contactid and $expand=pqpcf_contact 403 "Attribute All Columns
// in table contact is not enabled for Web Api." (before, listed.a/b, restored); with Webapi/contact/fields
// fullname,contactid (contact.a/b) both answered 200, the select-less one under pqpcf_contact(fullname,contactid).
// r10-spare-expand-enabled-ab-1797681833660 answered the same with Webapi/contact/enabled true as well.
test('an expansion into a table that is not enabled follows that table column list, its key included', async (t) => {
  const unlisted = await shelfSite(t, { ...ENABLED, 'Webapi/x_book/fields': 'x_title' });
  const key = await unlisted(shelves('x_keeper($select=x_keeperid)'));
  assert.equal(key.status, 403);
  assert.equal(key.json.error.message, 'Attribute x_keeperid in table x_keeper is not enabled for Web Api.');
  const all = await unlisted(shelves('x_keeper'));
  assert.equal(all.status, 403);
  assert.equal(all.json.error.message, 'Attribute All Columns in table x_keeper is not enabled for Web Api.');
  const listed = await shelfSite(t, {
    ...ENABLED,
    'Webapi/x_book/fields': 'x_title',
    'Webapi/x_keeper/fields': 'x_label,x_keeperid',
  });
  const selected = await listed(shelves('x_keeper($select=x_label)'));
  assert.equal(selected.status, 200, JSON.stringify(selected.json));
  assert.deepEqual(selected.json.value[0].x_keeper, { x_label: 'Keeper', x_keeperid: K(20) });
  const selectLess = await listed(shelves('x_keeper'));
  assert.equal(selectLess.status, 200, JSON.stringify(selectLess.json));
  assert.match(selectLess.json['@odata.context'], /#x_shelfs\(x_title,x_keeper\(x_label,x_keeperid\)\)$/);
});

// r10-spare-expand-ab-1797681411644 expand-single-and-collection-top:collection-top (contact.a and contact.b):
// <collection>($select=pqpcf_name;$top=1;$orderby=pqpcf_name) linked <navigation>?$select=pqpcf_name&$top=1&$orderby=pqpcf_name.
test("an expanded collection's nextLink keeps the nested options in the order the request wrote them", async (t) => {
  const call = await shelfSite(t, { ...ENABLED, 'Webapi/x_book/fields': 'x_title' });
  const answer = await call(shelves('x_shelf_books($select=x_title;$top=1;$orderby=x_title)'));
  assert.equal(answer.status, 200, JSON.stringify(answer.json));
  assert.match(
    answer.json.value[0]['x_shelf_books@odata.nextLink'],
    /\/_api\/x_shelfs\(0dec1910-0000-4000-8000-000000000010\)\/x_shelf_books\?\$select=x_title&\$top=1&\$orderby=x_title$/,
  );
});
