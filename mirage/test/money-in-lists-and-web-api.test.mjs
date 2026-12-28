// @test-kind observation: recorded on an English Power Pages site (enhanced data model) whose base currency is the hryvnia, 2026-12-24, one recording with two equal reads: a money column with PrecisionSource 2 and its _base column, of a row in pounds, in a list, over /_api and in Liquid; organization with negativecurrencyformatcode 0. Restated on an invented table.
import test from 'node:test';
import assert from 'node:assert/strict';
import { id, joinedViewSite, view } from './support/joined-view-site.mjs';

const COLUMNS = ['x_amount', 'x_amount_base'];
const FORMATTED = '@OData.Community.Display.V1.FormattedValue';
const POUND = id('c1');
const money = { dataverseType: 'money', precision: 2, precisionSource: 2 };
const MINUS = { stored: [-1234.56, -49382.4], shown: ['(£1,234.56)', '(₴49,382.40)'] };
const PLUS = { stored: [1234.56, 49382.4], shown: ['£1,234.56', '₴49,382.40'] };

/** The site of the recording: F1 owes and F2 has the amount, both in pounds. */
async function moneySite(t) {
  const listed = view(COLUMNS.map((name) => `<attribute name="${name}"/>`).join(''), {
    columns: ['x_name', ...COLUMNS],
  });
  const printed = COLUMNS.map((name) => `[{{ row.${name} }}][{{ row.${name} | currency: row, '${name}' }}]`).join('');
  const site = await joinedViewSite(t, {
    views: { refs: listed },
    liquid: {
      amounts: ['e1', 'e2'].map((key) => `{% assign row = entities.x_ref['${id(key)}'] %}${printed};`).join(''),
    },
    files: {
      'portal/sitesetting.yml': `- adx_name: Webapi/x_ref/enabled\n  adx_value: 'true'\n- adx_name: Webapi/x_ref/fields\n  adx_value: 'x_refid,x_name,${COLUMNS.join(',')},transactioncurrencyid'`,
    },
    edit({ mappings }) {
      const { x_ref: table } = mappings;
      Object.assign(table.fields, {
        x_amount: money,
        x_amount_base: money,
        transactioncurrencyid: { dataverseType: 'lookup' },
      });
      const key = 'transactioncurrencyid';
      table.relationships[key] = { entity: 'transactioncurrency', from: key, to: key, many: false };
    },
  });
  const { store } = site.app;
  await store.transact(() => {
    const currencies = store.tableRows('transactioncurrency');
    Object.assign(currencies[0], {
      currencyname: 'Hryvnia',
      isocurrencycode: 'UAH',
      currencysymbol: '₴',
      currencyprecision: 2,
    });
    currencies.push({
      transactioncurrencyid: POUND,
      currencyname: 'Pound Sterling',
      isocurrencycode: 'GBP',
      currencysymbol: '£',
      currencyprecision: 2,
      exchangerate: 0.025,
    });
    for (const [index, { stored }] of [MINUS, PLUS].entries()) {
      const row = store.tableRows('x_ref').find(({ x_refid }) => x_refid === id(`e${index + 1}`));
      Object.assign(row, {
        x_amount: stored[0],
        x_amount_base: stored[1],
        transactioncurrencyid: { id: POUND, logical_name: 'transactioncurrency' },
      });
    }
  });
  return site;
}

test('a list writes an amount in the currency of its row and the base amount in the base currency', async (t) => {
  const { body } = await (await moneySite(t)).list('refs');
  for (const [index, { stored, shown }] of [MINUS, PLUS].entries()) {
    const cells = COLUMNS.map((name) => body.Records[index].Attributes.find(({ Name }) => Name === name));
    assert.deepEqual(
      cells.map(({ Value, FormattedValue, DisplayValue }) => [Value.Value, FormattedValue, DisplayValue]),
      stored.map((value, cell) => [value, shown[cell], shown[cell]]),
    );
  }
});

test('the portal Web API and Liquid write the same texts as the list, and the plain numbers', async (t) => {
  const { app, get } = await moneySite(t);
  const { cookieHeader: cookie } = app.signIn(id('0c'), { roles: ['Member'] });
  const response = await fetch(`${app.url}/_api/x_refs?$select=${COLUMNS.join(',')}&$orderby=x_name`, {
    headers: { cookie, prefer: 'odata.include-annotations="*"' },
  });
  const { value: rows } = await response.json();
  const page = [];
  for (const [index, { stored, shown }] of [MINUS, PLUS].entries()) {
    const row = rows[index];
    assert.deepEqual(
      COLUMNS.map((name) => row[name]),
      stored,
    );
    assert.deepEqual(
      COLUMNS.map((name) => row[name + FORMATTED]),
      shown,
    );
    assert.equal(row._transactioncurrencyid_value, POUND);
    assert.equal(row[`_transactioncurrencyid_value${FORMATTED}`], 'Pound Sterling');
    page.push(`${stored.map((value, cell) => `[${value}][${shown[cell]}]`).join('')};`);
  }
  assert.equal((await get('/amounts/')).body.trim(), page.join(''));
});
