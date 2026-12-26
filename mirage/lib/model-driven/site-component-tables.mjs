// The platform's own tables of an enhanced data model site: powerpagesite, powerpagesitelanguage and powerpagecomponent,
// which the mspp_ tables are views of, and powerpagesusermapping and recordfilter, which only the runtime fills.
// Columns, types, lengths and schema names as the organization's definitions give them, and the content's keys as its rows hold
// them (live list-bg-enhanced c-look, 2026-12-25, two runs):
// - A component keeps its settings as one JSON text in `content`, under names without a prefix. Only a relationship to web
//   roles keeps its adx_ name (adx_entitypermission_webrole).
// - The site language of a component is a column, not a part of its content.
// Only what the export has is shown. solutionid, componentstate, ismanaged, searchcontent and filecontent are not simulated.
import { isDeepStrictEqual } from 'node:util';
import { DataError } from '../data-error.mjs';
import { COMPONENT_KINDS, COMPONENT_TYPE_OF_KIND } from '../portal-component-types.mjs';
import { portalField } from '../portal-field.mjs';

const text = (maxLength, more) => ({ type: 'text', dataverseType: 'nvarchar', maxLength, ...more });
const memo = (maxLength, more) => ({ type: 'textarea', dataverseType: 'memo', maxLength, ...more });
const choice = (labels, more) => ({
  type: 'choice',
  dataverseType: 'picklist',
  options: Object.entries(labels).map(([value, label]) => ({ value: Number(value), label })),
  ...more,
});
const lookup = (...targets) => ({ type: 'lookup', dataverseType: 'lookup', targets });
const NAME = { required: true, isPrimaryName: true };
const LIFECYCLE = {
  statecode: {
    type: 'number',
    dataverseType: 'state',
    options: [
      { value: 0, label: 'Active' },
      { value: 1, label: 'Inactive' },
    ],
  },
  statuscode: {
    type: 'number',
    dataverseType: 'status',
    options: [
      { value: 1, label: 'Active', state: 0 },
      { value: 2, label: 'Inactive', state: 1 },
    ],
  },
};
// The choices as the organization lists them (live list-bg-enhanced c-options, 2026-12-25, two runs).
const AUTHORIZATION_STATES = { 0: 'Disabled', 1: 'Migration in progress', 2: 'Migration Failed', 3: 'Enabled' };
const COMPONENT_TYPES = {
  1: 'Publishing State',
  2: 'Web Page',
  3: 'Web File',
  4: 'Web Link Set',
  5: 'Web Link',
  6: 'Page Template',
  7: 'Content Snippet',
  8: 'Web Template',
  9: 'Site Setting',
  10: 'Web Page Access Control Rule',
  11: 'Web Role',
  12: 'Website Access',
  13: 'Site Marker',
  15: 'Basic Form',
  16: 'Basic Form Metadata',
  17: 'List',
  18: 'Table Permission',
  19: 'Advanced Form',
  20: 'Advanced Form Step',
  21: 'Advanced Form Metadata',
  24: 'Poll Placement',
  26: 'Ad Placement',
  27: 'Bot Consumer',
  28: 'Column Permission Profile',
  29: 'Column Permission',
  30: 'Redirect',
  31: 'Publishing State Transition Rule',
  32: 'Shortcut',
  33: 'Cloud Flow',
  34: 'UX Component',
  35: 'Server Logic',
};
const SITE_COLUMNS = {
  name: text(300, NAME),
  content: memo(1_048_576),
  datamodelversion: text(10),
  enhancedauthorization: choice(AUTHORIZATION_STATES),
  primarydomainname: text(253),
};
const LANGUAGE_COLUMNS = {
  name: text(100, NAME),
  content: memo(3000),
  displayname: text(100),
  languagecode: text(100),
  lcid: { type: 'number', dataverseType: 'int' },
};
const COMPONENT_COLUMNS = {
  name: text(400, NAME),
  content: memo(1_048_576),
  powerpagecomponenttype: choice(COMPONENT_TYPES, { required: true }),
  powerpagesitelanguageid: lookup('powerpagesitelanguage'),
};
const MAPPING_COLUMNS = {
  name: text(850, NAME),
  contact: lookup('contact'),
  systemuser: lookup('systemuser'),
  parentcustomerid: { type: 'lookup', dataverseType: 'customer', targets: ['account', 'contact'] },
  siteid: lookup('powerpagesite'),
};
const mappingLookup = (from, entity, to, schemaName, cascade) => ({
  entity,
  from,
  to,
  many: false,
  schemaName,
  type: 'many-to-one',
  partner: schemaName,
  cascade: { assign: 'NoCascade', delete: 'RemoveLink', reparent: 'NoCascade', share: 'NoCascade', ...cascade },
});
// Live list-bj-usermapping, 2026-12-26: these names are not the column names, unlike those of the other site tables. Two
// relationships, to account and to contact, share ParentCustomerId; the service binds it to an account.
const MAPPING_RELATIONSHIPS = {
  siteid_powerpagesite: mappingLookup(
    'siteid',
    'powerpagesite',
    'powerpagesiteid',
    'powerpagesite_powerpagesusermapping',
    { delete: 'Cascade' },
  ),
  Contact: mappingLookup('contact', 'contact', 'contactid', 'powerpagesusermapping_Contact_contact'),
  SystemUser: mappingLookup('systemuser', 'systemuser', 'systemuserid', 'powerpagesusermapping_SystemUser_systemuser'),
  ParentCustomerId: {
    ...mappingLookup('parentcustomerid', 'account', 'accountid', 'powerpagesusermapping_customer_accounts'),
    shared: [{ entity: 'contact', to: 'contactid', schemaName: 'powerpagesusermapping_customer_contacts' }],
  },
};
// Live list-bh-notelinks facts, 2026-12-25; the lengths were not read.
const RECORD_FILTER_COLUMNS = {
  displayname: text(undefined, { isPrimaryName: true }),
  uniquename: text(),
  fetchxml: memo(),
  filterlinkedrecords: { type: 'boolean', dataverseType: 'bit' },
  isrolebusinessunitquery: { type: 'boolean', dataverseType: 'bit' },
};

