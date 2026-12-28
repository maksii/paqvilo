// @test-kind observation: dec17-portal recordings of the spare trial site (spare-more runs a and b, and the configuration cases enabled-false-and-denied, perm-item-no-write-delete, item-probe-lookup and probe-fields-more, runs a and b) in paqvilo-developer webapi-contract-parity; invented schema and data, not a replay case
// Portal Web API (/_api) answers that the dec17 spare recordings showed in both runs, on an invented table set.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const G = (n) => `0dec1700-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OBSERVED = {
  webApiReadResponse: 'jsonnet-indented',
  webApiFileDownload: 'portal-range',
  portalFetchXmlAuthoring: 'portal-classic',
  webApiMutationPermissionText: 'table',
  evidence: 'Invented fixture for the dec17-portal spare observations',
};
const SETTINGS = {
  'Webapi/x_widget/enabled': 'true',
  'Webapi/x_widget/fields': 'x_name,x_rank',
  'Webapi/x_secret/enabled': 'true',
  'Webapi/x_owner/enabled': 'true',
  'Webapi/x_owner/fields': 'x_title',
};
const ALL = ['read', 'create', 'update', 'delete', 'append', 'appendTo'];
const state = (operations = ALL) => ({
  mappings: {
    x_widget: {
      entitySet: 'x_widgets',
      idColumn: 'x_widgetid',
      nameColumn: 'x_name',
      fields: {
        x_name: { dataverseType: 'nvarchar', maxLength: 100 },
        x_rank: { dataverseType: 'int' },
        x_owner: { dataverseType: 'lookup', targets: ['x_owner'] },
        x_doc: { dataverseType: 'file' },
        x_secretref: { dataverseType: 'lookup', targets: ['x_secret'] },
        x_hiddenref: { dataverseType: 'lookup', targets: ['x_hidden'] },
      },
      relationships: {
        x_owner: { entity: 'x_owner', from: 'x_owner', to: 'x_ownerid', many: false },
        x_secretref: { entity: 'x_secret', from: 'x_secretref', to: 'x_secretid', many: false },
        x_hiddenref: { entity: 'x_hidden', from: 'x_hiddenref', to: 'x_hiddenid', many: false },
      },
    },
    x_owner: {
      entitySet: 'x_owners',
      idColumn: 'x_ownerid',
      nameColumn: 'x_title',
      fields: { x_title: { dataverseType: 'nvarchar', maxLength: 100 } },
    },
    x_hidden: {
      entitySet: 'x_hiddens',
      idColumn: 'x_hiddenid',
      nameColumn: 'x_title',
      fields: { x_title: { dataverseType: 'nvarchar', maxLength: 100 } },
    },
    x_secret: {
      entitySet: 'x_secrets',
      idColumn: 'x_secretid',
      nameColumn: 'x_label',
      fields: { x_label: { dataverseType: 'nvarchar', maxLength: 100 } },
    },
  },
  tables: {
    x_widget: [
      { x_widgetid: G(1), x_name: 'W1', x_rank: 1 },
      { x_widgetid: G(2), x_name: 'W2', x_rank: 2 },
      { x_widgetid: G(3), x_name: 'W3', x_rank: null },
    ],
    x_owner: [{ x_ownerid: G(11), x_title: 'Owner' }],
    x_secret: [{ x_secretid: G(21), x_label: 'Secret' }],
  },
  permissions: [
    { id: 'widgets', entity: 'x_widget', scope: 'global', roles: ['Reader'], operations },
    { id: 'owners', entity: 'x_owner', scope: 'global', roles: ['Reader'], operations: ['read'] },
    // The recorded site granted read on the expanded table (contact); without the grant the refusal names the grant
    // instead (scope-item-contact-parent-ab-1797636566155 contactread.a/b, webapi-unenabled-link-precedence.test.mjs).
    { id: 'hiddens', entity: 'x_hidden', scope: 'global', roles: ['Reader'], operations: ['read'] },
  ],
  settings: { permissionMode: 'enforce' },
  simulator: {
    mode: 'local',
    pageMode: 'local',
    identityScope: 'configured',
    identity: { id: G(99), roles: ['Reader'] },
    live: {},
    endpoints: [],
  },
});
const settingsYaml = (settings) =>
  Object.entries(settings)
    .map(([name, value]) => `- adx_name: ${name}\n  adx_value: '${value}'`)
    .join('\n');

