import { assertRelatedRecords, parseFetchXml, DataError } from './data.mjs';
import { portalField } from './importer.mjs';
import { siteSetting } from './redirects.mjs';
import { planFetch, SEMI_JOIN_TYPES } from './fetchxml-engine.mjs';
import { recordedTextJoins } from './webapi-text-joins.mjs';
import {
  fieldKind,
  GUID_PATTERN,
  isDateOnlyField,
  isLookupProperty,
  portalDateOnly,
  portalMonthFirstDate,
  parseDateValue,
  dateTimeRangeError,
} from './dataverse-values.mjs';
import { isExactNumeric } from './exact-numeric.mjs';
import { OWNER_COLUMNS, SYSTEM_COLUMNS, ownershipKind, standardTableDef } from './dataverse-standard.mjs';
import { untrackedValues } from './state-tracking.mjs';
import { attachODataReaderDetails, odataConversionDetails } from './webapi-error-details.mjs';
import { navigationValueMessage } from './dataverse-payload-reader.mjs';
import {
  applyPaths,
  expressionPaths,
  parseApply,
  parseExpand,
  parseODataExpression,
  parseOrderBy,
} from './odata-query.mjs';
import { observedValue } from './observed-settings.mjs';

const denied = (message, code = 'WebApiFieldNotEnabled', status = 403, details) => {
  throw new DataError(message, status, code, details);
};

const monthFirstWriteValue = (value, twoDigitYearMax) => {
  const normalized = portalMonthFirstDate(value, { twoDigitYearMax });
  if (normalized === null) return value;
  const parsed = parseDateValue(normalized),
    year = new Date(parsed.ms).getUTCFullYear();
  if (year < 1753 || year > 9999) throw dateTimeRangeError(value, parsed);
  return normalized;
};
// Power Pages Web API error text (web-api-http-requests-handle-errors):
// 90040101 AttributePermissionIsMissing and 9004010C ResourceDoesNotExists.
function assertFilterAliasTexts(filter, aliases, columnListed, mapping) {
  for (const [name, value] of Object.entries(aliases)) {
    const text = /^'(.*)'$/s.exec(String(value).trim())?.[1];
    // Only an alias that is a function argument (startswith(<column>,@p1)); a comparison operand reads as its value
    // (hosted session F1 nav-followup lookup-filter: <navigation>/<column> eq @title reached the provider-join refusal).
    if (text == null || !new RegExp(String.raw`\(\s*[^()]*,\s*${name.replace(/[^\w@]/g, '')}\s*\)`).test(filter))
      continue;
    if (!columnListed(text.replaceAll("''", "'"))) notEnabled(text.replaceAll("''", "'"), mapping.logicalName);
  }
}
function webApiTableEnabled(portal, store, table) {
  try {
    webApiPolicy(portal, store, table);
    return true;
  } catch (error) {
    // A table the store cannot resolve is not enabled either.
    if (error?.code === 'WebApiTableNotEnabled' || (error?.status >= 400 && error?.status < 500)) return false;
    throw error;
  }
}

const notEnabled = (column, table, code = 'WebApiFieldNotEnabled') =>
  denied(`Attribute ${column} in table ${table} is not enabled for Web Api.`, code, 403, {
    attribute: column,
    table,
  });

/**
 * Configuration tables the portals Web API never serves, whatever the site
 * settings say (web-api-overview: "Unsupported configuration tables").
 */
export const WEBAPI_UNSUPPORTED_TABLES = new Set([
  'adx_contentaccesslevel',
  'adx_contentsnippet',
  'adx_entityform',
  'adx_entityformmetadata',
  'adx_entitylist',
  'adx_entitypermission',
  'adx_entitypermission_webrole',
  'adx_externalidentity',
  'adx_pagealert',
  'adx_pagenotification',
  'adx_pagetag',
  'adx_pagetag_webpage',
  'adx_pagetemplate',
  'adx_portallanguage',
  'adx_publishingstate',
  'adx_publishingstatetransitionrule',
  'adx_publishingstatetransitionrule_webrole',
  'adx_redirect',
  'adx_setting',
  'adx_shortcut',
  'adx_sitemarker',
  'adx_sitesetting',
  'adx_urlhistory',
  'adx_webfile',
  'adx_webfilelog',
  'adx_webform',
  'adx_webformmetadata',
  'adx_webformsession',
  'adx_webformstep',
  'adx_weblink',
  'adx_weblinkset',
  'adx_webnotificationentity',
  'adx_webnotificationurl',
  'adx_webpage',
  'adx_webpage_tag',
  'adx_webpageaccesscontrolrule',
  'adx_webpageaccesscontrolrule_webrole',
  'adx_webpagehistory',
  'adx_webpagelog',
  'adx_webrole_systemuser',
  'adx_website',
  'adx_website_list',
  'adx_website_sponsor',
  'adx_websiteaccess',
  'adx_websiteaccess_webrole',
  'adx_websitebinding',
  'adx_websitelanguage',
  'adx_webtemplate',
]);

/**
 * Power Pages tables that exist in every Dataverse environment, by entity set name
 * (Learn, "Enhanced data model": the system tables "present in all Dataverse
 * environments" and the virtual tables of the Power Pages Management app, "installed by
 * default on all instances of Microsoft Dataverse"). Entity set names are the logical
 * names with "s" (mspp_websiteaccesses), as the Dataverse table reference lists them.
 * A request for one that the local data doesn't hold answers like any table that isn't
 * enabled (e.g. /_api/mspp_webpages answers 404 9004010C, segment mspp_webpage).
 */
export const POWER_PAGES_TABLES = new Map(
  [
    'powerpagesite',
    'powerpagecomponent',
    'powerpagesitelanguage',
    'mspp_website',
    'mspp_websitelanguage',
    'mspp_columnpermission',
    'mspp_columnpermissionprofile',
    'mspp_contentsnippet',
    'mspp_entityform',
    'mspp_entityformmetadata',
    'mspp_entitylist',
    'mspp_entitypermission',
    'mspp_pagetemplate',
    'mspp_pollplacement',
    'mspp_publishingstate',
    'mspp_publishingstatetransitionrule',
    'mspp_redirect',
    'mspp_shortcut',
    'mspp_sitemarker',
    'mspp_sitesetting',
    'mspp_webfile',
    'mspp_webform',
    'mspp_webformmetadata',
    'mspp_webformstep',
    'mspp_weblink',
    'mspp_weblinkset',
    'mspp_webpage',
    'mspp_webpageaccesscontrolrule',
    'mspp_webrole',
    'mspp_websiteaccess',
    'mspp_webtemplate',
  ].map((logical) => [logical === 'mspp_websiteaccess' ? 'mspp_websiteaccesses' : `${logical}s`, logical]),
);

/* NOSONAR */ function configuredWebApiFields(
  portal,
  mapping,
  prefix,
  settings,
  columnType,
  wildcardExempt,
  expansion,
) {
  if (WEBAPI_UNSUPPORTED_TABLES.has(mapping.logicalName) || (!expansion && !settingOn(settings[prefix + 'enabled'])))
    denied(`Resource not found for the segment '${mapping.entitySet}'.`, 'WebApiTableNotEnabled', 404, {
      segment: mapping.entitySet,
      table: mapping.logicalName,
    });
  const value = String(settings[prefix + 'fields'] ?? '');
  const fields = new Set(
    value
      .split(',')
      .map((field) => field.trim())
      .filter(Boolean),
  );
  if (settingOn(settings[prefix + 'UseFieldsFromView'])) {
    const views = (portal.webApiViews ?? []).filter(
      (view) => view.entity === mapping.logicalName && view.name === 'Power Pages Web API Columns',
    );
    if (views.length !== 1 || !views[0].fields?.length)
      denied(
        `Web API system-view columns for ${mapping.logicalName} are missing or ambiguous.`,
        'WebApiColumnsViewUnresolved',
      );
    for (const field of views[0].fields)
      if (field.name && !field.name.includes('.')) {
        fields.add(field.name);
        if (['lookup', 'customer', 'owner'].includes(columnType(field.name))) fields.add(`_${field.name}_value`);
      }
  }
  // A star is a wildcard only as the whole value. Beside a comma it matches no column: x_name,* and *,x_name answer as
  // x_name does, and *, and *,* list nothing (recorded live 2026-12-23 on two sites).
  if (!wildcardExempt && value.trim() !== '*') fields.delete('*');
  return fields;
}

const wildcardDenied = (mapping) =>
  denied(
    `Webapi/${mapping.logicalName}/fields uses the deprecated wildcard value (*); reads of this table fail until explicit columns are configured.`,
    'WebApiWildcardDeprecated',
    403,
    { table: mapping.logicalName },
  );

// A list enables a lookup's wire property (_x_value) only when it names it (hosted session F1, 2026-11-26, two runs:
// _x_value in $select, $filter and $orderby, /$count, $apply and every select-less read answered 403 90040101 while the
// list held only the logical name, on a Contact- and a Parent-scope table, before any backend query).
// `observed.webApiLookupFields: logical-aliases` keeps the former local model that derives it from the logical name.
function addWebApiLookupAliases(fields, portal, mapping, columnType) {
  for (const field of portal.observed?.webApiLookupFields === 'logical-aliases' ? fields : [])
    if (
      ['lookup', 'customer', 'owner'].includes(columnType(field)) ||
      Object.values(mapping.relationships ?? {}).some(
        (relationship) => relationship.from === field && relationship.many !== true,
      )
    )
      fields.add(`_${field}_value`);
  for (const field of fields) {
    const match = /^_(.+)_value$/.exec(field);
    if (
      match &&
      (['lookup', 'customer', 'owner'].includes(columnType(match[1])) ||
        Object.values(mapping.relationships ?? {}).some(
          (relationship) => relationship.from === match[1] && relationship.many !== true,
        ))
    )
      fields.add(match[1]);
  }
}

