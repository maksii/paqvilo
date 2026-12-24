// The changes of published apps, views and forms that are not published yet. The stored row is the published one, which every
// read, export and page takes; state.dataverse.unpublishedComponents keeps the changed columns beside it, by "table/id", until
// PublishXml or PublishAllXml applies them. Only RetrieveUnpublished, RetrieveUnpublishedMultiple and the answer of the write show
// the row with them, as componentstate 1 (recorded 2026-12-24, two runs). A new app is not published as a whole: its row has
// componentstate 1 and takes its changes itself.
import { isDeepStrictEqual } from 'node:util';
import { nextRowVersion } from './dataverse-changes.mjs';
import { descendants, parseSolutionXml } from './solution-xml.mjs';

const lower = (value) => String(value ?? '').toLowerCase();
const idText = (value) => lower(value).replace(/[{}\s]/g, '');
const ID_COLUMN = { appmodule: 'appmoduleid', savedquery: 'savedqueryid', systemform: 'formid' };
const TABLE_COLUMN = { savedquery: 'returnedtypecode', systemform: 'objecttypecode' };
const STAMPS = new Set(['modifiedon', 'modifiedby', 'modifiedonbehalfby']);
const NEVER_PENDING = /^(?:versionnumber$|componentstate$|__sim)/;
const keyOf = (table, id) => `${table}/${idText(id)}`;
const pendingOf = (state) => state.dataverse?.unpublishedComponents;

function setPending(state, key, columns) {
  state.dataverse ??= {};
  state.dataverse.unpublishedComponents ??= {};
  if (columns) state.dataverse.unpublishedComponents[key] = columns;
  else delete state.dataverse.unpublishedComponents[key];
}

/**
 * Moves the changes of an update of a published component out of `row`, which stays as `previous`, before it is stored.
 * `writesPublished`: the update changes the published row itself, and replaces what waits for these columns.
 */
export function keepUnpublished(store, mapping, { operation, row, previous, target, writesPublished = false }) {
  const table = mapping.logicalName;
  if (operation !== 'update' || !Object.hasOwn(ID_COLUMN, table) || previous.componentstate === 1) return;
  const id = previous[ID_COLUMN[table]];
  if (writesPublished) return dropUnpublished(store.state, table, id, target);
  const key = keyOf(table, id);
  const columns = { ...pendingOf(store.state)?.[key] };
  for (const name of new Set([...Object.keys(previous), ...Object.keys(row), ...Object.keys(target)])) {
    if (NEVER_PENDING.test(name)) continue;
    const isChanged = !isDeepStrictEqual(row[name] ?? null, previous[name] ?? null);
    if (isChanged) columns[name] = structuredClone(row[name] ?? null);
    else if (Object.hasOwn(target, name)) delete columns[name];
    if (Object.hasOwn(previous, name)) row[name] = previous[name];
    else delete row[name];
  }
  const isPending = Object.keys(columns).some((name) => !STAMPS.has(name));
  if (isPending || pendingOf(store.state)?.[key]) setPending(store.state, key, isPending ? columns : null);
}

/** null, or a function that gives a row of `table` with its changes that are not published. */
export function unpublishedRow(store, table) {
  const pending = pendingOf(store.state);
  const prefix = `${table}/`;
  if (!pending || !Object.keys(pending).some((key) => key.startsWith(prefix))) return null;
  return (row) => {
    const columns = pending[keyOf(table, row[ID_COLUMN[table]])];
    return columns ? { ...row, ...columns, componentstate: 1 } : row;
  };
}

/**
 * Forgets the changes of the component `id` that are not published: the ones of `columns`, or all of them when it is gone.
 */
export function dropUnpublished(state, table, id, columns = null) {
  const key = keyOf(table, id);
  const pending = pendingOf(state)?.[key];
  if (!pending) return;
  const kept = Object.entries(pending).filter(([name]) => columns && !Object.hasOwn(columns, name));
  setPending(state, key, kept.some(([name]) => !STAMPS.has(name)) ? Object.fromEntries(kept) : null);
}

/** Applies the changes that `xml` (the ParameterXml of PublishXml) names, or all of them (null, PublishAllXml). */
export function publishChanges(store, xml) {
  const pending = pendingOf(store.state);
  const keys = Object.keys(pending ?? {});
  if (!keys.length) return;
  const isNamed = xml === null ? () => true : namedIn(parseSolutionXml(xml));
  for (const key of keys) {
    const [table, id] = key.split('/');
    const rows = store.state.tables[table] ?? [];
    const index = rows.findIndex((row) => idText(row[ID_COLUMN[table]]) === id);
    if (index >= 0 && !isNamed(table, rows[index])) continue;
    if (index >= 0) {
      store.mutateRow(table, rows, index, { ...pending[key], versionnumber: nextRowVersion(store) });
      store.noteRowChange(table, rows[index], Object.keys(pending[key]));
    }
    setPending(store.state, key, null);
  }
}

// A view and a form are published with their table, a dashboard and an app by their id.
function namedIn(document) {
  const texts = (name) => new Set(descendants(document, name).map((node) => idText(node.text)));
  const [tables, dashboards, apps] = [texts('entity'), texts('dashboard'), texts('appmodule')];
  return (table, row) => {
    if (table === 'appmodule') return apps.has(idText(row.appmoduleid));
    return (
      tables.has(lower(row[TABLE_COLUMN[table]])) || (table === 'systemform' && dashboards.has(idText(row.formid)))
    );
  };
}
