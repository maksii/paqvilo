// Record hierarchy in the Dataverse API: the records under or above a record through a table's self-referencing lookup,
// the sets that the hierarchy operators (under, eq-or-under, above, eq-or-above, not-under) select.
//
// A table is hierarchical when a one-to-many relationship references the table from itself and carries IsHierarchical:
// the metadata relationship record (the mapping relationship's `hierarchical: true`, or the solution's IsHierarchical) is read
// through the metadata service. install(api, { hierarchies: { '<table>': '<lookup column>' } }) names a table explicitly and
// wins over the metadata flag.
// Behaviour: api.hierarchy.resolve(table, rootId, direction) walks the lookup breadth first over the table's rows and returns
// the matching record ids (lowercase, no braces), or null when the table is not hierarchical or has no mapping.
// Contract: the FetchXML and OData query operators (QUERY_OPERATORS) are behaviour only once the organization runtime wires them
// and sets api.hierarchyQueryWired = true; until then describe() lists them at contract.
// Diagnostics: HIERARCHY_DEPTH_EXCEEDED once per table when a walk stops at maxDepth; HIERARCHY_CYCLE once per table when a
// lookup loops back to a visited record.
// Not known: the native depth limit of a hierarchy walk and its error (the 100 default is a local bound), and the native
// answer for a cyclic hierarchy (the local walk stops at the repeated record and reports HIERARCHY_CYCLE).
// ponytail: each resolution rescans the table's rows and the relationship records, unless the caller passes `trees`: a Map that a
// query asking for many rows of one table owns, which keeps both for its next row.
import { DataError } from './data-error.mjs';
import { hierarchyJoinedFinding } from './hierarchy-query.mjs';
import { createMetadataService } from './dataverse-metadata.mjs';
import { standardNavigation } from './dataverse-standard.mjs';
import { guidKey } from './dataverse-values.mjs';
import { packCheck, registerPackExport } from './pack-exports.mjs';
import { onceReporter, packOverrides } from './dataverse-addon-common.mjs';
import { bindOrganizationHook } from './store-hooks.mjs';

const DIRECTIONS = ['under', 'eq-or-under', 'above', 'eq-or-above'];
const QUERY_OPERATORS = ['under', 'eq-or-under', 'above', 'eq-or-above', 'not-under'];
const DEFAULT_MAX_DEPTH = 100; // ponytail: local bound; the native limit is not known (see above).
const NAME = /^[a-z_][a-z0-9_]*$/i;

const refId = (value) => (value !== null && typeof value === 'object' ? value.id : value);
const lookupKey = (value) => guidKey(refId(value));

function nextHierarchyFrontier(frontier, neighbours, seen) {
  const next = [];
  let cycle = false;
  for (const id of frontier) {
    for (const neighbour of neighbours(id)) {
      if (seen.has(neighbour)) {
        cycle = true;
        continue;
      }
      seen.add(neighbour);
      next.push(neighbour);
    }
  }
  return { next, cycle };
}

function walkHierarchy(root, direction, neighbours, maxDepth, diagnostic, logical, lookup) {
  const result = new Set();
  if (direction.startsWith('eq-or')) result.add(root);
  const seen = new Set([root]);
  let cycle = false;
  let depth = 0;
  let frontier = [root];
  while (frontier.length) {
    const step = nextHierarchyFrontier(frontier, neighbours, seen),
      next = step.next;
    cycle ||= step.cycle;
    if (!next.length) break;
    depth += 1;
    if (depth > maxDepth) {
      diagnostic?.({
        code: 'HIERARCHY_DEPTH_EXCEEDED',
        table: logical,
        column: lookup,
        rootId: root,
        direction,
        maxDepth,
        message: `The ${direction} walk on '${logical}' stopped at depth ${maxDepth}; records deeper than that are not returned.`,
      });
      break;
    }
    for (const id of next) result.add(id);
    frontier = next;
  }
  if (cycle)
    diagnostic?.({
      code: 'HIERARCHY_CYCLE',
      table: logical,
      column: lookup,
      rootId: root,
      direction,
      message: `The '${lookup}' lookup of '${logical}' forms a loop; the ${direction} walk stopped at the repeated record.`,
    });
  return result;
}