/** The custom activity table's inherited activitypointer columns, or null when the table is not a custom activity. */
function customActivityColumns(portal, mapping, wildcardExempt) {
  const activity = portal.webApiEntities?.[mapping.logicalName];
  if (wildcardExempt || activity?.isActivity !== true || standardTableDef(mapping.logicalName)) return null;
  return standardTableDef('activitypointer').attributes;
}

/** Whether `fields` names a column the custom activity table declares itself (not one it inherits from activitypointer). */
function namesTableColumn(fields, mapping, portal, inherited) {
  const activity = portal.webApiEntities?.[mapping.logicalName];
  const declarations = [activity.fields, mapping.fields, mapping.fieldMetadata].filter(Boolean);
  const declared = (name) => declarations.find((attributes) => Object.hasOwn(attributes, name))?.[name];
  return fields.some((name) => {
    const relationship = mapping.relationships?.[name];
    const lookup = /^_(.+)_value$/.exec(name)?.[1];
    const physical = lookup && fieldKind(declared(lookup)) === 'lookup' ? lookup : name;
    const column = relationship?.many === false ? relationship.from : physical;
    return Boolean(declared(column)) && !Object.hasOwn(inherited, column);
  });
}

// A custom activity's configured columns need one the table defines itself (Microsoft Learn, Power Pages Web API
// limitations): a list or Web API view without one refuses the table as All Columns. One exception is evidenced: a fields
// list naming only inherited activitypointer columns is checked per request (hosted session F1, API-01c phase A, two runs:
// each column answered its own 90040101). A list with other entries (a typo, a navigation or an alias of a column that is no
// lookup) or a view is not, and stays refused (no capture shows hosted accepting it).
function assertActivityList(fields, mapping, portal, inherited, { fromView }) {
  if (!fields.length || !inherited) return;
  if (!fromView && fields.every((name) => Object.hasOwn(inherited, name))) return;
  if (!namesTableColumn(fields, mapping, portal, inherited))
    denied('Attribute All Columns is not enabled for Web Api.', 'WebApiWildcardDeprecated', 403, {
      table: mapping.logicalName,
    });
}

// A custom activity selection that names only inherited activitypointer columns reads as All Columns (hosted session F1,
// API-01c, two runs: 403 90040101 "Attribute All Columns in table <table> is not enabled for Web Api." once each column
// passed its own check).
function assertActivityColumns(fields, mapping, portal, inherited) {
  if (!fields.length || !inherited) return;
  if (!namesTableColumn(fields, mapping, portal, inherited)) allColumnsDenied(mapping);
}
const allColumnsDenied = (mapping) =>
  denied(
    `Attribute All Columns in table ${mapping.logicalName} is not enabled for Web Api.`,
    'WebApiFieldNotEnabled',
    403,
    {
      attribute: 'All Columns',
      table: mapping.logicalName,
    },
  );

const listedNames = (value) =>
  String(value ?? '')
    .split(',')
    .map((field) => field.trim())
    .filter(Boolean);

function webApiPermissionProfiles(portal, store, mapping) {
  // The simulator section alone: a whole snapshot copied every table to read one identity.
  const identity = portal.webApiIdentity ?? store.snapshot({ sections: ['simulator'] }).simulator?.identity ?? {},
    roleIds = new Set((identity.roleIds ?? []).map((value) => String(value).replace(/[{}]/g, '').toLowerCase()));
  if (identity.roleSource !== 'memberships')
    for (const role of portal.records ?? [])
      if (role.kind === 'webrole' && (identity.roles ?? []).includes(role.name)) roleIds.add(role.id);
  const roleValues = (value) => (Array.isArray(value) ? value : [value]);
  const profiles = (portal.records ?? []).filter(
    (record) =>
      Number(portalField(record, 'statecode', 0)) !== 1 &&
      portalField(record, 'tablename') === mapping.logicalName &&
      roleValues(portalField(record, 'columnpermissionprofile_webrole', [])).some((value) =>
        roleIds.has(
          String(value?.id ?? value)
            .replace(/[{}]/g, '')
            .toLowerCase(),
        ),
      ),
  );
  return { identity, roleIds, profiles };
}

/** Site settings apply only to the public Web API, independently of table grants. */
// A lookup's _x_value property with a record id is passed on to Dataverse, which refuses it: 400 9004010D, cdscode and
// inner code 0x80060888 (dec17-portal r4-demo-a-1797651533296 and r4-demo-b-1797651598687 write-lookup-value-alias:patch;
// recorded again 2026-12-22, two runs, POST and PATCH, _ownerid_value included).
const lookupValueWrite = () =>
  new DataError(
    'CRM do not support direct update of Entity Reference properties, Use Navigation properties instead.',
    400,
    'InvalidRequest',
    { innerCode: '0x80060888' },
  );

// A bare id under the lookup's own name is refused by the Dataverse payload reader: 400 9004010D, cdscode 0x80048d19, for a
// navigation property (x_parent, x_Region) as for a logical name that is none (x_region beside x_Region). Recorded
// 2026-12-22, two runs, POST and PATCH.
const plainNavigationWrite = (name) =>
  attachODataReaderDetails(
    new DataError(navigationValueMessage(name), 400, 'InvalidRequest', { innerCode: '0x80048d19' }),
    { kind: 'navigation-node', property: name },
  );
const undeclaredLookupWrite = (name, logicalName) =>
  attachODataReaderDetails(
    new DataError(
      `The property '${name}' does not exist on type 'Microsoft.Dynamics.CRM.${logicalName}'. Make sure to only use property names that are defined by the type.`,
      400,
      'InvalidRequest',
      { innerCode: '0x80048d19' },
    ),
    { kind: 'unknown-property', property: name, logicalName },
  );
const unknownAttribute = (attribute, table) =>
  new DataError(`Attribute ${attribute} cannot be found for table ${table}.`, 400, 'InvalidAttribute', {
    attribute,
    table,
  });

// The table's Web API settings by name in any case, and the activity pointer's list (dec17-portal
// r11-spare-setting-name-case-ab-1797696113335: WebApi/pqpcf_denied/enabled, webapi/..., WEBAPI/PQPCF_DENIED/ENABLED and
// Webapi/Pqpcf_Denied/enabled each enabled the table, 403 90040120 instead of 404 9004010C).
function webApiSettings(portal, prefix) {
  const names = [prefix + 'enabled', prefix + 'fields', prefix + 'UseFieldsFromView', 'Webapi/activitypointer/fields'];
  return Object.fromEntries(names.map((name) => [name, siteSetting(portal, name)]));
}
/** A JSON scalar: a value that is neither null, a record nor a list. */
const isPlainValue = (value) => value != null && (typeof value !== 'object' || isExactNumeric(value));

// A Web API switch is on for the value true in any case with surrounding spaces, and for no other value
// (r11-spare-setting-value-case-ab-1797696793838: True, TRUE and " true " enabled the table; 1 and yes did not within 10
// minutes, stages one and yes).
const settingOn = (value) =>
  String(value ?? 'false')
    .trim()
    .toLowerCase() === 'true';

/**
 * expansion: the policy of a table read through $expand from another table. Its column list governs whether it is
 * enabled or not (dec17-portal r10-spare-expand-ab-1797681411644, phases contact.a and contact.b: with
 * Webapi/contact/fields listing fullname,contactid and no Webapi/contact/enabled, $expand=pqpcf_contact($select=fullname)
 * answered 200; scope-item-contact-parent: with no contact list the same expansion named fullname as not enabled).
 *
 * wildcard: what a list that is only `*` does to the request (recorded live 2026-12-23). A write passes 'allowed': every
 * column is enabled, as in a table read through $expand. A read of the table itself is refused, after its unknown columns
 * and its table permission: a route that checks those passes 'deferred' and calls assertWildcard() after them. 'refused'
 * refuses at once.
 */
