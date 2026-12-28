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
const USER_TABLES = ['systemuser', 'systemuserroles'];
// Parts of `dataverse` that describe ordinary rows, which a reset replaces. A write of such a row changes them.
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
    Object.entries(state.dataverse).filter(([name]) => !SOLUTION_ROW_NOTES.has(name)),
  );
  if (sections.dataverse.portalAuthorization)
    sections.dataverse.portalAuthorization = unsignedRoles(sections.dataverse.portalAuthorization);
  // Without its mapping a preset does not know the table as the organization's, and drops the rows.
  for (const section of ['mappings', 'tables']) {
    sections[section] = {};
    for (const table of USER_TABLES) if (state[section]?.[table]) sections[section][table] = state[section][table];
  }
  return sections;
}

/** Adds a copy of what a reset carries over from `state` to `next`. */
export function carryOver(state, next) {
  for (const [section, value] of Object.entries(copyStateGraph(carriedSections(state))))
    next[section] = section === 'dataverse' ? value : { ...next[section], ...value };
  if (next.tables) keepDerivedAuthorization(state, next);
}

/** A digest of what a reset carries over, without the details of ordinary rows. */
export function carryOverDigest(state) {
  const { dataverse, ...sections } = carriedSections(state);
  const registrations = Object.entries(dataverse ?? {}).filter(([name]) => !ROW_DETAILS.has(name));
  const hash = createHash('sha256');
  for (const chunk of jsonChunks({ ...sections, dataverse: Object.fromEntries(registrations) })) hash.update(chunk);
  return hash.digest('hex');
}