function hierarchyParents(store, logical, idColumn, lookup) {
  const parents = new Map();
  for (const row of store.tableRows(logical)) {
    const id = guidKey(row[idColumn]);
    if (id) parents.set(id, lookupKey(row[lookup]));
  }
  return parents;
}

function hierarchyChildren(parents) {
  const children = new Map();
  for (const [id, parent] of parents) {
    if (parent === null || !parents.has(parent)) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(id);
  }
  return children;
}

// The parents and children of a table's rows, from `trees` when the query that owns it has read the table already.
function treeOf(store, logical, idColumn, lookup, trees) {
  const name = `${logical}.${lookup}`;
  if (trees?.has(name)) return trees.get(name);
  const parents = hierarchyParents(store, logical, idColumn, lookup);
  const tree = { parents, children: hierarchyChildren(parents) };
  trees?.set(name, tree);
  return tree;
}

/** Validates the pack export 'hierarchies': { '<table>': '<lookup column>' }. Returns lowercase names; throws TypeError on a bad entry. */
export function validateHierarchies(map) {
  if (map === undefined) return {};
  if (!map || typeof map !== 'object' || Array.isArray(map))
    throw new TypeError('hierarchies must map table names to lookup columns.');
  const result = {};
  for (const [table, column] of Object.entries(map)) {
    if (!NAME.test(table)) throw new TypeError(`hierarchies key '${table}' must be a logical table name.`);
    if (typeof column !== 'string' || !NAME.test(column))
      throw new TypeError(`hierarchies['${table}'] must name a lookup column.`);
    result[table.toLowerCase()] = column.toLowerCase();
  }
  return result;
}

/**
 * The record ids of `table` that `direction` selects from `rootId` through the self-lookup `column`, as a Set of lowercase
 * GUIDs. Breadth first, each record visited once. A lookup that reaches a visited record is a loop: the walk does not follow
 * it and reports HIERARCHY_CYCLE once. A walk that would pass maxDepth stops and reports HIERARCHY_DEPTH_EXCEEDED once.
 * Diagnostics go to the optional diagnostic(entry) callback. A root that is not a row of the table yields an empty set.
 * Lookup values may be { id } objects or bare GUIDs; a null or unreadable lookup ends the branch.
 */
export function resolveHierarchy(
  store,
  table,
  column,
  rootId,
  direction,
  { maxDepth = DEFAULT_MAX_DEPTH, diagnostic = null, trees = null } = {},
) {
  if (!DIRECTIONS.includes(direction)) throw new TypeError(`Unknown hierarchy direction '${direction}'.`);
  if (!Number.isInteger(maxDepth) || maxDepth < 0) throw new TypeError('maxDepth must be a non-negative integer.');
  const logical = String(table).toLowerCase();
  const lookup = String(column).toLowerCase();
  const idColumn = store.state.mappings?.[logical]?.idColumn;
  const { parents, children } = treeOf(store, logical, idColumn, lookup, trees);
  const root = guidKey(rootId);
  if (!root || !parents.has(root)) return new Set();

  const down = direction.endsWith('under');
  const neighbours = (id) =>
    down ? (children.get(id) ?? []) : [parents.get(id)].filter((parent) => parent && parents.has(parent));

  return walkHierarchy(root, direction, neighbours, maxDepth, diagnostic, logical, lookup);
}

// ---- Extension

const states = new WeakMap();
function stateOf(api) {
  if (!states.has(api)) states.set(api, { explicit: {}, reporter: onceReporter() });
  return states.get(api);
}

// Diagnostics: once per key (code, table, column), then never again until reset.
const report = (state, entry) =>
  state.reporter.report(entry, `${entry.code}\u0000${entry.table}\u0000${entry.column ?? ''}`);

