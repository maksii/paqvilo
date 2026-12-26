// The ids of metadata components. A leaf module: Solution code derives them without loading the metadata service
// (dataverse-metadata.mjs), which re-exports metadataComponentId.
import { hash } from 'node:crypto';
import { uuidV5 } from './uuid-v5.mjs';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The name-based id of `name`. An organization id that is no GUID still gives stable ids: its digest is the namespace. */
export function metadataUuidV5(namespace, name) {
  const text = String(namespace ?? '');
  return uuidV5(GUID.test(text) ? text : hash('sha1', text).slice(0, 32), name);
}

/**
 * The MetadataId of a metadata component, the one id every caller uses: the metadata reader, solution membership
 * (solutioncomponent.objectid), AddSolutionComponent and the component messages, dependencies, managed layers and
 * import/export (for solution components that derive from MetadataBase the component id is the MetadataId). Entity `entity:<table>`, column `attribute:<table>:<column>`, key `key:<table>:<key>`,
 * local choice `optionset:<table>:<column>`, global choice `optionset:<name>`, relationship `relationship:<schema name>`
 * in lower case (relationship schema names match case-insensitively).
 */
export function metadataComponentId(organizationId, kind, logical, name = null, mappings = null) {
  return (
    importedMetadataId(mappings, kind, logical, name) ??
    metadataUuidV5(organizationId, metadataComponentName(kind, logical, name)).toLowerCase()
  );
}
// The id a table or column was imported with: mapping.dataverseMetadata.MetadataId for the table, the column
// definition's MetadataId (mapping.fields, then mapping.fieldMetadata) for a column. Other components derive theirs.
function importedMetadataId(mappings, kind, logical, name = null) {
  if (!mappings) return null;
  return importedIdOf(mappings[String(logical ?? '').toLowerCase()], kind, name);
}
export function importedIdOf(mapping, kind, name) {
  if (!mapping || (kind !== 'entity' && kind !== 'attribute')) return null;
  const column = name == null ? null : String(name).toLowerCase();
  const id =
    kind === 'entity'
      ? mapping.dataverseMetadata?.MetadataId
      : (mapping.fields?.[column]?.MetadataId ?? mapping.fieldMetadata?.[column]?.MetadataId);
  return typeof id === 'string' && GUID.test(id) ? id.toLowerCase() : null;
}
// The name a component id derives from. Every part is lower case: logical names, key names and global choice
// names match case-insensitively.
export function metadataComponentName(kind, logical, name) {
  const parts = (kind === 'relationship' ? [name ?? logical] : [logical, name])
    .filter((part) => part != null)
    .map((part) => String(part).toLowerCase());
  return `${kind}:${parts.join(':')}`;
}
