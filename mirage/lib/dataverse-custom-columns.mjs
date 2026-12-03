import { applyStateDefaults } from './column-options.mjs';

/** API-authored column definitions remain authoritative above reloaded source
 * defaults. This pure state projection is shared by source composition and
 * metadata writes, without importing the organization or HTTP host. The option
 * lists edited on Solution and standard columns come back with them. */
export function applyCustomColumns(state) {
  for (const [logical, bucket] of Object.entries(state.dataverse?.customColumns ?? {})) {
    const mapping = state.mappings?.[logical];
    if (!mapping) continue;
    mapping.fields ??= {};
    for (const [name, field] of Object.entries(bucket)) mapping.fields[name] = structuredClone(field);
  }
  for (const [logical, edits] of Object.entries(state.dataverse?.editedOptions ?? {})) {
    const mapping = state.mappings?.[logical];
    if (!mapping) continue;
    mapping.editedOptions = structuredClone(edits);
    if (edits.statecode) applyStateDefaults(mapping, edits.statecode.states);
  }
  return state;
}
