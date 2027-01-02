// The invented site and organization behind the upstream-* replay suites (paqvilo-developer upstream-feedback-parity,
// recorded 2026-12-22 on an Enhanced, Bootstrap 5 site with classic table permissions and on its Dataverse organization):
// the tables of the invented prefix ctso_, the visitor's one web role with its table permissions, the Web API
// settings, the seeded rows and the basic and multistep forms the recordings posted. The names have the length of the
// recorded ones, so a character position in a recorded parse error still holds.
// One simulator serves the site and its organization. A request takes one of these lanes, as it was recorded:
//   page          a page whose web template is the recorded source, read with the recorded query string
//   portal        the portal Web API (/_api)
//   organization  the Dataverse Web API (/api/data/v9.2) of an application user: the System Administrator, or `reader`
//   sdk           IOrganizationService as a plug-in receives it (dispatchSdkCall, which the plug-in host calls), as the
//                 same users
// `reader` may read every table but holds no column security profile, so ctso_secret is hidden from it.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../../server.mjs';
import { builtInKey } from '../../lib/dataverse-elastic.mjs';
import { dispatchSdkCall } from '../../lib/plugin-clr.mjs';
import { signInHeaders } from '../../testing/session.mjs';
import { makeTemporaryDirectory, removeFixtureDirectory } from '../../testing/owned-fixture.mjs';
import {
  addBindFamily,
  BIND_RELATIONSHIPS,
  bindFamilyFiles,
  bindFamilySettings,
  isBindFamily,
} from './upstream-bind-site.mjs';
import {
  addLinkedListFamily,
  isLinkedListFamily,
  LINKED_LIST_RELATIONSHIPS,
  LINKED_LIST_VIEWS,
  linkedListFiles,
} from './upstream-linked-list-site.mjs';
import { addViewJoinFamily, isViewJoinFamily, viewJoinFiles, viewJoinSolution } from './upstream-view-join-site.mjs';
import { addConditionFamily } from './upstream-condition-site.mjs';
import { addJoinFamily, isJoinFamily, JOIN_SETTINGS } from './upstream-join-site.mjs';
import { addRefusalFamily, REFUSAL_SETTINGS } from './upstream-refusal-site.mjs';
import {
  addParentFamily,
  BELOW_RELATIONSHIPS,
  BELOW_VIEWS,
  isBelowFamily,
  isLevelFamily,
  parentFamilyFiles,
  parentFamilySettings,
} from './upstream-parent-site.mjs';
import { replaySettings } from '../support/recorded-settings.mjs';

/** The nth invented id of the fixture. */
export const upstreamId = (n) => `c5c5c5c5-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const UPSTREAM_CONTACT = upstreamId(9001);
const ADMINISTRATOR = upstreamId(9002),
  READER = upstreamId(9003),
  MEMBER = upstreamId(9005);
export const UPSTREAM_ROLE = 'ctso up persona';
/** The web role of a visitor who is not signed in; only the families `areas-*`, `joins-*`, `levels-*`,
 * `selects` and `conditions` have it. */
export const UPSTREAM_ANONYMOUS_ROLE = 'ctso up anonymous';
/** The intersect table between the web roles and their contacts on a site of the enhanced data model. */
const ROLE_CONTACTS = 'powerpagecomponent_mspp_webrole_contact';
/** The web roles that notices are linked to, as [number, name]; the visitor holds neither. */
const OWN_ROLE = 9930;
const SITE_ROLES = [
  [9931, 'readers'],
  [9932, 'editors'],
];
const ROW = {
  named: 1,
  unnamed: 2,
  quoted: 3,
  angle: 4,
  C1: 10,
  T1: 11,
  T2: 12,
  O1: 13,
  O2: 14,
  grade: 20,
  batch: 21,
  line: 22,
  label: 23,
  P1: 31,
  P2: 32,
  P3: 33,
  P4: 34,
  K1: 41,
  K2: 42,
  K3: 43,
  K4: 44,
  K5: 45,
};

/** The seeded rows a case names by key. */
export const upstreamRows = Object.fromEntries(Object.entries(ROW).map(([key, n]) => [key, upstreamId(n)]));

const text = { dataverseType: 'nvarchar', maxLength: 200 };
const lookup = (target) => ({ dataverseType: 'lookup', targets: [target] });
const one = (column, target) => ({ [column]: { entity: target, from: column, to: `${target}id`, many: false } });
// The same, for a relationship whose Delete cascades.
const cascading = (column, target) => {
  const relationship = one(column, target);
  relationship[column].cascade = { delete: 'Cascade' };
  return relationship;
};
const STATE = {
  dataverseType: 'state',
  options: [
    { value: 0, label: 'Active', defaultStatus: 1 },
    { value: 1, label: 'Inactive', defaultStatus: 2 },
  ],
};
const STATUS = {
  dataverseType: 'status',
  options: [
    { value: 1, label: 'Active', state: 0 },
    { value: 2, label: 'Inactive', state: 1 },
  ],
};
const table = (name, set, fields, relationships = {}) => ({
  logicalName: name,
  entitySet: set,
  ownership: 'UserOwned',
  idColumn: `${name}id`,
  nameColumn: 'ctso_name',
  fields: {
    ctso_name: text,
    statecode: STATE,
    statuscode: STATUS,
    createdon: { dataverseType: 'datetime' },
    ...fields,
  },
  relationships,
});
const CHOICES = [
  { value: 100000000, label: 'One' },
  { value: 100000001, label: 'Two' },
];

// The visitor's own columns: markup, percent-encoded markup, and an ampersand with a quotation mark.
const VISITOR_TEXT = {
  ctso_upnote: `<b>"x"&'y'</b>`,
  ctso_upnotb: `%3Cb%3E"x"&'y'%3C/b%3E`,
  ctso_upnotc: 'A&B"c',
  // The two of the pages that hold one expression each (paqvilo-developer online-behaviour-parity/list-g-text).
  ctso_uptnote: "O'Brien <b>",
  ctso_uptnotb: 'A&B"c',
};
// The rows those pages look for: a text as it is and HTML-encoded once and twice, so that the rows found tell which of
// them a condition held. The code names the text; one row fails a condition on the code.
const encoded = (value) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
const inThreeForms = (code, value) => [
  [`${code} raw`, value],
  [`${code} once`, encoded(value)],
  [`${code} twice`, encoded(encoded(value))],
];
const TEXT_ROWS = [
  ...inThreeForms('x amp', 'a&b"c'),
  ...inThreeForms('x lt', `"<&'|tail`),
  ...inThreeForms('x bold', '<b>'),
  ...inThreeForms('x brien', "O'Brien <b>"),
  ...inThreeForms('x abc', 'A&B"c user'),
  ['x percent', '%3Cb%3E'],
  ['x control', 'control'],
  ['no amp', 'a&b"c'],
];
// The rows added before the last pages (family `piped`).
const PIPED_ROWS = inThreeForms('x piped', 'a&b"c|d').slice(0, 2);
const textRow = ([code, name], index) => row('ctso_upttext', 7001 + index, { ctso_code: code, ctso_name: name });
// A later recording: other texts in those columns, two parents named like them, and a child whose code is a parent's name.
const NAMED_TEXT = { ctso_upnote: 'a&b', ctso_upnotb: 'a"b', ctso_upnotc: '%3Cb%3E' };
const NAMED = {
  parents: [
    [35, 'a&b'],
    [36, 'a"b'],
  ],
  child: [46, 'K6', 'P1', 32, 'P2'],
};
const ORDERS_OF_CUSTOMER = 'ctso_customer_ctso_upcustomer_ctso_uporder';
const CHILDREN_OF_PARENT = 'ctso_parent_ctso_upparent_ctso_upchild';
const DETAILS_OF_ROW = 'ctso_row_ctso_upjrow_ctso_upjdet';
const PARTS_OF_ITEM = 'ctso_item_ctso_uphitem_ctso_uphpart';
// [column, label, format, behaviour]
const DATE_COLUMNS = [
  ['ctso_day', 'Day', 'DateOnly', 'DateOnly'],
  ['ctso_daylocal', 'Day local', 'DateOnly', 'UserLocal'],
  ['ctso_moment', 'Moment', 'DateAndTime', 'UserLocal'],
  ['ctso_fixed', 'Fixed', 'DateAndTime', 'TimeZoneIndependent'],
];
// The columns of a parent that may name the visitor, one per permission path.
const PATHS = Array.from({ length: 30 }, (_, index) => index + 1);
const pathNumber = (n) => String(n).padStart(2, '0');
const pathColumn = (n) => `ctso_c${pathNumber(n)}`;
// The tables that belong to an item (list-j-joins): how the visitor reaches each, as the lookup its permission follows.
const OF_ITEM = {
  case: { ctso_visitor: 'contact' },
  acct: { ctso_account: 'account' },
  astep: { ctso_acct: 'ctso_upjacct' },
  mixed: { ctso_visitor: 'contact', ctso_account: 'account' },
  none: {},
  noread: {},
  part: {},
};
// Those a ref row points at.
const OF_REF = ['case', 'acct', 'astep', 'mixed', 'none', 'noread'];
const upj = (name) => `ctso_upj${name}`;
const itemTables = () => {
  const joined = (name, set, lookups, relationships = {}) =>
    table(name, set, Object.fromEntries(Object.entries(lookups).map(([column, target]) => [column, lookup(target)])), {
      ...Object.assign({}, ...Object.entries(lookups).map(([column, target]) => one(column, target))),
      ...relationships,
    });
  const childrenOf = (name) => ({
    [`ctso_item_ctso_upjitem_${upj(name)}`]: { entity: upj(name), from: 'ctso_upjitemid', to: 'ctso_item', many: true },
  });
  const cases = {
    entity: 'ctso_upjcase',
    from: 'ctso_upjitemid',
    to: 'ctso_upjcaseid',
    many: true,
    intersect: { entity: 'ctso_upjitem_case', from: 'ctso_upjitemid', to: 'ctso_upjcaseid' },
  };
  return {
    ctso_upjitem: joined(
      'ctso_upjitem',
      'ctso_upjitems',
      {},
      {
        ...Object.assign({}, ...Object.keys(OF_ITEM).map(childrenOf)),
        ctso_upjitem_case: cases,
      },
    ),
    ...Object.fromEntries(
      Object.entries(OF_ITEM).map(([name, lookups]) => [
        upj(name),
        joined(upj(name), `${upj(name)}s`, { ctso_item: 'ctso_upjitem', ...lookups }),
      ]),
    ),
    ctso_upjref: joined(
      'ctso_upjref',
      'ctso_upjrefs',
      Object.fromEntries(OF_REF.map((name) => [`ctso_r${name}`, upj(name)])),
    ),
    ctso_upjitem_case: {
      logicalName: 'ctso_upjitem_case',
      entitySet: 'ctso_upjitem_caseset',
      idColumn: 'ctso_upjitem_caseid',
      fields: { ctso_upjitemid: lookup('ctso_upjitem'), ctso_upjcaseid: lookup('ctso_upjcase') },
    },
  };
};

