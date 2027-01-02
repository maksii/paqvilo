// @test-kind unproven: a local model for the dates of a FetchXML filter and the fixed joins below a linked group. Hosted markup, requests and results have not been recorded.
import assert from 'node:assert/strict';
import test from 'node:test';
import { metaFilterOptionGroups } from '../lib/metafilters.mjs';
import { rowId, ticketSite } from './support/ticket-forms-site.mjs';

const dates = (id, attribute) => ({
  'adx.id': id,
  'adx.uiorder': id,
  'adx.uiname': attribute,
  'adx.filtertype': 'fetchfilter',
  'adx.uiinputtype': 'date',
  type: 'and',
  conditions: ['on-or-after', 'on-or-before'].map((operator, index) => ({
    'adx.id': String(index),
    'adx.uiinputtype': 'date',
    attribute,
    operator,
    value: '',
  })),
});

const customer = {
  'adx.id': 2,
  'adx.uiorder': 2,
  'adx.uiname': 'Customer',
  'adx.filtertype': 'fetchfilter',
  name: 'x_customer',
  from: 'x_customerid',
  to: 'x_customerref',
  filters: [{ type: 'or', conditions: [{ 'adx.id': '0', attribute: 'x_name', operator: 'like', value: '%a%' }] }],
  links: [
    {
      name: 'x_tag',
      from: 'x_tagid',
      to: 'x_category',
      'link-type': 'inner',
      filters: [
        {
          type: 'and',
          conditions: [
            { 'adx.id': '0', attribute: 'x_tagid', operator: 'eq', value: `{${rowId('b', 2).toUpperCase()}}` },
          ],
        },
      ],
    },
  ],
};

// A page script can change this checkbox into a native date field. The operator alone does not set the input type.
const dynamic = {
  'adx.id': 3,
  'adx.uiorder': 3,
  'adx.uiname': 'Day',
  'adx.filtertype': 'fetchfilter',
  conditions: [{ 'adx.id': '0', 'adx.uiinputtype': 'dynamic', attribute: 'x_day', operator: 'on-or-after', value: '' }],
};

const definition = {
  distinct: true,
  entity: { name: 'x_ticket', filters: [dates(0, 'x_day'), dates(1, 'x_due'), dynamic], links: [customer] },
};

const tickets = [
  ['2028-02-01', '2028-03-31', 1],
  ['2028-02-29', '2028-03-01', 2],
  ['2028-02-29', '2028-04-01', 2],
  ['2028-01-31', '2028-03-15', 2],
  ['2028-03-01', '2028-03-15', 2],
];

async function site(t) {
  const { page, api } = await ticketSite(t, {
    liquid: "{% include 'entity_list' key: 'tickets' %}",
    files: {
      'tickets.list.yml': [
        `adx_entitylistid: ${rowId('f', 1)}`,
        'adx_name: tickets',
        'adx_entityname: x_ticket',
        'adx_filter_enabled: true',
        'adx_filter_definition: |-',
        `  ${JSON.stringify(definition)}`,
      ].join('\n'),
    },
    mutate: ({ mappings, tables }) => {
      mappings.x_ticket.fields.x_due = mappings.x_ticket.fields.x_day;
      mappings.x_customer.fields.x_category = { dataverseType: 'lookup', targets: ['x_tag'] };
      tables.x_customer.forEach((row, i) => {
        row.x_name = `Example ${i + 1}`;
        row.x_category = { id: rowId('b', i + 1), logical_name: 'x_tag' };
      });
      tables.x_ticket = tickets.map(([x_day, x_due, buyer], i) => ({
        x_ticketid: rowId('d', i + 1),
        x_name: `Ticket ${i + 1}`,
        x_day,
        x_due,
        x_customerref: { id: rowId('a', buyer), logical_name: 'x_customer' },
      }));
    },
  });
  const html = await page('/?mf=' + encodeURIComponent('0=&0=2028-02-29'));
  const [layout] = JSON.parse(Buffer.from(/data-view-layouts="([^"]+)"/.exec(html)[1], 'base64').toString());
  const ask = async (metaFilter) => {
    const { json, status, text } = await api('/_services/entity-grid-data.json/site', 'POST', {
      base64SecureConfiguration: layout.Base64SecureConfiguration,
      sortExpression: 'x_name ASC',
      page: 1,
      pageSize: 10,
      metaFilter,
    });
    assert.equal(status, 200, text);
    return json.Records.map(({ Attributes }) => Attributes.find(({ Name }) => Name === 'x_name').DisplayValue);
  };
  return { html, ask };
}

test('each date has its own control and keeps its position when the lower bound is empty', async (t) => {
  const { html } = await site(t);
  const dates = [...html.matchAll(/<input [^>]*dp-id="([^"]+)"[^>]*>/g)];
  assert.deepEqual(
    dates.map(([, id]) => id),
    ['dp_0_0', 'dp_0_1', 'dp_1_0', 'dp_1_1'],
  );
  assert.match(dates[0][0], /dp_linked_0/);
  assert.match(html, /<li class="entitylist-filter-option"[^>]*><input [^>]*dp-id="dp_0_0"/);
  assert.match(dates[0][0], /name="0" value=""/);
  assert.match(dates[1][0], /dp_linked_1/);
  assert.match(dates[1][0], /name="0" value="2028-02-29"/);
  assert.match(html, /<label [^>]*for="dp_0_0"/);
  const [group] = metaFilterOptionGroups(definition, '0=&0=2028-02-29');
  assert.deepEqual(
    group.options.map(({ type, text }) => [type, text]),
    [
      ['date', ''],
      ['date', '2028-02-29'],
    ],
  );
});

test('date ranges apply both endpoints independently, including a leap day and open bounds', async (t) => {
  const { ask } = await site(t);
  assert.deepEqual(await ask('0=2028-02-01&0=2028-02-29&1=2028-03-01&1=2028-03-31'), ['Ticket 1', 'Ticket 2']);
  assert.deepEqual(await ask('0=&0=2028-02-01'), ['Ticket 1', 'Ticket 4']);
  assert.deepEqual(await ask('0=2028-03-01&0='), ['Ticket 5']);
  assert.equal((await ask('0=&0=&1=&1=')).length, tickets.length);
});

test('a selected customer criterion also requires the category of its nested link', async (t) => {
  const { ask } = await site(t);
  assert.equal((await ask('')).length, tickets.length);
  assert.deepEqual(await ask('2=0'), ['Ticket 2', 'Ticket 3', 'Ticket 4', 'Ticket 5']);
});

test('a dynamic condition with a date operator keeps its checkbox and accepts a script-supplied date', async (t) => {
  const { html, ask } = await site(t);
  assert.match(html, /<input type="checkbox" name="3" value="0"/);
  assert.deepEqual(await ask('3=2028-03-01'), ['Ticket 5']);
});
