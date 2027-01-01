import { parseDataverseTop, remainingPageTop } from './dataverse-top.mjs';
import { sqlGuidSortKey } from './dataverse-values.mjs';
// Read-only activitypointer view over the activity tables. A GET reads each activity table through api.records, so that
// table's privileges, ownership and sharing apply. Each row is projected onto the activitypointer columns with
// activitytypecode set to its source table, then filtered, ordered and paged with the store's own OData helpers.
// Every other verb is refused. The route answers before the records layer, which would authorize activitypointer itself.
// ponytail: every source row is collected before $filter and paging, so memory grows with the whole union; stream per source if that bites.
import { DataError } from './data-error.mjs';
import { globalMetadataVersion } from './metadata-version.mjs';
import {
  annotationMatcher,
  contextUrl,
  decodeQuerySkipToken,
  encodeSkipToken,
  nextLinkOf,
  parseDataverseRoute,
  preferenceApplied,
} from './dataverse-odata.mjs';
import {
  compileODataPredicate,
  expressionPaths,
  parseODataExpression,
  parseOrderBy,
  parseSelect,
  sortRows,
} from './odata-query.mjs';
import { standardTableDef } from './dataverse-standard.mjs';
import { bindFilter, notSupported } from './dataverse-filter-checks.mjs';

const LOGICAL = 'activitypointer';
const SET = 'activitypointers';
const PAGE_CAP = 5000;
const invalid = (message, innerCode = '0x80060888') => new DataError(message, 400, 'InvalidRequest', { innerCode });
// A write to the view names the message the platform has no processor for (live cov6-writes
// writes.r6-activitypointer-write-refusal: DELETE is Delete, POST and a PATCH upsert of a missing row are Create, PATCH with
// If-Match and a property PUT are Update). The text ends with a space as recorded.
const readOnly = (message) =>
  new DataError(
    `The '${message}' method does not support entities of type '${LOGICAL}'. MessageProcessorCache returned MessageProcessor.Empty. `,
    400,
    'InvalidRequest',
    { innerCode: '0x80040800' },
  );
const sameId = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
// The message a write to the view would be: an upsert of a row no activity table holds is a Create.
function writeMessage(c, api) {
  if (c.method === 'DELETE') return 'Delete';
  if (c.method === 'POST') return 'Create';
  if (c.method !== 'PATCH' || c.headers?.['if-match'] != null) return 'Update';
  const id = idInKey(c.url.pathname);
  const held = sourcesOf(api.store).some((source) =>
    api.store.tableRows(source.logicalName).some((row) => sameId(row[source.idColumn], id)),
  );
  return held ? 'Update' : 'Create';
}

let viewColumns;
// The columns of the view. The standard tables they come from are read with the first activitypointer request, not
// with the import of this module.
const isColumn = (name) => {
  viewColumns ??= new Set(Object.keys(standardTableDef(LOGICAL).attributes));
  return viewColumns.has(name);
};
// A lookup travels as _name_value; the base name is the activitypointer column.
const baseName = (key) => /^_(.+)_value$/.exec(key)?.[1] ?? key;
// The key before its annotation: a plain column, a lookup's _name_value, or the column an annotation annotates.
const annotatedName = (key) => key.split('@')[0];
const isActivity = (mapping) =>
  mapping.logicalName !== LOGICAL &&
  (mapping.idColumn === 'activityid' || standardTableDef(mapping.logicalName)?.isActivity === true);
const sourcesOf = (store) => Object.values(store.state.mappings ?? {}).filter(isActivity);
const NAMESPACE = 'Microsoft.Dynamics.CRM.';
// The activity table a Microsoft.Dynamics.CRM.<table> cast names, when it is one.
const castSource = (store, name) => {
  if (!String(name ?? '').startsWith(NAMESPACE)) return undefined;
  const mapping = store.state.mappings?.[name.slice(NAMESPACE.length)];
  return mapping && isActivity(mapping) ? mapping : undefined;
};
// A property of a derived type is not filtered on (live cov-odata-query activity.castFilter).

