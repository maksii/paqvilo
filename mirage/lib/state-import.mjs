import { paqviloCommand } from '../../lense/command-hint.mjs';
import { DataError } from './data-error.mjs';

/** The largest state file that POST /_sim/api/state/import takes, and what to do with a larger one. */
export const STATE_IMPORT_LIMIT = 256 * 1024 * 1024;
export const STATE_COPY_ADVICE =
  'Copy a larger state with its files instead: stop this Mirage and use copyState (Mirage guide, Local state storage).';

/**
 * The version of a local state: `version` of a plain JSON state and the number in the header of a journal
 * (state-storage.mjs). A state of another version is refused, never converted, so a change that the code cannot apply to a
 * state written before it takes the next number. 1.0.0 wrote version 1 and the journals v1 to v3.
 */
export const STATE_VERSION = 4;

/** Whether the state names another version than this release writes. One without a version was written by hand. */
export const otherVersion = (state) => typeof state?.version === 'number' && state.version !== STATE_VERSION;

/** The command that clears the state `file`, with the options (`config`, `extra`) that select what its start selected. */
const resetCommand = (file, { extra = [], ...selection } = {}) =>
  paqviloCommand(['mirage', 'reset'], { ...selection, extra: [...extra, '--state', file] });

// What to do with the refused state, which is left as it is. `source` is a state that a copy or a seeded start reads: a
// reset of the user's own state would not touch it.
const EARLIER_WAYS = {
  own: (file, selection) =>
    `It is left as it is. Start a new state: clear this one with: ${resetCommand(file, selection)} (or pass --state <other file>).`,
  source: () => 'It is left as it is. Make it again with this release.',
  import: () => 'Only an export of this release can be imported.',
};
const NEWER_WAYS = {
  own: () => 'It is left as it is. Open it with that Paqvilo release, or pass --state <other file>.',
  source: () => 'It is left as it is. Copy it with that Paqvilo release, or make it again with this one.',
  import: () => 'Use that Paqvilo release.',
};

/**
 * The refusal (400) of a state that another release wrote: the `own` state of a start, the `source` of a copy or an
 * `import`.
 * `selection` names the catalogue site or project of a start (resetCommand).
 */
export function stateVersionError(version, file, use = 'own', selection = undefined) {
  const earlier = version < STATE_VERSION;
  const subject = file ? `local state file ${file}` : 'state';
  const way = (earlier ? EARLIER_WAYS : NEWER_WAYS)[use](file, selection);
  const message = `The ${subject} was written by ${earlier ? 'an earlier' : 'a newer'} Paqvilo (state version ${version}); this release cannot read it. ${way}`;
  return Object.assign(new DataError(message, 400, 'StateVersion'), {
    earlier,
    version,
    // Only the state of the start itself can be cleared: a command names it again with its own options.
    ...(use === 'own' && { file }),
  });
}

/** Refuses (400) a state that another release wrote, which `file` holds, or an import without one. */
export function assertStateVersion(state, file) {
  if (otherVersion(state)) throw stateVersionError(state.version, file, file ? 'own' : 'import');
}

/** Fresh defaults for both kinds of host and for the sections that a state omits. */
export function emptyState() {
  return {
    version: STATE_VERSION,
    mappings: {},
    tables: {},
    permissions: [],
    plugins: [],
    presets: {},
    settings: { permissionMode: 'enforce' },
  };
}

/**
 * Whether the start opens a closed copy of an exported permission: one without a web role of its own takes those of an open
 * parent permission (permissions.mjs takeParentRoles). Contact, Account and Parent scopes also need their relationship.
 */
function openedByParent(rule, byId, seen = new Set()) {
  if (!rule?.imported || rule.switchedOff || !['global', 'self'].includes(rule.scope) || rule.roles?.length)
    return false;
  if (seen.has(rule)) return false;
  seen.add(rule);
  const parent = byId.get(rule.parentPermissionId);
  if (!parent) return false;
  return parent.enabled === false ? openedByParent(parent, byId, seen) : Boolean(parent.roles?.length);
}

/** Refresh only the import findings of inactive permissions after a mapping or a stored rule changes. */
export function reconcilePermissionDiagnostics(state) {
  if (!state.simulator) return state;
  const byId = new Map((state.permissions ?? []).map((p) => [p.id, p]));
  const codes = new Set(['PERMISSION_MAPPING_REQUIRED', 'PERMISSION_ENTITY_UNRESOLVED']);
  const existing = (state.simulator.importDiagnostics ?? [])
    .filter((d) => !codes.has(d.code) || !openedByParent(byId.get(d.id), byId))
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
    if (
      p.imported &&
      p.enabled === false &&
      !p.switchedOff &&
      p.disabledReason &&
      !seen.has(p.id) &&
      !openedByParent(p, byId)
    )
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
// refused here. Any section may be absent, or null: the store and the organization start it empty.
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
const DATAVERSE_LISTS = ['applications', 'correctedUserRoles', 'federatedIssuers', 'managedIdentities'];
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

/** The version, the shapes, and `tables`: every export has them, so a file without them is no state and must not replace one. */
export function assertStateSections(state) {
  assertStateVersion(state);
  assertSectionShapes(state);
  if (state.tables == null)
    throw new DataError(
      'The file is no simulator state: it has no tables. Import a file that GET /_sim/api/state/export answered.',
    );
}
