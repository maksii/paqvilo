// @test-kind unproven: Dataverse cannot hold a boolean, a list or an object in a numeric column, nor a number other than 0 and 1 in a two-option column, so no capture can show such a comparison; Mirage models a stored value that its column cannot hold as comparable with nothing, as it already does for text that is no number
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { heldByColumn } from '../lib/dataverse-values.mjs';
import { fixedClock } from '../lib/runtime-clock.mjs';

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
// Every typed column of a row holds the row's value, whatever the column's type.
const VALUES = {
  number: 7.5,
  'text 7.5': '7.5',
  exact: { $type: 'DataverseNumeric', numericType: 'Decimal', value: '7.50' },
  wrapper: { value: 7.5, label: 'Seven and a half' },
  one: 1,
  zero: 0,
  'text abc': 'abc',
  true: true,
  false: false,
  'list 7.5': [7.5],
  'list 1': [1],
  'wrapped true': { value: true },
  'bare object': {},
  two: 2,
  'text true': 'true',
};
const COLUMNS = { price: 'decimal', cash: 'money', qty: 'int', ratio: 'float', kind: 'picklist', flag: 'bit' };
// Constant columns, for a comparison of two columns.
const CONSTANTS = { seven: ['decimal', 7.5], unit: ['int', 1], yes: ['bit', true] };
const store = (values = VALUES) =>
  new DataStore({
    state: {
      mappings: {
        thing: {
          entitySet: 'things',
          idColumn: 'thingid',
          nameColumn: 'name',
          fields: {
            name: { dataverseType: 'nvarchar' },
            ...Object.fromEntries(
              Object.entries(COLUMNS).map(([column, dataverseType]) => [column, { dataverseType }]),
            ),
            ...Object.fromEntries(
              Object.entries(CONSTANTS).map(([column, [dataverseType]]) => [column, { dataverseType }]),
            ),
          },
        },
      },
      tables: {
        thing: Object.entries(values).map(([name, value], index) => ({
          thingid: id(index + 1),
          name,
          ...Object.fromEntries(Object.keys(COLUMNS).map((column) => [column, structuredClone(value)])),
          ...Object.fromEntries(Object.entries(CONSTANTS).map(([column, [, constant]]) => [column, constant])),
        })),
      },
      settings: { permissionMode: 'permissive' },
    },
    clock: fixedClock(),
  }).init();
const names = (rows) => rows.map((row) => row.name).sort();
const odata = async (s, filter) => names((await s.query('thing', { $filter: filter, $select: 'name' })).value);
const fetch = (s, condition) =>
  names(
    s.fetchXml(`<fetch><entity name="thing"><attribute name="name"/><filter>${condition}</filter></entity></fetch>`)
      .entities,
  );
const condition = (column, operator, ...values) =>
  values.length === 1 && !['in', 'not-in'].includes(operator)
    ? `<condition attribute="${column}" operator="${operator}" value="${values[0]}"/>`
    : `<condition attribute="${column}" operator="${operator}">${values.map((value) => `<value>${value}</value>`).join('')}</condition>`;

// What a numeric column can hold: a number, a number as text, an exact numeric and a choice wrapper.
const SEVEN = ['exact', 'number', 'text 7.5', 'wrapper'];
const BELOW = ['one', 'two', 'zero'];
// What it cannot hold, and text that is no number: unequal to every number, and neither above nor below one.
const NOT_NUMBERS = ['bare object', 'false', 'list 1', 'list 7.5', 'text abc', 'text true', 'true', 'wrapped true'];
const sorted = (...lists) => lists.flat().sort();

test('price eq 7.5 does not match a stored true in a decimal column', async () => {
  const s = await store();
  assert.deepEqual(await odata(s, 'price eq 7.5'), SEVEN);
  assert.deepEqual(await odata(s, '7.5 eq price'), SEVEN);
  assert.deepEqual(fetch(s, condition('price', 'eq', '7.5')), SEVEN);
  // The same stored boolean against the literals that read as booleans: 1 and 0.
  assert.deepEqual(fetch(s, condition('price', 'eq', '1')), ['one']);
  assert.deepEqual(await odata(s, 'price eq 1'), ['one']);
  assert.deepEqual(fetch(s, condition('price', 'eq', '0')), ['zero']);
  assert.deepEqual(await odata(s, 'price eq 0'), ['zero']);
});