// Keeps @odata.etag and each annotation on an activitypointer column; drops other columns, and names the source table, also
// as the row's type (live cov-odata-query activity.pointer.paged, cov9-writes/1797673579065
// writes.r9-task-create-regarding-contact.pointers: "@odata.type": "#Microsoft.Dynamics.CRM.task").
// The type column and its annotations come last (live cov-odata-query activity.pointer.annotations, cov10-writes/1797692952815
// writes.r10-activity-reregard-parties.pointers).
const TYPE_COLUMN = 'activitytypecode';
function projectRow(row, source) {
  const out = { '@odata.type': `#${NAMESPACE}${source.logicalName}` };
  const typed = [];
  for (const [key, value] of Object.entries(row)) {
    if (annotatedName(key) === TYPE_COLUMN) typed.push([key, value]);
    else if (key === '@odata.etag' || isColumn(baseName(annotatedName(key)))) out[key] = value;
  }
  for (const [key, value] of typed) if (key !== TYPE_COLUMN) out[key] = value;
  out[TYPE_COLUMN] = source.logicalName;
  return out;
}

// $select keeps the named columns and always the id; no $select (or *) keeps every activitypointer column. A column of an
// activity table behind its cast is accepted (live cov-odata-query activity.castSelect).
const isCastItem = (store, item) => item.includes('/') && Boolean(castSource(store, item.split('/')[0]));
// The $select list without its casts; the cast items stay in the context.
const ownSelect = (text, store) =>
  text == null || !store
    ? text
    : String(text)
        .split(',')
        .filter((item) => !isCastItem(store, item.trim()))
        .join(',');
const unknownProperty = (name) =>
  invalid(`Could not find a property named '${name}' on type '${NAMESPACE}${LOGICAL}'.`);
// The binding model of the view: its own columns, no navigations, and the tables a cast may name.
const viewModel = (store) => ({
  table: (name) => store.state.mappings?.[name],
  navigation: () => null,
  assertColumn: (_mapping, name) => {
    if (!isColumn(baseName(name))) throw unknownProperty(name);
  },
  definition: (_mapping, name) => standardTableDef(LOGICAL).attributes[name],
  now: new Date(store.clock.now()),
});
function selectOf(text, store) {
  const names = parseSelect(ownSelect(text, store));
  if (names == null) return null;
  for (const name of names) if (!isColumn(baseName(name))) throw unknownProperty(name);
  return new Set([...names, 'activityid']);
}

// A selected column keeps its own key and the annotations on it.
const isSelected = (key, select) => {
  const name = annotatedName(key);
  return select.has(name) || select.has(baseName(name));
};

// A row of a collection names its type whatever the selection (live cov-odata-query odata-query.setup.activity,
// activity.castSelect; cov10-writes/1797692952815 writes.r10-activity-reregard-parties.pointers: $select=subject answers
// activitytypecode too). A keyed row does too (cov14-window-select/1797787490008 activitypointers.subject and .activityid).
const TYPED = new Set(['@odata.etag', '@odata.type', TYPE_COLUMN]);
function pick(row, select) {
  if (select == null) return row;
  return Object.fromEntries(Object.entries(row).filter(([key]) => TYPED.has(key) || isSelected(key, select)));
}

// The caller's Prefer annotations travel to the source reads, so each row carries what a table read would.
const PAGE_PREFER = (c) => ({ ...c.prefer, maxPageSize: null, maxPageSizeInvalid: false, maxPageSizeNegative: false });
// The context names the caller's $select list, as the records layer does; $select=* names every column.
function contextSuffix(c, set, store) {
  const text = c.url.searchParams.get('$select');
  if (text?.trim() === '*') return `${set}(*)`;
  const own = new Set(parseSelect(ownSelect(text, store)) ?? []);
  const names = store
    ? [
        ...new Set(
          String(text ?? '')
            .split(',')
            .map((item) => item.trim()),
        ),
      ].filter((item) => own.has(item) || isCastItem(store, item))
    : [...own];
  return names.length ? `${set}(${names.join(',')})` : set;
}

// Preference-Applied for the Prefer options the caller sent, as the records layer echoes them.
const appliedHeaders = (prefer, options) => {
  const applied = preferenceApplied(prefer, options);
  return applied ? { 'Preference-Applied': applied } : {};
};
// One read through records for one source table. A missing row is no answer (null); a denial (403) reaches the caller.
async function callSource(c, api, pathname, search = '', prefer = PAGE_PREFER(c)) {
  const url = new URL(c.url.href);
  url.pathname = pathname;
  url.search = search;
  try {
    return await api.records.handle({
      ...c,
      method: 'GET',
      route: parseDataverseRoute(url.pathname),
      url,
      prefer,
      body: undefined,
    });
  } catch (error) {
    if (error instanceof DataError && error.status === 404) return null;
    throw error;
  }
}

