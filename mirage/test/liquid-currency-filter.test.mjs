// @test-kind observation: recorded on an English Power Pages site whose base currency is the hryvnia, 2026-12-24, two agreeing runs with rows of their own: every call of the currency filter for six rows, read with fetchxml with and without the currency column, and through entities; restated on an invented table.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { drainFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { monitorPortal, monitorState, startMonitorRuntime } from './support/monitor-runtime.mjs';

const id = (number) => `11111111-1111-4111-8111-${String(number).padStart(12, '0')}`;
const EURO = id(901);
const DOLLAR = id(902);
const ROWS = [
  ['eur', 1234.5, EURO],
  ['usd', -1234.56, DOLLAR],
  ['uah', 1234567.89, 'base'],
  ['zero', 0, EURO],
  ['empty eur', null, EURO],
  ['empty', null, null],
];

const money = (precision, precisionSource) => ({ dataverseType: 'money', precision, precisionSource });
// Money columns by the source of their decimals: the column itself (0), the organization (1), the currency (2).
const PRECISE = Object.fromEntries(
  Object.entries({
    x_money0: money(0, 0),
    x_money4: money(4, 0),
    x_moneyp: money(3, 1),
    x_moneyc: money(4, 2),
  }).flatMap(([name, definition]) => [
    [name, definition],
    [`${name}_base`, definition],
  ]),
);

/** Serves the template over the six rows and answers the printed text. */
async function page(t, source, { solutionRoots, contacts = [], extra = null } = {}) {
  const closers = [];
  t.after(() => drainFixture(closers));
  const files = monitorPortal({ name: 'Money', source });
  files['Main.pagetemplate.yml'] += '\nadx_usewebsiteheaderandfooter: false';
  const state = monitorState();
  Object.assign(state.mappings.x_item, {
    fieldMetadata: {
      ...PRECISE,
      x_name: { dataverseType: 'nvarchar' },
      x_money: { dataverseType: 'money' },
      x_money_base: { dataverseType: 'money' },
      transactioncurrencyid: { dataverseType: 'lookup' },
    },
    relationships: {
      transactioncurrencyid: {
        entity: 'transactioncurrency',
        from: 'transactioncurrencyid',
        to: 'transactioncurrencyid',
        many: false,
      },
    },
  });
  state.tables.transactioncurrency = [
    {
      transactioncurrencyid: EURO,
      currencyname: 'Euro',
      isocurrencycode: 'EUR',
      currencysymbol: '€',
      exchangerate: 0.02,
    },
    {
      transactioncurrencyid: DOLLAR,
      currencyname: 'US Dollar',
      isocurrencycode: 'USD',
      currencysymbol: '$',
      exchangerate: 0.03,
    },
  ];
  const { sim } = await startMonitorRuntime(closers, {
    prefix: 'liquid-currency-filter-',
    files,
    state,
    ...(solutionRoots ? { solutionRoots } : {}),
    dataverse: { currencyCode: 'UAH', currencySymbol: '₴' },
  });
  const base = sim.store.tableRows('transactioncurrency').find((row) => row.isocurrencycode === 'UAH');
  await sim.store.transact(() => {
    sim.store.tableRows('x_item').push(
      ...ROWS.map(([name, money, currency], index) => ({
        x_itemid: id(index + 1),
        x_name: `${index} ${name}`,
        x_money: money,
        x_fee: money,
        transactioncurrencyid: currency === 'base' ? base.transactioncurrencyid : currency,
      })),
    );
  });
  await sim.store.transact(() => sim.store.tableRows('contact').push(...contacts));
  if (extra) await sim.store.transact(() => extra(sim.store, base));
  const response = await fetch(`${sim.url}/`);
  assert.equal(response.status, 200);
  // Without the line end that the site adds to a page of a bare web template.
  return (await response.text()).replace(/\r\n$/, '');
}

const missing =
  "Liquid syntax error: Error - Filter 'currency' does not have a default value for 'attribute' and no value was supplied";