for (const column of ['price', 'cash', 'qty', 'ratio', 'kind']) {
  test(`a value that the ${COLUMNS[column]} column ${column} cannot hold meets no comparison and every inequality`, async () => {
    const s = await store();
    const expected = {
      eq: SEVEN,
      ne: sorted(BELOW, NOT_NUMBERS),
      gt: [],
      ge: SEVEN,
      lt: BELOW,
      le: sorted(SEVEN, BELOW),
    };
    for (const [operator, rows] of Object.entries(expected)) {
      assert.deepEqual(await odata(s, `${column} ${operator} 7.5`), rows, `OData ${operator}`);
      assert.deepEqual(fetch(s, condition(column, operator, '7.5')), rows, `FetchXML ${operator}`);
    }
    // The literal on the left: the column's value is the second operand.
    assert.deepEqual(await odata(s, `7.5 le ${column}`), SEVEN);
    assert.deepEqual(await odata(s, `7.5 gt ${column}`), BELOW);
    assert.deepEqual(await odata(s, `${column} in (7.5, 1)`), sorted(SEVEN, 'one'));
    assert.deepEqual(fetch(s, condition(column, 'in', '7.5', '1')), sorted(SEVEN, 'one'));
    assert.deepEqual(fetch(s, condition(column, 'not-in', '7.5', '1')), sorted(NOT_NUMBERS, 'two', 'zero'));
    assert.deepEqual(fetch(s, condition(column, 'between', '1', '7.5')), sorted(SEVEN, 'one', 'two'));
    assert.deepEqual(fetch(s, condition(column, 'not-between', '1', '7.5')), ['zero']);
    // Compared with another column: the constant 1 of an integer column.
    assert.deepEqual(await odata(s, `${column} eq unit`), ['one']);
    assert.deepEqual(await odata(s, `unit eq ${column}`), ['one']);
    assert.deepEqual(await odata(s, `${column} lt unit`), ['zero']);
    assert.deepEqual(fetch(s, `<condition attribute="${column}" operator="eq" valueof="unit"/>`), ['one']);
    assert.deepEqual(fetch(s, `<condition attribute="unit" operator="eq" valueof="${column}"/>`), ['one']);
    assert.deepEqual(fetch(s, `<condition attribute="${column}" operator="lt" valueof="unit"/>`), ['zero']);
  });
}

test('a two-option column holds a boolean, 0, 1 and their text: another number, a list and an object equal neither', async () => {
  const s = await store();
  const yes = ['one', 'text true', 'true', 'wrapped true'];
  const no = ['false', 'zero'];
  const neither = ['bare object', 'exact', 'list 1', 'list 7.5', 'number', 'text 7.5', 'text abc', 'two', 'wrapper'];
  for (const literal of ['true', '1']) {
    assert.deepEqual(await odata(s, `flag eq ${literal}`), yes, `OData eq ${literal}`);
    assert.deepEqual(await odata(s, `flag ne ${literal}`), sorted(no, neither), `OData ne ${literal}`);
    assert.deepEqual(fetch(s, condition('flag', 'eq', literal)), yes, `FetchXML eq ${literal}`);
    assert.deepEqual(fetch(s, condition('flag', 'ne', literal)), sorted(no, neither), `FetchXML ne ${literal}`);
    assert.deepEqual(fetch(s, condition('flag', 'in', literal)), yes, `FetchXML in ${literal}`);
  }
  for (const literal of ['false', '0']) {
    assert.deepEqual(await odata(s, `flag eq ${literal}`), no, `OData eq ${literal}`);
    assert.deepEqual(await odata(s, `flag ne ${literal}`), sorted(yes, neither), `OData ne ${literal}`);
    assert.deepEqual(fetch(s, condition('flag', 'eq', literal)), no, `FetchXML eq ${literal}`);
    assert.deepEqual(
      fetch(s, condition('flag', 'not-in', literal)),
      sorted(yes, neither),
      `FetchXML not-in ${literal}`,
    );
  }
  assert.deepEqual(await odata(s, 'flag in (true)'), ['text true', 'true', 'wrapped true', 'one'].sort());
  assert.deepEqual(await odata(s, 'flag eq yes'), yes);
  assert.deepEqual(await odata(s, 'yes eq flag'), yes);
  assert.deepEqual(fetch(s, '<condition attribute="flag" operator="eq" valueof="yes"/>'), yes);
  assert.deepEqual(fetch(s, '<condition attribute="yes" operator="eq" valueof="flag"/>'), yes);
});

