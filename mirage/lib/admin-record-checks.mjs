// What the administration's record and permission routes refuse before they reach the store: a column or table the local
// metadata does not have, and paging values that are not numbers in range. Every refusal names its parameter (400).
import { standardTableDef } from './dataverse-standard.mjs';
import { parseXmlDocument } from './fetchxml-engine.mjs';
import {
  applyPaths,
  expressionPaths,
  parseApply,
  parseExpand,
  parseODataExpression,
  parseOrderBy,
  parseSelect,
} from './odata-query.mjs';

const ADMIN = { admin: true };
const refuse = (message, parameter, code) => Object.assign(new Error(message), { status: 400, code, parameter });

/** The integer of a query parameter from `min` to `max`, `fallback` when it is absent; anything else is refused (400). */
export function queryInteger(params, name, { min = 1, max = Number.MAX_SAFE_INTEGER, fallback }) {
  const value = params.get(name);
  if (value === null || value === '') return fallback;
  if (/^\d+$/.test(value) && Number(value) >= min && Number(value) <= max) return Number(value);
  const range = max === Number.MAX_SAFE_INTEGER ? `from ${min}` : `from ${min} to ${max}`;
  throw refuse(`${name} must be an integer ${range}.`, name, 'InvalidQueryParameter');
}

/**
 * A boolean query parameter of an administration route: absent is false; true/1 and false/0 are read; any other value
 * is refused (400 InvalidQueryParameter naming the parameter) rather than read as false.
 */
export function queryFlag(params, name) {
  const value = params.get(name);
  if (value === null || value === '') return false;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  throw Object.assign(new Error(`${name} must be true or false (got ${JSON.stringify(value)}).`), {
    status: 400,
    code: 'InvalidQueryParameter',
    parameter: name,
  });
}

// Power Pages' own columns (adx_identity_username) and the runtime's are in no table description; $count is no column.
const OWN_COLUMN = /^(?:adx_|mspp_|__sim|\$)/i;
// Imported or declared columns, or a table of the platform, whose columns are known without either.
const describesColumns = (mapping) =>
  Object.keys(mapping.fields ?? {}).length > 0 ||
  Object.keys(mapping.fieldMetadata ?? {}).length > 0 ||
  standardTableDef(mapping.logicalName) != null;
// A Solution can export a table of its own only in part: the refusal then says why a column can be missing.
const partial = (mapping) => mapping.schemaComplete === false && !standardTableDef(mapping.logicalName);
// The owner columns depend on the table's ownership, which a mapping need not declare: then they cannot be called unknown.
const OWNER_COLUMN = /^(?:ownerid|owning(?:businessunit|team|user))$/;
const undeclaredOwnership = (mapping) => !mapping.ownership && !standardTableDef(mapping.logicalName)?.ownershipType;

const EXTENDED = { dialect: 'extended' };
const filterPaths = (text, options = EXTENDED) => expressionPaths(parseODataExpression(text, options));
const selectPaths = (text) => (parseSelect(text) ?? []).map((name) => [name]);
const orderPaths = (text) => parseOrderBy(text, EXTENDED).map((spec) => spec.path);

// The options of a record list, and those of an OData or FetchXML query of the same rows (admin-routes.mjs RECORD_QUERY).
const PAGING = new Set(['page', 'pageSize', 'search']);
const SEARCH_OPTIONS = new Set(['focus', 'partitionid']);
const LIST_OPTIONS = new Set([...PAGING, ...SEARCH_OPTIONS, 'sort', 'order']);
const QUERY_OPTION = /^(?:[$@]|fetchxml$)/i;

/** Whether the parameters of a record list ask for a page of it. */
export const asksForPage = (params) => [...PAGING].some((name) => params.has(name));

