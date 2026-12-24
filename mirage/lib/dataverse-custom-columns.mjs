import { isDeepStrictEqual } from 'node:util';
import { applyStateDefaults } from './column-options.mjs';
import { standardTableDef } from './dataverse-standard.mjs';
import { copyPlainGraph } from './state-clone.mjs';
import { untrackedEntries } from './state-tracking.mjs';

export const isApiTable = (mapping) => mapping?.dataverseMetadata?.createdByMetadataApi === true;
const factsOf = (state, logical) => {
  state.dataverse ??= {};
  state.dataverse.tableFacts ??= {};
  state.dataverse.tableFacts[logical] ??= {};
  return state.dataverse.tableFacts[logical];
};

/**
 * Keeps what the metadata API stamped on its columns of a table that a source or the platform defines (creation and change
 * time, version): that mapping is replaced with every import. A table the API created keeps its own mapping.
 */
export function keepColumnFacts(state, logical) {
  const mapping = state.mappings?.[logical];
  if (!mapping || isApiTable(mapping)) return;
  const columns = state.dataverse?.customColumns?.[logical] ?? {};
  const known = { ...state.dataverse?.tableFacts?.[logical]?.attributes, ...mapping.dataverseMetadata?.attributes };
  const kept = Object.entries(known).filter(([name]) => Object.hasOwn(columns, name));
  if (kept.length) factsOf(state, logical).attributes = structuredClone(Object.fromEntries(kept));
  else if (state.dataverse?.tableFacts?.[logical]) {
    delete state.dataverse.tableFacts[logical].attributes;
    if (!Object.keys(state.dataverse.tableFacts[logical]).length) delete state.dataverse.tableFacts[logical];
  }
}

// How many numbers a created column takes: a file column two (its name column first), an image column five, the column
// itself the last (live cov10-operations 1797693612364 r10-column-put-full-retrieved-definition).
const COLUMN_WIDTHS = { file: 2, image: 5 };
export const columnNumberAfter = (last, dataverseType) => last + (COLUMN_WIDTHS[dataverseType] ?? 1);

// The columns added to a standard table are numbered from 10001 up, each with the highest number ever given plus one: a
// deleted column's number or name brings no number back (recorded 2026-12-24 on account and contact, three runs). Assumed:
// the columns of a solution are numbered in the order it lists them.
const FIRST_ADDED_COLUMN = 10_001;
const ADDED_COLUMN = /^[a-z0-9]+_/;

/** Gives a column added to a standard table the next number, unless it has one. A number is never given twice. */
export function numberAddedColumn(state, logical, name, dataverseType) {
  const mapping = state.mappings?.[logical];
  const table = standardTableDef(logical);
  if (!mapping || !table || isApiTable(mapping) || !ADDED_COLUMN.test(name) || Object.hasOwn(table.attributes, name))
    return;
  const facts = factsOf(state, logical);
  if (!Object.hasOwn(facts.columnNumbers ?? {}, name)) addNumber(facts, mapping, name, dataverseType);
  showNumber(mapping, name, facts.columnNumbers[name]);
}

function showNumber(mapping, name, ColumnNumber) {
  const { attributes, ...metadata } = mapping.dataverseMetadata ?? {};
  mapping.dataverseMetadata = {
    ...metadata,
    attributes: { ...attributes, [name]: { ...attributes?.[name], ColumnNumber } },
  };
}

function addNumber(facts, mapping, name, dataverseType) {
  // The mapping of a state can hold the numbers of its organization (dataverseMetadata.attributes).
  const stated = mapping.dataverseMetadata?.attributes ?? {};
  const last = Math.max(
    facts.lastColumnNumber ?? FIRST_ADDED_COLUMN - 1,
    ...Object.values(stated).map((column) => column.ColumnNumber ?? 0),
  );
  const number = stated[name]?.ColumnNumber ?? columnNumberAfter(last, dataverseType);
  facts.columnNumbers = { ...facts.columnNumbers, [name]: number };
  facts.lastColumnNumber = Math.max(last, number);
  // A column that the metadata API made before columns had numbers.
  if (facts.attributes?.[name]) facts.attributes[name].ColumnNumber = number;
}

