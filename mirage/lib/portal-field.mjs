/** A portal record's value under its adx_ or mspp_ column name, else its bare name, else the fallback. A module of its
 * own: the model-driven metadata compiler thread reads portal records without loading the importer and its YAML parser. */
export const portalField = (record, name, fallback = null) =>
  record[`adx_${name}`] ?? record[`mspp_${name}`] ?? record[name] ?? fallback;

/** The site setting that decides a Bootstrap 3 page control list's mobile layout, or null if the export omits it. */
export const pageControlHorizontalScroll = (settings) =>
  portalField(settings ?? {}, 'Grid/MobileView/EnableHorizontalScroll');

/**
 * The name that a portal record of `kind` states, or a patch of one; null without one. The name column of a table
 * permission is `entityname`, and its table is `entitylogicalname`; an enhanced component has its name in `name` as well.
 */
export const portalRecordName = (record, kind = record.kind) =>
  portalField(record, 'name') || (kind === 'tablepermission' && portalField(record, 'entityname')) || null;

/** The fields that a page shows of its content page in the language; every other field belongs to the page itself. */
export const PAGE_CONTENT = new Set(['copy', 'customcss', 'customjavascript', 'summary', 'title']);

/** Whether a basic or advanced form metadata row applies to its form. A hosted basic form ignores an inactive Attribute
 * row (statecode 1): its Field is Required did not make the column required on render or submit. Inactive advanced form
 * metadata has no hosted observation and keeps applying. */
export const formMetadataApplies = (record) =>
  record.kind !== 'basicformmetadata' || Number(portalField(record, 'statecode', 0)) !== 1;

/** Identifies a bound column the portal can render as a standard textarea. */
export function isNativeTextarea(field, type = String(field.dataverseType ?? '').toLowerCase()) {
  return (
    /^(memo|ntext)$/.test(type) || field.type === 'textarea' || String(field.format ?? '').toLowerCase() === 'textarea'
  );
}

export const portalRecordId = (value) =>
  value == null ? null : String(idValue(value)).replace(/[{}]/g, '').toLowerCase();
const idValue = (value) => {
  if (typeof value !== 'object') return value;
  return value.id ?? value.value ?? '';
};

/** The exported table permissions that are active. */
export const activePermissions = (portal) =>
  portal.records.filter((r) => r.kind === 'tablepermission' && Number(portalField(r, 'statecode', 0)) !== 1);

/** Whether an exported table permission has a web role of its own. */
const hasWebRole = (record) => [portalField(record, 'entitypermission_webrole')].flat().some(Boolean);
/**
 * The exported permission that gives a table permission without a web role of its own its web roles: the nearest one above
 * it that has any, as buildPermissionModel follows the chain. Null for a permission with a web role, and where the chain
 * has none or leaves the active permissions. `active`: activePermissions of the export.
 */
export function webRoleParent(record, active) {
  const byId = new Map(active.map((permission) => [portalRecordId(permission.id), permission]));
  const seen = new Set();
  for (let at = record; at && !seen.has(at); at = byId.get(portalRecordId(portalField(at, 'parententitypermission')))) {
    if (hasWebRole(at)) return at === record ? null : at;
    seen.add(at);
  }
  return null;
}
