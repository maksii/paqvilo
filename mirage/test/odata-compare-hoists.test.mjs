// @test-kind contract: a filter predicate that is used for many rows answers each row as a predicate compiled for that row alone, and the kept spellings of a column name, the kept GUID key and the kept exact number of a literal answer as the plain reads do.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compareForFilter,
  guidKey,
  lastGuidKey,
  lookupColumnValue,
  own,
  scalar,
  valuesEqual,
} from '../lib/dataverse-values.mjs';
import { decimalParts, lastDecimalParts, numericPair } from '../lib/exact-numeric.mjs';
import { compileODataPredicate, parseODataExpression } from '../lib/odata-query.mjs';

const A = 'a0000000-0000-4000-8000-000000000001',
  B = 'B0000000-0000-4000-8000-00000000000B',
  C = 'c0000000-0000-4000-8000-00000000000c';
const DEFINITIONS = {
  thingid: { dataverseType: 'primarykey' },
  code: { dataverseType: 'uniqueidentifier' },
  ownerid: { dataverseType: 'lookup', targets: ['owner'] },
  name: { dataverseType: 'nvarchar' },
  qty: { dataverseType: 'int' },
  price: { dataverseType: 'decimal' },
  rating: { type: 'number', options: [{ value: 1 }, { value: 2 }] },
  tags: { dataverseType: 'multiselectpicklist' },
  due: { dataverseType: 'datetime' },
  active: { dataverseType: 'bit' },
  cost: { dataverseType: 'money' },
  ratio: { dataverseType: 'float' },
};
const ROWS = [
  {
    thingid: A,
    code: A,
    ownerid: A,
    name: 'Alpha',
    qty: 7,
    price: '7.50',
    rating: 1,
    tags: '1,2',
    due: '2026-01-03T00:00:00Z',
    active: true,
    loose: A,
  },
  {
    thingid: B,
    code: B.toLowerCase(),
    ownerid: { id: B, logicalName: 'owner' },
    name: 'alpha ',
    qty: 8,
    price: 7.5,
    rating: 2,
    tags: [2, 1],
    due: '2026-01-04',
    active: false,
    loose: 'text',
  },
  {
    thingid: C,
    code: `{${C}}`,
    _ownerid_value: C,
    name: A,
    qty: '7',
    price: '7.500000000001',
    rating: null,
    tags: null,
    due: null,
    active: null,
    loose: 7,
  },
  { thingid: A.toUpperCase(), code: null, ownerid: null, name: null, qty: null, price: null, tags: '', loose: null },
  { thingid: 'not-a-guid', code: 'not-a-guid', ownerid: '', name: '', qty: 0, price: 0, tags: '3', loose: `(${A})` },
  {
    thingid: `{${B}}`,
    code: A.toUpperCase(),
    ownerid: B,
    name: 'ÁLPHA',
    qty: 7.0,
    price: '7.5',
    tags: '2;1',
    loose: B,
  },
];
const LITERALS = [
  A,
  B,
  C,
  `'${A}'`,
  `'${A.toUpperCase()}'`,
  `'{${B}}'`,
  "'Alpha'",
  "'alpha'",
  "'text'",
  '7',
  '7.5',
  '7.50000000000',
  'null',
  'true',
  '2026-01-03T00:00:00Z',
];
const COLUMNS = [
  'thingid',
  'code',
  'ownerid',
  '_ownerid_value',
  'name',
  'qty',
  'price',
  'rating',
  'tags',
  'due',
  'active',
  'loose',
];
const OPERATORS = ['eq', 'ne', 'gt', 'ge', 'lt', 'le'];
const CONTEXTS = {
  portal: {},
  'null equality': { odataNullEquality: true },
  native: { nativeQuery: true, odataNullEquality: true, dialect: 'dataverse' },
  'case sensitive': { settings: { collation: 'CS_AS', timeZoneOffsetMinutes: 120 } },
  'text inequality': { textInequalityMatchesNull: () => true },
  'hidden code': { hiddenColumn: (_, column) => (column === 'code' ? (row) => row.thingid === A : null) },
};
const mapping = { logicalName: 'thing', idColumn: 'thingid', relationships: {} };
const context = (extra) => ({
  mapping,
  definition: (_, column) => DEFINITIONS[column.replace(/^_(.+)_value$/, '$1')],
  navigate: () => null,
  now: Date.parse('2026-06-01T00:00:00Z'),
  ...extra,
});
// What a predicate answers for a row, or the error it gives.
const answer = (predicate, row) => {
  try {
    return predicate(row);
  } catch (error) {
    return `${error.name}: ${error.code ?? ''} ${error.message}`;
  }
};
const compiled = (expression, extra) => {
  try {
    return compileODataPredicate(parseODataExpression(expression), mapping, context(extra));
  } catch (error) {
    return `${error.name}: ${error.code ?? ''} ${error.message}`;
  }
};

