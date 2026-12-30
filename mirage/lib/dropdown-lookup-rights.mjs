import { parseFetchXml } from './fetchxml-engine.mjs';

const childrenNamed = (node, name) => (node?.children ?? []).filter((child) => child.name === name);

// The tables that the listed table of a view joins by an inner link (the default link type).
function innerJoinedTables(fetchXml) {
  const [entity] = childrenNamed(parseFetchXml(fetchXml), 'entity');
  return childrenNamed(entity, 'link-entity')
    .filter((link) => (link.attrs['link-type'] ?? 'inner') === 'inner')
    .map((link) => link.attrs.name);
}

// Whether the visitor reads the table, but only through permissions with a scope other than Global.
function readInScopeOnly(store, table, identity) {
  const grants = store.rules(table, 'read', identity);
  return grants.length > 0 && !grants.some((grant) => (grant.scope ?? 'global') === 'global');
}

/**
 * The inner joined table for which a hosted site fills a drop-down lookup with no choice and sends no query for its
 * view, or null. Recorded 2026-12-24, two runs, on the insert form of a basic form: the view has an inner join to a table
 * with a Contact scope permission, and the visitor has neither Append on the table that the lookup names (`target`) nor
 * Append To on the table of the form (`table`). Other views and rights are not recorded and are read as before.
 */
export function dropdownLookupWithheld(fetchXml, { store, identity, target, table }) {
  if (identity?.admin || typeof store?.rules !== 'function') return null;
  if (store.state?.settings?.permissionMode === 'permissive') return null;
  if (store.rules(target, 'append', identity).length || store.rules(table, 'appendTo', identity).length) return null;
  return innerJoinedTables(fetchXml).find((joined) => readInScopeOnly(store, joined, identity)) ?? null;
}
