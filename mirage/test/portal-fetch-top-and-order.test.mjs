// @test-kind observation: recorded live 2026-12-22, two equal runs, and hosted session F1 liquid-top-2 and webapi-top-2: Liquid fetchxml and /_api fetchXml drop a valid top, keep count, and return a column named only in the order unless the query is distinct or the order stands in a link
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPortalSite } from './portal-webapi-site-fixture.mjs';

const G = (n) => `0dec2202-0000-4000-8000-${String(n).padStart(12, '0')}`;
const text = { dataverseType: 'nvarchar', maxLength: 100 };
const NAME = '<attribute name="x_name"/>';
const ORDER = '<order attribute="x_code"/>';
const LINK =
  '<link-entity name="x_group" from="x_groupid" to="x_groupref" alias="g"><order attribute="x_rank" descending="true"/></link-entity>';
const COUNTED =
  '<attribute name="x_code" alias="code" groupby="true"/><attribute name="x_name" alias="n" aggregate="count"/>';
const QUERIES = {
  plain: ['', NAME + ORDER],
  top: [' top="1"', NAME + ORDER],
  selected: [' top="1"', `${NAME}<order attribute="x_name"/>`],
  distinct: [' top="1" distinct="true"', NAME + ORDER],
  count: [' count="2" page="1"', NAME + ORDER],
  link: ['', NAME + LINK],
  alias: [' aggregate="true"', `${COUNTED}<order alias="code"/>`],
  attribute: [' aggregate="true"', COUNTED + ORDER],
};
const query = (name) => `<fetch${QUERIES[name][0]}><entity name="x_item">${QUERIES[name][1]}</entity></fetch>`;

const page = Object.keys(QUERIES)
  .map(
    (name) =>
      `<p id="${name}">{% fetchxml ${name}_q %}${query(name)}{% endfetchxml %}{% for row in ${name}_q.results.entities %}` +
      '{{ row.x_name }}:{{ row.x_code }}:{{ row.code }}:{{ row.n }};{% endfor %}</p>' +
      `<i id="${name}">{{ ${name}_q.xml | escape }}</i>`,
  )
  .join('\n');

async function start(t) {
  const call = await startPortalSite(t, {
    name: 'top-and-order',
    settings: {
      'Webapi/x_item/enabled': 'true',
      'Webapi/x_item/fields': 'x_itemid,x_name,x_code,x_groupref',
      'Webapi/x_group/enabled': 'true',
      'Webapi/x_group/fields': 'x_groupid,x_rank',
    },
    files: {
      'Home.webpage.yml':
        'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: page',
      'Page.pagetemplate.yml': 'adx_pagetemplateid: page\nadx_webtemplateid: web\nadx_usewebsiteheaderandfooter: false',
      'Web.webtemplate.yml': 'adx_webtemplateid: web\nadx_name: Web',
      'Web.webtemplate.source.html': page,
    },
    initial: {
      mappings: {
        x_item: {
          entitySet: 'x_items',
          idColumn: 'x_itemid',
          nameColumn: 'x_name',
          fields: { x_name: text, x_code: text, x_groupref: { dataverseType: 'lookup', targets: ['x_group'] } },
          relationships: { x_groupref: { entity: 'x_group', from: 'x_groupref', to: 'x_groupid', many: false } },
        },
        x_group: {
          entitySet: 'x_groups',
          idColumn: 'x_groupid',
          nameColumn: 'x_name',
          fields: { x_name: text, x_rank: { dataverseType: 'int' } },
          relationships: {},
        },
      },
      tables: {
        x_item: [
          ['N1', 'B', 11],
          ['N2', 'A', 12],
          ['N3', 'C', 13],
        ].map(([x_name, x_code, group], index) => ({
          x_itemid: G(index + 1),
          x_name,
          x_code,
          x_groupref: { id: G(group), logical_name: 'x_group' },
        })),
        x_group: [11, 12, 13].map((n) => ({ x_groupid: G(n), x_name: `G${n}`, x_rank: n })),
      },
      permissions: ['x_item', 'x_group'].map((entity) => ({
        id: entity,
        entity,
        scope: 'global',
        roles: ['Member'],
        operations: ['read'],
      })),
      settings: { permissionMode: 'enforce' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        identityScope: 'configured',
        identity: { id: G(99), contactId: G(99), roles: ['Member'] },
        live: {},
        endpoints: [],
      },
    },
  });
  const html = await (await fetch(`${call.url}/`)).text();
  const section = (tag, name) => html.split(`<${tag} id="${name}">`)[1].split(`</${tag}>`)[0];
  return {
    liquid: (name) => section('p', name).split(';').filter(Boolean),
    sent: (name) => section('i', name).split('\n')[0].trim(),
    failed: (name) => section('p', name),
    api: (name) => call(`/_api/x_items?fetchXml=${encodeURIComponent(query(name))}`),
  };
}

const EXPECTED = {
  plain: ['N2:A::', 'N1:B::', 'N3:C::'],
  top: ['N2:A::', 'N1:B::', 'N3:C::'],
  selected: ['N1:::', 'N2:::', 'N3:::'],
  distinct: ['N2:::', 'N1:::', 'N3:::'],
  count: ['N2:A::', 'N1:B::'],
  link: ['N3:::', 'N2:::', 'N1:::'],
  alias: ['::A:1', '::B:1', '::C:1'],
};
const cells = (row) => [row.x_name, row.x_code, row.code, row.n].map((value) => value ?? '').join(':');

test('Liquid and the Web API answer every row of a query with top and the column it orders by', async (t) => {
  const { liquid, sent, api } = await start(t);
  for (const [name, rows] of Object.entries(EXPECTED)) {
    assert.deepEqual(liquid(name), rows, `Liquid ${name}`);
    const { status, json } = await api(name);
    assert.equal(status, 200, name);
    assert.deepEqual(json.value.map(cells), rows, `Web API ${name}`);
    assert.doesNotMatch(sent(name), /top=/, name);
  }
});

test('an aggregate that orders by a column fails', async (t) => {
  const { failed, api } = await start(t);
  assert.match(failed('attribute'), /^Liquid error: /);
  const { status, json } = await api('attribute');
  assert.deepEqual([status, json.error.code], [500, '9004010A']);
});
