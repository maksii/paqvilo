// $expand rules for the simulated Dataverse Web API: option count, nested expansion limits,
// $ref and N:N checks, and the @odata.nextLink of an expanded collection.
// Pure functions over parseExpand() items.
import { DataError } from './data-error.mjs';
import { parseDataverseTop } from './dataverse-top.mjs';
import { encodeSkipToken, skipTokenQueryValue } from './dataverse-odata.mjs';

const MAX_LOOKUP_LINKS = 15;
const MAX_COLLECTIONS = 10;
export const EXPAND_PAGING_MESSAGE =
  'Only $select and $filter clause can be provided while doing $expand on many-to-one relationship or nested one-to-many relationship.';
const UNSUPPORTED_OPTION = /[;(]\s*\$skip\s*=/;
const OPTION_KEYS = [
  ['$select', 'select'],
  ['$filter', 'filter'],
  ['$orderby', 'orderby'],
  ['$top', 'top'],
];

function invalid(message) {
  return new DataError(message, 400, 'InvalidRequest', { innerCode: '0x80060888' });
}

/** Reject unsupported nested options before evaluating the expansion. */
export function assertExpandText(text) {
  const match = UNSUPPORTED_OPTION.exec(String(text ?? '').replace(/'(?:[^']|'')*'/g, "''"));
  if (match) throw invalid('Skip Clause is not supported in CRM');
}

// An organization that translates nested lookups to joined link-entities counts those links as well
// (2026-12-21 collection reads). A separately fetched collection does not join its children to this query.
function joinedLinks(items, limit) {
  let total = 0;
  for (const item of items) {
    if (item.many && !item.ref) continue;
    total += 1 + joinedLinks(item.expand ?? [], limit);
    if (total > limit) break;
  }
  return total;
}

// The collections of one $expand, those of a `*` included.
function assertCollectionCount(items, starred) {
  const collections = items.filter((item) => item.many && !item.ref);
  const named = new Set(items.map((item) => item.navigation));
  const names = [
    ...collections.map((item) => item.navigation),
    ...(starred ?? []).filter((navigation) => !named.has(navigation)),
  ];
  if (names.length > MAX_COLLECTIONS)
    throw invalid(
      `Limit of number of '${MAX_COLLECTIONS}' properties allowed for $expand on one-to-many/many-to-many relationship exceeded at property ${names[MAX_COLLECTIONS]}.`,
    );
  return collections.length;
}

/**
 * The size of the $expand of a collection read. `maxJoins` is the join limit of the organization, which holds for the
 * joined query as for FetchXML. As there, the refusal names the first join over the limit.
 */
export function assertExpandSize(items, starred, maxJoins) {
  assertCollectionCount(items, starred);
  if (joinedLinks(items, maxJoins) > maxJoins)
    throw new DataError(
      `Number of link entity: ${maxJoins + 1} exceed limit ${maxJoins}. isReport=False.`,
      400,
      'InvalidRequest',
      { innerCode: '0x8004430d' },
    );
}

function assertRootExpandSize(items) {
  if (items.length - assertCollectionCount(items) > MAX_LOOKUP_LINKS)
    throw new DataError('The number of root lookup expansions exceeded the limit of 15.', 400, 'InvalidRequest', {
      innerCode: '0x80040203',
    });
}

/**
 * Validates parsed $expand items against a mapping.
 * resolveRelationship(mapping, navigation) returns { many, intersect?, target? } or null, where target is the related
 * mapping. Dataverse reads with a keyed root accept options that collection reads reject.
 */
export function assertExpand(
  items,
  mapping,
  resolveRelationship,
  single = false,
  { limited = false, counted = true } = {},
) {
  if (counted && !single && items.length > MAX_COLLECTIONS)
    assertRootExpandSize(
      items.map(({ navigation, ref }) => ({
        navigation,
        ref,
        many: resolveRelationship(mapping, navigation)?.many,
      })),
    );
  const nested = items.some((item) => item.expand?.length);
  const joinedName = nestedCollectionName(items, mapping, resolveRelationship);
  // Beside a nested collection, a many-to-many navigation is refused for itself first (2026-12-22, $top=1).
  const manyToMany = items.some((item) => !item.ref && resolveRelationship(mapping, item.navigation)?.intersect);
  if (limited && nested && !single && !manyToMany && joinsCollection(items, mapping, resolveRelationship))
    throw invalid(
      'Only $select, $filter and $orderby clauses can be provided at top level while doing $expand on nested one-to-many relationship.',
    );
  if (castsReference(items, mapping, resolveRelationship, single))
    throw new DataError(
      "Unable to cast object of type 'Microsoft.OData.UriParser.ExpandedReferenceSelectItem' to type 'Microsoft.OData.UriParser.ExpandedNavigationSelectItem'.",
      500,
      'InvalidQuery',
      { innerCode: '0x0' },
    );
  const level = { nested, single, joinedName, onlyReferences: items.every((item) => item.ref) };
  // A many-to-many navigation in the joined query is refused before the options of any level (live q17w nested.1).
  checkLevel(items, mapping, resolveRelationship, { ...level, peersOnly: true });
  checkLevel(items, mapping, resolveRelationship, level);
  if (single && nested && items.length > 1) checkPeerKeys(items, mapping, resolveRelationship);
}

// The joined query of nested navigations has no place for a reference (live open22 ref.*, items.*): a collection reads one
// only below its own children when they read no row beside it, a row also below its lookups.
function castsReference(items, mapping, resolveRelationship, single, depth = 1) {
  return items.some((item) => {
    const rel = resolveRelationship(mapping, item.navigation);
    const nested = item.expand ?? [];
    const joined = nested.some((inner) => !inner.ref);
    if (nested.some((inner) => inner.ref) && (depth > 1 || (!single && (joined || rel?.many === false)))) return true;
    return Boolean(rel?.target) && castsReference(nested, rel.target, resolveRelationship, single, depth + 1);
  });
}

/**
 * The first nested navigation of the first root expansion that nests with a collection in it, at the root or below. A
 * refused many-to-many navigation is reported under this name; lookups nested in lookups give none (2026-12-22).
 */
function nestedCollectionName(items, mapping, resolveRelationship) {
  const hasCollection = (item, table) => {
    const rel = resolveRelationship(table, item.navigation);
    return Boolean(rel?.many || (rel?.target && item.expand?.some((inner) => hasCollection(inner, rel.target))));
  };
  return items.find((item) => item.expand?.length && hasCollection(item, mapping))?.expand[0].navigation;
}

// A nested expansion with a one-to-many navigation at any level (live open5 nested.*.top, .count); a many-to-many one is
// refused for itself.
function joinsCollection(items, mapping, resolveRelationship) {
  let many = false;
  const visit = (specs, table) =>
    specs.every((item) => {
      const rel = resolveRelationship(table, item.navigation);
      if (!rel || rel.intersect) return false;
      many ||= rel.many;
      return !rel.target || visit(item.expand ?? [], rel.target);
    });
  return (
    visit(
      items.filter((item) => item.expand?.some((inner) => !inner.ref)),
      mapping,
    ) && many
  );
}

function inverseRoles(left, right) {
  return left?.entity && left.entity === right?.entity && left.from && left.from === right.to && left.to === right.from;
}

// A keyed expansion through the inverse N:N can include the forward role.
// Expanding that same role with its own nested query twice collides.
function checkPeerKeys(items, mapping, resolveRelationship) {
  const peers = new Map();
  for (const item of items) {
    if (!item.expand?.length) continue;
    const rel = resolveRelationship(mapping, item.navigation);
    if (rel?.intersect && rel.target?.logicalName === mapping.logicalName) peers.set(item.navigation, rel.intersect);
  }
  for (const item of items) {
    const role = peers.get(item.navigation);
    if (role && item.expand.some((child) => inverseRoles(role, peers.get(child.navigation))))
      throw new DataError('An item with the same key has already been added.', 500, 'DuplicateKey', {
        innerCode: '0x0',
      });
  }
}

function checkLevel(items, mapping, resolveRelationship, level) {
  for (const item of items) checkExpandItem(item, mapping, resolveRelationship, level);
}

function checkExpandItem(
  item,
  mapping,
  resolveRelationship,
  { nested, single, peer, ordered, joinedName, onlyReferences, peersOnly, path = 'root' },
) {
  const rel = resolveRelationship(mapping, item.navigation);
  if (peersOnly && (!rel || item.ref)) return;
  if (!rel)
    throw new DataError(
      `Could not find a navigation property named '${item.navigation}' on ${mapping.logicalName}.`,
      400,
      'InvalidAttribute',
    );
  // Beside other rows, and below an expansion, the references of a collection are read as none (live open24 nested.*).
  if (item.ref && rel.many && (onlyReferences || item.ref !== '$ref'))
    throw invalid('Expand with $ref is only supported on lookup type navigation property.');
  if (!peersOnly) checkOptions(item, mapping, rel, { nested: nested && !peer, single, ordered });
  const hasNested = item.expand?.length > 0;
  assertNestedJoin(item, rel, { single, peer, joinedName, hasNested, path });
  if (hasNested && rel.target)
    checkLevel(item.expand, rel.target, resolveRelationship, {
      nested,
      joinedName,
      peersOnly,
      path: rel.many || path === 'collection' ? 'collection' : 'lookup',
      single: single && !rel.many,
      // A keyed self-referencing N:N accepts $orderby and $top on its nested 1:N collections.
      peer: single && rel.target.logicalName === mapping.logicalName && rel.intersect,
      // The children of one row accept $orderby on their own collections, which are read empty (recorded 2026-12-23).
      ordered: single && rel.many && !rel.intersect,
    });
}

/**
 * Refuse an N:N expansion that joins rows below it, sits below another expansion with nothing below it, or stands beside
 * an expansion that nests with a collection. Beside lookups nested in lookups it is read like a flat one (2026-12-22).
 * path says what the navigation sits below: 'root', only lookups ('lookup') or a collection ('collection').
 */
function assertNestedJoin(item, rel, { single, peer, joinedName, hasNested, path }) {
  if (single || !rel.intersect || inverseRoles(peer, rel.intersect)) return;
  const joins = item.expand?.some((inner) => !inner.ref);
  const joined = !hasNested && (path !== 'root' || joinedName !== undefined);
  if (!joins && !joined) return;
  const [name, verb] = path === 'lookup' ? [item.navigation, "can't"] : [joinedName, 'cannot'];
  throw invalid(
    `The navigation property '${name}' ${verb} be expanded. Only many-to-one relationships are supported for nested expansion.`,
  );
}

/** $levels is read with the $expand text; every other refused option is found when the query is translated. */
export function assertExpandLevels(item, mapping, target) {
  if (item.levels != null && target && target.logicalName !== mapping.logicalName)
    throw invalid(
      `The $level option on navigation property '${item.navigation}' is not allowed, because the related entity type 'Microsoft.Dynamics.CRM.${target.logicalName}' could not be cast to source entity type 'Microsoft.Dynamics.CRM.${mapping.logicalName}'.`,
    );
}

// Whether a lookup or a nested expansion names $top or an $orderby it does not accept.
function pagesNested(item, rel, ordered) {
  const ordersChildren = ordered && rel.many && !rel.intersect;
  return item.top != null || Boolean(item.orderby && !ordersChildren);
}

function checkOptions(item, mapping, rel, { nested, single, ordered }) {
  assertExpandLevels(item, mapping, rel.target);
  const extra = item.count != null || item.skip != null || item.search != null || item.levels != null;
  if (!single && (!rel.many || nested) && (extra || pagesNested(item, rel, ordered)))
    throw invalid(EXPAND_PAGING_MESSAGE);
  if (!single && extra) throw invalid('$skip, $count, $search, and $levels are not supported inside $expand');
  if (item.skip != null) throw invalid('Skip Clause is not supported in CRM');
  if (item.count != null && !['true', 'false'].includes(item.count))
    throw invalid(`Count option must be a boolean value, it is set to '${item.count}' instead.`);
  if (item.top != null) {
    if (!/^\+?\d+$/.test(item.top))
      throw invalid(`Top option must be a non-negative integer, it is set to '${item.top}' instead.`);
    // Live open19 expand.035 and open20 rowexpand.022.
    if (!single && /^\+?0+$/.test(item.top)) throw invalid(`'${item.top}' is not a valid value for $top query option.`);
    parseDataverseTop(item.top);
  }
  // A row read takes $levels on a navigation to its own type and expands one level (live cov4-odata-query
  // expand.levelsKeyedSameType, .lookupMax).
}

// Percent-encodes an option value, keeping the characters the documented nextLinks leave literal.
const encodeOption = (value) =>
  encodeURIComponent(String(value)).replaceAll('%24', '$').replaceAll('%2C', ',').replaceAll('%3D', '=');

/** The option pairs of one expand item, raw: $select, $filter, $orderby, $top and a nested $expand. */
function optionPairs(item) {
  const pairs = OPTION_KEYS.filter(([, key]) => item[key] != null && item[key] !== '').map(
    ([name, key]) => `${name}=${item[key]}`,
  );
  if (item.expand?.length) pairs.push(`$expand=${serializeExpand(item.expand)}`);
  return pairs;
}

const formDecoded = (text) => {
  const spaced = text.replaceAll('+', ' ');
  try {
    return decodeURIComponent(spaced);
  } catch {
    return spaced;
  }
};
// The options of a direct request as its link repeats them: read once more as a form, a repeated name once with every
// value, and only the filter fully encoded (live open24 link.*).
function writtenQuery(links) {
  const values = new Map();
  links.forEach(([name, text], at) => {
    const key = formDecoded(name);
    const value = formDecoded(formDecoded(at === links.length - 1 ? text.trimEnd() : text));
    values.set(key, values.has(key) ? `${values.get(key)},${value}` : value);
  });
  return [...values].map(
    ([name, value]) => `${encodeURI(name)}=${name === '$filter' ? encodeURIComponent(value) : encodeURI(value)}`,
  );
}

export function serializeExpand(items) {
  return items
    .map((item) => {
      const pairs = optionPairs(item);
      return pairs.length ? `${item.navigation}(${pairs.join(';')})` : item.navigation;
    })
    .join(',');
}

/**
 * @odata.nextLink of an expanded collection-valued navigation property: { key: "<nav>@odata.nextLink", url }.
 * options is the parsed expand item. A $skiptoken is added only when nested is true and a token object
 * (encodeSkipToken input, with countOfRecords) is given, which is the nested paging case. A navigation a star brought
 * along links to its row alone (live open20 star.002).
 */
export function childLinks(origin, version, set, id, nav, options = {}, { nested = false, token, star = false } = {}) {
  if (star) return { key: `${nav}@odata.nextLink`, url: `${origin}/api/data/${version}/${set}(${id})` };
  const query = options.links
    ? writtenQuery(options.links)
    : optionPairs(options).map((pair) => {
        const at = pair.indexOf('=');
        const text = encodeOption(pair.slice(at + 1));
        // A nested expansion keeps the semicolons between its options.
        return `${pair.slice(0, at + 1)}${pair.startsWith('$expand=') ? text.replaceAll('%3B', ';') : text}`;
      });
  if (nested && token) query.push(`$skiptoken=${skipTokenQueryValue(decodeURIComponent(encodeSkipToken(token)))}`);
  const queryString = query.length ? `?${query.join('&')}` : '';
  return {
    key: `${nav}@odata.nextLink`,
    url: `${origin}/api/data/${version}/${set}(${id})/${nav}${queryString}`,
  };
}
