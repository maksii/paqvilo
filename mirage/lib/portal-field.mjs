/** A portal record's value under its adx_ or mspp_ column name, else its bare name, else the fallback. A module of its
 * own: the model-driven metadata compiler thread reads portal records without loading the importer and its YAML parser. */
export const portalField = (record, name, fallback = null) =>
  record[`adx_${name}`] ?? record[`mspp_${name}`] ?? record[name] ?? fallback;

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