function parseJson(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

async function start(t, { operations } = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-dec17-portal-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, 'website.yml'), 'adx_websiteid: site\nadx_name: dec17 portal\n');
  await fs.writeFile(path.join(directory, 'sitesetting.yml'), settingsYaml(SETTINGS));
  const app = await createSimulator({
    sourceDir: directory,
    initial: state(operations),
    watch: false,
    observed: OBSERVED,
  });
  ownedFixture(t).add(() => app.close());
  const call = async (route, { method = 'GET', body, raw, headers = {} } = {}) => {
    const response = await fetch(app.url + route, {
      method,
      headers: {
        __RequestVerificationToken: app.csrf,
        ...(body === undefined && raw === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(raw === undefined ? {} : { body: raw }),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, text, json: parseJson(text), headers: response.headers };
  };
  const rows = (table) => app.store.snapshot().tables[table];
  return { app, call, rows };
}
const code = (answer) => [answer.status, answer.json?.error?.code, answer.json?.error?.cdscode];

test('an empty object and a one-object array create a row; unreadable JSON and a value-less PUT are payload errors', async (t) => {
  const { call, rows } = await start(t);
  const before = rows('x_widget').length;
  assert.equal((await call('/_api/x_widgets', { method: 'POST', body: {} })).status, 204);
  assert.equal((await call('/_api/x_widgets', { method: 'POST', body: [{ x_name: 'From array' }] })).status, 204);
  assert.equal(rows('x_widget').length, before + 2);
  assert.ok(rows('x_widget').some((row) => row.x_name === 'From array'));
  assert.deepEqual(code(await call('/_api/x_widgets', { method: 'POST', raw: '{"x_name": "cut",' })), [
    400,
    '9004010D',
    '0x80048d19',
  ]);
  assert.deepEqual(code(await call(`/_api/x_widgets(${G(1)})/x_name`, { method: 'PUT', body: {} })), [
    400,
    '9004010D',
    '0x80048d19',
  ]);
  assert.equal(rows('x_widget').length, before + 2);
});

test('route shapes: an integer key, OPTIONS, an unbound operation as a set and a function bound to a collection', async (t) => {
  const { call } = await start(t);
  assert.deepEqual(code(await call('/_api/x_widgets(12345)?$select=x_name')).slice(0, 2), [400, '9004010A']);
  const options = await call('/_api/x_widgets', { method: 'OPTIONS' });
  assert.deepEqual([options.status, options.text], [406, '']);
  const operation = await call('/_api/RetrieveTotalRecordCount', { method: 'POST', body: {} });
  assert.deepEqual(code(operation).slice(0, 2), [404, '9004010C']);
  assert.match(operation.json.error.message, /RetrieveTotalRecordCount/);
  assert.deepEqual(code(await call('/_api/x_widgets/Microsoft.Dynamics.CRM.WhoAmI()')).slice(0, 2), [400, '9004010A']);
});

test('reads: a garbage skiptoken, an ordered column outside $select and a filtered aggregate', async (t) => {
  const { call } = await start(t);
  assert.deepEqual(code(await call('/_api/x_widgets?$select=x_name&$orderby=x_name&$skiptoken=garbage')), [
    400,
    '9004010D',
    '0x80040201',
  ]);
  const ordered = await call('/_api/x_widgets?$select=x_name&$orderby=x_rank desc');
  assert.equal(ordered.status, 200, ordered.text);
  assert.match(ordered.json['@odata.context'], /#x_widgets\(x_name\)$/);
  assert.deepEqual(
    ordered.json.value.map((row) => [row.x_name, row.x_rank]),
    [
      ['W2', 2],
      ['W1', 1],
      ['W3', null],
    ],
  );
  const aggregate = await call(
    `/_api/x_widgets?$apply=${encodeURIComponent("filter(startswith(x_name,'W'))/aggregate(x_rank with sum as total)")}`,
  );
  assert.equal(aggregate.status, 200, aggregate.text);
  assert.deepEqual(aggregate.json.value, [{}, {}, {}]);
  assert.match(aggregate.json['@odata.context'], /#x_widgets\(x_name,x_rank\)$/);
});

test('an unlisted lookup may be expanded and filtered through; its DELETE $ref answers 204 while it is empty', async (t) => {
  const { call } = await start(t);
  const expanded = await call(`/_api/x_widgets(${G(1)})?$select=x_name&$expand=x_owner($select=x_title)`);
  assert.equal(expanded.status, 200, expanded.text);
  assert.equal(expanded.json.x_owner, null);
  const filtered = await call(`/_api/x_widgets?$select=x_name&$filter=${encodeURIComponent("x_owner/x_title eq 'x'")}`);
  assert.equal(filtered.status, 200, filtered.text);
  assert.equal((await call(`/_api/x_widgets(${G(1)})/x_owner/$ref`, { method: 'DELETE' })).status, 204);
  // A bind in another case of the unlisted lookup is "not enabled", not a malformed payload.
  const wrongCase = await call(`/_api/x_widgets(${G(1)})`, {
    method: 'PATCH',
    body: { 'X_Owner@odata.bind': `/x_owners(${G(11)})` },
  });
  assert.deepEqual(code(wrongCase).slice(0, 2), [403, '90040101']);
  assert.match(wrongCase.json.error.message, /Attribute X_Owner in table x_widget/);
});

test('portal FetchXML: link permissions first, unreadable queries, the authoring conversion and the grouped order', async (t) => {
  const { call } = await start(t);
  const fetch = (xml) => call(`/_api/x_widgets?fetchXml=${encodeURIComponent(xml)}`);
  const linked = await fetch(
    '<fetch><entity name="x_widget"><attribute name="x_name"/><link-entity name="x_secret" from="x_secretid" to="x_secretref"><attribute name="x_label"/></link-entity></entity></fetch>',
  );
  assert.deepEqual(code(linked).slice(0, 2), [403, '90040120']);
  assert.match(linked.json.error.message, /read the x_secret table/);
  const malformed = await fetch('<fetch><entity name="x_widget"><attribute name="x_name"></entity></fetch>');
  assert.deepEqual(code(malformed).slice(0, 2), [500, '9004010A']);
  const mismatch = await fetch('<fetch><entity name="x_owner"><attribute name="x_title"/></entity></fetch>');
  assert.deepEqual(code(mismatch), [400, '9004010D', '0x80060888']);
  const top = await fetch('<fetch top="1"><entity name="x_widget"><attribute name="x_name"/></entity></fetch>');
  assert.equal(top.json.value.length, 3, 'the authoring conversion drops a valid top');
  const paged = await fetch(
    '<fetch count="2" page="1"><entity name="x_widget"><attribute name="x_name"/><order attribute="x_name"/></entity></fetch>',
  );
  // The cookie comes first, then morerecords (spare-more fetchxml-paging-cookie page1, runs a and b).
  assert.ok(paged.json['@Microsoft.Dynamics.CRM.fetchxmlpagingcookie']);
  assert.equal(paged.json['@Microsoft.Dynamics.CRM.morerecords'], true);
  const keys = Object.keys(paged.json);
  assert.ok(
    keys.indexOf('@Microsoft.Dynamics.CRM.fetchxmlpagingcookie') < keys.indexOf('@Microsoft.Dynamics.CRM.morerecords'),
    keys.join(','),
  );
  const grouped = await fetch(
    '<fetch aggregate="true"><entity name="x_widget"><attribute name="x_rank" alias="total" aggregate="sum"/><attribute name="x_rank" alias="rank" groupby="true"/></entity></fetch>',
  );
  assert.equal(grouped.status, 200, grouped.text);
  assert.deepEqual(
    grouped.json.value.map((row) => row.rank ?? null),
    [null, 1, 2],
  );
});

test('permissions: a table without listed columns, and a DELETE that clears a property', async (t) => {
  const { call } = await start(t, { operations: ['read'] });
  const secret = await call('/_api/x_secrets?$select=x_label');
  assert.deepEqual(code(secret).slice(0, 2), [403, '90040120']);
  const cleared = await call(`/_api/x_widgets(${G(1)})/x_rank`, { method: 'DELETE' });
  assert.deepEqual(code(cleared).slice(0, 2), [403, '90040104']);
  assert.equal(cleared.json.error.message, 'You don’t have permission to delete x_widget table.');
});

test('file columns: an unlisted file is named by $select, deleted while empty and its unparseable Range refused first', async (t) => {
  const { call } = await start(t);
  const selected = await call(`/_api/x_widgets(${G(1)})?$select=x_name,x_doc`);
  assert.deepEqual(code(selected).slice(0, 2), [403, '90040101']);
  assert.match(selected.json.error.message, /Attribute x_doc in table x_widget/);
  assert.equal((await call(`/_api/x_widgets(${G(1)})/x_doc`, { method: 'DELETE' })).status, 204);
  const range = await call(`/_api/x_widgets(${G(1)})/x_doc/$value`, { headers: { Range: 'bytes=abc' } });
  assert.equal(range.status, 400);
  assert.match(range.text, /Bad Request - Invalid Header/);
});

test('a keyed EntityDefinitions read without the host header is not found whatever its $select', async (t) => {
  const { call } = await start(t);
  const read = await call("/_api/EntityDefinitions(LogicalName='x_widget')?$select=LogicalName,EntitySetName");
  assert.deepEqual(code(read).slice(0, 2), [404, '9004010C']);
  assert.equal(read.json.error.message, 'Resource not found for the segment EntityMetadata.');
});

// @test-kind observation: dec17-portal scope-item-contact-parent expand-related-read-denied:expand-contact, every phase of runs a and b: $expand=<lookup to a table not enabled for the Web API>($select=fullname) answered 403 "Attribute fullname in table contact is not enabled for Web Api."
test('an expansion into a table not enabled for the Web API names its first selected column', async (t) => {
  const { call } = await start(t);
  const expanded = await call(`/_api/x_widgets(${G(1)})?$select=x_name&$expand=x_hiddenref($select=x_title)`);
  assert.deepEqual(code(expanded).slice(0, 2), [403, '90040101']);
  assert.equal(expanded.json.error.message, 'Attribute x_title in table x_hidden is not enabled for Web Api.');
  assert.deepEqual(code(await call('/_api/x_hiddens?$select=x_title')).slice(0, 2), [404, '9004010C']);
});