// The hierarchies the platform keeps itself, whatever its relationship metadata says: business units (live cov-fetchxml
// hier.businessunit-*).
const PLATFORM_HIERARCHIES = { businessunit: 'parentbusinessunitid' };
// The lookup column of a table's hierarchy: the explicit map first, then the platform's own, else a self-referencing 1:N
// relationship marked IsHierarchical.
function hierarchyOf(api, state, table) {
  const logical = String(table ?? '').toLowerCase();
  if (state.explicit[logical]) return { column: state.explicit[logical] };
  if (Object.hasOwn(PLATFORM_HIERARCHIES, logical)) return { column: PLATFORM_HIERARCHIES[logical] };
  const service = createMetadataService({
    organizationId: api.settings.organizationId,
    schema: api.schema ?? null,
    mappings: () => api.store.state.mappings,
  });
  const flagged = service
    .oneToMany(logical)
    .find((r) => r.IsHierarchical === true && r.ReferencingEntity === logical && r.ReferencedEntity === logical);
  return flagged ? { column: String(flagged.ReferencingAttribute).toLowerCase() } : null;
}

function resolveFor(api, state, table, rootId, direction, trees = null) {
  const logical = String(table ?? '').toLowerCase();
  if (trees && !trees.has(logical)) trees.set(logical, hierarchyOf(api, state, logical));
  const hierarchy = trees ? trees.get(logical) : hierarchyOf(api, state, logical);
  if (!hierarchy || !api.store.state.mappings?.[logical]) return null;
  return resolveHierarchy(api.store, logical, hierarchy.column, rootId, direction, {
    diagnostic: (entry) => report(state, entry),
    trees,
  });
}

// ---- Parent loops

// The parent columns whose loop the platform names in Learn's web service error codes, with that code and text (recorded
// 2026-12-23, two runs). ponytail: another hierarchical relationship (EntityLoopBeingCreated) is not refused until its answer is recorded.
const PARENT_LOOPS = {
  businessunit: {
    column: 'parentbusinessunitid',
    code: '0x80041d21',
    message: 'Creating this parental association would create a loop in business hierarchy.',
  },
  account: {
    column: 'parentaccountid',
    code: '0x80040507',
    message: 'Creating this parental association would create a loop in Accounts hierarchy.',
  },
  contact: {
    column: 'parentcustomerid',
    code: '0x8004050a',
    message: 'Creating this parental association would create a loop in Contacts hierarchy.',
  },
  systemuser: {
    column: 'parentsystemuserid',
    code: '0x80041d25',
    message:
      "You cannot set the selected user as the manager for this user because the selected user is either already the manager or is in the user's immediate management hierarchy.  Either select another user to be the manager or do not update the record.",
  },
};
const sameTable = (value, logical) => value?.logical_name == null || value.logical_name === logical;

/** Refuses `parent` (a lookup or an id) as the new parent of row `id` when it is that row or stands below it. */
export function assertNoParentLoop(store, logical, id, parent) {
  const { column, code, message } = PARENT_LOOPS[logical];
  const mapping = store.resolveMapping(logical),
    rows = store.tableRows(logical),
    seen = new Set();
  // A loop that the data already holds above the new parent ends the walk.
  for (let next = parent; next != null && sameTable(next, logical) && !seen.has(lookupKey(next));) {
    if (lookupKey(next) === guidKey(id)) throw new DataError(message, 400, 'InvalidRequest', { innerCode: code });
    seen.add(lookupKey(next));
    next = rows[store.rowIndex(mapping, rows, lookupKey(next))]?.[column];
  }
}

// Every update of a parent column passes here (PATCH, a $ref, an upsert, SOAP and plug-in writes), on the row it is about to
// store. A row whose parent does not change is not checked, so a row of an existing loop can still be edited.
function guardParentLoops(store, mapping, { operation, row, previous }) {
  const logical = mapping.logicalName;
  if (operation !== 'update' || !Object.hasOwn(PARENT_LOOPS, logical)) return;
  const parent = row[PARENT_LOOPS[logical].column];
  if (parent == null || lookupKey(parent) === lookupKey(previous?.[PARENT_LOOPS[logical].column])) return;
  assertNoParentLoop(store, logical, row[mapping.idColumn], parent);
}

