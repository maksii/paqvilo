// @test-kind contract: following the paging cookies of a query returns every row once, whatever empty values its order column holds
// Seeded rows can hold '' beside null. Invented table and loopback only.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { APPS, retrieveMultiple, fetchExpression, startSecuredOrganization } from './support/secured-reads.mjs';

const id = (n) => `10000000-0000-4000-8000-00000000000${n}`;
const field = (dataverseType, more = {}) => ({ dataverseType, ...more });
const VALUES = {
  x_text: [field('nvarchar'), 'value'],
  x_memo: [field('memo'), 'value'],
  x_qty: [field('int'), 3],
  x_on: [field('datetime'), '2024-01-01T00:00:00Z'],
  x_ok: [field('boolean'), true],
  x_stage: [field('picklist', { options: [{ value: 1, label: 'New' }] }), 1],
};
// Three nulls, four empty values, two values.
const valueOf = (column, n) => (n < 3 ? null : n < 7 ? '' : VALUES[column][1]);
const NAMES = Array.from({ length: 9 }, (_, n) => `r${n}`);

let harness;
before(async () => {
  harness = await startSecuredOrganization({
    envPrefix: 'PAQ_EMPTY_TEXT_COOKIES',
    apps: { admin: APPS.admin },
    mappings: {
      x_row: {
        logicalName: 'x_row',
        entitySet: 'x_rows',
        idColumn: 'x_rowid',
        nameColumn: 'x_name',
        fields: {
          x_name: field('nvarchar'),
          ...Object.fromEntries(Object.entries(VALUES).map(([name, [definition]]) => [name, definition])),
        },
      },
    },
  });
  await seed();
});
after(() => harness?.close());

const seed = () =>
  harness.store.transact(() => {
    harness.store.state.tables.x_row = NAMES.map((x_name, n) => ({
      x_rowid: id(n),
      x_name,
      ...Object.fromEntries(Object.keys(VALUES).map((column) => [column, valueOf(column, n)])),
    }));
  });

const fetchXml = (column, { page, size, cookie, distinct, descending, second }) => {
  const attributes = [
    `count="${size}" page="${page}"`,
    distinct ? 'distinct="true"' : '',
    cookie
      ? `paging-cookie="${cookie.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')}"`
      : '',
  ].join(' ');
  const orders = [
    `<order attribute="${column}" descending="${Boolean(descending)}"/>`,
    second ? '<order attribute="x_name"/>' : '',
  ];
  return `<fetch ${attributes}><entity name="x_row"><attribute name="x_name"/><attribute name="x_rowid"/><attribute name="${column}"/>${orders.join('')}</entity></fetch>`;
};
async function read(column, options) {
  const response = await fetch(
    `${harness.transport.origin}/api/data/v9.2/x_rows?fetchXml=${encodeURIComponent(fetchXml(column, options))}`,
    {
      headers: {
        authorization: `Bearer ${harness.tokens.admin}`,
        prefer: 'odata.include-annotations="*"',
      },
    },
  );
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  const annotation = body['@Microsoft.Dynamics.CRM.fetchxmlpagingcookie'];
  const encoded = /pagingcookie="([^"]*)"/.exec(annotation ?? '')?.[1];
  return {
    names: body.value.map((row) => row.x_name),
    more: body['@Microsoft.Dynamics.CRM.morerecords'] === true,
    cookie: encoded && decodeURIComponent(decodeURIComponent(encoded)),
  };
}
// The names of every page and the cookies between them; at most twice the pages the rows need.
async function follow(column, options, between = () => {}) {
  const names = [];
  const cookies = [];
  for (let page = 1; page <= 10; page += 1) {
    const answer = await read(column, { ...options, page, cookie: cookies.at(-1) });
    names.push(...answer.names);
    if (!answer.more) break;
    cookies.push(answer.cookie);
    await between(page);
  }
  return { names, cookies };
}

test('paging by a column with nulls and empty values returns every row once', async () => {
  for (const column of Object.keys(VALUES))
    for (const options of [
      {},
      { descending: true },
      { distinct: true },
      { second: true },
      { descending: true, second: true },
    ])
      for (const size of [2, 3, 4]) {
        const { names } = await follow(column, { size, ...options });
        assert.deepEqual([...names].sort(), NAMES, `${column} ${JSON.stringify(options)} size ${size}`);
      }
});

test('a cookie tells an empty text from a null; an empty value of another type stays a null', async () => {
  const bound = (cookies, column) =>
    cookies.map((cookie) => new RegExp(`<${column}(?:name)? (last\\S*)`).exec(cookie)[1]);
  assert.deepEqual(bound((await follow('x_text', { size: 3 })).cookies, 'x_text'), ['lastnull="1"', 'last=""']);
  assert.deepEqual(bound((await follow('x_text', { size: 2 })).cookies, 'x_text'), [
    'lastnull="1"',
    'last=""',
    'last=""',
    'last="value"',
  ]);
  for (const column of ['x_qty', 'x_on', 'x_ok', 'x_stage'])
    assert.deepEqual(
      bound((await follow(column, { size: 3 })).cookies, column),
      ['lastnull="1"', 'lastnull="1"'],
      column,
    );
});

test('paging goes on after the row a cookie names is deleted', async () => {
  const { names } = await follow('x_text', { size: 3, second: true }, (page) =>
    page === 2
      ? harness.store.transact(() => {
          harness.store.state.tables.x_row = harness.store.state.tables.x_row.filter((row) => row.x_name !== 'r5');
        })
      : undefined,
  );
  await seed();
  assert.deepEqual(names, NAMES);
});

test('the Organization service still pages the same rows', async () => {
  const seen = [];
  let cookie;
  for (let page = 1; page <= 10; page += 1) {
    const query = fetchExpression(fetchXml('x_text', { page, size: 2, cookie }));
    const { status, text } = await harness.soap('admin', retrieveMultiple(query));
    assert.equal(status, 200, text.slice(0, 400));
    seen.push(...NAMES.filter((name) => text.includes(`>${name}<`)));
    if (!/<b:MoreRecords>true<\/b:MoreRecords>|<a:MoreRecords>true<\/a:MoreRecords>/.test(text)) break;
    const escaped = /PagingCookie>([^<]*)</.exec(text)[1];
    cookie = escaped.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&amp;', '&');
  }
  assert.deepEqual(seen.sort(), NAMES);
});