const noNumber = 'Liquid error: Input string was not in a correct format.';
const noRecord = "Liquid error: Invalid cast from 'System.String' to 'Adxstudio.Xrm.Web.Mvc.Liquid.EntityDrop'.";
const all = (text) => ROWS.map(() => text);
const AMOUNTS = ['€1,234.50', '($1,234.56)', '₴1,234,567.89', '€0.00', '€0.00', '0.00'];
const inEach = (amount) => ['€', '$', '₴', '€', '€', ''].map((symbol) => symbol + amount);
const SHORT = [
  ["row.x_money | currency: 'x_money'", all(missing)],
  ['row.x_money | currency: row', all(missing)],
  ["row.x_money | currency: row, 'x_money'", AMOUNTS],
];
const CALLS = [
  ...SHORT,
  ['row.x_money | base_currency', ['₴1,234.50', '(₴1,234.56)', '₴1,234,567.89', '₴0.00', '₴0.00', '₴0.00']],
  ["row.x_money | currency: row, 'x_money', 'N1'", AMOUNTS],
  ["row.x_money | currency: row, 'x_money', 'C0'", AMOUNTS],
  ["row.x_money | currency: row, 'x_money', 'de-DE'", AMOUNTS],
  ["row.x_money | currency: row, 'x_none'", all('')],
  ["row.x_money | currency: row, 'x_name'", all('')],
  ["row.x_money | currency: row, ''", all('')],
  ["1234.5 | currency: row, 'x_money'", inEach('1,234.50')],
  ["'1234.5' | currency: row, 'x_money'", inEach('1,234.50')],
  ["1234.567 | currency: row, 'x_money'", inEach('1,234.57')],
  ["0.125 | currency: row, 'x_money'", inEach('0.13')],
  ["row.x_money.value | currency: row, 'x_money'", inEach('0.00')],
  ['row.x_money | currency: row.transactioncurrencyid', all(missing)],
  ["row.x_money | currency: 'EUR'", all(missing)],
  [
    "row.x_money | currency: row, 'x_money_base'",
    ['₴1,234.50', '(₴1,234.56)', '₴1,234,567.89', '₴0.00', '₴0.00', '₴0.00'],
  ],
  ["row.x_money | currency: nothing, 'x_money'", all('')],
  ["row.x_money | currency: row, 'X_MONEY'", AMOUNTS],
  ["'abc' | currency: row, 'x_money'", all(noNumber)],
  ["'' | currency: row, 'x_money'", all(noNumber)],
  ["row.x_money | currency: 'x', 'x_money'", all(noRecord)],
];

const query = (columns) =>
  `{% fetchxml q %}<fetch><entity name="x_item">${columns.map((name) => `<attribute name="${name}"/>`).join('')}<order attribute="x_name"/></entity></fetch>{% endfetchxml %}`;
const loops = (calls) =>
  calls.map(([call]) => `{% for row in q.results.entities %}[{{ ${call} }}]{% endfor %}`).join('\n');
const printed = (calls) => calls.map(([, texts]) => texts.map((text) => `[${text}]`).join('')).join('\n');

test('currency prints each value with the currency of its row', async (t) => {
  const columns = ['x_name', 'x_money', 'x_money_base', 'transactioncurrencyid'];
  assert.equal(await page(t, query(columns) + loops(CALLS)), printed(CALLS));
});

test('currency finds the currency of a row whose query did not select it', async (t) => {
  assert.equal(await page(t, query(['x_name', 'x_money']) + loops(SHORT)), printed(SHORT));
});

test('currency takes a row of entities', async (t) => {
  const source = SHORT.map(([call]) =>
    ROWS.map((_, index) => `{% assign row = entities.x_item['${id(index + 1)}'] %}[{{ ${call} }}]`).join(''),
  );
  assert.equal(await page(t, source.join('\n')), printed(SHORT));
});

// @test-kind contract: a money column is known from the table's Solution folder or from the standard table, not only from the mapping
test('currency knows the money columns of a Solution folder and of a standard table', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'liquid-currency-solution-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const column = (name, type) =>
    `<attribute PhysicalName="${name}"><Type>${type}</Type><Name>${name}</Name><LogicalName>${name}</LogicalName></attribute>`;
  const columns = [
    column('x_itemid', 'primarykey'),
    column('x_name', 'nvarchar'),
    column('x_fee', 'money'),
    column('transactioncurrencyid', 'lookup'),
  ];
  await fs.mkdir(path.join(root, 'Entities/x_item'), { recursive: true });
  await fs.writeFile(
    path.join(root, 'Entities/x_item/Entity.xml'),
    `<Entity><Name>x_item</Name><EntityInfo><entity Name="x_item"><attributes>${columns.join('')}</attributes></entity></EntityInfo></Entity>`,
  );
  await fs.mkdir(path.join(root, 'Other'));
  await fs.writeFile(
    path.join(root, 'Other/Solution.xml'),
    '<ImportExportXml><SolutionManifest><UniqueName>InventedMoney</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  );
  const source = `{% assign row = entities.x_item['${id(2)}'] %}[{{ row.x_fee | currency: row, 'x_fee' }}][{{ row.x_fee | currency: row, 'x_name' }}]{% assign person = entities.contact['${id(50)}'] %}[{{ person.creditlimit | currency: person, 'creditlimit' }}]`;
  const contacts = [{ contactid: id(50), fullname: 'Ana Lind', creditlimit: 20.5, transactioncurrencyid: EURO }];
  assert.equal(await page(t, source, { solutionRoots: [root], contacts }), '[($1,234.56)][][€20.50]');
});