/** The checks of one store: `body(entity, data)`, `query(entity, params)` and `list(entity, params)`. */
export function createRecordChecks(store) {
  const isColumn = (mapping, name) =>
    OWN_COLUMN.test(name) ||
    (OWNER_COLUMN.test(name) && undeclaredOwnership(mapping)) ||
    store.columnStatus(mapping.logicalName, name) === 'known' ||
    Object.hasOwn(store.relationshipsFor(mapping, ADMIN), name) ||
    Object.hasOwn(mapping.platformFields ?? {}, name) ||
    Object.hasOwn(standardTableDef(mapping.logicalName)?.attributes ?? {}, name) ||
    Object.hasOwn(store.platformFields?.(mapping.logicalName) ?? {}, name) ||
    store.tableRows(mapping.logicalName).some((row) => Object.hasOwn(row, name));
  const column = (mapping, name, parameter) => {
    if (!describesColumns(mapping)) return;
    const lookup = /^_(.+)_value$/.exec(name)?.[1];
    if (isColumn(mapping, name) || (lookup && isColumn(mapping, lookup))) return;
    throw refuse(
      `Table ${mapping.logicalName} has no column ${JSON.stringify(name)}${partial(mapping) ? ' in the part of it that the Solution sources export' : ''}. Declare it in the table's metadata or mapping to use it.`,
      parameter,
      'UnknownColumn',
    );
  };
  // A path is a column, or navigations and a column of the table they lead to.
  const path = (mapping, segments, parameter) => {
    const [head, ...rest] = segments;
    column(mapping, head, parameter);
    const target = rest.length ? store.relationshipsFor(mapping, ADMIN)[head]?.entity : null;
    if (target) path(store.resolveMapping(target), rest, parameter);
  };
  const parsed = (parameter, parse) => {
    try {
      return parse();
    } catch (error) {
      error.parameter ??= parameter;
      throw error;
    }
  };
  const paths = (mapping, parameter, text, parse) => {
    if (text) for (const segments of parsed(parameter, () => parse(text))) path(mapping, segments, parameter);
  };
  const expand = (mapping, specs) => {
    for (const { navigation, select, filter, orderby, expand: nested } of specs) {
      column(mapping, navigation, '$expand');
      const target = store.relationshipsFor(mapping, ADMIN)[navigation]?.entity;
      if (!target) continue;
      const related = store.resolveMapping(target);
      paths(related, '$expand', select, selectPaths);
      paths(related, '$expand', filter, filterPaths);
      paths(related, '$expand', orderby, orderPaths);
      expand(related, nested);
    }
  };
  const fetchColumn = (mapping, name) => {
    if (name) column(mapping, name, 'fetchXml');
  };
  const fetchElement = (element, mapping) => {
    for (const child of element.children) {
      const { attribute, name, entityname, from, to } = child.attrs;
      if (child.name === 'link-entity') {
        const linked = store.resolveMapping(name);
        fetchColumn(mapping, to);
        fetchColumn(linked, from);
        fetchElement(child, linked);
        continue;
      }
      // A condition with entityname reads the column of the link it names.
      if (!entityname) fetchColumn(mapping, child.name === 'attribute' ? name : attribute);
      fetchElement(child, mapping);
    }
  };
  const fetchXml = (text) => {
    const root = parsed('fetchXml', () => parseXmlDocument(text)).children.find((child) => child.name === 'entity');
    if (root?.attrs?.name) fetchElement(root, store.resolveMapping(root.attrs.name));
  };
  return {
    /** Refuses a create or update body that names an unknown column. */
    body(entity, data) {
      const mapping = store.resolveMapping(entity);
      for (const key of Object.keys(data)) {
        // Annotations (lookup@odata.bind, @odata.type) belong to the column before the @.
        const [name] = key.split('@');
        if (name) column(mapping, name, key);
      }
    },
    /** Refuses a list query whose options name an unknown column. */
    query(entity, params) {
      const mapping = store.resolveMapping(entity);
      const fetch = params.get('fetchXml') ?? params.get('fetchxml');
      if (fetch) return fetchXml(fetch);
      for (const name of ['$top', '$skip']) queryInteger(params, name, { min: 0 });
      const aliases = Object.fromEntries([...params].filter(([key]) => key.startsWith('@')));
      const options = { ...EXTENDED, aliases };
      paths(mapping, '$filter', params.get('$filter')?.trim(), (text) => filterPaths(text, options));
      paths(mapping, '$select', params.get('$select'), selectPaths);
      paths(mapping, '$apply', params.get('$apply'), (text) => applyPaths(parseApply(text, options)));
      // An order after $apply names its aliases.
      if (!params.get('$apply')) paths(mapping, '$orderby', params.get('$orderby'), orderPaths);
      if (params.get('$expand'))
        expand(
          mapping,
          parsed('$expand', () => parseExpand(params.get('$expand'))),
        );
    },
    /**
     * Refuses what a record list, paged or not, cannot apply: an unknown sort column or direction, an option of the list
     * beside an OData option or FetchXML, which orders and pages by itself, and an option that only a search reads.
     */
    list(entity, params) {
      // An empty option says nothing, but an empty `page` still asks for the paged list.
      const given = [...params].filter(([name, value]) => value || PAGING.has(name)).map(([name]) => name);
      const own = given.find((name) => LIST_OPTIONS.has(name));
      const query = given.find((name) => QUERY_OPTION.test(name));
      if (own && query)
        throw refuse(
          `${own} cannot be combined with ${query}. A query orders with $orderby and pages with $top and $skip, or does both in its FetchXML.`,
          own,
          'InvalidQueryParameter',
        );
      const unread = params.get('search') ? undefined : given.find((name) => SEARCH_OPTIONS.has(name));
      if (unread) throw refuse(`${unread} is read together with search only.`, unread, 'InvalidQueryParameter');
      const order = params.get('order');
      if (order && !['asc', 'desc'].includes(order))
        throw refuse('order must be asc or desc.', 'order', 'InvalidQueryParameter');
      const sort = params.get('sort');
      if (order && !sort) throw refuse('order is read together with sort only.', 'order', 'InvalidQueryParameter');
      if (sort) column(store.resolveMapping(entity), sort, 'sort');
    },
  };
}
