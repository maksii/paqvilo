// Formula columns (lib/dataverse-formula.mjs): SourceType 3 columns read through the Power Fx evaluator, pack override wins,
// one diagnostic per column when the value is not available, written values ignored.
// @test-kind contract: Paqvilo's own formula column design; each column is computed once and a cycle reads null.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EXTENSION, validateFormulaColumns } from '../lib/dataverse-formula.mjs';
import { createPowerFxEvaluator } from '../lib/canvas-power-fx.mjs';
import { contractModuleFixture } from './contract-module-fixture.mjs';
import { envelope, pair, valueEl } from './support/soap-requests.mjs';

const ITEM = '66666666-6666-4666-8666-666666666666';
const FORMULAS = {
  x_total: 'x_amount * x_quantity',
  x_label: 'x_name & " / invented"',
};
const formula = (formulaDefinition, dataverseType = 'decimal') => ({
  dataverseType,
  columnMetadata: { sourceType: 3, formulaDefinition },
});

const mappings = {
  x_item: {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    fields: {
      x_name: { dataverseType: 'nvarchar' },
      x_amount: { dataverseType: 'decimal' },
      x_quantity: { dataverseType: 'int' },
      x_total: formula(FORMULAS.x_total),
      x_label: formula(FORMULAS.x_label, 'nvarchar'),
    },
  },
};
const tables = {
  x_item: [{ x_itemid: ITEM, x_name: 'Invented item', x_amount: 4, x_quantity: 2, statecode: 0, statuscode: 1 }],
};

// A synchronous stub engine: answers 8 for x_total and a text for x_label, records each call.
const stub = (calls = []) => ({
  evaluateSync: (expression, options) => {
    calls.push({ expression, options });
    return { value: expression === FORMULAS.x_total ? 8 : 'Invented item / invented' };
  },
  describe: () => ({
    name: 'stub-power-fx',
    level: 'behaviour',
    operations: [{ name: 'evaluateSync', level: 'behaviour' }],
  }),
});

// The fixture returns the server handle, so the installed API (which carries api.formulaColumns) is captured here.
async function setup(t, options = {}, providers = null, layout = { mappings, tables }) {
  const diagnostics = [];
  const captured = {};
  const extension = {
    ...EXTENSION,
    install: (api, opts) => {
      captured.api = api;
      return EXTENSION.install(api, opts);
    },
  };
  const fixture = await contractModuleFixture(t, {
    mappings: layout.mappings,
    tables: layout.tables,
    extension,
    providers,
    options: { diagnostic: (entry) => diagnostics.push(entry), ...options },
  });
  return { ...fixture, diagnostics, installed: captured.api };
}

test('the default evaluator (the core Power Fx engine) computes formula columns', async (t) => {
  const { request, json, diagnostics, installed } = await setup(t);
  assert.equal(installed.formulaColumns.describe().level, 'behaviour', 'the core engine answers synchronously');
  const row = await json(await request('GET', `/x_items(${ITEM})`), 200);
  assert.equal(row.x_total, 8);
  assert.equal(row.x_label, 'Invented item / invented');
  assert.equal(diagnostics.length, 0);
});

test('formula capability descriptions skip column scans when the evaluator already establishes behaviour', async (t) => {
  const { installed, store } = await setup(t);
  const original = store.fieldDefinitions;
  let reads = 0;
  store.fieldDefinitions = function (...args) {
    reads++;
    return original.apply(this, args);
  };
  try {
    assert.equal(installed.formulaColumns.describe().level, 'behaviour');
  } finally {
    store.fieldDefinitions = original;
  }
  assert.equal(reads, 0);
});

test('formula columns read null with one FORMULA_NOT_EVALUATED per column under the disabled engine', async (t) => {
  const { request, json, diagnostics, installed } = await setup(t, {
    evaluator: createPowerFxEvaluator({ engine: false }),
  });
  assert.equal(installed.formulaColumns.describe().level, 'contract');
  await json(await request('GET', `/x_items(${ITEM})`), 200);
  const row = await json(await request('GET', `/x_items(${ITEM})`), 200);
  assert.equal(row.x_total, null);
  assert.equal(row.x_label, null);
  const reported = diagnostics.filter((entry) => entry.code === 'FORMULA_NOT_EVALUATED');
  assert.equal(reported.length, 2);
  assert.deepEqual(reported.map((entry) => entry.column).sort(), ['x_label', 'x_total']);
  assert.match(reported[0].message, /disabled/);
});

