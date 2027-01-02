import { createHash } from 'node:crypto';
import { copyStateGraph } from './state-clone.mjs';
import { keepDerivedAuthorization } from './organization-presets.mjs';
import { jsonChunks } from './state-stream.mjs';

// Parts that belong to the solutions and their rows. A reset removes the rows. It seeds the ones of the sources again, which it
// would not do for a solution that is known already (its row then counts as deleted by the user) or for a row that an import
// holds. The definitions and files of an import that is gone would come back with the uninstall of a later one.
const SOLUTION_ROW_NOTES = new Set([
  'sourceSolutions',
  'solutionComponents',
  'unpublishedComponents',
  'managedLayers',
  'solutionPayloads',
  'solutionAssets',
  'componentOrigin',
  'holdingSolutions',
]);
// Application users are created by the administration API and the Organization Web API, not by the settings.
const USER_TABLES = new Set(['systemuser', 'systemuserroles']);
// The rows that enhanced authorization derived (keepDerivedAuthorization).
const DERIVED_TABLES = ['role', 'roleprivileges', 'recordfilter', 'powerpagesusermapping'];
// A reset numbers the versions from the start, as a new start does: a row that stays takes one of them, or the new rows would
// count on from its version.
const unversioned = (tables, names) =>
  Object.fromEntries(
    [...names]
      .filter((name) => tables?.[name])
      .map((name) => [name, tables[name].map(({ versionnumber: _version, ...row }) => row)]),
  );
// Parts of `dataverse` that describe ordinary rows, which a reset replaces. They go with the rows.
const ROW_DETAILS = new Set(['files', 'auditDetails', 'exportJobs', 'sharedLinks']);

// The derived security roles stay with the users that hold them (keepDerivedAuthorization). A mark without a signature makes
// the next request of a visitor derive the role again, from the table permissions of the reset state.
const unsignedRoles = ({ roles = {}, ...rest }) => ({
  ...rest,
  roles: Object.fromEntries(
    Object.entries(roles).map(([id, mark]) => [id, { derived: null, applied: null, filters: mark?.filters ?? [] }]),
  ),
});

/**
 * What a reset carries over from the running `state`, as the sections of a state: the saved scenarios, the Dataverse
 * registrations, and the users with their role links. The rest of a reset state comes from the sources, the startup
 * preset and the datasets. This is the one list: the reset copies it, and starts again when it changed meanwhile.
 */
function carriedSections(state) {
  const sections = {};
  const scenarios = state.simulator?.scenarios;
  if (Array.isArray(scenarios)) sections.simulator = { scenarios };
  if (!state.dataverse) return sections;
  sections.dataverse = Object.fromEntries(
    Object.entries(state.dataverse).filter(([name]) => !SOLUTION_ROW_NOTES.has(name) && !ROW_DETAILS.has(name)),
  );
  // The pictures of the users stay with the users.
  const files = Object.entries(state.dataverse.files ?? {}).filter(([, file]) => USER_TABLES.has(file?.entity));
  if (files.length) sections.dataverse.files = Object.fromEntries(files);
  if (sections.dataverse.portalAuthorization)
    sections.dataverse.portalAuthorization = unsignedRoles(sections.dataverse.portalAuthorization);
  // Without its mapping a preset does not know the table as the organization's, and drops the rows.
  sections.mappings = {};
  for (const table of USER_TABLES) if (state.mappings?.[table]) sections.mappings[table] = state.mappings[table];
  sections.tables = unversioned(state.tables, USER_TABLES);
  return sections;
}

// The registrations replace those of the new state, which keeps the details of its own rows.
function withRegistrations(own, carried) {
  const details = Object.fromEntries(Object.entries(own ?? {}).filter(([name]) => ROW_DETAILS.has(name)));
  return { ...details, ...carried, ...(carried.files && { files: { ...details.files, ...carried.files } }) };
}

/** Adds a copy of what a reset carries over from `state` to `next`. */
export function carryOver(state, next) {
  for (const [section, value] of Object.entries(copyStateGraph(carriedSections(state))))
    next[section] = section === 'dataverse' ? withRegistrations(next.dataverse, value) : { ...next[section], ...value };
  if (next.tables && state.dataverse?.portalAuthorization)
    keepDerivedAuthorization({ ...state, tables: unversioned(state.tables, DERIVED_TABLES) }, next);
}

/** A digest of what a reset carries over. */
export function carryOverDigest(state) {
  const hash = createHash('sha256');
  for (const chunk of jsonChunks(carriedSections(state))) hash.update(chunk);
  return hash.digest('hex');
}
