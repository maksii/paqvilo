/**
 * The relationship tables of a store, derived from every mapping's relationships as a caller reads them
 * (DataStore#relationshipsFor): which lookups reference each table, and the many-to-many relationships. Every write
 * asks for them (the parents a Reparent cascades from, the children a delete cascades to), and deriving them reads every
 * relationship of every table.
 *
 * The tables are kept per store and kind of caller. Mappings have no revision: tests, packs and metadata writers also
 * change them in place, inside and outside transactions. So nothing is assumed about who changed what. Each answer first
 * compares what the derivation read with what it reads now (the tables in order, each table's logical name and
 * relationships object, each relationship in order with the members the derivation reads) and derives the tables again
 * when anything differs. The comparison reads the same members without allocating the tables, which is the cost it saves.
 * It hands no mapping out (state-tracking.mjs).
 *
 * The standard navigations a Dataverse caller also reads (dataverse-standard.mjs relationshipsOf) follow which tables are
 * mapped: the names compared here, and whether each has a mapping. The object that holds the mappings is not compared: a
 * rollback or an isolated commit gives the store another one with the same mappings, which reads the same.
 */

import { untrackedEntries, untrackedMember } from './state-tracking.mjs';

const NOTHING = Object.freeze({});
// Ends the relationships of one table in a stamp: no relationship is named by it.
const END = Symbol('end');
// The logical name of a name without a mapping: such a table is not a mapped one, so no standard navigation leads to it.
const UNMAPPED = Symbol('unmapped');
const logicalOf = (mapping) => (mapping ? mapping.logicalName : UNMAPPED);
const memos = new WeakMap();

// The members of one relationship that the derivation reads: addReferenceTableEntry and the many-to-many list.
const FACTS = 9;
function pushFacts(stamp, rel) {
  const r = rel ?? NOTHING;
  stamp.push(r.entity, r.from, r.to, r.many, r.cascade, r.schemaName, r.polymorphic, r.intersect, r.intersect?.entity);
}
function factsMatch(stamp, at, rel) {
  const r = rel ?? NOTHING;
  return (
    stamp[at] === r.entity &&
    stamp[at + 1] === r.from &&
    stamp[at + 2] === r.to &&
    stamp[at + 3] === r.many &&
    stamp[at + 4] === r.cascade &&
    stamp[at + 5] === r.schemaName &&
    stamp[at + 6] === r.polymorphic &&
    stamp[at + 7] === r.intersect &&
    stamp[at + 8] === r.intersect?.entity
  );
}

// A Web API caller of a table with a many-to-many relationship to itself also reads projected inverse navigations
// (dataverse-standard.mjs webApiRelationships), which follow the table's columns too. Such a table's relationships are
// read again at each comparison, and compared member by member: a projected relationship is a new object each time.
const PROJECTED = 10;
function projectionStamp(relationships) {
  const stamp = [];
  for (const rel of relationships) {
    const r = rel ?? NOTHING;
    const { intersect } = r;
    stamp.push(
      r.entity,
      r.from,
      r.to,
      r.many,
      r.cascade,
      r.schemaName,
      r.polymorphic,
      intersect?.entity,
      intersect?.from,
      intersect?.to,
    );
  }
  return stamp;
}
function projectionMatches(stamp, relationships) {
  if (stamp.length !== relationships.length * PROJECTED) return false;
  const now = projectionStamp(relationships);
  for (let at = 0; at < stamp.length; at++) if (stamp[at] !== now[at]) return false;
  return true;
}
const projects = (identity, mapping, relationships) =>
  Boolean(identity?.dataverseWebApi) &&
  relationships.some((rel) => Boolean(rel?.intersect) && rel.entity === mapping?.logicalName);

// Whether `for in` names exactly the own relationships, in their order: a plain object. Any other value is stamped by
// its own keys.
const plain = (relationships) => {
  if (relationships === null || typeof relationships !== 'object') return false;
  const prototype = Object.getPrototypeOf(relationships);
  return prototype === Object.prototype || prototype === null;
};
const keysOf = (relationships) =>
  relationships !== null && typeof relationships === 'object' ? Object.keys(relationships) : [];

// A Dataverse caller's role and roletemplate navigations follow the id columns of both tables (relationshipsOf).
const roleColumns = (mappings) => [
  untrackedMember(mappings, 'role')?.idColumn,
  untrackedMember(mappings, 'roletemplate')?.idColumn,
];