// Every row of one source table: its first page, then each @odata.nextLink records returns, so the union is complete past one page.
async function sourceRows(c, api, source) {
  const rows = [];
  let result = await callSource(c, api, `/api/data/${c.version}/${source.entitySet}`);
  while (result?.body?.value) {
    for (const row of result.body.value) rows.push(row);
    const next = result.body['@odata.nextLink'];
    if (!next) break;
    const url = new URL(next, c.url);
    result = await callSource(c, api, url.pathname, url.search);
  }
  return rows;
}

// Every column a $filter or $orderby names is one of the view's; a derived type's is not supported.
function assertQueryColumns(store, ast, order) {
  for (const [head] of ast ? expressionPaths(ast) : []) {
    if (castSource(store, head)) notSupported('Filter clause on derived types property is not supported');
    if (head && !head.startsWith('@') && !isColumn(baseName(head))) throw unknownProperty(head);
  }
  for (const spec of order) if (!isColumn(baseName(spec.path[0]))) throw unknownProperty(spec.path[0]);
}
// The union rows that match $filter, in $orderby order (store order when there is none).
async function matchingRows(c, api) {
  const { store } = api;
  const mapping = store.state.mappings[LOGICAL];
  const params = c.url.searchParams;
  const aliases = Object.fromEntries([...params].filter(([name]) => name.startsWith('@')));
  const queryOptions = { dialect: 'dataverse', aliases };
  // The filter is bound to the view's type as the service binds it: a cast to an activity table is a derived type, a type
  // alone is no argument of isof (live cov-odata-query activity.castFilter, activity.isof).
  if (params.get('$filter'))
    bindFilter(
      parseODataExpression(params.get('$filter'), { ...queryOptions, nativeSyntax: true, boundTree: true }),
      mapping ?? { logicalName: LOGICAL },
      viewModel(store),
    );
  const ast = params.get('$filter') ? parseODataExpression(params.get('$filter'), queryOptions) : null;
  const order = parseOrderBy(params.get('$orderby'), queryOptions);
  assertQueryColumns(store, ast, order);

  const rows = [];
  for (const source of sourcesOf(store))
    for (const row of await sourceRows(c, api, source)) rows.push(projectRow(row, source));
  const ctx = store.queryContext(c.identity, { dialect: 'dataverse' });
  const kept = ast ? rows.filter(compileODataPredicate(ast, mapping, ctx)) : rows;
  if (!order.length) return { rows: kept, order };
  const sorted = sortRows(kept, order, {
    mapping,
    valueOf: (row, path) => store.pathValue(ctx, mapping, row, path),
    definition: (path) => store.pathDefinition(ctx, mapping, path),
    lookupName: ctx.lookupName,
    collation: ctx.settings.collation,
  });
  return { rows: sorted, order };
}

// A group of the view by its type column reads each group's aliased value where the type name is read: the platform fails on
// the first group (live cov-odata-query activity.pointer.groupby, with activity rows).
const GROUP_COLUMNS = /groupby\(\(([^)]*)\)/i;
function assertGroupable(params, rows) {
  const columns = GROUP_COLUMNS.exec(params.get('$apply') ?? '')?.[1] ?? '';
  if (rows.length && columns.split(',').some((name) => name.trim() === 'activitytypecode'))
    throw new DataError(
      "Unable to cast object of type 'Microsoft.Xrm.Sdk.AliasedValue' to type 'System.String'.",
      500,
      'InvalidRequest',
      {
        innerCode: '0x0',
      },
    );
}

// The record count and metadata version a page of a table names when Prefer asks for them (live cov2-odata-query
// standard.regardingFilter: odata.include-annotations="*").
const RECORD_COUNT = 'Microsoft.Dynamics.CRM.totalrecordcount';
const RECORD_LIMIT = 'Microsoft.Dynamics.CRM.totalrecordcountlimitexceeded';
const GLOBAL_VERSION = 'Microsoft.Dynamics.CRM.globalmetadataversion';
function addPageAnnotations(c, api, body, counted) {
  if (c.prefer?.annotations == null) return;
  const include = annotationMatcher(c.prefer.annotations);
  if (include(RECORD_COUNT)) body[`@${RECORD_COUNT}`] = counted == null ? -1 : Math.min(counted, PAGE_CAP);
  if (include(RECORD_LIMIT)) body[`@${RECORD_LIMIT}`] = counted == null ? false : counted > PAGE_CAP;
  if (include(GLOBAL_VERSION)) body[`@${GLOBAL_VERSION}`] = globalMetadataVersion(api.store);
}

