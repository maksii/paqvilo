// Invented ticket lists whose metadata filters read a choice column (x_colour) and a choices column (x_colours).
import { ticketSite, rowId } from './ticket-forms-site.mjs';

const RED = 771200001;
const GREEN = 771200002;
const BLUE = 771200003;
export const COLOURS = [
  [RED, 'Red'],
  [GREEN, 'Green'],
  [BLUE, 'Blue'],
];
const options = COLOURS.map(([value, label]) => ({ value, label }));
const TICKETS = [
  ['Holds red', RED, `${RED}`],
  ['Holds red and green', GREEN, `${RED},${GREEN}`],
  ['Holds blue', BLUE, `${BLUE}`],
  ['Holds none', null, null],
];

const dynamic = (id, attribute, mode = 'Multiple') => ({
  'adx.filtertype': 'dynamicpicklistset',
  'adx.id': id,
  'adx.uiorder': id,
  'adx.attribute': attribute,
  'adx.uiname': attribute,
  'adx.uiselectionmode': mode,
  type: 'or',
  conditions: [{ 'adx.id': 0, 'adx.uiinputtype': 'dynamic', uiname: '', attribute, operator: 'eq', value: '' }],
});
const fixed = (id, operator) => ({
  'adx.filtertype': 'filterset',
  'adx.id': id,
  'adx.uiorder': id,
  'adx.attribute': 'x_colours',
  'adx.uiname': operator,
  'adx.uiselectionmode': 'Multiple',
  type: 'or',
  conditions: COLOURS.map(([value, label], index) => ({
    'adx.id': index,
    uiname: label,
    attribute: 'x_colours',
    operator,
    value: String(value),
  })),
});
const LISTS = {
  One: [dynamic(0, 'x_colour')],
  Many: [dynamic(0, 'x_colours')],
  Both: [dynamic(0, 'x_colour'), dynamic(1, 'x_colours'), dynamic(2, 'x_colours', 'Dropdown')],
  Fixed: [fixed(0, 'eq'), fixed(1, 'contain-values')],
};
const listSource = (name, filters, index) =>
  [
    `adx_entitylistid: ${rowId('f', index + 1)}`,
    `adx_name: ${name}`,
    'adx_entityname: x_ticket',
    'adx_filter_enabled: true',
    'adx_filter_definition: |-',
    `  ${JSON.stringify({
      'xmlns.adx': 'http://schemas.adxstudio.com/fetch/',
      distinct: true,
      entity: { name: 'x_ticket', 'all-attributes': true, filters, links: [] },
    })}`,
  ].join('\n');

/** The site: `/?list=<One|Many|Both|Fixed>` shows a list; `ask` sends its grid request, `queries` holds the list queries. */
export async function choicesFilterSite(t) {
  const site = await ticketSite(t, {
    liquid: "{% include 'entity_list' key: request.params.list %}",
    files: Object.fromEntries(
      Object.entries(LISTS).map(([name, filters], index) => [`${name}.list.yml`, listSource(name, filters, index)]),
    ),
    mutate: (initial) => {
      Object.assign(initial.mappings.x_ticket.fields, {
        x_colour: { dataverseType: 'picklist', options },
        x_colours: { dataverseType: 'multiselectpicklist', options },
      });
      initial.tables.x_ticket = TICKETS.map(([x_name, x_colour, x_colours], index) => ({
        x_ticketid: rowId('d', index + 1),
        x_name,
        x_colour,
        x_colours,
      }));
    },
  });
  const queries = [];
  const read = site.app.store.fetchXml;
  site.app.store.fetchXml = function (xml, ...rest) {
    if (/<entity name="x_ticket"/.test(String(xml))) queries.push(String(xml));
    return read.call(this, xml, ...rest);
  };
  const page = (list) => site.page(`/?list=${list}`);
  const ask = async (list, metaFilter = null) => {
    const encoded = /data-view-layouts="([^"]+)"/.exec(await page(list))[1];
    const [layout] = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    queries.length = 0;
    return site.api('/_services/entity-grid-data.json/site', 'POST', {
      base64SecureConfiguration: layout.Base64SecureConfiguration,
      sortExpression: layout.SortExpression,
      search: '',
      page: 1,
      pageSize: 10,
      filter: null,
      metaFilter,
    });
  };
  return { ...site, page, ask, queries };
}
