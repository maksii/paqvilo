// The file and image columns of a table. Apart from dataverse-files.mjs, which loads the data store: the plug-in host
// needs only these, and a pack module loads the plug-in host before the data store (preset-registry.mjs).
import { standardFields } from './dataverse-standard.mjs';

/** The kind (file or image) that a column definition states, or null. */
export const kindOf = (def) => {
  const type = String(def?.dataverseType ?? def?.columnMetadata?.type ?? '').toLowerCase();
  return type === 'file' || type === 'image' ? type : null;
};
// A standard table's own file and image columns. A Solution that customises the table exports only the columns it adds
// or changes, so these are in neither part of its mapping.
const standardMedia = new Map();
function standardMediaColumns(logical) {
  if (!standardMedia.has(logical))
    standardMedia.set(
      logical,
      Object.entries(standardFields(logical)).filter(([, def]) => kindOf(def)),
    );
  return standardMedia.get(logical);
}
/**
 * A table's columns by logical name: Solution-imported columns live in mapping.fieldMetadata, project mappings and
 * API-created columns in mapping.fields (which wins for a column in both). A standard table's file and image columns
 * the mapping does not state come last, so the mapping's own columns keep their order (audit column numbers).
 */
export const columnsOf = (mapping) => {
  const columns = { ...mapping?.fieldMetadata, ...mapping?.fields };
  for (const [column, def] of standardMediaColumns(mapping?.logicalName)) columns[column] ??= def;
  return columns;
};
/** A table's file or image column with its kind and definition, or null. */
export const fileColumn = (mapping, column) => {
  const def = columnsOf(mapping)[column],
    kind = kindOf(def);
  return kind ? { column, kind, def } : null;
};
/** The kind (file or image) of a table's column, or null. */
export const fileColumnKind = (mapping, column) => fileColumn(mapping, column)?.kind ?? null;