// The importer gives these two kinds the language of their component under the name that a standard site uses.
const LANGUAGE_OF = { webpage: 'webpagelanguageid', contentsnippet: 'contentsnippetlanguageid' };
const bareName = (name) => name.replace(/^(?:adx|mspp)_/, '');
// A relationship to web roles keeps its prefix.
const contentName = (name) => (name.endsWith('_webrole') ? `adx_${bareName(name)}` : bareName(name));
const typeOf = (record) =>
  COMPONENT_TYPE_OF_KIND[record.kind] ??
  (record.powerpagecomponenttype === undefined ? undefined : Number(record.powerpagecomponenttype));

/** The JSON text of a record's own settings: everything but its identity and `columns`, which the row has beside it. */
function contentOf(record, columns, idColumn) {
  const outside = new Set(['name', 'websiteid', 'statecode', 'filename', idColumn, ...columns]);
  // A YAML export keeps the record's status reason beside its settings; a component's XML keeps it outside the content.
  const isXml = /\.xml$/i.test(record._file ?? '');
  const content = {};
  for (const [name, value] of Object.entries(record)) {
    if (name.startsWith('_') || ['kind', 'id', 'powerpagecomponenttype'].includes(name)) continue;
    if (outside.has(bareName(name)) || value === undefined) continue;
    content[isXml && name.startsWith('adx_') ? name : contentName(name)] = value;
  }
  return content;
}

function lifecycleOf(record) {
  const statecode = Number(portalField(record, 'statecode', 0));
  const exported = record._componentEnvelope?.statuscode;
  // A changed state takes its own default reason.
  const kept = exported != null && record._profileFields?.statecode === undefined;
  return { statecode, statuscode: kept ? exported : statecode === 1 ? 2 : 1 }; // NOSONAR: one reason per state
}

function presentColumns(record, names) {
  const row = {};
  for (const name of names) {
    const value = portalField(record, name, record._siteColumns?.[name]);
    if (value != null) row[name] = value;
  }
  return row;
}

