// Source metadata rows share the Dataverse record pipeline. Source files remain
// immutable: local writes are sparse, persisted deltas over a source snapshot. A changed column counts until the source
// changes it: `from` of a delta is what the source said of its columns.
import { isDeepStrictEqual, types } from 'node:util';
import { standardTableDef } from './dataverse-standard.mjs';
import { ensureSolutionComponentMapping, withSolutionAppMembers } from './dataverse-solution-components.mjs';
import { dropUnpublished } from './dataverse-unpublished.mjs';
import { copyPlainGraph } from './state-clone.mjs';
import { sourceContents } from './dataverse-web-resource-content.mjs';
import { notedRow, processKey, togetherWith } from './kept-source-columns.mjs';

const lower = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
const copy = copyPlainGraph;
const own = (object, key) => Object.hasOwn(object, key);
const system = (name) =>
  name.startsWith('__sim') ||
  /^(?:createdon|createdby|createdonbehalfby|modifiedon|modifiedby|modifiedonbehalfby|versionnumber)$/.test(name);
const keyOf = (table, id) => `${table}/${lower(id)}`;
const idOf = (table) => (table === 'systemform' ? 'formid' : `${table}id`);
const WORKFLOW = 'workflow';
// Only a Solution decides it: a row of an earlier version, which has no such column, was not changed by a person.
const MANAGED = 'ismanaged';
const settingsOf = (state) => {
  const settings = ((state.dataverse ??= {}).sourceSolutionComponents ??= { version: 1, baseline: {}, overlays: {} }); // NOSONAR: preserve proxy access and assignment order
  settings.baseline ??= {};
  settings.overlays ??= {};
  return settings;
};
function deltaOf(source, row, idColumn) {
  const values = {},
    unset = [];
  for (const name of new Set([...Object.keys(source ?? {}), ...Object.keys(row ?? {})])) {
    if (name === idColumn || name === MANAGED || system(name) || isDeepStrictEqual(source?.[name], row?.[name]))
      continue;
    if (!own(row, name)) unset.push(name);
    else values[name] = copy(row[name]);
  }
  return { values, unset };
}
const columnsOf = (delta) => [...Object.keys(delta?.values ?? {}), ...(delta?.unset ?? [])];
/** The delta with what `source` says of its columns now; `content` is the file of a web resource, which its row leaves out. */
function withSource({ values, unset }, source, content) {
  const columns = new Set(columnsOf({ values, unset }).flatMap((column) => togetherWith(column)));
  if (!columns.size) return { values, unset };
  const said = { ...source, content: source?.content ?? content };
  return { values, unset, from: notedRow(Object.fromEntries([...columns].map((name) => [name, said[name]]))) };
}
/** The delta without the columns that `source` changed since. One of an earlier version holds nothing to compare with. */
function followingSource(delta, source, content) {
  if (!columnsOf(delta).length) return delta;
  const next = withSource(delta, source, content);
  if (!delta.from) return next;
  // A web resource whose file cannot be read now says nothing.
  if (own(delta.from, 'content') && !own(next.from, 'content')) next.from.content = delta.from.content;
  const stays = (name) => togetherWith(name).every((column) => delta.from[column] === next.from[column]);
  if (columnsOf(delta).every(stays)) return delta;
  const values = Object.fromEntries(Object.entries(delta.values).filter(([name]) => stays(name)));
  return withSource({ values, unset: delta.unset.filter(stays) }, source, content);
}
const applyDelta = (source, delta) => {
  if (delta === null) return null;
  const row = { ...copy(source), ...copy(delta?.values ?? {}) };
  for (const name of delta?.unset ?? []) delete row[name];
  return row;
};

