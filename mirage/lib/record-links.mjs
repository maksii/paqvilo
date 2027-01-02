// The fields of a portal record that link to another record of the portal, and to which table. The importer resolves its
// links through this module (linkId), and the corrections check those of a new record with it. The lookups of each table
// are those of its reference page, https://learn.microsoft.com/power-apps/developer/data-platform/reference/entities/,
// such as mspp_webformstep; the tables of the standard data model have the same columns with the prefix adx_.
import { isRecordId, isRoleField } from './corrections.mjs';
import { componentIdField, unprefixedField } from './portal-component-types.mjs';
import { portalField, portalRecordId } from './portal-field.mjs';

// The table that each link field (without prefix) names, by the kind of its record. Every kind that a correction can change
// has an entry, also one without links. All of them can have `websiteid` besides.
const RECORD_LINKS = {
  ad: {},
  adplacement: { adplacement_ad: 'ad', webtemplateid: 'webtemplate' },
  advancedform: { startstep: 'advancedformstep' },
  advancedformmetadata: {
    entityformforcreate: 'advancedform',
    entityformforcreateinwebformmetadata: 'basicform',
    webformstep: 'advancedformstep',
  },
  advancedformstep: {
    conditiondefaultnextstep: 'advancedformstep',
    entitysourcestep: 'advancedformstep',
    nextstep: 'advancedformstep',
    previousstep: 'advancedformstep',
    redirectwebpage: 'webpage',
    referenceentitystep: 'advancedformstep',
    webform: 'advancedform',
    // Some exports name the same link by the ID column of its table, here and below.
    webformid: 'advancedform',
  },
  basicform: { redirectwebpage: 'webpage' },
  basicformmetadata: { entityform: 'basicform', entityformforcreate: 'basicform', entityformid: 'basicform' },
  botconsumer: {},
  cloudflowconsumer: { cloudflowconsumer_adx_webrole: 'webrole' },
  columnpermission: { columnpermissionprofileid: 'columnpermissionprofile' },
  columnpermissionprofile: { columnpermissionprofile_webrole: 'webrole' },
  contentsnippet: { contentsnippetlanguageid: 'websitelanguage' },
  list: {
    webpageforcreate: 'webpage',
    webpagefordetails: 'webpage',
    webpagefordetailsview: 'webpage',
  },
  pagetemplate: { webtemplateid: 'webtemplate' },
  poll: {},
  polloption: { pollid: 'poll' },
  pollplacement: { pollplacement_poll: 'poll', webtemplateid: 'webtemplate' },
  publishingstate: {},
  publishingstatetransitionrule: {
    fromstate_publishingstateid: 'publishingstate',
    publishingstatetransitionrule_webrole: 'webrole',
    tostate_publishingstateid: 'publishingstate',
  },
  redirect: { sitemarkerid: 'sitemarker', webpageid: 'webpage' },
  serverlogic: { serverlogic_adx_webrole: 'webrole' },
  shortcut: { parentpage_webpageid: 'webpage', webfileid: 'webfile', webpageid: 'webpage' },
  sitemarker: { pageid: 'webpage' },
  sitesetting: {},
  tablepermission: { entitypermission_webrole: 'webrole', parententitypermission: 'tablepermission' },
  urlhistory: { webpageid: 'webpage' },
  uxcomponent: {},
  webfile: { masterwebfileid: 'webfile', parentpageid: 'webpage', publishingstateid: 'publishingstate' },
  weblink: {
    pageid: 'webpage',
    parentweblinkid: 'weblink',
    publishingstateid: 'publishingstate',
    weblinksetid: 'weblinkset',
  },
  weblinkset: { publishingstateid: 'publishingstate', websitelanguageid: 'websitelanguage' },
  webpage: {
    entityform: 'basicform',
    entityformid: 'basicform',
    entitylist: 'list',
    entitylistid: 'list',
    image: 'webfile',
    masterwebpageid: 'webpage',
    navigation: 'weblinkset',
    pagetemplateid: 'pagetemplate',
    parentpageid: 'webpage',
    publishingstateid: 'publishingstate',
    rootwebpageid: 'webpage',
    webform: 'advancedform',
    webformid: 'advancedform',
    webpagelanguageid: 'websitelanguage',
  },
  webpageaccesscontrolrule: {
    accesscontrolrule_publishingstate: 'publishingstate',
    webpageaccesscontrolrule_webrole: 'webrole',
    webpageid: 'webpage',
  },
  webrole: {},
  websiteaccess: { websiteaccess_webrole: 'webrole' },
  websitelanguage: { publishingstate: 'publishingstate', publishingstateid: 'publishingstate' },
  // No correction creates the website, and nothing resolves its links here.
  website: {},
  webtemplate: {},
};

const TABLE_LINKS = new Map(
  Object.entries(RECORD_LINKS).map(([kind, links]) => [kind, Object.freeze({ ...links, websiteid: 'website' })]),
);

/**
 * The link fields (without prefix) of a table, each with the table that it names. A table whose links are not stated here
 * throws, so that a correction cannot create its records unchecked.
 */
export function tableLinks(kind) {
  const links = TABLE_LINKS.get(kind);
  if (!links) throw new TypeError(`The links of the table ${kind} are not stated (record-links.mjs).`);
  return links;
}

/** What one record has in a field (without prefix), as IDs or other texts; its own ID is left out. */
function linkedValues(record, field) {
  const key = Object.keys(record).find((name) => unprefixedField(name.toLowerCase()) === field);
  return [record[key] ?? []]
    .flat()
    .map((value) => portalRecordId(value))
    .filter((value) => value && value !== record.id);
}

/**
 * The table that a field which tableLinks does not have links to, or undefined: web roles by its name, or what these
 * records show. Every record of the kind then has IDs or nothing in it, and those that are found are all of one table.
 */
export function unstatedLinkTable(kind, field, records) {
  if (field === componentIdField(kind)) return undefined;
  if (isRoleField(field)) return 'webrole';
  const ids = new Set(
    records
      .filter((record) => record.kind === kind && !record._created)
      .flatMap((record) => linkedValues(record, field)),
  );
  if (![...ids].every((value) => isRecordId(value))) return undefined;
  const tables = new Set(records.filter((record) => ids.has(record.id)).map((record) => record.kind));
  return tables.size === 1 ? [...tables][0] : undefined;
}

/**
 * The ID that a record of the export links to: in the first of `fields` that it has. A field that is no link of its table
 * throws, so that nothing resolves a link which the corrections do not check.
 */
export function linkId(record, ...fields) {
  const unknown = fields.find((field) => !Object.hasOwn(tableLinks(record.kind), field));
  if (unknown) throw new TypeError(`${unknown} is no link of a ${record.kind} (record-links.mjs).`);
  const name = fields.find((field) => portalField(record, field) !== null);
  return name ? portalRecordId(portalField(record, name)) : null;
}
