/*
 * Portal Web API FetchXML joins on two text columns to a table that is not enabled for the Web API. Such a join tells
 * whether a value of the visitor's rows is stored in the closed table, as a condition does, so only the recorded queries
 * are accepted (webapi-policy.mjs refuses every other one by its join column). Recorded live 2026-12-24, two equal runs, for
 * a signed-in contact with Global Read on every table of the query:
 * - inner, exists, in, matchfirstrowusingcrossapply, outer, and any, not any, all, not all in a filter, directly under the
 *   root or below one inner link along a relationship; outer also below an outer one;
 * - an outer join directly under the root that holds one of the contents of holdsRecordedContent;
 * - the aggregates of countsAsRecorded.
 * Columns of the closed table stay refused by name, wherever they are. Not recorded, so refused: another scope of the
 * permission, a second text join, a condition or an order that names a link of the join, links along a relationship to a
 * closed table with content of their own.
 */

const FILTER_TYPES = new Set(['any', 'not any', 'all', 'not all']);
const typeOf = (link) => link.attrs['link-type'] ?? 'inner';
const isLink = (node) => node.name === 'link-entity';
const isEmptyFilter = (node) => node.name === 'filter' && !node.children.length;
const only = (nodes, test) => nodes.length === 1 && test(nodes[0]);

// A condition or an order on a column of the element that holds it.
const namesOwnColumn = (node) =>
  ['condition', 'order'].includes(node.name) &&
  node.attrs.attribute != null &&
  node.attrs.entityname == null &&
  node.attrs.valueof == null;
const holdsOwnConditions = (node) =>
  node.name === 'filter' && node.children.length > 0 && node.children.every(namesOwnColumn);

// What the text join holds beside uses of its own columns, which the column check refuses by their name.
const joinedContent = (link) =>
  link.children.filter(
    (child) =>
      child.name !== 'attribute' && !(child.name === 'order' && namesOwnColumn(child)) && !holdsOwnConditions(child),
  );

/**
 * query: { root, links, aggregate } (planFetch); ownerOf(link): the element that holds it; isClosed(link): its table is not
 * enabled; alongRelationship(link): both join columns belong to a relationship; isNamed(link): a condition or an order of
 * the query names it.
 */
export function recordedTextJoins({ query, ownerOf, isClosed, alongRelationship, isNamed }) {
  const { root } = query;
  const isPlain = (link) => alongRelationship(link) && !isNamed(link);
  const isBare = (link) => isPlain(link) && !link.children.length;
  const isBareInner = (node) => isLink(node) && typeOf(node) === 'inner' && isBare(node);
  const isOpenInner = (node) => isLink(node) && typeOf(node) === 'inner' && isPlain(node) && !isClosed(node);

  // Directly under the root, or below one link of an enabled table along a relationship: inner, or outer around an outer join.
  function standsAsRecorded(holder, type) {
    if (holder === root) return true;
    return (
      isLink(holder) &&
      ownerOf(holder) === root &&
      !isClosed(holder) &&
      alongRelationship(holder) &&
      (typeOf(holder) === 'inner' || (typeOf(holder) === 'outer' && type === 'outer'))
    );
  }
  function placedAsRecorded(link) {
    const owner = ownerOf(link),
      type = typeOf(link);
    if (owner.name !== 'filter') return !FILTER_TYPES.has(type) && standsAsRecorded(owner, type);
    return FILTER_TYPES.has(type) && owner.children.length === 1 && standsAsRecorded(ownerOf(owner), type);
  }

  // One inner link of an enabled table that holds one inner link, one filter or one order.
  const isInnerWithContent = (node) =>
    isOpenInner(node) &&
    only(
      node.children,
      (child) => isBareInner(child) || holdsOwnConditions(child) || (child.name === 'order' && namesOwnColumn(child)),
    );
  const isOpenLink = (node, types) => isLink(node) && types.includes(typeOf(node)) && isBare(node) && !isClosed(node);
  const holdsAny = (node) => node.name === 'filter' && only(node.children, (child) => isOpenLink(child, ['any']));
  function holdsRecordedContent(content) {
    if (!content.length || only(content, isEmptyFilter) || only(content, isBareInner)) return true;
    if (content.length === 2) return content.every(isBareInner) && content.some((link) => !isClosed(link));
    return only(
      content,
      (node) =>
        isInnerWithContent(node) ||
        isOpenLink(node, ['outer', 'exists', 'in', 'matchfirstrowusingcrossapply']) ||
        holdsAny(node),
    );
  }

  // count over an empty inner, exists or outer join, or over an outer one that holds one inner link of an enabled table;
  // countcolumn and a grouping by a root column over the empty outer join only.
  function countsAsRecorded(link, content) {
    const columns = root.children.filter((child) => child.name === 'attribute');
    const plain = columns.every((column) => column.attrs.distinct == null && column.attrs.dategrouping == null);
    const counts = columns.every((column) => column.attrs.aggregate === 'count');
    if (!plain || ownerOf(link) !== root) return false;
    if (typeOf(link) !== 'outer') return counts && !content.length && ['inner', 'exists'].includes(typeOf(link));
    if (content.length) return counts && only(content, isBareInner) && !isClosed(content[0]);
    return columns.every(
      ({ attrs }) =>
        ['count', 'countcolumn'].includes(attrs.aggregate) || (attrs.groupby === 'true' && !attrs.aggregate),
    );
  }

  const textJoins = query.links.filter((link) => !alongRelationship(link));
  return (link) => {
    if (!only(textJoins, (join) => join === link) || isNamed(link) || !placedAsRecorded(link)) return false;
    const content = joinedContent(link);
    if (query.aggregate && !countsAsRecorded(link, content)) return false;
    if (typeOf(link) === 'outer' && ownerOf(link) === root) return holdsRecordedContent(content);
    return !content.length || (typeOf(link) === 'outer' && only(content, isEmptyFilter));
  };
}
