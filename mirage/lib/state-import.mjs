import { DataError } from './data-error.mjs';

/** The largest state file that POST /_sim/api/state/import takes, and what to do with a larger one. */
export const STATE_IMPORT_LIMIT = 256 * 1024 * 1024;
export const STATE_COPY_ADVICE =
  'Copy a larger state with its files instead: stop this Mirage and use copyState (Mirage guide, Local state storage).';

/** Fresh defaults for both kinds of host and for omitted sections of older states. */
export function emptyState() {
  return {
    version: 1,
    mappings: {},
    tables: {},
    permissions: [],
    plugins: [],
    presets: {},
    settings: { permissionMode: 'enforce' },
  };
}

/** Refresh only the import findings of inactive permissions after a mapping or a stored rule changes. */
export function reconcilePermissionDiagnostics(state) {
  if (!state.simulator) return state;
  const byId = new Map((state.permissions ?? []).map((p) => [p.id, p]));
  const codes = new Set(['PERMISSION_MAPPING_REQUIRED', 'PERMISSION_ENTITY_UNRESOLVED']);
  const existing = (state.simulator.importDiagnostics ?? [])
    .filter((d) => !codes.has(d.code) || (byId.get(d.id)?.enabled === false && !byId.get(d.id).switchedOff))
    .map((d) =>
      codes.has(d.code) && byId.get(d.id)?.disabledReason
        ? {
            ...d,
            entity: byId.get(d.id).entity,
            message: byId.get(d.id).disabledReason,
          }
        : d,
    );
  const seen = new Set(existing.filter((d) => codes.has(d.code)).map((d) => d.id));
  for (const p of state.permissions ?? [])
    if (p.imported && p.enabled === false && !p.switchedOff && p.disabledReason && !seen.has(p.id))
      existing.push({
        code: 'PERMISSION_MAPPING_REQUIRED',
        id: p.id,
        entity: p.entity,
        message: p.disabledReason,
      });
  state.simulator.importDiagnostics = existing;
  return state;
}

// The sections of a state, as POST /_sim/api/state/import takes them and as a state file is read (state-storage.mjs).
// Compiling a state reads them before the store validates it (data.mjs normalizeState), so a section of another shape is
// refused here. Any section may be absent, or null: an earlier release did not have it, and the store and the
// organization start it empty.
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const OBJECT_SECTIONS = [
  'tables',
  'mappings',
  'presets',
  'settings',
  'simulator',
  'dataverse',
  'datasetPermissions',
  'provenance',
  'recordDates',
];
const LIST_SECTIONS = ['permissions', 'configuredPermissions', 'plugins'];
// What the administration and the organization read of the Dataverse section.
const DATAVERSE_OBJECTS = [
  'environment',
  'files',
  'passwords',
  'workflowOverrides',
  'pluginSourceAvailability',
  'sourceSeeded',
  'sourceSolutions',
  'sourceSolutionComponents',
  'unpublishedComponents',
];
const DATAVERSE_LISTS = ['applications', 'federatedIssuers', 'managedIdentities'];
const DATAVERSE_NAMES = ['customApiMessages', 'seededManagedIdentityIds'];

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

function assertSections(owner, objects, lists, prefix = '') {
  for (const key of objects)
    if (owner[key] != null && !isObject(owner[key])) throw new DataError(`${prefix}${key} must be an object`);
  for (const key of lists) {
    if (owner[key] == null) continue;
    if (!Array.isArray(owner[key])) throw new DataError(`${prefix}${key} must be an array`);
    if (!owner[key].every(isObject)) throw new DataError(`${prefix}${key} must contain objects`);
  }
}

/** Refuses (400) a state with a section of the wrong shape. */
export function assertSectionShapes(state) {
  assertSections(state, OBJECT_SECTIONS, LIST_SECTIONS);
  assertSections(state.simulator ?? {}, [], ['importDiagnostics'], 'simulator.');
  assertSections(state.recordDates ?? {}, ['asOf'], ['moves'], 'recordDates.');
  assertSections(state.dataverse ?? {}, DATAVERSE_OBJECTS, DATAVERSE_LISTS, 'dataverse.');
  for (const key of DATAVERSE_NAMES)
    if (state.dataverse?.[key] != null && !Array.isArray(state.dataverse[key]))
      throw new DataError(`dataverse.${key} must be an array`);
  assertSections(
    state.dataverse?.sourceSolutionComponents ?? {},
    ['baseline', 'overlays'],
    [],
    'dataverse.sourceSolutionComponents.',
  );
  for (const [name, rows] of Object.entries(state.tables ?? {})) assertTableRows(name, rows);
  for (const [name, mapping] of Object.entries(state.mappings ?? {})) assertStateMapping(name, mapping);
}

/** The shapes, and `tables`: every release exported them, so a file without them is no state and must not replace one. */
export function assertStateSections(state) {
  assertSectionShapes(state);
  if (state.tables == null)
    throw new DataError(
      'The file is no simulator state: it has no tables. Import a file that GET /_sim/api/state/export answered.',
    );
}
