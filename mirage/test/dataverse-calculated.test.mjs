// @test-kind unproven: the local evaluator of the documented calculated-column FormulaDefinition subset; its results are not each checked against native
// Calculated columns (lib/dataverse-calculated.mjs): computed on read from the FormulaDefinition subset, one parent hop,
// unsupported formulas read null with one diagnostic, written values ignored as natively, pack override wins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EXTENSION, parseCalculatedFormula, validateCalculatedColumns } from '../lib/dataverse-calculated.mjs';
import { contractModuleFixture } from './contract-module-fixture.mjs';

const PARENT = '11111111-1111-4111-8111-111111111111';
const ITEM = '22222222-2222-4222-8222-222222222222';
const calc = (formulaDefinition, dataverseType = 'decimal') => ({
  dataverseType,
  columnMetadata: { sourceType: 1, formulaDefinition },
});

const FORMULAS = {
  // amount * quantity + parent rate
  x_total:
    '<Formula><Add><Multiply><Field Name="x_amount"/><Field Name="x_quantity"/></Multiply><Field Name="x_parentid.x_rate"/></Add></Formula>',
  x_label:
    '<Concat><Field Name="x_name"/><Constant Value=" / " Type="string"/><Field Name="x_parentid.x_name"/></Concat>',
  x_band:
    '<If><GreaterThan><Field Name="x_amount"/><Constant Value="100"/></GreaterThan><Constant Value="high" Type="string"/><Constant Value="low" Type="string"/></If>',
  x_due: '<AddDays><Field Name="x_start"/><Constant Value="10"/></AddDays>',
  x_span: '<DiffInDays><Field Name="x_start"/><Field Name="x_end"/></DiffInDays>',
  // A designer-style workflow XAML node: outside the subset.
  x_native: '<Activity><mxswa:ActivityReference AssemblyQualifiedName="Invented.EvaluateExpression"/></Activity>',
};

const mappings = {
  x_parent: {
    logicalName: 'x_parent',
    entitySet: 'x_parents',
    idColumn: 'x_parentid',
    nameColumn: 'x_name',
    fields: { x_name: { dataverseType: 'nvarchar' }, x_rate: { dataverseType: 'decimal' } },
  },
  x_item: {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    relationships: { x_parentid: { entity: 'x_parent', from: 'x_parentid', to: 'x_parentid', many: false } },
    fields: {
      x_name: { dataverseType: 'nvarchar' },
      x_amount: { dataverseType: 'decimal' },
      x_quantity: { dataverseType: 'int' },
      x_start: { dataverseType: 'datetime' },
      x_end: { dataverseType: 'datetime' },
      x_parentid: { dataverseType: 'lookup', targets: ['x_parent'] },
      x_total: calc(FORMULAS.x_total),
      x_label: calc(FORMULAS.x_label, 'nvarchar'),
      x_band: calc(FORMULAS.x_band, 'nvarchar'),
      x_due: calc(FORMULAS.x_due, 'datetime'),
      x_span: calc(FORMULAS.x_span, 'int'),
      x_native: calc(FORMULAS.x_native),
    },
  },
};
const tables = {
  x_parent: [{ x_parentid: PARENT, x_name: 'Invented parent', x_rate: 5, statecode: 0, statuscode: 1 }],
  x_item: [
    {
      x_itemid: ITEM,
      x_name: 'Invented item',
      x_amount: 150,
      x_quantity: 2,
      x_start: '2026-01-30T00:00:00.000Z',
      x_end: '2026-02-04T12:00:00.000Z',
      x_parentid: { id: PARENT, logical_name: 'x_parent', name: 'Invented parent' },
      x_total: 999,
      statecode: 0,
      statuscode: 1,
    },
  ],
};

async function setup(t, options = {}) {
  const diagnostics = [];
  const fixture = await contractModuleFixture(t, {
    mappings,
    tables,
    extension: EXTENSION,
    options: { diagnostic: (entry) => diagnostics.push(entry), ...options },
  });
  return { ...fixture, diagnostics };
}

test('supported formulas compute on read, including the one-hop parent field', async (t) => {
  const { request, json, diagnostics } = await setup(t);
  const row = await json(await request('GET', `/x_items(${ITEM})?$select=x_total,x_label,x_band,x_due,x_span`), 200);
  assert.equal(row.x_total, 305); // 150 * 2 + 5, never the stored 999
  assert.equal(row.x_label, 'Invented item / Invented parent');
  assert.equal(row.x_band, 'high');
  assert.equal(row.x_due, '2026-02-09T00:00:00Z'); // the Web API date form (computed before formatting, as every column)
  assert.equal(row.x_span, 5);
  assert.deepEqual(diagnostics, []);
});

