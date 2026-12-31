// @test-kind compatibility: a decimal column holds at most -100000000000 to 100000000000 and a currency column at most -922337203685477 to 922337203685477, the ranges the platform supports for the types (Microsoft Learn .NET API reference, Microsoft.Xrm.Sdk.Metadata.DecimalAttributeMetadata and MoneyAttributeMetadata, MinSupportedValue and MaxSupportedValue); the refusal's code and text are those of a declared range
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { exactNumeric } from '../lib/exact-numeric.mjs';

const TABLE = 'contoso_ledger';
const DECIMAL = '-100000000000 to 100000000000';
const MONEY = '-922337203685477 to 922337203685477';

function setup() {
  const state = emptyState();
  state.mappings[TABLE] = {
    logicalName: TABLE,
    entitySet: 'contoso_ledgers',
    idColumn: 'contoso_ledgerid',
    nameColumn: 'contoso_name',
    fields: {
      contoso_name: { dataverseType: 'nvarchar' },
      // No MinValue or MaxValue, as a hand-written definition has it.
      contoso_amount: { dataverseType: 'decimal', precision: 2 },
      contoso_price: { dataverseType: 'money', precision: 2 },
      contoso_share: { dataverseType: 'decimal', precision: 2, minValue: 0, maxValue: 100 },
      contoso_floor: { dataverseType: 'decimal', precision: 2, minValue: 0 },
      contoso_fee: { dataverseType: 'money', precision: 2, minValue: 0, maxValue: 1000 },
      contoso_ceiling: { dataverseType: 'money', precision: 2, maxValue: 1000 },
      contoso_count: { dataverseType: 'int' },
      contoso_total: { dataverseType: 'bigint' },
    },
  };
  state.tables[TABLE] = [];
  const store = new DataStore({ state });
  // The store's conversion of a written value: a JavaScript number as a portal form or a data pack writes it, and the
  // exact number that the Web API reader makes of a literal.
  const write = (data) =>
    store.createRecord(TABLE, { contoso_name: 'Ledger', ...data }, { admin: true }, { coerce: true });
  return { store, write, rows: () => store.state.tables[TABLE] };
}
function refusal(run) {
  try {
    run();
  } catch (error) {
    return { status: error.status, code: error.code, innerCode: error.details?.innerCode, message: error.message };
  }
  return null;
}
const outside = (column, value, type, range) => ({
  status: 400,
  code: 'DecimalValueOutOfRange',
  innerCode: '0x80044330',
  message: `A validation error occurred for ${TABLE}.${column}. The value ${value} of type ${type} is outside the valid range(${range}).`,
});
const literal = (text) => exactNumeric(text, 'Literal');
const plain = (value) => Number(typeof value === 'object' ? value.value : value);

test('a decimal column without a declared range refuses a value outside the range of the type', () => {
  const t = setup();
  for (const text of ['100000000001', '-100000000000.5', '100000000000.01', '79228162514264337593543950335']) {
    const expected = outside('contoso_amount', text, 'System.Decimal', DECIMAL);
    assert.deepEqual(
      refusal(() => t.write({ contoso_amount: literal(text) })),
      expected,
      text,
    );
    // The same value as a JavaScript number, where a number holds it.
    if (String(Number(text)) === text)
      assert.deepEqual(
        refusal(() => t.write({ contoso_amount: Number(text) })),
        expected,
        text,
      );
  }
  assert.equal(t.rows().length, 0);
  // The limits themselves are inside the range.
  for (const text of ['100000000000', '-100000000000', '0.5']) {
    assert.equal(plain(t.write({ contoso_amount: literal(text) }).contoso_amount), Number(text));
    assert.equal(plain(t.write({ contoso_amount: Number(text) }).contoso_amount), Number(text));
  }
  assert.equal(t.rows().length, 6);
});

test('a currency column without a declared range refuses a value outside the range of the type', () => {
  const t = setup();
  for (const text of ['922337203685478', '-922337203685478', '922337203685478.5', '1000000000000000000']) {
    const expected = outside('contoso_price', text, 'Microsoft.Xrm.Sdk.Money', MONEY);
    assert.deepEqual(
      refusal(() => t.write({ contoso_price: literal(text) })),
      expected,
      text,
    );
    if (String(Number(text)) === text)
      assert.deepEqual(
        refusal(() => t.write({ contoso_price: Number(text) })),
        expected,
        text,
      );
  }
  assert.equal(t.rows().length, 0);
  for (const text of ['922337203685477', '-922337203685477', '12.5']) {
    assert.equal(plain(t.write({ contoso_price: literal(text) }).contoso_price), Number(text));
    assert.equal(plain(t.write({ contoso_price: Number(text) }).contoso_price), Number(text));
  }
  assert.equal(t.rows().length, 6);
});

// @test-kind unproven: the documented range of the type ends at 922337203685477, and the service takes 922337203685477.5807 and stores 922337203685477.63 (live December 2026, mirage/test/exact-json-bodies.test.mjs); where the range ends between that value and the next whole unit has no recording, so the range bounds the whole units and every fraction of the last unit is stored
test('a currency value within the last whole unit of the range of the type is stored', () => {
  const t = setup();
  for (const text of ['922337203685477.5807', '922337203685477.75', '-922337203685477.5']) {
    assert.equal(
      refusal(() => t.write({ contoso_price: literal(text) })),
      null,
      text,
    );
    assert.equal(
      refusal(() => t.write({ contoso_price: Number(text) })),
      null,
      text,
    );
  }
  assert.equal(t.rows().length, 6);
  // A bound that the definition declares is exact.
  assert.deepEqual(
    refusal(() => t.write({ contoso_fee: 1000.5 })),
    outside('contoso_fee', '1000.5', 'Microsoft.Xrm.Sdk.Money', '0 to 1000'),
  );
});

