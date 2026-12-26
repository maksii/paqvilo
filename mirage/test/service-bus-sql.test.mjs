// @test-kind compatibility: SQL filters and actions of Service Bus rules, https://learn.microsoft.com/azure/service-bus-messaging/service-bus-messaging-sql-filter and .../service-bus-messaging-sql-rule-action
import test from 'node:test';
import assert from 'node:assert/strict';
import { sqlAction, sqlFilter } from '../lib/service-bus-sql.mjs';

const properties = {
  color: 'blue',
  quantity: 10n,
  price: 2.5,
  paid: true,
  when: new Date(0),
  code: 'AB%1',
  'odd name': 1n,
  'x]y': 2n,
};
const view = {
  has: (name) => Object.hasOwn(properties, name),
  user: (name) => properties[name],
  system: (name) => (name.toLowerCase() === 'label' ? 'order' : undefined),
};

test('conditions follow three-valued logic: only true selects a message', () => {
  const cases = {
    '1=1': true,
    "color = 'blue' AND quantity = 10": true,
    "color = 'red' OR sys.Label = 'order'": true,
    'NOT paid': false,
    'paid = TRUE': true,
    'quantity = 10.0 AND price != 2 AND paid <> FALSE': true,
    'missing = 1': false,
    'NOT (missing = 1)': false,
    'missing = 1 OR paid': true,
    'missing <> 1 AND paid': false,
    'missing IS NULL AND color IS NOT NULL': true,
    'EXISTS(color) AND NOT EXISTS(missing)': true,
    "user.color IN ('red', 'blue')": true,
    "color NOT IN ('red', NULL)": false,
    'quantity + 2 * 3 = 16': true,
    '(quantity + 2) * 3 = 36 AND quantity % 3 = 1': true,
    '7 / 2 = 3 AND 7 / 2.0 = 3.5': true,
    'price > 2 AND -price < -2e0 AND quantity <= 10.0': true,
    "color + '!' = 'blue!'": true,
    "color LIKE 'b%e' AND color LIKE '_lue' AND color NOT LIKE 'b_e'": true,
    "code LIKE 'AB\\%_' ESCAPE '\\'": true,
    "color LIKE 'x\\%' ESCAPE '\\'": false,
    '[odd name] = 1 AND "odd name" = 1 AND [x]]y] = 2': true,
    "property('odd' + ' name') = 1 AND p('color') = 'blue'": true,
    'newid() <> newid()': true,
    "'it''s' = 'it''s'": true,
  };
  for (const [source, expected] of Object.entries(cases)) assert.equal(sqlFilter(source)(view), expected, source);
});

test('an expression that cannot be evaluated for a message fails for that message', () => {
  for (const source of [
    "quantity = 'ten'",
    'color > 1',
    'quantity / 0 = 1',
    'color',
    'paid > FALSE',
    'quantity LIKE 1',
    '-color = 1',
  ])
    assert.throws(() => sqlFilter(source)(view), { name: 'RuleEvaluationError' }, source);
});

test('wrong syntax is refused when the rule is written', () => {
  const wrong = [
    '',
    ' ',
    'a =',
    'a b',
    '(a = 1',
    'a = 1)',
    'foo(1) = 1',
    'x.y.z = 1',
    "a = 'open",
    'a NOT 1',
    'a IN ()',
  ];
  for (const source of [...wrong, 'a ~ 1', 'other.name = 1', `a = '${'x'.repeat(1024)}'`])
    assert.throws(() => sqlFilter(source), { code: 'InvalidRequest' }, source.slice(0, 40));
  for (const source of ['a = 1', 'SET a', 'REMOVE sys.Label', 'SET = 1', 'DELETE a'])
    assert.throws(() => sqlAction(source), { code: 'InvalidRequest' }, source);
});

test('an action is a list of steps over the message', () => {
  const steps = sqlAction("SET total = quantity * 2; SET sys.Label = 'done', REMOVE [odd name];");
  assert.deepEqual(
    steps.map((step) => step(view)),
    [
      { name: 'total', system: false, value: 20n },
      { name: 'Label', system: true, value: 'done' },
      { name: 'odd name', remove: true },
    ],
  );
});

test('a pattern with many wildcards takes time in proportion to the text', () => {
  const text = 'a'.repeat(30_000);
  const long = { ...view, user: () => text };
  const { user: before } = process.cpuUsage();
  assert.equal(sqlFilter(`text LIKE '${'%a'.repeat(200)}%b'`)(long), false);
  assert.ok(process.cpuUsage().user - before < 5_000_000, 'less than 5 s of processor time');
});