const MONEY = { dataverseType: 'money', precision: 2, precisionSource: 2 };
const HALF = '<Multiply><Field Name="x_amount"/><Constant Value="0.5"/></Multiply>';
// The item table with a money column, a calculated one and their base columns.
function moneySetup(t) {
  const { x_item } = structuredClone(mappings);
  x_item.fields = {
    x_name: { dataverseType: 'nvarchar' },
    x_amount: { dataverseType: 'decimal', precision: 5 },
    x_price: MONEY,
    x_price_base: MONEY,
    x_half: { ...calc(HALF, 'money'), precision: 2, precisionSource: 2 },
    x_half_base: MONEY,
  };
  return contractModuleFixture(t, { mappings: { x_item }, tables: { x_item: [] }, extension: EXTENSION });
}

// @test-kind observation: recorded in a hosted organization, 2026-12-24, two agreeing runs: a calculated money column of precision 2 and PrecisionSource 2 in rows of the base currency, read as value, formatted value and base column; restated on an invented table
test('a calculated money value is not rounded, only its formatted value is, and it has no base amount', async (t) => {
  const { request, json } = await moneySetup(t);
  const formatted = 'x_half@OData.Community.Display.V1.FormattedValue';
  for (const [x_amount, half, text] of [
    [0.25, 0.125, '$0.13'],
    [1.25, 0.625, '$0.63'],
    [2.01, 1.005, '$1.01'],
  ]) {
    const body = { x_name: 'Money', x_amount, x_price: x_amount };
    const row = await json(
      await request('POST', '/x_items', body, { Prefer: 'return=representation,odata.include-annotations="*"' }),
      201,
    );
    assert.deepEqual([row.x_half, row[formatted], row.x_half_base], [half, text, null]);
    assert.equal(row.x_price_base, x_amount, 'an ordinary money column has its base amount');
    const found = await json(await request('GET', `/x_items?$select=x_half&$filter=x_half eq ${half}`), 200);
    assert.equal(found.value.length, 1, 'a filter compares the value that is not rounded');
  }
});

test('calculated capability descriptions skip column scans when no overrides can establish behaviour', async (t) => {
  const { api, store } = await setup(t);
  const original = store.fieldDefinitions;
  let reads = 0;
  store.fieldDefinitions = function (...args) {
    reads++;
    return original.apply(this, args);
  };
  try {
    assert.equal(api.calculatedColumns.describe().level, 'contract');
  } finally {
    store.fieldDefinitions = original;
  }
  assert.equal(reads, 0);
});

test('an unsupported formula reads null and reports CALCULATED_UNSUPPORTED once per column', async (t) => {
  const { request, json, diagnostics } = await setup(t);
  for (let index = 0; index < 2; index += 1) {
    const row = await json(await request('GET', `/x_items(${ITEM})?$select=x_native`), 200);
    assert.equal(row.x_native, null);
  }
  await json(await request('GET', '/x_items?$select=x_native'), 200);
  const reported = diagnostics.filter((entry) => entry.code === 'CALCULATED_UNSUPPORTED');
  assert.equal(reported.length, 1);
  assert.equal(reported[0].table, 'x_item');
  assert.equal(reported[0].column, 'x_native');
});

// @test-kind observation: native capture 2026-11-23 (paqvilo-developer feedback-251-252-parity q1-webapi-1795451274669.json, q1-webapi-empty-patch-1795451318078.json, q1-portal-q1-lookup-set-by-backend-1795452046769.json): a write that includes a calculated column answers 204 and ignores its value; an update with only it advances modifiedon and versionnumber like an empty update
test('a write that includes a calculated column ignores its value, as the platform does', async (t) => {
  const { request, json, store, diagnostics } = await setup(t);
  const control = await request('POST', '/x_items', { x_name: 'Control' });
  const created = await request('POST', '/x_items', { x_name: 'Ignored', x_total: 1 });
  assert.equal(created.status, control.status, await created.clone().text());
  const row = store.state.tables.x_item.find((entry) => entry.x_name === 'Ignored');
  assert.ok(row, 'the row was created');
  assert.equal(Object.hasOwn(row, 'x_total'), false, 'the written value was not stored');
  const rowOf = () => structuredClone(store.state.tables.x_item.find((entry) => entry.x_itemid === ITEM));
  const empty = await request('PATCH', `/x_items(${ITEM})`, {});
  const afterEmpty = rowOf();
  const updated = await request('PATCH', `/x_items(${ITEM})`, { x_band: 'low' });
  assert.equal(updated.status, empty.status, await updated.clone().text());
  const after = rowOf();
  assert.ok(Number(after.versionnumber) > Number(afterEmpty.versionnumber), 'the update takes the next row version');
  const unchanged = (value) =>
    Object.fromEntries(
      Object.entries(value).filter(([key]) => !['versionnumber', 'modifiedon', 'modifiedby'].includes(key)),
    );
  assert.deepEqual(unchanged(after), unchanged(afterEmpty), 'no stored column changed');
  const read = await json(await request('GET', `/x_items(${ITEM})?$select=x_band`), 200);
  assert.notEqual(read.x_band, 'low', 'the read is computed, not the written value');
  const ignored = diagnostics.filter((entry) => entry.code === 'CALCULATED_WRITE_IGNORED');
  assert.deepEqual(ignored.map(({ table, column }) => [table, column]).sort(), [
    ['x_item', 'x_band'],
    ['x_item', 'x_total'],
  ]);
});

