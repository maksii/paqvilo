// How many rows of each table a visitor reads, for the administration state. Counting checks the permissions of every
// row, and every administration view loads the state, so the counts are kept until something they depend on changes.
import { DataStore } from './data.mjs';
import { identityOf } from './object-identity.mjs';

// Visitors remembered at once; more than that starts over.
const MAX_VISITORS = 32;

const sameParts = (before, now) => before.length === now.length && before.every((part, index) => part === now[index]);

/**
 * (tables, identity, sources) => { [table]: count, or why it cannot be counted }. `sources` are the loaded objects and
 * revisions outside the store that decide access (portal, compiled permissions): replacing one ends every kept count.
 */
export function createVisibleCounter(store) {
  let basis = [];
  const visitors = new Map();

  const permissionsNow = () => store.portalPermissions ?? store.state.permissions ?? [];
  // A custom-scope filter may compare with the current time, and a store with its own row check may read anything.
  const repeatable = () =>
    store.allowed === DataStore.prototype.allowed && !permissionsNow().some((rule) => rule.scope === 'custom');

  /** The counts kept for the visitor, or a new map nobody keeps when they may change by themselves. */
  function keptFor(identity, sources) {
    if (!repeatable()) return new Map();
    const authorization = store.portalAuthorization;
    const parts = [store.dataRevision(), store.state, permissionsNow(), store.observed, authorization, ...sources];
    // By identity: the counts must not keep a replaced state in memory until somebody counts again.
    const now = parts.map((part) => identityOf(part));
    if (!sameParts(basis, now) || visitors.size >= MAX_VISITORS) visitors.clear();
    basis = now;
    const visitor = JSON.stringify([identity, authorization?.mappingFailed(identity) ?? false]);
    if (!visitors.has(visitor)) visitors.set(visitor, new Map());
    return visitors.get(visitor);
  }

  return (tables, identity, sources) => {
    const kept = keptFor(identity, sources);
    const count = (table) => {
      if (!kept.has(table)) kept.set(table, store.rowCount(table, identity));
      return kept.get(table);
    };
    return Object.fromEntries(
      tables.map((table) => {
        try {
          return [table, count(table)];
        } catch (error) {
          return [table, `Unavailable: ${error.code ?? error.message}`];
        }
      }),
    );
  };
}
