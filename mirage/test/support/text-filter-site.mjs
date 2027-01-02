// Invented ticket lists whose metadata filters hold conditions the visitor types (adx:uiinputtype="text").
import assert from 'node:assert/strict';
import { ticketSite, rowId } from './ticket-forms-site.mjs';

const typed = (id, attribute, operator = 'like') => ({
  'adx.id': id,
  'adx.uiinputtype': 'text',
  attribute,
  operator,
  value: '%%',
});
const named = (id, text) => ({
  'adx.id': id,
  uiname: `Only ${text}`,
  attribute: 'x_name',
  operator: 'like',
  value: `%${text}%`,
});
const group = (conditions, extra = {}) => ({
  'adx.filtertype': 'fetchfilter',
  'adx.id': 0,
  'adx.uiorder': 0,
  'adx.uiname': 'Ticket name',
  type: 'or',
  conditions,
  filters: [],
  ...extra,
});
const range = (id, from, to, extra = {}) => ({
  'adx.id': id,
  type: 'and',
  ...extra,
  conditions: [
    { attribute: 'x_count', operator: 'ge', value: from },
    { attribute: 'x_count', operator: 'le', value: to },
  ],
});
const customers = (conditions, type = 'dynamiclookupset') => ({
  'adx.filtertype': type,
  'adx.id': 0,
  'adx.uiorder': 0,
  'adx.uiname': 'Customer',
  name: 'x_customer',
  from: 'x_customerid',
  to: 'x_customerref',
  filters: [{ type: 'or', conditions }],
});
const LISTS = {
  Mixed: { filters: [group([typed(0, 'x_name'), named(1, 'Contoso')])] },
  Every: { filters: [group([typed(0, 'x_name'), typed(1, 'x_note')], { type: 'and' })] },
  Single: { filters: [group([typed(0, 'x_name'), named(1, 'Contoso')], { 'adx.uiselectionmode': 'Single' })] },
  Ranges: { filters: [group([], { filters: [range(0, 1, 2), range(1, 3, 9, { 'adx.uiname': 'Three and more' })] })] },
  Linked: { links: [customers([{ ...typed(0, 'x_name') }], 'fetchfilter')] },
  LinkedFixed: {
    links: [
      customers(
        [{ 'adx.id': 0, uiname: 'Starts with F', attribute: 'x_name', operator: 'like', value: 'F%' }],
        'lookupset',
      ),
    ],
  },
  Dynamic: {
    filters: [
      {
        ...group([{ 'adx.id': 0, 'adx.uiinputtype': 'dynamic', attribute: 'x_colour', operator: 'ne', value: '' }]),
        'adx.attribute': 'x_colour',
      },
    ],
  },
  Customers: {
    links: [
      customers([
        {
          'adx.id': 0,
          'adx.uiinputtype': 'dynamic',
          'adx.labelcolumn': 'x_name',
          attribute: 'x_customerid',
          operator: 'eq',
          value: '',
        },
      ]),
    ],
  },
  Exact: { filters: [group([typed(0, 'x_name', 'eq')])] },
  LinkedExact: { links: [customers([typed(0, 'x_name', 'eq')], 'fetchfilter')] },
  LinkedDay: { links: [customers([typed(0, 'x_day', 'on')], 'fetchfilter')] },
  Minimum: { filters: [group([typed(0, 'x_count', 'ge')])] },
  Exclude: { filters: [group([typed(0, 'x_name', 'ne')])] },
};
const TICKETS = [
  ['Contoso pump', 'urgent', 1, 1, 1],
  ['Fabrikam valve', 'urgent', 2, 2, 2],
  ['Fabrikam hose', 'later', 3, 1, 2],
  ['Spare valve', null, 4, 2, 1],
];
const listSource = (name, { filters = [], links = [] }, index) =>
  [
    `adx_entitylistid: ${rowId('f', index + 1)}`,
    `adx_name: ${name}`,
    'adx_entityname: x_ticket',
    'adx_pagesize: 10',
    'adx_filter_enabled: true',
    'adx_filter_definition: |-',
    `  ${JSON.stringify({ distinct: true, entity: { name: 'x_ticket', 'all-attributes': true, filters, links } })}`,
  ].join('\n');
const GROUPS =
  '{% entitylist key: request.params.list %}{% assign groups = entitylist | metafilters: request.params.mf %}' +
  '<pre id="groups">{% for g in groups %}{{ g.label }}|{{ g.selection_mode }}{% for o in g.options %}\n' +
  '{{ o.id }}|{{ o.type }}|{{ o.label }}|{{ o.checked }}|{{ o.text }}{% endfor %}{% endfor %}</pre>{% endentitylist %}';

/**
 * The site: `/?list=<name of LISTS>` shows a list and, in pre#groups, what the Liquid filter metafilters gives for it.
 * `ask` sends the list's grid request and answers the ticket names, `queries` holds the list queries.
 */
export async function textFilterSite(t, settings = {}) {
  const site = await ticketSite(t, {
    settings,
    liquid: `{% include 'entity_list' key: request.params.list %}${GROUPS}`,
    files: Object.fromEntries(
      Object.entries(LISTS).map(([name, filters], index) => [`${name}.list.yml`, listSource(name, filters, index)]),
    ),
    mutate: (initial) => {
      initial.mappings.x_customer.fields.x_day = initial.mappings.x_ticket.fields.x_day;
      initial.tables.x_customer[0].x_day = '2027-01-01';
      initial.tables.x_customer[1].x_day = '2027-01-02';
      Object.assign(initial.mappings.x_ticket.fields, {
        x_note: { dataverseType: 'nvarchar', maxLength: 100 },
        x_colour: {
          dataverseType: 'picklist',
          options: [
            { value: 1, label: 'Red' },
            { value: 2, label: 'Blue' },
          ],
        },
      });
      initial.tables.x_ticket = TICKETS.map(([x_name, x_note, x_count, x_colour, customer], index) => ({
        x_ticketid: rowId('d', index + 1),
        x_name,
        x_note,
        x_count,
        x_colour,
        x_customerref: { id: rowId('a', customer), logical_name: 'x_customer' },
      }));
    },
  });
  const queries = [];
  const read = site.app.store.fetchXml;
  site.app.store.fetchXml = function (xml, ...rest) {
    if (/<entity name="x_ticket"/.test(String(xml))) queries.push(String(xml));
    return read.call(this, xml, ...rest);
  };
  const page = (list, mf = '') => site.page(`/?list=${list}${mf && `&mf=${encodeURIComponent(mf)}`}`);
  const ask = async (list, metaFilter) => {
    const encoded = /data-view-layouts="([^"]+)"/.exec(await page(list))[1];
    const [layout] = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    queries.length = 0;
    const { json, status, text } = await site.api('/_services/entity-grid-data.json/site', 'POST', {
      base64SecureConfiguration: layout.Base64SecureConfiguration,
      sortExpression: layout.SortExpression,
      search: '',
      page: 1,
      pageSize: 10,
      filter: null,
      metaFilter,
    });
    assert.equal(status, 200, text);
    return json.Records.map(
      (record) => record.Attributes.find((attribute) => attribute.Name === 'x_name').DisplayValue,
    ).sort();
  };
  return { ...site, page, ask, queries };
}