function siteRow(website) {
  const columns = ['datamodelversion', 'primarydomainname'];
  return {
    powerpagesiteid: website.id ?? portalField(website, 'websiteid'),
    name: website.name || portalField(website, 'name', ''),
    ...presentColumns(website, [...columns, 'enhancedauthorization']),
    content: JSON.stringify(contentOf(website, columns, 'websiteid')),
    ...lifecycleOf(website),
  };
}

function languageRow(record, site) {
  const columns = ['displayname', 'languagecode', 'lcid'];
  return {
    powerpagesitelanguageid: record.id,
    name: record.name,
    ...presentColumns(record, columns),
    content: JSON.stringify(contentOf(record, columns, 'websitelanguageid')),
    ...lifecycleOf(record),
    powerpagesiteid: site,
  };
}

// The parts that a YAML export keeps in files of their own; a component's XML has them in its content.
function sidecarContent(portal, record) {
  if (/\.xml$/i.test(record._file ?? '')) return {};
  if (record.kind === 'webtemplate') return { source: portal.templates?.[record.id]?.source };
  if (record.kind === 'contentsnippet')
    return { value: portalField(record, 'value') ?? portal.snippets?.[record.name] };
  if (record.kind !== 'webpage') return {};
  const page = portal.pages?.find((item) => item.id === record.id);
  return page ? { copy: page.html, customcss: page.css, customjavascript: page.js, summary: page.summary } : {};
}

function componentRow(portal, record, site) {
  const language = portalField(record, LANGUAGE_OF[record.kind] ?? 'powerpagesitelanguageid');
  const columns = ['powerpagesitelanguageid', ...(LANGUAGE_OF[record.kind] ? [LANGUAGE_OF[record.kind]] : [])];
  const content = contentOf(record, columns, `${record.kind}id`);
  for (const [name, value] of Object.entries(sidecarContent(portal, record))) if (value) content[name] ??= value;
  return {
    powerpagecomponentid: record.id,
    name: record.name ?? '',
    powerpagecomponenttype: typeOf(record),
    content: JSON.stringify(content),
    ...lifecycleOf(record),
    powerpagesiteid: site,
    ...(language ? { powerpagesitelanguageid: language } : {}),
  };
}

// One portal object is projected once: every write to a site table asks for the projection.
const projectedRows = new WeakMap();
function rowsOf(portal) {
  let rows = projectedRows.get(portal);
  if (rows) return rows;
  const site = siteRow(portal.website);
  const records = (portal.records ?? []).filter((record) => record.id);
  rows = {
    powerpagesite: site.powerpagesiteid ? [site] : [],
    powerpagesitelanguage: records
      .filter((record) => record.kind === 'websitelanguage')
      .map((record) => languageRow(record, site.powerpagesiteid)),
    powerpagecomponent: records
      .filter((record) => Number.isInteger(typeOf(record)))
      .map((record) => componentRow(portal, record, site.powerpagesiteid)),
  };
  projectedRows.set(portal, rows);
  return rows;
}

function tableOf(entity, { label, singular, columns, schemaName = entity, ...more }) {
  const fields = {};
  const all = {
    [`${entity}id`]: { type: 'text', dataverseType: 'uniqueidentifier', isPrimaryId: true, validForUpdate: false },
    ...columns,
    ...LIFECYCLE,
  };
  for (const [name, field] of Object.entries(all)) fields[name] = { name, label: name, ...structuredClone(field) };
  return {
    entity,
    label,
    singular,
    schemaName,
    entitySet: `${entity}s`,
    ownership: 'UserOwned',
    tableType: 'Standard',
    idColumn: `${entity}id`,
    nameColumn: 'name',
    fields,
    rows: [],
    source: 'power-pages-export',
    prefix: '',
    protectedIds: [],
    ...more,
  };
}

