// The local backend grants an imported flow's Dataverse row trigger and actions need from a flow identity (a pack
// flowIdentities entry or a connection principal), as connector-runtime.mjs and local-organization-service.mjs check them.
// What a run decides (a table, query or message named by an expression) is listed as unresolved.
import {
  fixedEvaluation,
  holdsExpression,
  isDataverseHost,
  isExpression,
  wholeExpression,
} from './flow-fixed-values.mjs';
import { judgedAction } from './flow-judging.mjs';
import { actionBranches, inspectFlowTrigger } from './flow-runtime.mjs';
import {
  CHANGESET_OPERATIONS,
  assertChangeset,
  assertNamed,
  assertRowItem,
  checkListQuery,
  expandedRelationship,
  itemColumns,
  relatedRow,
  withoutPartyField,
  writesRow,
} from './connector-runtime.mjs';
import { boundRow, messageName, sdkFetchTables, unsupportedGraph } from './local-organization-service.mjs';
import { BOUND, OWNER_CHANGE, RELATED, isLinkBind, isOwnerBind, rolePrivileges } from './dataverse-link-privileges.mjs';
import { assertOwnerTable, withoutPrivileges } from './dataverse-security.mjs';
import { asksPartyRights, connectorPartyBody, isOwnParties } from './dataverse-activity-parties.mjs';
import { parseExpand } from './odata-query.mjs';
import { fieldKind } from './dataverse-values.mjs';
import { associationBinding } from './plugin-association.mjs';

const TABLE_OPERATIONS = {
  CreateRecord: ['create'],
  // "Update a row" reads the row, then updates it, or creates it when it does not exist (ONLY_WHEN_MISSING).
  UpdateRecord: ['read', 'create', 'update'],
  UpdateOnlyRecord: ['update'],
  DeleteRecord: ['delete'],
  GetItem: ['read'],
  ListRecords: ['read'],
  GetEntityFileImageFieldContent: ['read'],
  UpdateEntityFileImageFieldContent: ['update'],
  PerformBoundAction: ['read'],
};
// An upsert by id (https://learn.microsoft.com/power-automate/dataverse/update): Create is asked only when the row is missing.
const ONLY_WHEN_MISSING = { UpdateRecord: ['create'] };
const ORDER = ['read', 'create', 'update', 'delete', 'associate', 'disassociate', 'append', 'appendto', 'assign'];
const MESSAGE_OPERATIONS = new Set(['PerformBoundAction', 'PerformUnboundAction']);
const byName = (a, b) => a.localeCompare(b, 'en');

const fixedText = (value) => (typeof value === 'string' && value && !isExpression(value) ? value : null);

/**
 * The conditions under which a write asks an operation: its row does not exist, it gives a stored row another owner, or a bind that
 * an expression builds names a row.
 */
export const CONDITIONS = ['onlyWhenMissing', 'onlyWhenOwnerChanges', 'onlyWhenBound'];

/**
 * Table grants of several steps as one list, by table: { entity, operations } with a
 * list for each of CONDITIONS that applies.
 * `operations` names all of them; each condition marks those that no step needs in any case.
 */
export function mergeGrants(grants) {
  const tables = new Map();
  for (const grant of grants) {
    if (!tables.has(grant.entity)) tables.set(grant.entity, new Map());
    const conditions = tables.get(grant.entity);
    for (const operation of grant.operations) {
      const condition = CONDITIONS.find((name) => grant[name]?.includes(operation)) ?? null;
      if (!conditions.has(operation) || condition === null) conditions.set(operation, condition);
    }
  }
  return [...tables.keys()].sort(byName).map((entity) => {
    const conditions = tables.get(entity);
    const operations = ORDER.filter((operation) => conditions.has(operation));
    const marked = CONDITIONS.map((name) => [name, operations.filter((item) => conditions.get(item) === name)]);
    return { entity, operations, ...Object.fromEntries(marked.filter(([, list]) => list.length)) };
  });
}

