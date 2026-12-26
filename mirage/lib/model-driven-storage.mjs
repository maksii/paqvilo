// Transactional storage for source-backed model-driven tables. The host supplies
// the export projection and its sparse-overlay conversion; this module never
// writes source files or recompiles a portal inside a database transaction.
import { isDeepStrictEqual } from 'node:util';
import { DataError } from './data-error.mjs';
import { copyPlainGraph } from './state-clone.mjs';
import { untrackedEntries } from './state-tracking.mjs';

const copy = copyPlainGraph;
// Platform-stamped columns a source export never carries (audit, ownership, row version, the owning organization of
// an organization-owned row) survive re-materialization from source.
const system = (name) =>
  name.startsWith('__sim') ||
  /^(?:createdon|createdby|createdonbehalfby|modifiedon|modifiedby|modifiedonbehalfby|versionnumber|ownerid|owninguser|owningteam|owningbusinessunit|organizationid)$/.test(
    name,
  );
const lookupIdentity = (field, value) => {
  if (!['lookup', 'owner', 'customer'].includes(String(field?.dataverseType ?? field?.type).toLowerCase()))
    return undefined;
  if (value == null) return null;
  const id = value?.id ?? value?.value ?? value;
  const target =
    value?.logical_name ??
    value?.logicalName ??
    value?.entity ??
    (field.targets?.length === 1 ? field.targets[0] : null);
  return { id: String(id).replace(/[{}]/g, '').toLowerCase(), target: target?.toLowerCase() ?? null };
};

// The organization create pipeline supplies a default status reason even for a thin portal export that declares only statecode.
const preservedColumns = (table) => (name) =>
  system(name) || (name === 'statuscode' && !Object.hasOwn(table.fields, name));

function materializedRows(state, entity, table, preserve) {
  const previous = new Map((state.tables[entity] ?? []).map((row) => [row[table.idColumn], row]));
  return table.rows.map((source) => materializeRow(state, table, preserve, previous, source));
}

function materializeRow(state, table, preserve, previous, source) {
  const before = previous.get(source[table.idColumn]);
  const row = {
    ...copy(source),
    ...Object.fromEntries(Object.entries(before ?? {}).filter(([name]) => preserve(name))),
  };
  for (const [name, field] of Object.entries(table.fields)) {
    if (!before || !Object.hasOwn(before, name) || !Object.hasOwn(row, name)) continue;
    const identity = lookupIdentity(field, row[name]);
    if (identity !== undefined && isDeepStrictEqual(identity, lookupIdentity(field, before[name])))
      row[name] = copy(before[name]);
  }
  if (
    before &&
    !isDeepStrictEqual(
      Object.fromEntries(Object.entries(before).filter(([name]) => !preserve(name))),
      Object.fromEntries(Object.entries(row).filter(([name]) => !preserve(name))),
    )
  ) {
    state.rowVersion = Math.max(state.rowVersion ?? 0, Number(before.__simVersion ?? 0)) + 1;
    row.__simVersion = state.rowVersion;
    if (before.versionnumber !== undefined) row.versionnumber = state.rowVersion;
  }
  return row;
}

/**
 * Whether this projection stored the column in a mapping, copies of a Solution's columns included: `projected` marks it, and
 * the next projection derives it again. Earlier versions stored columns without the mark that they had read back.
 */
export const isProjectedColumn = (field) =>
  field?.projected === true || (field?.sourceOriginVerified === false && !field.columnMetadata);
/** The columns of a mapping's fields that a data pack or the metadata API declares. */
export const declaredColumns = (fields) =>
  Object.fromEntries(Object.entries(fields ?? {}).filter(([, field]) => !isProjectedColumn(field)));

// The columns keep the order they have: the metadata version of the APIs is computed from it (metadata-version.mjs).
function materializedFields(previous, fields) {
  const next = declaredColumns(previous);
  for (const [name, field] of Object.entries(copy(fields))) next[name] ??= { ...field, projected: true };
  const kept = Object.keys(previous ?? {}).filter((name) => Object.hasOwn(next, name));
  return { ...Object.fromEntries(kept.map((name) => [name, next[name]])), ...next };
}

// The metadata names of a table whose schema name is not the capitalized logical one.
const metadataNames = (table, previous) =>
  table.schemaName ? { dataverseMetadata: { schemaName: table.schemaName, ...previous.dataverseMetadata } } : {};

/**
 * The mapping of a table that the site has and the runtime fills: one that a Solution or the user declares stays as it is.
 * A lookup that no relationship covers gets the platform's, also in a state of an earlier version.
 */
function declareTable(state, entity, table) {
  state.mappings[entity] ??= {
    logicalName: entity,
    entitySet: table.entitySet,
    idColumn: table.idColumn,
    nameColumn: table.nameColumn,
    ownership: table.ownership,
    ...metadataNames(table, {}),
    fields: copy(table.fields),
    relationships: {},
  };
  const mapping = state.mappings[entity];
  const covered = new Set(Object.values(mapping.relationships ?? {}).map((rel) => rel.from));
  const missing = Object.entries(table.relationships ?? {}).filter(([, rel]) => !covered.has(rel.from));
  if (missing.length) mapping.relationships = { ...mapping.relationships, ...copy(Object.fromEntries(missing)) };
}