const mappings = () => ({
  contact: {
    logicalName: 'contact',
    entitySet: 'contacts',
    idColumn: 'contactid',
    nameColumn: 'fullname',
    fields: {
      fullname: text,
      statecode: STATE,
      ...Object.fromEntries(Object.keys(VISITOR_TEXT).map((name) => [name, text])),
    },
  },
  account: { logicalName: 'account', entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name' },
  ctso_upitem: table('ctso_upitem', 'ctso_upitems', {
    ctso_code: text,
    ctso_secret: { ...text, columnMetadata: { isSecured: true } },
  }),
  ctso_upregion: table('ctso_upregion', 'ctso_upregions'),
  ctso_upttext: table('ctso_upttext', 'ctso_upttexts', { ctso_code: text }),
  ctso_upreq: table(
    'ctso_upreq',
    'ctso_upreqs',
    { ctso_note: text, ctso_reqtext: text, ctso_region: lookup('ctso_upregion') },
    one('ctso_region', 'ctso_upregion'),
  ),
  ctso_upreqb: table('ctso_upreqb', 'ctso_upreqbs', {
    ctso_note: text,
    ctso_choice: { dataverseType: 'picklist', options: CHOICES },
    ctso_date: { dataverseType: 'datetime', dateTimeBehavior: 'DateOnly', format: 'DateOnly' },
    ctso_number: { dataverseType: 'int' },
    ctso_flag: { dataverseType: 'bit' },
  }),
  ctso_upcustomer: table(
    'ctso_upcustomer',
    'ctso_upcustomers',
    {},
    {
      [ORDERS_OF_CUSTOMER]: { entity: 'ctso_uporder', from: 'ctso_upcustomerid', to: 'ctso_customer', many: true },
    },
  ),
  ctso_uporder: table(
    'ctso_uporder',
    'ctso_uporders',
    { ctso_customer: lookup('ctso_upcustomer') },
    {
      ...one('ctso_customer', 'ctso_upcustomer'),
      ctso_uporder_upteam: {
        entity: 'ctso_upteam',
        from: 'ctso_uporderid',
        to: 'ctso_upteamid',
        many: true,
        intersect: { entity: 'ctso_uporder_upteam', from: 'ctso_uporderid', to: 'ctso_upteamid' },
      },
    },
  ),
  ctso_upteam: table('ctso_upteam', 'ctso_upteams', { ctso_lead: lookup('contact') }, one('ctso_lead', 'contact')),
  ctso_uporder_upteam: {
    logicalName: 'ctso_uporder_upteam',
    entitySet: 'ctso_uporder_upteamset',
    idColumn: 'ctso_uporder_upteamid',
    fields: { ctso_uporderid: lookup('ctso_uporder'), ctso_upteamid: lookup('ctso_upteam') },
  },
  ctso_upgrade: table('ctso_upgrade', 'ctso_upgrades'),
  ctso_upbatch: table(
    'ctso_upbatch',
    'ctso_upbatchs',
    { ctso_code: text, ctso_grade: lookup('ctso_upgrade') },
    one('ctso_grade', 'ctso_upgrade'),
  ),
  ctso_upline: table(
    'ctso_upline',
    'ctso_uplines',
    { ctso_code: text, ctso_batch: lookup('ctso_upbatch') },
    one('ctso_batch', 'ctso_upbatch'),
  ),
  ctso_uplabel: table(
    'ctso_uplabel',
    'ctso_uplabels',
    { ctso_text: text, ctso_grade: lookup('ctso_upgrade') },
    one('ctso_grade', 'ctso_upgrade'),
  ),
  ctso_upstate: table('ctso_upstate', 'ctso_upstates'),
  ctso_upparent: table(
    'ctso_upparent',
    'ctso_upparents',
    { ctso_owner: lookup('contact'), ctso_secret: { ...text, columnMetadata: { isSecured: true } } },
    {
      ...one('ctso_owner', 'contact'),
      [CHILDREN_OF_PARENT]: { entity: 'ctso_upchild', from: 'ctso_upparentid', to: 'ctso_parent', many: true },
    },
  ),
  ctso_upchild: table(
    'ctso_upchild',
    'ctso_upchildren',
    { ctso_code: text, ctso_parent: lookup('ctso_upparent') },
    one('ctso_parent', 'ctso_upparent'),
  ),
  ctso_upkind: table(
    'ctso_upkind',
    'ctso_upkinds',
    {
      ctso_note: text,
      ctso_memo: { dataverseType: 'memo', maxLength: 500 },
      ctso_email: { ...text, format: 'Email' },
      ctso_decimal: { dataverseType: 'decimal', precision: 2 },
      ctso_float: { dataverseType: 'double', precision: 2 },
      ctso_money: { dataverseType: 'money', precision: 2 },
      ctso_choices: { dataverseType: 'multiselectpicklist', options: CHOICES },
      ctso_file: { dataverseType: 'file', MaxSizeInKB: 1024 },
      ctso_parent: lookup('ctso_upparent'),
    },
    one('ctso_parent', 'ctso_upparent'),
  ),
  ctso_upelastic: { ...table('ctso_upelastic', 'ctso_upelastics'), tableType: 'Elastic' },
  // The tables of the message recordings (paqvilo-developer online-behaviour-parity/flows-messages): an alternate key, a
  // parent whose delete cascades to its child, a table related to itself and an elastic table with change tracking.
  ctso_upkey: {
    ...table('ctso_upkey', 'ctso_upkeys', { ctso_code: { ...text, label: 'Code' } }),
    alternateKeys: [{ name: 'ctso_upkeycode', label: 'Code key', attributes: ['ctso_code'] }],
  },
  ctso_upfile: table('ctso_upfile', 'ctso_upfiles', { ctso_doc: { dataverseType: 'file', MaxSizeInKB: 1024 } }),
  ctso_uptop: table('ctso_uptop', 'ctso_uptops'),
  ctso_upsub: table(
    'ctso_upsub',
    'ctso_upsubs',
    { ctso_top: lookup('ctso_uptop') },
    cascading('ctso_top', 'ctso_uptop'),
  ),
  ctso_upnode: table(
    'ctso_upnode',
    'ctso_upnodes',
    { ctso_above: lookup('ctso_upnode') },
    cascading('ctso_above', 'ctso_upnode'),
  ),
  ctso_uptrack: {
    ...table('ctso_uptrack', 'ctso_uptracks', { partitionid: text }),
    tableType: 'Elastic',
    alternateKeys: [builtInKey('ctso_uptrackid')],
    dataverseMetadata: { ChangeTrackingEnabled: true },
  },
  // The tables of the permission recordings (paqvilo-developer online-behaviour-parity/list-g-data): bills and their
  // charges, and deals linked to the crews the visitor leads.
  ctso_upbill: table(
    'ctso_upbill',
    'ctso_upbills',
    { ctso_note: text, ctso_payer: lookup('contact') },
    one('ctso_payer', 'contact'),
  ),
  ctso_upcharge: table(
    'ctso_upcharge',
    'ctso_upcharges',
    { ctso_bill: lookup('ctso_upbill') },
    one('ctso_bill', 'ctso_upbill'),
  ),
  ctso_upcrew: table('ctso_upcrew', 'ctso_upcrews', { ctso_lead: lookup('contact') }, one('ctso_lead', 'contact')),
  ctso_updeal: table(
    'ctso_updeal',
    'ctso_updeals',
    { ctso_qty: { dataverseType: 'int' }, ctso_kind: text },
    {
      ctso_updeal_upcrew: {
        entity: 'ctso_upcrew',
        from: 'ctso_updealid',
        to: 'ctso_upcrewid',
        many: true,
        intersect: { entity: 'ctso_updeal_upcrew', from: 'ctso_updealid', to: 'ctso_upcrewid' },
      },
    },
  ),
  ctso_updeal_upcrew: {
    logicalName: 'ctso_updeal_upcrew',
    entitySet: 'ctso_updeal_upcrewset',
    idColumn: 'ctso_updeal_upcrewid',
    fields: { ctso_updealid: lookup('ctso_updeal'), ctso_upcrewid: lookup('ctso_upcrew') },
  },
  // The tables of the file column recordings (the same folder): papers with a file, and the folders they belong to.
  ctso_upfolder: table('ctso_upfolder', 'ctso_upfolders'),
  ctso_uppaper: table(
    'ctso_uppaper',
    'ctso_uppapers',
    { ctso_folder: lookup('ctso_upfolder'), ctso_file: { dataverseType: 'file', MaxSizeInKB: 1024 } },
    one('ctso_folder', 'ctso_upfolder'),
  ),
  // The tables of the field list recording (paqvilo-developer online-behaviour-parity/list-i-fields): badges with a shape.
  // A case names the columns that Webapi/ctso_upbadge/fields and Webapi/ctso_upshape/fields list.
  // All their columns are described, as an exported solution does: only then is a written column known to be absent.
  ctso_upshape: { ...table('ctso_upshape', 'ctso_upshapes'), schemaComplete: true },
  ctso_upbadge: {
    ...table(
      'ctso_upbadge',
      'ctso_upbadges',
      { ctso_shown: text, ctso_other: text, ctso_shape: lookup('ctso_upshape') },
      one('ctso_shape', 'ctso_upshape'),
    ),
    schemaComplete: true,
  },
  // The tables of the join, order and date recordings (paqvilo-developer online-behaviour-parity/list-f-portal): items every
  // visitor reads, lines of an item, cases with a visitor, steps of a case, and rows a form with date columns inserts.
  ctso_upgitem: table('ctso_upgitem', 'ctso_upgitems', { ctso_code: text, ctso_num: { dataverseType: 'int' } }),
  ctso_upgline: table(
    'ctso_upgline',
    'ctso_upglines',
    { ctso_code: text, ctso_num: { dataverseType: 'int' }, ctso_item: lookup('ctso_upgitem') },
    one('ctso_item', 'ctso_upgitem'),
  ),
  ctso_upgcase: table(
    'ctso_upgcase',
    'ctso_upgcases',
    { ctso_item: lookup('ctso_upgitem'), ctso_visitor: lookup('contact') },
    { ...one('ctso_item', 'ctso_upgitem'), ...one('ctso_visitor', 'contact') },
  ),
  ctso_upgstep: table(
    'ctso_upgstep',
    'ctso_upgsteps',
    { ctso_item: lookup('ctso_upgitem'), ctso_case: lookup('ctso_upgcase') },
    { ...one('ctso_item', 'ctso_upgitem'), ...one('ctso_case', 'ctso_upgcase') },
  ),
  ctso_upgdate: table(
    'ctso_upgdate',
    'ctso_upgdates',
    Object.fromEntries(
      DATE_COLUMNS.map(([name, , format, dateTimeBehavior]) => [
        name,
        { dataverseType: 'datetime', format, dateTimeBehavior },
      ]),
    ),
  ),
  // The tables of the recording of a limited FetchXML query (list-j-joins): rows and details every visitor reads, and
  // rows of the visitor.
  ctso_upjrow: table(
    'ctso_upjrow',
    'ctso_upjrows',
    { ctso_code: text, ctso_num: { dataverseType: 'int' } },
    { [DETAILS_OF_ROW]: { entity: 'ctso_upjdet', from: 'ctso_upjrowid', to: 'ctso_row', many: true } },
  ),
  ctso_upjdet: table(
    'ctso_upjdet',
    'ctso_upjdets',
    { ctso_code: text, ctso_num: { dataverseType: 'int' }, ctso_row: lookup('ctso_upjrow') },
    one('ctso_row', 'ctso_upjrow'),
  ),
  ctso_upjown: table(
    'ctso_upjown',
    'ctso_upjowns',
    {
      ctso_code: text,
      ctso_num: { dataverseType: 'int' },
      ctso_row: lookup('ctso_upjrow'),
      ctso_visitor: lookup('contact'),
    },
    { ...one('ctso_row', 'ctso_upjrow'), ...one('ctso_visitor', 'contact') },
  ),
  ...itemTables(),
  // The tables of the permission path recording (list-j-paths): parents with thirty lookups to a contact, and children
  // read through them.
  ctso_upwparent: table(
    'ctso_upwparent',
    'ctso_upwparents',
    Object.fromEntries(PATHS.map((n) => [pathColumn(n), lookup('contact')])),
    Object.assign({}, ...PATHS.map((n) => one(pathColumn(n), 'contact'))),
  ),
  ctso_upwchild: table(
    'ctso_upwchild',
    'ctso_upwchildren',
    { ctso_parent: lookup('ctso_upwparent'), ctso_team: lookup('ctso_upwteam') },
    { ...one('ctso_parent', 'ctso_upwparent'), ...one('ctso_team', 'ctso_upwteam') },
  ),
  ctso_upwteam: table('ctso_upwteam', 'ctso_upwteams'),
  // The tables of the hidden column recording (list-g-data): parts of an item with a secured text column.
  ctso_uphitem: table(
    'ctso_uphitem',
    'ctso_uphitems',
    {},
    { [PARTS_OF_ITEM]: { entity: 'ctso_uphpart', from: 'ctso_uphitemid', to: 'ctso_item', many: true } },
  ),
  ctso_uphpart: table(
    'ctso_uphpart',
    'ctso_uphparts',
    { ctso_secret: { ...text, columnMetadata: { isSecured: true } }, ctso_item: lookup('ctso_uphitem') },
    one('ctso_item', 'ctso_uphitem'),
  ),
});

const ref = (n, logicalName, name) => ({ id: upstreamId(n), logical_name: logicalName, name });
const row = (tableName, n, values) => ({
  [`${tableName}id`]: upstreamId(n),
  statecode: 0,
  statuscode: 1,
  ...values,
});
const tables = () => ({
  contact: [{ contactid: UPSTREAM_CONTACT, fullname: 'Invented visitor', statecode: 0, ...VISITOR_TEXT }],
  account: [],
  ctso_upitem: [
    row('ctso_upitem', ROW.named, { ctso_name: 'Alpha', ctso_code: 'named', ctso_secret: 'Alpha' }),
    row('ctso_upitem', ROW.unnamed, { ctso_name: null, ctso_code: 'unnamed', ctso_secret: null }),
  ],
  ctso_upregion: [
    row('ctso_upregion', ROW.quoted, { ctso_name: 'First "quoted" order' }),
    row('ctso_upregion', ROW.angle, { ctso_name: 'Second <a&b> 50% order' }),
  ],
  ctso_upreq: [],
  ctso_upreqb: [],
  ctso_upttext: TEXT_ROWS.map(textRow),
  ctso_upcustomer: [row('ctso_upcustomer', ROW.C1, { ctso_name: 'C1' })],
  ctso_upteam: ['T1', 'T2'].map((name) =>
    row('ctso_upteam', ROW[name], { ctso_name: name, ctso_lead: ref(9001, 'contact', 'Invented visitor') }),
  ),
  ctso_uporder: ['O1', 'O2'].map((name) =>
    row('ctso_uporder', ROW[name], { ctso_name: name, ctso_customer: ref(ROW.C1, 'ctso_upcustomer', 'C1') }),
  ),
  ctso_uporder_upteam: [
    ['O1', 'T1'],
    ['O1', 'T2'],
    ['O2', 'T1'],
  ].map(([order, team], index) => ({
    ctso_uporder_upteamid: upstreamId(8001 + index),
    ctso_uporderid: upstreamId(ROW[order]),
    ctso_upteamid: upstreamId(ROW[team]),
  })),
  ctso_upgrade: [row('ctso_upgrade', ROW.grade, { ctso_name: 'G1' })],
  ctso_upbatch: [
    row('ctso_upbatch', ROW.batch, {
      ctso_name: 'B1',
      ctso_code: 'BC1',
      ctso_grade: ref(ROW.grade, 'ctso_upgrade', 'G1'),
    }),
  ],
  ctso_upline: [
    row('ctso_upline', ROW.line, {
      ctso_name: 'L1',
      ctso_code: 'LC1',
      ctso_batch: ref(ROW.batch, 'ctso_upbatch', 'B1'),
    }),
  ],
  ctso_uplabel: [
    row('ctso_uplabel', ROW.label, {
      ctso_name: 'label one',
      ctso_text: 'Text one',
      ctso_grade: ref(ROW.grade, 'ctso_upgrade', 'G1'),
    }),
  ],
  ctso_upstate: [],
  // P1 has three children, P2 one, P3 none; P4 has one and is not the visitor's.
  ctso_upparent: [
    ['P1', 'Alpha'],
    ['P2', null],
    ['P3', 'P3'],
    ['P4', null],
  ].map(([name, secret]) =>
    row('ctso_upparent', ROW[name], {
      ctso_name: name,
      ctso_secret: secret,
      ctso_owner: name === 'P4' ? null : ref(9001, 'contact', 'Invented visitor'),
    }),
  ),
  ctso_upchild: [
    ['K1', 'a', 'P1'],
    ['K2', 'a', 'P1'],
    ['K3', 'b', 'P1'],
    ['K4', 'b', 'P2'],
    ['K5', 'c', 'P4'],
  ].map(([name, code, parent]) =>
    row('ctso_upchild', ROW[name], {
      ctso_name: name,
      ctso_code: code,
      ctso_parent: ref(ROW[parent], 'ctso_upparent', parent),
    }),
  ),
  ctso_upkind: [],
  ctso_upelastic: [],
  ctso_upkey: [],
  ctso_upfile: [],
  ctso_uptop: [],
  ctso_upsub: [],
  ctso_upnode: [],
  ctso_uptrack: [],
  // O1 with its charge L1 is the visitor's, O2 with L2 nobody's.
  ctso_upbill: [
    row('ctso_upbill', 201, {
      ctso_name: 'O1',
      ctso_note: 'before',
      ctso_payer: ref(9001, 'contact', 'Invented visitor'),
    }),
    row('ctso_upbill', 202, { ctso_name: 'O2', ctso_note: 'before', ctso_payer: null }),
  ],
  ctso_upcharge: [1, 2].map((n) =>
    row('ctso_upcharge', 210 + n, { ctso_name: `L${n}`, ctso_bill: ref(200 + n, 'ctso_upbill', `O${n}`) }),
  ),
  // The visitor leads both crews. D1 is linked to both, D2 to one, D3 to none.
  ctso_upcrew: [1, 2].map((n) =>
    row('ctso_upcrew', 220 + n, { ctso_name: `T${n}`, ctso_lead: ref(9001, 'contact', 'Invented visitor') }),
  ),
  ctso_updeal: [
    [1, 10, 'a'],
    [2, 5, 'b'],
    [3, 100, 'c'],
  ].map(([n, quantity, kind]) =>
    row('ctso_updeal', 230 + n, { ctso_name: `D${n}`, ctso_qty: quantity, ctso_kind: kind }),
  ),
  ctso_updeal_upcrew: [
    [1, 1],
    [1, 2],
    [2, 1],
  ].map(([deal, crew], index) => ({
    ctso_updeal_upcrewid: upstreamId(241 + index),
    ctso_updealid: upstreamId(230 + deal),
    ctso_upcrewid: upstreamId(220 + crew),
  })),
  // F1 belongs to C1 and F2 to C2; a case uploads the file of F1. C3 has no paper.
  ctso_upfolder: [1, 2, 3].map((n) => row('ctso_upfolder', 300 + n, { ctso_name: `C${n}` })),
  ctso_uppaper: [1, 2].map((n) =>
    row('ctso_uppaper', 310 + n, { ctso_name: `F${n}`, ctso_folder: ref(300 + n, 'ctso_upfolder', `C${n}`) }),
  ),
  // The first badge has the shape, the second none.
  ctso_upshape: [row('ctso_upshape', 611, { ctso_name: 'round', createdon: '2026-12-23T00:54:00Z' })],
  ctso_upbadge: [
    row('ctso_upbadge', 601, {
      ctso_name: 'first',
      ctso_shown: 'one',
      ctso_other: 'x',
      ctso_shape: ref(611, 'ctso_upshape', 'round'),
    }),
    row('ctso_upbadge', 602, { ctso_name: 'second', ctso_shown: 'two', ctso_other: 'y', ctso_shape: null }),
  ],
  // C1 and C4 are the visitor's, and through C1 the steps S1 and S3.
  ctso_upgitem: [
    ['alpha', 1],
    ['beta', 2],
    ['gamma', 3],
    [null, null],
    ['P2', 9],
    ['delta', 4],
  ].map(([code, number], index) =>
    row('ctso_upgitem', 701 + index, { ctso_name: `I${index + 1}`, ctso_code: code, ctso_num: number }),
  ),
  ctso_upgline: [
    ['alpha', 1, 1],
    ['zeta', 3, 2],
    ['BETA', null, 1],
    ['gamma', 7, null],
  ].map(([code, number, item], index) =>
    row('ctso_upgline', 721 + index, {
      ctso_name: `L${index + 1}`,
      ctso_code: code,
      ctso_num: number,
      ctso_item: item && ref(700 + item, 'ctso_upgitem', `I${item}`),
    }),
  ),
  ctso_upgcase: [
    [1, true],
    [1, false],
    [2, false],
    [3, true],
  ].map(([item, own], index) =>
    row('ctso_upgcase', 731 + index, {
      ctso_name: `C${index + 1}`,
      ctso_item: ref(700 + item, 'ctso_upgitem', `I${item}`),
      ctso_visitor: own ? ref(9001, 'contact', 'Invented visitor') : null,
    }),
  ),
  ctso_upgstep: [
    [1, 1],
    [2, 3],
    [3, 1],
    [1, 2],
  ].map(([item, parent], index) =>
    row('ctso_upgstep', 741 + index, {
      ctso_name: `S${index + 1}`,
      ctso_item: ref(700 + item, 'ctso_upgitem', `I${item}`),
      ctso_case: ref(730 + parent, 'ctso_upgcase', `C${parent}`),
    }),
  ),
  ctso_upgdate: [],
  ...pathRows(),
  ...limitedRows(),
  ...hiddenRows(),
});

// The rows of the limited queries as [code, number, row, the visitor's]. The orders by name, code and number all differ.
const numbered = (name, base, letter, rows) =>
  rows.map(([code, number, of, own], index) =>
    row(name, base + index + 1, {
      ctso_name: `${letter}${index + 1}`,
      ctso_code: code,
      ctso_num: number,
      ...(of ? { ctso_row: ref(800 + of, 'ctso_upjrow', `R${of}`) } : {}),
      ...(own === undefined ? {} : { ctso_visitor: own ? ref(9001, 'contact', 'Invented visitor') : null }),
    }),
  );
const limitedRows = () => ({
  ctso_upjrow: numbered('ctso_upjrow', 800, 'R', [
    ['c', 5],
    ['h', 2],
    ['a', 8],
    ['f', 1],
    ['e', 7],
    ['b', 3],
    ['g', 6],
    ['d', 4],
  ]),
  // The last row has no detail.
  ctso_upjdet: numbered('ctso_upjdet', 820, 'D', [
    ['j', 4, 1],
    ['a', 9, 1],
    ['i', 1, 2],
    ['b', 10, 3],
    ['h', 3, 4],
    ['c', 8, 5],
    ['g', 2, 6],
    ['d', 7, 7],
  ]),
  ctso_upjown: numbered('ctso_upjown', 840, 'O', [
    ['c', 5, 1, true],
    ['h', 2, 2, false],
    ['a', 9, 3, true],
    ['f', 1, 4, true],
    ['e', 7, 5, true],
    ['b', 3, 6, false],
    ['g', 6, 7, true],
    ['d', 4, 8, true],
    ['i', 8, 1, true],
  ]),
});

// Pnn names the visitor in its column nn only, PB in the first two and P00 in none. Rnn is the child of Pnn, BOTH of PB
// and NONE of P00.
const pathRows = () => {
  const visitor = ref(9001, 'contact', 'Invented visitor');
  const parents = [[0, 'P00', []], ...PATHS.map((n) => [n, `P${pathNumber(n)}`, [n]]), [50, 'PB', [1, 2]]];
  const childOf = { P00: 'NONE', PB: 'BOTH' };
  return {
    ctso_upwparent: parents.map(([n, name, columns]) =>
      row('ctso_upwparent', 2100 + n, {
        ctso_name: name,
        ...Object.fromEntries(columns.map((column) => [pathColumn(column), visitor])),
      }),
    ),
    ctso_upwchild: parents.map(([n, name]) =>
      row('ctso_upwchild', 2200 + n, {
        ctso_name: childOf[name] ?? name.replace('P', 'R'),
        ctso_parent: ref(2100 + n, 'ctso_upwparent', name),
        ctso_team: name === 'P03' ? ref(2301, 'ctso_upwteam', 'TA') : null,
      }),
    ),
    ctso_upwteam: [row('ctso_upwteam', 2301, { ctso_name: 'TA' })],
  };
};

// The items and parts of the hidden column recording. The fourth item has no part.
const hiddenRows = () => ({
  ctso_uphitem: [1, 2, 3, 4].map((n) => row('ctso_uphitem', 750 + n, { ctso_name: `I${n}` })),
  ctso_uphpart: [
    ['Alpha', 1],
    [null, 1],
    [null, 2],
    ['Beta', 3],
  ].map(([secret, item], index) =>
    row('ctso_uphpart', 761 + index, {
      ctso_name: `K${index + 1}`,
      ctso_secret: secret,
      ctso_item: ref(750 + item, 'ctso_uphitem', `I${item}`),
    }),
  ),
});
// The later one: the parts of one item, whose hidden values are in another order than their names and ids.
const hiddenOrderRows = () => ({
  ctso_uphitem: [row('ctso_uphitem', 770, { ctso_name: 'V' })],
  ctso_uphpart: ['Delta', 'Alpha', 'Gamma', 'Beta'].map((secret, index) =>
    row('ctso_uphpart', 771 + index, {
      ctso_name: `V${index + 1}`,
      ctso_secret: secret,
      ctso_item: ref(770, 'ctso_uphitem', 'V'),
    }),
  ),
});

// The rows of the item recording, for a visitor who belongs to an account. The first item has two children of the visitor
// and one of somebody else, the second only one of somebody else, the third one of the visitor and the fourth none; a
// sixth child has no item. A mixed child is the visitor's by the contact, the account or both.
const ITEM_CHILDREN = [
  [1, true],
  [1, true],
  [1, false],
  [2, false],
  [3, true],
  [null, true],
];
const ITEM_BASE = { case: 2710, acct: 2720, astep: 2730, mixed: 2750, none: 2760, noread: 2770, part: 2780 };
const itemRows = () => {
  const contact = (own) => (own ? ref(9001, 'contact', 'Invented visitor') : ref(9004, 'contact', 'Another visitor'));
  const account = (own) => (own ? ref(9101, 'account', 'Invented account') : ref(9102, 'account', 'Another account'));
  const reach = {
    case: (own) => ({ ctso_visitor: contact(own) }),
    acct: (own) => ({ ctso_account: account(own) }),
    astep: (own) => ({ ctso_acct: ref(ITEM_BASE.acct + (own ? 1 : 3), 'ctso_upjacct', own ? 'X1' : 'X3') }),
    mixed: (own, n) => ({ ctso_visitor: contact(own && n !== 2), ctso_account: account(own && n !== 1) }),
  };
  const children = (name) =>
    ITEM_CHILDREN.map(([item, own], index) =>
      row(upj(name), ITEM_BASE[name] + index + 1, {
        ctso_name: `X${index + 1}`,
        ctso_item: item && ref(2600 + item, 'ctso_upjitem', `I${item}`),
        ...reach[name]?.(own, index + 1),
      }),
    );
  const pointed = (child) =>
    Object.fromEntries(
      OF_REF.map((name) => [`ctso_r${name}`, child && ref(ITEM_BASE[name] + child, upj(name), `X${child}`)]),
    );
  return {
    contact: [
      {
        contactid: UPSTREAM_CONTACT,
        fullname: 'Invented visitor',
        statecode: 0,
        ...VISITOR_TEXT,
        parentcustomerid: account(true),
      },
      { contactid: upstreamId(9004), fullname: 'Another visitor', statecode: 0 },
    ],
    account: [true, false].map((own) => ({ accountid: account(own).id, name: account(own).name, statecode: 0 })),
    ctso_upjitem: [1, 2, 3, 4].map((n) => row('ctso_upjitem', 2600 + n, { ctso_name: `I${n}` })),
    ...Object.fromEntries(Object.keys(OF_ITEM).map((name) => [upj(name), children(name)])),
    ctso_upjitem_case: ITEM_CHILDREN.flatMap(([item], index) =>
      item
        ? [
            {
              ctso_upjitem_caseid: upstreamId(2701 + index),
              ctso_upjitemid: upstreamId(2600 + item),
              ctso_upjcaseid: upstreamId(ITEM_BASE.case + index + 1),
            },
          ]
        : [],
    ),
    // One points at the visitor's children, one at somebody else's, one at none.
    ctso_upjref: [1, 3, null].map((child, index) =>
      row('ctso_upjref', 2790 + index, { ctso_name: `F${index + 1}`, ...pointed(child) }),
    ),
  };
};

const READ = ['read'],
  EDIT = ['read', 'update', 'create', 'append', 'appendTo'];
const permission = (n, entity, operations, extra = { scope: 'global' }) => ({
  id: upstreamId(n),
  entity,
  roles: [UPSTREAM_ROLE],
  operations,
  ...extra,
});
// The visitor's bills with the rights the recording gave them, and the charges read through that permission.
const bills = (operations) => () => [
  ...FAMILY.global(),
  permission(251, 'ctso_upbill', operations, { scope: 'contact', field: 'ctso_payer' }),
  permission(252, 'ctso_upcharge', READ, {
    scope: 'parent',
    parentPermissionId: upstreamId(251),
    relationship: { entity: 'ctso_upbill', from: 'ctso_bill', to: 'ctso_upbillid' },
  }),
];
// The first `count` paths to a child: a contact permission on the parent per column, and over each a parent permission on
// the child, all through the child's one lookup. The recordings above the limit could read the teams too.
const paths = (count, teams) => () => [
  ...FAMILY.global(),
  ...PATHS.slice(0, count).flatMap((n) => [
    permission(2400 + n, 'ctso_upwparent', READ, { scope: 'contact', field: pathColumn(n) }),
    permission(2450 + n, 'ctso_upwchild', READ, {
      scope: 'parent',
      parentPermissionId: upstreamId(2400 + n),
      relationship: { entity: 'ctso_upwparent', from: 'ctso_parent', to: 'ctso_upwparentid' },
    }),
  ]),
  ...(teams ? [permission(2499, 'ctso_upwteam', READ)] : []),
];
// Items, their parts and the refs are for every visitor; no permission names ctso_upjnone.
const itemPermissions = () => [
  ...FAMILY.global(),
  permission(2811, 'ctso_upjitem', READ),
  permission(2812, 'ctso_upjpart', READ),
  permission(2813, 'ctso_upjref', READ),
  permission(2814, 'ctso_upjcase', READ, { scope: 'contact', field: 'ctso_visitor' }),
  permission(2815, 'ctso_upjacct', READ, { scope: 'account', field: 'ctso_account' }),
  permission(2817, 'ctso_upjastep', READ, {
    scope: 'parent',
    parentPermissionId: upstreamId(2815),
    relationship: { entity: 'ctso_upjacct', from: 'ctso_acct', to: 'ctso_upjacctid' },
  }),
  permission(2819, 'ctso_upjmixed', READ, { scope: 'contact', field: 'ctso_visitor' }),
  permission(2820, 'ctso_upjmixed', READ, { scope: 'account', field: 'ctso_account' }),
  permission(2821, 'ctso_upjnoread', ['create', 'update']),
];
// The permissions of the join recording, which every visitor holds: [number, table] by the name used in FAMILY.
const GLOBAL = { scope: 'global' },
  OF_VISITOR = { scope: 'contact', field: 'ctso_visitor' },
  OF_PERSON = { scope: 'contact', field: 'ctso_person' },
  OF_ACCOUNT = { scope: 'account', field: 'ctso_account' },
  OF_MEMBER = {
    scope: 'contact',
    identityRelationship: {
      entity: 'contact',
      from: 'powerpagecomponentid',
      to: 'contactid',
      many: true,
      intersect: { entity: ROLE_CONTACTS, from: 'powerpagecomponentid', to: 'contactid' },
    },
  };
const AREA_TABLES = {
  area: [2911, 'ctso_upqarea'],
  notice: [2912, 'ctso_upqnotice'],
  topic: [2913, 'ctso_upqtopic'],
  tag: [2914, 'ctso_upqtag'],
  role: [2915, 'powerpagecomponent'],
  peerrow: [2916, 'ctso_upqpeerrow'],
};
const areaPermissions = (scopes) => () => [
  ...FAMILY.global(),
  ...Object.entries(scopes).map(([name, scope]) =>
    permission(...AREA_TABLES[name], READ, { ...scope, roles: [UPSTREAM_ROLE, UPSTREAM_ANONYMOUS_ROLE] }),
  ),
];
// The permissions on the parent and child tables, which the recordings changed between their phases.
const FAMILY = {
  global: () => [permission(130, 'ctso_upparent', EDIT), permission(131, 'ctso_upchild', READ)],
  contact: () => [
    permission(130, 'ctso_upparent', EDIT, { scope: 'contact', field: 'ctso_owner' }),
    permission(131, 'ctso_upchild', READ),
  ],
  parent: () => [
    permission(130, 'ctso_upparent', EDIT, { scope: 'contact', field: 'ctso_owner' }),
    permission(131, 'ctso_upchild', READ, {
      scope: 'parent',
      parentPermissionId: upstreamId(130),
      relationship: { entity: 'ctso_upparent', from: 'ctso_parent', to: 'ctso_upparentid' },
    }),
  ],
  names: () => [],
  'names-more': () => [],
  writable: () => [permission(130, 'ctso_upparent', EDIT), permission(131, 'ctso_upchild', EDIT)],
  piped: () => FAMILY.global(),
  // The parent scope for a visitor who owns no parent (UNOWNED clears the owners).
  unowned: () => FAMILY.parent(),
  // The visitor reads their own parents, P5 among them, and writes children: the forms with a lookup to the parent.
  lookup: () => [
    permission(130, 'ctso_upparent', EDIT, { scope: 'contact', field: 'ctso_owner' }),
    permission(131, 'ctso_upchild', EDIT),
  ],
  'bills-write': bills(['update']),
  'bills-write-read': bills(['update', 'read']),
  'bills-create': bills(['create']),
  'bills-nothing': bills([]),
  'paths-2': paths(2, false),
  'paths-15': paths(15, true),
  'paths-16': paths(16, true),
  // The items and what belongs to them (itemRows).
  items: itemPermissions,
  // The same with views that join those tables, their lists and the subgrids of an item (JOINED_VIEWS).
  views: itemPermissions,
  // No case names the visitor (siteTables clears them).
  'cases-unowned': () => FAMILY.global(),
  // The parts of one item (hiddenOrderRows).
  'hidden-order': () => FAMILY.global(),
  // The areas, their notices and what a notice leads to, for a visitor who is signed in and for one who is not (addAreaTables).
  'areas-open': areaPermissions({ area: GLOBAL, notice: GLOBAL }),
  'areas-closed': areaPermissions({ area: GLOBAL }),
  'areas-guard': areaPermissions({ area: GLOBAL, notice: GLOBAL, topic: OF_PERSON, tag: OF_VISITOR, role: OF_MEMBER }),
  'areas-guardclosed': areaPermissions({ area: GLOBAL, topic: OF_PERSON, tag: OF_ACCOUNT }),
  'areas-near': areaPermissions({ area: GLOBAL, notice: OF_VISITOR }),
  // Notices and rows with a peer for every visitor, contacts for the one who is signed in (addSelectTables).
  selects: () => [...areaPermissions({ notice: GLOBAL, peerrow: GLOBAL })(), permission(2917, 'contact', READ)],
  // Jots for every visitor (upstream-condition-site.mjs adds them and their permission).
  conditions: () => [],
  // Notices, topics and children with every right (upstream-refusal-site.mjs adds them and their permissions).
  refusals: () => [],
};
const familyPermissions = (family) =>
  isParentFamily(family) ||
  isJoinFamily(family) ||
  isBindFamily(family) ||
  isLinkedListFamily(family) ||
  isViewJoinFamily(family)
    ? []
    : FAMILY[family]();
const permissions = (family) => [
  permission(101, 'ctso_upitem', READ),
  permission(102, 'ctso_upregion', EDIT),
  permission(160, 'ctso_upttext', READ),
  permission(103, 'ctso_upreq', EDIT),
  permission(110, 'ctso_upcustomer', EDIT),
  permission(111, 'ctso_upteam', READ, { scope: 'contact', field: 'ctso_lead' }),
  // Orders are read through the teams they are linked to: a parent scope over an N:N relationship.
  permission(112, 'ctso_uporder', READ, {
    scope: 'parent',
    parentPermissionId: upstreamId(111),
    relationship: {
      entity: 'ctso_upteam',
      from: 'ctso_uporderid',
      to: 'ctso_upteamid',
      intersect: { entity: 'ctso_uporder_upteam', from: 'ctso_uporderid', to: 'ctso_upteamid' },
    },
  }),
  permission(113, 'ctso_upline', READ),
  permission(114, 'ctso_upbatch', READ),
  permission(115, 'ctso_upgrade', READ),
  permission(116, 'ctso_uplabel', READ),
  permission(120, 'ctso_upreqb', EDIT),
  permission(137, 'ctso_upkind', EDIT),
  permission(253, 'ctso_upcrew', READ, { scope: 'contact', field: 'ctso_lead' }),
  permission(254, 'ctso_updeal', READ, {
    scope: 'parent',
    parentPermissionId: upstreamId(253),
    relationship: {
      entity: 'ctso_upcrew',
      from: 'ctso_updealid',
      to: 'ctso_upcrewid',
      intersect: { entity: 'ctso_updeal_upcrew', from: 'ctso_updealid', to: 'ctso_upcrewid' },
    },
  }),
  permission(261, 'ctso_upfolder', READ),
  permission(262, 'ctso_uppaper', EDIT),
  permission(263, 'ctso_upshape', [...EDIT, 'delete']),
  permission(264, 'ctso_upbadge', [...EDIT, 'delete']),
  permission(301, 'ctso_upgitem', READ),
  permission(303, 'ctso_upgline', READ),
  permission(305, 'ctso_upgdate', EDIT),
  permission(306, 'ctso_upgcase', READ, { scope: 'contact', field: 'ctso_visitor' }),
  permission(307, 'ctso_upgstep', READ, {
    scope: 'parent',
    parentPermissionId: upstreamId(306),
    relationship: { entity: 'ctso_upgcase', from: 'ctso_case', to: 'ctso_upgcaseid' },
  }),
  permission(311, 'ctso_upjrow', READ),
  permission(312, 'ctso_upjdet', READ),
  permission(313, 'ctso_upjown', READ, { scope: 'contact', field: 'ctso_visitor' }),
  ...familyPermissions(family),
];

/** Whether a family is one of the join recording that also read without a sign-in. */
const hasAreas = (family) => family?.startsWith('areas-') === true;
/** Whether a family's site also answers a visitor who is not signed in. */
const hasAnonymous = (family) => hasAreas(family) || isJoinFamily(family) || ['selects', 'conditions'].includes(family);
/** Whether a family is one of the recordings about permissions with a parent permission (upstream-parent-site.mjs). */
const isParentFamily = (family) => isBelowFamily(family) || isLevelFamily(family);
const web = (name, fields) => ({ [`Webapi/${name}/enabled`]: 'true', [`Webapi/${name}/fields`]: fields });
const SETTINGS = {
  'Site/BootstrapV5Enabled': 'true',
  ...web('ctso_upitem', 'ctso_upitemid,ctso_name,ctso_code,ctso_secret'),
  ...web('ctso_upregion', 'ctso_upregionid,ctso_name'),
  ...web('ctso_upreq', 'ctso_upreqid,ctso_name,ctso_note,ctso_reqtext,ctso_region'),
  ...web('ctso_uporder', 'ctso_uporderid,ctso_name,ctso_customer'),
  ...web('ctso_upline', 'ctso_uplineid,ctso_name,ctso_code,ctso_batch'),
  ...web('ctso_uplabel', 'ctso_uplabelid,ctso_name,ctso_text,ctso_grade'),
  ...web('ctso_upparent', 'ctso_upparentid,ctso_name,ctso_secret'),
  ...web('ctso_upbill', 'ctso_upbillid,ctso_name,ctso_note,ctso_payer'),
  ...web('ctso_upcharge', 'ctso_upchargeid,ctso_name,ctso_bill'),
  ...web('ctso_upcrew', 'ctso_upcrewid,ctso_name,ctso_lead'),
  ...web('ctso_updeal', 'ctso_updealid,ctso_name,ctso_qty,ctso_kind'),
  ...web('ctso_upfolder', 'ctso_upfolderid,ctso_name'),
  ...web('ctso_uppaper', 'ctso_uppaperid,ctso_name,ctso_folder,ctso_file,ctso_file_name,createdon'),
  ...web('ctso_upshape', 'ctso_upshapeid,ctso_name'),
  ...web('ctso_upbadge', 'ctso_shown'),
  ...web('ctso_upgitem', 'ctso_upgitemid,ctso_name,ctso_code,ctso_num'),
  ...web('ctso_upgline', 'ctso_upglineid,ctso_name,ctso_code,ctso_num,ctso_item'),
  ...web('ctso_upgcase', 'ctso_upgcaseid,ctso_name,ctso_item,ctso_visitor'),
  ...web('ctso_upgstep', 'ctso_upgstepid,ctso_name,ctso_item,ctso_case'),
  ...web('ctso_upjrow', 'ctso_upjrowid,ctso_name,ctso_code,ctso_num'),
  ...web('ctso_upjdet', 'ctso_upjdetid,ctso_name,ctso_code,ctso_num,ctso_row'),
  ...web('ctso_upjown', 'ctso_upjownid,ctso_name,ctso_code,ctso_num,ctso_row,ctso_visitor'),
  ...web('ctso_upwparent', 'ctso_upwparentid,ctso_name'),
  ...web('ctso_upwchild', 'ctso_upwchildid,ctso_name,ctso_parent,ctso_team'),
  ...web('ctso_upwteam', 'ctso_upwteamid,ctso_name'),
  ...web('ctso_upjitem', 'ctso_upjitemid,ctso_name'),
  ...Object.assign({}, ...Object.keys(OF_ITEM).map((name) => web(upj(name), `${upj(name)}id,ctso_name,ctso_item`))),
  ...web('ctso_upjref', `ctso_upjrefid,ctso_name,${OF_REF.map((name) => `ctso_r${name}`).join(',')}`),
};

// ---- The forms

const field = (name, label, extra = {}) => ({ name, label, type: 'text', dataverseType: 'nvarchar', ...extra });
const REQUEST = [
  field('ctso_note', 'Note', { maxLength: 200 }),
  field('ctso_reqtext', 'Required text', { maxLength: 200, required: true }),
  field('ctso_region', 'Region', { type: 'lookup', dataverseType: 'lookup', target: 'ctso_upregion', required: true }),
];
const REQUEST_B = [
  field('ctso_note', 'Note', { maxLength: 200 }),
  field('ctso_choice', 'Required choice', {
    type: 'select',
    dataverseType: 'picklist',
    options: CHOICES,
    required: true,
  }),
  field('ctso_date', 'Required date', {
    type: 'date',
    dataverseType: 'datetime',
    format: 'DateOnly',
    dateTimeBehavior: 'DateOnly',
    required: true,
  }),
  field('ctso_number', 'Required number', {
    type: 'number',
    dataverseType: 'int',
    minimum: -2147483648,
    maximum: 2147483647,
    required: true,
  }),
  field('ctso_flag', 'Required flag', { type: 'checkbox', dataverseType: 'bit', required: true }),
];
// One required column per kind; the lookup is a dialog, or a drop-down on the form whose metadata says so.
const amount = (name, label, dataverseType) =>
  field(name, label, { type: 'number', dataverseType, precision: 2, minimum: 0, maximum: 1000, required: true });
const KIND = [
  field('ctso_note', 'Note', { maxLength: 200 }),
  field('ctso_memo', 'Required memo', { type: 'textarea', dataverseType: 'memo', maxLength: 500, required: true }),
  field('ctso_email', 'Required email', { type: 'email', format: 'Email', maxLength: 200, required: true }),
  amount('ctso_decimal', 'Required decimal', 'decimal'),
  amount('ctso_float', 'Required float', 'double'),
  amount('ctso_money', 'Required money', 'money'),
  field('ctso_choices', 'Required choices', {
    type: 'multiselect',
    dataverseType: 'multiselectpicklist',
    options: CHOICES,
    required: true,
  }),
  field('ctso_file', 'Required file', { type: 'file', dataverseType: 'file', required: true }),
  field('ctso_parent', 'Required parent', {
    type: 'lookup',
    dataverseType: 'lookup',
    target: 'ctso_upparent',
    required: true,
  }),
];
// One optional column per kind of date.
const DATES = [
  field('ctso_name', 'Name', { maxLength: 200 }),
  ...DATE_COLUMNS.map(([name, label, format, dateTimeBehavior]) =>
    field(name, label, { type: 'date', dataverseType: 'datetime', format, dateTimeBehavior }),
  ),
];
// A child and its parent, whose lookup uses a view of the parents that start with P.
const CHILD = [
  field('ctso_name', 'Name', { maxLength: 200 }),
  field('ctso_parent', 'Parent', {
    type: 'lookup',
    dataverseType: 'lookup',
    target: 'ctso_upparent',
    lookupView: {
      id: upstreamId(5102),
      entity: 'ctso_upparent',
      name: 'ctso up listed parents',
      fetchXml:
        '<fetch version="1.0" mapping="logical"><entity name="ctso_upparent"><attribute name="ctso_name" /><attribute name="ctso_upparentid" /><order attribute="ctso_name" descending="false" /><filter type="and"><condition attribute="ctso_name" operator="like" value="P%" /></filter></entity></fetch>',
    },
  }),
];
// [form id, form name, page, edits a child, the lookup is a drop-down]
const CHILD_FORMS = [
  ['childdialog', 'ctso up Child Dialog', 'ctso-up-child-dialog', false, false],
  ['childdropdown', 'ctso up Child Dropdown', 'ctso-up-child-dropdown', false, true],
  ['childeditdialog', 'ctso up Child Edit Dialog', 'ctso-up-child-edit-dialog', true, false],
  ['childeditdropdown', 'ctso up Child Edit Dropdown', 'ctso-up-child-edit-dropdown', true, true],
];
// The customer form: its name and a subgrid of the customer's orders, whose view asks for distinct="false".
const CUSTOMER = {
  entity: 'ctso_upcustomer',
  fields: [field('ctso_name', 'Name', { maxLength: 200 })],
  layout: [
    {
      name: 'general',
      columns: [
        {
          sections: [
            {
              name: 'general',
              rows: [
                [{ name: 'ctso_name' }],
                [
                  {
                    type: 'subgrid',
                    id: 'orders',
                    entity: 'ctso_uporder',
                    relationship: ORDERS_OF_CUSTOMER,
                    viewId: upstreamId(5101),
                    label: 'Orders',
                    recordsPerPage: 10,
                    fields: [{ name: 'ctso_name', label: 'Name' }],
                    fetchXml:
                      '<fetch version="1.0" mapping="logical" distinct="false"><entity name="ctso_uporder"><attribute name="ctso_name" /><attribute name="ctso_uporderid" /><order attribute="ctso_name" descending="false" /></entity></fetch>',
                  },
                ],
              ],
            },
          ],
        },
      ],
    },
  ],
};
// ---- Views that join a table with other permissions (list-j-joins, block L): the `views` family is the items, whose refs
// belong to an item and whose cases point at a row that no permission names, with a list per view and the item's subgrids.
const VIEW_NAME = '<attribute name="ctso_name" />';
const joinedTo = (name, column, type, inner = VIEW_NAME) =>
  `<link-entity name="${upj(name)}" from="${upj(name)}id" to="${column}" link-type="${type}" alias="a_${name}">${inner}</link-entity>`;
// [key, the listed table, its join, the joined column]
const JOINED_VIEWS = [
  ['itemouter', 'ref', joinedTo('item', 'ctso_item', 'outer'), 'a_item.ctso_name'],
  ['caseouter', 'ref', joinedTo('case', 'ctso_rcase', 'outer'), 'a_case.ctso_name'],
  ['caseinner', 'ref', joinedTo('case', 'ctso_rcase', 'inner'), 'a_case.ctso_name'],
  ['acctouter', 'ref', joinedTo('acct', 'ctso_racct', 'outer'), 'a_acct.ctso_name'],
  ['noneouter', 'ref', joinedTo('none', 'ctso_rnone', 'outer'), 'a_none.ctso_name'],
  [
    'casefilter',
    'ref',
    joinedTo(
      'case',
      'ctso_rcase',
      'inner',
      '<filter type="and"><condition attribute="ctso_name" operator="eq" value="X3" /></filter>',
    ),
  ],
  [
    'casechildren',
    'item',
    `<link-entity name="ctso_upjcase" from="ctso_item" to="ctso_upjitemid" link-type="outer" alias="a_case">${VIEW_NAME}</link-entity>`,
    'a_case.ctso_name',
  ],
  ['caseroot', 'case', joinedTo('none', 'ctso_none', 'outer'), 'a_none.ctso_name'],
].map(([key, name, join, joined], index) => ({
  key,
  id: upstreamId(5201 + index),
  table: upj(name),
  columns: ['ctso_name', ...(joined ? [joined] : [])],
  fetchXml: `<fetch version="1.0" mapping="logical"><entity name="${upj(name)}">${VIEW_NAME}<attribute name="${upj(name)}id" /><order attribute="ctso_name" descending="false" />${join}</entity></fetch>`,
}));
const joinedView = (key) => JOINED_VIEWS.find((view) => view.key === key);
const OF_AN_ITEM = 'ctso_upjitem_ref_item';
const NONE_OF_CASE = 'ctso_none';
/** A form of an item with a subgrid per view: [view, the relationship to the item]. */
const itemForm = (grids) => ({
  entity: 'ctso_upjitem',
  fields: [field('ctso_name', 'Name', { maxLength: 200 })],
  layout: [
    {
      name: 'general',
      columns: [
        {
          sections: [
            {
              name: 'general',
              rows: [
                [{ name: 'ctso_name' }],
                ...grids.map(([key, relationship]) => [
                  {
                    type: 'subgrid',
                    id: key,
                    entity: joinedView(key).table,
                    relationship,
                    viewId: joinedView(key).id,
                    label: key,
                    recordsPerPage: 10,
                    fields: joinedView(key).columns.map((name) => ({ name, label: name })),
                    fetchXml: joinedView(key).fetchXml,
                  },
                ]),
              ],
            },
          ],
        },
      ],
    },
  ],
});
const viewSchemas = () => ({
  itemgrids: itemForm(['caseouter', 'acctouter', 'noneouter', 'caseinner'].map((key) => [key, OF_AN_ITEM])),
  itemcases: itemForm([['caseroot', 'ctso_item_ctso_upjitem_ctso_upjcase']]),
});
function addViewTables(mappings, tables) {
  const add = (table, column, target) => {
    mappings[table].fields[column] = lookup(target);
    Object.assign(mappings[table].relationships, one(column, target));
  };
  add('ctso_upjref', 'ctso_item', 'ctso_upjitem');
  add('ctso_upjcase', NONE_OF_CASE, 'ctso_upjnone');
  mappings.ctso_upjitem.relationships[OF_AN_ITEM] = {
    entity: 'ctso_upjref',
    from: 'ctso_upjitemid',
    to: 'ctso_item',
    many: true,
  };
  for (const own of tables.ctso_upjref) own.ctso_item = ref(2601, 'ctso_upjitem', 'I1');
  tables.ctso_upjcase.forEach((own, index) => {
    own[NONE_OF_CASE] = ref(ITEM_BASE.none + index + 1, 'ctso_upjnone', own.ctso_name);
  });
}
/**
 * The tables of the two recordings about the table name of a reference (families `names` and `names-more`): a row with a
 * lookup to one table, one to two tables and one to a customer, its two targets, and a customer of each kind. The type
 * codes are the recorded ones, because a refusal prints them; the second recording made its tables anew. A refusal of the
 * second one prints the schema name of a relationship too.
 */
function addNameTables(mappings, tables, family) {
  const more = family === 'names-more';
  const [target, other] = ['ctso_upltgt', 'ctso_uploth'];
  const navigations = (column, ends) =>
    Object.fromEntries(
      Object.entries(ends).map(([entity, end]) => [
        `${column}_${entity}`,
        { entity, from: column, to: `${entity}id`, many: false, ...(more ? { schemaName: `ctso_uplrow_${end}` } : {}) },
      ]),
    );
  Object.assign(mappings, {
    [target]: {
      ...table(target, `${target}s`),
      dataverseMetadata: { schemaName: target, ObjectTypeCode: more ? 11278 : 11274 },
    },
    [other]: table(other, `${other}s`),
    ctso_uplrow: table(
      'ctso_uplrow',
      'ctso_uplrows',
      {
        ctso_one: lookup(target),
        ctso_two: { dataverseType: 'lookup', targets: [target, other] },
        ctso_cust: { dataverseType: 'customer', targets: ['account', 'contact'] },
      },
      {
        ...one('ctso_one', target),
        ...navigations('ctso_two', { [target]: 'two_tgt', [other]: 'two_oth' }),
        ...navigations('ctso_cust', { account: 'cust_account', contact: 'cust_contact' }),
      },
    ),
  });
  // A privilege is named after the schema name, which the recorded table writes like its logical name.
  if (more) mappings.ctso_uplrow.dataverseMetadata = { schemaName: 'ctso_uplrow' };
  mappings.contact.fields.lastname = text;
  tables[target] = [9801, 9802].map((n, index) => row(target, n, { ctso_name: `ctso upl ${index ? 'T0' : 'T'}` }));
  tables[other] = [row(other, 9803, { ctso_name: 'ctso upl O' })];
  tables.account.push({ accountid: upstreamId(9805), name: 'Invented account', statecode: 0 });
  tables.contact.push({ contactid: upstreamId(9806), fullname: 'Invented contact', lastname: 'contact', statecode: 0 });
}
/** A table whose lookups, as { column: target }, have navigation properties of the same name. */
const withLookups = (name, lookups) =>
  table(
    name,
    `${name}s`,
    Object.fromEntries(Object.entries(lookups).map(([column, target]) => [column, lookup(target)])),
    Object.assign({}, ...Object.entries(lookups).map(([column, target]) => one(column, target))),
  );
/**
 * The tables of the recording about a lookup in $select (family `selects`): notices whose navigation properties are named
 * like their columns, rows whose lookup ctso_upqpeer has the navigation property ctso_upqPeer, and the visitor's contact
 * with its customer column. The third notice has no topic, the second row no peer.
 */
function addSelectTables(mappings, tables) {
  const [notice, topic, parent, peer] = ['notice', 'topic', 'parent', 'peerrow'].map((name) => `ctso_upq${name}`);
  const customer = (entity) => ({ entity, from: 'parentcustomerid', to: `${entity}id`, many: false });
  Object.assign(mappings, {
    [topic]: table(topic, `${topic}s`),
    [parent]: table(parent, `${parent}s`),
    [notice]: withLookups(notice, { ctso_upqtopicid: topic, ctso_upqparentid: parent }),
    [peer]: table(
      peer,
      `${peer}s`,
      { ctso_upqpeer: lookup(peer) },
      { ctso_upqPeer: { entity: peer, from: 'ctso_upqpeer', to: `${peer}id`, many: false } },
    ),
  });
  Object.assign(mappings.contact.fields, {
    lastname: text,
    parentcustomerid: { dataverseType: 'customer', targets: ['account', 'contact'] },
  });
  mappings.contact.relationships = {
    parentcustomerid_account: customer('account'),
    parentcustomerid_contact: customer('contact'),
  };
  const account = ref(9101, 'account', 'Invented account');
  tables.account.push({ accountid: account.id, name: account.name, statecode: 0 });
  tables.contact[0].parentcustomerid = account;
  const topics = [1, 2, 3].map((n) => ref(9904 + n, topic, `K${n}`));
  Object.assign(tables, {
    [topic]: topics.map(({ name }, index) => row(topic, 9905 + index, { ctso_name: name })),
    [parent]: [],
    [notice]: [topics[0], topics[1], null, topics[2]].map((ctso_upqtopicid, index) =>
      row(notice, 9908 + index, { ctso_name: `N${index + 1}`, ctso_upqtopicid }),
    ),
    [peer]: [
      row(peer, 9922, { ctso_name: 'B2' }),
      row(peer, 9923, { ctso_name: 'B1', ctso_upqpeer: ref(9922, peer, 'B2') }),
    ],
  });
}
// A case names the columns of the notices; the contact's list was not read, but the recorded answers need these two names.
const SELECT_SETTINGS = {
  ...web('ctso_upqpeerrow', 'ctso_upqpeerrowid,ctso_name,ctso_upqpeer,_ctso_upqpeer_value'),
  ...web('ctso_upqnotice', 'ctso_name'),
  ...web('contact', 'lastname,_parentcustomerid_value'),
};
/**
 * The tables of the recording about joins without a sign-in (families `areas-*`): areas that point to a notice and a tag,
 * notices that point to a tag, their child rows, and two many-to-many relationships of a notice, to topics and to the site's
 * web roles. The first row of tag and topic is the visitor's, the second another contact's, the third nobody's; the third
 * notice has no tag and no topic, the fifth area no notice.
 */
function addAreaTables(mappings, tables) {
  const [area, notice, tag, topic, child] = ['area', 'notice', 'tag', 'topic', 'child'].map(
    (name) => `ctso_upq${name}`,
  );
  const pairs = (name, set, ...columns) => ({
    logicalName: name,
    entitySet: set,
    idColumn: `${name}id`,
    intersect: true,
    fields: Object.fromEntries(columns.map((column) => [column, { dataverseType: 'uniqueidentifier' }])),
  });
  const own = withLookups;
  Object.assign(mappings, {
    [area]: own(area, { ctso_upqnoticeid: notice, ctso_upqtagid: tag }),
    [notice]: own(notice, { ctso_upqtagid: tag, ctso_visitor: 'contact' }),
    [tag]: own(tag, { ctso_visitor: 'contact', ctso_account: 'account' }),
    [topic]: own(topic, { ctso_person: 'contact' }),
    [child]: own(child, { ctso_upqnoticeid: notice }),
    ctso_upqtopic_notice: pairs('ctso_upqtopic_notice', 'ctso_upqtopic_noticeset', `${topic}id`, `${notice}id`),
    ctso_upqnotice_role: pairs('ctso_upqnotice_role', 'ctso_upqnotice_roleset', `${notice}id`, 'powerpagecomponentid'),
    [ROLE_CONTACTS]: pairs(ROLE_CONTACTS, `${ROLE_CONTACTS}set`, 'powerpagecomponentid', 'contactid'),
  });
  const manyToMany = (entity, to, intersect) => ({
    [intersect]: {
      entity,
      from: `${notice}id`,
      to,
      many: true,
      intersect: { entity: intersect, from: `${notice}id`, to },
    },
  });
  Object.assign(
    mappings[notice].relationships,
    manyToMany(topic, `${topic}id`, 'ctso_upqtopic_notice'),
    manyToMany('powerpagecomponent', 'powerpagecomponentid', 'ctso_upqnotice_role'),
  );
  // [number of the first row, letter]
  const ROWS = {
    [tag]: [9902, 'T'],
    [topic]: [9905, 'K'],
    [notice]: [9908, 'N'],
    [area]: [9912, 'A'],
    [child]: [9921, 'P'],
  };
  const to = (name, n) => n && ref(ROWS[name][0] + n - 1, name, `${ROWS[name][1]}${n}`);
  const rows = (name, values) =>
    values.map((columns, index) =>
      row(name, ROWS[name][0] + index, { ctso_name: `${ROWS[name][1]}${index + 1}`, ...columns }),
    );
  const contacts = [ref(9001, 'contact', 'Invented visitor'), ref(9004, 'contact', 'Another visitor'), null];
  const accounts = [ref(9101, 'account', 'Invented account'), ref(9102, 'account', 'Another account'), null];
  const [visitor, other, nobody] = contacts;
  tables.contact[0].parentcustomerid = accounts[0];
  tables.contact.push({ contactid: other.id, fullname: other.name, statecode: 0 });
  tables.account.push(...accounts.slice(0, 2).map(({ id, name }) => ({ accountid: id, name, statecode: 0 })));
  Object.assign(tables, {
    [tag]: rows(
      tag,
      contacts.map((contact, index) => ({ ctso_visitor: contact, ctso_account: accounts[index] })),
    ),
    [topic]: rows(
      topic,
      contacts.map((contact) => ({ ctso_person: contact })),
    ),
    [notice]: rows(
      notice,
      [
        [1, visitor],
        [2, other],
        [null, visitor],
        [3, nobody],
      ].map(([n, contact]) => ({ ctso_upqtagid: to(tag, n), ctso_visitor: contact })),
    ),
    [area]: rows(
      area,
      [
        [1, 1],
        [2, 2],
        [3, null],
        [4, 3],
        [null, null],
      ].map(([n, t]) => ({
        ctso_upqnoticeid: to(notice, n),
        ctso_upqtagid: to(tag, t),
      })),
    ),
    [child]: rows(
      child,
      [1, 2].map((n) => ({ ctso_upqnoticeid: to(notice, n) })),
    ),
    ctso_upqtopic_notice: [
      [1, 1],
      [2, 1],
      [2, 2],
      [4, 3],
    ].map(([n, k], index) => ({
      ctso_upqtopic_noticeid: upstreamId(9941 + index),
      ctso_upqnoticeid: to(notice, n).id,
      ctso_upqtopicid: to(topic, k).id,
    })),
    ctso_upqnotice_role: [
      [1, 0],
      [2, 0],
      [2, 1],
      [4, 1],
    ].map(([n, r], index) => ({
      ctso_upqnotice_roleid: upstreamId(9951 + index),
      ctso_upqnoticeid: to(notice, n).id,
      powerpagecomponentid: upstreamId(SITE_ROLES[r][0]),
    })),
    [ROLE_CONTACTS]: [],
  });
}
const AREA_SETTINGS = {
  ...web('ctso_upqarea', 'ctso_upqareaid,ctso_name,ctso_upqnoticeid,ctso_upqtagid'),
  ...web('ctso_upqnotice', 'ctso_upqnoticeid,ctso_name,ctso_upqtagid,ctso_visitor'),
  ...web('ctso_upqtag', 'ctso_upqtagid,ctso_name,ctso_visitor,ctso_account'),
  ...web('ctso_upqtopic', 'ctso_upqtopicid,ctso_name,ctso_person'),
  ...web('ctso_upqchild', 'ctso_upqchildid,ctso_name,ctso_upqnoticeid'),
  ...web('ctso_upqtopic_notice', 'ctso_upqtopic_noticeid,ctso_upqtopicid,ctso_upqnoticeid'),
  ...web('ctso_upqnotice_role', 'ctso_upqnotice_roleid,ctso_upqnoticeid,powerpagecomponentid'),
  ...web('powerpagecomponent', 'powerpagecomponentid,name'),
  ...web('mspp_webrole', 'mspp_webroleid,mspp_name'),
};
const listed = (key, view, permissions) => ({
  [`${key}.list.yml`]: yaml({
    adx_entitylistid: key,
    adx_name: `ctso up ${key}`,
    adx_entityname: view.table,
    adx_view: view.id,
    adx_searchenabled: true,
    adx_pagesize: 10,
    adx_entitypermissionsenabled: permissions,
  }),
  ...page(`ctso-up-list-${key}`, `{% include 'entity_list' key: '${key}' %}`, false),
});
const viewFiles = () => ({
  ...Object.assign({}, ...JOINED_VIEWS.map((view) => listed(view.key, view, true))),
  ...listed('caseopen', joinedView('caseouter'), false),
  ...basicForm('itemgrids', 'ctso up Item Grids', 'ctso_upjitem', READ_BY_ID),
  ...basicForm('itemcases', 'ctso up Item Cases', 'ctso_upjitem', READ_BY_ID),
  ...page('ctso-up-item-grids', "{% entityform name: 'ctso up Item Grids' %}", false),
  ...page('ctso-up-item-cases', "{% entityform name: 'ctso up Item Cases' %}", false),
});
/** Writes the Solution that holds the saved views. */
async function writeViewSolution(directory, views, listedTables, relationships) {
  const attribute = (name, type) =>
    `<attribute PhysicalName="${name}"><Name>${name}</Name><LogicalName>${name}</LogicalName><Type>${type}</Type><displaynames><displayname description="${name}" languagecode="1033" /></displaynames></attribute>`;
  const write = async (file, source) => {
    await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true });
    await fs.writeFile(path.join(directory, file), source);
  };
  await write(
    'Other/Solution.xml',
    '<ImportExportXml><SolutionManifest><UniqueName>InventedViews</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  );
  for (const table of listedTables)
    await write(
      `Entities/${table}/Entity.xml`,
      `<Entity><Name>${table}</Name><EntityInfo><entity><attributes>${attribute(`${table}id`, 'primarykey')}${attribute('ctso_name', 'nvarchar')}</attributes></entity></EntityInfo></Entity>`,
    );
  if (relationships) await write('Other/Relationships/ctso_upbparent.xml', relationships);
  for (const { key, id, table, columns, fetchXml } of views)
    await write(
      `Entities/${table}/SavedQueries/${id}.xml`,
      `<savedquery><savedqueryid>${id}</savedqueryid><querytype>0</querytype><LocalizedNames><LocalizedName description="ctso up ${key}" languagecode="1033" /></LocalizedNames><fetchxml>${fetchXml}</fetchxml><layoutxml><grid name="resultset" jump="ctso_name" select="1" icon="1" preview="1"><row name="result" id="${table}id">${columns.map((name) => `<cell name="${name}" width="200" />`).join('')}</row></grid></layoutxml></savedquery>`,
    );
}