test('a synchronous evaluator supplies the value and receives the formula, symbols and the stored row', async (t) => {
  const calls = [];
  const { request, json, diagnostics, installed } = await setup(t, { evaluator: stub(calls) });
  assert.equal(installed.formulaColumns.describe().level, 'behaviour');
  const row = await json(await request('GET', `/x_items(${ITEM})`), 200);
  assert.equal(row.x_total, 8);
  assert.equal(row.x_label, 'Invented item / invented');
  assert.equal(diagnostics.length, 0);
  const total = calls.find((call) => call.expression === FORMULAS.x_total);
  assert.equal(total.options.principal, null, 'formula columns compute as the system user, not the caller');
  assert.equal(total.options.symbols.table, 'x_item');
  assert.equal(total.options.values.x_itemid, ITEM);
});

test("without an evaluator option, the host's api.providers.powerFx answers the formula column", async (t) => {
  const { request, json, diagnostics } = await setup(t, {}, { powerFx: stub() });
  const row = await json(await request('GET', `/x_items(${ITEM})`), 200);
  assert.equal(row.x_total, 8);
  assert.equal(row.x_label, 'Invented item / invented');
  assert.equal(diagnostics.length, 0);
});

test('an evaluator failure or a missing value reads null with one diagnostic naming the cause', async (t) => {
  const failing = {
    evaluateSync: (expression) => {
      if (expression === FORMULAS.x_total) throw new Error('invented failure');
      return {};
    },
    describe: () => ({ level: 'behaviour' }),
  };
  const { request, json, diagnostics } = await setup(t, { evaluator: failing });
  await json(await request('GET', `/x_items(${ITEM})`), 200);
  const row = await json(await request('GET', `/x_items(${ITEM})`), 200);
  assert.equal(row.x_total, null);
  assert.equal(row.x_label, null);
  assert.equal(diagnostics.length, 2);
  assert.match(diagnostics.find((entry) => entry.column === 'x_total').message, /invented failure/);
  assert.match(diagnostics.find((entry) => entry.column === 'x_label').message, /did not return \{ value \}/);
});

test('a pack formulaColumns function wins over the evaluator', async (t) => {
  const calls = [];
  const { request, json } = await setup(t, {
    evaluator: stub(calls),
    formulaColumns: { 'x_item.x_total': (row) => row.x_amount * 10 },
  });
  const row = await json(await request('GET', `/x_items(${ITEM})`), 200);
  assert.equal(row.x_total, 40);
  assert.equal(row.x_label, 'Invented item / invented');
  assert.equal(
    calls.some((call) => call.expression === FORMULAS.x_total),
    false,
  );
});

// The table and the rows of the recording: a kind, a decimal and a second decimal, each of them blank in some rows.
const RECORDED = {
  x_twice: ['x_num * 2', 'decimal'],
  x_mark: ['Concatenate(x_kind, "-x")', 'nvarchar'],
  x_next: ['x_twice + 1', 'decimal'],
  x_sum: ['x_num + x_amount', 'decimal'],
  x_share: ['x_amount / x_num', 'decimal'],
  x_positive: ['If(x_num > 0, x_num)', 'decimal'],
  x_upper: ['Upper(x_kind)', 'nvarchar'],
  x_above: ['x_num > 0', 'bit'],
  x_checked: ['If(x_num > 0, x_num, Error({Kind: ErrorKind.Custom, Message: "not above zero"}))', 'decimal'],
};
const RECORDED_ROWS = [
  ['beta', 5, 10],
  ['Alpha', 0, 7],
  [null, null, null],
  [null, -3, null],
  ['alpha', 2, null],
  [null, null, 4.5],
];
const rowId = (index) => ITEM.replace(/6$/, String(index + 1));
function recordedSetup(t) {
  const fields = {
    x_name: { dataverseType: 'nvarchar' },
    x_kind: { dataverseType: 'nvarchar' },
    x_num: { dataverseType: 'decimal' },
    x_amount: { dataverseType: 'decimal' },
  };
  for (const [name, [text, type]] of Object.entries(RECORDED)) fields[name] = formula(text, type);
  return setup(t, {}, null, {
    mappings: { x_item: { ...mappings.x_item, fields } },
    tables: {
      x_item: RECORDED_ROWS.map(([x_kind, x_num, x_amount], index) => ({
        x_itemid: rowId(index),
        x_name: `row ${index + 1}`,
        x_kind,
        x_num,
        x_amount,
        statecode: 0,
        statuscode: 1,
      })),
    },
  });
}