export function webApiPolicy(
  portal,
  store,
  entity,
  { expansion = false, wildcard = expansion ? 'allowed' : 'refused' } = {},
) {
  const mapping = store.resolveMapping(entity),
    prefix = `Webapi/${mapping.logicalName}/`,
    settings = webApiSettings(portal, prefix);
  // Column type from Solution metadata; tables the Dataverse API seeds (standard or dataverseOnly) have none, so their
  // own field types answer. A user-configured mapping keeps the Solution-only rule.
  const seeded = mapping.standardTable || mapping.dataverseOnly;
  const columnType = (name) =>
    portal.webApiEntities?.[mapping.logicalName]?.fields?.[name]?.dataverseType ??
    (seeded ? mapping.fields?.[name]?.dataverseType : undefined);
  // An enabled table without a column list allows no columns: every column a
  // request names fails with 90040101 (a row still carries its primary key).
  // The `*` value is unsupported on every hosted site from 14 September 2026 unless an
  // admin exemption applies (troubleshoot: migrate-web-api-wildcard), so requests for
  // such a table fail by default. A site observed with an exemption
  // (observed.webApiWildcard "exempt") keeps exposing every column.
  const expiry = portal.observed?.webApiWildcardExpiresAt;
  const wildcardExempt =
    portal.observed?.webApiWildcard === 'exempt' &&
    (expiry === undefined || Date.parse(expiry) > Number(store.clock?.now() ?? Date.now()));
  const fields = configuredWebApiFields(portal, mapping, prefix, settings, columnType, wildcardExempt, expansion);
  const everyColumn = fields.has('*');
  const assertWildcard = () => {
    if (everyColumn && !wildcardExempt && wildcard !== 'allowed') wildcardDenied(mapping);
  };
  if (wildcard === 'refused') assertWildcard();
  // The caller refuses this read with assertWildcard() after the table permission.
  const wildcardRead = everyColumn && !wildcardExempt && wildcard === 'deferred';
  // The configured list in its own order: a select-less read reads these columns (selectLessColumns).
  const listed = [...fields];
  // A custom activity's inherited columns (activityid, subject, description, ...) are checked against
  // Webapi/activitypointer/fields, never the table's own list, and Webapi/activitypointer/enabled is not needed (hosted
  // session F1, API-01c phases A to E, two runs: 403 90040101 "Attribute subject in table activitypointer is not
  // enabled for Web Api." although the table's own list named subject).
  const inherited = customActivityColumns(portal, mapping, wildcardExempt || everyColumn);
  const pointerFields = inherited ? new Set(listedNames(settings['Webapi/activitypointer/fields'])) : null;
  const fromView = settingOn(settings[prefix + 'UseFieldsFromView']);
  assertActivityList(listed, mapping, portal, inherited, { fromView });
  const writeFields = new Set(fields);
  // Some sites require the wire property to be explicitly enabled.
  // Keep the usual metadata-derived aliases unless that site observation opts in.
  // Exported settings can name the OData lookup alias. Its proven logical
  // column remains the same read/expand permission, never an arbitrary alias.
  addWebApiLookupAliases(fields, portal, mapping, columnType);
  const { profiles } = webApiPermissionProfiles(portal, store, mapping);
  const operationValue = {
      create: 746610000,
      read: 746610001,
      update: 746610002,
    },
    values = (value) =>
      Array.isArray(value)
        ? value.map(Number)
        : String(value ?? '')
            .split(',')
            .filter(Boolean)
            .map(Number);
  // Every cell of every row asks, so each column's answer is resolved once.
  const columnAnswers = new Map();
  const columnAllowed = (name, operation) => {
    if (!profiles.length || (name === mapping.idColumn && operation === 'read')) return true;
    const key = `${operation}:${name}`;
    if (!columnAnswers.has(key)) columnAnswers.set(key, columnPermitted(name, operation));
    return columnAnswers.get(key);
  };
  const columnPermitted = (name, operation) => {
    const physical = mapping.relationships?.[name]?.from ?? (/^_.*_value$/.test(name) ? name.slice(1, -6) : name);
    return profiles.some((profile) => {
      const permissions = (portal.records ?? []).filter(
        (record) =>
          Number(portalField(record, 'statecode', 0)) !== 1 &&
          String(portalField(record, 'columnpermissionprofileid')).replace(/[{}]/g, '').toLowerCase() === profile.id &&
          portalField(record, 'columnname') === physical,
      );
      if (permissions.length)
        return permissions.some((record) =>
          values(portalField(record, 'permissions')).includes(operationValue[operation]),
        );
      // Optional empty All Column Permissions retains table-level operations for
      // unspecified columns; explicit child columns remain independently restricted.
      const defaults = values(portalField(profile, 'allcolumnpermissions'));
      return defaults.length === 0 || defaults.includes(operationValue[operation]);
    });
  };
  // A single-valued navigation is enabled by its lookup column. A collection-valued or many-to-many navigation must be
  // listed by name: its `from` is the table's own key, and native refuses the $ref with 90040101 although the key is
  // listed (captured 2026-11-23). observed.webApiNavigationListing by-name: a navigation named otherwise than its column
  // (one target's navigation of a polymorphic lookup) must be listed by name too (dec17-portal
  // r2-probe-window-ab-1797640660728 types and expand phases, runs a and b: <customer>_contact@odata.bind answered 403
  // "Attribute <customer>_contact in table <table> is not enabled for Web Api." with <customer> listed).
  const navigationByName = observedValue(portal.observed, 'webApiNavigationListing') === 'by-name';
  const enabled = (name, configured) => {
    const rel = mapping.relationships?.[name];
    return (
      configured.has('*') ||
      configured.has(name) ||
      Boolean(
        rel?.from &&
        rel.many !== true &&
        configured.has(rel.from) &&
        (!navigationByName || rel.from.toLowerCase() === name.toLowerCase()),
      )
    );
  };
  const reserved = (name) => {
    const logical = String(name).replace(/@odata\.bind$/, '');
    const physical =
      mapping.relationships?.[logical]?.from ?? (/^_.*_value$/.test(logical) ? logical.slice(1, -6) : logical);
    return /^__sim/i.test(logical) || /^__sim/i.test(physical);
  };
  const inheritedColumn = (name) => {
    if (!inherited) return false;
    const column = String(name);
    const physical =
      mapping.relationships?.[column]?.from ?? (/^_.*_value$/.test(column) ? column.slice(1, -6) : column);
    return Object.hasOwn(inherited, physical);
  };
  // The list a column is checked against, and the table its refusal names.
  const columnListed = (name) => (inheritedColumn(name) ? enabled(name, pointerFields) : enabled(name, fields));
  const deniedTable = (name) => (inheritedColumn(name) ? 'activitypointer' : mapping.logicalName);
  // A response always carries the primary key; a request that names a column needs it listed.
  const allowed = (name) =>
    !reserved(name) && (name === mapping.idColumn || columnListed(name)) && columnAllowed(name, 'read');
  // To a request that names it the key is a column like any other: $select and $filter on a key the list does not name
  // answered 403 90040101 (recorded live 2026-12-23, two runs), and so did $expand with the key in its $select, whether the
  // related table is enabled or not (same runs; dec17-portal r10-spare-expand-ab-1797681411644
  // expand-single-and-collection-top:key). $filter on a key that the Power Pages Web API Columns view leaves out answers
  // the same (dec17-portal settings-use-fields-from-view, after.a and after.b).
  const readable = (name) => !reserved(name) && columnListed(name) && columnAllowed(name, 'read');
  // Power Pages answers 400 InvalidAttribute (90040100) for a column the table
  // doesn't have and 403 AttributePermissionIsMissing (90040101) for a real but
  // disallowed column. A column is known from field metadata, relationships,
  // the configured allow-list or (unless the mapping declares schemaComplete)
  // any locally stored row; an identifier none of them know is not a column.
  const metadataFields = [
    mapping.fields,
    mapping.fieldMetadata,
    portal.webApiEntities?.[mapping.logicalName]?.fields,
  ].filter((value) => value && typeof value === 'object');
  const lookupDisplay = (name) =>
    store.fetchLookupDisplayField(mapping, name, (logical) => portal.webApiEntities?.[logical]?.fields);
  // A read asks for each column of each answered row, and the answer can need a scan of the table: once per column of the
  // request. A linked column (<alias>.<column>) is no column of this table. A write asks lookupDisplay itself, because its
  // own row can change the answer.
  const readLookups = new Map();
  const fetchLookup = (name) => {
    if (String(name ?? '').includes('.')) return null;
    if (!readLookups.has(name)) readLookups.set(name, lookupDisplay(name));
    return readLookups.get(name);
  };
  // A column name is exact: $select=PQPCF_NAME is no column of a table with pqpcf_name, listed or not (dec17-portal
  // r11-spare-fields-spelling-ab-1797694779138 fields-setting-spelling:upper-select, every phase: 400 9004010A, also
  // with Webapi/<table>/fields naming PQPCF_NAME).
  const hasField = (name) => metadataFields.some((definitions) => Object.hasOwn(definitions, name));
  // The metadata name a name in another case stands for, else undefined.
  const fieldInAnyCase = (name) => {
    const lower = String(name).toLowerCase();
    for (const definitions of metadataFields) {
      const key = Object.keys(definitions).find((candidate) => candidate.toLowerCase() === lower);
      if (key) return key;
    }
    return undefined;
  };
  let dataColumns = null;
  const storedColumn = (name) => {
    if (!dataColumns) {
      dataColumns = new Set();
      for (const row of store.tableRows?.(mapping.logicalName) ?? store.state?.tables?.[mapping.logicalName] ?? [])
        for (const key of Object.keys(row)) dataColumns.add(key);
    }
    return dataColumns.has(name);
  };
  const assertExists = (name, { write = false } = {}) => {
    const column = String(name).replace(/@odata\.bind$/, '');
    const physical = relation(column)?.from ?? (/^_.*_value$/.test(column) ? column.slice(1, -6) : column);
    let known =
      column === mapping.idColumn ||
      hasField(column) ||
      hasField(physical) ||
      Boolean(relation(column)) ||
      Object.values(mapping.relationships ?? {}).some((item) => item.from === physical);
    // A read naming a column metadata knows in another case names no column, also when the list names it (fieldInAnyCase);
    // a write in another case is not recorded and keeps the list fallback.
    const otherCase = !write && fieldInAnyCase(column) !== undefined;
    if (!known && mapping.schemaComplete !== true && !(write && lookupDisplay(physical)) && !otherCase) {
      // A wildcard allow-list can't prove that a written column is absent:
      // the first row written to an empty table introduces its columns.
      if (write && fields.has('*')) return;
      // Nor can it for a standard table, whose built-in description is partial: its read ends in the refusal of the list
      // (hosted-f7-sharepoint-reads s0:locations-by-regarding, 403 90040122).
      if (everyColumn && !wildcardExempt && standardTableDef(mapping.logicalName)) return;
      known =
        fields.has(column) ||
        fields.has(physical) ||
        fields.has(`_${physical}_value`) ||
        writeFields.has(physical) ||
        writeFields.has(`_${physical}_value`) ||
        storedColumn(column) ||
        storedColumn(physical);
    }
    if (!known) throw unknownAttribute(column, mapping.logicalName);
  };
  const assert = (name) => {
    if (reserved(name))
      denied('Private simulator columns are not available through the public Web API.', 'WebApiPrivateField', 403, {
        attribute: name,
        table: mapping.logicalName,
      });
    assertExists(name);
    if (!readable(name)) notEnabled(name, deniedTable(name));
  };
  // A select-less read (a collection, a key, /$count or $apply without $select) reads the configured columns in list
  // order, each lookup as its wire property, and is refused at the first one the list does not enable (hosted session
  // F1, two runs: "Attribute _pqf1_contact_value in table pqf1_item" for a list naming the lookup pqf1_contact; a custom
  // activity's list served its columns once activitypointer enabled the inherited ones).
  // A listed name is read as the column it names in any case, and a name that is no column is left out (dec17-portal
  // r11-spare-fields-spelling-ab-1797694779138 fields-setting-spelling select-less and keyed-select-less: stage unknown
  // answered pqpcf_nosuchcolumn neither in the context nor in the row; stage upper, PQPCF_NAME listed, answered 403
  // 90040101 naming pqpcf_name). Without field metadata every listed name stays.
  const columnOfListedName = (name) => {
    if (!metadataFields.length || name === mapping.idColumn || hasField(name) || relation(name)) return name;
    // A lookup's wire name stands for its lookup column (r10-spare-apply-ab-1797681037161 stage wire: the list
    // pqpcf_name,pqpcf_rank,_pqpcf_probe_value answered the context pqpcf_items(pqpcf_name,pqpcf_rank,_pqpcf_probe_value)).
    const logical = /^_(.+)_value$/.exec(name)?.[1];
    if (logical && (hasField(logical) || relation(logical))) return name;
    return fieldInAnyCase(name) ?? (storedColumn(name) ? name : undefined);
  };
  const selectLessColumns = () => {
    const columns = [];
    for (const entry of listed) {
      if (entry === '*') continue;
      const name = columnOfListedName(entry);
      if (name === undefined) continue;
      const rel = relation(name);
      // A navigation name is no column, unless it names its own lookup column.
      if (rel && !(rel.many === false && rel.from === name)) continue;
      const wire = lookupColumn(name) ? `_${name}_value` : name;
      if (!columns.includes(wire)) columns.push(wire);
    }
    return columns;
  };
  const assertSelectLess = () => {
    if (listed.includes('*')) return;
    const columns = selectLessColumns();
    // A list that names no column of the table reads as All Columns (recorded live 2026-12-23: x_nosuchcolumn,*).
    if (listed.length && !columns.length) allColumnsDenied(mapping);
    // The list decides here; column permissions are checked as for any read (the F1 lists had none).
    const listedColumn = (name) => !reserved(name) && columnListed(name);
    for (const column of columns) if (!listedColumn(column)) notEnabled(column, deniedTable(column));
    assertActivityColumns(columns, mapping, portal, inherited);
  };
  const allowedFetch = (name, generated = fetchLookup(name)) =>
    allowed(name) && (!generated || columnAllowed(generated.column, 'read'));
  // FetchXML names a lookup by its logical column and answers it as _<name>_value with its annotations (hosted capture
  // 2026-12-05: a list naming only the logical lookup returned the wire value). The wire name needs no listing of its own
  // there, unlike OData $select (explicit-wire).
  const projectedFetch = (name) => {
    if (allowedFetch(name)) return true;
    const logical = /^_(.+)_value$/.exec(name)?.[1];
    return Boolean(logical && isLookupProperty(mapping, logical, definitionOf(logical)) && allowedFetch(logical));
  };
  // Dataverse's display columns that Solution metadata does not list: <lookup>name and <choice|state|status>name.
  const virtualName = (name) => {
    if (fetchLookup(name)) return true;
    const base = /^(.+)name$/i.exec(String(name ?? ''))?.[1];
    if (!base || fieldInAnyCase(name)) return false;
    const definition = store.fieldDefinition?.(
      mapping.logicalName,
      base,
      (logical) => portal.webApiEntities?.[logical]?.fields,
    );
    return (
      ['choice', 'multichoice', 'boolean'].includes(fieldKind(definition)) || /^(?:statecode|statuscode)$/i.test(base)
    );
  };
  const assertFetch = (name) => {
    const generated = fetchLookup(name);
    if (!generated) return assert(name);
    if (!allowedFetch(name, generated)) notEnabled(name, deniedTable(name));
  };
  // A lookup that FetchXML names needs its own name in the list: _x_board_value alone does not enable x_board, returned or
  // in a condition (recorded live 2026-12-23, two runs).
  const assertFetchNamed = (name) => {
    assertFetch(name);
    if (
      !everyColumn &&
      !inheritedColumn(name) &&
      !writeFields.has(name) &&
      isLookupProperty(mapping, name, definitionOf(name))
    )
      notEnabled(name, mapping.logicalName);
  };
  const relation = (name) => mapping.relationships?.[name];
  // A path segment before "/" must be a navigation property; the platform answers
  // a path through a lookup column (for example x_listid/x_listextid) with 400 9004010A.
  const notNavigation = (name) =>
    new DataError(`${name} is not a navigation property of ${mapping.logicalName}.`, 400, 'MissingRelationship', {
      attribute: name,
      table: mapping.logicalName,
    });
  // A $filter lambda's collection-valued navigation needs no listing of its own, as a collection-valued $expand needs
  // none; the columns its body reads are checked on the related table (hosted session F1, API-02b, two runs: any and all
  // over a child collection the item list does not name answered 200).
  const assertNotReserved = (name) => {
    if (reserved(name))
      denied('Private simulator columns are not available through the public Web API.', 'WebApiPrivateField', 403, {
        attribute: name,
        table: mapping.logicalName,
      });
  };
  const path = (name, { lambda = false, unlistedNavigation = false } = {}) => {
    const [first, ...rest] = Array.isArray(name) ? name : String(name).split('/');
    const rel = relation(first);
    const lambdaCollection = lambda && rel && rel.many !== false;
    if (rest.length) {
      if (!rel) throw notNavigation(first);
      // A $filter path through a single-valued navigation needs no listing of its lookup either; the related column is
      // checked on its own table (dec17-portal spare-more filter-navigation-path, item-probe-lookup before, runs a and b:
      // <lookup>/<column> eq '…' answered 200 while the item list did not name the lookup).
      // An $orderby path neither (spare-more2-a-1797640261018 and spare-more2-b-1797640448536
      // expand-non-navigation:orderby-path: $orderby=<lookup navigation>/<column> answered 200 with the lookup unlisted).
      if (lambda || unlistedNavigation) assertNotReserved(first);
      else assert(first);
      return webApiPolicy(portal, store, rel.entity).assertPath(rest, { lambda });
    }
    if (lambdaCollection) return assertNotReserved(first);
    assert(first);
  };
  // Lookup columns are read through _<name>_value. The request table's own $select drops a lookup's logical name
  // (webapi-handler withoutLookupSelect); here, as in an $expand's $select or a navigation route, it stays a malformed
  // query (400 9004010A), as does a collection-valued navigation property.
  const definitionOf = (name) => {
    for (const definitions of metadataFields) {
      const key = Object.hasOwn(definitions, name)
        ? name
        : Object.keys(definitions).find((item) => item.toLowerCase() === name.toLowerCase());
      if (key !== undefined) return definitions[key];
    }
    return undefined;
  };
  // A file or image column is selected by its own name though a FileAttachment relationship carries it (dec17-portal
  // probe-fields-more file-select-column, runs a and b: the column's id in the row, "Attribute <file> … not enabled" when
  // unlisted).
  const lookupColumn = (name) =>
    name !== mapping.idColumn &&
    !/^_.+_value$/.test(name) &&
    !['file', 'image'].includes(String(definitionOf(name)?.dataverseType ?? '').toLowerCase()) &&
    (Boolean(relation(name)) || isLookupProperty(mapping, name, definitionOf(name)));
  // A Customer column (a lookup to account or contact); an Owner column is none (dec17-portal
  // r2-probe-window-ab-1797640660728 owner-and-system-lookups-annotations:get, $select=<name>,ownerid answered 200).
  const customerColumn = (name) =>
    !reserved(name) && String(definitionOf(name)?.dataverseType ?? '').toLowerCase() === 'customer';
  // A lookup's logical name (a single-valued navigation), not a collection-valued navigation or a private column.
  const singleValuedLookup = (name) =>
    !reserved(name) && lookupColumn(name) && (relation(name) ? relation(name).many === false : true);
  // A $select names a column by its own name, never a lookup's.
  const selectedField = (field) => {
    if (!reserved(field) && lookupColumn(field))
      throw new DataError(
        `Select _${field}_value instead of the lookup or navigation property ${field}.`,
        400,
        'InvalidAttribute',
        {
          attribute: field,
          table: mapping.logicalName,
        },
      );
    path(field);
  };
  /** The columns that a $select names, each checked. */
  const selectedColumns = (select) => {
    const selection = select
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item && !(wildcardRead && item === '*'));
    // A column the table does not have is reported before one that the list does not name, wherever it stands (recorded live
    // 2026-12-23, two sites).
    for (const field of selection) if (!field.includes('/') && !reserved(field)) assertExists(field);
    for (const field of selection) selectedField(field);
    return selection;
  };
  // Every column a query reads must be enabled, including navigation paths,
  // lambda bodies, Dataverse query function PropertyName values and $apply.
  const query = (params, inheritedAliases) => {
    const aliases =
      inheritedAliases ?? Object.fromEntries([...params.entries()].filter(([key]) => key.startsWith('@')));
    const select = params.get('$select') ?? '';
    // Blank, not empty: hosted demo portal, 2026-12-03 (?$select=%20 answered this 403).
    if (select && !select.trim() && !wildcardRead) allColumnsDenied(mapping);
    const selection = selectedColumns(select);
    assertActivityColumns(selection, mapping, portal, inherited);
    for (const spec of parseOrderBy(params.get('$orderby'), { dialect: 'dataverse', relatedOrder: true })) {
      // An order into a provider-backed (virtual) table stays refused before any provider read.
      if (spec.path.length > 1 && virtualTarget(spec.path[0]))
        throw new DataError(
          `Ordering by related table columns (${spec.path.join('/')}) isn't supported by the Dataverse Web API.`,
          400,
          'UnsupportedQuery',
        );
      path(spec.path, { unlistedNavigation: true });
    }
    const filter = params.get('$filter');
    // An extended function (tolower, length, ...) is the service's own refusal: 501 9004010D, cdscode 0x8006088a
    // (dec17-portal spare-more2-a-1797640261018 and spare-more2-b-1797640448536 filter-unknown-function: tolower).
    const filterPaths = filter
      ? expressionPaths(
          parseODataExpression(filter, { dialect: 'dataverse', aliases, extendedFunctionsNotImplemented: true }),
        )
      : [];
    for (const segments of filterPaths) path(segments, { lambda: true });
    // The portal's column check reads the text of a parameter alias used in $filter as a column name: a string value
    // that names no enabled column is refused by that text (dec17-portal spare-more2-a-1797640261018 and
    // spare-more2-b-1797640448536 filter-parameter-alias: startswith(pqpcf_name,@p1) with @p1='PQGap-…' answered 403
    // "Attribute PQGap-… in table pqpcf_item is not enabled for Web Api.").
    if (!inheritedAliases && filter) assertFilterAliasTexts(filter, aliases, columnListed, mapping);
    const apply = params.get('$apply');
    // A groupby path through a single-valued navigation needs no listing of its lookup, as a $filter path does
    // (dec17-portal r9-spare-listed-ab-1797673201428 apply-groupby-navigation-path before and restored: 200 with the lookup
    // not listed); the related column is checked on its own table.
    if (apply)
      for (const segments of applyPaths(parseApply(apply, { dialect: 'dataverse', aliases })))
        path(segments, { unlistedNavigation: true });
    for (const spec of parseExpand(params.get('$expand'))) expand(spec, aliases);
    return filterPaths;
  };
  // An expansion into a table that is not enabled names the first column its $select reads, as a column that is not
  // enabled (dec17-portal scope-item-contact-parent expand-related-read-denied:expand-contact, every phase of runs a and b:
  // $expand=<lookup to an unenabled table>($select=<column>) answered 403 "Attribute <column> in table <table> …").
  const expandedTablePolicy = (table, spec) => {
    try {
      return webApiPolicy(portal, store, table, { expansion: true });
    } catch (error) {
      const first = String(spec.select ?? '')
        .split(',')
        .map((item) => item.trim())
        .find(Boolean);
      if (error?.code === 'WebApiTableNotEnabled' && first) notEnabled(first, error.details?.table ?? table);
      throw error;
    }
  };
  // A lookup column the table maps no navigation for is expanded into its target table: a target that is not enabled
  // for the Web API is a table the user may not read (dec17-portal spare-more2-a-1797640261018 and
  // spare-more2-b-1797640448536 expand-unlisted-lookup-into-unreadable-table: $expand=createdby($select=fullname)
  // answered 403 90040120 "You don't have permission to read the systemuser table.").
  const unmappedLookupTarget = (name) => {
    const definition = definitionOf(name);
    if (fieldKind(definition) !== 'lookup') return;
    const targets = [].concat(definition.targets ?? definition.lookupTargets ?? [], definition.target ?? []);
    for (const target of new Set(targets))
      if (!webApiTableEnabled(portal, store, target))
        throw new DataError(`You don't have permission to read the ${target} table.`, 403, 'PermissionDenied', {
          operation: 'read',
          table: target,
        });
  };
  const virtualTarget = (navigation) => {
    const rel = relation(navigation);
    if (!rel) return false;
    const logical = store.resolveMapping(rel.entity)?.logicalName ?? rel.entity;
    return Boolean(store.recordPipeline?.virtualProviders?.status(logical)?.virtual);
  };
  const expand = (spec, aliases) => {
    const rel = relation(spec.navigation);
    if (!rel) unmappedLookupTarget(spec.navigation);
    if (!rel) throw notNavigation(spec.navigation);
    // Neither a single-valued nor a collection-valued navigation needs a listing on this table: the related table's
    // settings govern the expansion (dec17-portal spare-more expand-single-valued-unlisted and item-probe-lookup before,
    // runs a and b: $expand=<lookup>($select=<column>) answered 200 while the list did not name the lookup; Example
    // expands powerpagecomponent_mspp_webrole_contact without listing it on contact).
    if (reserved(spec.navigation))
      denied('Private simulator columns are not available through the public Web API.', 'WebApiPrivateField', 403, {
        attribute: spec.navigation,
        table: mapping.logicalName,
      });
    // A column permission that denies reading the lookup still refuses its single-valued expansion.
    if (rel.many === false && rel.from && !columnAllowed(rel.from, 'read'))
      notEnabled(spec.navigation, deniedTable(spec.navigation));
    const nested = new URLSearchParams();
    for (const key of ['select', 'filter', 'orderby', 'top']) if (spec[key] != null) nested.set(`$${key}`, spec[key]);
    const target = expandedTablePolicy(rel.entity, spec);
    // Without $select an expansion reads the related table's listed columns: with none listed it is refused as All
    // Columns (dec17-portal r10-spare-expand-ab-1797681411644 expand-single-and-collection-top:contact-no-select, before,
    // listed.a/b and restored).
    if (spec.select == null && !target.fields.length) allColumnsDenied(target.mapping);
    target.assertQuery(nested, aliases);
    for (const child of spec.expand ?? []) target.assertExpand(child, aliases);
  };
  // A table declared organization-owned has no owner to write.
  const ownable =
    (ownershipKind(mapping.ownership) ?? ownershipKind(standardTableDef(mapping.logicalName)?.ownershipType)) !== 'org';
  // @odata.bind names a single-valued navigation property exactly: navigation names are
  // case-sensitive (webapi/web-api-navigation-properties) and a lookup's logical name is not
  // one (troubleshoot web-api-client-errors, 0x80048d19 for parentcustomerid@odata.bind;
  // Microsoft's Power Pages samples: "Web API binds are case-sensitive, so binding to
  // sample_contact@odata.bind fails"). A column, or a navigation property in another case,
  // is rejected before any column check, like the malformed OData the portal answers with
  // 9004010A; a name the table doesn't have stays InvalidAttribute (90040100, assertExists).
  const assertBindNavigation = (navigation) => {
    // Every user-owned table binds its owner as ownerid, whichever navigation an export names (recorded 2026-12-22).
    if (relation(navigation) || (navigation === 'ownerid' && ownable)) return;
    const lower = navigation.toLowerCase();
    const candidates = Object.entries(mapping.relationships ?? {})
      .filter(
        ([key, item]) =>
          item.many === false && (key.toLowerCase() === lower || String(item.from ?? '').toLowerCase() === lower),
      )
      .map(([key]) => key);
    if (!candidates.length && !fieldInAnyCase(navigation)) return;
    const hint = candidates.length ? ` (did you mean ${candidates.join(' or ')}?)` : '';
    throw new DataError(
      `${navigation}@odata.bind doesn't name a navigation property of ${mapping.logicalName}; navigation property names are case-sensitive${hint}.`,
      400,
      'UndeclaredNavigationProperty',
      { attribute: navigation, table: mapping.logicalName, phase: 'payload' },
    );
  };
  const assertWriteGuidValue = (column, value) => {
    if (
      value != null &&
      (column === mapping.idColumn || fieldKind(definitionOf(column)) === 'guid') &&
      (typeof value !== 'string' || !GUID_PATTERN.test(value))
    )
      throw attachODataReaderDetails(
        new DataError(
          `Cannot convert the literal '${typeof value === 'object' ? JSON.stringify(value) : String(value)}' to the expected type 'Edm.Guid'.`,
          400,
          'InvalidValue',
          { innerCode: '0x80048d19' },
        ),
        observedValue(portal.observed, 'webApiErrorDetails') === 'odata-wrapper'
          ? odataConversionDetails(value, 'Edm.Guid', column)
          : null,
      );
  };
  const assertWriteDateValue = (column, value, dateDefinition) => {
    if (
      value != null &&
      fieldKind(dateDefinition) === 'datetime' &&
      isDateOnlyField(dateDefinition) &&
      portalDateOnly(value) === null
    )
      throw attachODataReaderDetails(
        new DataError(`Cannot convert the literal to the expected type 'Edm.Date'.`, 400, 'InvalidValue', {
          innerCode: '0x80048d19',
        }),
        observedValue(portal.observed, 'webApiErrorDetails') === 'odata-wrapper'
          ? odataConversionDetails(value, 'Edm.Date', column)
          : null,
      );
  };
  // A listed column the table does not have fails in the Dataverse payload reader: 400 9004010D, cdscode 0x80048d19
  // (dec17-portal r11-spare-fields-spelling-ab-1797694779138 fields-setting-spelling:post-unknown, stage unknown a and b).
  const assertWrittenColumnExists = (column) => {
    try {
      assertExists(column, { write: true });
    } catch (error) {
      if (error?.code !== 'InvalidAttribute') throw error;
      throw attachODataReaderDetails(new DataError(error.message, 400, 'InvalidValue', { innerCode: '0x80048d19' }), {
        kind: 'unknown-property',
        property: column,
        logicalName: mapping.logicalName,
      });
    }
  };
  const listedInAnyCase = (name) => {
    const lower = name.toLowerCase();
    return writeFields.has('*') || [...writeFields].some((field) => field.toLowerCase() === lower);
  };
  // A written property is compared with the list as it is sent: with only x_region listed, a correct x_Region@odata.bind
  // is refused, and so is x_party_contact while x_party is listed (recorded 2026-12-22, two runs, POST and PATCH). A $ref
  // and columns taken from a view were not recorded and keep the listing by lookup column.
  const assertWriteListed = (column, reference) => {
    if (!reference && !fromView) {
      if (!writeFields.has('*') && !writeFields.has(column)) notEnabled(column, mapping.logicalName);
      return;
    }
    // The Web API field listing comes first when no listed name matches in any case: such a navigation in another case
    // is "not enabled" (dec17-portal item-probe-lookup bind-wrong-case-navigation, runs a and b: 403 90040101 naming
    // pqpcf_Probe, the lookup not listed).
    // observed.webApiFieldListCase exact: the listing matches names exactly, so a navigation in another case is "not
    // enabled" also while the lookup itself is listed (dec17-portal item-probe-lookup-ab-1797637184112 listed and
    // noappend, runs a and b: 403 90040101 naming pqpcf_Probe with pqpcf_probe listed).
    if (
      !enabled(column, writeFields) &&
      (observedValue(portal.observed, 'webApiFieldListCase') === 'exact' || !listedInAnyCase(column))
    )
      notEnabled(column, mapping.logicalName);
  };
  const assertWriteName = (name, column, value, reference) => {
    // A DELETE $ref that empties a lookup asks a list for no name (reference 'removal', webapi-handler.mjs). Not recorded,
    // so still asked: a table without a list, and the owner, which a row cannot be without.
    const listed = reference !== 'removal' || !writeFields.size || column === 'ownerid';
    if (listed) assertWriteListed(column, reference);
    // The portal knows no attribute ownerid: a bare id under that name is its own refusal, 400 90040100 (recorded
    // 2026-12-22, two runs, POST and PATCH).
    if (name === 'ownerid' && isPlainValue(value)) throw unknownAttribute(name, mapping.logicalName);
    if (name.endsWith('@odata.bind')) assertBindNavigation(column);
    if (listed && !enabled(column, writeFields)) notEnabled(column, mapping.logicalName);
    if (!ownable || (column !== 'ownerid' && column !== '_ownerid_value')) assertWrittenColumnExists(column);
  };
  const writeEntry = (name, value, operation, reference) => {
    const column = name.replace(/@odata\.bind$/, '');
    if (reserved(column))
      denied('Private simulator columns cannot be written through the public Web API.', 'WebApiPrivateField');
    assertWriteName(name, column, value, reference);
    if (!columnAllowed(column, operation))
      denied(
        `Column permission denies ${operation} on ${mapping.logicalName}.${column}.`,
        'WebApiColumnPermissionDenied',
        403,
        { attribute: column, table: mapping.logicalName, operation },
      );
    const rel = relation(column);
    if (
      !rel &&
      !name.endsWith('@odata.bind') &&
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      !isExactNumeric(value)
    )
      write(value, operation);
    assertWriteGuidValue(column, value);
    const dateDefinition = definitionOf(column) ?? store.fieldDefinition(mapping.logicalName, column);
    assertWriteDateValue(column, value, dateDefinition);
    if (rel && !name.endsWith('@odata.bind') && value && typeof value === 'object') {
      assertRelatedRecords(mapping, column, rel, value);
      const target = webApiPolicy(portal, store, rel.entity, { wildcard: 'allowed' });
      for (const row of Array.isArray(value) ? value : [value]) target.assertWrite(row, operation);
    }
  };
  const write = (body, operation = 'update', { reference = false } = {}) => {
    for (const [name, value] of Object.entries(body)) writeEntry(name, value, operation, reference);
  };
  // Whether a written property is a lookup, by its column type or, for a column without one, by its navigation.
  const isLookup = (rel, physical, definition) => {
    // Every table has createdby and modifiedby, every user-owned one the owner columns, also when its sources do not
    // declare them.
    const columns = [SYSTEM_COLUMNS, OWNER_COLUMNS].find((group) => Object.hasOwn(group, physical));
    const kind = fieldKind(definition ?? store.fieldDefinition(mapping.logicalName, physical) ?? columns?.[physical]);
    return kind === 'lookup' || (!kind && (rel?.many === false || hasNavigation(physical)));
  };
  const hasNavigation = (column) =>
    Object.values(mapping.relationships ?? {}).some((item) => item.many === false && item.from === column);
  // How Dataverse refuses a bare value of a lookup, with the order in which it finds the faults of one payload: a
  // navigation is read, then undeclared names are applied, then a direct update of a reference is refused.
  const plainLookupFault = (name, value, operation, definitions) => {
    if (name.includes('@') || !isPlainValue(value)) return null;
    const rel = relation(name);
    const alias = rel ? undefined : /^_(.+)_value$/.exec(name)?.[1];
    const physical = rel?.from ?? alias ?? name;
    if (rel?.many === true || !isLookup(rel, physical, definitionIn(definitions, physical)))
      return alias && GUID_PATTERN.test(value) ? { rank: 2, error: lookupValueWrite() } : null;
    // Another text than an id under _x_value of a column this operation ignores is ignored with it.
    if (alias && !GUID_PATTERN.test(value) && isIgnoredWrite(operation, physical, definitionIn(definitions, physical)))
      return null;
    if (alias) return { rank: 2, error: lookupValueWrite() };
    // A lookup whose navigation the sources do not describe binds on its own name.
    return rel || !hasNavigation(name)
      ? { rank: 0, error: plainNavigationWrite(name) }
      : { rank: 1, error: undeclaredLookupWrite(name, mapping.logicalName) };
  };
  const isIgnoredWrite = (operation, physical, definition) =>
    (operation === 'create' ? definition?.validForCreate : definition?.validForUpdate) === false ||
    fetchLookup(physical);
  const isFileColumn = (definition) => String(definition?.dataverseType ?? '').toLowerCase() === 'file';
  // A file column in the body of a create or an update is ignored too, null included: 204 and the row keeps its file
  // (recorded live 2026-12-22, two equal runs). Only the column's own route uploads or deletes the file.
  const isFileValue = (name) => isFileColumn(definitionOf(name) ?? store.fieldDefinition(mapping.logicalName, name));
  const definitionIn = (definitions, physical) =>
    definitions[physical] ??
    definitions[Object.keys(definitions).find((key) => key.toLowerCase() === physical.toLowerCase())];
  // Dataverse ignores values invalid for this operation; portal field and
  // column permissions still apply before those immutable values are omitted.
  // https://learn.microsoft.com/power-apps/developer/data-platform/entity-attribute-metadata
  const prepareWriteValue = (name, value, operation, definitions) => {
    const column = name.replace(/@odata\.bind$/, '');
    const rel = relation(column);
    const physical = rel?.from ?? (/^_.*_value$/.test(column) ? column.slice(1, -6) : column);
    const definition = definitionIn(definitions, physical);
    if (isFileValue(name) || (rel?.many !== true && isIgnoredWrite(operation, physical, definition)))
      return { skip: true };
    let written = value;
    if (rel && !name.endsWith('@odata.bind') && value && typeof value === 'object') {
      const target = webApiPolicy(portal, store, rel.entity, { wildcard: 'allowed' });
      written = Array.isArray(value)
        ? value.map((row) => target.prepareWrite(row, operation))
        : target.prepareWrite(value, operation);
    } else if (
      value != null &&
      fieldKind(definition ?? store.fieldDefinition(mapping.logicalName, physical)) === 'datetime' &&
      isDateOnlyField(definition ?? store.fieldDefinition(mapping.logicalName, physical))
    )
      written = portalDateOnly(value);
    else if (fieldKind(definition ?? store.fieldDefinition(mapping.logicalName, physical)) === 'datetime')
      written = monthFirstWriteValue(value, portal.observed?.webApiTwoDigitYearMax ?? 2049);
    return { skip: false, written };
  };
  const prepareWrite = (body, operation = 'update', options = {}) => {
    write(body, operation, options);
    const definitions =
      portal.webApiEntities?.[mapping.logicalName]?.fields ?? mapping.fields ?? mapping.fieldMetadata ?? {};
    const [refused] = Object.entries(body)
      .map(([name, value]) => plainLookupFault(name, value, operation, definitions))
      .filter(Boolean)
      .toSorted((a, b) => a.rank - b.rank);
    if (refused) throw refused.error;
    const result = {};
    for (const [name, value] of Object.entries(body)) {
      const prepared = prepareWriteValue(name, value, operation, definitions);
      if (prepared.skip) continue;
      result[name] = prepared.written;
    }
    return result;
  };
  const relatedPolicies = new Map();
  const relatedPolicy = (table) => {
    if (!relatedPolicies.has(table))
      relatedPolicies.set(table, webApiPolicy(portal, store, table, { expansion: true }));
    return relatedPolicies.get(table);
  };
  // The transaction currency of a row whose listed money column is read comes with it, under its wire name, while the
  // list names the logical column (dec17-portal r7-spare-config-ab-1797662242300 negative-money-formatted-value:read and
  // read-patched, r7-config-probe:select, listed.a and listed.b; r2-probe-window-ab-1797640660728 type-money-custom-table:
  // read).
  const currencyCompanion = (row, allowedColumn) =>
    allowedColumn('transactioncurrencyid') &&
    Object.keys(row).some(
      (key) => !key.includes('@') && fieldKind(definitionOf(key)) === 'money' && allowedColumn(key),
    );
  // A name returned with a selected file is not a grant to request that name directly. Require both the readable
  // file id and the companion's own column permission, even though only the file is listed in Webapi/<table>/fields.
  const fileNameReadable = (file) => allowed(file) && columnAllowed(`${file}_name`, 'read');
  const fileNameCompanion = (row, name) => {
    if (!name.endsWith('_name')) return false;
    const file = name.slice(0, -5);
    if (!Object.hasOwn(row, file)) return false;
    // A list row names the missing file of an empty column null (webapi-format.mjs writeFileName).
    const answered = row[name] === null ? row[file] === null : GUID_PATTERN.test(String(row[file] ?? ''));
    return answered && isFileColumn(definitionOf(file)) && fileNameReadable(file);
  };
  // One property of a projected row.
  const projectEntry = (result, name, value, allowedColumn, currency) => {
    // Control information (@odata.etag and similar) is not a column.
    if (name.startsWith('@')) {
      result[name] = value;
      return;
    }
    const column = name.split('@')[0];
    if (currency && column === '_transactioncurrencyid_value') {
      result[name] = value;
      return;
    }
    const rel = relation(column);
    // An expanded navigation is projected by its own table; a single-valued one needs no listing of its lookup and
    // reads null without a related row (dec17-portal spare-more expand-single-valued-unlisted, runs a and b).
    if (rel && name === column && typeof value === 'object' && !reserved(column)) {
      result[name] = value === null ? null : relatedPolicy(rel.entity).project(value);
      return;
    }
    if (!allowedColumn(column)) return;
    result[name] = rel && value && typeof value === 'object' ? relatedPolicy(rel.entity).project(value) : value;
  };
  const project = (row, allowedColumn) => {
    if (Array.isArray(row)) return row.map((item) => project(item, allowedColumn));
    if (!row || typeof row !== 'object') return row;
    const result = {};
    const currency = currencyCompanion(row, allowedColumn);
    for (const [name, value] of Object.entries(row)) {
      const text = value === null || typeof value === 'string';
      if (allowedColumn === allowed && text && fileNameCompanion(row, name)) result[name] = value;
      else projectEntry(result, name, value, allowedColumn, currency);
    }
    return result;
  };
  return {
    mapping,
    fields: [...fields],
    customActivity: Boolean(inherited),
    assertWildcard,
    allowed,
    allowedFetch,
    readable,
    assert,
    assertFetch,
    assertFetchNamed,
    assertSelectLess,
    selectLessColumns,
    singleValuedLookup,
    customerColumn,
    deniedTable,
    assertPath: path,
    assertQuery: query,
    assertExpand: expand,
    assertWrite: write,
    assertExists,
    prepareWrite,
    fileColumnsOf: (body) => Object.keys(body).filter(isFileValue),
    project: (row) => project(row, allowed),
    projectFetch: (row) => project(row, projectedFetch),
    fileNameReadable,
    virtualName,
  };
}