// Component rows that the project supplies itself stay, as they do for the portal (site-tables.mjs). A reload of a Solution
// replaces the mapping, so the rows tell them from an earlier projection.
function holdsOwnRows(state, entity, table) {
  const rows = state.tables[entity] ?? [];
  if (!table.websiteColumn || !rows.length || state.mappings[entity]?.modelDrivenSource === true) return false;
  const projected = new Set(table.rows.map((row) => row[table.idColumn]));
  return !rows.some((row) => projected.has(row[table.idColumn]));
}

function materializeProjection(state, projections, entity, table) {
  if (table.definitionOnly) declareTable(state, entity, table);
  if (!table.projected || holdsOwnRows(state, entity, table)) return;
  const preserve = preservedColumns(table);
  const previousMapping = state.mappings[entity] ?? {};
  const relationships = { ...previousMapping.relationships };
  for (const field of Object.values(table.fields)) {
    if (field.targets?.length !== 1 || relationships[field.name]) continue;
    const target = projections[field.targets[0]] ?? state.mappings[field.targets[0]];
    if (target)
      relationships[field.name] = { entity: field.targets[0], from: field.name, to: target.idColumn, many: false };
  }
  state.mappings[entity] = {
    ...previousMapping,
    modelDrivenSource: true,
    ...(table.websiteColumn ? { siteComponents: true } : {}),
    logicalName: entity,
    entitySet: table.entitySet ?? previousMapping.entitySet ?? `${entity}s`,
    idColumn: table.idColumn,
    nameColumn: table.nameColumn,
    ownership: table.ownership ?? previousMapping.ownership ?? 'OrganizationOwned',
    ...(table.tableType ? { tableType: table.tableType } : {}),
    ...metadataNames(table, previousMapping),
    fields: materializedFields(previousMapping.fields, table.fields),
    relationships,
    columnDefaults: {
      ...previousMapping.columnDefaults,
      ...Object.fromEntries(
        Object.values(table.fields)
          .filter((field) => field.defaultValue !== undefined)
          .map((field) => [field.name, copy(field.defaultValue)]),
      ),
    },
  };
  state.tables[entity] = materializedRows(state, entity, table, preserve);
}

function materializeState(state, projections) {
  for (const [entity, mapping] of untrackedEntries(state.mappings)) {
    if (mapping.modelDrivenSource === true && !projections[entity]?.projected) {
      delete state.mappings[entity];
      delete state.tables[entity];
    }
  }
  for (const [entity, table] of Object.entries(projections)) materializeProjection(state, projections, entity, table);
}

export function createModelDrivenStorage({ store, tables, overlayOf }) {
  const owns = (entity) => store.state.mappings[entity]?.modelDrivenSource === true;
  const assertDelete = (table, row) => {
    if (table?.protectedIds?.includes(row[table.idColumn]))
      throw new DataError(
        'The active source website cannot be deleted from its running Mirage instance.',
        501,
        'NotImplemented',
      );
  };
  const stopDeleteGuard = store.addDeleteGuard((event) => {
    if (owns(event.entity)) assertDelete(tables()[event.entity], event.row);
  });
  const observe = (event) => {
    const table = tables()[event.entity];
    if (!table?.projected)
      throw new DataError('Source table projection is unavailable.', 409, 'SourceTableUnavailable');
    const id = event.row[table.idColumn];
    if (event.operation === 'delete') assertDelete(table, event.row);
    const sourceFields = (row) =>
      Object.fromEntries(
        Object.entries(row ?? {}).filter(([name]) => name === table.idColumn || (table.fields[name] && !system(name))),
      );
    store.state.simulator ??= {};
    const settings = (store.state.simulator.modelDriven ??= {});
    settings.records ??= {};
    // A component's kind is a value of its row, so the overlay names it.
    const deleted = event.operation === 'delete';
    const patch = overlayOf(table, sourceFields(event.row), sourceFields(deleted ? event.row : event.previous));
    const key = `${patch.kind ?? table.kind}/${id}`;
    settings.records[key] = deleted ? null : { ...settings.records[key], ...patch };
  };
  const unsubscribe = store.addMutationObserver(observe, { matches: (event) => owns(event.entity) });
  const materialize = (state = store.state) => {
    const projections = tables();
    materializeState(state, projections);
    store.rowIndexes = null;
    return state;
  };
  // The rows of tables whose columns are unchanged, inside the caller's transaction. A row whose source is unchanged
  // stays the same object, so only the rows a source edit reached are written.
  const materializeRows = (projections) => {
    const { state } = store;
    for (const [entity, table] of Object.entries(projections)) {
      if (holdsOwnRows(state, entity, table)) continue;
      const current = new Map((state.tables[entity] ?? []).map((row) => [row[table.idColumn], row]));
      const rows = materializedRows(state, entity, table, preservedColumns(table)).map((row) => {
        const before = current.get(row[table.idColumn]);
        return before && isDeepStrictEqual(before, row) ? before : row;
      });
      store.arrangeRows(entity, rows, (row) => row[table.idColumn]);
    }
  };
  return {
    owns,
    materialize,
    materializeRows,
    close: () => {
      stopDeleteGuard();
      unsubscribe();
    },
  };
}