test('heldByColumn checks numeric and two-option columns only, after the value is unwrapped', () => {
  for (const kind of ['integer', 'decimal', 'double', 'money', 'number', 'choice']) {
    for (const value of [0, 7.5, -1, '7.5', 'abc', '', 10n]) assert.equal(heldByColumn(kind, value), true, kind);
    for (const value of [true, false, [7.5], [], {}, new Date(0)]) assert.equal(heldByColumn(kind, value), false, kind);
  }
  for (const value of [true, false, 0, 1, 'true', '1', 'abc']) assert.equal(heldByColumn('boolean', value), true);
  for (const value of [2, -1, 7.5, [true], {}, 1n]) assert.equal(heldByColumn('boolean', value), false);
  // A column of another kind, or of none, holds what it holds.
  for (const kind of ['string', 'datetime', 'guid', 'lookup', 'multichoice', undefined, null])
    for (const value of [true, 7.5, [1], {}, 'text']) assert.equal(heldByColumn(kind, value), true, String(kind));
});

// Text in a column of every type: a number, a boolean, and text that is neither.
const TEXTS = {
  number: 7.5,
  one: 1,
  zero: 0,
  'text 7.5': '7.5',
  'text 7.50': '7.50',
  'text 1': '1',
  'text 0': '0',
  'text true': 'true',
  'text yes': 'yes',
  'text false': 'false',
  'text abc': 'abc',
};
const NUMERIC_COLUMNS = ['price', 'cash', 'qty', 'ratio', 'kind'];

for (const column of NUMERIC_COLUMNS) {
  test(`text in the ${COLUMNS[column]} column ${column} that spells no number meets no boolean`, async () => {
    const s = await store(TEXTS);
    // A number is true unless it is zero, and the texts "1" and "0" are the answers they spell.
    const truthy = ['number', 'one', 'text 1'];
    const falsy = ['text 0', 'zero'];
    // "true", "yes" and "false" spell no number: they compare with nothing, as "abc" does. So does the text of another
    // number, which is no answer.
    const neither = ['text 7.5', 'text 7.50', 'text abc', 'text false', 'text true', 'text yes'];
    const expected = {
      [`${column} eq true`]: truthy,
      [`true eq ${column}`]: truthy,
      [`${column} eq false`]: falsy,
      [`${column} ne true`]: sorted(falsy, neither),
      [`${column} ne false`]: sorted(truthy, neither),
      [`${column} gt false`]: truthy,
      [`${column} ge true`]: truthy,
      [`${column} lt true`]: falsy,
      [`${column} le false`]: falsy,
      // Compared with the constant true of a two-option column, in either order.
      [`${column} eq yes`]: truthy,
      [`yes eq ${column}`]: truthy,
      [`${column} ne yes`]: sorted(falsy, neither),
      [`yes ne ${column}`]: sorted(falsy, neither),
    };
    for (const [filter, rows] of Object.entries(expected)) assert.deepEqual(await odata(s, filter), rows, filter);
    assert.deepEqual(fetch(s, `<condition attribute="${column}" operator="eq" valueof="yes"/>`), truthy);
    assert.deepEqual(fetch(s, `<condition attribute="yes" operator="eq" valueof="${column}"/>`), truthy);
    // The value of a FetchXML condition is text: "true" spells no number, so it equals no value of the column.
    assert.deepEqual(fetch(s, condition(column, 'eq', 'true')), []);
    assert.deepEqual(fetch(s, condition(column, 'ne', 'true')), Object.keys(TEXTS).sort());
    // A list reads such text as an equality does: text that is no number is in none, and outside every one.
    const noNumber = ['text abc', 'text false', 'text true', 'text yes'];
    const among = (rows) => rows.filter((name) => noNumber.includes(name));
    assert.deepEqual(among(await odata(s, `${column} in (true)`)), []);
    assert.deepEqual(among(await odata(s, `${column} in (false, true)`)), []);
    assert.deepEqual(among(await odata(s, `not (${column} in (true))`)), noNumber);
    assert.deepEqual(await odata(s, `${column} in ('abc', 'true', 'yes')`), []);
    assert.deepEqual(fetch(s, condition(column, 'in', 'abc', 'true')), []);
    assert.deepEqual(among(fetch(s, condition(column, 'not-in', 'true'))), noNumber);
  });
}

