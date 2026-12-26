// The joined-view site with rows for the further kinds of join of a view: x_ref joined to itself over x_next, x_case and
// x_none joined many-to-many and through links in a filter. x_case is read under Contact scope, x_none under no permission.
import { contactGrant, id, joinedViewSite, view, VISITOR } from './joined-view-site.mjs';

const lookup = (table) => ({ dataverseType: 'lookup', targets: [table] });
const toOne = (entity, from) => ({ entity, from, to: `${entity}id`, many: false });
const text = { dataverseType: 'string' };
const ref = (value, table) => ({ id: value, logical_name: table });

// [name, the visitor's, next, case, none, many cases, many none]
const ITEMS = [
  ['I1', true, 'I2', 'C1', 'N1', ['C1'], ['N1']],
  ['I2', true, 'F1', 'C2', 'N2', ['C2'], ['N2']],
  ['I3', true, null, 'C3', 'N3', ['C2', 'C3'], ['N2', 'N3']],
  ['I4', true, 'F2', null, null, [], []],
  ['I5', true, 'I1', 'C4', 'N4', ['C4'], ['N4']],
  ['F1', false, 'I3', null, null, [], []],
  ['F2', false, null, null, null, [], []],
];
/** [number, the visitor's, mark, parent] of the rows C1..C4 of x_case and N1..N4 of x_none. */
const CHILDREN = [
  ['1', true, 'm', 'I1'],
  ['2', false, 'm', 'I2'],
  ['3', true, 'n', 'I3'],
  ['4', false, 'n', 'I5'],
];
const TABLES = [
  ['x_case', 'C', '2', '5', 5],
  ['x_none', 'N', '4', '6', 6],
];
const itemId = (name) => id(`e${ITEMS.findIndex((row) => row[0] === name) + 1}`);
const caseId = (name) => id(`2${name.slice(1)}`);
const noneId = (name) => id(`4${name.slice(1)}`);
const owner = (own) => ref(own ? VISITOR : id('0d'), 'contact');

/** Adds the columns, relationships and rows of this site to the state of the joined-view site. */
export function linkRows(state) {
  const { mappings, tables } = state;
  const listed = mappings.x_ref;
  Object.assign(listed.fields, { x_next: lookup('x_ref'), x_item: lookup('x_item') });
  Object.assign(listed.relationships, {
    x_next: toOne('x_ref', 'x_next'),
    x_next_rows: { entity: 'x_ref', from: 'x_refid', to: 'x_next', many: true },
  });
  for (const [table] of TABLES) {
    const link = `x_ref_${table.slice(2)}`;
    listed.relationships[`${table}_link`] = {
      entity: table,
      from: 'x_refid',
      to: `${table}id`,
      many: true,
      intersect: { entity: link, from: 'x_refid', to: `${table}id` },
    };
    mappings[link] = { entitySet: `${link}set`, idColumn: `${link}id`, isIntersect: true, fields: {} };
    Object.assign(mappings[table].fields, { x_parent: lookup('x_ref'), x_mark: text });
    mappings[table].relationships.x_parent = toOne('x_ref', 'x_parent');
  }
  state.permissions = state.permissions.filter((entry) => entry.entity !== 'x_ref');
  state.permissions.push(contactGrant('ref', 'x_ref'));
  tables.x_ref = ITEMS.map(([name, own, next, one, none]) => ({
    x_refid: itemId(name),
    x_name: name,
    x_item: ref(id('11'), 'x_item'),
    x_visitor: owner(own),
    ...(next && { x_next: ref(itemId(next), 'x_ref') }),
    ...(one && { x_case: ref(caseId(one), 'x_case') }),
    ...(none && { x_none: ref(noneId(none), 'x_none') }),
  }));
  for (const [table, letter, , pair, position] of TABLES) {
    const idOf = table === 'x_case' ? caseId : noneId;
    tables[table] = CHILDREN.map(([number, own, mark, parent]) => ({
      [`${table}id`]: idOf(letter + number),
      x_name: letter + number,
      x_mark: mark,
      x_parent: ref(itemId(parent), 'x_ref'),
      x_visitor: owner(own),
    }));
    const link = `x_ref_${table.slice(2)}`;
    tables[link] = ITEMS.flatMap((row) => row[position].map((other) => [row[0], other])).map(
      ([item, other], index) => ({
        [`${link}id`]: id(pair + (index + 1)),
        x_refid: itemId(item),
        [`${table}id`]: idOf(other),
      }),
    );
  }
}

const NAME = '<attribute name="x_name"/>';
const marked = '<filter><condition attribute="x_mark" operator="eq" value="m"/></filter>';
const filtered = (body) => `<filter>${body}</filter>`;
/** A join of the listed table to itself over x_next. */
export const self = (type, extra = '') =>
  `<link-entity name="x_ref" from="x_refid" to="x_next" link-type="${type}" alias="j">${NAME}${extra}</link-entity>`;
