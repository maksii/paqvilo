// @test-kind observation: online-behaviour-parity list-bh-notelinks (2026-12-25, two runs, a visitor's user named by MSCRMCallerID): a many-to-many link asks Append and Append To on both tables, from either side, also when it is removed
// Tables, people and roles are invented; loopback only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchSdkCall } from '../lib/plugin-clr.mjs';
import { startOrderPeople } from './support/order-access.mjs';

const ITEM = 'aaaaaaaa-0000-4000-8000-000000000001';
const NAVIGATION = 'x_order_item';
const side = (entity, from, to) => ({
  schemaName: NAVIGATION,
  type: 'many-to-many',
  entity,
  from,
  to,
  many: true,
  intersect: { entity: NAVIGATION, from, to },
});
const item = {
  logicalName: 'x_item',
  entitySet: 'x_items',
  idColumn: 'x_itemid',
  nameColumn: 'x_name',
  ownership: 'UserOwned',
  dataverseMetadata: { schemaName: 'x_item' },
  fields: { x_name: { dataverseType: 'nvarchar' }, ownerid: { dataverseType: 'owner' } },
  relationships: { [NAVIGATION]: side('x_order', 'x_itemid', 'x_orderid') },
};
const pair = {
  logicalName: NAVIGATION,
  entitySet: 'x_order_itemset',
  idColumn: 'x_order_itemid',
  intersect: true,
  fields: { x_orderid: { dataverseType: 'uniqueidentifier' }, x_itemid: { dataverseType: 'uniqueidentifier' } },
  relationships: {},
};
const RIGHTS = ['x_order', 'x_item'].flatMap((table) => ['Append', 'AppendTo'].map((right) => `prv${right}${table}`));

async function setUp(t, withheld, more = {}) {
  const org = await startOrderPeople(['admin', 'member'], {
    mappings: { x_item: item, [NAVIGATION]: { ...pair, ...more } },
  });
  t.after(() => org.close());
  await org.store.transact(() => {
    org.store.state.mappings.x_order.relationships = {
      ...org.store.state.mappings.x_order.relationships,
      [NAVIGATION]: side('x_item', 'x_orderid', 'x_itemid'),
    };
    org.store.state.tables[NAVIGATION] = [];
  });
  const extra = [...RIGHTS.filter((right) => right !== withheld), 'prvReadx_item'];
  await org.assign('member', await org.role('Linker', 'Global', { rights: ['Read'], extra, extraDepth: 'Global' }));
  const order = await org.order('o', `systemusers(${org.uid.admin})`);
  await org.must('POST', 'x_items', { x_itemid: ITEM, x_name: 'i' });
  const links = () => org.store.tableRows(NAVIGATION).length;
  const reset = (on) =>
    org.store.transact(() => {
      org.store.state.tables[NAVIGATION] = on ? [{ x_order_itemid: ITEM, x_orderid: order, x_itemid: ITEM }] : [];
    });
  // The service of a plug-in that runs as the member.
  const plugin = (method, [table, id], [other, otherId]) => {
    const related = [{ $type: 'EntityReference', logicalName: other, id: otherId, name: null }];
    const args = [
      table,
      id,
      { $type: 'Relationship', schemaName: NAVIGATION, primaryEntityRole: null },
      { $type: 'EntityReferenceCollection', values: related },
    ];
    const profile = { userId: org.uid.member, evidence: 'Invented run-as step', grants: [] };
    const message = { method, userId: org.uid.member, arguments: args };
    try {
      org.store.withOperationContext(() => dispatchSdkCall({ store: org.store, profile, message }));
      return { status: 204 };
    } catch (error) {
      return { status: error.status, body: { error: { code: error.details?.innerCode, message: error.message } } };
    }
  };
  return { ...org, order, links, reset, plugin };
}