test('an update refuses the value as a create does, and the row keeps its value', () => {
  const t = setup();
  const row = t.write({ contoso_amount: 12.5, contoso_price: 3 });
  const update = (data) => t.store.updateRecord(TABLE, row.contoso_ledgerid, data, { admin: true }, { coerce: true });
  assert.deepEqual(
    refusal(() => update({ contoso_amount: 100000000001 })),
    outside('contoso_amount', '100000000001', 'System.Decimal', DECIMAL),
  );
  assert.deepEqual(
    refusal(() => update({ contoso_price: 922337203685478 })),
    outside('contoso_price', '922337203685478', 'Microsoft.Xrm.Sdk.Money', MONEY),
  );
  assert.deepEqual([plain(t.rows()[0].contoso_amount), plain(t.rows()[0].contoso_price)], [12.5, 3]);
});

// @test-kind observation: the refusal of a value outside a column's own range, as recorded in a hosted organization for a decimal column with a narrower range (mirage/test/dataverse-currency.test.mjs, the exchange rate of a currency, 2026-12-24, two agreeing runs)
test('a declared range decides before the range of the type, and a bound it leaves out is that of the type', () => {
  const t = setup();
  assert.deepEqual(
    refusal(() => t.write({ contoso_share: 100.01 })),
    outside('contoso_share', '100.01', 'System.Decimal', '0 to 100'),
  );
  assert.deepEqual(
    refusal(() => t.write({ contoso_share: literal('100000000001') })),
    outside('contoso_share', '100000000001', 'System.Decimal', '0 to 100'),
  );
  assert.deepEqual(
    refusal(() => t.write({ contoso_fee: -1 })),
    outside('contoso_fee', '-1', 'Microsoft.Xrm.Sdk.Money', '0 to 1000'),
  );
  assert.deepEqual(
    refusal(() => t.write({ contoso_floor: 100000000001 })),
    outside('contoso_floor', '100000000001', 'System.Decimal', '0 to 100000000000'),
  );
  assert.deepEqual(
    refusal(() => t.write({ contoso_floor: -1 })),
    outside('contoso_floor', '-1', 'System.Decimal', '0 to 100000000000'),
  );
  assert.deepEqual(
    refusal(() => t.write({ contoso_ceiling: -922337203685478 })),
    outside('contoso_ceiling', '-922337203685478', 'Microsoft.Xrm.Sdk.Money', '-922337203685477 to 1000'),
  );
  assert.equal(plain(t.write({ contoso_share: 100, contoso_fee: 1000, contoso_floor: 0 }).contoso_share), 100);
  assert.equal(t.rows().length, 1);
});

// @test-kind unproven: a JavaScript number that no System.Decimal holds (1e200) reaches the store only from local callers (a portal form, a data pack, a script), which no recording covers; it is refused as the Web API reader refuses the same literal, as a value that does not convert to Edm.Decimal, with or without a declared range
test('a number beyond the decimal type is refused as not convertible and is not stored', () => {
  const t = setup();
  const conversion = (value) => ({
    status: 400,
    code: 'InvalidValue',
    innerCode: '0x80048d19',
    message: `Cannot convert the literal '${value}' to the expected type 'Edm.Decimal'.`,
  });
  for (const column of ['contoso_amount', 'contoso_price', 'contoso_share', 'contoso_fee'])
    for (const value of [1e200, -1e200, 2 ** 96, Number.MAX_VALUE]) {
      assert.deepEqual(
        refusal(() => t.write({ [column]: value })),
        conversion(String(value)),
        `${column} ${value}`,
      );
    }
  // The Web API reader's exact number of the same size.
  assert.deepEqual(
    refusal(() => t.write({ contoso_amount: literal('79228162514264337593543950336') })),
    conversion('79228162514264337593543950336'),
  );
  assert.equal(t.rows().length, 0);
});

test('a whole number and a big integer column store no value outside the range of the type', () => {
  const t = setup();
  // IntegerAttributeMetadata and BigIntAttributeMetadata MinSupportedValue and MaxSupportedValue are the limits of
  // Edm.Int32 and Edm.Int64, which the conversion of the value already refuses.
  for (const [column, values] of [
    ['contoso_count', [2147483648, -2147483649, 1e200, literal('2147483648')]],
    ['contoso_total', [1e200, literal('9223372036854775808'), literal('-9223372036854775809')]],
  ])
    for (const value of values) assert.equal(refusal(() => t.write({ [column]: value }))?.status, 400, column);
  assert.equal(t.rows().length, 0);
  assert.equal(t.write({ contoso_count: 2147483647 }).contoso_count, 2147483647);
  assert.equal(t.write({ contoso_count: -2147483648 }).contoso_count, -2147483648);
  assert.equal(plain(t.write({ contoso_total: literal('9223372036854775807') }).contoso_total), 2 ** 63);
});