const IDENTITY = { admin: true, dataverse: true };
const ANY_ROW = '00000000-0000-0000-0000-000000000001';
const MISSING_COLUMN = [
  /^Could not find a property named '(?<name>[^']+)' on type 'Microsoft\.Dynamics\.CRM\.(?<table>\w+)'/,
  /^'(?<table>[^']+)' entity doesn't contain attribute with Name = '(?<name>[^']+)'/,
];
/** The column that a query names and its table does not have, as { name, table }, from the refusal of the query. */
const missingColumn = (error) => MISSING_COLUMN.map((text) => text.exec(error.message)?.groups).find(Boolean);

// Each expression inside the text of a query.
const INSIDE = /@\{(?:[^'}]|'[^']*')*\}/g;
/** The text of a query with each expression inside it replaced by what `valueOf(expression, offset)` answers. */
const withValues = (text, valueOf) => text.replaceAll(INSIDE, (expression, offset) => valueOf(expression, offset));

// Asks the run's checks about a query of List rows. They read names and types, and no row.
function checkQuery(store, mapping, parameters) {
  const query = checkListQuery(store, mapping.logicalName, parameters);
  if (!query) return;
  const columnMetadata = store.recordPipeline?.readFields;
  store.fetchXml(query.xml, IDENTITY, {
    ...query.options,
    bypassCustomPlugins: true,
    backendRowsFilter: () => false,
    ...(columnMetadata ? { columnMetadata } : {}),
  });
}

// The same List rows option can occur in many actions and in both grant passes.
// The options here have already been reduced to strings in QUERY_OPTIONS order.
// Keep successes and refusals only for this synchronous inspection of one store.
export function queryRefusals(store) {
  const checked = new Map();
  return (mapping, parameters) => {
    const key = JSON.stringify([mapping.logicalName, parameters]);
    if (!checked.has(key))
      checked.set(
        key,
        refusalOf(() => checkQuery(store, mapping, parameters)),
      );
    return checked.get(key);
  };
}

function grantCollector(store, queryRefusal) {
  const tables = [],
    links = [],
    owned = new Set(),
    messages = new Set(),
    calls = [],
    unresolved = [],
    absent = new Map(),
    refused = new Set();
  let undecided = null;
  const mappingOf = (name) => {
    if (!fixedText(name)) return null;
    try {
      return store.resolveMapping(name);
    } catch {
      return null;
    }
  };
  return {
    mappingOf,
    table: (entity, operations, conditions = {}) => tables.push({ entity, operations, ...conditions }),
    // What only the roles of a Dataverse user are asked: a principal with explicit grants has no such operation.
    link: (entity, operation, condition = null) =>
      links.push({ entity, operations: [operation], ...(condition ? { [condition]: [operation] } : {}) }),
    owner: (entity) => owned.add(entity),
    message: (name, entity) => {
      messages.add(messageName(name));
      calls.push({ name: messageName(name), entity });
    },
    unresolved: (action, reason) => unresolved.push({ action, reason }),
    absent: (name, what = `the table ${name}`) => absent.set(what, { name, what }),
    refused: (message) => refused.add(message),
    // Only the run knows what the step asks, because it builds `what`: the requests of a changeset or a row.
    undecided: (action, what, reason) => {
      undecided = what;
      unresolved.push({ action, reason });
    },
    partyBody: (mapping, body) => connectorPartyBody(store, mapping.logicalName, body),
    takesList: (mapping, column) => fieldKind(store.fieldDefinition(mapping.logicalName, column)) === 'multichoice',
    relationships: (mapping) => store.relationshipsFor(mapping, IDENTITY),
    // Related rows of a name that the table does not have are a relationship that is missing (relatedBy).
    unknownColumns: (mapping, row) => {
      const names = Object.keys(row).filter((name) => ![row[name]].flat().some(isRow));
      const fields = withoutPartyField(store.relationshipsFor(mapping, IDENTITY), mapping.logicalName, names);
      return store.recordPipeline?.unknownPropertiesInternal?.(mapping.logicalName, fields) ?? [];
    },
    bindNavigation: (mapping, navigation) =>
      store.bindNavigation(mapping, navigation, IDENTITY, store.recordPipeline?.organizationApi?.metadataFields),
    checkValues: (mapping, values, options) =>
      store.recordPipeline?.assertValuesInternal?.(mapping.logicalName, values, options),
    // The checks of the run for a fixed query, and for the relationship of two tables.
    queryRefusal,
    association: (mapping, schemaName, related) =>
      associationBinding(
        store,
        mapping.logicalName,
        { $type: 'Relationship', schemaName },
        {
          $type: 'EntityReferenceCollection',
          values: [{ $type: 'EntityReference', logicalName: related, id: ANY_ROW }],
        },
        IDENTITY,
      ).rel,
    relatedTable: (link) => relatedRow(store, link).logicalName,
    // Whether the step names something that is missing or refused: what is asked of the rest then tells nothing more.
    faulty: () => absent.size + refused.size > 0,
    result: () => ({
      grants: [
        ...mergeGrants(tables),
        ...[...messages].sort(byName).map((message) => ({ message, operations: ['execute'] })),
      ],
      links: mergeGrants(links),
      owned: [...owned],
      calls,
      unresolved,
      undecided,
      absent: [...absent.values()],
      refused: [...refused],
    }),
  };
}

const relationshipOf = (mapping, name) => [name, `the relationship ${name} of ${mapping.logicalName}`];

function expandGrants(out, action, mapping, specs) {
  for (const spec of specs) {
    let relationship = null;
    try {
      relationship = expandedRelationship(out.relationships(mapping), spec.navigation, mapping);
    } catch (error) {
      if (error.status === 501) {
        out.refused(error.message);
        continue;
      }
      out.absent(...relationshipOf(mapping, spec.navigation));
    }
    const target = relationship && out.mappingOf(relationship.entity);
    if (!target) {
      if (relationship) out.absent(relationship.entity);
      out.unresolved(action, `The expanded relationship ${spec.navigation} is not known.`);
      continue;
    }
    out.table(target.logicalName, ['read']);
    expandGrants(out, action, target, spec.expand);
  }
}

function fetchedTable(out, action, name) {
  const mapping = out.mappingOf(name);
  if (mapping) out.table(mapping.logicalName, ['read']);
  else otherTable(out, action, name);
}

const QUERY_OPTIONS = ['$filter', '$orderby', '$top', '$select', '$expand', 'fetchXml'];
// Why the run refuses a query, or null.
function refusalOf(check) {
  try {
    check();
    return null;
  } catch (error) {
    return error;
  }
}
// Words of a filter that the parser takes for a column when nothing stands before them.
const QUERY_WORDS = new Set(['and', 'or', 'not', 'null', 'eq']);
/** Notes the column that the query misses, when its name stands in `text` as it is and no expression beside it makes another name. */
function noteMissingColumn(out, error, text) {
  const column = missingColumn(error);
  const words = column && withValues(text, () => '\0').split(/[^\w\0]+/);
  if (!words?.includes(column.name) || QUERY_WORDS.has(column.name)) return false;
  out.absent(column.name, `the column ${column.name} of ${column.table}`);
  return true;
}
// Whether an expression at the end of `before` stands in quotes: of a FetchXML attribute, or of a text in a query option.
function isQuoted(name, before) {
  const fixed = withValues(before, () => '');
  if (name !== 'fetchXml') return fixed.split("'").length % 2 === 0;
  const tag = fixed.slice(fixed.lastIndexOf('<'));
  return /["']/.test(tag.replaceAll(/"[^"]*"|'[^']*'/g, ''));
}
// What an expression can stand for in quotes, and anywhere else: a value, a name, an operator or a whole condition.
const QUOTED_VALUES = ['a', '1', '', 'true', 'eq', '2027-01-01', ANY_ROW];
const bareValues = (name, { idColumn }) =>
  name === 'fetchXml'
    ? [
        '',
        'a',
        `<attribute name="${idColumn}"/>`,
        `<filter><condition attribute="${idColumn}" operator="not-null"/></filter>`,
      ]
    : ['null', '1', "'a'", 'true', '', 'eq', 'and', 'desc', '2027-01-01', ANY_ROW, idColumn, `${idColumn} ne null`];
/**
 * What is wrong with a query option that holds expressions, whatever they answer. A column that its fixed text names is certain. So is
 * a refusal that every kind of value gets for the same reason; of several expressions outside quotes nothing tells which kind each is.
 */
function builtOptionFaults(out, mapping, name, text) {
  const quoted = [...text.matchAll(INSIDE)].map(({ index }) => isQuoted(name, text.slice(0, index)));
  const bare = quoted.filter((inQuotes) => !inQuotes).length;
  const plain = name === 'fetchXml' ? [''] : ['null'];
  const bareOnes = bare > 1 ? plain : bareValues(name, mapping);
  const reasons = new Set();
  const errors = [];
  for (let n = 0; n < Math.max(bare ? bareOnes.length : 0, QUOTED_VALUES.length); n++) {
    const query = withValues(text, (_, offset) =>
      isQuoted(name, text.slice(0, offset)) ? QUOTED_VALUES[n % QUOTED_VALUES.length] : bareOnes[n % bareOnes.length],
    );
    const error = out.queryRefusal(mapping, { [name]: query });
    // One value that the run accepts is enough.
    if (!error) return;
    errors.push(error);
    // The message quotes the query, and the place in it depends on the length of the values.
    const reason = error.message.replaceAll(query, text).replaceAll(/ at position \d+/g, '');
    reasons.add(reason);
  }
  if (errors.some((error) => noteMissingColumn(out, error, text))) return;
  if (bare <= 1 && reasons.size === 1) out.refused([...reasons][0]);
}
// What a List rows action asks with a query that the run refuses: a column that no source has, or a query that is not well formed. The
// options without an expression are judged as they are, each other one by itself.
function queryFaults(out, mapping, parameters) {
  const given = QUERY_OPTIONS.filter((name) => parameters[name] != null);
  const texts = Object.fromEntries(
    given.filter((name) => !wholeExpression(parameters[name])).map((name) => [name, String(parameters[name])]),
  );
  const built = (name) => isExpression(texts[name]);
  const fixed = Object.fromEntries(Object.entries(texts).filter(([name]) => !built(name)));
  const error = out.queryRefusal(mapping, fixed);
  if (error && !noteMissingColumn(out, error, Object.values(fixed).join(' '))) out.refused(error.message);
  for (const name of Object.keys(texts).filter(built)) builtOptionFaults(out, mapping, name, texts[name]);
}

// ListRecords reads every table its FetchXML or $expand names.
function queryGrants(out, action, mapping, parameters) {
  const { $expand: expand, fetchXml } = parameters;
  if (!expand && !fetchXml) return;
  if (isExpression(expand) || isExpression(fetchXml))
    out.unresolved(action, 'The query is an expression, so the other tables it reads are not known.');
  try {
    if (fetchXml && !isExpression(fetchXml))
      for (const table of sdkFetchTables(String(fetchXml))) fetchedTable(out, action, table);
    if (expand && !isExpression(expand)) expandGrants(out, action, mapping, parseExpand(String(expand)));
  } catch {
    out.unresolved(action, 'The query names tables that are not known.');
  }
}

// The columns an action writes: a lookup written as <navigation>@odata.bind reads the bound row, and a related row is a Create
// on its own table, with the lookups it writes itself. The parties of an activity are written with the grant on the activity.
function writtenGrants(out, call, mapping, parameters) {
  const { item } = parameters;
  if (isExpression(item))
    out.undecided(
      call.action,
      'row',
      'The row is an expression, so the columns it writes and the rows it binds are not known.',
    );
  else judged(out, () => assertRowItem(call.operationId, parameters));
  const columns = Object.entries(parameters)
    .filter(([key]) => key.startsWith('item/'))
    .map(([key, value]) => [key.slice(5), value]);
  const row = { ...(item && typeof item === 'object' ? item : {}), ...Object.fromEntries(columns) };
  if (call.operationId === 'CreateRecord')
    for (const name of out.unknownColumns(mapping, row)) {
      out.absent(name, `the column ${name} of ${mapping.logicalName}`);
      delete row[name];
    }
  rowGrants(out, call, { mapping, secured: mapping.logicalName, stored: call.operationId !== 'CreateRecord' }, row);
}
// `secured` is the table whose privileges decide on the row: for a party the one of its activity. `stored`: the row can exist.
function rowGrants(out, call, { mapping, secured, stored = false }, row) {
  const body = out.partyBody(mapping, row);
  const fixed = Object.entries(body).filter(([, value]) => !holdsExpression(value));
  judged(out, () => out.checkValues(mapping, Object.fromEntries(fixed), { update: stored }));
  const updates = stored && call.operationId === 'UpdateOnlyRecord';
  for (const [column, value] of Object.entries(body)) {
    if (column.endsWith('@odata.bind')) bindFaults(out, mapping, { column, value, updates });
    if (value == null) continue;
    if (isOwnerBind(column)) {
      out.owner(secured);
      if (stored) out.link(secured, OWNER_CHANGE, 'onlyWhenOwnerChanges');
    }
    if (column.endsWith('@odata.bind')) boundGrants(out, call, secured, column, value);
    else relatedGrants(out, call, { mapping, secured }, column, value);
  }
}
// Runs a check of the run: what it refuses, the step refuses whenever it runs.
function judged(out, check) {
  try {
    return check();
  } catch (error) {
    out.refused(error.message);
    return null;
  }
}
// The navigation of a bind, and the link when the definition holds all of it, as the run reads them.
function bindFaults(out, mapping, { column, value, updates }) {
  const navigation = column.slice(0, -'@odata.bind'.length);
  try {
    out.bindNavigation(mapping, navigation);
  } catch (error) {
    // A list of links can name a collection: the related rows of a new row, and not of a stored one.
    if (error.details?.innerCode) out.absent(...relationshipOf(mapping, navigation));
    else if (updates || (!Array.isArray(value) && !String(value).startsWith('@'))) out.refused(error.message);
    return;
  }
  for (const link of [value].flat()) if (link !== null && !isExpression(link)) judged(out, () => boundRow(link));
}
// What an expression that gives a link can answer: a text as far as it is fixed, null for none, undefined for what only the run knows.
function linkTexts(node) {
  if (node?.kind === 'literal') return [typeof node.value === 'string' ? node.value : null];
  if (node?.kind !== 'call') return [undefined];
  const name = node.name.toLowerCase();
  if (name === 'if') return node.args.slice(1).flatMap(linkTexts);
  if (name !== 'concat') return [undefined];
  const open = node.args.findIndex(({ kind, value }) => kind !== 'literal' || typeof value !== 'string');
  return [
    node.args
      .slice(0, open === -1 ? undefined : open)
      .map(({ value }) => value)
      .join(''),
  ];
}
/** The rows that a bind can name, as { text, always }: a link that an expression answers can be null, and then it binds nothing. */
function possibleLinks(link) {
  if (link === null) return [];
  const node = wholeExpression(link);
  if (!node) return [{ text: typeof link === 'string' ? link : '', always: true }];
  const texts = linkTexts(node);
  return texts
    .filter((text) => text !== null)
    .map((text) => ({ text: text ?? '', always: text !== undefined && texts.length === 1 }));
}
const canBindNothing = (link) => {
  const node = wholeExpression(link);
  return node !== null && linkTexts(node).some((text) => text == null);
};
const WHEN_BOUND = 'onlyWhenBound';
// What the row behind one link of a bind needs.
function targetGrants(out, action, column, { text, always }) {
  const set = /^\/?([a-z_]\w*)\(/i.exec(text)?.[1];
  const target = out.mappingOf(set);
  if (!target) {
    if (set && always) out.absent(set);
    const name = set ? ` ${set}` : '';
    out.unresolved(action, `The table${name} bound by ${column} is not known.`);
    return;
  }
  out.table(target.logicalName, ['read'], always ? {} : { [WHEN_BOUND]: ['read'] });
  if (isLinkBind(column)) out.link(target.logicalName, BOUND.bound, always ? null : WHEN_BOUND);
  else judged(out, () => assertOwnerTable(target.logicalName));
}
function boundGrants(out, { action }, secured, column, value) {
  // A list binds in any case. Of a condition between two links one is bound.
  const always = Array.isArray(value) || !canBindNothing(value);
  if (isLinkBind(column)) out.link(secured, BOUND.written, always ? null : WHEN_BOUND);
  for (const link of [value].flat().flatMap((item) => possibleLinks(item))) targetGrants(out, action, column, link);
}
const PARTY_FIELD = 'activitypointer_activity_parties';
const isRow = (value) => value && typeof value === 'object' && !value.logical_name;
// The relationship that a column names. The run reads a row in a column as a related row, so then there has to be one.
function relatedBy(out, mapping, column, value) {
  if (column.includes('@')) return null;
  const relationships = out.relationships(mapping);
  const relationship =
    relationships[column] ?? (column === PARTY_FIELD && relationships[`${mapping.logicalName}_activity_parties`]);
  if (relationship) return relationship;
  if ([value].flat().some(isRow)) out.absent(...relationshipOf(mapping, column));
  else if (Array.isArray(value) && !out.takesList(mapping, column)) judged(out, unsupportedGraph);
  return null;
}
function relatedGrants(out, call, { mapping, secured }, column, value) {
  const relationship = relatedBy(out, mapping, column, value);
  const target = relationship && out.mappingOf(relationship.entity);
  if (!target) return;
  const parties = isOwnParties(relationship);
  const related = { mapping: target, secured: parties ? secured : target.logicalName };
  if (!parties) out.table(target.logicalName, ['create']);
  // An update writes no related rows but parties. New parties of an email ask for this link in every write (recorded
  // 2027-01-01, two runs, for the Web API); those of another activity only when an upsert creates the row.
  const rows = [value].flat().filter((row) => isExpression(row) || (row && typeof row === 'object'));
  const always = parties && asksPartyRights(mapping.logicalName);
  if (rows.length && (always || call.operationId !== 'UpdateOnlyRecord')) {
    const condition = !always && call.operationId === 'UpdateRecord' ? 'onlyWhenMissing' : null;
    out.link(secured, RELATED.parent, condition);
    out.link(related.secured, RELATED.child, condition);
  }
  if (isExpression(value))
    return out.unresolved(
      call.action,
      `The rows of ${column} are an expression, so the tables they bind are not known.`,
    );
  for (const row of rows) if (typeof row === 'object') rowGrants(out, call, related, row);
}

// The privileges that only the two tables of this intersect table ask for.
function pairLinks(out, entities, operation, pair) {
  const usual = rolePrivileges(operation);
  const extra = rolePrivileges(operation, { pair }).filter((privilege) => !usual.includes(privilege));
  for (const entity of entities) for (const privilege of extra) out.link(entity, privilege);
}

// The relationship of an association. With the table of the related row the run's own choice decides; without it the first one
// of this name.
function associationOf(out, mapping, link, { associationEntityRelationship: named }) {
  const schemaName = fixedText(named);
  if (!schemaName) return null;
  const sameName = Object.values(out.relationships(mapping)).filter(
    (candidate) => candidate.schemaName?.toLowerCase() === schemaName.toLowerCase(),
  );
  if (!sameName.length) {
    out.absent(...relationshipOf(mapping, schemaName));
    return null;
  }
  const related = relatedTableOf(out, link);
  return related ? judged(out, () => out.association(mapping, schemaName, related)) : sameName[0];
}
// The table of a related row: null when only the run knows it, or when no source has it.
function relatedTableOf(out, link) {
  const set = /(?:^|\/)([a-z_]\w*)\(/i.exec(typeof link === 'string' && !link.startsWith('@') ? link : '')?.[1];
  const target = out.mappingOf(set);
  if (set && !target) {
    out.absent(set);
    return null;
  }
  if (!isExpression(link)) return judged(out, () => out.relatedTable(link));
  return target?.logicalName ?? null;
}

// Relate and unrelate rows: the privilege on both tables, then the write (the intersect row, or the lookup column).
function associationGrants(out, action, mapping, operationId, parameters) {
  const associate = operationId === 'AssociateEntities',
    operation = associate ? 'associate' : 'disassociate';
  out.table(mapping.logicalName, [operation]);
  const relationship = associationOf(out, mapping, parameters[associate ? '@odata.id' : '$id'], parameters);
  if (!relationship) return out.unresolved(action, 'The relationship is not known.');
  out.table(relationship.entity, [operation]);
  const pair = relationship.intersect && withoutPrivileges(out.mappingOf(relationship.intersect.entity));
  if (pair) pairLinks(out, [mapping.logicalName, relationship.entity], operation, pair);
  if (relationship.intersect) out.table(relationship.intersect.entity, [associate ? 'create' : 'delete']);
  else out.table(relationship.many === false ? mapping.logicalName : relationship.entity, ['update']);
}

const holdsWhole = (...values) => values.some((value) => isExpression(value));
// A changeset runs each of its requests as its own identity.
function changesetGrants(out, action, requests) {
  const builtByRun = [requests]
    .flat()
    .some((request) => holdsWhole(request, request?.operationId, request?.parameters));
  if (builtByRun)
    out.undecided(action, 'changeset', 'The run builds requests of the changeset, so what they write is not known.');
  // What the run refuses of the list as far as it is fixed: no list of requests, none at all, or one that writes no row.
  const fixed = Array.isArray(requests)
    ? requests.filter((request) => !holdsWhole(request, request?.operationId))
    : requests;
  if (!isExpression(requests) && (!Array.isArray(requests) || fixed.length || !requests.length))
    judged(out, () => assertChangeset(fixed));
  if (!Array.isArray(requests)) return;
  for (const request of requests)
    if (CHANGESET_OPERATIONS.includes(request?.operationId) && !isExpression(request.parameters))
      actionGrants(out, action, request, request.parameters ?? {});
}

function messageGrants(out, action, operationId, parameters) {
  const message = fixedText(parameters.actionName);
  const bound = operationId === 'PerformBoundAction';
  if (message) out.message(message, bound ? (out.mappingOf(parameters.entityName)?.logicalName ?? null) : undefined);
  else out.unresolved(action, 'The action name is an expression.');
}

function otherTable(out, action, name) {
  if (fixedText(name)) out.absent(name);
  out.unresolved(action, 'The table is not known.');
}

const ROW_OPERATIONS = new Set([
  'GetItem',
  'UpdateOnlyRecord',
  'DeleteRecord',
  'AssociateEntities',
  'DisassociateEntities',
  'GetEntityFileImageFieldContent',
  'UpdateEntityFileImageFieldContent',
]);
// Whether the step names what its operation is about. The run finds no row without a row ID.
function namesAll(operationId, parameters) {
  assertNamed(operationId, parameters);
  if (ROW_OPERATIONS.has(operationId) && (parameters.recordId ?? '') === '') throw new Error('The row ID is missing.');
  return true;
}
function actionGrants(out, action, call, parameters) {
  const operationId = call.operationId;
  if (operationId === 'ExecuteChangeset') return changesetGrants(out, action, parameters.requests);
  if (!judged(out, () => namesAll(operationId, parameters))) return;
  if (MESSAGE_OPERATIONS.has(operationId)) messageGrants(out, action, operationId, parameters);
  const association = ['AssociateEntities', 'DisassociateEntities'].includes(operationId);
  if (!association && !Object.hasOwn(TABLE_OPERATIONS, operationId)) return;
  const mapping = out.mappingOf(parameters.entityName);
  if (!mapping) return otherTable(out, action, parameters.entityName);
  if (association) return associationGrants(out, action, mapping, operationId, parameters);
  out.table(mapping.logicalName, TABLE_OPERATIONS[operationId], { onlyWhenMissing: ONLY_WHEN_MISSING[operationId] });
  // A send writes the state of its email (dataverse-activity-messages.mjs).
  if (operationId === 'PerformBoundAction') {
    if (messageName(fixedText(parameters.actionName)).toLowerCase() === 'sendemail')
      out.table(mapping.logicalName, ['update']);
    return;
  }
  if (operationId === 'ListRecords') {
    queryGrants(out, action, mapping, parameters);
    if (!out.faulty()) queryFaults(out, mapping, parameters);
  }
  rowActionGrants(out, { action, operationId }, mapping, parameters);
}
function rowActionGrants(out, call, mapping, parameters) {
  if (call.operationId === 'GetItem' && !isExpression(parameters.$select)) judged(out, () => itemColumns(parameters));
  if (writesRow(call.operationId)) writtenGrants(out, call, mapping, parameters);
}

/** The actions of a flow that run, at every depth, as [key, action]. A mocked or disabled action runs nothing, nor do its branches. */
export function* liveActions(map, steps = {}, prefix = '', depth = 0) {
  if (depth > 16) return;
  for (const [name, action] of Object.entries(map ?? {})) {
    const key = prefix + name;
    if (!action || typeof action !== 'object' || ['mock', 'disabled'].includes(steps[key]?.mode)) continue;
    yield [key, action];
    for (const [children, path] of actionBranches(action, key)) yield* liveActions(children, steps, path, depth + 1);
  }
}

/** Whether an action of the flow runs a Dataverse message. */
export const runsMessage = (definition) =>
  [...liveActions(definition?.actions)].some(([, { inputs }]) => MESSAGE_OPERATIONS.has(inputs?.host?.operationId));

/**
 * The steps of a flow that ask Dataverse for something, its row trigger first: the key of the `action` (null for the trigger),
 * the `host` that names its connection, and `collect(out)`, which adds what it needs to a grantCollector.
 */
function* grantSteps(definition, steps) {
  const trigger = inspectFlowTrigger(definition);
  if (trigger.kind === 'dataverse' && trigger.supported) {
    const [name, { inputs }] = Object.entries(definition.triggers)[0];
    const collect = (out) => {
      const mapping = out.mappingOf(trigger.table);
      if (mapping) out.table(mapping.logicalName, ['read']);
      else out.unresolved(name, 'The table is not known.');
    };
    yield { action: null, host: inputs.host, collect };
  }
  // What the definition decides of the parameters, with the state that each action has when it starts.
  let fixed = null;
  const known = (action, parameters) => {
    fixed ??= fixedEvaluation(definition, steps);
    const placed = fixed.placed.find(({ key }) => key === action);
    return placed ? fixed.known(parameters, placed) : parameters;
  };
  for (const [action, { type, inputs }] of liveActions(definition?.actions, steps)) {
    const host = type === 'OpenApiConnection' ? inputs?.host : null;
    if (isDataverseHost(host))
      yield {
        action,
        host,
        collect: (out) =>
          judgedAction(action, () => actionGrants(out, action, host, known(action, inputs.parameters ?? {}))),
      };
  }
}

/**
 * The grants a flow definition needs: { grants: [{ entity, operations, onlyWhenMissing? } | { message, operations: ['execute'] }],
 * unresolved: [{ action, reason }] }. onlyWhenMissing marks the operations of a table that an upsert needs only when its row
 * does not exist. steps are the flow's action overrides; store resolves tables and relationships.
 */
export function flowGrants(definition, { store, steps = {}, queryRefusal = queryRefusals(store) }) {
  const out = grantCollector(store, queryRefusal);
  for (const { collect } of grantSteps(definition, steps)) collect(out);
  const { grants, unresolved } = out.result();
  return { grants, unresolved };
}

/**
 * The same grants by the step that needs them: [{ action, host, grants, links, owned, calls, undecided, absent, refused }], where `action` is null for the trigger.
 * `links` are the grants of `append`, `appendto` and `assign` that the roles of a Dataverse user need beside them, and `owned`
 * the tables whose rows get an owner that the step names. `calls` are the messages that it runs: { name, entity }, with the
 * table of a bound action, null for a table that is not known and undefined for an unbound action. `undecided` names what the run builds
 * when only it knows what the step asks: 'changeset' or 'row', else null. `absent` are the tables and relationships that it names and the store does not
 * have, as { name, what }, and `refused` the texts of
 * what the connector runtime does not run.
 */
export function flowStepGrants(definition, { store, steps = {}, queryRefusal = queryRefusals(store) }) {
  return [...grantSteps(definition, steps)].map(({ action, host, collect }) => {
    const out = grantCollector(store, queryRefusal);
    collect(out);
    const { grants, links, owned, calls, undecided, absent, refused } = out.result();
    return { action, host, grants, links, owned, calls, undecided, absent, refused };
  });
}