// An update that empties the parent of a business unit succeeds and the parent stays (recorded 2026-12-23, two runs).
function keepUnitParent(mapping, { operation, data }) {
  if (operation !== 'update' || mapping.logicalName !== 'businessunit' || !data) return;
  for (const name of ['parentbusinessunitid', 'parentbusinessunitid@odata.bind'])
    if (data[name] === null) delete data[name];
}

// An association sets the same column: on the related row from the parent's side (accounts(<id>)/account_parent_account/$ref),
// and on its own row when a SOAP or SDK Associate names the lookup's side (EntityRole Referencing).
function guardParentLinks(store, mapping, { operation, data, existing }) {
  if (operation !== 'associate') return;
  const rel = standardNavigation(store, mapping.logicalName, data.relationship, mapping.relationships);
  if (!rel || rel.intersect) return;
  const own = { id: existing[mapping.idColumn], logical_name: mapping.logicalName },
    related = { id: data.id, logical_name: rel.entity };
  const [child, parent, column] = rel.many === false ? [own, related, rel.from] : [related, own, rel.to];
  if (PARENT_LOOPS[child.logical_name]?.column === column)
    assertNoParentLoop(store, child.logical_name, child.id, parent);
}

/**
 * install(api, options): options.hierarchies (else the pack export, validateHierarchies); options.diagnostic (else api.diagnostic)
 * receives each diagnostic once. Exposes api.hierarchy = { isHierarchical(table), resolve(table, rootId, direction, trees), diagnostics(), describe() }.
 */
function install(api, options = {}) {
  const state = stateOf(api);
  state.explicit = validateHierarchies(options.hierarchies ?? packOverrides(api, 'hierarchies'));
  state.reporter = onceReporter(options.diagnostic ?? api.diagnostic ?? null);
  api.hierarchy = {
    isHierarchical: (table) => hierarchyOf(api, state, table),
    resolve: (table, rootId, direction, trees) => resolveFor(api, state, table, rootId, direction, trees),
    diagnostics: () => [...state.reporter.diagnostics],
    describe: () => describe(api),
  };
  // Queries report a hierarchy condition that Dataverse joins although it stands in an or filter (hierarchy-query.mjs).
  bindOrganizationHook(api, 'reportHierarchyJoin', (query) => report(state, hierarchyJoinedFinding(query)));
  api.recordHooks?.add('mainOperation', (c, mapping, write) => guardParentLoops(api.store, mapping, write));
  api.recordHooks?.add('beforeWrite', (_c, mapping, write) => keepUnitParent(mapping, write));
  api.recordHooks?.add('beforeWrite', (c, mapping, write) => guardParentLinks(api.store, mapping, write));
}

// Reseed: the once-per-key diagnostics start again (the metadata may have changed).
function reset(api) {
  stateOf(api).reporter.clear();
}

/**
 * Capability record. The resolver directions are behaviour. The query operators are behaviour only when the
 * installed api.hierarchyQueryWired is true (set by the organization runtime after it wires them), else contract.
 */
function describe(api = null) {
  const wired = api?.hierarchyQueryWired === true;
  return {
    name: 'dataverse-hierarchy',
    version: 1,
    kind: 'dataverse-extension',
    level: wired ? 'behaviour' : 'contract',
    operations: [
      ...DIRECTIONS.map((name) => ({ name: `resolve:${name}`, level: 'behaviour' })),
      ...QUERY_OPERATORS.map((name) => ({ name: `query:${name}`, level: wired ? 'behaviour' : 'contract' })),
    ],
    requires: ['metadata:IsHierarchical'],
    principal: 'caller',
    stateOwner: 'none',
    lifecycle: 'per-request',
  };
}

export const EXTENSION = { name: 'dataverse-hierarchy', install, reset, describe };

registerPackExport('hierarchies', { key: (key) => key.toLowerCase(), check: packCheck(validateHierarchies) });
