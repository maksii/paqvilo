import { guidKey, scalar } from './dataverse-values.mjs';
import { fieldValue } from './fetchxml-engine.mjs';

function buildRowIndex(rows, column) {
  const index = new Map();
  index.fallback = [];
  for (const row of rows) {
    const raw = scalar(fieldValue(row, column));
    const key = guidKey(raw);
    // Invented fixtures may use non-GUID identifiers. Keep their original
    // comparison/coercion behavior through the complete predicate.
    if (!key) {
      if (raw != null && raw !== '') index.fallback.push(row);
      continue;
    }
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(row);
  }
  // GUID buckets already follow storage order. Only a mixed column needs a second index to merge the fallback.
  if (index.fallback.length) {
    index.positions = new Map();
    for (let i = 0; i < rows.length; i++) index.positions.set(rows[i], i);
  }
  return index;
}

/**
 * The rows an index of the column answers for `wanted`, read from the rows themselves: those whose GUID is the wanted
 * one and those whose value is no GUID, in stored order, which is the order the index gives them in.
 */
function scanEqualRows(rows, column, wanted) {
  const matches = [];
  for (const row of rows) {
    const raw = scalar(fieldValue(row, column));
    if (raw === wanted) matches.push(row);
    else {
      const key = guidKey(raw);
      if (key ? key === wanted : raw != null && raw !== '') matches.push(row);
    }
  }
  return matches;
}

/** One render owns this cache. It caches evaluation inputs, never query results. */
export class FetchRenderCache {
  constructor() {
    this.plans = new Map();
    this.stores = new WeakMap();
    this.indexes = new WeakMap();
  }
  plan(key, build) {
    if (!this.plans.has(key)) {
      if (this.plans.size >= 256) this.plans.delete(this.plans.keys().next().value);
      this.plans.set(key, build());
    }
    const plan = this.plans.get(key);
    return { ...plan, diagnostics: [...plan.diagnostics] };
  }
  readable(store, identity) {
    const revision = store.dataRevision();
    const identityKey = JSON.stringify([
      identity.admin,
      identity.id,
      identity.contactId,
      identity.accountId,
      [...(identity.roles ?? [])],
      [...(identity.roleIds ?? [])],
      identity.roleSource,
      identity.requestPart,
      identity.gridOrBasicFormTable,
    ]);
    let entry = this.stores.get(store);
    if (
      !entry ||
      entry.revision !== revision ||
      entry.state !== store.state ||
      entry.observed !== store.observed ||
      entry.identity !== identityKey
    ) {
      entry = { revision, state: store.state, observed: store.observed, identity: identityKey, rows: new Map() };
      this.stores.set(store, entry);
      this.indexes = new WeakMap();
    }
    return entry.rows;
  }
  invalidate(store) {
    this.stores.delete(store);
    this.indexes = new WeakMap();
  }
  equalRows(rows, column, value) {
    const wanted = guidKey(scalar(value));
    if (!wanted) return rows;
    let columns = this.indexes.get(rows);
    if (!columns) {
      columns = new Map();
      this.indexes.set(rows, columns);
    }
    let index = columns.get(column);
    // One equality on a column reads the rows once. The index costs more than that, so the second one builds it.
    if (index === undefined) {
      columns.set(column, null);
      return scanEqualRows(rows, column, wanted);
    }
    if (index === null) {
      index = buildRowIndex(rows, column);
      columns.set(column, index);
    }
    const matches = index.get(wanted) ?? [];
    return index.fallback.length
      ? [...matches, ...index.fallback].sort((a, b) => index.positions.get(a) - index.positions.get(b))
      : matches;
  }
}