/** Numbers the columns that the Solutions (`schema`) and the metadata API added to standard tables. */
export function numberAddedColumns(state, schema) {
  for (const [logical, table] of Object.entries(schema?.tables ?? {}))
    for (const { name, type } of Object.values(table.attributes ?? {})) numberAddedColumn(state, logical, name, type);
  for (const [logical, columns] of Object.entries(state.dataverse?.customColumns ?? {}))
    for (const [name, field] of Object.entries(columns))
      // The name column of a file column has the number before it.
      if (columns[name.replace(/_name$/, '')]?.dataverseType !== 'file' || !name.endsWith('_name'))
        numberAddedColumn(state, logical, name, field.dataverseType);
}

/** Puts the labels of one property that a PUT gives such a table in place of the ones an earlier write gave it. */
export function replaceTableLabels(state, logical, property, labels) {
  const facts = factsOf(state, logical);
  const mapping = state.mappings[logical];
  const metadata = mapping.dataverseMetadata ?? {};
  const shown = { ...metadata.labels?.[property] };
  for (const language of Object.keys(facts.labels?.[property] ?? {})) delete shown[language];
  facts.labels = { ...facts.labels, [property]: labels };
  mapping.dataverseMetadata = { ...metadata, labels: { ...metadata.labels, [property]: { ...shown, ...labels } } };
}

/** Keeps a label the API gave such a table, for the same reason. */
export function keepTableLabel(state, logical, property, labels) {
  if (isApiTable(state.mappings?.[logical])) return;
  const facts = factsOf(state, logical);
  facts.labels = { ...facts.labels, [property]: { ...facts.labels?.[property], ...labels } };
}

/**
 * Keeps what DeactivateEntityKey and ReactivateEntityKey wrote on an alternate key of such a table (deactivated, index
 * job), with the columns of the key: the key itself comes from the source again with every import.
 */
export function keepKeyFacts(state, logical, { name, attributes, deactivated, asyncJob }) {
  if (isApiTable(state.mappings?.[logical])) return;
  const facts = factsOf(state, logical);
  facts.keys = {
    ...facts.keys,
    [name]: { attributes: [...attributes], ...(deactivated && { deactivated }), ...(asyncJob && { asyncJob }) },
  };
}

/** The same for every deactivated key of a state whose earlier version kept this on the mapping only. */
export function keepDeactivatedKeys(state) {
  for (const [logical, mapping] of untrackedEntries(state.mappings ?? {}))
    for (const key of mapping?.alternateKeys ?? []) if (key.deactivated) keepKeyFacts(state, logical, key);
}

// A key the source no longer has, or has with other columns, is another key: what was kept for it goes.
function applyKeyFacts(facts, mapping) {
  for (const [name, { attributes, deactivated, asyncJob }] of Object.entries(facts.keys ?? {})) {
    const key = mapping.alternateKeys?.find((entry) => entry.name === name);
    if (!isDeepStrictEqual(key?.attributes, attributes)) {
      const { [name]: _gone, ...keys } = facts.keys; // NOSONAR: the omitted member
      facts.keys = keys;
      continue;
    }
    if (deactivated && key.indexStatus === undefined) Object.assign(key, { indexStatus: 'Failed', deactivated });
    if (asyncJob) key.asyncJob ??= asyncJob;
  }
}

// A Yes/No column's default reaches the rows created without it (live cov8-operations 1797663719365
// r8-column-put-managed-flags-and-default.row: true after the PUT set DefaultValue true).
export function syncBooleanDefault(mapping, name, field) {
  if (field.dataverseType !== 'bit') return;
  mapping.recordDefaults = { ...mapping.recordDefaults, [name]: field.columnMetadata?.appDefaultValue === '1' };
}

