// @test-kind contract: the fixture checks report rows that a Dataverse write refuses or would store differently, and only where the export declares the rule
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applySolutionData, importSolutionData } from '../lib/solution-data.mjs';
import {
  fieldIndexFromMappings,
  formatViolations,
  mergeDataset,
  schemaFieldIndex,
  schemaViolations,
} from '../fixtures.mjs';

const column = (name, type, extra = '') =>
  `<attribute PhysicalName="${name}"><Type>${type}</Type><Name>${name}</Name><LogicalName>${name}</LogicalName>${extra}</attribute>`;
const labels = (text) => `<labels><label description="${text}" languagecode="1033" /></labels>`;
const STATE = `<optionset Name="x_state"><OptionSetType>state</OptionSetType><states><state value="0" defaultstatus="1" invariantname="Active">${labels('Active')}</state><state value="1" defaultstatus="2" invariantname="Inactive">${labels('Inactive')}</state></states></optionset>`;
const STATUS = `<optionset Name="x_status"><OptionSetType>status</OptionSetType><statuses><status value="1" state="0">${labels('Open')}</status><status value="2" state="1">${labels('Closed')}</status></statuses></optionset>`;
const COLOURS = `<optionset Name="x_colour"><OptionSetType>picklist</OptionSetType><options><option value="1">${labels('Red')}</option><option value="2">${labels('Blue')}</option></options></optionset>`;
const COLUMNS = [
  column('x_orderid', 'primarykey'),
  column('x_name', 'nvarchar', '<MaxLength>40</MaxLength><DisplayMask>PrimaryName</DisplayMask>'),
  column('x_code', 'nvarchar', '<MaxLength>10</MaxLength>'),
  column('x_count', 'int', '<MinValue>0</MinValue><MaxValue>100</MaxValue>'),
  column('x_serial', 'bigint'),
  column('x_price', 'decimal', '<Accuracy>2</Accuracy><MinValue>0</MinValue><MaxValue>50</MaxValue>'),
  column('x_ratio', 'float', '<Accuracy>3</Accuracy>'),
  column('x_free', 'decimal'),
  column('x_total', 'money', '<Accuracy>2</Accuracy><AccuracySource>0</AccuracySource>'),
  column('x_quote', 'money', '<Accuracy>2</Accuracy><AccuracySource>2</AccuracySource>'),
  column('x_flag', 'bit'),
  column('x_due', 'datetime'),
  column('x_colour', 'picklist', COLOURS),
  column('x_colours', 'multiselectpicklist', COLOURS),
  column('x_external', 'uniqueidentifier'),
  column('x_customer', 'customer'),
  column('ownerid', 'owner'),
  column('statecode', 'state', STATE),
  column('statuscode', 'status', STATUS),
].join('');
const key = (name, ...attributes) =>
  `<EntityKey><Name>${name}</Name><LogicalName>${name}</LogicalName><EntityKeyAttributes>${attributes.map((entry) => `<AttributeName>${entry}</AttributeName>`).join('')}</EntityKeyAttributes></EntityKey>`;
const KEYS = `<EntityKeys>${key('x_codekey', 'x_code')}${key('x_pairkey', 'x_customer', 'x_count')}</EntityKeys>`;

async function indexes(t, { columns = COLUMNS, keys = KEYS } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paqvilo-fixture-checks-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = {
    'Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    'Entities/x_order/Entity.xml': `<Entity><Name>x_order</Name><EntityInfo><entity Name="x_order"><EntitySetName>x_orders</EntitySetName><attributes>${columns}</attributes>${keys}</entity></EntityInfo></Entity>`,
  };
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  }
  const metadata = await importSolutionData([root]);
  const state = { tables: {}, mappings: {}, permissions: [], plugins: [], settings: {} };
  const applied = applySolutionData(state, metadata, { webApiTables: ['x_order'] });
  const mappings = (applied?.mappings ? applied : state).mappings;
  return {
    mappings,
    // Both sources, as a project saves them.
    saved: [schemaFieldIndex(metadata.schema, ['x_order']), fieldIndexFromMappings(mappings)].map((index) =>
      JSON.parse(JSON.stringify(index)),
    ),
  };
}