test('a predicate used for every row answers as one compiled for each row', () => {
  const expressions = [];
  for (const column of COLUMNS)
    for (const literal of LITERALS) {
      for (const operator of OPERATORS) expressions.push(`${column} ${operator} ${literal}`);
      expressions.push(`${literal} eq ${column}`, `${literal} ne ${column}`);
    }
  expressions.push(
    `thingid eq code`,
    `code ne ownerid`,
    `name eq loose`,
    `tags eq tags`,
    `tags ne name`,
    `${A} eq ${A}`,
    `'${A}' ne '${B}'`,
    `ownerid eq ${A} or ownerid eq ${B} or code eq ${C}`,
    `_ownerid_value eq ${B} and thingid ne ${A}`,
    `not (code eq ${A}) and (loose eq '${A}' or loose eq 7)`,
  );
  let compared = 0;
  for (const [name, extra] of Object.entries(CONTEXTS))
    for (const expression of expressions) {
      const shared = compiled(expression, extra);
      if (typeof shared === 'string') {
        assert.equal(compiled(expression, extra), shared, `${name}: ${expression}`);
        continue;
      }
      // Twice over the rows, and back: a kept value of one row must not answer for another.
      for (const row of [...ROWS, ...ROWS.toReversed(), ...ROWS]) {
        const alone = answer(compiled(expression, extra), row);
        assert.deepEqual(answer(shared, row), alone, `${name}: ${expression} over ${JSON.stringify(row)}`);
        compared++;
      }
    }
  assert.ok(compared > 50_000, `${compared} answers compared`);
});

// The read this replaces.
function plainLookupColumnValue(row, name) {
  if (row == null) return undefined;
  if (own(row, name)) return row[name];
  const lookup = /^_(.+)_value$/.exec(name);
  if (lookup && own(row, lookup[1])) return scalar(row[lookup[1]]);
  if (!lookup && own(row, `_${name}_value`)) return row[`_${name}_value`];
  return undefined;
}

test('a column is read under its other spellings as before, for more names than are kept', () => {
  const rows = [
    null,
    undefined,
    {},
    {
      ownerid: { id: A },
      _code_value: B,
      __value: 1,
      _a_value: 2,
      a: 3,
      value: 4,
      '_x\ny_value': 5,
      'x\ny': 6,
      7: 'seven',
      _7_value: 'lookup',
    },
    { ownerid: { value: 9 }, _ownerid_value: C, __x__value: 1, _x_: 2, '': 'empty', __value: 'bare' },
    Object.create({ inherited: 1, _inherited_value: 2 }),
  ];
  const names = [
    'ownerid',
    '_ownerid_value',
    'code',
    '_code_value',
    '__value',
    '_a_value',
    'a',
    '_value',
    '',
    'value',
    '_x\ny_value',
    'x\ny',
    '___x__value_value',
    '_x_',
    'inherited',
    '_inherited_value',
    7,
    '7',
    '_7_value',
    null,
    undefined,
    true,
  ];
  // More distinct names than the kept ones, so the kept names are dropped and read again.
  for (let index = 0; index < 5000; index++) names.push(`column${index}`, `_column${index}_value`);
  for (const pass of [1, 2])
    for (const name of names)
      for (const row of rows)
        assert.deepEqual(
          lookupColumnValue(row, name),
          plainLookupColumnValue(row, name),
          `pass ${pass}: ${String(name)}`,
        );
  const wide = Object.fromEntries(Array.from({ length: 5000 }, (_, index) => [`column${index}`, { id: index }]));
  for (let index = 4999; index >= 0; index--) {
    assert.equal(lookupColumnValue(wide, `_column${index}_value`), index);
    assert.equal(lookupColumnValue({ [`_column${index}_value`]: index }, `column${index}`), index);
  }
  assert.throws(() => lookupColumnValue({}, Symbol('name')), TypeError);
  assert.throws(() => plainLookupColumnValue({}, Symbol('name')), TypeError);
});

