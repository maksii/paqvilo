// @test-kind observation: recorded live 2026-12-22, two equal runs: the answer of a portal Web API FetchXML read carries a column the query names only in its order
import test, { after, before } from 'node:test';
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
const CODE = '<attribute name="x_code"/>';
const cells = ({ json }) => json.value.map((row) => [row.x_code, row.x_rank]);

test('a column used only for ordering is part of every row that has a value', async () => {
  const read = shared;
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
test('a column that is not listed is refused as an order and never returned', async () => {
  const read = shared;
  const answer = await read(`${CODE}<order attribute="x_secret"/>`);
  assert.deepEqual([answer.status, answer.json.error.code], [403, '90040101']);
  assert.equal(answer.json.value, undefined);
});

// @test-kind observation+unproven: recorded live 2026-12-22, two equal runs: top is dropped and keeps the column, distinct leaves it out, and the context names it when the first row has a value; the context without that value is as recorded for a direct Dataverse Web API read
test('distinct answers the selected columns only, top changes nothing, and the context names the column after the key', async () => {
  const read = shared;
  const ordered = (direction) => `${CODE}<order attribute="x_rank" descending="${direction}"/>`;
  const ranks = async (head) => cells(await read(ordered(true), head)).map((row) => row[1]);
  assert.deepEqual(await ranks(' top="3"'), [2, 1, undefined]);
  assert.deepEqual(await ranks(' distinct="true"'), [undefined, undefined, undefined]);
  assert.match((await read(ordered(true))).json['@odata.context'], /\(x_code,x_orderid,x_rank\)$/);
  assert.match((await read(ordered(false))).json['@odata.context'], /\(x_code,x_orderid\)$/);
});