export function createSourceSolutionComponentStorage({ store, components, entityId, layers = () => [] }) {
  // Workflow rows have one writer, dataverse-workflows.mjs (exported activation state and activation rows): materializing the
  // Draft source shape here would revert them on every state replacement. Workflow components still count for app membership.
  const selectedOf = (state) =>
    new Map(
      withSolutionAppMembers(components() ?? [], state, entityId)
        .filter((component) => component.logical !== WORKFLOW)
        .map((component) => [keyOf(component.logical, component.id), component]),
    );
  // The baseline records which keys came from source. Their source rows are derived again from the accepted
  // source, never persisted: every row write copies and compares each state section, so source XML kept there
  // made a single write proportional to the size of the whole solution.
  const sourceComponents = new WeakMap();
  const sourceComponentsOf = (state) => {
    const baseline = settingsOf(state).baseline;
    if (!sourceComponents.has(baseline)) sourceComponents.set(baseline, selectedOf(state));
    return sourceComponents.get(baseline);
  };
  // The files of the web resources, of [source, delta] pairs, whose content a person changed.
  const changedContents = (pairs) => {
    const rows = pairs.filter(([source, delta]) => source?.webresourceid && own(delta?.values ?? {}, 'content'));
    return rows.length
      ? sourceContents(
          layers(),
          rows.map(([source]) => source),
        )
      : new Map();
  };
  // A process has another writer (selectedOf); only its deletion is noted here, beside the one of a form or a view.
  const isDeletedNow = ({ entity, operation, row }) =>
    entity === WORKFLOW &&
    operation === 'delete' &&
    Boolean(store.state.dataverse?.sourceSeeded?.workflow?.includes(lower(row.workflowid)));
  const observe = (event) => {
    const settings = settingsOf(store.state),
      idColumn = idOf(event.entity),
      key = keyOf(event.entity, event.row[idColumn]);
    if (event.entity === WORKFLOW) {
      settings.overlays[processKey(event.row.workflowid)] = null;
      return;
    }
    const before = settings.baseline[key];
    if (!before) return;
    if (store.state.dataverse?.solutionPayloads?.[lower(event.row[idColumn])]?.layers.some((layer) => layer.active))
      return;
    const component = before.row ? null : sourceComponentsOf(store.state).get(key);
    const source = before.row ?? (component && { ...component.row, [idColumn]: lower(component.id) });
    if (event.operation === 'delete') {
      settings.overlays[key] = null;
      return;
    }
    const delta = deltaOf(source, event.row, idColumn),
      // What the file said when its content was changed first: the source may have changed since, unread.
      content =
        settings.overlays[key]?.from?.content ?? changedContents([[source, delta]]).get(lower(source?.webresourceid));
    settings.overlays[key] = withSource(delta, source, content);
  };
  const unsubscribe = store.addMutationObserver(observe, {
    matches: (event) =>
      isDeletedNow(event) ||
      Boolean(
        store.state.dataverse?.sourceSolutionComponents?.baseline?.[keyOf(event.entity, event.row[idOf(event.entity)])],
      ),
  });

  const removeStaleComponents = (state, previous, selected) => {
    const staleByTable = new Map();
    for (const [key, before] of Object.entries(previous)) {
      if (selected.has(key) || before.component.logical === WORKFLOW) continue;
      // An explicitly imported solution layer can still own the same record.
      if (state.dataverse.solutionPayloads?.[lower(before.component.id)]?.layers.length) continue;
      const table = before.component.logical;
      if (!staleByTable.has(table)) staleByTable.set(table, new Set());
      staleByTable.get(table).add(lower(before.component.id));
      dropUnpublished(state, table, before.component.id);
    }
    for (const [table, stale] of staleByTable) {
      const idColumn = idOf(table);
      state.tables[table] = (state.tables[table] ?? []).filter((row) => !stale.has(lower(row[idColumn])));
    }
  };

  const copySystemProperties = (row, current) => {
    for (const [name, value] of Object.entries(current)) if (system(name)) row[name] = copy(value);
  };

  const restoreEqualRowStrings = (row, current) => {
    if (!types.isProxy(current))
      for (const [name, value] of Object.entries(row)) {
        const descriptor = Object.getOwnPropertyDescriptor(current, name);
        if (typeof value === 'string' && descriptor?.writable && descriptor.value === value) current[name] = value;
      }
  };

  const updateReconciledRow = (state, row, current) => {
    // A row of an earlier version only gets its column: that is no new version of it.
    const isMarked = row && current && own(row, MANAGED) && !own(current, MANAGED);
    if (isMarked && isDeepStrictEqual(row, { ...current, [MANAGED]: row[MANAGED] })) return row;
    if (row && current && !isDeepStrictEqual(row, current)) {
      state.rowVersion = Math.max(state.rowVersion ?? 0, Number(current.__simVersion ?? 0)) + 1;
      row.__simVersion = state.rowVersion;
      if (current.versionnumber !== undefined) row.versionnumber = state.rowVersion;
    } else if (row && current) {
      // A restored row keeps its identity/version, but its equal XML need not retain another physical string.
      restoreEqualRowStrings(row, current);
      return current;
    }
    return row;
  };

  /* NOSONAR */ const storeReconciledRow = (rows, positions, index, id, row, deleted, compact, { table }) => {
    if (index !== undefined) {
      rows[index] = row ?? deleted;
      if (!row) {
        compact.add(table);
        positions.delete(id);
      }
    } else if (row) {
      positions.set(id, rows.length);
      rows.push(row);
    }
  };

  const reconcileComponent = (context) => {
    const { state, settings, previous, key, component, indexOf, compact, deleted, next, contents } = context;
    const table = component.logical,
      idColumn = idOf(table),
      id = lower(component.id);
    const source = { ...copy(component.row), [idColumn]: id };
    const rows = (state.tables[table] ??= []),
      positions = indexOf(table, rows, idColumn),
      index = positions.get(id),
      current = index === undefined ? undefined : rows[index];
    const before = previous[key];
    if (state.dataverse.solutionPayloads?.[id]?.layers.some((layer) => layer.active)) {
      // An active imported layer owns the row; its source row stays recorded for the delta taken once the layer is removed.
      next[key] = { component: { logical: component.logical, id: component.id }, row: source };
      ensureSolutionComponentMapping(state, component, standardTableDef);
      return;
    }
    if (!own(settings.overlays, key) && current)
      settings.overlays[key] = deltaOf(before?.row ?? source, current, idColumn);
    const delta = settings.overlays[key];
    if (delta) {
      const followed = followingSource(delta, source, contents.get(id));
      if (followed !== delta) settings.overlays[key] = followed;
    }
    let row = applyDelta(source, settings.overlays[key]);
    if (row && current) copySystemProperties(row, current);
    row = updateReconciledRow(state, row, current);
    storeReconciledRow(rows, positions, index, id, row, deleted, compact, { table });
    // A reconciled key always has an overlay, so a later restart never needs the previous source row to tell
    // local edits from source changes.
    if (row && !own(settings.overlays, key)) settings.overlays[key] = { values: {}, unset: [] };
    ensureSolutionComponentMapping(state, component, standardTableDef);
    next[key] = { component: { logical: component.logical, id: component.id } };
  };

  const materialize = (state = store.state) => {
    const settings = settingsOf(state),
      previous = settings.baseline;
    const selected = selectedOf(state);
    removeStaleComponents(state, previous, selected);
    // One index per metadata table avoids scanning every form/view for every
    // component. Deletions are compacted after all keyed replacements, so their
    // positions cannot invalidate later lookups or reorder retained local rows.
    const indexes = new Map(),
      deleted = Symbol('deleted source component'),
      compact = new Set();
    const indexOf = (table, rows, idColumn) => {
      if (!indexes.has(table)) {
        const index = new Map();
        for (let offset = 0; offset < rows.length; offset++) {
          const id = lower(rows[offset][idColumn]);
          if (!index.has(id)) index.set(id, offset);
        }
        indexes.set(table, index);
      }
      return indexes.get(table);
    };
    const next = {};
    const contents = changedContents(
      [...selected]
        .filter(([, component]) => component.logical === 'webresource')
        .map(([key, component]) => [{ ...component.row, webresourceid: lower(component.id) }, settings.overlays[key]]),
    );
    for (const [key, component] of selected) {
      reconcileComponent({ state, settings, previous, key, component, indexOf, compact, deleted, next, contents });
    }
    for (const table of compact) state.tables[table] = state.tables[table].filter((row) => row !== deleted);
    settings.baseline = next;
    sourceComponents.set(next, selected);
    store.rowIndexes = null;
    return state;
  };
  return { materialize, close: unsubscribe };
}