const YEN = id(903);
const UNIT = id(904);
/** Rows in currencies of 2, 0 and 4 decimals: [name, currency, x_money0, x_money4, x_moneyc and its base amount]. */
const PRECISE_ROWS = [
  ['eur', EURO, 1235, 1234.5678, 1234.57, 1234.57],
  ['yen', YEN, 1235, 1234.5678, 1235, 1235],
  ['unit', UNIT, 1235, 1234.5678, 1234.5678, 1234.5678],
  ['less', YEN, -3, -2.5005, -3, -3],
  ['small', UNIT, 0, 0.0001, 0.0005, 0.0005],
  ['none', UNIT, null, null, null, null],
  ['round', EURO, 3, 1.005, 1.01, 1.01],
];
const preciseRows = (store, base) => {
  const currencies = store.tableRows('transactioncurrency');
  base.currencyprecision = 2;
  for (const row of currencies) if ([EURO, DOLLAR].includes(row.transactioncurrencyid)) row.currencyprecision = 2;
  currencies.push(
    { transactioncurrencyid: YEN, currencyname: 'Yen', isocurrencycode: 'XJP', currencysymbol: '¥', currencyprecision: 0, exchangerate: 1 }, // prettier-ignore
    { transactioncurrencyid: UNIT, currencyname: 'Unit', isocurrencycode: 'XUF', currencysymbol: 'UF', currencyprecision: 4, exchangerate: 1 }, // prettier-ignore
  );
  store.tableRows('x_item').push(
    ...PRECISE_ROWS.map(([name, currency, column0, column4, own, inBase], index) => ({
      x_itemid: id(index + 20),
      x_name: `p${index} ${name}`,
      x_money0: column0,
      x_money4: column4,
      x_moneyc: own,
      x_moneyp: own,
      x_moneyc_base: inBase,
      transactioncurrencyid: currency,
    })),
  );
};
const preciseQuery =
  '{% fetchxml q %}<fetch><entity name="x_item"><all-attributes/><filter><condition attribute="x_name" operator="like" value="p%"/></filter><order attribute="x_name"/></entity></fetch>{% endfetchxml %}';
const PRECISE_CALLS = [
  ["row.x_money0 | currency: row, 'x_money0'", ['€1,235', '¥1,235', 'UF1,235', '(¥3)', 'UF0', 'UF0', '€3']],
  [
    "row.x_money4 | currency: row, 'x_money4'",
    ['€1,234.5678', '¥1,234.5678', 'UF1,234.5678', '(¥2.5005)', 'UF0.0001', 'UF0.0000', '€1.0050'],
  ],
  [
    "row.x_moneyc | currency: row, 'x_moneyc'",
    ['€1,234.57', '¥1,235', 'UF1,234.5678', '(¥3)', 'UF0.0005', 'UF0.0000', '€1.01'],
  ],
  [
    "row.x_moneyc_base | currency: row, 'x_moneyc_base'",
    ['₴1,234.57', '₴1,235.00', '₴1,234.57', '(₴3.00)', '₴0.00', '₴0.00', '₴1.01'],
  ],
  ["row.x_money0 | currency: row, 'x_money0_base'", ['₴1,235', '₴1,235', '₴1,235', '(₴3)', '₴0', '₴0', '₴3']],
  ["7 | currency: row, 'x_money4_base'", PRECISE_ROWS.map(() => '₴7.0000')],
  ["1234.56789 | currency: row, 'x_money0'", ['€', '¥', 'UF', '¥', 'UF', 'UF', '€'].map((symbol) => `${symbol}1,235`)],
  [
    "1234.56789 | currency: row, 'x_moneyc'",
    ['€1,234.57', '¥1,235', 'UF1,234.5679', '¥1,235', 'UF1,234.5679', 'UF1,234.5679', '€1,234.57'],
  ],
  ["2.5 | currency: row, 'x_money0'", ['€3', '¥3', 'UF3', '¥3', 'UF3', 'UF3', '€3']],
  ["row.x_money0 | currency: row, 'x_money0', 'N4'", ['€1,235', '¥1,235', 'UF1,235', '(¥3)', 'UF0', 'UF0', '€3']],
  ['1234.5678 | base_currency', PRECISE_ROWS.map(() => '₴1,234.57')],
];

// @test-kind observation: recorded 2026-12-24 on an English Power Pages site whose base currency has two decimals, two agreeing runs: money columns of 0 and 4 decimals and one that takes those of its currency, for currencies of 0, 2 and 4 decimals; restated on an invented table
test('currency writes the decimals of the named column', async (t) => {
  assert.equal(await page(t, preciseQuery + loops(PRECISE_CALLS), { extra: preciseRows }), printed(PRECISE_CALLS));
});

// @test-kind unproven: a column that takes the decimals of the organization (PrecisionSource 1) is not recorded for the filter; it follows Mirage's own formatted value
test('currency follows the formatted value for a column with the decimals of the organization', async (t) => {
  const calls = [
    ["row.x_moneyp | currency: row, 'x_moneyp'", ['€1,234.57', '¥1,235', 'UF1,234.5678', '(¥3)', 'UF0.0005', 'UF0.0000', '€1.01']], // prettier-ignore
    ["2.5 | currency: row, 'x_moneyp_base'", PRECISE_ROWS.map(() => '₴2.500')],
  ];
  assert.equal(await page(t, preciseQuery + loops(calls), { extra: preciseRows }), printed(calls));
});

// @test-kind contract: an amount that rounds to zero has no sign, as every other number format of Liquid
test('currency writes no sign for an amount that rounds to zero', async (t) => {
  const source = `{% assign row = entities.x_item['${id(20)}'] %}[{{ -0.4 | currency: row, 'x_money0' }}]`;
  assert.equal(await page(t, source, { extra: preciseRows }), '[€0]');
});
