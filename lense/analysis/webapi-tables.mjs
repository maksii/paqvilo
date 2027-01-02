// The tables behind the entity sets and navigation properties of page code, from the exported Solution XML and, for a table
// it does not describe, the name rule of Dataverse.
import { standardFields } from '../../mirage/lib/dataverse-standard.mjs';
import { pluralizeEntitySetName, standardTable } from '../../mirage/lib/solution-standard.mjs';

const lower = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase();

function elementText(text, ...names) {
  for (const name of names) {
    const value = new RegExp(`<${name}>([^<]*)</${name}>`, 'i').exec(text)?.[1].trim();
    if (value) return value;
  }
  return '';
}

/** The texts of an element, without the ones that only share the start of its name. */
function* elements(text, name) {
  const open = new RegExp(String.raw`<${name}(?=[\s>])`, 'gi');
  for (let match = open.exec(text); match; match = open.exec(text)) {
    const end = text.indexOf(`</${name}>`, match.index);
    if (end < 0) return;
    yield text.slice(match.index, end);
    open.lastIndex = end;
  }
}

function relationshipOf(text) {
  const roles = [...elements(text, 'EntityRelationshipRole')].map((role) => ({
    type: elementText(role, 'RelationshipRoleType'),
    navigation: lower(elementText(role, 'NavigationPropertyName')),
  }));
  const name = lower(/\bName\s*=\s*"([^"]*)"/i.exec(text)?.[1]);
  const first = lower(elementText(text, 'FirstEntityName', 'Entity1Name', 'Entity1LogicalName'));
  if (first)
    return {
      name,
      many: true,
      first,
      second: lower(elementText(text, 'SecondEntityName', 'Entity2Name', 'Entity2LogicalName')),
    };
  return {
    name,
    from: lower(elementText(text, 'ReferencingEntityName', 'ReferencingEntity')),
    to: lower(elementText(text, 'ReferencedEntityName', 'ReferencedEntity')),
    column: lower(elementText(text, 'ReferencingAttributeName', 'ReferencingAttribute')),
    single: roles.find(({ type }) => type === '1')?.navigation,
    collection: roles.find(({ type }) => type === '0')?.navigation,
  };
}

const matchers = [
  (item, table, name) => item.from === table && [item.single, item.column].includes(name) && item.to,
  (item, table, name) => item.from === table && name === `${item.column}_${item.to}` && item.to,
  (item, table, name) => item.to === table && [item.collection, item.name].includes(name) && item.from,
  (item, table, name) => item.many && item.name === name && item.first === table && item.second,
  (item, table, name) => item.many && item.name === name && item.second === table && item.first,
];

/** Adds what the entity elements of a source declare: the entity set, the columns and whether it is an activity. */
function readEntities(text, { sets, activities, columns }) {
  for (const entity of elements(text, 'Entity')) {
    const table = lower(/<entity\b[^<>]*\bName\s*=\s*"([^"]*)"/i.exec(entity)?.[1] ?? elementText(entity, 'Name'));
    if (!table) continue;
    const set = lower(elementText(entity, 'EntitySetName'));
    if (set) sets.set(set, table);
    if (elementText(entity, 'IsActivity') === '1') activities.add(table);
    const names = entity.matchAll(/<attribute\s[^<>]*\bPhysicalName\s*=\s*"([^"]*)"/gi);
    columns.set(table, new Set([...(columns.get(table) ?? []), ...Array.from(names, ([, name]) => lower(name))]));
  }
}

/** Reads the sources once. `named` gives further table names whose entity sets the name rule may stand for. */
export function webApiTables(inputs, named) {
  const sets = new Map();
  const activities = new Set();
  const columns = new Map();
  const relationships = [];
  for (const { text } of inputs) {
    if (!text) continue;
    if (/<EntitySetName>/i.test(text)) readEntities(text, { sets, activities, columns });
    if (/<EntityRelationship\s/i.test(text))
      relationships.push(...Array.from(elements(text, 'EntityRelationship'), (element) => relationshipOf(element)));
  }
  const tables = new Set([
    ...named,
    ...relationships.flatMap(({ from, to, first, second }) => [from, to, first, second]),
  ]);
  const known = new Set(sets.values());
  for (const table of tables) {
    if (!table || known.has(table)) continue;
    const set = lower(standardTable(table)?.entitySet ?? pluralizeEntitySetName(table));
    if (!sets.has(set)) sets.set(set, table);
  }
  const targets = (table, name) => [
    ...new Set(
      matchers.flatMap((match) => relationships.map((item) => match(item, table, lower(name))).filter(Boolean)),
    ),
  ];
  return {
    ofSet: (set) => sets.get(lower(set)) ?? null,
    /** The one table a navigation property leads to; null when the sources give none or several. */
    target: (table, name) => {
      const found = targets(table, name);
      return found.length === 1 ? found[0] : null;
    },
    isLookup: (table, column) => relationships.some((item) => item.from === table && item.column === column),
    /** Whether the sources declare a column; null for a table that they do not describe. */
    hasColumn: (table, column) => columns.get(table)?.has(lower(column)) ?? null,
    /** The table whose field list a read asks for a column: for the common columns of an activity that of activitypointer. */
    listedBy: (table, column) =>
      activities.has(table) && Object.hasOwn(standardFields('activitypointer'), column) ? 'activitypointer' : table,
  };
}