// @test-kind observation: recorded in a hosted organization, 2026-12-24, two agreeing runs: create, update, upsert, PUT and DELETE of the property, the three bulk messages and the SOAP messages Create and Update, each with a value for formula columns, and the rows read back; restated on an invented table
test('every write of a formula column succeeds, ignores its value and is reported once', async (t) => {
  const { request, json, server, bearer, store, diagnostics } = await recordedSetup(t);
  const quiet = { prefer: 'return=minimal' };
  const named = (name) => store.state.tables.x_item.find((row) => row.x_name === name);
  const values = async (name) => {
    const row = await json(await request('GET', `/x_items(${named(name).x_itemid})`), 200);
    return [row.x_twice, row.x_upper, row.x_above];
  };
  const written = { x_twice: 99, x_upper: 'written', x_above: false };
  const status = async (method, path, body) => (await request(method, path, body, quiet)).status;
  assert.equal(await status('POST', '/x_items', { x_name: 'created', x_kind: 'a', x_num: 4, ...written }), 204);
  assert.deepEqual(await values('created'), [8, 'A', true]);
  assert.equal(await status('POST', '/x_items', { x_name: 'null', x_num: 4, x_twice: null }), 204);
  assert.deepEqual(await values('null'), [8, '', true]);

  const row = `/x_items(${rowId(0)})`;
  assert.equal(await status('PATCH', row, written), 204);
  assert.deepEqual(await values('row 1'), [10, 'BETA', true]);
  assert.equal(await status('PATCH', row, { x_num: 6, x_twice: 99 }), 204);
  assert.deepEqual(await values('row 1'), [12, 'BETA', true], 'the source column of the same write changes');
  assert.equal(await status('PUT', `${row}/x_twice`, { value: 99 }), 204);
  assert.equal(await status('DELETE', `${row}/x_twice`), 204);
  assert.deepEqual(await values('row 1'), [12, 'BETA', true]);
  assert.equal(await status('PATCH', `/x_items(${rowId(8)})`, { x_name: 'upserted', x_num: 1, ...written }), 204);
  assert.deepEqual(await values('upserted'), [2, '', true]);

  const type = 'Microsoft.Dynamics.CRM.x_item';
  const bulk = (message, targets) =>
    status('POST', `/x_items/Microsoft.Dynamics.CRM.${message}`, {
      Targets: targets.map((target) => ({ '@odata.type': type, ...target })),
    });
  assert.equal(await bulk('CreateMultiple', [{ x_name: 'bulk', x_num: 1, ...written }]), 200);
  assert.equal(await bulk('UpdateMultiple', [{ x_itemid: named('bulk').x_itemid, x_num: 2, ...written }]), 204);
  assert.deepEqual(await values('bulk'), [4, '', true]);
  const upsert = { x_itemid: rowId(7), x_name: 'bulk upsert', x_num: 3, ...written };
  assert.equal(await bulk('UpsertMultiple', [upsert]), 204);
  assert.deepEqual(await values('bulk upsert'), [6, '', true]);

  const soap = async (message, attributes, id = '00000000-0000-0000-0000-000000000000') => {
    const pairs = attributes.map(([key, kind, value]) => pair(key, valueEl(kind, value))).join('');
    const answer = await fetch(`${server.origin}/XRMServices/2011/Organization.svc/web`, {
      method: 'POST',
      headers: {
        authorization: bearer,
        'content-type': 'text/xml; charset=utf-8',
        SOAPAction: `http://schemas.microsoft.com/xrm/2011/Contracts/Services/IOrganizationService/${message}`,
      },
      body: envelope(
        `<${message} xmlns="http://schemas.microsoft.com/xrm/2011/Contracts/Services"><entity><a:Attributes>${pairs}</a:Attributes><a:Id>${id}</a:Id><a:LogicalName>x_item</a:LogicalName></entity></${message}>`,
      ),
    });
    assert.equal(answer.status, 200, await answer.text());
  };
  const ignored = ['x_twice', 'c:decimal', '99'];
  await soap('Create', [['x_name', 'c:string', 'soap'], ['x_num', 'c:decimal', '1'], ignored]);
  assert.deepEqual(await values('soap'), [2, '', true]);
  await soap('Update', [['x_num', 'c:decimal', '2'], ignored], named('soap').x_itemid);
  assert.deepEqual(await values('soap'), [4, '', true]);

  assert.equal(
    store.state.tables.x_item.some((stored) => Object.keys(written).some((name) => Object.hasOwn(stored, name))),
    false,
    'no value of a formula column is stored',
  );
  const reported = diagnostics.filter((entry) => entry.code === 'FORMULA_WRITE_IGNORED');
  assert.deepEqual(reported.map((entry) => entry.column).sort(), ['x_above', 'x_twice', 'x_upper']);
});

