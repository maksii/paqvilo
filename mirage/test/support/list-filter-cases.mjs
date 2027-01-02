// The 25 cases of a list's metadata filters recorded 2027-01-01 (two runs on each of two hosted sites), with invented
// names: three lists, what a visitor does, the metaFilter the page sends and the rows that come back.
import { rowId } from './ticket-forms-site.mjs';

const STARTS = ['Con x', 'Cone', 'Conrad lamp', 'Contoso first'];
export const LIST_FILTER_ROWS = [
  '1 Contoso pen',
  'Beacon light',
  ...STARTS,
  'Old Contoso desk',
  'Plain chair',
  'Zinc box a',
  'Zinc box b',
];
const ALL = LIST_FILTER_ROWS;
const CONTAINS = ALL.slice(0, 7);
const OPTION = ['1 Contoso pen', 'Contoso first', 'Old Contoso desk'];
const ONE = ['1 Contoso pen'];

const condition = (id, extra) => ({ 'adx.id': id, attribute: 'x_name', operator: 'like', ...extra });
const common = { 'adx.id': 0, 'adx.uiorder': 0, 'adx.uiname': 'Ticket name' };
const fetchFilter = (type) => ({
  ...common,
  'adx.filtertype': 'fetchfilter',
  type,
  conditions: [
    condition(0, { 'adx.uiinputtype': 'text', value: '%%' }),
    condition(1, { uiname: 'Contoso only', value: '%Contoso%' }),
  ],
  filters: [],
});
const LISTS = {
  or: fetchFilter('or'),
  and: fetchFilter('and'),
  text: { ...common, 'adx.filtertype': 'textfilter', 'adx.attribute': 'x_name' },
};

/** The sources of the lists "or", "and" and "text", with the IDs rowId('f', 1) to rowId('f', 3). */
export const listFilterFiles = Object.fromEntries(
  Object.entries(LISTS).map(([name, filter], index) => [
    `${name}.list.yml`,
    [
      `adx_entitylistid: ${rowId('f', index + 1)}`,
      `adx_name: ${name}`,
      'adx_entityname: x_ticket',
      'adx_pagesize: 50',
      'adx_filter_enabled: true',
      'adx_filter_definition: |-',
      `  ${JSON.stringify({ entity: { name: 'x_ticket', filters: [filter], links: [] } })}`,
    ].join('\n'),
  ]),
);

// What the visitor does, the metaFilter, and the rows on the lists "or", "and" and "text" (absent: that list has no option).
const STEPS = [
  [{ name: 'as loaded' }, null, ALL, ALL, ALL],
  [{ name: 'Con', type: 'Con' }, '0=Con', STARTS, STARTS, STARTS],
  [{ name: '*Con', type: '*Con' }, '0=*Con', CONTAINS, CONTAINS, CONTAINS],
  [{ name: 'Con and a space', type: 'Con ' }, '0=Con%20', ['Con x'], ['Con x'], ['Con x']],
  [{ name: 'blank', type: '' }, '0=', ALL, ALL, ALL],
  [{ name: 'only the option', type: '', tick: true }, '0=&0=1', OPTION, ONE],
  [
    { name: 'Con and the option', type: 'Con', tick: true },
    '0=Con&0=1',
    CONTAINS.filter((name) => name !== 'Beacon light'),
    [],
  ],
  [{ name: '1', type: '1' }, '0=1', OPTION, ONE, ONE],
  [{ name: 'the address ?mf=0%3DCon', address: '0=Con' }, '0=Con', STARTS, STARTS, STARTS],
];

/** { list, name, type, tick, address, metaFilter, rows } of each case. */
export const LIST_FILTER_CASES = Object.keys(LISTS).flatMap((list, index) =>
  STEPS.filter((step) => step[index + 2]).map(([step, metaFilter, ...rows]) => ({
    list,
    ...step,
    metaFilter,
    rows: rows[index],
  })),
);