function applyTableFacts(state) {
  for (const [logical, facts] of Object.entries(state.dataverse?.tableFacts ?? {})) {
    const mapping = state.mappings?.[logical];
    if (!mapping) continue;
    applyKeyFacts(facts, mapping);
    const { attributes, labels, columnNumbers = {} } = facts;
    for (const [name, number] of Object.entries(columnNumbers)) showNumber(mapping, name, number);
    if (!(attributes || labels)) continue;
    const metadata = { ...mapping.dataverseMetadata };
    if (attributes) metadata.attributes = { ...metadata.attributes, ...structuredClone(attributes) };
    if (labels) {
      metadata.labels = { ...metadata.labels };
      for (const [property, texts] of Object.entries(labels))
        metadata.labels[property] = { ...metadata.labels[property], ...texts };
    }
    mapping.dataverseMetadata = metadata;
  }
}

/** API-authored column definitions remain authoritative above reloaded source
 * defaults. This pure state projection is shared by source composition and
 * metadata writes, without importing the organization or HTTP host. The option
 * lists edited on Solution and standard columns come back with them, and so do
 * the facts and labels the API gave to such a table and its keys. */
export function applyCustomColumns(state) {
  for (const [logical, bucket] of Object.entries(state.dataverse?.customColumns ?? {})) {
    const mapping = state.mappings?.[logical];
    if (!mapping) continue;
    mapping.fields ??= {};
    const created = state.dataverse.tableFacts?.[logical]?.attributes ?? {};
    for (const [name, field] of Object.entries(bucket)) {
      mapping.fields[name] = structuredClone(field);
      // An imported column whose solution states no default has none (finishColumn, dataverse-metadata-tables.mjs).
      if (field.columnMetadata?.appDefaultValue !== undefined || Object.hasOwn(created, name))
        syncBooleanDefault(mapping, name, field);
    }
  }
  for (const [logical, edits] of Object.entries(state.dataverse?.editedOptions ?? {})) {
    const mapping = state.mappings?.[logical];
    if (!mapping) continue;
    mapping.editedOptions = structuredClone(edits);
    if (edits.statecode) applyStateDefaults(mapping, edits.statecode.states);
  }
  applyTableFacts(state);
  return state;
}

/**
 * The relationships of source and platform tables that the metadata API created. The API creates one only with a table of
 * its own: the referencing table or the intersect table. That table keeps its side; the other side has to be carried over
 * when its mapping is replaced.
 */
export function apiRelationships(mappings = {}) {
  const entries = untrackedEntries(mappings);
  const created = new Set(entries.filter(([, mapping]) => isApiTable(mapping)).map(([logical]) => logical));
  if (!created.size) return [];
  return entries
    .filter(([logical]) => !created.has(logical))
    .flatMap(([logical, mapping]) =>
      Object.entries(mapping?.relationships ?? {})
        .filter(([, rel]) => created.has(rel.intersect?.entity ?? rel.entity))
        .map(([navigation, rel]) => ({ logical, navigation, rel })),
    );
}

/** Adds the relationships of apiRelationships that a replaced mapping lacks. One that a source now defines wins. */
export function restoreApiRelationships(mappings, relationships) {
  const defined = ({ logical, navigation, rel }) =>
    Object.entries(mappings[logical].relationships ?? {}).some(
      ([name, other]) =>
        name === navigation || (rel.schemaName && other.schemaName?.toLowerCase() === rel.schemaName.toLowerCase()),
    );
  const missing = relationships.filter(
    (entry) =>
      mappings[entry.logical] &&
      isApiTable(mappings[entry.rel.intersect?.entity ?? entry.rel.entity]) &&
      !defined(entry),
  );
  for (const { logical, navigation, rel } of missing) {
    const mapping = mappings[logical];
    mapping.relationships = { ...mapping.relationships, [navigation]: copyPlainGraph(rel) };
  }
}