const id = (n) => `50000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const VALID = {
  x_orderid: id(1),
  x_name: 'First',
  x_code: 'K1',
  x_count: 5,
  x_serial: '9007199254740993',
  x_price: 1.25,
  x_ratio: 1.005,
  x_free: 1.23456,
  x_total: { $type: 'DataverseNumeric', numericType: 'Money', value: '900719925474099.25' },
  x_quote: 1.2345,
  x_flag: false,
  x_due: '2026-01-05T08:00:00Z',
  x_colour: 1,
  x_colours: '1,2',
  x_external: 'readable-id',
  x_customer: { id: id(9), logical_name: 'contact' },
  ownerid: { id: id(8), logical_name: 'team' },
  statecode: 0,
  statuscode: 1,
};
const check = (index, ...rows) => schemaViolations({ x_order: rows }, index);

test('valid rows, their other stored forms and empty values have no findings', async (t) => {
  const { saved } = await indexes(t);
  const empty = Object.fromEntries(Object.keys(VALID).map((name) => [name, null]));
  const rows = [
    VALID,
    { ...empty, x_orderid: id(2) },
    { ...empty, x_orderid: id(3), x_count: '', x_colours: '', statuscode: '' },
    {
      ...VALID,
      x_orderid: id(4),
      x_code: 'K4',
      x_count: 6,
      x_flag: { value: true, label: 'Yes' },
      x_colour: '2',
      x_colours: [1, { value: 2 }],
      x_due: '2026-01-05',
      x_customer: { id: id(9) },
      statecode: { value: 1, label: 'Inactive' },
      statuscode: { value: 2, label: 'Closed' },
      __simNote: 1,
      '@odata.etag': 5,
    },
    // The neighbouring double of 15.063: binary noise of a float column, not a fourth decimal.
    { ...empty, x_orderid: id(5), x_ratio: 15.062999999999999 },
  ];
  for (const index of saved) assert.deepEqual(formatViolations(check(index, ...rows)), []);
});

test('a value that its column cannot hold is reported with the column type, decimals or range', async (t) => {
  const { saved } = await indexes(t);
  const cases = [
    ['x_name', 5, 'value-type', 'nvarchar'],
    ['x_count', '5', 'value-type', 'int'],
    ['x_count', 1.5, 'value-type', 'int'],
    ['x_count', 101, 'value-range', [0, 100]],
    ['x_serial', 'many', 'value-type', 'bigint'],
    ['x_price', '1.25', 'value-type', 'decimal'],
    ['x_price', 1.234, 'value-precision', 2],
    ['x_price', 50.01, 'value-range', [0, 50]],
    ['x_ratio', 1.0005, 'value-precision', 3],
    ['x_total', 1.234, 'value-precision', 2],
    ['x_flag', 'yes', 'value-type', 'bit'],
    ['x_flag', 'true', 'value-type', 'bit'],
    ['x_flag', 1, 'value-type', 'bit'],
    ['x_due', 'soon', 'value-type', 'datetime'],
    ['x_due', '1700-01-01', 'value-range', ['1753-01-01', '9999-12-31']],
    ['x_colour', 'Red', 'value-type', 'picklist'],
    ['x_colour', true, 'value-type', 'picklist'],
    ['x_colours', '1,Blue', 'value-type', 'multiselectpicklist'],
    ['x_external', 7, 'value-type', 'uniqueidentifier'],
    ['x_customer', id(9), 'lookup-shape', '{ id, logical_name }'],
    ['ownerid', { logical_name: 'team' }, 'lookup-shape', '{ id, logical_name }'],
  ];
  for (const index of saved)
    for (const [name, value, kind, expected] of cases)
      assert.deepEqual(
        check(index, { ...VALID, [name]: value }),
        [{ table: 'x_order', column: name, kind, value, expected, rows: 1, sample: id(1) }],
        `${name} ${JSON.stringify(value)}`,
      );
});

test('wrong values of one column are one finding, and each message names the table, column, rule and row', async (t) => {
  const { saved } = await indexes(t);
  for (const index of saved) {
    const found = check(
      index,
      { ...VALID, x_count: 'a', x_price: 1.234, x_customer: id(9), statuscode: 2 },
      { ...VALID, x_orderid: id(2), x_code: ' k1', x_count: 'b' },
      { ...VALID, x_orderid: id(3), x_code: 'k1 ', x_count: 500 },
    );
    assert.deepEqual(formatViolations(found), [
      `x_order.statuscode: status 2 belongs to state 1, not to state 0 (1 rows, e.g. ${id(1)})`,
      `x_order.x_code: alternate key x_codekey has the value ["K1"] more than once (2 rows, e.g. ${id(1)})`,
      `x_order.x_count: value 500 outside range 0 to 100 (1 rows, e.g. ${id(3)})`,
      `x_order.x_count: value "a" is not a valid int value (2 rows, e.g. ${id(1)})`,
      `x_order.x_customer: value "${id(9)}" is not a lookup reference { id, logical_name } (1 rows, e.g. ${id(1)})`,
      `x_order.x_price: value 1.234 has more than 2 decimals (1 rows, e.g. ${id(1)})`,
    ]);
  }
});

test('a status reason must belong to the state of its row, which is active when the row omits it', async (t) => {
  const { saved } = await indexes(t);
  const { statecode: _state, ...open } = VALID;
  for (const index of saved) {
    const states = (row) => check(index, row).map(({ kind, value, state, expected }) => [kind, value, state, expected]);
    assert.deepEqual(states({ ...VALID, statuscode: 2 }), [['status-state', 2, 0, 1]]);
    assert.deepEqual(states({ ...VALID, statecode: 1 }), [['status-state', 1, 1, 0]]);
    assert.deepEqual(states({ ...open, statuscode: 2 }), [['status-state', 2, 0, 1]]);
    assert.deepEqual(states({ ...open, statuscode: 1 }), []);
    assert.deepEqual(states({ ...VALID, statecode: null, statuscode: 2 }), []);
    // The table is a partial export, which cannot rule out another choice.
    assert.deepEqual(states({ ...VALID, statuscode: 77 }), []);
    index.tables.x_order.schemaComplete = true;
    index.tables.x_order.fields.statuscode = [
      [1, 'Open'],
      [2, 'Closed'],
    ];
    assert.deepEqual(
      check(index, { ...VALID, statuscode: 77 }).map(({ kind, value }) => [kind, value]),
      [['option-value', 77]],
    );
  }
});

test('an alternate key is compared as a write compares it: folded text, whole tuples and one record per ID', async (t) => {
  const { saved } = await indexes(t);
  const row = (n, values) => ({ x_orderid: id(n), ...values });
  const customer = (value) => ({ id: value, logical_name: 'contact' });
  for (const index of saved) {
    const keys = (...rows) =>
      check(index, ...rows).map(({ column: name, kind, key: used, value, rows: count, sample }) => [
        name,
        kind,
        used,
        value,
        count,
        sample,
      ]);
    assert.deepEqual(keys(row(1, { x_code: 'É1' }), row(2, { x_code: 'e1 ' }), row(3, { x_code: 'E2' })), [
      ['x_code', 'duplicate-key', 'x_codekey', ['É1'], 2, id(1)],
    ]);
    assert.deepEqual(
      keys(
        row(1, { x_customer: customer(id(9)), x_count: 1 }),
        row(2, { x_customer: customer(`{${id(9)}}`), x_count: 1 }),
        row(3, { x_customer: customer(id(9)), x_count: 2 }),
        row(4, { x_customer: customer(id(9)), x_count: null }),
        row(5, { x_customer: customer(id(9)) }),
      ),
      [['x_customer+x_count', 'duplicate-key', 'x_pairkey', [id(9), 1], 2, id(1)]],
    );
    assert.deepEqual(keys(row(1, { x_code: 'A' }), row(1, { x_code: 'A' })), [], 'one ID is one record');
    assert.equal(keys({ x_code: 'A' }, { x_code: 'A' })[0][4], 2, 'rows without an ID are separate records');
  }
});

test('an index without a fact skips its check: undeclared rules and inactive keys', async (t) => {
  const bad = { ...VALID, x_name: 5, x_count: 'a', x_price: 1.234, x_customer: 'abc', statuscode: 2 };
  const twice = [bad, { ...bad, x_orderid: id(2) }];
  const partial = await indexes(t, {
    columns: column('x_orderid', 'primarykey') + column('x_code', 'nvarchar'),
    keys: '',
  });
  for (const index of partial.saved) assert.deepEqual(check(index, ...twice), []);
  const mapping = {
    fields: { x_code: {} },
    idColumn: 'x_key',
    alternateKeys: [{ name: 'x_codekey', attributes: ['x_code'], indexStatus: 'Failed' }],
  };
  const rows = [
    { x_key: 'one', x_code: 'A' },
    { x_key: 'two', x_code: 'A' },
  ];
  assert.deepEqual(check(fieldIndexFromMappings({ x_order: mapping }), ...rows), []);
  mapping.alternateKeys[0].indexStatus = 'Active';
  const [found] = check(fieldIndexFromMappings({ x_order: mapping }), ...rows);
  assert.deepEqual([found.kind, found.sample], ['duplicate-key', 'one'], 'the index knows the primary key');
});

test('an index of another version is refused, also one that only lacks the version', async (t) => {
  const { saved } = await indexes(t);
  for (const index of saved)
    for (const version of [undefined, index.version + 1])
      assert.throws(() => check({ ...index, version }, VALID), {
        name: 'TypeError',
        message: /Build the index again with schemaFieldIndex\(\) or fieldIndexFromMappings\(\)/,
      });
});

test('a status reason alone is judged with the state that the row has', async (t) => {
  const { mappings } = await indexes(t);
  const row = { x_orderid: id(1), statecode: 1, statuscode: 2 };
  const state = { schemaVersion: 1, tables: { x_order: [row] }, mappings, permissions: [], plugins: [], settings: {} };
  const patch = (n, statuscode) =>
    mergeDataset(state, { tables: { x_order: [{ x_orderid: id(n), statuscode }] } }, { patchRows: true });
  assert.equal(patch(1, 2).report.generated.x_order.patched, 1);
  for (const [n, statuscode] of [
    [1, 1],
    [2, 2],
  ])
    assert.throws(() => patch(n, statuscode), { code: 'DATASET_SCHEMA_VIOLATION', message: /x_order\.statuscode/ });
});

test('a state-only patch must agree with the retained status reason', async (t) => {
  const { mappings } = await indexes(t);
  const row = { x_orderid: id(1), statecode: 0, statuscode: 1 };
  const state = { tables: { x_order: [row] }, mappings, permissions: [] };
  const change = { x_orderid: id(1), statecode: 1 };
  const fragment = { tables: { x_order: [change] } };
  // An additive merge leaves the existing row alone.
  assert.deepEqual(mergeDataset(state, fragment).state.tables.x_order, [row]);
  for (const options of [{}, { packId: 'orders', sliceId: 'closed' }]) {
    const patch = (body) => mergeDataset(state, body, { ...options, patchRows: true });
    assert.throws(() => patch(fragment), {
      code: 'DATASET_SCHEMA_VIOLATION',
      message: /x_order\.statuscode: status 1 belongs to state 0, not to state 1/,
    });
    const closed = { ...change, statuscode: 2 };
    assert.deepEqual(patch({ tables: { x_order: [closed] } }).state.tables.x_order, [closed]);
    const added = { x_orderid: id(2), statecode: 1 };
    assert.deepEqual(patch({ tables: { x_order: [added] } }).state.tables.x_order, [row, added]);
  }
});

test('applying a dataset refuses the values that the fixture check reports, and names the rows', async (t) => {
  const { mappings } = await indexes(t);
  const state = { schemaVersion: 1, tables: {}, mappings, permissions: [], plugins: [], settings: {} };
  const merge = (row) => mergeDataset(state, { tables: { x_order: [{ x_orderid: id(1), ...row }] } });
  assert.equal(merge({ x_count: 5, x_price: 1.23 }).state.tables.x_order.length, 1);
  assert.throws(
    () => merge({ x_count: '5', x_price: 1.234 }),
    (error) => {
      assert.equal(error.code, 'DATASET_SCHEMA_VIOLATION');
      for (const part of ['x_order.x_count: value "5"', 'x_order.x_price: value 1.234', id(1), '[first row 0]'])
        assert.ok(error.message.includes(part), part);
      return true;
    },
  );
  assert.throws(() => merge({ x_code: 'A'.repeat(11) }), { code: 'DATASET_SCHEMA_VIOLATION' });
  // A lookup to a table that its column cannot name is refused in both spellings that the store reads.
  const x_part = { dataverseType: 'lookup', targets: ['x_part'] };
  const { x_order: order } = mappings;
  const targeted = { ...state, mappings: { x_order: { ...order, fields: { ...order.fields, x_part } } } };
  for (const name of ['logical_name', 'logicalName'])
    assert.throws(
      () =>
        mergeDataset(targeted, {
          tables: { x_order: [{ x_orderid: id(1), x_part: { id: id(1), [name]: 'x_order' } }] },
        }),
      {
        code: 'DATASET_SCHEMA_VIOLATION',
        message: new RegExp(
          String.raw`x_order\.x_part: target x_order outside \[x_part\]; name one of these tables as logical_name \(1 rows, e\.g\. ${id(1)}\)`,
        ),
      },
    );
});

test('a lookup value that is no reference is reported, and the form of its ID only when asked', () => {
  const index = fieldIndexFromMappings({
    x_order: {
      schemaComplete: true,
      fields: {
        x_contact: { dataverseType: 'lookup', targets: ['contact'] },
        x_customer: { dataverseType: 'customer', targets: ['account', 'contact'] },
        ownerid: { dataverseType: 'owner', targets: ['systemuser', 'team'] },
        regardingobjectid: { dataverseType: 'lookup' },
      },
    },
  });
  const kinds = (column, value, options) =>
    schemaViolations({ x_order: [{ [column]: value }] }, index, options).map((found) => found.kind);
  for (const value of [{ id: 7 }, { id: '' }, { id: id(1), logical_name: 5 }, { id: id(1), logical_name: '' }])
    assert.ok(kinds('regardingobjectid', value).includes('lookup-shape'), JSON.stringify(value));
  assert.deepEqual(kinds('x_contact', { id: id(1), logicalName: 'account' }), ['lookup-target']);

  // Polymorphic lookups, a reference without a table and empty values are no findings in either mode.
  const good = [
    ['x_customer', { id: id(1), logical_name: 'account' }],
    ['x_customer', { id: `{${id(1).toUpperCase()}}`, logicalName: 'Contact' }],
    ['ownerid', { id: id(2), logical_name: 'team' }],
    ['regardingobjectid', { id: id(3), logical_name: 'x_anything' }],
    ['x_contact', { id: id(4) }],
    ['x_contact', null],
    ['x_contact', ''],
  ];
  for (const [column, value] of good) assert.deepEqual(kinds(column, value, { lookupId: 'guid' }), [], column);

  const readable = { id: 'sample-ada', logical_name: 'contact' };
  assert.deepEqual(kinds('x_contact', readable), []);
  const found = schemaViolations({ x_order: [{ x_contact: readable }] }, index, { lookupId: 'guid' });
  assert.deepEqual([found[0].kind, found[0].value, found[0].expected], ['lookup-id', readable, 'a GUID']);
  assert.match(formatViolations(found)[0], /sample-ada.* does not hold a GUID/);

  const asked = [];
  const lookupId = (text, lookup) => {
    asked.push(lookup);
    return text.startsWith('sample-');
  };
  assert.deepEqual(kinds('x_contact', readable, { lookupId }), []);
  assert.deepEqual(kinds('x_contact', { id: id(1) }, { lookupId }), ['lookup-id']);
  assert.deepEqual(asked, [
    { table: 'x_order', column: 'x_contact', target: 'contact' },
    { table: 'x_order', column: 'x_contact', target: null },
  ]);
  assert.throws(() => schemaViolations({}, index, { lookupId: 'uuid' }), /lookupId must be 'guid' or a function/);
});