// @test-kind observation: recorded in a hosted organization, 2026-12-24, two agreeing runs: the values of nine formula columns over six rows with blank inputs, their order, filters and aggregates; restated on an invented table
test('a blank input counts as zero or empty text in values, filters, order and aggregates', async (t) => {
  const { request, json } = await recordedSetup(t);
  const read = async (query) => (await json(await request('GET', `/x_items?${query}`), 200)).value;
  const rows = await read('$orderby=x_name');
  const columns = Object.keys(RECORDED);
  assert.deepEqual(
    rows.map((row) => columns.map((name) => row[name])),
    [
      [10, 'beta-x', 11, 15, 2, 5, 'BETA', true, 5],
      [0, 'Alpha-x', 1, 7, null, null, 'ALPHA', false, null],
      [0, '-x', 1, 0, null, null, '', false, null],
      [-6, '-x', -5, -3, 0, null, '', false, null],
      [4, 'alpha-x', 5, 2, 0, 2, 'ALPHA', true, 2],
      [0, '-x', 1, 4.5, null, null, '', false, null],
    ],
  );
  const count = async (filter) => (await read(`$select=x_name&$filter=${filter}`)).length;
  for (const column of ['x_twice', 'x_mark', 'x_above']) assert.equal(await count(`${column} eq null`), 0, column);
  assert.equal(await count('x_twice eq 0'), 3);
  assert.equal(await count('x_share eq null'), 3);
  const shares = async (order) => (await read(`$select=x_share&$orderby=x_share ${order}`)).map((row) => row.x_share);
  assert.deepEqual(await shares('asc'), [null, null, null, 0, 0, 2]);
  assert.deepEqual(await shares('desc'), [2, 0, 0, null, null, null]);

  const aggregate = async (column) => {
    const attributes = ['sum', 'min', 'max', 'avg', 'countcolumn']
      .map((kind) => `<attribute name="${column}" alias="a_${kind}" aggregate="${kind}"/>`)
      .join('');
    const fetchXml = `<fetch aggregate="true"><entity name="x_item">${attributes}</entity></fetch>`;
    const [row] = await read(`fetchXml=${encodeURIComponent(fetchXml)}`);
    return ['sum', 'min', 'max', 'avg', 'countcolumn'].map((kind) => row[`a_${kind}`]);
  };
  assert.deepEqual(await aggregate('x_twice'), [8, -6, 10, 1.3333333333, 6]);
  assert.deepEqual(await aggregate('x_positive'), [7, 2, 5, 3.5, 2]);
  const groups = await read('$apply=groupby((x_twice),aggregate($count as rows))');
  assert.equal(groups.find((group) => group.x_twice === 0).rows, 3);
});

