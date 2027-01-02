// The invented site of joined-view-site.mjs with exported table permissions, for the joins of x_ref to `contact` and to
// x_case. Every signed-in visitor reads x_ref. R1 names the visitor Ada and her case X1, R2 the contact Ben and his case X3,
// R3 names neither.
import { ROLE, VISITOR, id, join, joinedViewSite } from './joined-view-site.mjs';

const SCOPES = { global: 756150000, contact: 756150001, account: 756150002, parent: 756150003, self: 756150004 };
const permissionId = (number) => id(`a${number}`);
/** An exported permission with Read, from [number, table, scope, { relationship, parent, roles }]. */
const exported = ([number, table, scope, { relationship, parent, roles = [ROLE] } = {}]) => ({
  [`portal/p${number}.tablepermission.yml`]: [
    `adx_entitypermissionid: ${permissionId(number)}`,
    `adx_entityname: Rule ${number}`,
    `adx_entitylogicalname: ${table}`,
    `adx_scope: ${SCOPES[scope]}`,
    'adx_read: true',
    ...(relationship ? [`adx_${scope}relationship: ${relationship}`] : []),
    ...(parent ? [`adx_parententitypermission: ${permissionId(parent)}`] : []),
    ...(roles.length ? ['adx_entitypermission_webrole:', ...roles.map((role) => `- ${role}`)] : []),
    '',
  ].join('\n'),
});
const ITEM = [1, 'x_item', 'global'];
/** What the visitor holds on the listed table x_ref, by name. Rule 8 is the one without its relationship. */
const LISTED = {
  global: [[0, 'x_ref', 'global']],
  'contact without relationship': [[8, 'x_ref', 'contact']],
  'account without relationship': [[8, 'x_ref', 'account']],
  'contact without relationship and global': [
    [8, 'x_ref', 'contact'],
    [0, 'x_ref', 'global'],
  ],
};
const ofAccounts = (roles) => [3, 'contact', 'parent', { relationship: 'contact_customer_accounts', parent: 2, roles }];
const SELF = [4, 'contact', 'self'];
/** What the visitor holds on a joined table, by name. The ids of the permissions stand in the order of their numbers. */
export const HELD = {
  none: [],
  self: [SELF],
  // No account stands below the visitor's.
  'self and parent': [[2, 'account', 'account', { relationship: 'account_parent_account' }], ofAccounts(), SELF],
  'self and parent of every account': [[2, 'account', 'global'], ofAccounts(), SELF],
  global: [[5, 'contact', 'global']],
  'self behind a case': [[7, 'x_case', 'global'], SELF],
  'self and parent of every account behind a case': [
    [7, 'x_case', 'global'],
    [2, 'account', 'global'],
    ofAccounts(),
    SELF,
  ],
  'self and global': [SELF, [5, 'contact', 'global']],
  'child without a role': [[2, 'account', 'global'], ofAccounts([])],
  'contact without relationship': [[6, 'x_case', 'contact']],
  'account without relationship': [[6, 'x_case', 'account']],
  'contact without relationship and global': [
    [6, 'x_case', 'contact'],
    [7, 'x_case', 'global'],
  ],
  'contact without relationship on contacts': [[6, 'contact', 'contact']],
  'contact without relationship and parent': [[2, 'account', 'global'], ofAccounts(), [6, 'contact', 'contact']],
};
/** What a hosted site says about the permission `number` without its relationship; a page prints it as a Liquid error. */
export const brokenText = (number) =>
  `Entity Permission Rule ${number} ${permissionId(number)} Contact Relationship Name field is null.`;
export const BROKEN = `Liquid error: ${brokenText(6)}`;

const person = (type) => join('contact', type).replace('to="contact"', 'to="x_visitor"');
/** The contacts behind a join to x_case. */
const nested = (type) => join('x_case', type, person(type), 'u');
const fetchOf = (root, body = '') =>
  `<fetch version="1.0" mapping="logical"><entity name="${root}"><attribute name="x_name"/><order attribute="x_name"/>${body}</entity></fetch>`;
const VIEWS = Object.fromEntries(
  ['outer', 'inner'].flatMap((type) => [
    [`contact-${type}`, person(type)],
    [`case-${type}`, join('x_case', type)],
  ]),
);
const print = (name) =>
  `{% for r in ${name}.results.entities %}{{ r.x_name }}/{{ r['j.x_name'] | default: '-' }};{% endfor %}`;
/** A page that runs one query, after an earlier one into the same variable where `before` is set. */
const query = (xml, before = '') =>
  `${before && `{% fetchxml q %}${before}{% endfetchxml %}`}<{% fetchxml q %}${xml}{% endfetchxml %}>[${print('q')}]XML{{ q.xml | escape }}`;
const PAGES = {
  ...Object.fromEntries(Object.entries(VIEWS).map(([name, body]) => [name, query(fetchOf('x_ref', body))])),
  'own-contact': query(fetchOf('contact')),
  'own-case': query(fetchOf('x_case')),
  deeper: query(
    fetchOf(
      'x_item',
      `<link-entity name="x_ref" from="x_item" to="x_itemid" link-type="inner" alias="i">${person('inner')}</link-entity>`,
    ),
  ),
  'nested-outer': query(fetchOf('x_ref', nested('outer'))),
  'nested-inner': query(fetchOf('x_ref', nested('inner'))),
  'own-ref': query(fetchOf('x_ref')),
  'case-after': query(fetchOf('x_case'), fetchOf('x_ref')),
};
const view = (body) => ({
  root: 'x_ref',
  columns: ['x_name', 'j.x_name'],
  fetchXml: fetchOf('x_ref', body).replace('<order', '<attribute name="x_refid"/><order'),
});
const views = Object.fromEntries(Object.entries(VIEWS).map(([name, body]) => [name, view(body)]));