// Only a table whose columns a query uses must be enabled for the Web API: links into tables that are not enabled answered
// 200 at any depth, and a selected column or a condition on one 403 90040101 naming the column and its table (recorded live
// 2026-12-22, two runs; dec17-portal scope-item-contact-parent-ab-1797636566155 contact-link-fetch for an outer link). The
// read grant on each table still applies. An order, an aggregate, a grouping and all-attributes are refused as a selected
// column is, while an outer link from an enabled table was accepted on two text columns, alone and with one inner link in
// it (same day, two runs each; isEmptiedOuterJoin). With Global Read on every table more of them were recorded
// (webapi-text-joins.mjs). Any other join on a column no relationship uses can compare its value as a condition does; it was
// not recorded and stays refused.
function joinsByRelationship(store, mapping, column) {
  const table = mapping.logicalName;
  if (column === mapping.idColumn) return true;
  if (Object.values(mapping.relationships ?? {}).some((rel) => rel.from === column)) return true;
  return untrackedValues(store.state.mappings).some((other) =>
    Object.values(other.relationships ?? {}).some(
      (rel) =>
        (rel.entity === table && !rel.intersect && rel.to === column) ||
        (rel.intersect?.entity === table && [rel.intersect.from, rel.intersect.to].includes(column)),
    ),
  );
}
function linkPolicy(portal, store, node) {
  try {
    return webApiPolicy(portal, store, node.attrs.name, { wildcard: 'deferred' });
  } catch (error) {
    if (node.name !== 'link-entity' || error?.code !== 'WebApiTableNotEnabled') throw error;
    const mapping = store.resolveMapping(node.attrs.name);
    const refuse = (name) => notEnabled(name, mapping.logicalName);
    return {
      mapping,
      disabled: true,
      allowedFetch: () => false,
      assert: (name) => {
        if (!joinsByRelationship(store, mapping, name)) refuse(name);
      },
      assertFetch: refuse,
    };
  }
}

