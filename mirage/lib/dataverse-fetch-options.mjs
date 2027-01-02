// OData options sent alongside FetchXML by direct Dataverse requests and the List rows connector.
import { isNativeAggregate, parseFetchXml, xmlSpacing } from './fetchxml-engine.mjs';
import { parseSelect, splitTopLevel } from './odata-query.mjs';

function fetchAttributes(select, columnOf = (name) => name) {
  return (parseSelect(select) ?? []).map((name) => `<attribute name="${columnOf(name)}" />`).join('');
}

/** Add orders, expansion links and columns to the root entity, leaving its own links and comments intact. */
export function withFetchColumns(xml, { orderby, links = '', select, columnOf }) {
  if (!orderby && !links && !select) return xml;
  const fetch = parseFetchXml(xml);
  const root = fetch.children.find((child) => child.name === 'entity');
  if (!root) return xml;
  const orders = fetchOrders(orderby);
  // An aggregate reads no other column; $select names the context alone (live cov3-fetchxml combo.select-beside-aggregate).
  const columns =
    isNativeAggregate(fetch) || root.children.some((node) => node.name === 'all-attributes')
      ? ''
      : fetchAttributes(select, columnOf);
  const added = links + columns;
  if (!orders && !added) return xml;
  const { contentStart: start, contentEnd: end } = xmlSpacing.get(root);
  if (end == null) return xml.slice(0, start - 2) + '>' + orders + added + '</entity>' + xml.slice(start);
  return xml.slice(0, start) + orders + xml.slice(start, end) + added + xml.slice(end);
}

// $orderby comes before the query's own orders (live cov2-fetchxml combo.orderby-beside-fetch).
function fetchOrders(text) {
  if (!text) return '';
  const orders = [];
  for (const spec of splitTopLevel(text)) {
    const match = /^\s*([a-z_]\w*)(?:\s+(asc|desc))?\s*$/i.exec(spec);
    if (!match) return '';
    const name = /^_(\w+)_value$/.exec(match[1])?.[1] ?? match[1];
    orders.push(`<order attribute="${name}"${match[2]?.toLowerCase() === 'desc' ? ' descending="true"' : ''} />`);
  }
  return orders.join('');
}

export const xmlAttributeText = (text) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

const ODATA_COMPARISON =
  /^\s*([a-z_]\w*)\s+(eq|ne|gt|ge|lt|le)\s+('(?:[^']|'')*'|-?\d+(?:\.\d+)?|true|false|null)\s*$/i; // NOSONAR: one anchored comparison of a link filter, its parts in the order the grammar reads them
// Comparisons joined by one connective, and or or (live cov5-fetchxml combo.expand-filter-other-forms, .or).
function linkFilter(text) {
  if (!text?.trim()) return '';
  const parts = [];
  let quoted = false,
    start = 0,
    connective;
  for (const { 0: word, index } of text.matchAll(/'|(?<=\s)(?:and|or)(?=\s)/gi)) {
    // Two quotes escape an apostrophe, toggling twice.
    if (word === "'") quoted = !quoted;
    else if (!quoted) {
      connective ??= word.toLowerCase();
      if (connective !== word.toLowerCase()) return null;
      parts.push(text.slice(start, index));
      start = index + word.length;
    }
  }
  parts.push(text.slice(start));
  const conditions = parts.map(linkCondition);
  if (conditions.includes(null)) return null;
  return `<filter${connective === 'or' ? ' type="or"' : ''}>${conditions.join('')}</filter>`;
}
// The condition of one part of a link filter; null for a part it cannot be.
function linkCondition(part) {
  const call = TEXT_FUNCTION.exec(part);
  if (call) {
    const [, name, column, literal] = call;
    const value = literal.replaceAll("''", "'");
    const [operator, written] = TEXT_FUNCTIONS[name.toLowerCase()](value);
    return `<condition attribute="${column}" operator="${operator}" value="${xmlAttributeText(written)}" />`;
  }
  const match = ODATA_COMPARISON.exec(part);
  if (!match) return null;
  const [, property, operator, literal] = match;
  const name = /^_(\w+)_value$/.exec(property)?.[1] ?? property;
  const op = operator.toLowerCase();
  if (/^null$/i.test(literal)) {
    if (op !== 'eq' && op !== 'ne') return null;
    return `<condition attribute="${name}" operator="${op === 'eq' ? 'null' : 'not-null'}" />`;
  }
  const value = literal.startsWith("'")
    ? literal.slice(1, -1).replaceAll("''", "'")
    : (BOOLEAN_TEXT[literal.toLowerCase()] ?? literal);
  return `<condition attribute="${name}" operator="${op}" value="${xmlAttributeText(value)}" />`;
}
const BOOLEAN_TEXT = { true: '1', false: '0' };
// startswith, endswith and contains(column,'text') filter the link by the text (live cov4-fetchxml
// combo.expand-filter-function, cov5-fetchxml combo.expand-filter-other-forms, .endswith).
const TEXT_FUNCTION = /^\s*(startswith|endswith|contains)\(\s*([a-z_]\w*)\s*,\s*'((?:[^']|'')*)'\s*\)\s*$/i;
const TEXT_FUNCTIONS = {
  startswith: (value) => ['begins-with', value],
  endswith: (value) => ['ends-with', value],
  contains: (value) => ['like', `%${value}%`],
};
// The alias of a link that a $expand beside FetchXML joins (live cov2-fetchxml combo.expand-single-valued).
const EXPAND_ALIAS = '_LinkEntityAliasPrefix';
export const FETCH_EXPAND_MANY =
  'Only many-to-one relationship are supported while passing $expand with saved query,user query or fetchXml.';
// Without $select the link reads no column; its $filter filters the link (live cov3-fetchxml combo.expand-without-select,
// combo.expand-nested-options). A filter that is no plain comparison joins nothing.
export function expandedLink(store, item, relationship, columnOf) {
  const target = store.resolveMapping(relationship.entity);
  const filter = linkFilter(item.filter);
  if (filter == null) return '';
  const attributes = fetchAttributes(item.select, columnOf);
  return `<link-entity name="${target.logicalName}" from="${relationship.to ?? target.idColumn}" to="${relationship.from}" link-type="outer" alias="${EXPAND_ALIAS}${item.navigation}">${attributes}${filter}</link-entity>`;
}