test('the list of an OData in reads text in a two-option column as eq does', async () => {
  const s = await store(TEXTS);
  const yes = ['one', 'text 1', 'text true', 'text yes'];
  const no = ['text 0', 'text false', 'zero'];
  for (const literal of ['true', '1']) {
    assert.deepEqual(await odata(s, `flag eq ${literal}`), yes, `eq ${literal}`);
    assert.deepEqual(await odata(s, `flag in (${literal})`), yes, `in ${literal}`);
    assert.deepEqual(fetch(s, condition('flag', 'in', literal)), yes, `FetchXML in ${literal}`);
  }
  for (const literal of ['false', '0']) {
    assert.deepEqual(await odata(s, `flag eq ${literal}`), no, `eq ${literal}`);
    assert.deepEqual(await odata(s, `flag in (${literal})`), no, `in ${literal}`);
    assert.deepEqual(fetch(s, condition('flag', 'in', literal)), no, `FetchXML in ${literal}`);
  }
  assert.deepEqual(await odata(s, 'flag in (true, false)'), sorted(yes, no));
  assert.deepEqual(await odata(s, 'not (flag in (true))'), await odata(s, 'flag ne true'));
});

test('text in a two-option column meets a numeric column as the answer it spells, and other text meets nothing', async () => {
  const s = await store(TEXTS);
  // The constant 7.5 of a decimal column is true as a boolean. The first column decides how the numbers 1 and 0 of the
  // two-option column are read: as numbers after a numeric column, as answers after their own.
  const spelledTrue = ['text 1', 'text true', 'text yes'];
  const spelledFalse = ['text 0', 'text false'];
  const neither = ['number', 'text 7.5', 'text 7.50', 'text abc'];
  const expected = {
    'seven eq flag': spelledTrue,
    'flag eq seven': sorted(spelledTrue, 'one'),
    'seven ne flag': sorted(spelledFalse, neither, 'one', 'zero'),
    'seven gt flag': sorted(spelledFalse, 'one', 'zero'),
    'unit eq flag': sorted(spelledTrue, 'one'),
    'unit gt flag': sorted(spelledFalse, 'zero'),
  };
  for (const [filter, rows] of Object.entries(expected)) assert.deepEqual(await odata(s, filter), rows, filter);
  assert.deepEqual(fetch(s, '<condition attribute="seven" operator="eq" valueof="flag"/>'), spelledTrue);
  assert.deepEqual(fetch(s, '<condition attribute="flag" operator="eq" valueof="seven"/>'), sorted(spelledTrue, 'one'));
  assert.deepEqual(
    fetch(s, '<condition attribute="unit" operator="gt" valueof="flag"/>'),
    sorted(spelledFalse, 'zero'),
  );
});

// An empty text and an empty list beside null: a numeric or a two-option column holds neither.
const EMPTY = { number: 7.5, one: 1, null: null, 'empty text': '', 'empty list': [] };
const NO_VALUE = ['empty list', 'empty text', 'null'];
const fetchOf = (condition) =>
  `<fetch><entity name="thing"><attribute name="name"/><filter>${condition}</filter></entity></fetch>`;

for (const column of [...NUMERIC_COLUMNS, 'flag']) {
  test(`an empty text and an empty list in the ${COLUMNS[column]} column ${column} are no value, as null is`, async () => {
    const s = await store(EMPTY);
    // 7.5 is no value of a two-option column: unequal to everything.
    const notOne = sorted(NO_VALUE, 'number');
    assert.deepEqual(await odata(s, `${column} eq null`), NO_VALUE);
    assert.deepEqual(await odata(s, `${column} ne null`), ['number', 'one']);
    assert.deepEqual(fetch(s, `<condition attribute="${column}" operator="null"/>`), NO_VALUE);
    assert.deepEqual(fetch(s, `<condition attribute="${column}" operator="not-null"/>`), ['number', 'one']);
    // A FetchXML inequality takes the rows without a value: the three of them, not null alone.
    assert.deepEqual(fetch(s, condition(column, 'ne', '1')), notOne);
    assert.deepEqual(fetch(s, condition(column, 'not-in', '1')), notOne);
    assert.deepEqual(fetch(s, condition(column, 'eq', '1')), ['one']);
    // An OData inequality with a row without a value is unknown: none of the three.
    assert.deepEqual(await odata(s, `${column} ne 1`), ['number']);
    assert.deepEqual(await odata(s, `not (${column} in (1))`), ['number']);
    // Over the Dataverse Web API both take the rows without a value.
    const literal = column === 'flag' ? 'true' : '1';
    const webApi = await s.query(
      'thing',
      { $filter: `${column} ne ${literal}`, $select: 'name' },
      { admin: true },
      undefined,
      {
        dialect: 'dataverse',
        odataNullEquality: true,
      },
    );
    assert.deepEqual(names(webApi.value), notOne);
    const fetched = s.fetchXml(fetchOf(condition(column, 'ne', literal)), { admin: true }, { dataverseWebApi: true });
    assert.deepEqual(names(fetched.entities), notOne);
    // And a not-equal comparison of two columns takes the rows without the first one.
    const compared = s.fetchXml(
      fetchOf(`<condition attribute="${column}" operator="ne" valueof="unit"/>`),
      { admin: true },
      { dataverseWebApi: true },
    );
    assert.deepEqual(names(compared.entities), notOne);
  });
}