for (const withheld of [null, ...RIGHTS])
  test(`a many-to-many link of a user ${withheld ? `without ${withheld} is refused` : 'with the four rights is made'}`, async (t) => {
    const org = await setUp(t, withheld);
    const ends = [
      ['x_order', org.order, `x_orders(${org.order})`],
      ['x_item', ITEM, `x_items(${ITEM})`],
    ];
    const check = (answer, what) => {
      assert.equal(answer.status, withheld ? 403 : 204, `${what}: ${JSON.stringify(answer.body)}`);
      if (!withheld) return;
      assert.equal(answer.body.error.code, '0x80040220', what);
      assert.ok(answer.body.error.message.includes(`is missing ${withheld} privilege`), answer.body.error.message);
    };
    for (const [from, to] of [ends, ends.toReversed()]) {
      const route = `${from[2]}/${NAVIGATION}`;
      const reference = { '@odata.id': `${org.api.origin}/api/data/v9.2/${to[2]}` };
      for (const [way, add, remove] of [
        [
          'Web API',
          () => org.call('member', 'POST', `${route}/$ref`, reference, { prefer: '' }),
          () => org.call('member', 'DELETE', `${route}(${to[1]})/$ref`, undefined, { prefer: '' }),
        ],
        ['plug-in', () => org.plugin('Associate', from, to), () => org.plugin('Disassociate', from, to)],
      ]) {
        await org.reset(false);
        check(await add(), `${way} from ${from[0]}`);
        assert.equal(org.links(), withheld ? 0 : 1, `${way} from ${from[0]}`);
        await org.reset(true);
        check(await remove(), `${way} from ${from[0]}, removed`);
        assert.equal(org.links(), withheld ? 1 : 0, `${way} from ${from[0]}, removed`);
      }
    }
  });

// @test-kind contract: a table that a project marks as an intersect but gives an owner keeps its privileges and its rows
test('a mapped intersect table with an owner stays readable', async (t) => {
  const org = await setUp(t, null, {
    ownership: 'UserOwned',
    fields: { ...pair.fields, ownerid: { dataverseType: 'owner' } },
  });
  await org.store.transact(() => {
    org.store.state.tables[NAVIGATION] = [
      {
        x_order_itemid: ITEM,
        x_orderid: org.order,
        x_itemid: ITEM,
        ownerid: { id: org.uid.admin, logical_name: 'systemuser' },
      },
    ];
  });
  const { status, body } = await org.call('admin', 'GET', 'x_order_itemset');
  assert.deepEqual([status, body.value?.length], [200, 1], JSON.stringify(body));
});

// @test-kind contract: a plug-in that creates a row of a many-to-many table itself gets the answer of the Web API, whatever its user may do
test('a plug-in cannot write the rows of a many-to-many table directly', async (t) => {
  const org = await setUp(t, null);
  await org.reset(true);
  const values = {
    $type: 'Entity',
    logicalName: NAVIGATION,
    id: null,
    attributes: { x_orderid: org.order, x_itemid: ITEM },
  };
  const system = org.store.tableRows('systemuser').find((row) => row.fullname === 'SYSTEM').systemuserid;
  for (const [user, userId] of [...['admin', 'member'].map((name) => [name, org.uid[name]]), ['SYSTEM', system]])
    for (const [method, args] of [
      ['Create', [values]],
      ['Delete', [NAVIGATION, ITEM]],
    ]) {
      const profile = { userId, evidence: 'Invented run-as step', grants: [] };
      const message = { method, userId, arguments: args };
      const call = () => org.store.withOperationContext(() => dispatchSdkCall({ store: org.store, profile, message }));
      assert.throws(call, (error) => {
        assert.deepEqual(
          [error.status, error.details?.innerCode],
          [400, '0x80040800'],
          `${user} ${method}: ${error.message}`,
        );
        assert.ok(
          error.message.startsWith(`The '${method}' method does not support entities of type '${NAVIGATION}'.`),
        );
        return true;
      });
      assert.equal(org.links(), 1);
    }
});
