/** A portal record's value under its adx_ or mspp_ column name, else its bare name, else the fallback. A module of its
 * own: the model-driven metadata compiler thread reads portal records without loading the importer and its YAML parser. */
export const portalField = (record, name, fallback = null) =>
  record[`adx_${name}`] ?? record[`mspp_${name}`] ?? record[name] ?? fallback;

/** Whether a basic or advanced form metadata row applies to its form. A hosted basic form ignores an inactive Attribute
 * row (statecode 1): its Field is Required did not make the column required on render or submit. Inactive advanced form
 * metadata has no hosted observation and keeps applying. */
export const formMetadataApplies = (record) =>
  record.kind !== 'basicformmetadata' || Number(portalField(record, 'statecode', 0)) !== 1;
