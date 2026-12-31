// @test-kind observation: recorded live 2026-12-22, two equal runs, and hosted session F1 liquid-top-2 and webapi-top-2: Liquid fetchxml and /_api fetchXml drop a valid top, keep count, and return a column named only in the order unless the query is distinct or the order stands in a link
import test, { after, before } from 'node:test';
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
  grouped: [' top="1" aggregate="true"', COUNTED],
  denied: [' aggregate="true"', COUNTED + ORDER, 'x_closed'],
  deniedAlias: [' aggregate="true"', `${COUNTED}<order alias="code"/>`, 'x_closed'],
};
// The attributes of a query, the Web API's answer and Liquid's (a number of rows, or the error), and the paging that Liquid
// sends when the query has its own.
const FAULT = '9004010A An unexpected error occurred while processing the request';
const FORMAT = 'Liquid error: Input string was not in a correct format.';
const PAGING = {
  zero: ['top="0"', 3, 3],
  highest: ['top="5000"', 3, 3],
  negative: ['top="-1"', FAULT, 3],
  over: ['top="5001"', FAULT, 3],
  word: ['top="abc"', FAULT, FORMAT],
  empty: ['top=""', FAULT, FORMAT],
  fraction: ['top="2.5"', FAULT, FORMAT],
  topCount: ['top="1" count="2"', FAULT, 2, 'count="2"'],
  topPage: ['top="1" page="1"', FAULT, 3, 'page="1"'],
  topSecondPage: ['top="1" page="2"', FAULT, 0, 'page="2"'],
  topCountPage: ['top="1" count="2" page="1"', FAULT, 2, 'count="2" page="1"'],
  topTotal: ['top="1" returntotalrecordcount="true"', FAULT, 3],
  countOnly: ['count="2"', 2, 2, 'count="2"'],
  countSecondPage: ['count="2" page="2"', 1, 1, 'count="2" page="2"'],
  countZero: ['count="0"', 3, 3, 'count="0"'],
  countOver: ['count="5001"', 3, 3, 'count="5001"'],
  countWord: ['count="abc"', FAULT, FORMAT],
};
for (const [name, [attributes]] of Object.entries(PAGING)) QUERIES[name] = [` ${attributes}`, NAME + ORDER];
const query = (name) => {
  const [attributes, content, table = 'x_item'] = QUERIES[name];
  return `<fetch${attributes}><entity name="${table}">${content}</entity></fetch>`;
};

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
        // No permission reads it.
        x_closed: {
          entitySet: 'x_closeds',
          idColumn: 'x_closedid',
          nameColumn: 'x_name',
          fields: { x_name: text, x_code: text },
          relationships: {},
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

// The tests that start no site of their own only read, as one signed-in visitor: they share this site, which is
// started for the file and closed after it.
const closers = [];
let shared;
before(async () => {
  shared = await start({ after: (close) => closers.push(close) });
});
after(async () => {
  for (const close of closers) await close();
});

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

test('Liquid and the Web API answer every row of a query with top and the column it orders by', async () => {
  const { liquid, sent, api } = shared;
  for (const [name, rows] of Object.entries(EXPECTED)) {
    assert.deepEqual(liquid(name), rows, `Liquid ${name}`);
    const { status, json } = await api(name);
    assert.equal(status, 200, name);
    assert.deepEqual(json.value.map(cells), rows, `Web API ${name}`);
    assert.doesNotMatch(sent(name), /top=/, name);
  }
});

// @test-kind observation: recorded live 2026-12-23, two equal runs: Liquid ignores every whole number in top and fails on another text, the Web API refuses each top that Dataverse refuses, and count, page and count="0" apply on both
test('each value of top and count answers as recorded in Liquid and on the Web API', async () => {
  const { liquid, sent, failed, api } = shared;
  const rows = ['N2:A::', 'N1:B::', 'N3:C::'];
  for (const [name, [attributes, webApi, template, paging = 'count="5000" page="1"']] of Object.entries(PAGING)) {
    const skipped = attributes.includes('page="2"') ? 2 : 0;
    const page = (count) => rows.slice(skipped, skipped + count);
    const { status, json } = await api(name);
    if (webApi === FAULT)
      assert.equal(`${status} ${json.error.code} ${json.error.message}`, `500 ${FAULT}`, attributes);
    else assert.deepEqual(json.value.map(cells), page(webApi), `Web API ${attributes}`);
    if (template === FORMAT) {
      assert.equal(failed(name), FORMAT, attributes);
      assert.equal(sent(name), '', attributes);
    } else {
      assert.deepEqual(liquid(name), page(template), `Liquid ${attributes}`);
      const tag = sent(name).replaceAll('&quot;', '"');
      assert.ok(tag.startsWith(`&lt;fetch mapping="logical" ${paging}`), `${attributes}: ${tag}`);
      assert.doesNotMatch(tag, /top=/);
    }
  }
});

// @test-kind observation: recorded live 2026-12-23, two equal runs: a grouping without an order returns every group, sorted by its value, in Liquid and on the Web API
test('groups without an order come back sorted by their value', async () => {
  const { liquid, api } = shared;
  const groups = ['::A:1', '::B:1', '::C:1'];
  assert.deepEqual(liquid('grouped'), groups);
  assert.deepEqual((await api('grouped')).json.value.map(cells), groups);
});

test('an aggregate that orders by a column fails', async () => {
  const { failed, api } = shared;
  assert.match(failed('attribute'), /^Liquid error: /);
  const { status, json } = await api('attribute');
  assert.deepEqual([status, json.error.code], [500, '9004010A']);
});

// @test-kind observation: recorded live 2026-12-23, two runs: Liquid reads the permission on the table before the order that names a column
test('an aggregate over a table that the visitor may not read is empty, whatever its order names', async () => {
  const { failed, liquid } = shared;
  assert.equal(failed('denied'), '');
  for (const name of ['denied', 'deniedAlias']) assert.deepEqual(liquid(name), [], name);
});
