// Table and relationship writes share schema validation, column removal and the metadata change log.
// Deleting a component also removes its membership from every solution in the same transaction.
import { DataError } from './data-error.mjs';
import { keepColumnFacts } from './dataverse-custom-columns.mjs';
import { metadataComponentId } from './dataverse-metadata.mjs';
import { SOLUTION_COMPONENT_TYPE } from './solution-component-types.mjs';

// Assumed: a customization prefix of 2 to 8 letters, then an underscore and a name (the quote and space forms are refused).
export const SCHEMA_NAME = /^[A-Za-z][A-Za-z0-9]{1,7}_\w+$/;

export const schemaNameError = (name, type) =>
  new DataError(
    `The schema name ${name} for type ${type} is invalid or missing.Custom attribute, entity, entitykey, option set and relationship names must start with a valid customization prefix.The prefix for a solution component should match the prefix that is specified for the publisher of the solution.`,
    400,
    'InvalidRequest',
    { innerCode: '0x80044366' },
  );
// Live cov-operations-defs def-post-column-duplicate.
export const attributeExists = (name, table) =>
  new DataError(
    `An attribute with the specified name ${name} already exists for entity ${table}.`,
    400,
    'InvalidRequest',
    { innerCode: '0x80047013' },
  );

const lower = (value) => String(value ?? '').toLowerCase();
/** The solution component id (MetadataId) of a metadata component entry { kind, logical, name } in an organization. */
export const componentObjectId = (entry, organizationId, mappings = null) =>
  metadataComponentId(
    organizationId,
    entry.kind,
    lower(entry.logical),
    entry.name == null ? null : lower(entry.name),
    mappings,
  );

// Appends one entry to state.dataverse.metadataLog, the change log the metadata reader consumes. Call it inside the
// write's transaction, so a failed write logs nothing. logical is the table (or the option set name for a global set).
export function logMetadataChange(api, op, kind, logical, name = null) {
  const state = api.store.state;
  let dataverse = state.dataverse;
  if (dataverse == null) {
    dataverse = {};
    state.dataverse = dataverse;
  }
  let log = dataverse.metadataLog;
  if (log == null) {
    log = [];
    dataverse.metadataLog = log;
  }
  const at = new Date(api.clock?.() ?? Date.now()).toISOString();
  log.push({ seq: (log.at(-1)?.seq ?? 0) + 1, at, op, kind, logical, name });
  if (op === 'delete') leaveSolutions(api, [{ kind, logical, name }]);
}

// Deleted components leave the solutions they were in.
export function leaveSolutions(api, entries) {
  const { tables, dataverse } = api.store.state;
  const gone = new Set(
    entries.map((entry) => componentObjectId(entry, api.settings.organizationId, api.store.state.mappings)),
  );
  const members = dataverse?.solutionComponents ?? {};
  for (const [solution, list] of Object.entries(members))
    members[solution] = list.filter(
      (item) =>
        SOLUTION_COMPONENT_TYPE[item.kind] === undefined ||
        !gone.has(componentObjectId(item, api.settings.organizationId, api.store.state.mappings)),
    );
  const rows = tables?.solutioncomponent ?? [];
  for (let at = rows.length - 1; at >= 0; at -= 1) if (gone.has(lower(rows[at].objectid))) rows.splice(at, 1);
}

// API-created columns: state.dataverse.customColumns[table][column] is the source of truth, mapping.fields is its copy.
export const customBucket = (state, logical) => (((state.dataverse ??= {}).customColumns ??= {})[logical] ??= {}); // NOSONAR: preserve proxy access and assignment order

// Removes a column (and a file column's _name companion), its bucket entries and row values, with no guard. An alternate key
// that names the column goes with it. The caller has checked the column may go.
export function dropColumn(api, logical, name) {
  const mapping = api.store.state.mappings[logical];
  const facts = mapping.fields?.[name]?.columnMetadata ?? {};
  const bucket = customBucket(api.store.state, logical);
  const removed = [name, ...(facts.type === 'file' ? [`${name}_name`] : [])];
  if (mapping.alternateKeys) mapping.alternateKeys = mapping.alternateKeys.filter((k) => !k.attributes.includes(name));
  if (mapping.recordDefaults && Object.hasOwn(mapping.recordDefaults, name)) {
    mapping.recordDefaults = { ...mapping.recordDefaults };
    delete mapping.recordDefaults[name];
  }
  for (const column of removed) {
    delete mapping.fields[column];
    delete bucket[column];
    for (const row of api.store.state.tables?.[logical] ?? []) delete row[column];
  }
  delete mapping.dataverseMetadata?.attributes?.[name];
  delete api.store.state.dataverse?.tableFacts?.[logical]?.columnNumbers?.[name];
  keepColumnFacts(api.store.state, logical);
  logMetadataChange(api, 'delete', 'attribute', logical, name);
}