/**
 * A running site on `dataModel` whose visitor holds the permissions `held` (a name of HELD) and `listed` (a name of LISTED) on
 * the listed table. Without `account` no contact of
 * the visitor's has one; the other contact always has one.
 */
export async function joinedContactSite(
  t,
  { dataModel, held, listed: own = 'global', account = true, observed, anonymous = false } = {},
) {
  const files = Object.assign(
    {
      'portal/webrole.yml': [
        `- adx_webroleid: ${ROLE}\n  adx_name: Member`,
        anonymous ? '  adx_anonymoususersrole: true' : '  adx_authenticatedusersrole: true',
      ].join('\n'),
      'portal/sitesetting.yml': ['x_ref', 'contact', 'x_case']
        .map(
          (table) =>
            `- adx_name: Webapi/${table}/enabled\n  adx_value: 'true'\n- adx_name: Webapi/${table}/fields\n  adx_value: '${table}id,x_name,x_visitor'`,
        )
        .join('\n'),
    },
    ...[ITEM, ...LISTED[own], ...HELD[held]].map(exported),
  );
  const site = await joinedViewSite(t, {
    dataModel,
    observed,
    anonymous,
    views,
    subgrids: Object.fromEntries(
      Object.entries(views).map(([name, listed]) => [name, { view: listed, relationship: 'x_item_refs' }]),
    ),
    liquid: Object.fromEntries(Object.entries(PAGES).map(([name, source]) => [`q-${name}`, source])),
    files,
    edit(state) {
      state.permissions = [];
      state.simulator.permissionSource = 'exported';
      const { contact, x_ref: listed } = state.mappings;
      contact.fields.x_name = { dataverseType: 'nvarchar' };
      contact.fields.parentcustomerid = { dataverseType: 'lookup', targets: ['account'] };
      listed.relationships.x_visitor = { entity: 'contact', from: 'x_visitor', to: 'contactid', many: false };
      for (const row of state.tables.contact) row.x_name = row.fullname;
      if (!account) delete state.tables.contact[0].parentcustomerid;
      for (const [index, row] of state.tables.x_ref.entries()) row.x_name = `R${index + 1}`;
      delete state.tables.x_ref[2].x_visitor;
    },
  });
  const ordered = (rows) => rows.toSorted().join(';');
  return {
    ...site,
    /** The rows of a Liquid query, the text that stands in place of its tag, and its XML without white space between tags. */
    async liquid(name) {
      const [, tag, rows, xml] = /<([^>]*)>\[([^\]]*)\]XML([^]*)$/.exec((await site.get(`/q-${name}/`)).body);
      const plain = xml.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"');
      return { tag, rows: rows.replace(/;$/, ''), xml: plain.trim().replaceAll(/>\s+</g, '><') };
    },
    /** The rows of the list, the subgrid and the entityview with one view. */
    async grids(name) {
      const shown = [await site.list(name), await site.subgrid(name), await site.entityview(name)];
      return shown.map(({ rows }) => ordered(rows ?? ['refused']));
    },
    /** The status with the error code or the rows of a Web API read. */
    async api(route) {
      const { status, body } = await site.get(`/_api/${route}`);
      const answer = JSON.parse(body);
      if (status !== 200) return `${status} ${answer.error.code}`;
      return answer.value.map((row) => row.x_name + ('x_visitor' in row ? `/${row.x_visitor?.x_name ?? '-'}` : ''));
    },
  };
}
const fetchRoute = (root, body) => `${root}s?fetchXml=${encodeURIComponent(fetchOf(root, body))}`;
/** The fetchXml read of the Web API that joins contacts to x_ref, and the one that joins them behind a join to x_case. */
export const fetchJoin = (type) => fetchRoute('x_ref', person(type));
export const fetchNested = (type) => fetchRoute('x_ref', nested(type));
export const EXPAND = 'x_refs?$select=x_name&$orderby=x_name&$expand=x_visitor($select=x_name)';
/** The condition of the Self permission in the link, and the branch of a Parent one of the contacts of accounts. */
export const SELF_BRANCH = `<filter><condition attribute="contactid" operator="eq" value="${VISITOR}" /></filter>`;
export const accountBranch = (inside) =>
  `<link-entity name="account" from="accountid" to="parentcustomerid" link-type="any">${inside}</link-entity>`;
export const EVERY_ACCOUNT = '<filter><condition attribute="accountid" operator="not-null" /></filter>';
const belowAccount = (account) =>
  `<link-entity name="account" from="accountid" to="parentaccountid" link-type="inner"><filter><condition attribute="accountid" operator="eq" value="${account}" /></filter></link-entity>`;
export const BELOW_OWN_ACCOUNT = belowAccount(id('0a'));
/** The branch for a visitor without an account. */
export const BELOW_NO_ACCOUNT = belowAccount('00000000-0000-0000-0000-000000000000');