test('describe is contract without an evaluator that answers, behaviour when it answers synchronously or overrides cover every column', async (t) => {
  assert.equal(EXTENSION.describe().level, 'contract');
  assert.deepEqual(EXTENSION.describe().requires, ['provider:power-fx']);
  // The installed levels of the core, disabled and synchronous engines are asserted by the cases that install them above.
  const disabled = createPowerFxEvaluator({ engine: false });
  assert.equal(
    (
      await setup(t, { evaluator: disabled, formulaColumns: { 'x_item.x_total': () => 1 } })
    ).installed.formulaColumns.describe().level,
    'contract',
  );
  const covered = await setup(t, {
    evaluator: disabled,
    formulaColumns: { 'x_item.x_total': () => 1, 'x_item.x_label': () => 'a' },
  });
  assert.equal(covered.installed.formulaColumns.describe().level, 'behaviour');
});

test('an async evaluator never flips the level to behaviour', async (t) => {
  const engine = createPowerFxEvaluator({ adapter: { evaluate: async () => ({ value: 1 }) } });
  const { installed, request, json, diagnostics } = await setup(t, { evaluator: engine });
  assert.equal(installed.formulaColumns.describe().level, 'contract');
  await json(await request('GET', `/x_items(${ITEM})`), 200);
  const row = await json(await request('GET', `/x_items(${ITEM})`), 200);
  assert.equal(row.x_total, null);
  assert.equal(diagnostics.find((entry) => entry.column === 'x_total').code, 'FORMULA_NOT_EVALUATED');
});

test('a Power Fx adapter with a synchronous evaluate, registered through createPowerFxEvaluator, supplies the values', async (t) => {
  const engine = createPowerFxEvaluator({
    adapter: { evaluate: (expression) => ({ value: expression === FORMULAS.x_total ? 12 : 'text' }) },
  });
  const { request, json, diagnostics, installed } = await setup(t, { evaluator: engine });
  const row = await json(await request('GET', `/x_items(${ITEM})`), 200);
  assert.equal(row.x_total, 12);
  assert.equal(row.x_label, 'text');
  assert.equal(diagnostics.length, 0);
  assert.equal(installed.formulaColumns.describe().level, 'behaviour');
});

test("validateFormulaColumns accepts '<table>.<column>' synchronous functions only", () => {
  assert.throws(() => validateFormulaColumns({ 'bad key': () => 1 }), /<table>\.<column>/);
  assert.throws(() => validateFormulaColumns({ 'x_item.x_total': async () => 1 }), /synchronous/);
  assert.deepEqual(Object.keys(validateFormulaColumns({ 'X_Item.X_Total': () => 1 })), ['x_item.x_total']);
  assert.deepEqual(validateFormulaColumns(undefined), {});
});

// A table with a decimal amount and the given formula columns; the row's id is `id`.
const layoutOf = (logicalName, formulas, id) => ({
  mappings: {
    [logicalName]: {
      logicalName,
      entitySet: `${logicalName}s`,
      idColumn: `${logicalName}id`,
      nameColumn: 'x_name',
      fields: {
        x_name: { dataverseType: 'nvarchar' },
        x_amount: { dataverseType: 'decimal' },
        ...Object.fromEntries(Object.entries(formulas).map(([name, text]) => [name, formula(text)])),
      },
    },
  },
  tables: { [logicalName]: [{ [`${logicalName}id`]: id, x_name: 'Invented row', x_amount: 4 }] },
});
// The core engine, with the formula text of each evaluation recorded.
const counting = (expressions = []) => {
  const engine = createPowerFxEvaluator();
  return {
    evaluateSync: (expression, options) => {
      expressions.push(expression);
      return engine.evaluateSync(expression, options);
    },
    describe: () => engine.describe(),
  };
};
const CYCLE = '77777777-7777-4777-8777-7777777777d1';
const CHAIN = '77777777-7777-4777-8777-7777777777d2';
const DEEP = '77777777-7777-4777-8777-7777777777d3';
// x_a and x_b reference each other `refs` times each, as a sum.
const cycleLayout = (refs) =>
  layoutOf(
    'x_cycle',
    {
      x_a: Array.from({ length: refs }, () => 'x_b').join(' + '),
      x_b: Array.from({ length: refs }, () => 'x_a').join(' + '),
    },
    CYCLE,
  );