// Text that the exact representation refuses as the literal of a request: longer than its 160 characters, digits or not,
// or an exponent beyond its bound.
const LONG_DIGITS = '7'.repeat(161);
const BEYOND = {
  number: 7.5,
  'text 7.5': '7.5',
  exact: { $type: 'DataverseNumeric', numericType: 'Decimal', value: '7.50' },
  wrapper: { value: 7.5, label: 'Seven and a half' },
  one: 1,
  two: 2,
  zero: 0,
  'text abc': 'abc',
  'long digits': LONG_DIGITS,
  'long word': 'x'.repeat(161),
  'long wrapper': { value: LONG_DIGITS, label: 'Long' },
  'large exponent': '1e129',
};
const BEYOND_ROWS = ['large exponent', 'long digits', 'long word', 'long wrapper'];
const literalRefused = { status: 400, code: 'NumericPrecisionUnsupported' };

// @test-kind unproven: Dataverse keeps no text in a decimal or a money column, so no capture can show stored text beyond the exact representation; Mirage asks such text whether it spells a number without refusing the request, so a list and a comparison with a boolean answer their other rows as they did before the column's type was read
for (const column of ['price', 'cash']) {
  test(`stored text beyond the exact representation in the ${COLUMNS[column]} column ${column} refuses neither a list nor a boolean comparison`, async () => {
    const s = await store(BEYOND);
    const seven = ['exact', 'number', 'text 7.5', 'wrapper'];
    // A number is true unless it is zero; an exact numeric and the text of a number are no answer.
    const truthy = ['number', 'one', 'two', 'wrapper'];
    const notTrue = sorted(BEYOND_ROWS, 'exact', 'text 7.5', 'text abc', 'zero');
    const expected = {
      // The text is in no list of numbers, and outside every one.
      [`${column} in (7.5, 1)`]: sorted(seven, 'one'),
      [`${column} in (7.5)`]: seven,
      [`not (${column} in (7.5, 1))`]: sorted(BEYOND_ROWS, 'text abc', 'two', 'zero'),
      [`${column} in (true)`]: truthy,
      [`${column} in (false, true)`]: sorted(truthy, 'zero'),
      [`not (${column} in (true))`]: notTrue,
      // It meets no boolean, a literal or the constant true of a two-option column, in either order.
      [`${column} eq true`]: truthy,
      [`true eq ${column}`]: truthy,
      [`${column} ne true`]: notTrue,
      [`${column} eq false`]: ['zero'],
      [`${column} ne false`]: sorted(BEYOND_ROWS, seven, 'one', 'text abc', 'two'),
      [`${column} gt false`]: truthy,
      [`${column} lt true`]: ['zero'],
      [`${column} eq yes`]: truthy,
      [`yes eq ${column}`]: truthy,
      [`${column} ne yes`]: notTrue,
      [`yes ne ${column}`]: notTrue,
    };
    for (const [filter, rows] of Object.entries(expected)) assert.deepEqual(await odata(s, filter), rows, filter);
    assert.deepEqual(fetch(s, `<condition attribute="${column}" operator="eq" valueof="yes"/>`), truthy);
    assert.deepEqual(fetch(s, `<condition attribute="yes" operator="eq" valueof="${column}"/>`), truthy);
    assert.deepEqual(fetch(s, `<condition attribute="${column}" operator="ne" valueof="yes"/>`), notTrue);
    // The same text as a literal of the request is refused as before, whatever the rows hold.
    const plain = await store();
    await assert.rejects(odata(plain, `${column} in (${LONG_DIGITS})`), literalRefused);
    await assert.rejects(odata(plain, `${column} in (1e129)`), literalRefused);
    await assert.rejects(odata(plain, `${column} eq ${LONG_DIGITS}`), literalRefused);
  });
}