/** A many-to-many join through the intersect table. */
export const many = (table, type, farType = type) =>
  `<link-entity name="x_ref_${table.slice(2)}" from="x_refid" to="x_refid" link-type="${type}" intersect="true">` +
  `<link-entity name="${table}" from="${table}id" to="${table}id" link-type="${farType}" alias="j">${NAME}</link-entity></link-entity>`;
/** A link in a filter to the rows below a listed row. */
export const child = (table, type) =>
  filtered(`<link-entity name="${table}" from="x_parent" to="x_refid" link-type="${type}">${marked}</link-entity>`);
/** A link in a filter to the row behind a lookup. */
export const toRow = (table, type) =>
  filtered(`<link-entity name="${table}" from="${table}id" to="${table}" link-type="${type}">${marked}</link-entity>`);
export const BODIES = {
  'self-outer': self('outer'),
  'self-inner': self('inner'),
  'self-filtered': self('inner', '<filter><condition attribute="x_name" operator="eq" value="F1"/></filter>'),
  'self-down': `<link-entity name="x_ref" from="x_next" to="x_refid" link-type="outer" alias="j">${NAME}</link-entity>`,
  'many-outer-case': many('x_case', 'outer'),
  'many-inner-case': many('x_case', 'inner'),
  'many-outer-none': many('x_none', 'outer'),
  'many-inner-none': many('x_none', 'inner'),
  'any-child-case': child('x_case', 'any'),
  'any-row-case': toRow('x_case', 'any'),
  'any-child-none': child('x_none', 'any'),
  'any-row-none': toRow('x_none', 'any'),
  'not-any-child-case': child('x_case', 'not any'),
  'not-any-row-none': toRow('x_none', 'not any'),
};
const columnsOf = (key) =>
  key.startsWith('many') || (key.startsWith('self') && key !== 'self-filtered') ? ['x_name', 'j.x_name'] : ['x_name'];
export const views = Object.fromEntries(
  Object.entries(BODIES).map(([key, body]) => [key, view(body, { columns: columnsOf(key) })]),
);
export const fetchOf = (body) =>
  `<fetch><entity name="x_ref">${NAME}<attribute name="x_refid"/><order attribute="x_name"/>${body}</entity></fetch>`;
const settings = ['x_ref', 'x_case', 'x_none']
  .flatMap((table) => [
    `- adx_name: Webapi/${table}/enabled\n  adx_value: 'true'`,
    `- adx_name: Webapi/${table}/fields\n  adx_value: '${table}id,x_name,x_next,x_case,x_none,x_parent,x_mark'`,
  ])
  .join('\n');
/** A page for each body that reads it with Liquid fetchxml: its rows, then their number. */
const liquidPage = (body) =>
  `{% fetchxml q %}${fetchOf(body)}{% endfetchxml %}` +
  '{% for r in q.results.entities %}{{ r.x_name }}{% if r["j.x_name"] %}/{{ r["j.x_name"] }}{% endif %};{% endfor %}' +
  '{{ q.results.entities.size }}';

/**
 * The site with a list, a subgrid and a Liquid page for each body of BODIES and of `more`. `edit` changes the state after
 * linkRows.
 */
export async function viewLinkSite(t, { bodies = {}, edit, ...options } = {}) {
  const all = { ...BODIES, ...bodies };
  const listed = {
    ...views,
    ...Object.fromEntries(Object.entries(bodies).map(([key, body]) => [key, view(body, { columns: ['x_name'] })])),
  };
  const site = await joinedViewSite(t, {
    views: listed,
    subgrids: Object.fromEntries(
      Object.keys(listed).map((key) => [key, { view: listed[key], relationship: 'x_item_refs' }]),
    ),
    edit: (state) => {
      linkRows(state);
      edit?.(state);
    },
    liquid: Object.fromEntries(Object.entries(all).map(([key, body]) => [`lq-${key}`, liquidPage(body)])),
    files: { 'portal/sitesetting.yml': settings },
    ...options,
  });
  const shown = (row) => row.x_name + (row['j.x_name'] ? `/${row['j.x_name']}` : '');
  return {
    ...site,
    /** The answer of the portal Web API to a body as FetchXML, with its rows as the grids name them. */
    async fetchApi(key) {
      const answer = await site.get(`/_api/x_refs?fetchXml=${encodeURIComponent(fetchOf(all[key]))}`);
      const body = JSON.parse(answer.body);
      return { status: answer.status, body, rows: body.value?.map(shown) };
    },
    /** The rows of the Liquid page of a body; the last part of the page is their number. */
    async liquid(key) {
      const { body } = await site.get(`/lq-${key}/`);
      return body.trim().split(';').slice(0, -1);
    },
  };
}
