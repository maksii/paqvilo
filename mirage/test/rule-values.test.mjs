// @test-kind contract: the values of a declarative rule (`values`, mirage/docs/data-packs.md) belong to one evaluation and are stored nowhere; tables and rules are invented
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState, validatePlugin } from '../lib/data.mjs';
import { fieldIndexFromMappings, schemaViolations } from '../lib/schema-validation.mjs';
import { registerExpressionOperators } from '../lib/extensions.mjs';

const table = (name, fields) => ({
  logicalName: name,
  entitySet: `${name}s`,
  idColumn: `${name}id`,
  nameColumn: 'x_name',
  schemaComplete: true,
  fields: { x_name: { dataverseType: 'nvarchar' }, ...fields },
});
const RULE = {
  id: 'request-lines',
  entity: 'x_request',
  operations: ['create'],
  values: {
    products: { op: 'findMany', args: ['x_product'], match: { x_group: '$record.x_group' } },
    count: { op: 'length', args: ['$values.products'] },
  },
  set: { x_linecount: '$values.count' },
  secondary: [
    {
      foreach: '$values.products',
      entity: 'x_line',
      operation: 'create',
      set: { x_name: { op: 'concat', args: ['$item.x_name', ' of ', '$values.count'] } },
    },
  ],
};

async function store(plugins, evaluations = []) {
  const initial = emptyState();
  initial.mappings = {
    x_request: table('x_request', {
      x_group: { dataverseType: 'nvarchar' },
      x_linecount: { dataverseType: 'int' },
      x_seen: { dataverseType: 'nvarchar' },
    }),
    x_product: table('x_product', { x_group: { dataverseType: 'nvarchar' } }),
    x_line: table('x_line', {}),
  };
  initial.tables = {
    x_request: [],
    x_line: [],
    x_product: [
      { x_productid: 'p1', x_name: 'Bolt', x_group: 'metal' },
      { x_productid: 'p2', x_name: 'Nut', x_group: 'metal' },
      { x_productid: 'p3', x_name: 'Plank', x_group: 'wood' },
    ],
  };
  initial.plugins = plugins;
  const created = new DataStore({ state: initial });
  created.onRuleEvaluated = (evaluation) => evaluations.push(evaluation);
  await created.init();
  return created;
}
const ADMIN = { admin: true };

test('a value is worked out once and read by set, foreach and a later value, and is stored nowhere', async () => {
  const evaluations = [];
  const data = await store([RULE], evaluations);
  const row = await data.create('x_request', { x_name: 'First', x_group: 'metal' }, ADMIN);
  assert.equal(row.x_linecount, 2);
  assert.deepEqual(data.state.tables.x_line.map((line) => line.x_name).sort(), ['Bolt of 2', 'Nut of 2']);
  const saved = JSON.stringify(data.state.tables);
  for (const name of ['values', 'products', 'count":']) assert.ok(!saved.includes(`"${name}`), name);
  // The dates that every create stamps are not declared by the invented table.
  const unknown = schemaViolations(data.state.tables, fieldIndexFromMappings(data.state.mappings));
  assert.deepEqual([...new Set(unknown.map(({ column }) => column))], ['createdon', 'modifiedon']);
  assert.deepEqual(
    evaluations.map((item) => item.changes),
    [['x_linecount']],
  );
});

test('no other rule and no later write reads the values of a rule', async () => {
  const reader = {
    id: 'reader',
    entity: 'x_request',
    operations: ['create'],
    set: { x_seen: { op: 'coalesce', args: ['$values.count', 'nothing'] } },
  };
  const data = await store([RULE, reader]);
  for (const group of ['metal', 'wood']) {
    const row = await data.create('x_request', { x_name: group, x_group: group }, ADMIN);
    assert.deepEqual([row.x_linecount, row.x_seen], [group === 'metal' ? 2 : 1, 'nothing']);
  }
});

test('an operator of a pack finds the values in its context', async () => {
  registerExpressionOperators('x-pack', { ruleValueNames: ({ context }) => Object.keys(context.values).join() });
  const data = await store([{ ...RULE, secondary: [], set: { x_seen: { op: 'ruleValueNames' } } }]);
  assert.equal((await data.create('x_request', { x_name: 'First', x_group: 'wood' }, ADMIN)).x_seen, 'products,count');
});

test('an invalid name or expression is refused with the rule', () => {
  const rule = (values) => () => validatePlugin({ ...RULE, values });
  assert.throws(rule([]), /values must map names to expressions/);
  assert.throws(rule({ 'a.b': 1 }), /Invalid plugin path segment a\.b/);
  assert.throws(rule({ constructor: 1 }), /Invalid plugin path segment constructor/);
  assert.throws(rule({ total: { op: 'nothing' } }), /Unsupported plugin expression nothing/);
});