test('the kept GUID key of one side answers as guidKey, whatever values follow each other', () => {
  const values = [
    A,
    B,
    B.toLowerCase(),
    `{${A}}`,
    `(${C})`,
    ` ${A} `,
    'not-a-guid',
    '',
    'text',
    A.replaceAll('-', ''),
    7,
    0,
    null,
    undefined,
    true,
    { id: A },
    [A],
    A,
    A,
    C,
  ];
  const key = lastGuidKey();
  for (const value of [...values, ...values.toReversed(), ...values])
    assert.equal(key(value), guidKey(value), String(value));
  for (const kind of ['guid', 'lookup', 'string', undefined, 'integer'])
    for (const collation of ['CI_AI', 'CS_AS']) {
      const stored = lastGuidKey(),
        literal = lastGuidKey();
      for (const x of values)
        for (const y of values) {
          const plain = valuesEqual(x, y, { kind, collation });
          assert.equal(valuesEqual(x, y, { kind, collation, storedGuidKey: stored, literalGuidKey: literal }), plain);
          assert.equal(valuesEqual(x, y, { kind, collation, literalGuidKey: literal }), plain);
          assert.equal(valuesEqual(x, y, { kind, collation, storedGuidKey: stored }), plain);
        }
    }
});

// Numbers as a decimal column may hold them and as a filter may write them: scales beyond a double, both zeros,
// exponent forms, values the exact representation refuses (an exponent beyond 128, more than 160 characters), text
// that is no number, and no value.
const exact = (value, numericType = 'Decimal') => ({ $type: 'DataverseNumeric', numericType, value });
const TINY = `0.${'0'.repeat(39)}1`;
const NUMBERS = [
  7.5,
  '7.50',
  '7.5000000000000000000000000001',
  exact('7.5000000000000000000000000001'),
  exact('7.5', 'Money'),
  { value: '7.5' },
  0,
  -0,
  '-0',
  '-0.0',
  '+0.000',
  exact('-0.00'),
  TINY,
  `-${TINY}`,
  '75e-1',
  '7.5E+0',
  '0.075e2',
  '1e128',
  '1e-128',
  '1e129',
  '1e-129',
  1e21,
  1e-7,
  1e200,
  -1e200,
  '9'.repeat(160),
  '9'.repeat(161),
  exact('1'.repeat(170)),
  12345678901234567890n,
  'abc',
  '7.5x',
  ' 7.5',
  '0x10',
  '',
  null,
  undefined,
  true,
  false,
  Number.NaN,
  Infinity,
  7.5,
  7.5,
];
const refusalOf = (run) => {
  try {
    return { value: run() };
  } catch (error) {
    return { refused: `${error.name}: ${error.code ?? ''} ${error.message}` };
  }
};

