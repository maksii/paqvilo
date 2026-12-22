// @test-kind observation: recorded live 2026-12-22, two equal runs: the answer of a portal Web API FetchXML read carries a column the query names only in its order
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPortalSite } from './portal-webapi-site-fixture.mjs';

const G = (n) => `0dec2201-0000-4000-8000-${String(n).padStart(12, '0')}`;
const text = { dataverseType: 'nvarchar', maxLength: 100 };
const initial = () => ({
  mappings: {
    x_order: {
      entitySet: 'x_orders',
      idColumn: 'x_orderid',
      nameColumn: 'x_code',
      fields: { x_code: text, x_rank: { dataverseType: 'int' }, x_secret: text },
      relationships: {},
    },
  },
  tables: {
    x_order: [
      { x_orderid: G(1), x_code: 'O1', x_rank: 2, x_secret: 'a' },
      { x_orderid: G(2), x_code: 'O2', x_rank: 1, x_secret: 'b' },
      { x_orderid: G(3), x_code: 'O3', x_rank: null, x_secret: 'c' },
    ],
  },
  permissions: [{ id: 'read', entity: 'x_order', scope: 'global', roles: ['Member'], operations: ['read'] }],
  settings: { permissionMode: 'enforce' },
  simulator: {
    mode: 'local',
    pageMode: 'local',
    identityScope: 'configured',
    identity: { id: G(99), contactId: G(99), roles: ['Member'] },
    live: {},
    endpoints: [],
  },
});

async function start(t) {
  const settings = { 'Webapi/x_order/enabled': 'true', 'Webapi/x_order/fields': 'x_code,x_rank' };
  const call = await startPortalSite(t, { settings, initial: initial(), name: 'order-column' });
  return (body, head = '') =>
    call(
      `/_api/x_orders?fetchXml=${encodeURIComponent(`<fetch${head}><entity name="x_order">${body}</entity></fetch>`)}`,
    );
}
const CODE = '<attribute name="x_code"/>';
const cells = ({ json }) => json.value.map((row) => [row.x_code, row.x_rank]);

test('a column used only for ordering is part of every row that has a value', async (t) => {
  const read = await start(t);
  const answer = await read(`${CODE}<order attribute="x_rank" descending="true"/>`);
  assert.equal(answer.status, 200);
  assert.deepEqual(cells(answer), [
    ['O1', 2],
    ['O2', 1],
    ['O3', undefined],
  ]);
  assert.deepEqual(
    cells(await read(CODE))
      .flat()
      .filter(Number.isInteger),
    [],
  );
});

// @test-kind security: an order column must not carry a value the site's Web API column list withholds
test('a column that is not listed is refused as an order and never returned', async (t) => {
  const read = await start(t);
  const answer = await read(`${CODE}<order attribute="x_secret"/>`);
  assert.deepEqual([answer.status, answer.json.error.code], [403, '90040101']);
  assert.equal(answer.json.value, undefined);
});

// @test-kind unproven: only the plain query was recorded, its context with a value in the first row (2026-12-22); top and distinct leave the column out, and so does the context without that value, as recorded for a direct Dataverse Web API read
test('top and distinct answer the selected columns only, and the context names the column after the key', async (t) => {
  const read = await start(t);
  const ordered = (direction) => `${CODE}<order attribute="x_rank" descending="${direction}"/>`;
  for (const head of [' top="3"', ' distinct="true"'])
    assert.deepEqual(
      cells(await read(ordered(true), head)).map((row) => row[1]),
      [undefined, undefined, undefined],
      head,
    );
  assert.match((await read(ordered(true))).json['@odata.context'], /\(x_code,x_orderid,x_rank\)$/);
  assert.match((await read(ordered(false))).json['@odata.context'], /\(x_code,x_orderid\)$/);
});
