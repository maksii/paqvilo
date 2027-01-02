// Which records and settings of a portal decide who may read or write. The corrections compare what a record says about
// access before and after a change (corrections-apply.mjs), so that no way of writing the change hides it.
import { unprefixedField } from './portal-component-types.mjs';
import { portalField } from './portal-field.mjs';
import { sourceRecordId } from './source-record-id.mjs';

/** The site markers whose page every visitor reads, whatever its rules say (page-access.mjs). */
export const SERVICE_MARKERS = new Set(['Access Denied', 'Page Not Found']);

// Every field of these records counts, also the one that switches the record off.
const TABLES = new Set([
  'tablepermission',
  'columnpermission',
  'columnpermissionprofile',
  'webrole',
  'webpageaccesscontrolrule',
  'websiteaccess',
  // Its publishing state can hide a whole language.
  'websitelanguage',
  'publishingstate',
  'publishingstatetransitionrule',
  'serverlogic',
  'cloudflowconsumer',
]);
// Read rights, sign-in, the headers that protect a page from other sites, server code, search and uploads.
const SETTING_GROUPS =
  /^(?:webapi|authentication|http|serverlogic|implicitgrantflow|customcertificates|knowledgemanagement)\//i;
const SETTINGS = new Set([
  'connector/implicitgrantflowenabled',
  'customersupport/displayalluseractivitiesontimeline',
  'search/enabled',
  'search/enableadditionalentities',
  'search/indexnotesattachments',
  'search/indexqueryname',
  'site/disableformdatasafehtmlvalidation',
  'site/enablecustompluginerror',
  'site/enabledefaulthtmlencoding',
  'site/filemanagement/downloadsasuriexpirytimespan',
  'site/filemanagement/downloadviasasuri',
  'site/filemanagement/enablewebapi',
  'site/filemanagement/supportedfiletype',
  'site/filemanagement/supportedmimetype',
]);
const FIELDS = new Set([
  'authenticationrequired',
  'defaultlanguage',
  'editexistingrecordpermitted',
  'enhancedauthorization',
  'entitypermissionsenabled',
  'filteraccount',
  'filterportaluser',
  'filterwebsite',
  'multiplerecordsperuserpermitted',
  'publishingstate',
  'publishingstateid',
]);
// Where a page or file stands, which gives it the rules of its parent, and when a file is public. A new record needs
// them, and it opens nothing that was there before.
const PLACE_FIELDS = new Set([
  'expirationdate',
  'isroot',
  'parentpageid',
  'releasedate',
  'rootwebpageid',
  'webpagelanguageid',
]);

const isAccessSetting = (name) => SETTING_GROUPS.test(name) || SETTINGS.has(String(name).trim().toLowerCase());

const isAccessField = (field, isNew) =>
  FIELDS.has(field) || /webrole|^odata_/.test(field) || (!isNew && PLACE_FIELDS.has(field));

const isAccessRecord = (table, name) =>
  TABLES.has(table) ||
  (table === 'sitesetting' && isAccessSetting(name)) ||
  (table === 'sitemarker' && SERVICE_MARKERS.has(name));

/** Whether a change of these fields of a record can alter who reads or writes; `fields` have no prefix. */
export const decidesAccess = (table, name, fields, { isNew = false } = {}) =>
  isAccessRecord(table, name) || fields.some((field) => isAccessField(field, isNew));

const isOn = (value) => value === true || value === 1 || String(value).toLowerCase() === 'true';

/** The fields of a record that say something about access. */
function accessFields(table, record, isNew) {
  const own = Object.keys(record).filter((key) => !key.startsWith('_') && key !== 'kind' && key !== 'id');
  const fields = [...new Set(own.map((key) => unprefixedField(key.toLowerCase())))].sort((a, b) => (a < b ? -1 : 1));
  if (isAccessRecord(table, String(record.name ?? ''))) return fields;
  // The OData feed of a list answers by the settings of the list.
  if (table === 'list' && isOn(portalField(record, 'odata_enabled')))
    return fields.filter((field) => field !== 'customjavascript');
  // Without its content page in a language, a page has the publishing state of the page above it.
  const isContentPage = table === 'webpage' && portalField(record, 'isroot') === false;
  const ofContentPage = isContentPage ? ['isroot', 'rootwebpageid', 'statecode'] : [];
  return fields.filter((field) => isAccessField(field, isNew) || ofContentPage.includes(field));
}

/** What a record says about who may read or write, as a text to compare; '' when it says nothing. */
export function accessFacts(table, record, { isNew = false } = {}) {
  const fields = accessFields(table, record, isNew);
  return fields.length ? JSON.stringify(fields.map((field) => [field, portalField(record, field)])) : '';
}

/** Whether a record with a value in `field` says something about access there. */
export const saysAccess = (table, record, field) =>
  accessFields(table, { ...record, [field]: portalField(record, field) ?? null }, false).includes(field);

/** The setting that decides access and takes its value from this environment variable, or undefined. */
export function accessSettingOfVariable(bindings, schemaName) {
  const variable = schemaName.toLowerCase();
  const localId = sourceRecordId('environmentvariabledefinition', schemaName);
  const names = ({ id, schemaName: name }) => name?.toLowerCase() === variable || id === localId;
  return Object.entries(bindings ?? {}).find(
    ([setting, target]) =>
      isAccessSetting(setting) && names(typeof target === 'string' ? { id: target, schemaName: target } : target),
  )?.[0];
}