test('a decimal compared with one literal for every row answers as a predicate compiled for each row', () => {
  const rows = NUMBERS.filter((value) => typeof value !== 'bigint').map((value, index) => ({
    thingid: `a0000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    price: value,
    cost: value,
    qty: value,
    ratio: value,
    loose: value,
  }));
  const literals = [
    '7.5',
    '7.50',
    '7.5000000000000000000000000001',
    '0',
    '-0',
    '-0.0',
    TINY,
    `-${TINY}`,
    '75e-1',
    '7.5E+0',
    '1e128',
    '1e129',
    '1e200',
    '9'.repeat(160),
    '9'.repeat(161),
    '7',
    "'7.5'",
    "'abc'",
    "''",
    'null',
    'true',
    'NaN',
    'INF',
  ];
  const expressions = [];
  for (const column of ['price', 'cost', 'qty', 'ratio', 'loose'])
    for (const literal of literals) {
      for (const operator of OPERATORS) expressions.push(`${column} ${operator} ${literal}`);
      expressions.push(`${literal} eq ${column}`, `${literal} lt ${column}`, `${literal} ge ${column}`);
    }
  expressions.push('price eq cost', 'price lt ratio', 'price gt 7 and price lt 8', 'price eq 7.5 or cost eq 0');
  let compared = 0,
    refused = 0,
    matched = 0;
  for (const [name, extra] of Object.entries(CONTEXTS))
    for (const expression of expressions) {
      const shared = compiled(expression, extra);
      if (typeof shared === 'string') {
        assert.equal(compiled(expression, extra), shared, `${name}: ${expression}`);
        continue;
      }
      for (const row of [...rows, ...rows.toReversed(), ...rows]) {
        const alone = answer(compiled(expression, extra), row);
        assert.deepEqual(answer(shared, row), alone, `${name}: ${expression} over ${JSON.stringify(row.price)}`);
        compared++;
        if (typeof alone === 'string') refused++;
        if (alone === true) matched++;
      }
    }
  assert.ok(compared > 50_000, `${compared} answers compared`);
  // The cases cover rows that match, rows that do not, and rows the exact representation refuses.
  assert.ok(refused > 1000 && matched > 1000, `${refused} refused, ${matched} matched`);
  const kept = compiled('price eq 7.5', {});
  const numbers = rows.filter((row) => typeof row.price !== 'boolean');
  assert.deepEqual(
    numbers.filter((row) => answer(kept, row) === true).map((row) => row.price),
    [7.5, '7.50', exact('7.5', 'Money'), { value: '7.5' }, '75e-1', '7.5E+0', '0.075e2', 7.5, 7.5],
  );
  const zero = compiled('price eq -0.0', {});
  assert.deepEqual(
    numbers.filter((row) => answer(zero, row) === true).map((row) => row.price),
    [0, -0, '-0', '-0.0', '+0.000', exact('-0.00')],
  );
  // A refused value is refused each time it is met, with the refusal of that value.
  const first = rows.findIndex((row) => row.price === '1e129');
  for (const _ of [1, 2, 3]) {
    assert.match(answer(kept, rows[first]), /Numeric exponent exceeds/);
    assert.match(
      answer(
        kept,
        rows.find((row) => row.price === '9'.repeat(161)),
      ),
      /160-character/,
    );
    assert.equal(answer(kept, rows[0]), true);
  }
});

test('the kept exact number of one side answers as decimalParts, whatever values follow each other', () => {
  const parts = lastDecimalParts();
  for (const value of [...NUMBERS, ...NUMBERS.toReversed(), ...NUMBERS])
    assert.deepEqual(
      refusalOf(() => parts(value)),
      refusalOf(() => decimalParts(value)),
      String(value),
    );
  const stored = lastDecimalParts(),
    literal = lastDecimalParts();
  for (const x of NUMBERS)
    for (const y of NUMBERS) {
      const plain = refusalOf(() => numericPair(x, y));
      assert.deepEqual(
        refusalOf(() => numericPair(x, y, stored, literal)),
        plain,
      );
      assert.deepEqual(
        refusalOf(() => numericPair(x, y, undefined, literal)),
        plain,
      );
      // Both values at one scale: the pair orders as the numbers do.
      if (plain.value) {
        const [a, b] = [decimalParts(x), decimalParts(y)];
        const scale = BigInt(Math.max(a.scale, b.scale));
        assert.equal(plain.value.x, a.coefficient * 10n ** (scale - BigInt(a.scale)));
        assert.equal(plain.value.y, b.coefficient * 10n ** (scale - BigInt(b.scale)));
      }
    }
  const values = NUMBERS.filter((value) => typeof value !== 'bigint');
  for (const kind of ['decimal', 'money', 'double', 'integer', 'choice', 'string', undefined]) {
    const storedDecimalParts = lastDecimalParts(),
      literalDecimalParts = lastDecimalParts();
    for (const x of values)
      for (const y of values)
        for (const compare of [valuesEqual, compareForFilter]) {
          const plain = refusalOf(() => compare(x, y, { kind, collation: 'CI_AI' }));
          for (const options of [{ storedDecimalParts, literalDecimalParts }, { literalDecimalParts }])
            assert.deepEqual(
              refusalOf(() => compare(x, y, { kind, collation: 'CI_AI', ...options })),
              plain,
              `${kind}: ${String(x)} with ${String(y)}`,
            );
        }
  }
});