const INSERT = 100000000,
  EDIT_MODE = 100000001;
const componentSchemas = () => ({
  reqinsert: { entity: 'ctso_upreq', fields: structuredClone(REQUEST) },
  reqbinsert: { entity: 'ctso_upreqb', fields: structuredClone(REQUEST_B) },
  customeredit: structuredClone(CUSTOMER),
  parentinsert: { entity: 'ctso_upparent', fields: [field('ctso_name', 'Name', { maxLength: 200 })] },
  kindinsert: { entity: 'ctso_upkind', fields: structuredClone(KIND) },
  kinddropdown: { entity: 'ctso_upkind', fields: structuredClone(KIND) },
  dateinsert: { entity: 'ctso_upgdate', fields: structuredClone(DATES) },
  ...Object.fromEntries(CHILD_FORMS.map(([id]) => [id, { entity: 'ctso_upchild', fields: structuredClone(CHILD) }])),
  kindsteps: {
    initialStepId: upstreamId(175),
    steps: [
      { stepId: upstreamId(175), nextStepId: upstreamId(176), title: 'ctso up Kind Step One', mode: INSERT },
      { stepId: upstreamId(176), title: 'ctso up Kind Step Two', mode: EDIT_MODE },
    ].map((step) => ({ ...step, entity: 'ctso_upreqb', fields: structuredClone(REQUEST_B) })),
  },
  reqsteps: {
    initialStepId: upstreamId(172),
    steps: [
      {
        stepId: upstreamId(172),
        nextStepId: upstreamId(173),
        entity: 'ctso_upreq',
        title: 'ctso up Step One',
        mode: INSERT,
        fields: structuredClone(REQUEST),
      },
      {
        stepId: upstreamId(173),
        entity: 'ctso_upreq',
        title: 'ctso up Step Two',
        mode: EDIT_MODE,
        fields: structuredClone(REQUEST.slice(0, 1)),
      },
    ],
  },
});