/** The tables of an enhanced data model site; none for a standard one, whose organization has them without this site. */
export function siteComponentTables(portal) {
  if (portal.format !== 'enhanced' || !portal.website) return {};
  const rows = rowsOf(portal);
  // A code site's export can lack the site's id.
  const site = rows.powerpagesite[0]?.powerpagesiteid;
  const siteLookup = { powerpagesiteid: { ...lookup('powerpagesite'), ...(site ? { defaultValue: site } : {}) } };
  const projected = (entity, kind) => ({ kind, projected: true, rows: [...rows[entity]] });
  return {
    powerpagesite: tableOf('powerpagesite', {
      label: 'Power Pages Sites',
      singular: 'Power Pages Site',
      columns: SITE_COLUMNS,
      ...projected('powerpagesite', 'website'),
      protectedIds: site ? [site] : [],
      websiteColumn: 'powerpagesiteid',
    }),
    powerpagesitelanguage: tableOf('powerpagesitelanguage', {
      label: 'Power Pages Site Languages',
      singular: 'Power Pages Site Language',
      columns: { ...LANGUAGE_COLUMNS, ...siteLookup },
      ...projected('powerpagesitelanguage', 'websitelanguage'),
      websiteColumn: 'powerpagesiteid',
    }),
    powerpagecomponent: tableOf('powerpagecomponent', {
      label: 'Power Pages Components',
      singular: 'Power Pages Component',
      columns: { ...COMPONENT_COLUMNS, ...siteLookup },
      ...projected('powerpagecomponent', 'component'),
      websiteColumn: 'powerpagesiteid',
    }),
    // The runtime writes its rows (portal-authorization.mjs); the export has none.
    powerpagesusermapping: tableOf('powerpagesusermapping', {
      label: 'Power Pages User Mappings',
      singular: 'Power Pages User Mapping',
      schemaName: 'PowerPagesUserMapping',
      columns: MAPPING_COLUMNS,
      relationships: MAPPING_RELATIONSHIPS,
      definitionOnly: true,
    }),
    recordfilter: tableOf('recordfilter', {
      label: 'Record Filters',
      singular: 'Record Filter',
      schemaName: 'RecordFilter',
      ownership: 'OrganizationOwned',
      nameColumn: 'displayname',
      columns: RECORD_FILTER_COLUMNS,
      definitionOnly: true,
    }),
  };
}

function parsedContent(row) {
  if (row?.content == null || row.content === '') return {};
  let content;
  try {
    content = JSON.parse(row.content);
  } catch {
    content = null;
  }
  // What the service and the site do with another text is not recorded.
  if (content === null || typeof content !== 'object' || Array.isArray(content))
    throw new DataError('Mirage takes the content of a site component only as one JSON object.', 501, 'NotImplemented');
  return content;
}

const recordKind = (table, row) => {
  if (table.kind !== 'component') return table.kind;
  const type = Number(row.powerpagecomponenttype);
  return COMPONENT_KINDS[type] ?? `component:${type}`;
};

/**
 * The change of a written row as the overlay of its site record: the one that a write to its mspp_ row makes, so the site and
 * both tables follow. A key that is taken out of the content reads as null afterwards.
 */
export function siteComponentOverlay(table, row, stored) {
  // A new row has nothing before it.
  const previous = stored?.[table.idColumn] === undefined ? null : stored;
  const kind = recordKind(table, row);
  if (previous && recordKind(table, previous) !== kind)
    throw new DataError('Mirage does not change the type of an existing site component.', 501, 'NotImplemented');
  const patch = { kind, id: row[table.idColumn] };
  const columns = Object.keys(row).filter((name) => !['content', table.idColumn, 'powerpagesiteid'].includes(name));
  for (const name of columns)
    if (!name.includes('@') && !(previous && isDeepStrictEqual(row[name], previous[name])))
      patch[name] = row[name]?.id ?? row[name];
  const languageName = LANGUAGE_OF[kind];
  if (languageName && patch.powerpagesitelanguageid !== undefined) patch[languageName] = patch.powerpagesitelanguageid;
  const content = parsedContent(row);
  const before = previous ? parsedContent(previous) : {};
  for (const name of new Set([...Object.keys(before), ...Object.keys(content)]))
    if (!isDeepStrictEqual(content[name], before[name])) patch[bareName(name)] = content[name] ?? null;
  // The status reason of a component is not a setting of its record (a redirect has one of the same name).
  if (!Object.hasOwn(content, 'statuscode') || isDeepStrictEqual(content.statuscode, before.statuscode))
    delete patch.statuscode;
  return patch;
}

export const isSiteComponentTable = (table) =>
  ['powerpagesite', 'powerpagesitelanguage', 'powerpagecomponent'].includes(table.entity);
