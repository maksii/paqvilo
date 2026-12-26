// Taking one startup dataset back out of a state, for `refreshDataset` (data-generation.mjs). The caller owns the
// snapshot and saves it only when the whole refresh succeeded.
import { guidKey } from './dataverse-values.mjs';
import { isDatasetPermission } from './dataset-permissions.mjs';
import { restoreConfiguredRules } from './permission-source.mjs';
import { roleKey, sliceRows } from './dataset-receipt.mjs';
import { configureContactRoles } from './site-tables.mjs';
import { batchRecordEdits, readRecordValues } from './record-tables.mjs';
import { cloneStateData } from './state-clone.mjs';
import { forgetDates } from './record-date-log.mjs';

const own = (value, key) => (value != null && Object.hasOwn(value, key) ? value[key] : undefined);

/** Remove the rows `drops(row)` accepts, in runs, so a paged table rewrites few pages. Returns how many went. */
function removeRows(table, drops) {
  const runs = [];
  let index = 0;
  for (const row of readRecordValues(table)) {
    if (drops(row)) {
      const last = runs.at(-1);
      if (last && last.start + last.count === index) last.count++;
      else runs.push({ start: index, count: 1 });
    }
    index++;
  }
  batchRecordEdits(table, () => {
    for (const { start, count } of runs.toReversed()) table.splice(start, count);
  });
  return runs.reduce((total, { count }) => total + count, 0);
}

// The rows to take back, by table. An older receipt names none: the IDs of the new version stand in for them, except
// when the dataset patches rows, because those IDs then belong to other data.
function ownedRows(state, receipt, { fragment, patches, idColumnOf, rowKey }) {
  const recorded = sliceRows(receipt);
  if (recorded || patches) return recorded ?? new Map();
  return new Map(
    Object.entries(fragment.tables ?? {}).map(([table, rows]) => {
      const column = idColumnOf(state, table);
      return [table, new Set(Array.from(readRecordValues(rows), (row) => rowKey(row[column])))];
    }),
  );
}

function retireRows(state, receipt, context) {
  const { fragment, idColumnOf, rowKey } = context;
  const counts = {};
  const dropped = new Map();
  for (const [table, keys] of ownedRows(state, receipt, context)) {
    const rows = own(state.tables, table);
    if (!rows) continue;
    const column = idColumnOf(state, table);
    const next = new Set(
      Array.from(readRecordValues(own(fragment.tables, table) ?? []), (row) => rowKey(own(row, column))),
    );
    // A dropped row that comes back for another row's sake keeps its place among the rows that `asOf` moves.
    forgetDates(state, table, (key) => next.has(key.split('\u0001')[0]) && keys.has(key.split('\u0001')[0]));
    counts[table] = removeRows(rows, (row) => {
      const key = rowKey(own(row, column));
      if (!keys.has(key)) return false;
      // Only a row that the new version no longer has can still be needed by other data.
      if (!next.has(key)) dropped.set(`${table}\n${key}`, { table, key, id: row[column], row: cloneStateData(row) });
      return true;
    });
  }
  return { counts, dropped };
}

const without = (map, id) => Object.fromEntries(Object.entries(map).filter(([key]) => key !== id));

function retireRules(state, receipt) {
  const ids = new Set(receipt?.pluginIds);
  const index = state.plugins.findIndex((rule) => ids.has(rule.id));
  if (index >= 0) state.plugins = state.plugins.filter((rule) => !ids.has(rule.id));
  if (Object.keys(state.pluginBatchUndo?.rules ?? {}).some((id) => ids.has(id))) delete state.pluginBatchUndo;
  return index;
}

function retirePermissions(state, id, added) {
  const ids = new Set(added.permissions);
  restoreConfiguredRules(state);
  state.permissions = state.permissions.filter((rule) =>
    isDatasetPermission(rule) ? rule.provenance.sliceId !== id : !ids.has(rule.id),
  );
  if (!state.datasetPermissions) return;
  const others = without(state.datasetPermissions, id);
  if (Object.keys(others).length) state.datasetPermissions = others;
  else delete state.datasetPermissions;
}

function retireRoles(state, added, portal) {
  const roles = new Set(added.contactRoles);
  if (!roles.size || !portal) return;
  configureContactRoles(
    portal,
    state,
    (state.simulator?.contactRoles ?? []).filter((entry) => !roles.has(roleKey(entry))),
  );
}

