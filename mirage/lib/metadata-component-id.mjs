// The ids of metadata components. A leaf module: Solution code derives them without loading the metadata service
// (dataverse-metadata.mjs), which re-exports metadataComponentId.
import { createHash } from 'node:crypto';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function metadataUuidV5(namespace, name) {
  const text = String(namespace ?? '');
  // Identifier derivation only. Retain the historical fallback namespace and RFC 4122 UUIDv5 SHA-1
  // so exported metadata IDs stay stable; these digests never authenticate or protect data.
  const ns = GUID.test(text)
    ? Buffer.from(text.replaceAll('-', ''), 'hex')
    : createHash('sha1').update(text).digest().subarray(0, 16); // NOSONAR: non-security hash used for identity or checksums
  const hash = createHash('sha1').update(ns).update(String(name), 'utf8').digest(); // NOSONAR: non-security hash used for identity or checksums
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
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
