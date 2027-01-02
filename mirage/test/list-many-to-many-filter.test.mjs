// @test-kind observation: read 2027-01-02 on a hosted standard Bootstrap 3 site, one run: a public list with two many-to-many filters (selection mode Multiple) shows each with the name of its definition and with check boxes; the definition has the shape that exports of such lists hold; the names are invented
import test from 'node:test';
import assert from 'node:assert/strict';
import { ticketSite, rowId } from './support/ticket-forms-site.mjs';

const CUSTOMERS = ['Contoso', 'Fabrikam', 'Northwind'];
// Contoso has the tags 1 and 2, Fabrikam tag 2, Northwind none.
const TAGGED = [
  [1, 1],
  [1, 2],
  [2, 2],
];
const filterOf = (id, selectionMode) => ({
  'adx.filtertype': 'dynamiclookupset',
  'adx.id': id,
  'adx.uiorder': id,
  'adx.uiselectionmode': selectionMode,
  'adx.relationship': 'x_customer_tag',
  name: 'x_customer_x_tag',
  from: 'x_customerid',
  to: 'x_customerid',
  intersect: true,
  links: [
    {
      'adx.uiname': `Tags ${id}`,
      name: 'x_tag',
      from: 'x_tagid',
      to: 'x_tagid',
      filters: [
        {
          type: 'or',
          conditions: [
            {
              'adx.uiinputtype': 'dynamic',
              'adx.view': rowId('e', 1),
              'adx.labelcolumn': 'x_name',
              'adx.id': 0,
              attribute: 'x_tagid',
              operator: 'eq',
              uitype: 'x_tag',
              value: '',
            },
          ],
        },
      ],
    },
  ],
});
const DEFINITION = JSON.stringify({
  distinct: true,
  entity: { name: 'x_customer', filters: [], links: [filterOf(0, 'Multiple'), filterOf(1, 'Dropdown')] },
});

const customerSite = (t, liquid = `{% include 'entity_list' key: 'customers' %}`) =>
  ticketSite(t, {
    liquid,
    files: {
      'customers.list.yml': [
        `adx_entitylistid: ${rowId('f', 1)}`,
        'adx_name: customers',
        'adx_entityname: x_customer',
        'adx_pagesize: 50',
        'adx_filter_enabled: true',
        'adx_filter_definition: |-',
        `  ${DEFINITION}`,
      ].join('\n'),
    },
    mutate: ({ tables }) => {
      tables.x_customer = CUSTOMERS.map((x_name, index) => ({ x_customerid: rowId('a', index + 1), x_name }));
      tables.x_customer_x_tag = TAGGED.map(([customer, tag], index) => ({
        x_customer_x_tagid: rowId('9', index + 1),
        x_customerid: rowId('a', customer),
        x_tagid: rowId('b', tag),
      }));
    },
  });

const tagValue = (number) => `{${rowId('b', number)}}`;
const valuesIn = (html, pattern) => [...html.matchAll(pattern)].map(([, value]) => value);

test('a many-to-many filter shows its name and lists the rows of the related table', async (t) => {
  const { page } = await customerSite(t);
  const html = await page(`/?mf=${encodeURIComponent(`0=${tagValue(2)}`)}`);
  assert.deepEqual(valuesIn(html, /entitylist-filter-option-group-label[^>]*>([^<]*)</g), ['Tags 0', 'Tags 1']);
  const tags = [1, 2, 3].map(tagValue);
  assert.deepEqual(valuesIn(html, /<input type="checkbox" name="0" value="([^"]+)"/g), tags);
  assert.deepEqual(valuesIn(html, /<input type="checkbox" name="0" value="([^"]+)" checked/g), [tagValue(2)]);
  assert.deepEqual(valuesIn(html, /<option value="([^"]+)" label="Tag/g), tags);
});

// @test-kind contract: the Liquid filter metafilters names and fills a group as the list's own panel does
test('metafilters names and fills a many-to-many group', async (t) => {
  const { page } = await customerSite(
    t,
    `{% entitylist key: 'customers' %}{% assign groups = entitylist | metafilters: '' %}{% for g in groups %}[{{ g.label }}:{% for o in g.options %} {{ o.label }}{% endfor %}]{% endfor %}{% endentitylist %}`,
  );
  assert.match(await page(), /\[Tags 0: Tag 1 Tag 2 Tag 3\]\[Tags 1: Tag 1 Tag 2 Tag 3\]/);
});

// @test-kind contract: the definition is the FetchXML of the filter, so its two nested links find the rows that the intersect table relates to a chosen record; the hosted rows are not recorded
test('a many-to-many filter finds the rows related through the intersect table', async (t) => {
  const { page, api } = await customerSite(t);
  const [layout] = JSON.parse(Buffer.from(/data-view-layouts="([^"]+)"/.exec(await page())[1], 'base64').toString());
  const read = async (metaFilter) => {
    const { status, text, json } = await api('/_services/entity-grid-data.json/site', 'POST', {
      base64SecureConfiguration: layout.Base64SecureConfiguration,
      sortExpression: 'x_name ASC',
      search: '',
      page: 1,
      pageSize: 50,
      filter: null,
      metaFilter,
    });
    assert.equal(status, 200, text);
    return json.Records.map(({ Attributes: cells }) => cells.find(({ Name: name }) => name === 'x_name').DisplayValue);
  };
  const chosen = (...pairs) => new URLSearchParams(pairs.map(([group, tag]) => [group, tagValue(tag)])).toString();
  assert.deepEqual(await read(''), CUSTOMERS);
  assert.deepEqual(await read(chosen([0, 1])), ['Contoso']);
  assert.deepEqual(await read(chosen([0, 2])), ['Contoso', 'Fabrikam']);
  // One row for a customer with both tags: the definition asks for distinct rows.
  assert.deepEqual(await read(chosen([0, 1], [0, 2])), ['Contoso', 'Fabrikam']);
  assert.deepEqual(await read(chosen([0, 2], [1, 1])), ['Contoso']);
  assert.deepEqual(await read(chosen([0, 3])), []);
});
