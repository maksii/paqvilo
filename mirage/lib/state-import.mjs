import { DataError } from './data-error.mjs';

/** The largest state file that POST /_sim/api/state/import takes, and what to do with a larger one. */
export const STATE_IMPORT_LIMIT = 256 * 1024 * 1024;
export const STATE_COPY_ADVICE =
  'Copy a larger state with its files instead: stop this Mirage and use copyState (Mirage guide, Local state storage).';

// The sections of a state as POST /_sim/api/state/import takes them. Compiling a state reads them before the store
// validates it (data.mjs normalizeState), so a section of another shape is refused here. An absent section, or null, is
// left to the store.
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const OBJECT_SECTIONS = ['tables', 'mappings', 'presets', 'settings', 'simulator', 'dataverse'];
const LIST_SECTIONS = ['permissions', 'plugins'];

/** Refuses (400) a mapping that is not an object or whose relationships are not objects by name. */
export function assertStateMapping(name, mapping) {
  if (!isObject(mapping)) throw new DataError(`Mapping ${name} must be an object`);
  if (mapping.relationships == null) return;
  if (!isObject(mapping.relationships)) throw new DataError(`Mapping ${name} relationships must be an object`);
  for (const [navigation, relationship] of Object.entries(mapping.relationships))
    if (!isObject(relationship)) throw new DataError(`Relationship ${name}.${navigation} must be an object`);
}

function assertTableRows(name, rows) {
  if (!Array.isArray(rows)) throw new DataError(`Table ${name} must be an array`);
  if (!rows.every(isObject)) throw new DataError(`Invalid row in ${name}`);
}

/** Refuses (400) an imported state with a section of the wrong shape. */
export function assertStateSections(state) {
  for (const key of OBJECT_SECTIONS)
    if (state[key] != null && !isObject(state[key])) throw new DataError(`${key} must be an object`);
  for (const key of LIST_SECTIONS) {
    if (state[key] == null) continue;
    if (!Array.isArray(state[key])) throw new DataError(`${key} must be an array`);
    if (!state[key].every(isObject)) throw new DataError(`${key} must contain objects`);
  }
  for (const [name, rows] of Object.entries(state.tables ?? {})) assertTableRows(name, rows);
  for (const [name, mapping] of Object.entries(state.mappings ?? {})) assertStateMapping(name, mapping);
}