// When the view orders by activityid the cookie locates the next activity even if its row disappeared
// (live cov15-pointer/1797787732689 t3s2.deleted, t5s2.deleted and t0s2.deleted).
function afterActivity(rows, order, lastId) {
  if (!lastId) return null;
  const key = order[0]?.path[0] === 'activityid' && sqlGuidSortKey(lastId);
  if (key) {
    const next = rows.findIndex((row) => {
      const id = sqlGuidSortKey(row.activityid);
      return order[0].descending ? id < key : id > key;
    });
    return next < 0 ? rows.length : next;
  }
  const cursor = rows.findIndex((row) => sameId(row.activityid, lastId));
  return cursor < 0 ? null : cursor + 1;
}

function activityPage(rows, order, params, maxPageSize) {
  const top = parseDataverseTop(params.get('$top'), { occurrences: params.getAll('$top').length });
  const pageSize = Math.min(maxPageSize ?? PAGE_CAP, PAGE_CAP);
  const skip = params.get('$skiptoken');
  const token = skip == null ? null : decodeQuerySkipToken(skip);
  if (skip != null && !token) throw invalid('Malformed XML', '0x80040201');
  const pageNumber = token?.pageNumber ?? 1;
  const previous = Math.max(0, pageNumber - 1) * pageSize;
  const cursor = afterActivity(rows, order, token?.lastId);
  const offset = cursor ?? previous;
  const cap = top != null && cursor != null ? offset + remainingPageTop(top, pageSize, previous) : top;
  const limit = Math.min(rows.length, cap ?? rows.length);
  const end = Math.min(limit, offset + pageSize);
  const paged = top == null || maxPageSize == null || top > maxPageSize;
  return { page: rows.slice(offset, end), pageNumber, more: end < limit, paged };
}

async function getCollection(c, api) {
  const params = c.url.searchParams;
  const { rows, order } = await matchingRows(c, api);
  assertGroupable(params, rows);
  const select = selectOf(params.get('$select'), api.store);
  const { page, pageNumber, more, paged } = activityPage(rows, order, params, c.prefer.maxPageSize);
  const body = { '@odata.context': contextUrl(c.origin, c.version, contextSuffix(c, SET, api.store)) };
  if (params.get('$count') === 'true') body['@odata.count'] = rows.length;
  addPageAnnotations(c, api, body, params.get('$count') === 'true' ? rows.length : null);
  body.value = page.map((row) => pick(row, select));
  if (more) {
    const token = encodeSkipToken({
      pageNumber: pageNumber + 1,
      lastId: page.at(-1).activityid,
      firstId: page[0].activityid,
      idColumn: 'activityid',
    });
    body['@odata.nextLink'] = nextLinkOf(c, `${c.origin}/api/data/${c.version}/${SET}`, token);
  }
  return { status: 200, headers: appliedHeaders(c.prefer, { paged }), body };
}

const missingRow = (id) =>
  new DataError(`${LOGICAL} With Id = ${id} Does Not Exist`, 404, 'NotFound', { id, innerCode: '0x80040217' });
const idInKey = (pathname) => {
  const start = pathname.indexOf('(');
  if (start < 0) return undefined;
  const end = pathname.indexOf(')', start + 1);
  return end < 0 ? undefined : pathname.slice(start + 1, end);
};

// The view cast to the activity table a row is of.
const typedSet = (source) => SET + '/' + NAMESPACE + source.logicalName;