function addReferenceTableEntry(tables, owner, rel) {
  if (!rel || rel.intersect || !rel.entity || !rel.from || !rel.to) return;
  // A single-valued lookup references its target; a collection references its owner.
  const single = rel.many === false,
    logical = single ? rel.entity : owner;
  const reference = single
    ? { entity: owner, column: rel.from, targetColumn: rel.to, cascade: rel.cascade, schemaName: rel.schemaName }
    : {
        entity: rel.entity,
        column: rel.to,
        targetColumn: rel.from,
        cascade: rel.cascade,
        schemaName: rel.schemaName,
      };
  // A multi-table lookup (a regarding column): only a value naming this table references it.
  if (rel.polymorphic === true) reference.polymorphic = true;
  let found = tables.get(logical);
  if (!found) {
    found = new Map();
    tables.set(logical, found);
  }
  const key = `${reference.entity}\u0000${reference.column}`;
  const existing = found.get(key);
  if (!existing || (!existing.cascade && reference.cascade)) found.set(key, reference);
}

function derive(store, identity) {
  const mappings = store.state.mappings ?? {},
    entries = untrackedEntries(mappings),
    stamp = [...roleColumns(mappings), entries.length],
    tables = new Map(),
    intersects = [];
  for (const [owner, mapping] of entries) {
    const own = mapping?.relationships;
    stamp.push(owner, logicalOf(mapping), own);
    for (const key of keysOf(own)) {
      stamp.push(key, own[key]);
      pushFacts(stamp, own[key]);
    }
    stamp.push(END);
    const relationships = Object.values(store.relationshipsFor(mapping ?? {}, identity));
    stamp.push(projects(identity, mapping, relationships) ? projectionStamp(relationships) : null);
    for (const rel of relationships) {
      addReferenceTableEntry(tables, owner, rel);
      if (rel?.intersect?.entity) intersects.push(Object.freeze([owner, rel]));
    }
  }
  // Every caller shares these: frozen, so a write fails instead of changing a later answer. A reference shares only
  // `cascade` with its mapping, which stays as it is.
  const references = new Map();
  for (const [logical, found] of tables)
    references.set(logical, Object.freeze([...found.values()].map((reference) => Object.freeze(reference))));
  return { stamp, references, intersects: Object.freeze(intersects) };
}

// The index after the own relationships of a mapping when each reads as the stamp records it from `at` on (its name, the
// relationship and its facts), else -1.
function ownRelationshipsAt(stamp, at, own) {
  if (plain(own)) {
    for (const key in own) {
      const rel = own[key];
      if (stamp[at] !== key || stamp[at + 1] !== rel || !factsMatch(stamp, at + 2, rel)) return -1;
      at += 2 + FACTS;
    }
  } else
    for (const key of keysOf(own)) {
      const rel = own[key];
      if (stamp[at] !== key || stamp[at + 1] !== rel || !factsMatch(stamp, at + 2, rel)) return -1;
      at += 2 + FACTS;
    }
  return at;
}

function unchanged(store, identity, stamp) {
  const mappings = store.state.mappings ?? {},
    [role, roleTemplate] = roleColumns(mappings);
  if (stamp[0] !== role || stamp[1] !== roleTemplate) return false;
  const entries = untrackedEntries(mappings);
  if (stamp[2] !== entries.length) return false;
  let at = 3;
  for (const [owner, mapping] of entries) {
    const own = mapping?.relationships;
    if (stamp[at] !== owner || stamp[at + 1] !== logicalOf(mapping) || stamp[at + 2] !== own) return false;
    at = ownRelationshipsAt(stamp, at + 3, own);
    if (at < 0) return false;
    if (stamp[at++] !== END) return false;
    const projection = stamp[at++];
    if (
      projection !== null &&
      !projectionMatches(projection, Object.values(store.relationshipsFor(mapping ?? {}, identity)))
    )
      return false;
  }
  return true;
}

/**
 * `{ references, intersects }` of the store's current state as `identity` reads relationships: `references` is a Map from
 * a table to the one-to-many relationships whose lookup references it ({ entity, column, targetColumn, cascade,
 * schemaName }, once per referencing table and lookup column), `intersects` the [owner, relationship] pairs of the
 * many-to-many relationships. Both are shared between callers and read-only.
 */
export function relationshipTables(store, identity) {
  let kinds = memos.get(store);
  if (!kinds) {
    kinds = [];
    memos.set(store, kinds);
  }
  const kind = (identity?.dataverse ? 1 : 0) + (identity?.dataverseWebApi ? 2 : 0);
  let memo = kinds[kind];
  if (!memo || !unchanged(store, identity, memo.stamp)) {
    memo = derive(store, identity);
    kinds[kind] = memo;
  }
  return memo;
}