test('a pack calculatedColumns function wins over the evaluator', async (t) => {
  const { request, json, diagnostics } = await setup(t, {
    calculatedColumns: {
      'x_item.x_total': (row, ctx) => row.x_amount + ctx.related('x_parentid').x_rate * 100,
      'x_item.x_native': () => 42,
    },
  });
  const row = await json(await request('GET', `/x_items(${ITEM})?$select=x_total,x_native`), 200);
  assert.equal(row.x_total, 650);
  assert.equal(row.x_native, 42);
  assert.deepEqual(diagnostics, []);
});

test('validateCalculatedColumns, the parser and describe', () => {
  assert.throws(() => validateCalculatedColumns({ total: () => 1 }), /<table>\.<column>/);
  assert.throws(() => validateCalculatedColumns({ 'x_item.x_total': async () => 1 }), /synchronous/);
  assert.equal(typeof validateCalculatedColumns({ 'X_Item.X_Total': () => 1 })['x_item.x_total'], 'function');
  assert.match(parseCalculatedFormula('').unsupported, /no FormulaDefinition/);
  assert.match(parseCalculatedFormula('<Field Name="a.b.c"/>').unsupported, /one-hop/);
  assert.equal(
    parseCalculatedFormula('<Divide><Constant Value="1"/><Constant Value="0"/></Divide>').ast.kind,
    'divide',
  );
  const record = EXTENSION.describe();
  assert.equal(record.level, 'contract');
  assert.deepEqual(record.requires, ['metadata:FormulaDefinition']);
  assert.ok(record.operations.includes('If') && record.operations.includes('AddDays'));
});

test('describe(api) is behaviour only when the pack overrides cover every calculated column', async (t) => {
  const partial = await setup(t, { calculatedColumns: { 'x_item.x_total': () => 1 } });
  assert.equal(partial.api.calculatedColumns.describe().level, 'contract');
  const all = Object.fromEntries(Object.keys(FORMULAS).map((column) => [`x_item.${column}`, () => 1]));
  const covered = await setup(t, { calculatedColumns: all });
  assert.equal(covered.api.calculatedColumns.describe().level, 'behaviour');
});

test('a pack override that mutates ctx.related leaves the stored parent unchanged', async (t) => {
  const { request, json, store } = await setup(t, {
    calculatedColumns: {
      'x_item.x_total': (row, ctx) => {
        const parent = ctx.related('x_parentid');
        parent.x_rate = 1000;
        return parent.x_rate;
      },
    },
  });
  const row = await json(await request('GET', `/x_items(${ITEM})?$select=x_total`), 200);
  assert.equal(row.x_total, 1000);
  assert.equal(store.state.tables.x_parent[0].x_rate, 5);
});

test('a 10,000-deep formula reads null with CALCULATED_UNSUPPORTED, never 500', async (t) => {
  const deep = `${'<Add>'.repeat(10000)}<Constant Value="1"/><Constant Value="2"/>${'</Add>'.repeat(10000)}`;
  assert.match(parseCalculatedFormula(deep).unsupported, /deeper than 64/);
  const nested = structuredClone(mappings);
  nested.x_item.fields.x_native = calc(deep);
  const diagnostics = [];
  const { request, json } = await contractModuleFixture(t, {
    mappings: nested,
    tables,
    extension: EXTENSION,
    options: { diagnostic: (entry) => diagnostics.push(entry) },
  });
  const row = await json(await request('GET', `/x_items(${ITEM})?$select=x_native`), 200);
  assert.equal(row.x_native, null);
  assert.match(diagnostics.find((entry) => entry.column === 'x_native').message, /deeper than 64/);
});