// The activity row a key names, from whichever activity table holds it.
async function getEntity(c, api) {
  const keyPart = c.url.pathname.slice(c.url.pathname.indexOf('('));
  const select = selectOf(c.url.searchParams.get('$select'));
  for (const source of sourcesOf(api.store)) {
    const result = await callSource(c, api, `/api/data/${c.version}/${source.entitySet}${keyPart}`);
    if (!result?.body) continue;
    const row = pick(projectRow(result.body, source), select);
    // A row read by its key names its version in ETag too (live cov9-writes writes.r9-task-create-regarding-contact.pointer).
    const etag = row['@odata.etag'];
    return {
      status: 200,
      headers: { ...appliedHeaders(c.prefer), ...(etag ? { ETag: etag } : {}) },
      body: {
        // The row's context names its type (live cov-odata-query activity.pointer.missingKey.existing).
        '@odata.context': contextUrl(c.origin, c.version, `${contextSuffix(c, typedSet(source))}/$entity`),
        ...row,
      },
    };
  }
  throw missingRow(idInKey(c.url.pathname));
}

// A by-id read the projection does not answer ($expand, a property, $value, a navigation): the source table that holds the id
// answers with the same path and query, and its @odata.context names activitypointers.
async function delegateById(c, api) {
  const keyPart = c.url.pathname.slice(c.url.pathname.indexOf('('));
  for (const source of sourcesOf(api.store)) {
    const result = await callSource(
      c,
      api,
      `/api/data/${c.version}/${source.entitySet}${keyPart}`,
      c.url.search,
      c.prefer,
    );
    if (!result) continue;
    const context = result.body?.['@odata.context'];
    if (typeof context === 'string') result.body['@odata.context'] = context.replace(`#${source.entitySet}`, `#${SET}`);
    return result;
  }
  throw missingRow(idInKey(c.url.pathname));
}

// activitypointers/Microsoft.Dynamics.CRM.<activity> reads that activity table, named in the context as the cast of the view
// (live cov-odata-query activity.castSegment).
async function getCast(c, api, source) {
  const result = await callSource(c, api, `/api/data/${c.version}/${source.entitySet}`, c.url.search, c.prefer);
  const context = result?.body?.['@odata.context'];
  if (typeof context === 'string')
    result.body['@odata.context'] = context.replace(
      `#${source.entitySet}`,
      `#${SET}/${NAMESPACE}${source.logicalName}`,
    );
  return result;
}

const DELEGATED = new Set(['property', 'value', 'member', 'navigationCount', 'ref', 'navigationRef']);
async function handle(c, api) {
  if (c.method !== 'GET') throw readOnly(writeMessage(c, api));
  // The view is read as the Activity privilege: a caller without it is refused once here, not dropped per source.
  api.principals.authorize({ user: c.user, entity: LOGICAL, operation: 'read' });
  const route = parseDataverseRoute(c.url.pathname);
  const cast = route?.kind === 'boundAction' && route.key == null && castSource(api.store, NAMESPACE + route.name);
  if (cast) return getCast(c, api, cast);
  switch (route?.kind) {
    case 'collection':
      return getCollection(c, api);
    case 'entity':
      return c.url.searchParams.has('$expand') ? delegateById(c, api) : getEntity(c, api);
    case 'count':
      return { status: 200, body: String((await matchingRows(c, api)).rows.length) };
    default:
      if (DELEGATED.has(route?.kind)) return delegateById(c, api);
      throw new DataError(
        `${SET} supports only the collection, a single row and $count on this view.`,
        501,
        'NotImplemented',
      );
  }
}

function install(api) {
  // A function or action bound to the view is a platform operation, which the operation router answers.
  const OPERATIONS = new Set(['boundFunction', 'boundAction']);
  api.addRoute(
    (path, method) => {
      const route = parseDataverseRoute(path);
      if (route?.set !== SET) return false;
      // A cast to an activity table read with GET is the view's, not an operation.
      const cast =
        method === 'GET' &&
        route.kind === 'boundAction' &&
        route.key == null &&
        castSource(api.store, NAMESPACE + route.name);
      return Boolean(cast) || !OPERATIONS.has(route.kind);
    },
    (c) => handle(c, api),
  );
}

/** Capability record for the capability registry; dataverse-extensions.mjs adds the operations install registered. */
function describe() {
  return {
    name: 'dataverse-activitypointer',
    version: 1,
    kind: 'dataverse-extension',
    level: 'behaviour',
    reason:
      'Read-only activitypointer view over the activity tables (collection, row, $count); every other route answers 501 and writes are refused.',
    requires: [],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  };
}

export const EXTENSION = { name: 'dataverse-activitypointer', install, describe };