const yaml = (fields) =>
  Object.entries(fields)
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? JSON.stringify(value) : value}\n`)
    .join('');
// [page, template source, the page's form files]
const FORM_PAGES = [
  ['ctso-up-basic', "{% entityform name: 'ctso up Request Insert' %}"],
  ['ctso-up-basic-b', "{% entityform name: 'ctso up Request B Insert' %}"],
  ['ctso-up-customer', "{% entityform name: 'ctso up Customer Edit' %}"],
  ['ctso-up-steps', "{% webform name: 'ctso up Request Steps' %}"],
  ['ctso-up-markup', "{% entityform name: 'ctso up Parent Insert' %}"],
  ['ctso-up-kinds', "{% entityform name: 'ctso up Kind Insert' %}"],
  ['ctso-up-kind-dropdown', "{% entityform name: 'ctso up Kind Dropdown' %}"],
  ['ctso-up-dates', "{% entityform name: 'ctso up Date Insert' %}"],
  ['ctso-up-kind-steps', "{% webform name: 'ctso up Kind Steps' %}"],
  ...CHILD_FORMS.map(([, name, page]) => [page, `{% entityform name: '${name}' %}`]),
];
// The form pages used the site's own page template; the probe pages printed their web template alone.
const page = (name, source, headerAndFooter) => ({
  [`${name}.webpage.yml`]: yaml({
    adx_webpageid: name,
    adx_name: name,
    adx_partialurl: name,
    adx_parentpageid: 'home',
    adx_pagetemplateid: name,
  }),
  [`${name}.pagetemplate.yml`]: yaml({
    adx_pagetemplateid: name,
    adx_webtemplateid: name,
    adx_usewebsiteheaderandfooter: headerAndFooter,
  }),
  [`${name}.webtemplate.yml`]: yaml({ adx_webtemplateid: name, adx_name: name }),
  [`${name}.webtemplate.source.html`]: source,
});
// An edit form that takes its record from the query string.
const EDIT_BY_ID = {
  adx_mode: EDIT_MODE,
  adx_entitysourcetype: 756150001,
  adx_recordidquerystringparametername: 'id',
};
const READ_BY_ID = { ...EDIT_BY_ID, adx_mode: 100000002 };
const basicForm = (id, name, entity, settings = { adx_mode: INSERT }) => ({
  [`${id}.basicform.yml`]: yaml({
    adx_entityformid: id,
    adx_name: name,
    adx_entityname: entity,
    adx_successmessage: `${name} saved`,
    adx_hideformonsuccess: false,
    adx_validationsummarylinksenabled: true,
    ...settings,
  }),
});

// The form metadata that shows a lookup as a drop-down.
const dropdown = (form, column) => ({
  [`${form}.basicformmetadata.yml`]: yaml({
    adx_entityformmetadataid: `${form}parent`,
    adx_entityform: form,
    adx_type: 100000000,
    adx_attributelogicalname: column,
    adx_controlstyle: 756150000,
  }),
});
const childForms = () =>
  Object.assign(
    {},
    ...CHILD_FORMS.map(([id, name, , edits, select]) => ({
      ...basicForm(id, name, 'ctso_upchild', edits ? EDIT_BY_ID : undefined),
      ...(select ? dropdown(id, 'ctso_parent') : {}),
    })),
  );

const steppedForm = (id, name) => ({
  [`${id}.advancedform.yml`]: yaml({
    adx_webformid: id,
    adx_name: name,
    adx_startnewsessiononload: true,
    adx_multiplerecordsperuserpermitted: true,
  }),
});

// A web template that a recorded page includes.
const textPart = (id, name, source) => ({
  [`${id}.webtemplate.yml`]: yaml({ adx_webtemplateid: id, adx_name: name }),
  [`${id}.webtemplate.source.html`]: source,
});
// The one that holds a whole query, with the given text as its condition value.
export const UPSTREAM_QUERY_PART =
  '{% fetchxml r %}<fetch><entity name="ctso_upparent"><attribute name="ctso_name" /><order attribute="ctso_name" /><filter><condition attribute="ctso_name" operator="eq" value="{{ given }}" /></filter></entity></fetch>{% endfetchxml %}N[{{ r.results.entities.size }}] ROWS[{% for e in r.results.entities %}{{ e.ctso_name | escape }};{% endfor %}] XML[{{ r.xml | escape }}]';

/** Writes the site source into `directory`; `settings` go over the recorded site settings (null removes one). */
export async function writeUpstreamFixtureSite(directory, { settings = {}, pages = {}, family } = {}) {
  const effective = Object.entries({
    ...SETTINGS,
    ...(hasAreas(family) ? AREA_SETTINGS : {}),
    ...(isJoinFamily(family) ? JOIN_SETTINGS : {}),
    ...(family === 'selects' ? SELECT_SETTINGS : {}),
    ...(family === 'refusals' ? REFUSAL_SETTINGS : {}),
    ...parentFamilySettings(family),
    ...bindFamilySettings(family),
    ...settings,
  }).filter(([, value]) => value !== null);
  const files = {
    'website.yml': yaml({ adx_websiteid: upstreamId(1000), adx_name: 'Invented upstream site' }),
    'Home.webpage.yml': yaml({ adx_webpageid: 'home', adx_name: 'Home', adx_partialurl: '/', adx_isroot: true }),
    // The recorded site has its template's Page Not Found page.
    'notfound.webpage.yml': yaml({
      adx_webpageid: 'notfound',
      adx_name: 'Page Not Found',
      adx_partialurl: 'page-not-found',
      adx_parentpageid: 'home',
    }),
    'sitemarker.yml': '- adx_sitemarkerid: notfound\n  adx_name: Page Not Found\n  adx_pageid: notfound\n',
    'sitesetting.yml': effective.map(([name, value]) => `- adx_name: ${name}\n  adx_value: '${value}'\n`).join(''),
    ...basicForm('reqinsert', 'ctso up Request Insert', 'ctso_upreq'),
    ...basicForm('reqbinsert', 'ctso up Request B Insert', 'ctso_upreqb'),
    ...basicForm('customeredit', 'ctso up Customer Edit', 'ctso_upcustomer', EDIT_BY_ID),
    ...basicForm('parentinsert', 'ctso up Parent Insert', 'ctso_upparent'),
    ...basicForm('kindinsert', 'ctso up Kind Insert', 'ctso_upkind'),
    ...basicForm('kinddropdown', 'ctso up Kind Dropdown', 'ctso_upkind'),
    ...basicForm('dateinsert', 'ctso up Date Insert', 'ctso_upgdate'),
    ...dropdown('kinddropdown', 'ctso_parent'),
    ...childForms(),
    ...steppedForm('reqsteps', 'ctso up Request Steps'),
    ...steppedForm('kindsteps', 'ctso up Kind Steps'),
    // The template a recorded page includes with a request value as its parameter.
    'part.webtemplate.yml': yaml({ adx_webtemplateid: 'part', adx_name: 'ctso-up-direct-part' }),
    'part.webtemplate.source.html': "K1[{{ p }}] K2[{{ p | append: '' }}]",
    // The one the text recordings include with `given:` or `with`.
    'textpart.webtemplate.yml': yaml({ adx_webtemplateid: 'textpart', adx_name: 'ctso_up_part' }),
    'textpart.webtemplate.source.html': 'P[{{ given }}|{{ ctso_up_part }}]',
    ...textPart('uptpart', 'ctso_upt_part', "{% assign e = v | replace: 'zz', '' %}{{ e }}"),
    ...textPart('uptalone', 'ctso_upt_alone', '{{ v }}'),
    ...textPart('uptown', 'ctso_upt_own', '{% assign e = request.params.w %}E[{{ e }}]'),
    'ctso-up.css.webfile.yml': yaml({
      adx_webfileid: 'stylesheet',
      adx_name: 'ctso-up.css',
      adx_partialurl: 'ctso-up.css',
      adx_parentpageid: 'home',
      filename: 'ctso-up.css',
    }),
    'ctso-up.css': 'body { color: black; }',
    'querypart.webtemplate.yml': yaml({ adx_webtemplateid: 'querypart', adx_name: 'ctso_up_fx' }),
    'querypart.webtemplate.source.html': UPSTREAM_QUERY_PART,
  };
  if (family === 'views') Object.assign(files, viewFiles());
  Object.assign(files, parentFamilyFiles(family, upstreamId(OWN_ROLE), listed));
  Object.assign(files, bindFamilyFiles(family, upstreamId(OWN_ROLE)));
  Object.assign(files, linkedListFiles(family, ['anonymous', upstreamId(OWN_ROLE)], listed));
  const form = (key, name, table) => basicForm(key, name, table, READ_BY_ID);
  Object.assign(files, viewJoinFiles(family, upstreamId(OWN_ROLE), { listed, form, page }));
  const exportsRole =
    isParentFamily(family) || isBindFamily(family) || isLinkedListFamily(family) || isViewJoinFamily(family);
  if (hasAnonymous(family) || exportsRole)
    files['webrole.yml'] = [
      ['anonymous', UPSTREAM_ANONYMOUS_ROLE, '\n  adx_anonymoususersrole: true'],
      ...(exportsRole ? [[upstreamId(OWN_ROLE), UPSTREAM_ROLE, '']] : []),
      ...SITE_ROLES.map(([n, name]) => [upstreamId(n), name, '']),
    ]
      .map(([id, name, more]) => `- adx_webroleid: ${id}\n  adx_name: ${name}${more}\n`)
      .join('');
  for (const [name, source] of FORM_PAGES) Object.assign(files, page(name, source, true));
  for (const [name, source] of Object.entries(pages)) Object.assign(files, page(name, source, false));
  for (const [file, source] of Object.entries(files)) await fs.writeFile(path.join(directory, file), source);
}

/** The rows of a site; in the `unowned` family no parent row names the visitor as its owner. */
function siteTables(family, named) {
  const all = named ? namedTables() : tables();
  if (family === 'unowned') for (const parent of all.ctso_upparent) parent.ctso_owner = null;
  if (family === 'cases-unowned') for (const own of all.ctso_upgcase) own.ctso_visitor = null;
  if (family === 'hidden-order') Object.assign(all, hiddenOrderRows());
  if (family === 'items' || family === 'views') Object.assign(all, itemRows());
  if (family === 'piped') all.ctso_upttext = [...TEXT_ROWS, ...PIPED_ROWS].map(textRow);
  if (family === 'lookup') {
    const visitor = ref(9001, 'contact', 'Invented visitor');
    all.ctso_upparent.push(row('ctso_upparent', 35, { ctso_name: 'a&b', ctso_secret: null, ctso_owner: visitor }));
    all.ctso_upchild.find((child) => child.ctso_name === 'K1').ctso_parent = ref(ROW.P2, 'ctso_upparent', 'P2');
  }
  return all;
}

function namedTables() {
  const all = tables();
  Object.assign(
    all.contact.find((contact) => contact.contactid === UPSTREAM_CONTACT),
    NAMED_TEXT,
  );
  for (const [n, name] of NAMED.parents)
    all.ctso_upparent.push(row('ctso_upparent', n, { ctso_name: name, ctso_secret: null, ctso_owner: null }));
  const [n, name, code, parent, parentName] = NAMED.child;
  all.ctso_upchild.push(
    row('ctso_upchild', n, { ctso_name: name, ctso_code: code, ctso_parent: ref(parent, 'ctso_upparent', parentName) }),
  );
  return all;
}

/**
 * The simulator options of the site; `observed` are the recorded site's settings, `family` names a FAMILY entry and
 * `named` adds the rows and texts of the later recording.
 */
export const upstreamFixtureOptions = (sourceDir, observed, family = 'global', named = false) => ({
  sourceDir,
  observed: replaySettings(observed),
  watch: false,
  port: 0,
  initial: {
    version: 1,
    mappings: mappings(),
    tables: siteTables(family, named),
    permissions: permissions(family),
    // The symbol of the recorded organization's base currency.
    settings: { permissionMode: 'enforce', currencySymbol: '₴' },
    simulator: { mode: 'local', pageMode: 'local', live: {}, endpoints: [], componentSchemas: componentSchemas() },
  },
});

// ---- One open site

// The custom APIs that answer the reference they are given: [name, the output's table, a text beside it].
const REFERENCE_APIS = [
  ['ctso_RefOne', 'ctso_upstate', false],
  ['ctso_RefOpen', null, false],
  ['ctso_RefTwo', 'ctso_upstate', true],
];
const answerReference = async ({ inputs }) => ({
  outputs: {
    Row: /^[0-]+$/.test(inputs.Id) ? null : { $type: 'EntityReference', logicalName: 'ctso_upstate', id: inputs.Id },
    Text: 'hello',
  },
});
const REFERENCE_PACK = {
  id: 'ctso-references',
  name: 'Invented references',
  description: 'Invented references',
  matches: () => true,
  presets: () => ({}),
  customApis: Object.fromEntries(
    REFERENCE_APIS.map(([name, , withText]) => [
      name,
      async (context) => {
        const { outputs } = await answerReference(context);
        return { outputs: withText ? outputs : { Row: outputs.Row } };
      },
    ]),
  ),
};
/** Registers those custom APIs through the Dataverse Web API, as a maker does. */
export async function registerReferenceApis(organization) {
  const create = async (set, body) => {
    const { status, headers, text: answer } = await organization('POST', set, { body });
    if (status !== 204) throw new Error(`${set} answered HTTP ${status}: ${answer}`);
    return headers.get('odata-entityid').match(/\(([^()]*)\)$/)[1];
  };
  for (const [uniquename, logicalentityname, withText] of REFERENCE_APIS) {
    const name = { name: uniquename, displayname: uniquename, description: uniquename };
    const id = await create('customapis', { uniquename, ...name, bindingtype: 0, isfunction: false });
    const part = (unique, type, extra = {}) => ({
      uniquename: unique,
      name: unique,
      displayname: unique,
      description: unique,
      type,
      'CustomAPIId@odata.bind': `/customapis(${id})`,
      ...extra,
    });
    await create('customapirequestparameters', part('Id', 12, { isoptional: false }));
    await create('customapiresponseproperties', part('Row', 5, logicalentityname ? { logicalentityname } : {}));
    if (withText) await create('customapiresponseproperties', part('Text', 10));
  }
}

const json = (value) => {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};
export async function openUpstreamSite({
  observed,
  settings = {},
  pages = {},
  family,
  dataModel,
  named,
  references = false,
  principals = false,
  roles = [UPSTREAM_ROLE],
} = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-replay-upstream-'));
  const variable = `PAQVILO_UPSTREAM_REPLAY_${process.pid}_${randomUUID().replaceAll('-', '').toUpperCase()}`;
  process.env[variable] = randomUUID();
  let app, solution;
  const close = async () => {
    delete process.env[variable];
    await app?.close();
    await removeFixtureDirectory(directory);
    if (solution) await removeFixtureDirectory(solution);
  };
  try {
    await writeUpstreamFixtureSite(directory, { settings, pages, family });
    const options = upstreamFixtureOptions(directory, observed, family, named);
    const views = { views: JOINED_VIEWS }[family] ?? (isBelowFamily(family) ? BELOW_VIEWS : null);
    if (views) {
      solution = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-replay-upstream-views-'));
      const listedTables =
        family === 'views' ? ['item', 'ref', 'case', 'acct', 'none'].map(upj) : views.map((view) => view.table);
      await writeViewSolution(solution, views, listedTables, isBelowFamily(family) ? BELOW_RELATIONSHIPS : null);
      options.solutionRoots = [solution];
    }
    if (isBindFamily(family)) {
      solution = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-replay-upstream-binds-'));
      await writeViewSolution(solution, [], [], BIND_RELATIONSHIPS);
      options.solutionRoots = [solution];
      options.dataModel = dataModel;
    }
    if (isLinkedListFamily(family)) {
      solution = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-replay-upstream-linked-'));
      const listedTables = LINKED_LIST_VIEWS.map((view) => view.table);
      await writeViewSolution(solution, LINKED_LIST_VIEWS, listedTables, LINKED_LIST_RELATIONSHIPS);
      options.solutionRoots = [solution];
      options.dataModel = dataModel;
    }
    if (isViewJoinFamily(family)) {
      solution = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-replay-upstream-view-joins-'));
      for (const [file, source] of Object.entries(viewJoinSolution())) {
        await fs.mkdir(path.dirname(path.join(solution, file)), { recursive: true });
        await fs.writeFile(path.join(solution, file), source);
      }
      options.solutionRoots = [solution];
      options.dataModel = dataModel;
    }
    if (family === 'views') {
      addViewTables(options.initial.mappings, options.initial.tables);
      Object.assign(options.initial.simulator.componentSchemas, viewSchemas());
    }
    if (family?.startsWith('names')) addNameTables(options.initial.mappings, options.initial.tables, family);
    if (hasAnonymous(family)) {
      options.dataModel = 'enhanced';
      if (hasAreas(family)) addAreaTables(options.initial.mappings, options.initial.tables);
      if (family === 'selects') addSelectTables(options.initial.mappings, options.initial.tables);
    }
    const visitors = {
      everyone: [UPSTREAM_ROLE, UPSTREAM_ANONYMOUS_ROLE],
      own: UPSTREAM_ROLE,
      contacts: [ref(9001, 'contact', 'Invented visitor'), ref(9004, 'contact', 'Another visitor')],
      accounts: [ref(9101, 'account', 'Invented account'), ref(9102, 'account', 'Another account')],
    };
    if (isJoinFamily(family)) addJoinFamily(options, family, visitors);
    if (family === 'conditions') addConditionFamily(options, visitors);
    if (family === 'refusals') {
      options.dataModel = 'enhanced';
      addRefusalFamily(options, visitors);
    }
    if (isParentFamily(family)) addParentFamily(options, family, visitors);
    if (isBindFamily(family)) addBindFamily(options, visitors.contacts);
    if (isLinkedListFamily(family)) addLinkedListFamily(options, visitors);
    if (isViewJoinFamily(family)) addViewJoinFamily(options, visitors);
    // Privileges are named after the schema names, which the recorded tables wrote like their logical names.
    if (principals)
      for (const name of ['ctso_upparent', 'ctso_upchild'])
        options.initial.mappings[name].dataverseMetadata = { schemaName: name };
    app = await createSimulator({
      ...options,
      ...(references ? { packs: [REFERENCE_PACK] } : {}),
      dataverse: {
        enabled: true,
        tds: { enabled: false },
        // The base currency row of the organization, which base_currency prints.
        currencyCode: 'UAH',
        currencySymbol: '₴',
        applications: [
          [ADMINISTRATOR, 'Invented administrator', 'System Administrator'],
          [READER, 'Invented reader', 'System Customizer'],
          // The member of a team in the lanes `owner` and `lookup`, which gives them their roles.
          ...(principals ? [[MEMBER, 'Invented member']] : []),
        ].map(([appId, displayName, ...roles]) => ({
          appId,
          displayName,
          roles,
          secretEnvironmentVariable: variable,
        })),
      },
    });
  } catch (error) {
    await close();
    throw error;
  }
  const { cookie } = signInHeaders(app, UPSTREAM_CONTACT, { roles });
  const tokens = new Map();
  const appId = (user) => ({ reader: READER, member: MEMBER })[user] ?? ADMINISTRATOR;
  const userId = (application) =>
    app.store.tableRows('systemuser').find((candidate) => String(candidate.applicationid).toLowerCase() === application)
      .systemuserid;
  const token = async (user) => {
    if (!tokens.has(user)) {
      const { origin, tenantId } = app.dataverse;
      const response = await fetch(`${origin}/${tenantId}/oauth2/v2.0/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: appId(user),
          client_secret: process.env[variable],
          scope: `${origin}/.default`,
        }),
      });
      tokens.set(user, (await response.json()).access_token);
    }
    return tokens.get(user);
  };
  const answer = async (response) => {
    const body = await response.text();
    return { status: response.status, headers: response.headers, text: body, body: json(body) };
  };
  return {
    app,
    directory,
    cookie,
    close,
    page: async (name, query = {}, { anonymous = false } = {}) =>
      answer(
        await fetch(`${app.url}/${name}/?${typeof query === 'string' ? query : new URLSearchParams(query)}`, {
          headers: { ...(anonymous ? {} : { cookie }), accept: 'text/html' },
        }),
      ),
    portal: async (method, target, body, { anonymous = false } = {}) =>
      answer(
        await fetch(app.url + target, {
          method,
          headers: {
            ...(anonymous ? {} : { cookie }),
            accept: 'application/json',
            ...(method === 'GET' ? {} : { __RequestVerificationToken: app.portalToken }),
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      ),
    organization: async (method, target, { body, rawBody, user, headers = {} } = {}) =>
      answer(
        await fetch(`${app.dataverse.origin}/api/data/v9.2/${target}`, {
          method,
          headers: {
            authorization: `Bearer ${await token(user)}`,
            prefer: 'odata.include-annotations="*"',
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...headers,
          },
          ...(body === undefined && rawBody === undefined ? {} : { body: rawBody ?? JSON.stringify(body) }),
        }),
      ),
    // The organization service's SOAP endpoint, as the administrator; `<administrator>` in an envelope is their user id.
    soap: async (envelope) =>
      answer(
        await fetch(`${app.dataverse.origin}/XRMServices/2011/Organization.svc/web`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${await token()}`,
            'content-type': 'text/xml; charset=utf-8',
            soapaction: 'http://schemas.microsoft.com/xrm/2011/Contracts/Services/IOrganizationService/Execute',
          },
          body: envelope.replaceAll('&lt;administrator&gt;', userId(ADMINISTRATOR)),
        }),
      ),
    administrator: () => userId(ADMINISTRATOR),
    // The default team of the business unit, which holds no role.
    team: () => app.store.tableRows('team').find((team) => team.isdefault === true).teamid,
    member: () => userId(MEMBER),
    // One IOrganizationService call of a plug-in running as `user`; a fault is its error code and message.
    sdk: async (method, args, { user } = {}) => {
      const caller = userId(appId(user));
      try {
        const value = await dispatchSdkCall({
          store: app.store,
          profile: { userId: caller, evidence: 'Invented replay plug-in', grants: [] },
          message: { method, userId: caller, arguments: args },
          sdkFromSandbox: true,
          invokingUserId: caller,
          initiatingUserId: caller,
          diagnostic: () => {},
        });
        return { error: null, value };
      } catch (error) {
        return { error: { code: error.details?.innerCode ?? error.code, message: error.message } };
      }
    },
  };
}