// Groups and contexts that a remaining persona or scenario names stay.
function retirePersonas(state, added) {
  const catalog = state.personaCatalog;
  if (!catalog) return;
  const remaining = (entries, ids, field = 'id') => entries?.filter((entry) => !ids?.includes(entry[field]));
  const personas = remaining(catalog.personas, added.personas, 'key');
  const scenarios = remaining(catalog.scenarios, added.scenarios);
  const entries = [...personas, ...(scenarios ?? [])];
  const used = (field, value) => entries.some((entry) => entry[field] === value);
  const groups = catalog.groups
    .filter(({ id }) => !added.groups?.includes(id) || used('group', id))
    .map((group) =>
      group.subgroups
        ? {
            ...group,
            subgroups: group.subgroups.filter(
              ({ id }) =>
                !added.subgroups?.includes(`${group.id}/${id}`) ||
                entries.some((entry) => entry.group === group.id && entry.subgroup === id),
            ),
          }
        : group,
    );
  const contexts = catalog.contexts?.filter(({ id }) => !added.contexts?.includes(id) || used('context', id));
  state.personaCatalog = {
    ...catalog,
    groups,
    personas,
    ...(contexts ? { contexts } : {}),
    ...(scenarios ? { scenarios } : {}),
  };
}

function retireReceipt(state, id, receipt) {
  const { provenance } = state;
  provenance.datasetSliceDetails = without(provenance.datasetSliceDetails ?? {}, id);
  provenance.datasetSlices = provenance.datasetSlices.filter((slice) => slice !== id);
  const pack = own(provenance.dataPacks, receipt?.packId);
  if (pack && JSON.stringify(pack) === JSON.stringify(receipt.provenance)) delete provenance.dataPacks[receipt.packId];
}

/** Take the slice `id` out of the state. `context` is `{ fragment, patches, portal, idColumnOf, rowKey }`. */
export function retireDataset(state, id, context) {
  const receipt = state.provenance.datasetSliceDetails?.[id];
  const added = receipt?.added ?? {};
  const { counts, dropped } = retireRows(state, receipt, context);
  const ruleIndex = retireRules(state, receipt);
  retirePermissions(state, id, added);
  retireRoles(state, added, context.portal);
  retirePersonas(state, added);
  retireReceipt(state, id, receipt);
  return {
    counts,
    dropped,
    ruleIndex,
    recorded: Boolean(receipt?.added),
    mappings: new Set(added.mappings),
    version: receipt?.version ?? receipt?.provenance?.version,
  };
}

// The dropped rows a value refers to: a lookup object names its table, a plain GUID column does not.
function referenced(value, byKey, rowKey) {
  if (value === null || value === undefined) return [];
  if (typeof value === 'object') {
    if (Array.isArray(value) || value.id === null || value.id === undefined) return [];
    const target = value.logical_name && String(value.logical_name).toLowerCase();
    return (byKey.get(rowKey(value.id)) ?? []).filter((entry) => !target || entry.table === target);
  }
  return typeof value === 'string' && guidKey(value) ? (byKey.get(guidKey(value)) ?? []) : [];
}

/**
 * Put back the dropped rows that other data still refers to, and what those refer to in turn, so a refresh leaves no
 * broken lookup. They stay in the slice's receipt: a later refresh tries again.
 */
export function restoreReferencedRows(state, id, dropped, { idColumnOf, rowKey }) {
  if (!dropped.size) return [];
  const byKey = new Map();
  for (const entry of dropped.values()) byKey.set(entry.key, [...(byKey.get(entry.key) ?? []), entry]);
  const kept = new Set();
  const visit = (row, idColumn) => {
    for (const [column, value] of Object.entries(row)) {
      if (column === idColumn) continue;
      for (const entry of referenced(value, byKey, rowKey)) kept.add(entry);
    }
  };
  for (const [table, rows] of Object.entries(state.tables))
    for (const row of readRecordValues(rows)) visit(row, idColumnOf(state, table));
  const { identity, contactRoles = [] } = state.simulator ?? {};
  visit({ identity: identity?.contactId ?? identity?.id });
  for (const { contactId } of contactRoles) visit({ contactId });
  const { rows } = state.provenance.datasetSliceDetails[id].added;
  // A Set also visits the entries added while it is read.
  for (const entry of kept) {
    visit(entry.row, idColumnOf(state, entry.table));
    state.tables[entry.table].push(entry.row);
    rows[entry.table] = [rows[entry.table], entry.key].filter(Boolean).join('\n');
  }
  return [...kept].map(({ table, id: rowId }) => ({ table, id: rowId }));
}

/**
 * Put the slice's rules back where its earlier rules were (`index`), because rules run in list order. When none was
 * left, they go before the rules of the slices applied after it.
 */
export function restoreRulePosition(state, id, index) {
  const { datasetSliceDetails: details, datasetSlices: order } = state.provenance;
  const ids = new Set(details[id].pluginIds);
  if (!ids.size) return;
  const rules = state.plugins.filter((rule) => ids.has(rule.id));
  const others = state.plugins.filter((rule) => !ids.has(rule.id));
  const later = new Set(order.slice(order.indexOf(id) + 1).flatMap((slice) => details[slice]?.pluginIds ?? []));
  const before = index < 0 ? others.findIndex((rule) => later.has(rule.id)) : index;
  const at = before < 0 ? others.length : before;
  state.plugins = [...others.slice(0, at), ...rules, ...others.slice(at)];
}