/**
 * Validate every FetchXML table/column and project aliased output explicitly. readsEveryRow(table): the visitor is a signed-in
 * contact with Global Read on it, which the recorded text joins need (webapi-text-joins.mjs).
 */
export function webApiFetchPolicy(
  portal,
  store,
  xml,
  rootEntity,
  { structuralJoinFields = false, readsEveryRow = () => false } = {},
) {
  // Join keys need no Web API listing (also the native-classic lane); observed.webApiFetchJoinFields: listed checks them.
  structuralJoinFields ||= store.observed?.webApiFetchJoinFields !== 'listed';
  // An <attribute> naming a virtual display column (<lookup>name, statecodename) needs no listing, returns no value and is
  // not named in the context URL, listed or not (hosted Power Pages site, 2026-12-05, three captures; a condition or an
  // order on it is checked like any column).
  // The root's ignored name attributes: the evaluator may still read a value for one, which the answer leaves out.
  const ignoredRootNames = new Set();
  const root = parseFetchXml(xml),
    // Aliases follow the evaluator: explicit alias, else {name}{N} where N is
    // the link's position among all link-entity elements in document order.
    plan = planFetch(root, {
      profile: 'webapi',
      limits: store.querySettings().fetchLimits,
      linkBudgetError: store.observed?.fetchLinkBudgetError,
    }),
    aliases = new Map(),
    attributeAliases = new Set(),
    nodePolicies = new Map(),
    owners = new Map(),
    rootMapping = store.resolveMapping(rootEntity);
  const nodePolicy = (node, parent) => {
    const links = node.children.filter((child) => child.name === 'link-entity');
    const relationship =
      node.name === 'link-entity' &&
      parent &&
      !node.children.some((child) => ['attribute', 'all-attributes'].includes(child.name))
        ? Object.values(store.resolveMapping(parent.attrs.name).relationships ?? {}).find(
            (rel) =>
              rel.intersect?.entity === node.attrs.name &&
              rel.intersect.from === node.attrs.from &&
              rel.from === node.attrs.to &&
              links.every(
                (link) =>
                  link.attrs.name === rel.entity && link.attrs.from === rel.to && link.attrs.to === rel.intersect.to,
              ),
          )
        : null;
    if (relationship) {
      const columns = new Set([relationship.intersect.from, relationship.intersect.to]);
      const mapping = store.resolveMapping(node.attrs.name);
      columns.add(mapping.idColumn);
      const assert = (name) => {
        if (!columns.has(name)) notEnabled(name, node.attrs.name);
      };
      return {
        mapping,
        allowedFetch: () => false,
        assert,
        assertFetch: assert,
      };
    }
    return linkPolicy(portal, store, node);
  };
  function collect(node, parent) {
    if (['entity', 'link-entity'].includes(node.name)) {
      const policy = nodePolicy(node, parent);
      nodePolicies.set(node, policy);
      if (node.name === 'link-entity') aliases.set(plan.aliasOf.get(node), policy);
      else aliases.set(null, policy);
      parent = node;
    }
    for (const child of node.children ?? []) {
      owners.set(child, node);
      collect(child, parent);
    }
  }
  collect(root);
  const policyFor = (entityname, fallback) => {
    if (entityname == null) return fallback;
    const link = plan.byAlias.get(entityname) ?? plan.byName.get(entityname);
    let policy = null;
    if (link) policy = aliases.get(plan.aliasOf.get(link));
    else if (entityname === rootMapping.logicalName) policy = aliases.get(null);
    // Dataverse QueryBuilderAlias_Does_Not_Exist: a malformed query (400).
    if (!policy)
      throw new DataError(
        'The specified alias for the given entity in the condition does not exist.',
        400,
        'InvalidFetchXml',
        { innerCode: '0x8004110a', alias: entityname },
      );
    return policy;
  };
  const assertNamed = (policy, name) => (policy.assertFetchNamed ?? policy.assertFetch)(name);
  const assertCondition = (node, owner) => {
    assertNamed(policyFor(node.attrs.entityname, owner), node.attrs.attribute);
    if (node.name === 'condition' && node.attrs.valueof) {
      const [other, column] = node.attrs.valueof.includes('.')
        ? node.attrs.valueof.split('.', 2)
        : [node.attrs.entityname, node.attrs.valueof];
      assertNamed(policyFor(other, owner), column);
    }
  };
  // <all-attributes/> reads the table as All Columns, which a column list does not enable (dec17-portal
  // spare-more2-a-1797640261018 and spare-more2-b-1797640448536 fetchxml-all-attributes: 403 90040101 "Attribute All
  // Columns in table pqpcf_item is not enabled for Web Api.", and the upstream-fields-star replay cases).
  // The aggregated attributes of an entity are checked before its other children, whatever their order (dec17-portal
  // spare-more3-a-1797646605273 and spare-more3-b-1797646665599 fetchxml-aggregate-check-order groupby-first and
  // aggregate-first: with the groupby column and the counted key both unlisted, each order named the counted key).
  // An unlisted key is refused there as any unlisted column is (dec17-portal spare-more2-a-1797640261018 and
  // spare-more2-b-1797640448536 fetchxml-aggregate-unlisted-column: aggregate="count" on it answered 403 90040101).
  function assertAggregatedChildren(node, policy) {
    for (const child of node.children)
      if (child.name === 'attribute' && child.attrs.aggregate) assertNamed(policy, child.attrs.name);
  }
  const refusesAllColumns = (policy) => policy.disabled || (policy.fields && !policy.fields.includes('*'));
  // A query that names no attribute at all reads All Columns too (recorded live 2026-12-23, two runs).
  const namesAttribute = (node) =>
    (node.children ?? []).some((child) =>
      child.name === 'link-entity' ? namesAttribute(child) : ['attribute', 'all-attributes'].includes(child.name),
    );
  const readsAllColumns = (node) => node.name === 'entity' && !plan.aggregate && !namesAttribute(node);
  function assertAttribute(child, node, policy) {
    // Recorded for the root table without an alias. An alias, as a grouping and an aggregate need, or a linked table is not
    // recorded, so the name is checked there like any column.
    const ignored = node.name === 'entity' && !child.attrs.alias && policy.virtualName?.(child.attrs.name);
    if (ignored) ignoredRootNames.add(child.attrs.name);
    else assertNamed(policy, child.attrs.name);
  }
  function walkEntityChildren(node, policy) {
    if (readsAllColumns(node) && refusesAllColumns(policy)) allColumnsDenied(policy.mapping);
    assertAggregatedChildren(node, policy);
    for (const child of node.children) {
      if (child.name === 'all-attributes' && refusesAllColumns(policy)) allColumnsDenied(policy.mapping);
      if (child.name === 'attribute') assertAttribute(child, node, policy);
      if (['condition', 'order'].includes(child.name) && child.attrs.attribute) assertCondition(child, policy);
      walk(child, policy);
    }
  }
  function walkOtherChildren(node, parent) {
    for (const child of node.children ?? []) {
      if (['condition', 'order'].includes(child.name) && child.attrs.attribute) assertCondition(child, parent);
      walk(child, parent);
    }
  }
  // The native lane permits relationship keys to join tables without enabling those keys for projected/filter/order API access.
  // Dataverse column/type validation remains in the query executor.
  function assertJoinKey(policy, name) {
    if (name && policy && (!structuralJoinFields || policy.disabled)) policy.assert(name);
  }
  const isTextColumn = (mapping, name) => fieldKind(store.fieldDefinition(mapping.logicalName, name)) === 'string';
  // Every condition and order that names a link of the query, by its link.
  const namedLinks = new Set();
  function collectNamedLinks(node) {
    const { entityname, valueof } = node.attrs ?? {};
    for (const alias of [entityname, valueof?.includes('.') ? valueof.split('.', 1)[0] : null])
      if (alias != null) namedLinks.add(plan.byAlias.get(alias) ?? plan.byName.get(alias));
    for (const child of node.children ?? []) collectNamedLinks(child);
  }
  collectNamedLinks(root);
  // The recorded content of the join below: nothing, or one inner link by a relationship that holds columns only.
  function isRecordedInnerLink(node) {
    return (
      node.name === 'link-entity' &&
      (node.attrs['link-type'] ?? 'inner') === 'inner' &&
      node.children.every((child) => child.name === 'attribute') &&
      !namedLinks.has(node)
    );
  }
  const isTextJoin = (node, policy, parent) =>
    policy.disabled &&
    parent.allowedFetch(node.attrs.to) &&
    isTextColumn(policy.mapping, node.attrs.from) &&
    isTextColumn(parent.mapping, node.attrs.to);
  // The join on columns without a relationship that was recorded first and needs no Global Read: an outer link directly under
  // the enabled root, on two text columns. One inner link in it drops the parents without a match and returns its listed
  // columns, as recorded, so such a query shows whether a value equals one of the closed table. An unlisted root column
  // stays refused, which was recorded too.
  function isEmptiedOuterJoin(node) {
    const content = node.children.filter((child) => child.name !== 'attribute');
    return (
      node.attrs['link-type'] === 'outer' &&
      plan.root.children.includes(node) &&
      content.length <= 1 &&
      content.every(isRecordedInnerLink) &&
      !plan.aggregate
    );
  }
  const tableOf = (node) => nodePolicies.get(node).mapping;
  const isRecordedTextJoin = recordedTextJoins({
    query: plan,
    ownerOf: (link) => owners.get(link),
    isClosed: (link) => nodePolicies.get(link).disabled === true,
    alongRelationship: (link) =>
      joinsByRelationship(store, tableOf(link), link.attrs.from) &&
      joinsByRelationship(store, tableOf(plan.parentOf.get(link)), link.attrs.to),
    isNamed: (link) => namedLinks.has(link),
  });
  const readsEveryTable = () => [...nodePolicies.values()].every(({ mapping }) => readsEveryRow(mapping.logicalName));
  const isRecordedJoin = (node, policy, parent) =>
    isTextJoin(node, policy, parent) && (isEmptiedOuterJoin(node) || (isRecordedTextJoin(node) && readsEveryTable()));
  function walkEntityNode(node, parent) {
    const policy = nodePolicies.get(node);
    if (!parent && policy.mapping.logicalName !== rootMapping.logicalName)
      // A malformed request for Dataverse (400), not a column denial.
      throw new DataError(
        "The entity name in the FetchXML query doesn't match the entity set of the request.",
        400,
        'WebApiFetchEntityMismatch',
        // dec17-portal spare-more fetchxml-entity-mismatch, runs a and b: 400 9004010D, cdscode 0x80060888.
        { innerCode: '0x80060888' },
      );
    if (!structuralJoinFields || !parent || !isRecordedJoin(node, policy, parent))
      assertJoinKey(policy, node.attrs.from);
    assertJoinKey(parent, node.attrs.to);
    walkEntityChildren(node, policy);
  }
  function walk(node, parent) {
    if (['entity', 'link-entity'].includes(node.name)) return walkEntityNode(node, parent);
    walkOtherChildren(node, parent);
  }
  walk(root, null);
  for (const checked of nodePolicies.values()) checked.assertWildcard?.();
  // The evaluator returns no column of a semi-join link, so an alias there admits none.
  const admitReturnedAliases = (node) => {
    for (const child of node.children) {
      if (child.name === 'attribute' && child.attrs.alias) attributeAliases.add(child.attrs.alias);
      if (child.name === 'link-entity' && !SEMI_JOIN_TYPES.has(child.attrs['link-type'])) admitReturnedAliases(child);
    }
  };
  admitReturnedAliases(plan.root);
  const policy = webApiPolicy(portal, store, rootEntity);
  // `info` (the columns the evaluator answered with) names the link of a column returned without its link alias, as
  // matchfirstrowusingcrossapply does.
  // The executed query numbers a link without an alias after the links that table permissions add (linkOrdinals: the
  // position of each link of this query in the executed one).
  const authoredAliases = new Map(aliases);
  const useExecutedAliases = (linkOrdinals) => {
    aliases.clear();
    aliases.set(null, authoredAliases.get(null));
    plan.links.forEach((link, index) =>
      aliases.set(
        link.attrs.alias ?? `${link.attrs.name}${linkOrdinals[index] + 1}`,
        authoredAliases.get(plan.aliasOf.get(link)),
      ),
    );
  };
  return (row, info, linkOrdinals) => {
    if (linkOrdinals) useExecutedAliases(linkOrdinals);
    const out = policy.projectFetch(row);
    // The name the platform answers beside a file needs no listing of its own: the file's, and both column permissions.
    const fileNames = new Map((info?.columns ?? []).filter((item) => item.fileNameOf).map((item) => [item.key, item]));
    const hidesFileName = (key) => {
      const column = fileNames.get(key);
      return column !== undefined && !aliases.get(column.alias)?.fileNameReadable?.(column.fileNameOf);
    };
    for (const key of Object.keys(out)) {
      const clean = key.split('@')[0];
      if (ignoredRootNames.has(clean) || hidesFileName(clean)) delete out[key];
    }
    const linked = (key) => {
      const column = info?.columns.find((item) => item.key === key);
      if (column?.alias == null || column.aliased) return false;
      return aliases.get(column.alias)?.allowedFetch(column.attribute) === true;
    };
    for (const [name, value] of Object.entries(row)) {
      const clean = name.split('@')[0],
        dot = clean.indexOf('.');
      if (hidesFileName(clean)) continue;
      if (
        fileNames.has(clean) ||
        (dot > 0 && aliases.get(clean.slice(0, dot))?.allowedFetch(clean.slice(dot + 1))) ||
        (dot < 0 && (attributeAliases.has(clean) || linked(clean)))
      )
        out[name] = value;
    }
    return out;
  };
}