// One top-level computation of a column of the table's first row, as the store's seam starts it for a read.
const computeColumnOf = (store, logical, column) =>
  store.computedProviders
    .get('dataverse-formula')
    .compute(logical, column, { row: { ...store.tableRows(logical)[0] } });

test('a circular pair of formula columns reads null with one FORMULA_CIRCULAR_REFERENCE per column', async (t) => {
  const { request, json, diagnostics } = await setup(t, { evaluator: counting() }, null, cycleLayout(2));
  const row = await json(await request('GET', `/x_cycles(${CYCLE})?$select=x_a`), 200);
  assert.equal(row.x_a, null);
  const circular = diagnostics.filter((entry) => entry.code === 'FORMULA_CIRCULAR_REFERENCE');
  assert.deepEqual(circular.map((entry) => entry.column).sort(), ['x_a', 'x_b']);
  assert.ok(circular.every((entry) => entry.severity === 'warning'));
});

test('a circular pair of four references computes each column at most once and reads null', async (t) => {
  const expressions = [];
  const { store, diagnostics } = await setup(t, { evaluator: counting(expressions) }, null, cycleLayout(4));
  assert.equal(computeColumnOf(store, 'x_cycle', 'x_a'), null);
  assert.ok(diagnostics.some((entry) => entry.code === 'FORMULA_CIRCULAR_REFERENCE' && entry.column === 'x_a'));
  assert.equal(new Set(expressions).size, expressions.length, 'each formula column is evaluated at most once');
});

test('a non-circular chain keeps its value and evaluates each formula column once per computation', async (t) => {
  const expressions = [];
  const layout = layoutOf('x_chain', { x_c: 'x_amount', x_b: 'x_c + x_c', x_a: 'x_b + x_b' }, CHAIN);
  const { store, diagnostics } = await setup(t, { evaluator: counting(expressions) }, null, layout);
  assert.equal(computeColumnOf(store, 'x_chain', 'x_a'), 16);
  assert.equal(diagnostics.length, 0);
  assert.equal(new Set(expressions).size, expressions.length, 'each formula column is evaluated at most once');
});

test('a chain of more than ten formula columns reads null with the depth diagnostic', async (t) => {
  const formulas = Object.fromEntries(
    Array.from({ length: 12 }, (_, k) => [`x_z${k}`, k === 11 ? 'x_amount' : `x_z${k + 1}`]),
  );
  const { request, json, diagnostics } = await setup(
    t,
    { evaluator: counting() },
    null,
    layoutOf('x_deep', formulas, DEEP),
  );
  const row = await json(await request('GET', `/x_deeps(${DEEP})?$select=x_z0`), 200);
  assert.equal(row.x_z0, null);
  assert.ok(diagnostics.some((entry) => /more than 10 chained/.test(entry.message)));
});

// Regression: the store's read copy holds every formula column as a lazy getter; copying it inside one computation started
// each other formula column nested inside it, so a table of more than ten formula columns read the later ones null with
// FORMULA_NOT_EVALUATED (chain depth).
test('a table of more than ten independent formula columns computes every one; a pack function still reads the others', async (t) => {
  const MANY = '77777777-7777-4777-8777-7777777777d4';
  const formulas = Object.fromEntries(
    Array.from({ length: 14 }, (_, i) => [`x_f${String(i).padStart(2, '0')}`, `x_amount * ${i}`]),
  );
  const layout = layoutOf('x_many', formulas, MANY);
  const { request, json, diagnostics } = await setup(
    t,
    { formulaColumns: { 'x_many.x_f13': (row) => row.x_f12 + 1 } },
    null,
    layout,
  );
  const row = await json(await request('GET', `/x_manys(${MANY})`), 200);
  assert.deepEqual(
    Object.keys(formulas).map((name) => row[name]),
    [0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44, 48, 49],
  );
  assert.deepEqual(diagnostics, []);
});
