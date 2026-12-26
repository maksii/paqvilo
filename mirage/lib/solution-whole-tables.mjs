// A table that a Solution holds with all its parts (a solutioncomponent row of type 1 with rootcomponentbehavior 0) stands for
// its columns, views and forms: they have no rows of their own beside it (recorded 2026-12-24, two runs). Relationships and
// keys keep their rows; what Dataverse does with them is not recorded.
import { metadataComponentId } from './metadata-component-id.mjs';
import { FORM_TYPE, SOLUTION_COMPONENT_TYPE, VIEW_TYPE } from './solution-component-types.mjs';

const lower = (value) => String(value ?? '').toLowerCase();
const PART_TYPES = new Set([SOLUTION_COMPONENT_TYPE.attribute, VIEW_TYPE, FORM_TYPE]);
const rowsOf = (state) => state.tables?.solutioncomponent ?? [];
const tableIdOf = (state, organizationId, logical) =>
  lower(metadataComponentId(organizationId, 'entity', logical, null, state.mappings));

/** Whether a solutioncomponent row is a table with all its parts. */
export const isWholeTable = (row) => row.componenttype === SOLUTION_COMPONENT_TYPE.entity && !row.rootcomponentbehavior;

/** The table of a view, or of a form that is no dashboard, by the id of its row. */
export function tableOfRow(state, type, id) {
  const [table, idColumn, column] =
    type === VIEW_TYPE
      ? ['savedquery', 'savedqueryid', 'returnedtypecode']
      : ['systemform', 'formid', 'objecttypecode'];
  return lower(state.tables?.[table]?.find((row) => lower(row[idColumn]) === lower(id))?.[column]);
}

/** The row of the whole table in the solution that stands for a column (logical: its table), a view or a form (id: its row). */
export function wholeTableOf(state, organizationId, solutionId, { type, logical, id }) {
  if (!PART_TYPES.has(type)) return undefined;
  const table = type === SOLUTION_COMPONENT_TYPE.attribute ? lower(logical) : tableOfRow(state, type, id);
  if (!table || !Object.hasOwn(state.mappings ?? {}, table)) return undefined;
  const tableId = tableIdOf(state, organizationId, table);
  return rowsOf(state).find(
    (row) => isWholeTable(row) && lower(row.objectid) === tableId && lower(row.solutionid) === lower(solutionId),
  );
}

function partIds(state, organizationId, logical) {
  const mapping = state.mappings[logical];
  const idsOf = (table, idColumn, column) =>
    (state.tables?.[table] ?? []).filter((row) => lower(row[column]) === logical).map((row) => lower(row[idColumn]));
  return new Set([
    ...[mapping.idColumn, ...Object.keys(mapping.fields ?? {})].map((name) =>
      lower(metadataComponentId(organizationId, 'attribute', logical, lower(name), state.mappings)),
    ),
    ...idsOf('savedquery', 'savedqueryid', 'returnedtypecode'),
    ...idsOf('systemform', 'formid', 'objecttypecode'),
  ]);
}

/** Removes the rows of the parts beside each whole table of the solution. */
export function dropWholeTableParts(state, organizationId, solutionId) {
  const rows = rowsOf(state);
  const ofSolution = (row) => lower(row.solutionid) === lower(solutionId);
  const parts = rows.filter((row) => PART_TYPES.has(row.componenttype) && ofSolution(row));
  if (!parts.length) return;
  const whole = rows.filter((row) => isWholeTable(row) && ofSolution(row));
  if (!whole.length) return;
  const tables = new Map(
    Object.keys(state.mappings ?? {}).map((logical) => [tableIdOf(state, organizationId, logical), logical]),
  );
  const gone = new Set();
  for (const { objectid } of whole) {
    const logical = tables.get(lower(objectid));
    if (logical) for (const id of partIds(state, organizationId, logical)) gone.add(id);
  }
  for (let at = rows.length - 1; at >= 0; at -= 1) {
    const row = rows[at];
    if (ofSolution(row) && PART_TYPES.has(row.componenttype) && gone.has(lower(row.objectid))) rows.splice(at, 1);
  }
}
